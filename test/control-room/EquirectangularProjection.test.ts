import { describe, expect, it } from "vitest";
import { parseSitePlan, type Position } from "@/control-room/SitePlan";
import { EquirectangularProjection } from "@/control-room/web/EquirectangularProjection";
import { SITE_GEOJSON } from "@test/fixtures/ControlRoomFixtures";

/** Drawing width used by every test, SVG units. */
const WIDTH = 1000;

/** Margin used by every test, SVG units. */
const PADDING = 50;

/** Decimal places two floating-point coordinates must agree to. */
const PRECISION = 9;

/** Slack allowed at the frame edges for floating-point rounding, SVG units. */
const EDGE_TOLERANCE = 1e-6;

/** Latitude of the simulated site, degrees north. */
const SITE_LATITUDE = 21.7;

/** Longitude of the simulated site's western fence, degrees east. */
const SITE_LONGITUDE = 72.55;

describe("EquirectangularProjection", () => {
	it("puts the north-west corner at the padding and the south-east corner at the far edges", () => {
		const northWest: Position = [SITE_LONGITUDE, SITE_LATITUDE + 0.01];
		const southEast: Position = [SITE_LONGITUDE + 0.01, SITE_LATITUDE];
		const projection = EquirectangularProjection.fit([northWest, southEast], WIDTH, PADDING);
		const topLeft = projection.project(northWest);
		const bottomRight = projection.project(southEast);

		expect(topLeft.x).toBeCloseTo(PADDING, PRECISION);
		expect(topLeft.y).toBeCloseTo(PADDING, PRECISION);
		expect(bottomRight.x).toBeCloseTo(WIDTH - PADDING, PRECISION);
		expect(bottomRight.y).toBeCloseTo(projection.height - PADDING, PRECISION);
	});

	it("shrinks longitude by the cosine of the latitude so a square on the ground is square on screen", () => {
		const metresPerDegreeRatio = Math.cos((SITE_LATITUDE * Math.PI) / 180);
		const southWest: Position = [SITE_LONGITUDE, SITE_LATITUDE];
		const northEast: Position = [SITE_LONGITUDE + 0.01 / metresPerDegreeRatio, SITE_LATITUDE + 0.01];
		const projection = EquirectangularProjection.fit([southWest, northEast], WIDTH, PADDING);

		expect(projection.height).toBeCloseTo(WIDTH, 1);
	});

	it("draws north up and east right", () => {
		const projection = EquirectangularProjection.fit(
			[
				[SITE_LONGITUDE, SITE_LATITUDE],
				[SITE_LONGITUDE + 0.01, SITE_LATITUDE + 0.01],
			],
			WIDTH,
			PADDING,
		);
		const centre = projection.project([SITE_LONGITUDE + 0.005, SITE_LATITUDE + 0.005]);
		const north = projection.project([SITE_LONGITUDE + 0.005, SITE_LATITUDE + 0.008]);
		const east = projection.project([SITE_LONGITUDE + 0.008, SITE_LATITUDE + 0.005]);

		expect(north.y).toBeLessThan(centre.y);
		expect(east.x).toBeGreaterThan(centre.x);
	});

	it("frames the whole simulated site inside the drawing", () => {
		const plan = parseSitePlan(SITE_GEOJSON);
		const positions = [
			...plan.fenceZones.flatMap((zone) => zone.path),
			...plan.coastlines.flatMap((coast) => coast.path),
		];
		const projection = EquirectangularProjection.fit(positions, WIDTH, PADDING);

		for (const position of positions) {
			const point = projection.project(position);

			expect(point.x).toBeGreaterThanOrEqual(PADDING - EDGE_TOLERANCE);
			expect(point.x).toBeLessThanOrEqual(WIDTH - PADDING + EDGE_TOLERANCE);
			expect(point.y).toBeGreaterThanOrEqual(PADDING - EDGE_TOLERANCE);
			expect(point.y).toBeLessThanOrEqual(projection.height - PADDING + EDGE_TOLERANCE);
		}
	});

	it("refuses to frame a single point", () => {
		const point: Position = [SITE_LONGITUDE, SITE_LATITUDE];

		expect(() => EquirectangularProjection.fit([point, point], WIDTH, PADDING)).toThrow(/no area/);
	});
});
