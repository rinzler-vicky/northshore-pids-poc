import { describe, expect, it } from "vitest";
import { AnimalSightings } from "@/evidence/AnimalSightings";
import { RULES, SITE, night } from "@test/fixtures/FeedFixtures";

/** How long a confirmed animal explains its neighbours' alarms, from the rules. */
const WINDOW_MS = RULES.milliseconds("animalNearbySeconds");

/** How many zones away it still explains them, from the rules. */
const REACH = RULES.value("animalNearbyZones");

/** The tree-line camera of the site plan. */
const TREE_LINE_CAMERA = "C5";

/**
 * Sightings holding one camera-confirmed animal.
 * @param zone Zone the animal was confirmed on.
 * @param at Site instant of the sighting.
 */
function sightingsWith(zone: string, at: number): AnimalSightings {
	const sightings = new AnimalSightings(SITE);
	sightings.record({ zone, camera: TREE_LINE_CAMERA, at });

	return sightings;
}

describe("AnimalSightings", () => {
	it("explains an alarm on a neighbouring zone inside the window", () => {
		const sightings = sightingsWith("Z15", night(0));
		const found = sightings.near("Z14", night(0) - WINDOW_MS, night(0) + WINDOW_MS, REACH);

		expect(found).toMatchObject({ zone: "Z15", camera: TREE_LINE_CAMERA });
	});

	it("explains a later alarm on the zone the animal was confirmed on", () => {
		const sightings = sightingsWith("Z15", night(0));
		const found = sightings.near("Z15", night(0) - WINDOW_MS, night(0) + WINDOW_MS, REACH);

		expect(found).toMatchObject({ zone: "Z15" });
	});

	it("ignores an animal too far along the fence", () => {
		const sightings = sightingsWith("Z15", night(0));

		expect(sightings.near("Z20", night(0) - WINDOW_MS, night(0) + WINDOW_MS, REACH)).toBeNull();
	});

	it("ignores an animal seen outside the window", () => {
		const sightings = sightingsWith("Z15", night(0));
		const later = night(0) + 2 * WINDOW_MS + 1;

		expect(sightings.near("Z14", later - WINDOW_MS, later + WINDOW_MS, REACH)).toBeNull();
	});
});
