import { describe, expect, it } from "vitest";
import { PatrolTracker } from "@/evidence/PatrolTracker";
import { FeedEventKind } from "@/gateway/FeedEvent";
import { GUARD_TAGS, RULES, SITE, blePing, decodeAs, night } from "@test/fixtures/FeedFixtures";

/** How far around an alarm the engine looks for a guard, from the rules. */
const WINDOW_MS = RULES.milliseconds("patrolWindowSeconds");

/** How many zones away a reader may be, from the rules. */
const REACH = RULES.value("patrolMaxZonesAway");

/** The two guards of the recorded patrols. */
const [FIRST_GUARD, SECOND_GUARD] = GUARD_TAGS;

/**
 * A tracker that has heard the given pings.
 * @param pings Gateway frames of patrol pings.
 */
function trackerHearing(...pings: string[]): PatrolTracker {
	const tracker = new PatrolTracker(SITE);

	for (const ping of pings) {
		tracker.record(decodeAs(FeedEventKind.PatrolPing, ping));
	}

	return tracker;
}

describe("PatrolTracker", () => {
	it("finds a guard heard at the zone inside the window", () => {
		const tracker = trackerHearing(blePing(night(0), FIRST_GUARD, "Z29"));
		const sighting = tracker.sightingNear("Z29", night(30) - WINDOW_MS, night(30) + WINDOW_MS, REACH);

		expect(sighting).toMatchObject({ tag: FIRST_GUARD, zone: "Z29", zonesAway: 0, at: night(0) });
	});

	it("finds a guard heard by the neighbouring reader, including across Z32 and Z01", () => {
		const tracker = trackerHearing(blePing(night(0), FIRST_GUARD, "Z32"));

		expect(tracker.sightingNear("Z01", night(0), night(1), REACH)).toMatchObject({ zone: "Z32", zonesAway: 1 });
	});

	it("ignores a guard too far along the fence", () => {
		const tracker = trackerHearing(blePing(night(0), FIRST_GUARD, "Z27"));

		expect(tracker.sightingNear("Z29", night(0), night(1), REACH)).toBeNull();
	});

	it("ignores a guard heard outside the window", () => {
		const tracker = trackerHearing(blePing(night(0), FIRST_GUARD, "Z29"));

		expect(tracker.sightingNear("Z29", night(1), night(100), REACH)).toBeNull();
	});

	it("prefers the nearest reader, then the strongest signal", () => {
		const tracker = trackerHearing(
			blePing(night(0), FIRST_GUARD, "Z30", -55),
			blePing(night(1), SECOND_GUARD, "Z29", -80),
			blePing(night(2), FIRST_GUARD, "Z29", -62),
		);

		expect(tracker.sightingNear("Z29", night(0), night(5), REACH)).toMatchObject({
			tag: FIRST_GUARD,
			zone: "Z29",
			rssi: -62,
		});
	});

	it("forgets pings older than ten minutes", () => {
		const tracker = trackerHearing(blePing(night(0), FIRST_GUARD, "Z29"), blePing(night(660), SECOND_GUARD, "Z05"));

		expect(tracker.sightingNear("Z29", night(-1), night(1), REACH)).toBeNull();
	});

	it("shows where each tag was last heard", () => {
		const tracker = trackerHearing(
			blePing(night(0), FIRST_GUARD, "Z29"),
			blePing(night(15), FIRST_GUARD, "Z30"),
			blePing(night(15), SECOND_GUARD, "Z29"),
		);

		expect(tracker.positions(night(10))).toEqual(
			expect.arrayContaining([
				{ tag: FIRST_GUARD, zone: "Z30", seenAtMs: night(15) },
				{ tag: SECOND_GUARD, zone: "Z29", seenAtMs: night(15) },
			]),
		);
		expect(tracker.positions(night(20))).toEqual([]);
	});
});
