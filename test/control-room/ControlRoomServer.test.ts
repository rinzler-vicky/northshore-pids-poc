import { once } from "node:events";
import type { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { acknowledgePath, ApiPath, SNAPSHOT_EVENT } from "@/control-room/ControlRoomApi";
import type { ControlRoomSnapshot } from "@/control-room/ControlRoomSnapshot";
import { ControlRoomServer } from "@/control-room/ControlRoomServer";
import type { SitePlan } from "@/control-room/SitePlan";
import { Classification } from "@/incidents/Classification";
import { FakeSource, incident, snapshot, STILL, STILL_PATH, WEB_SOURCE_ROOT } from "@test/fixtures/ControlRoomFixtures";

/** Fence zones on the simulated site plan. */
const SITE_ZONES = 32;

/** Cameras on the simulated site plan. */
const SITE_CAMERAS = 8;

/** Blank line that ends an SSE event (HTML living standard, server-sent events). */
const EVENT_END = "\n\n";

/** One SSE event as the browser would receive it. */
interface ReceivedEvent {
	event: string;
	data: unknown;
}

/**
 * Reads SSE events off a response stream one at a time, skipping heartbeat comments, without
 * closing the stream between reads.
 */
class SseReader {
	private buffer = "";

	/**
	 * @param stream The response body stream; read from now on.
	 */
	public constructor(private readonly stream: Readable) {
		stream.setEncoding("utf8");
		stream.on("data", (chunk: string) => {
			this.buffer += chunk;
		});
	}

	/** Waits for the next event that carries data. */
	public async next(): Promise<ReceivedEvent> {
		for (;;) {
			const end = this.buffer.indexOf(EVENT_END);

			if (end === -1) {
				await once(this.stream, "data");
				continue;
			}

			const block = this.buffer.slice(0, end).split("\n");

			this.buffer = this.buffer.slice(end + EVENT_END.length);

			const event = block.find((line) => line.startsWith("event: "))?.slice("event: ".length);
			const data = block.find((line) => line.startsWith("data: "))?.slice("data: ".length);

			if (event !== undefined && data !== undefined) {
				const parsed: unknown = JSON.parse(data);

				return { event, data: parsed };
			}
		}
	}

	/** Closes the stream, as a browser leaving the page does. */
	public close(): void {
		this.stream.destroy();
	}
}

describe("ControlRoomServer", () => {
	let source: FakeSource;
	let server: ControlRoomServer;

	beforeEach(async () => {
		source = new FakeSource(snapshot([incident("inc-0001", Classification.Intrusion, 2)]));
		server = await ControlRoomServer.create({ source, webRoot: WEB_SOURCE_ROOT, logger: false });
	});

	afterEach(async () => {
		await server.stop();
	});

	it("answers the health probe", async () => {
		const response = await server.inject({ method: "GET", url: ApiPath.Health });

		expect(response.statusCode).toBe(200);
		expect(response.json()).toEqual({ status: "ok" });
	});

	it("serves the current snapshot", async () => {
		const response = await server.inject({ method: "GET", url: ApiPath.Snapshot });
		const body: unknown = response.json();

		expect(response.statusCode).toBe(200);
		expect(body).toEqual(source.snapshot());
	});

	it("serves the validated site plan", async () => {
		const response = await server.inject({ method: "GET", url: ApiPath.Site });
		const plan = response.json<SitePlan>();

		expect(response.statusCode).toBe(200);
		expect(plan.fenceZones).toHaveLength(SITE_ZONES);
		expect(plan.cameras).toHaveLength(SITE_CAMERAS);
		expect(plan.fenceZones[0]?.zone).toBe("Z01");
	});

	it("refuses to start with a site plan it cannot draw", async () => {
		const broken = new FakeSource();

		broken.siteGeoJson = (): unknown => ({ type: "FeatureCollection", features: [{ kind: "mystery" }] });

		await expect(
			ControlRoomServer.create({ source: broken, webRoot: WEB_SOURCE_ROOT, logger: false }),
		).rejects.toThrow();
	});

	it("forwards an acknowledgement for a known incident", async () => {
		const response = await server.inject({ method: "POST", url: acknowledgePath("inc-0001") });

		expect(response.statusCode).toBe(204);
		expect(source.acknowledged).toEqual(["inc-0001"]);
	});

	it("refuses to acknowledge an incident that is not in the snapshot", async () => {
		const response = await server.inject({ method: "POST", url: acknowledgePath("inc-9999") });

		expect(response.statusCode).toBe(404);
		expect(source.acknowledged).toEqual([]);
	});

	it("sends the full snapshot as the first event of the stream", async () => {
		const response = await server.inject({
			method: "GET",
			url: ApiPath.Events,
			headers: { accept: "text/event-stream" },
			payloadAsStream: true,
		});
		const reader = new SseReader(response.stream());
		const first = await reader.next();

		reader.close();

		expect(response.headers["content-type"]).toContain("text/event-stream");
		expect(first.event).toBe(SNAPSHOT_EVENT);
		expect(first.data).toEqual(source.snapshot());
	});

	it("pushes a change to an open stream", async () => {
		const response = await server.inject({
			method: "GET",
			url: ApiPath.Events,
			headers: { accept: "text/event-stream" },
			payloadAsStream: true,
		});
		const reader = new SseReader(response.stream());

		await reader.next();

		const changed: ControlRoomSnapshot = { ...source.snapshot(), siteTimeMs: 1 };

		source.emit(changed);

		const second = await reader.next();

		reader.close();

		expect(second.data).toEqual(changed);
	});

	it("relays a camera still under an inert content policy", async () => {
		const response = await server.inject({ method: "GET", url: `${ApiPath.Stills}${STILL_PATH}` });

		expect(response.statusCode).toBe(200);
		expect(response.headers["content-type"]).toBe(STILL.contentType);
		expect(response.headers["content-security-policy"]).toContain("default-src 'none'");
		expect(response.rawPayload.equals(STILL.body)).toBe(true);
	});

	it("answers 502 when the camera host fails", async () => {
		const response = await server.inject({ method: "GET", url: `${ApiPath.Stills}/v1/stills/C9-1.svg` });

		expect(response.statusCode).toBe(502);
	});

	it("rejects still paths with characters a plain camera-host path never has", async () => {
		const response = await server.inject({ method: "GET", url: `${ApiPath.Stills}/v1/%5C..%5Csecrets` });

		expect(response.statusCode).toBe(400);
	});

	it("serves the page with a same-origin-only content policy", async () => {
		const response = await server.inject({ method: "GET", url: "/" });

		expect(response.statusCode).toBe(200);
		expect(response.headers["content-type"]).toContain("text/html");
		expect(response.headers["content-security-policy"]).toContain("default-src 'self'");
		expect(response.body).toContain('id="map"');
	});

	it("lets go of the source when stopped", async () => {
		const own = new FakeSource();
		const ownServer = await ControlRoomServer.create({ source: own, webRoot: WEB_SOURCE_ROOT, logger: false });

		expect(own.listenerCount).toBe(1);

		await ownServer.stop();

		expect(own.listenerCount).toBe(0);
	});
});
