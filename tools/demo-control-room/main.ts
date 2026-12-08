/**
 * Control-room demo: serves the real control-room view from a scripted night instead of the engine,
 * so the view can be seen and tested on its own. Built by `npm run build` to `dist/demo-control-room.mjs`
 * (next to `dist/web/`) and started with `npm run demo`.
 *
 * Flags (nothing waits for input):
 *   --port <n>     TCP port to listen on (default 8080)
 *   --speed <n>    site seconds per real second (default 10, like the gateway replay)
 *   --site <path>  site plan GeoJSON (default test/fixtures/site.geojson)
 *   --json         print the start-up line as JSON for scripts
 */
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { SiteTime } from "@/clock/SiteTime";
import { ControlRoomServer } from "@/control-room/ControlRoomServer";
import { parseSitePlan } from "@/control-room/SitePlan";
import { DemoScenario } from "./DemoScenario";
import { DemoSource } from "./DemoSource";

/** Port when `--port` is not given. */
const DEFAULT_PORT = "8080";

/** Replay speed when `--speed` is not given: the gateway replays history at 10×. */
const DEFAULT_SPEED = "10";

/** Site plan when `--site` is not given: the simulated plan committed for tests. */
const DEFAULT_SITE = "test/fixtures/site.geojson";

/** Highest valid TCP port. */
const MAX_PORT = 65_535;

/** Real milliseconds between two clock advances; four per second matches the view's update rate. */
const TICK_MS = 250;

/** Site instant the demo night starts at. */
const NIGHT_START = "2026-12-05T23:30:00+05:30";

/** Bundled browser client the server needs; its absence means the build has not run. */
const CLIENT_BUNDLE = "app.js";

/**
 * Reads and validates the flags.
 * @throws {Error} If a flag is unknown or a value is out of range, naming the flag.
 */
function readFlags(): { port: number; speed: number; site: string; json: boolean } {
	const { values } = parseArgs({
		options: {
			port: { type: "string", default: DEFAULT_PORT },
			speed: { type: "string", default: DEFAULT_SPEED },
			site: { type: "string", default: DEFAULT_SITE },
			json: { type: "boolean", default: false },
		},
		strict: true,
	});
	const port = Number(values.port);
	const speed = Number(values.speed);

	if (!Number.isInteger(port) || port < 0 || port > MAX_PORT) {
		throw new Error(`--port must be an integer from 0 to ${MAX_PORT}, got "${values.port}"`);
	}

	if (!(speed > 0)) {
		throw new Error(`--speed must be a positive number, got "${values.speed}"`);
	}

	return { port, speed, site: resolve(values.site), json: values.json };
}

/** Starts the demo and runs until SIGINT or SIGTERM. */
async function main(): Promise<void> {
	const flags = readFlags();
	const webRoot = join(import.meta.dirname, "web");

	if (!existsSync(join(webRoot, CLIENT_BUNDLE))) {
		throw new Error(`No browser client in ${webRoot}; run "npm run build" first`);
	}

	const text = await readFile(flags.site, "utf8");
	const geoJson: unknown = JSON.parse(text);
	const start = SiteTime.parse(NIGHT_START);
	const source = new DemoSource(geoJson, parseSitePlan(geoJson), start);
	const scenario = new DemoScenario(source, start);

	scenario.advance(start);

	const server = await ControlRoomServer.create({ source, webRoot, logger: false });
	const url = await server.start(flags.port);
	let siteTime = start;
	const ticker = setInterval(() => {
		siteTime += TICK_MS * flags.speed;
		scenario.advance(siteTime);
	}, TICK_MS);

	/** Stops the clock and the server; Node exits once nothing else is pending. */
	const shutdown = (): void => {
		clearInterval(ticker);
		server.stop().catch((error: unknown) => {
			process.exitCode = 1;
			console.error(error);
		});
	};

	process.once("SIGINT", shutdown);
	process.once("SIGTERM", shutdown);
	console.log(
		flags.json
			? JSON.stringify({ url, speed: flags.speed })
			: `Control-room demo at ${url} (site clock ×${flags.speed}). Ctrl+C to stop.`,
	);
}

await main();
