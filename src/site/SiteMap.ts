import { z } from "zod";

/** Properties of a `fence_zone` feature in the site plan (GET /v1/site). */
const zoneFeatureSchema = z.object({
	properties: z.looseObject({
		kind: z.literal("fence_zone"),
		zone: z.string(),
		side: z.string(),
		controller: z.string(),
		controller_ref: z.string(),
		camera: z.string().nullable(),
	}),
});

/** Properties of a `camera` feature in the site plan. */
const cameraFeatureSchema = z.object({
	properties: z.looseObject({
		kind: z.literal("camera"),
		id: z.string(),
		covers: z.array(z.string()),
	}),
});

/** The site plan as far as the engine needs it: a list of features with a `kind`. */
const siteSchema = z.object({
	features: z.array(z.looseObject({ properties: z.looseObject({ kind: z.string() }) })),
});

/** One fence zone as the site plan describes it. */
export interface Zone {
	/** Zone name, `Z01` to `Z32`. */
	name: string;
	/** Position in the clockwise walk of the fence, starting at 0 for the first zone. */
	index: number;
	/** Side of the plant, e.g. `west` or `north (sea-facing)`. */
	side: string;
	/** Controller that monitors the zone, `A` or `B`. */
	controller: string;
	/** The zone's name in that controller's own messages, e.g. `12` or `E-04`. */
	controllerRef: string;
	/** Camera that can see the zone, or null where the fence has no camera cover. */
	camera: string | null;
}

/**
 * The fence as the site plan (GeoJSON) describes it: zones in walking order, which controller
 * reference means which zone, which camera sees it, and which zones are neighbours.
 * It is the only place that knows how a controller's own zone reference maps to a zone name.
 */
export class SiteMap {
	private readonly byName = new Map<string, Zone>();

	private readonly byControllerRef = new Map<string, Zone>();

	private readonly coverage = new Map<string, string[]>();

	/**
	 * @param geoJson The raw site plan, kept for the control-room view.
	 * @param zones Zones in clockwise walking order.
	 * @param cameras Camera ids with the zones each can see.
	 */
	private constructor(
		public readonly geoJson: unknown,
		public readonly zones: readonly Zone[],
		cameras: ReadonlyMap<string, string[]>,
	) {
		for (const zone of zones) {
			this.byName.set(zone.name, zone);
			this.byControllerRef.set(SiteMap.refKey(zone.controller, zone.controllerRef), zone);
		}

		for (const [camera, covers] of cameras) {
			this.coverage.set(camera, [...covers]);
		}
	}

	/**
	 * Reads the site plan.
	 * @param geoJson Parsed body of GET /v1/site.
	 * @throws {Error} If the plan has no fence zones or is not a feature collection.
	 */
	public static fromGeoJson(geoJson: unknown): SiteMap {
		const site = siteSchema.parse(geoJson);
		const zones: Zone[] = [];
		const cameras = new Map<string, string[]>();

		for (const feature of site.features) {
			const zone = zoneFeatureSchema.safeParse(feature);

			if (zone.success) {
				const properties = zone.data.properties;
				zones.push({
					name: properties.zone,
					index: zones.length,
					side: properties.side,
					controller: properties.controller,
					controllerRef: properties.controller_ref,
					camera: properties.camera,
				});

				continue;
			}

			const camera = cameraFeatureSchema.safeParse(feature);

			if (camera.success) {
				cameras.set(camera.data.properties.id, camera.data.properties.covers);
			}
		}

		if (zones.length === 0) {
			throw new Error("Site plan has no fence zones");
		}

		return new SiteMap(geoJson, zones, cameras);
	}

	/**
	 * Finds a zone by its name.
	 * @param name Zone name such as `Z12`.
	 */
	public zone(name: string): Zone | undefined {
		return this.byName.get(name);
	}

	/**
	 * Resolves a controller's own zone reference to a zone.
	 * @param controller Controller id as it appears in the feed, `A` or `B`.
	 * @param ref The reference in that controller's messages, e.g. `12` or `E-04`.
	 */
	public zoneByControllerRef(controller: string, ref: string): Zone | undefined {
		return this.byControllerRef.get(SiteMap.refKey(controller, ref));
	}

	/**
	 * Resolves a patrol tag reader to the zone it stands in (reader `R-12` is in zone `Z12`).
	 * @param reader Reader id from a patrol tag ping.
	 */
	public zoneByReader(reader: string): Zone | undefined {
		const digits = /^R-(\d+)$/u.exec(reader)?.[1];

		if (digits === undefined) {
			return undefined;
		}

		return this.byName.get(`Z${digits.padStart(2, "0")}`);
	}

	/**
	 * How many zones apart two zones are along the fence, the short way round the ring.
	 * @param first A zone name.
	 * @param second Another zone name.
	 * @returns The distance in zones, or null if either zone is unknown.
	 */
	public distance(first: string, second: string): number | null {
		const from = this.byName.get(first);
		const to = this.byName.get(second);

		if (from === undefined || to === undefined) {
			return null;
		}

		const direct = Math.abs(from.index - to.index);

		return Math.min(direct, this.zones.length - direct);
	}

	/**
	 * Zones each camera can see.
	 * @param camera Camera id such as `C4`.
	 */
	public zonesCoveredBy(camera: string): readonly string[] {
		return this.coverage.get(camera) ?? [];
	}

	/** Ids of every camera on the plan. */
	public cameraIds(): string[] {
		return [...this.coverage.keys()];
	}

	/** Names of the controllers that monitor at least one zone. */
	public controllers(): string[] {
		return [...new Set(this.zones.map((zone) => zone.controller))];
	}

	/**
	 * Zones a controller monitors.
	 * @param controller Controller id.
	 */
	public zonesOfController(controller: string): Zone[] {
		return this.zones.filter((zone) => zone.controller === controller);
	}

	/**
	 * Lookup key for a controller's own zone reference.
	 * @param controller Controller id.
	 * @param ref Zone reference in that controller's messages.
	 */
	private static refKey(controller: string, ref: string): string {
		return `${controller}/${ref}`;
	}
}
