/**
 * Capture CLI: records the sandbox feeds to disk, untouched, so development can continue offline.
 *
 * Commands (every value is a flag; nothing waits for input):
 *   static                      save site, cameras, register and the plant documents
 *   history [--night N|all]     record replayed nights (1..7 = 1 to 7 Dec 2026) at --speed (default 20)
 *   stream                      record the live feed until stopped, reconnecting on close
 *
 * Common flags: --out <dir> (default data/captures), --json (machine-readable summary on stdout).
 * Requires SANDBOX_URL in the environment.
 */
import { createWriteStream, type WriteStream } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import WebSocket from "ws";

/** Number of nights the sandbox can replay (1 to 7 Dec 2026, per the integration gateway document). */
const NIGHT_COUNT = 7;

/** Fastest replay the gateway accepts (integration gateway document: "speed is 1 to 20"). */
const MAX_REPLAY_SPEED = 20;

/** Site timezone offset used in every timestamp of the feed (India Standard Time). */
const SITE_UTC_OFFSET = "+05:30";

/** WebSocket close code for a normal, intentional close (RFC 6455 section 7.4.1). */
const NORMAL_CLOSE_CODE = 1000;

/** Longest pause before the live recorder reconnects, in milliseconds. */
const MAX_RECONNECT_DELAY_MS = 30_000;

/** Plant documents listed on the sandbox home page, served as Markdown under /v1/docs/{name}. */
const DOCUMENT_NAMES = [
	"integration-gateway.md",
	"pids-controller-protocol-v1.2.md",
	"camera-api.md",
	"patrol-tags.md",
	"weather-station.md",
];

/** Outcome of one recording, reported to the operator and to `--json` consumers. */
interface RecordingSummary {
	/** File the frames were written to. */
	file: string;
	/** Frames written. */
	frames: number;
	/** WebSocket close code, or null if the socket errored before closing. */
	closeCode: number | null;
	/** Close reason text sent by the gateway. */
	closeReason: string;
	/** Wall-clock duration of the recording in seconds. */
	wallSeconds: number;
}

/**
 * Records sandbox feeds to JSONL files, one raw gateway frame per line.
 * Invariant: frames are written exactly as received; nothing is parsed or reordered.
 */
class Recorder {
	private readonly baseUrl: string;

	private readonly outDir: string;

	/**
	 * @param baseUrl Sandbox base address without a trailing slash.
	 * @param outDir Directory the captures are written into; created on demand.
	 */
	public constructor(baseUrl: string, outDir: string) {
		this.baseUrl = baseUrl.replace(/\/+$/u, "");
		this.outDir = outDir;
	}

	/**
	 * Saves the static resources (site plan, cameras, register, documents) under `static/`.
	 * @returns Paths of the files written.
	 */
	public async saveStatic(): Promise<string[]> {
		const staticDir = join(this.outDir, "static");
		await mkdir(staticDir, { recursive: true });

		const resources: [path: string, accept: string, file: string][] = [
			["/v1/site", "application/geo+json, application/json", "site.geojson"],
			["/v1/cameras", "application/json", "cameras.json"],
			["/v1/register", "text/csv", "register.csv"],
			["/v1/docs", "application/json", "docs.json"],
			...DOCUMENT_NAMES.map((name): [string, string, string] => [`/v1/docs/${name}`, "text/markdown", name]),
		];
		const written: string[] = [];

		for (const [path, accept, file] of resources) {
			const response = await fetch(`${this.baseUrl}${path}`, { headers: { Accept: accept } });

			if (!response.ok) {
				throw new Error(`GET ${path} failed with HTTP ${String(response.status)}`);
			}

			const body = await response.text();
			const target = join(staticDir, file);
			await writeFile(target, body, "utf8");
			written.push(target);
		}

		return written;
	}

	/**
	 * Records one replayed night (22:00 to 04:00 site time) until the gateway closes the socket.
	 * @param night Night number, 1 = the night starting 1 Dec 2026.
	 * @param speed Replay speed, 1 to 20.
	 */
	public async recordNight(night: number, speed: number): Promise<RecordingSummary> {
		const startDay = String(night).padStart(2, "0");
		const endDay = String(night + 1).padStart(2, "0");
		const to = `2026-12-${endDay}T04:00:00${SITE_UTC_OFFSET}`;
		const file = join(this.outDir, `history-2026-12-${startDay}.jsonl`);
		await mkdir(this.outDir, { recursive: true });
		const seen = new Set<string>();
		const total: RecordingSummary = { file, frames: 0, closeCode: null, closeReason: "", wallSeconds: 0 };
		let from = `2026-12-${startDay}T22:00:00${SITE_UTC_OFFSET}`;

		// The gateway drops every connection after about 46 s, so a night is recorded as a chain
		// of sessions, each resuming from the last gateway timestamp seen.
		for (;;) {
			const query = new URLSearchParams({ from, to, speed: String(speed) });
			const sink = createWriteStream(file, { flags: seen.size === 0 ? "w" : "a" });
			const cursor = { lastGatewayTime: from };
			const session = await this.recordSocket(`/v1/history?${query.toString()}`, sink, file, seen, cursor);
			total.frames += session.frames;
			total.wallSeconds += session.wallSeconds;
			total.closeCode = session.closeCode;
			total.closeReason = session.closeReason;

			if (session.frames === 0 || session.closeCode === NORMAL_CLOSE_CODE) {
				return total;
			}

			from = cursor.lastGatewayTime;
		}
	}

