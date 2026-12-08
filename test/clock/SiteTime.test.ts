import { describe, expect, it } from "vitest";
import { SiteTime } from "@/clock/SiteTime";
import { NIGHT_START_MS, night } from "@test/fixtures/FeedFixtures";

/** Site-time text, to the second, with the +05:30 offset every feed uses. */
const SITE_TEXT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+05:30$/u;

describe("SiteTime", () => {
	it("round-trips an instant through its text", () => {
		const text = SiteTime.format(night(41));

		expect(text).toMatch(SITE_TEXT);
		expect(SiteTime.parse(text)).toBe(night(41));
	});

	it("round-trips text written in site time", () => {
		const text = SiteTime.format(NIGHT_START_MS);

		expect(SiteTime.format(SiteTime.parse(text))).toBe(text);
	});

	it("writes UTC instants in site time, +05:30", () => {
		expect(SiteTime.format(Date.parse("2026-12-07T18:29:59Z"))).toBe("2026-12-07T23:59:59+05:30");
		expect(SiteTime.format(Date.parse("2026-12-07T18:30:00Z"))).toBe("2026-12-08T00:00:00+05:30");
	});

	it("reads feed timestamps with milliseconds and an offset", () => {
		expect(SiteTime.parse("2026-12-05T23:41:12.418+05:30")).toBe(Date.parse("2026-12-05T18:11:12.418Z"));
	});

	it("drops milliseconds when formatting", () => {
		expect(SiteTime.format(night(1) + 418)).toBe(SiteTime.format(night(1)));
	});

	it("gives the operator the time of day", () => {
		expect(SiteTime.clock(Date.parse("2026-12-05T18:11:12Z"))).toBe("23:41:12");
	});

	it("rejects text that is not a timestamp", () => {
		expect(() => SiteTime.parse("half past eleven")).toThrow(/Not a timestamp/u);
	});
});
