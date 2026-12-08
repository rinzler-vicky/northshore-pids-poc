import type { Position } from "@/control-room/SitePlan";

/** A point in SVG user units; y grows downwards. */
export interface ScreenPoint {
	x: number;
	y: number;
}

/**
 * Local equirectangular projection for a site a few kilometres across: longitude is scaled by the
 * cosine of the site's mean latitude so distances are true in both directions, and north is up.
 * Built with {@link fit}, which frames a set of positions in a box of a given width.
 */
export class EquirectangularProjection {
	/**
	 * @param west Longitude drawn at the left padding edge, degrees.
	 * @param north Latitude drawn at the top padding edge, degrees.
	 * @param unitsPerDegree SVG units per degree of latitude.
	 * @param longitudeScale Cosine of the reference latitude, shrinking longitude to true distance.
	 * @param padding Margin around the framed positions, SVG units.
	 * @param width Total drawing width including padding, SVG units.
	 * @param height Total drawing height including padding, SVG units.
	 */
	private constructor(
		private readonly west: number,
		private readonly north: number,
		private readonly unitsPerDegree: number,
		private readonly longitudeScale: number,
		private readonly padding: number,
		public readonly width: number,
		public readonly height: number,
	) {}

	/**
	 * Frames the positions in a drawing `width` units wide; the height follows from the site's shape.
	 * @param positions Every position that must be visible; at least two distinct ones.
	 * @param width Total drawing width, SVG units.
	 * @param padding Margin kept on every side, SVG units.
	 * @throws {Error} If the positions span no area to frame.
	 */
	public static fit(positions: readonly Position[], width: number, padding: number): EquirectangularProjection {
		const longitudes = positions.map(([longitude]) => longitude);
		const latitudes = positions.map(([, latitude]) => latitude);
		const west = Math.min(...longitudes);
		const east = Math.max(...longitudes);
		const south = Math.min(...latitudes);
		const north = Math.max(...latitudes);
		const longitudeScale = Math.cos((((north + south) / 2) * Math.PI) / 180);
		const spanX = (east - west) * longitudeScale;
		const spanY = north - south;

		if (!(spanX > 0 || spanY > 0)) {
			throw new Error("Cannot frame positions that span no area");
		}

		const inner = width - 2 * padding;
		const unitsPerDegree = spanX > 0 ? inner / spanX : inner / spanY;
		const height = spanY * unitsPerDegree + 2 * padding;

		return new EquirectangularProjection(west, north, unitsPerDegree, longitudeScale, padding, width, height);
	}

	/**
	 * Converts a site position to SVG coordinates.
	 * @param position `[longitude, latitude]` in degrees.
	 */
	public project(position: Position): ScreenPoint {
		const [longitude, latitude] = position;

		return {
			x: this.padding + (longitude - this.west) * this.longitudeScale * this.unitsPerDegree,
			y: this.padding + (this.north - latitude) * this.unitsPerDegree,
		};
	}
}