	/**
	 * Records the live feed, appending across reconnects, until the process is stopped.
	 * @param onSession Called with the summary of each connection as it ends.
	 */
	public async recordLive(onSession: (summary: RecordingSummary) => void): Promise<never> {
		const file = join(this.outDir, "stream-live.jsonl");
		await mkdir(this.outDir, { recursive: true });
		const seen = new Set<string>();
		const cursor = { lastGatewayTime: "" };
		let delayMs = 0;

		for (;;) {
			const sink = createWriteStream(file, { flags: "a" });
			const summary = await this.recordSocket("/v1/stream", sink, file, seen, cursor);
			onSession(summary);
			// A session that delivered frames reconnects at once (the live night keeps moving);
			// an empty one backs off so a closed sandbox is not hammered.
			delayMs = summary.frames > 0 ? 0 : Math.min(Math.max(delayMs, 500) * 2, MAX_RECONNECT_DELAY_MS);
			await new Promise((resolve) => setTimeout(resolve, delayMs));
		}
	}

	/**
	 * Opens one WebSocket and writes every new frame to `sink` until the socket closes.
	 * @param path Path and query under the sandbox base address.
	 * @param sink Open file stream; closed by this method.
	 * @param file Path of `sink`, for the summary.
	 * @param seen Envelope ids already written; frames with a known id are skipped, new ids are added.
	 * @param cursor Updated with the gateway timestamp of the latest frame, for resuming.
	 * @param cursor.lastGatewayTime Gateway timestamp of the latest frame written.
	 */
	private recordSocket(
		path: string,
		sink: WriteStream,
		file: string,
		seen: Set<string>,
		cursor: { lastGatewayTime: string },
	): Promise<RecordingSummary> {
		const url = `${this.baseUrl.replace(/^http/u, "ws")}${path}`;
		const startedAt = Date.now();
		const socket = new WebSocket(url);
		let frames = 0;

		return new Promise((resolve) => {
			/**
			 * Closes the file and reports how the connection ended.
			 * @param closeCode WebSocket close code, or null when the socket never opened.
			 * @param closeReason Reason text from the gateway or the error message.
			 */
			const finish = (closeCode: number | null, closeReason: string): void => {
				sink.end(() => {
					resolve({ file, frames, closeCode, closeReason, wallSeconds: (Date.now() - startedAt) / 1000 });
				});
			};

			socket.on("message", (data: Buffer) => {
				const raw = data.toString("utf8");
				const envelope = JSON.parse(raw) as { id?: unknown; gw_ts?: unknown };
				const id = typeof envelope.id === "string" ? envelope.id : raw;

				if (seen.has(id)) {
					return;
				}

				seen.add(id);

				if (typeof envelope.gw_ts === "string") {
					cursor.lastGatewayTime = envelope.gw_ts;
				}

				sink.write(`${raw}\n`);
				frames += 1;
			});
			socket.on("close", (code: number, reason: Buffer) => {
				finish(code, reason.toString());
			});
			socket.on("error", (error: Error) => {
				process.stderr.write(`socket error on ${path}: ${error.message}\n`);

				if (socket.readyState !== WebSocket.OPEN) {
					finish(null, error.message);
				}
			});
		});
	}
}

/**
 * Prints a result for humans, or as one JSON line when `--json` was given.
 * @param asJson Whether machine output was requested.
 * @param value The result to print.
 */
function report(asJson: boolean, value: unknown): void {
	process.stdout.write(`${JSON.stringify(value, null, asJson ? 0 : 2)}\n`);
}

/** Parses the command line and runs the requested capture. */
async function main(): Promise<void> {
	const { values, positionals } = parseArgs({
		allowPositionals: true,
		options: {
			night: { type: "string", default: "all" },
			speed: { type: "string", default: String(MAX_REPLAY_SPEED) },
			out: { type: "string", default: "data/captures" },
			json: { type: "boolean", default: false },
		},
	});
	const command = positionals[0];
	const baseUrl = process.env["SANDBOX_URL"];

	if (baseUrl === undefined || baseUrl === "") {
		throw new Error("SANDBOX_URL is not set; put it in .env or the environment");
	}

	const recorder = new Recorder(baseUrl, values.out);

	if (command === "static") {
		const written = await recorder.saveStatic();
		report(values.json, { written });

		return;
	}

	if (command === "history") {
		const speed = Number(values.speed);
		const nights =
			values.night === "all"
				? Array.from({ length: NIGHT_COUNT }, (_, index) => index + 1)
				: [Number(values.night)];
		const invalidNight = nights.some((night) => !Number.isInteger(night) || night < 1 || night > NIGHT_COUNT);

		if (invalidNight || !(speed >= 1 && speed <= MAX_REPLAY_SPEED)) {
			throw new Error(`--night must be 1..${String(NIGHT_COUNT)} or all, --speed 1..${String(MAX_REPLAY_SPEED)}`);
		}

		const summaries = await Promise.all(nights.map((night) => recorder.recordNight(night, speed)));
		report(values.json, { summaries });

		return;
	}

	if (command === "stream") {
		await recorder.recordLive((summary) => {
			report(true, summary);
		});
	}

	throw new Error("command must be one of: static, history, stream (see the header of tools/capture/main.ts)");
}

await main();
