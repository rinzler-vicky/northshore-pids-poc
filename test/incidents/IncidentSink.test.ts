import { once } from "node:events";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { text as readText } from "node:stream/consumers";
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import { z } from "zod";
import { Cause, Classification } from "@/incidents/Classification";
import { Incident, type IncidentWire } from "@/incidents/Incident";
import { IncidentSink } from "@/incidents/IncidentSink";
import { night } from "@test/fixtures/FeedFixtures";

/** Loopback address the fake sink listens on; port 0 lets the OS pick a free port. */
const LOOPBACK = "127.0.0.1";

/** Path incidents are POSTed to, as on the real sink. */
const SINK_PATH = "/sink/incidents";

/** How long the fake sink holds a slow response, wall-clock milliseconds. */
const SLOW_RESPONSE_MS = 150;

/** Attempts the sink makes before giving up: the first plus one per retry delay (200, 1000, 3000 ms). */
const ATTEMPTS = 4;

/** Wall-clock time the give-up test may take: the retry delays add up to 4.2 s. */
const GIVE_UP_TIMEOUT_MS = 10_000;

/** What the fake sink reads from each POST body. */
const postedSchema = z.looseObject({ incident_id: z.string(), summary: z.string() });

/** How the fake sink answers one POST. */
interface Answer {
	status: number;
	delayMs: number;
}

/** One POST the fake sink received. */
interface Received {
	incidentId: string;
	summary: string;
	body: unknown;
}

/**
 * An incident sink on the loopback interface that records what it receives, answers as the test
 * scripts it, and notes how many POSTs for one incident were ever in flight at once.
 */
class FakeSinkServer {
	public readonly received: Received[] = [];

	/** Most POSTs for the same incident open at the same moment. */
	public maxInFlightPerIncident = 0;

	private readonly inFlight = new Map<string, number>();

	private readonly server: Server;

	/**
	 * @param answer Decides the answer to the n-th POST (counting from 0).
	 */
	public constructor(private readonly answer: (index: number, incidentId: string) => Answer) {
		this.server = createServer((request, response) => {
			void this.handle(request, response);
		});
	}

	/** Starts listening; returns the URL to POST to. */
	public async start(): Promise<string> {
		this.server.listen(0, LOOPBACK);
		await once(this.server, "listening");
		const address = this.server.address();

		if (address === null || typeof address === "string") {
			throw new Error("Fake sink is not listening on a TCP port");
		}

		return `http://${LOOPBACK}:${address.port}${SINK_PATH}`;
	}

	/** Stops listening and drops open connections. */
	public async stop(): Promise<void> {
		this.server.closeAllConnections();
		this.server.close();
		await once(this.server, "close");
	}

	/**
	 * Records one POST and answers it as scripted.
	 * @param request The request.
	 * @param response The response.
	 */
	private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
		const text = await readText(request);
		const body: unknown = JSON.parse(text);
		const posted = postedSchema.parse(body);
		const index = this.received.length;
		this.received.push({ incidentId: posted.incident_id, summary: posted.summary, body });
		const open = (this.inFlight.get(posted.incident_id) ?? 0) + 1;
		this.inFlight.set(posted.incident_id, open);
		this.maxInFlightPerIncident = Math.max(this.maxInFlightPerIncident, open);
		const { status, delayMs } = this.answer(index, posted.incident_id);
		await new Promise((resolve) => {
			setTimeout(resolve, delayMs);
		});
		this.inFlight.set(posted.incident_id, open - 1);
		response.writeHead(status, { "Content-Type": "application/json" });
		response.end(JSON.stringify({ ok: status < 300 }));
	}
}

/**
 * One version of an incident in the sink's format.
 * @param id Incident id.
 * @param summary Distinguishes the versions.
 */
function version(id: string, summary: string): IncidentWire {
	const incident = new Incident(id, night(0), Classification.Intrusion, Cause.Person);
	incident.zones.push("Z12");
	incident.alarmIds.push("m-0000001");
	incident.summary = summary;

	return incident.toWire();
}

describe("IncidentSink", () => {
	let fake: FakeSinkServer | null = null;
	let stderr: MockInstance<typeof process.stderr.write>;

	beforeEach(() => {
		stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
	});

	afterEach(async () => {
		await fake?.stop();
		fake = null;
		vi.restoreAllMocks();
	});

	/**
	 * Starts a fake sink and a client pointed at it.
	 * @param answer Decides the answer to each POST.
	 */
	async function sinkAnswering(answer: (index: number, incidentId: string) => Answer): Promise<IncidentSink> {
		const server = new FakeSinkServer(answer);
		fake = server;
		const url = await server.start();

		return new IncidentSink(url);
	}

	it("POSTs the incident exactly as given and counts it", async () => {
		const sink = await sinkAnswering(() => ({ status: 201, delayMs: 0 }));
		const sent = version("inc-0001", "first");
		sink.publish(sent);
		await sink.drain();

		expect(fake?.received.map((post) => post.body)).toEqual([sent]);
		expect(sink.status).toEqual({ sent: 1, failed: 0 });
	});

	it("sends updates to one incident in order, one at a time, without holding up other incidents", async () => {
		const sink = await sinkAnswering((index) => ({ status: 200, delayMs: index === 0 ? SLOW_RESPONSE_MS : 0 }));
		sink.publish(version("inc-0001", "v1"));
		sink.publish(version("inc-0001", "v2"));
		sink.publish(version("inc-0002", "other"));
		sink.publish(version("inc-0001", "v3"));
		await sink.drain();
		const received = fake?.received ?? [];
		const ofFirst = received.filter((post) => post.incidentId === "inc-0001").map((post) => post.summary);
		const otherIndex = received.findIndex((post) => post.incidentId === "inc-0002");
		const v2Index = received.findIndex((post) => post.summary === "v2");

		expect(ofFirst).toEqual(["v1", "v2", "v3"]);
		expect(fake?.maxInFlightPerIncident).toBe(1);
		expect(otherIndex).toBeLessThan(v2Index);
		expect(sink.status).toEqual({ sent: 4, failed: 0 });
	});

	it("retries a failed POST and counts only the success", async () => {
		const sink = await sinkAnswering((index) => ({ status: index === 0 ? 500 : 200, delayMs: 0 }));
		const sent = version("inc-0001", "retried");
		sink.publish(sent);
		await sink.drain();

		expect(fake?.received.map((post) => post.body)).toEqual([sent, sent]);
		expect(sink.status).toEqual({ sent: 1, failed: 0 });
	});

	it(
		"gives up after every retry fails, counts the failure and says so",
		async () => {
			const sink = await sinkAnswering(() => ({ status: 503, delayMs: 0 }));
			sink.publish(version("inc-0001", "lost"));
			await sink.drain();

			expect(fake?.received).toHaveLength(ATTEMPTS);
			expect(sink.status).toEqual({ sent: 0, failed: 1 });
			expect(stderr).toHaveBeenCalledWith(expect.stringContaining("inc-0001 could not be sent"));
		},
		GIVE_UP_TIMEOUT_MS,
	);

	it("keeps sending updates published after an earlier drain", async () => {
		const sink = await sinkAnswering(() => ({ status: 200, delayMs: 0 }));
		sink.publish(version("inc-0001", "a"));
		await sink.drain();
		sink.publish(version("inc-0001", "b"));
		await sink.drain();

		expect(fake?.received.map((post) => post.summary)).toEqual(["a", "b"]);
	});
});
