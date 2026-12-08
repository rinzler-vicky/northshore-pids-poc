/**
 * Camera trial CLI: replays a window of history and reports what one camera sees on one zone,
 * to measure how the camera API behaves under a sped-up replay (the cameras follow the replay).
 *
 * Flags (all optional except --from/--to/--camera/--zone; nothing waits for input):
 *   --from, --to     ISO 8601 site times bounding the replay window
 *   --speed          replay speed 1..20 (default 10)
 *   --camera         camera id, e.g. C4
 *   --zone           zone to watch, e.g. Z12
 *   --trigger-level  point the camera only when an alarm at or above this level arrives on the
 *                    zone; omit to point it as soon as the replay starts
 *   --poll-ms        wall-clock gap between detection reads (default 300)
 * Prints one JSON line per event. Requires SANDBOX_URL in the environment.
 */
import { parseArgs } from "node:util";
import WebSocket from "ws";

/** Controller B reports intensity 0..1; controller A reports level 0..100. */
const CONTROLLER_B_INTENSITY_SCALE = 100;

/** Loose shape of the envelopes this tool reads. */
interface Envelope {
	id: string;
	gw_ts: string;
	src: string;
	msg: { type?: string; event?: string; zone?: number; zone_id?: string; level?: number; intensity?: number };
}

/**
 * Prints one event as a JSON line, stamped with wall-clock seconds since the tool started.
 * @param startedAt Wall-clock start of the trial, epoch milliseconds.
 * @param event What happened.
 */
function emit(startedAt: number, event: Record<string, unknown>): void {
	const wallSeconds = Number(((Date.now() - startedAt) / 1000).toFixed(2));
	process.stdout.write(`${JSON.stringify({ wallSeconds, ...event })}\n`);
}

/**
 * Tells whether an envelope is an alarm on the watched zone, and at what level.
 * @param envelope A gateway envelope.
 * @param zone Zone name being watched, e.g. `Z12` (controller A) or `Z24` (controller B's `E-06`).
 * @returns The level on the 0..100 scale, or null when it is not an alarm on that zone.
 */
function alarmLevelOn(envelope: Envelope, zone: string): number | null {
	const zoneNumber = Number(zone.slice(1));
	const message = envelope.msg;

	if (message.type === "ALARM" && message.zone === zoneNumber) {
		return message.level ?? null;
	}

	/** Controller B's first zone, E-01, is Z19 on the site plan. */
	const controllerBFirstZone = 19;
	const eastRef = `E-${String(zoneNumber - controllerBFirstZone + 1).padStart(2, "0")}`;

	if (message.event === "alm" && message.zone_id === eastRef) {
		return (message.intensity ?? 0) * CONTROLLER_B_INTENSITY_SCALE;
	}

	return null;
}

/** Parses the flags and runs the trial until the replay window ends. */
async function main(): Promise<void> {
	const { values } = parseArgs({
		options: {
			from: { type: "string" },
			to: { type: "string" },
			speed: { type: "string", default: "10" },
			camera: { type: "string" },
			zone: { type: "string" },
			"trigger-level": { type: "string" },
			"poll-ms": { type: "string", default: "300" },
		},
	});
	const baseUrl = process.env["SANDBOX_URL"]?.replace(/\/+$/u, "");
	const { from, to, camera, zone } = values;

	if (baseUrl === undefined || from === undefined || to === undefined || camera === undefined || zone === undefined) {
		throw new Error("SANDBOX_URL, --from, --to, --camera and --zone are required");
	}

	const startedAt = Date.now();
	const triggerLevel = values["trigger-level"] === undefined ? null : Number(values["trigger-level"]);
	const query = new URLSearchParams({ from, to, speed: values.speed });
	const socket = new WebSocket(`${baseUrl.replace(/^http/u, "ws")}/v1/history?${query.toString()}`);
	let pointed = false;
	let lastSiteTime = from;
	let lastReading = "";

	/** Points the camera and reports the gateway's answer. */
	const point = async (): Promise<void> => {
		pointed = true;
		const response = await fetch(`${baseUrl}/v1/cameras/${camera}/look`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ zone }),
		});
		const body = await response.text();
		emit(startedAt, { event: "look", siteTime: lastSiteTime, status: response.status, body });
	};

	/** Reads the camera once and reports the reading when it differs from the previous one. */
	const read = async (): Promise<void> => {
		if (!pointed) {
			return;
		}

		const response = await fetch(`${baseUrl}/v1/cameras/${camera}/detection`);
		const body = await response.text();
		const label = /"label": "([a-z]+)"/u.exec(body)?.[1] ?? body;
		const confidence = Number(/"confidence": ([\d.]+)/u.exec(body)?.[1] ?? 0);
		/** Readings are reported again only when the label changes or confidence moves a band of this width. */
		const confidenceBand = 0.25;
		const summary = `${response.status} ${label} ${Math.floor(confidence / confidenceBand)}`;

		if (summary !== lastReading) {
			lastReading = summary;
			emit(startedAt, { event: "detection", siteTime: lastSiteTime, status: response.status, body });
		}
	};

	const poller = setInterval(() => {
		void read();
	}, Number(values["poll-ms"]));

	socket.on("open", () => {
		emit(startedAt, { event: "replay-open" });

		if (triggerLevel === null) {
			void point();
		}
	});
	socket.on("message", (data: Buffer) => {
		const envelope = JSON.parse(data.toString("utf8")) as Envelope;
		lastSiteTime = envelope.gw_ts;
		const level = alarmLevelOn(envelope, zone);

		if (level === null) {
			return;
		}

		emit(startedAt, { event: "alarm", siteTime: envelope.gw_ts, id: envelope.id, level });

		if (!pointed && triggerLevel !== null && level >= triggerLevel) {
			void point();
		}
	});

	await new Promise<void>((resolve) => {
		socket.on("close", (code: number) => {
			clearInterval(poller);
			emit(startedAt, { event: "replay-closed", code, siteTime: lastSiteTime });
			resolve();
		});
	});
}

await main();
