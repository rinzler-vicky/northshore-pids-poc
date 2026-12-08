/**
 * The control room runs on an isolated network: the page must not reference any external URL (no
 * CDN, tiles or fonts). XML namespace identifiers look like URLs but are never fetched, so they pass.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ControlRoomServer } from "@/control-room/ControlRoomServer";
import { FakeSource, WEB_BUILD_ROOT, WEB_SOURCE_ROOT } from "@test/fixtures/ControlRoomFixtures";

/** Anything that looks like an absolute web URL. */
const URL_PATTERN = /https?:\/\/[^\s"'`)<>]+/g;

/** Namespace identifiers (W3C) that appear in SVG code and are never fetched. */
const NAMESPACES: ReadonlySet<string> = new Set([
	"http://www.w3.org/2000/svg",
	"http://www.w3.org/1999/xlink",
	"http://www.w3.org/1999/xhtml",
]);

/** Paths the browser loads for the page shell. */
const SERVED_PATHS = ["/", "/index.html", "/styles.css"];

/**
 * External URLs in a text, namespace identifiers excepted.
 * @param text Page source.
 */
function externalUrls(text: string): string[] {
	return [...text.matchAll(URL_PATTERN)].map(([url]) => url).filter((url) => !NAMESPACES.has(url));
}

/**
 * Every file directly in a folder, with its text.
 * @param folder Folder to read.
 */
function filesIn(folder: string): [string, string][] {
	return readdirSync(folder, { withFileTypes: true })
		.filter((entry) => entry.isFile())
		.map((entry) => [entry.name, readFileSync(join(folder, entry.name), "utf8")]);
}

describe("control-room page sources", () => {
	let server: ControlRoomServer;

	beforeAll(async () => {
		server = await ControlRoomServer.create({ source: new FakeSource(), webRoot: WEB_SOURCE_ROOT, logger: false });
	});

	afterAll(async () => {
		await server.stop();
	});

	it("finds the namespace exception and nothing else in a sample", () => {
		expect(externalUrls('xmlns="http://www.w3.org/2000/svg" src="https://cdn.example.com/x.js"')).toEqual([
			"https://cdn.example.com/x.js",
		]);
	});

	it.each(filesIn(WEB_SOURCE_ROOT))("source %s references no external URL", (_name, text) => {
		expect(externalUrls(text)).toEqual([]);
	});

	it.each(SERVED_PATHS)("served %s references no external URL", async (path) => {
		const response = await server.inject({ method: "GET", url: path });

		expect(response.statusCode).toBe(200);
		expect(externalUrls(response.body)).toEqual([]);
	});

	it.skipIf(!existsSync(WEB_BUILD_ROOT))("built bundle in dist/web references no external URL", () => {
		for (const [name, text] of filesIn(WEB_BUILD_ROOT)) {
			expect(externalUrls(text), name).toEqual([]);
		}
	});
});
