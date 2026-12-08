import { describe, expect, it } from "vitest";
import { SiteMap } from "@/site/SiteMap";
import { SITE } from "@test/fixtures/FeedFixtures";

describe("SiteMap", () => {
	it("reads the 32 fence zones in walking order", () => {
		expect(SITE.zones).toHaveLength(32);
		expect(SITE.zones[0]?.name).toBe("Z01");
		expect(SITE.zones.at(-1)?.name).toBe("Z32");
		expect(SITE.zone("Z12")?.index).toBe(11);
	});

	it.each([
		["A", "1", "Z01"],
		["A", "12", "Z12"],
		["A", "18", "Z18"],
		["A", "27", "Z27"],
		["A", "32", "Z32"],
		["B", "E-01", "Z19"],
		["B", "E-06", "Z24"],
		["B", "E-08", "Z26"],
	])("resolves controller %s reference %s to %s", (controller, ref, zone) => {
		expect(SITE.zoneByControllerRef(controller, ref)?.name).toBe(zone);
	});

	it.each([
		["A", "19"],
		["A", "26"],
		["A", "E-01"],
		["B", "6"],
		["B", "E-09"],
		["C", "1"],
	])("knows controller %s has no zone %s", (controller, ref) => {
		expect(SITE.zoneByControllerRef(controller, ref)).toBeUndefined();
	});

	it.each([
		["R-12", "Z12"],
		["R-7", "Z07"],
		["R-07", "Z07"],
		["R-32", "Z32"],
	])("puts reader %s in zone %s", (reader, zone) => {
		expect(SITE.zoneByReader(reader)?.name).toBe(zone);
	});

	it.each(["R-33", "R-0", "X-12", "R-", "12"])("knows reader %s is not on the fence", (reader) => {
		expect(SITE.zoneByReader(reader)).toBeUndefined();
	});

	it.each([
		["Z12", "Z12", 0],
		["Z12", "Z13", 1],
		["Z14", "Z16", 2],
		["Z32", "Z01", 1],
		["Z01", "Z32", 1],
		["Z31", "Z02", 3],
		["Z01", "Z17", 16],
	])("counts %s to %s as %i zones the short way round", (first, second, distance) => {
		expect(SITE.distance(first, second)).toBe(distance);
	});

	it("has no distance to an unknown zone", () => {
		expect(SITE.distance("Z12", "Z99")).toBeNull();
	});

	it("knows which zones each camera covers, and that Z09 has none", () => {
		expect(SITE.zonesCoveredBy("C4")).toEqual(["Z10", "Z11", "Z12", "Z13"]);
		expect(SITE.zonesCoveredBy("C5")).toEqual(["Z14", "Z15", "Z16", "Z17"]);
		expect(SITE.zonesCoveredBy("C7")).toEqual(["Z22", "Z23", "Z24", "Z25", "Z26"]);
		expect(SITE.zonesCoveredBy("C9")).toEqual([]);
		expect(SITE.zone("Z09")?.camera).toBeNull();
		expect(SITE.zone("Z12")?.camera).toBe("C4");
		expect(SITE.cameraIds()).toHaveLength(8);
	});

	it("knows each controller's zones", () => {
		expect(SITE.controllers()).toEqual(["A", "B"]);
		expect(SITE.zonesOfController("A")).toHaveLength(24);
		expect(SITE.zonesOfController("B").map((zone) => zone.name)).toEqual([
			"Z19",
			"Z20",
			"Z21",
			"Z22",
			"Z23",
			"Z24",
			"Z25",
			"Z26",
		]);
	});

	it("rejects a plan without fence zones", () => {
		expect(() => SiteMap.fromGeoJson({ type: "FeatureCollection", features: [] })).toThrow(/no fence zones/u);
	});

	it("rejects something that is not a feature collection", () => {
		expect(() => SiteMap.fromGeoJson({ zones: [] })).toThrow();
	});
});
