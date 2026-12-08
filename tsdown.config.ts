/**
 * Build: the Node entry points (the service and the control-room demo) as ESM in `dist/`, and the
 * control-room browser client as one ESM bundle in `dist/web/` with its page and stylesheet copied
 * alongside. `@/…` aliases resolve from tsconfig `paths`; runtime `dependencies` stay external
 * because the image installs them.
 */
import { defineConfig } from "tsdown";

/** Source folder of the browser client. */
const WEB_SOURCE = "src/control-room/web";

/** Output folder the control-room server serves the page from (`dist/web`, next to `dist/main.mjs`). */
const WEB_OUT = "dist/web";

export default defineConfig([
	{
		name: "node",
		entry: { main: "src/main.ts", "demo-control-room": "tools/demo-control-room/main.ts" },
		platform: "node",
		format: "esm",
		outDir: "dist",
	},
	{
		name: "web",
		entry: { app: `${WEB_SOURCE}/main.ts` },
		platform: "browser",
		format: "esm",
		// Evergreen control-room browsers: the client relies on top-level await and Map.groupBy.
		target: "es2024",
		outDir: WEB_OUT,
		copy: [{ from: [`${WEB_SOURCE}/index.html`, `${WEB_SOURCE}/styles.css`], to: WEB_OUT }],
	},
]);
