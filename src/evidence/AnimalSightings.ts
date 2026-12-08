import type { SiteMap } from "@/site/SiteMap";

/** How long sightings are kept, in milliseconds. Longer than any look-back the rules ask for. */
const SIGHTING_RETENTION_MS = 15 * 60 * 1000;

/** An animal the camera confirmed at a zone. */
export interface AnimalSighting {
	/** Zone the camera was looking at. */
	zone: string;
	/** Camera that saw it. */
	camera: string;
	/** Site instant of the alarm the sighting explains. */
	at: number;
}

/**
 * Remembers where a camera confirmed animals, so alarms on the zones they wander into next are
 * explained without the camera having to catch them again. Animals at the tree line move between
 * neighbouring zones every half minute; one camera cannot follow each step.
 */
export class AnimalSightings {
	private sightings: AnimalSighting[] = [];

	/**
	 * @param site Gives the distance between zones along the fence.
	 */
	public constructor(private readonly site: SiteMap) {}

	/**
	 * Records a camera-confirmed animal and forgets sightings older than the retention window.
	 * @param sighting Where and when the animal was confirmed.
	 */
	public record(sighting: AnimalSighting): void {
		const oldest = sighting.at - SIGHTING_RETENTION_MS;
		this.sightings = this.sightings.filter((other) => other.at >= oldest && other.zone !== sighting.zone);
		this.sightings.push(sighting);
	}

	/**
	 * Finds a confirmed animal on this zone or one close to it, in the given time window.
	 * @param zone Zone name.
	 * @param from Start of the time window, site instant.
	 * @param to End of the time window, site instant.
	 * @param maxZonesAway How many zones away the sighting may be.
	 * @returns The most recent such sighting, or null.
	 */
	public near(zone: string, from: number, to: number, maxZonesAway: number): AnimalSighting | null {
		let best: AnimalSighting | null = null;

		for (const sighting of this.sightings) {
			const zonesAway = this.site.distance(zone, sighting.zone);
			const inPlace = zonesAway !== null && zonesAway <= maxZonesAway;
			const inTime = sighting.at >= from && sighting.at <= to;

			if (inPlace && inTime && (best === null || sighting.at > best.at)) {
				best = sighting;
			}
		}

		return best;
	}
}
