/**
 * Entry point of the proof of concept: reads the three settings from the environment, loads the
 * site plan from the sandbox host, then runs the engine on the live feed and serves the
 * control-room view.
 *
 * Optional, for testing against recorded nights: `FEED_PATH` replaces the default feed path
 * (`/v1/stream`) with a history replay such as `/v1/history?from=…&to=…&speed=10`, and
 * `REPLAY_REPORT` names a file to write the final snapshot to when that replay ends.
 */
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Settings } from "@/config/Settings";
import { ControlRoomServer } from "@/control-room/ControlRoomServer";
import { Engine } from "@/engine/Engine";
import { CameraClient } from "@/evidence/camera/CameraClient";
import { FeedClient } from "@/gateway/FeedClient";
import { FeedDecoder } from "@/gateway/FeedDecoder";
import { IncidentSink } from "@/incidents/IncidentSink";
import { Rules } from "@/incidents/Rules";
import { SiteRules } from "@/incidents/SiteRules";
import { SiteMap } from "@/site/SiteMap";

/** Path of the live feed on the sandbox host (integration gateway document). */
const LIVE_FEED_PATH = "/v1/stream";

/** Path prefix of the history replay, whose connections must resume rather than overlap. */
const HISTORY_FEED_PREFIX = "/v1/history";

/** Longest wall-clock pause between attempts to load the site plan at start-up, in milliseconds. */
const SITE_RETRY_MAX_MS = 5_000;

/**
 * Loads the site plan, retrying until the sandbox host answers: the container may start
 * before the host is reachable, and nothing can be decided without the plan.
 * @param sandboxUrl Base address of the sandbox host.
 */
async function loadSite(sandboxUrl: string): Promise<SiteMap> {
	let delay = 250;

	for (;;) {
		try {
			const response = await fetch(`${sandboxUrl}/v1/site`, { headers: { Accept: "application/json" } });

			if (!response.ok) {
				throw new Error(`HTTP ${response.status}`);
			}

			const geoJson: unknown = await response.json();

			return SiteMap.fromGeoJson(geoJson);
		} catch (error) {
			const reason = error instanceof Error ? error.message : String(error);
			process.stderr.write(`site plan not available yet (${reason}); retrying\n`);
			await new Promise((resolve) => {
				setTimeout(resolve, delay);
			});
			delay = Math.min(delay * 2, SITE_RETRY_MAX_MS);
		}
	}
}

/**
 * Builds the address for the next feed connection.
 * @param settings Runtime settings.
 * @param feedPath Feed path and query.
 * @param lastGatewayTime Gateway time of the last message received, or null before the first.
 */
function feedUrl(settings: Settings, feedPath: string, lastGatewayTime: string | null): string {
	if (!feedPath.startsWith(HISTORY_FEED_PREFIX) || lastGatewayTime === null) {
		return settings.webSocketUrl(feedPath);
	}

	const [path, query] = feedPath.split("?");
	const parameters = new URLSearchParams(query);
	parameters.set("from", lastGatewayTime);

	return settings.webSocketUrl(`${path ?? HISTORY_FEED_PREFIX}?${parameters.toString()}`);
}

/**
 * Ends a history replay: waits for the sink, and when `REPLAY_REPORT` names a file, writes the
 * final snapshot there and exits so that whole nights can be run and scored unattended.
 * @param engine The engine that consumed the replay.
 * @param sink The incident sink, drained before reporting.
 * @param server The control-room server, stopped before exiting.
 */
async function finishReplay(engine: Engine, sink: IncidentSink, server: ControlRoomServer): Promise<void> {
	await sink.drain();
	process.stdout.write(`replay ended; ${sink.status.sent} incident updates sent, ${sink.status.failed} failed\n`);
	const reportPath = process.env["REPLAY_REPORT"];

	if (reportPath === undefined) {
		return;
	}

	const report = JSON.stringify(engine.snapshot(), null, "\t");
	await writeFile(reportPath, report, "utf8");
	await server.stop();
	process.exit(0);
}

/** Wires the parts together and starts them. */
async function main(): Promise<void> {
	const settings = Settings.fromEnvironment(process.env);
	const feedPath = process.env["FEED_PATH"] ?? LIVE_FEED_PATH;
	const replaying = feedPath.startsWith(HISTORY_FEED_PREFIX);
	const rules = Rules.load(new URL("../data/rules.json", import.meta.url));
	const siteRules = SiteRules.load(new URL("../data/site-rules.json", import.meta.url));
	const site = await loadSite(settings.sandboxUrl);
	const cameras = new CameraClient(settings.sandboxUrl);
	const sink = new IncidentSink(settings.incidentSinkUrl);
	const engine = new Engine({
		site,
		rules,
		siteRules,
		cameras,
		publisher: sink,
		stills: (path) => cameras.still(path),
	});
	const decoder = new FeedDecoder(site);
	const webRoot = join(import.meta.dirname, "web");
	const server = await ControlRoomServer.create({ source: engine, webRoot, logger: false });
	const address = await server.start(settings.port);
	process.stdout.write(`control room at ${address}\n`);

	const feed = new FeedClient({
		url: (lastGatewayTime) => feedUrl(settings, feedPath, lastGatewayTime),
		overlap: !replaying,
		onFrame: (frame) => {
			engine.handle(decoder.decode(frame, Date.now()));
		},
		onStatus: (status) => {
			engine.feedStatus(status);
		},
		...(replaying
			? {
					onEnd: (): void => {
						void finishReplay(engine, sink, server);
					},
				}
			: {}),
	});
	feed.start();

	/** Stops the feed and the server when the container is asked to stop. */
	const shutDown = (): void => {
		feed.stop();
		void server.stop().then(() => process.exit(0));
	};

	process.on("SIGTERM", shutDown);
	process.on("SIGINT", shutDown);
}

await main();
