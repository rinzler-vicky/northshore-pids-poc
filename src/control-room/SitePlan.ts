/**
 * The site plan in the shape the map draws: the engine hands over GeoJSON, the server validates it
 * once with {@link parseSitePlan} and serves the result at `/api/site`. The browser imports only
 * the types from this module, so zod never reaches the browser bundle.
 */
import { z } from "zod";

/** A GeoJSON position, `[longitude, latitude]` in degrees. */
export type Position = [number, number];

/** One ~100 m fence zone. */
export interface FenceZonePlan {
	/** Zone name, `Z01` to `Z32`. */
	zone: string;
	/** Fence side as written in the site plan, e.g. `west` or `north (sea-facing)`. */
	side: string;
	/** Camera that normally watches this zone, or null where none does (Z09 on the simulated site). */
	camera: string | null;
	/** Fence line from one end of the zone to the other. */
	path: Position[];
}

/** One PTZ camera mast. */
export interface CameraPlan {
	id: string;
	position: Position;
	/** Zones the camera can be pointed at. */
	covers: string[];
}

/** A named point such as a gate. */
export interface NamedPoint {
	name: string;
	position: Position;
}

/** A closed outline such as a building or a tree line. */
export interface NamedOutline {
	/** Name from the site plan; tree lines carry none and get an empty string. */
	name: string;
	/** Outer ring, closed (first position repeated last). */
	outline: Position[];
}

/** A named open line such as the coastline. */
export interface NamedLine {
	/** Name from the site plan, or an empty string when it gives none. */
	name: string;
	path: Position[];
}

/** Everything the map draws that does not change during the night. */
export interface SitePlan {
	/** Sorted by zone name. */
	fenceZones: FenceZonePlan[];
	cameras: CameraPlan[];
	gates: NamedPoint[];
	buildings: NamedOutline[];
	treeLines: NamedOutline[];
	coastlines: NamedLine[];
}

/** Name given to features the site plan leaves unnamed. */
const UNNAMED = "";

const position = z.tuple([z.number(), z.number()]);
const line = z.array(position).min(2);
const ring = z.array(position).min(4);
const lineString = z.object({ type: z.literal("LineString"), coordinates: line });
const point = z.object({ type: z.literal("Point"), coordinates: position });
const polygon = z.object({ type: z.literal("Polygon"), coordinates: z.tuple([ring], ring) });

const fenceZoneFeature = z
	.object({
		geometry: lineString,
		properties: z.object({
			kind: z.literal("fence_zone"),
			zone: z.string(),
			side: z.string(),
			camera: z.string().nullable(),
		}),
	})
	.transform(({ geometry, properties }) => ({
		kind: properties.kind,
		value: { zone: properties.zone, side: properties.side, camera: properties.camera, path: geometry.coordinates },
	}));

const cameraFeature = z
	.object({
		geometry: point,
		properties: z.object({ kind: z.literal("camera"), id: z.string(), covers: z.array(z.string()) }),
	})
	.transform(({ geometry, properties }) => ({
		kind: properties.kind,
		value: { id: properties.id, covers: properties.covers, position: geometry.coordinates },
	}));

const gateFeature = z
	.object({ geometry: point, properties: z.object({ kind: z.literal("gate"), name: z.string() }) })
	.transform(({ geometry, properties }) => ({
		kind: properties.kind,
		value: { name: properties.name, position: geometry.coordinates },
	}));

const buildingFeature = z
	.object({ geometry: polygon, properties: z.object({ kind: z.literal("building"), name: z.string() }) })
	.transform(({ geometry, properties }) => ({
		kind: properties.kind,
		value: { name: properties.name, outline: geometry.coordinates[0] },
	}));

const treeLineFeature = z
	.object({ geometry: polygon, properties: z.object({ kind: z.literal("tree_line") }) })
	.transform(({ geometry, properties }) => ({
		kind: properties.kind,
		value: { name: UNNAMED, outline: geometry.coordinates[0] },
	}));

const coastlineFeature = z
	.object({
		geometry: lineString,
		properties: z.object({ kind: z.literal("coastline"), name: z.string().optional() }),
	})
	.transform(({ geometry, properties }) => ({
		kind: properties.kind,
		value: { name: properties.name ?? UNNAMED, path: geometry.coordinates },
	}));

/**
 * The whole FeatureCollection. Unknown feature kinds are rejected rather than skipped, so a changed
 * site plan fails loudly at start-up instead of silently missing from the map.
 */
const siteGeoJson = z.object({
	type: z.literal("FeatureCollection"),
	features: z.array(
		z.union([fenceZoneFeature, cameraFeature, gateFeature, buildingFeature, treeLineFeature, coastlineFeature]),
	),
});

/**
 * Validates the engine's GeoJSON site plan and converts it into a {@link SitePlan}.
 * @param geoJson The FeatureCollection as parsed JSON.
 * @throws {z.ZodError} If the document is not a site plan this view understands.
 */
export function parseSitePlan(geoJson: unknown): SitePlan {
	const collection = siteGeoJson.parse(geoJson);
	const plan: SitePlan = { fenceZones: [], cameras: [], gates: [], buildings: [], treeLines: [], coastlines: [] };

	for (const feature of collection.features) {
		switch (feature.kind) {
			case "fence_zone":
				plan.fenceZones.push(feature.value);
				break;
			case "camera":
				plan.cameras.push(feature.value);
				break;
			case "gate":
				plan.gates.push(feature.value);
				break;
			case "building":
				plan.buildings.push(feature.value);
				break;
			case "tree_line":
				plan.treeLines.push(feature.value);
				break;
			case "coastline":
				plan.coastlines.push(feature.value);
				break;
		}
	}

	plan.fenceZones.sort((left, right) => left.zone.localeCompare(right.zone));

	return plan;
}
