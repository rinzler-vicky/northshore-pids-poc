import type { PatrolPingEvent } from "@/gateway/FeedEvent";
import type { SiteMap } from "@/site/SiteMap";

/** How long pings are kept, in milliseconds. Long enough to cover any look-back the rules ask for. */
const PING_RETENTION_MS = 10 * 60 * 1000;

/** A guard tag heard near a zone around some instant. */
export interface TagSighting {
	/** Tag id, e.g. `G-01` or `S-01`. */
	tag: string;
	/** Zone whose reader heard it. */
	zone: string;
	/** Distance in zones from the zone asked about. */
	zonesAway: number;
	/** Signal strength in dBm. */
	rssi: number;
	/** Site instant of the ping. */
	at: number;
}

/**
 * Remembers where guard tags were heard, so an alarm can be matched to a guard walking past.
 * Readers have about 50 m range on 100 m zones, so a tag is often heard by two neighbouring
 * readers at once; matching is therefore by distance in zones and time, and the caller decides
 * how close is close enough.
 */
export class PatrolTracker {
	private pings: PatrolPingEvent[] = [];

	/**
	 * @param site Gives the distance between zones along the fence.
	 */
	public constructor(private readonly site: SiteMap) {}

	/**
	 * Records a ping and forgets pings older than the retention window.
	 * @param ping A decoded tag ping.
	 */
	public record(ping: PatrolPingEvent): void {
		this.pings.push(ping);
		const oldest = ping.at - PING_RETENTION_MS;

		if ((this.pings[0]?.at ?? ping.at) < oldest) {
			this.pings = this.pings.filter((other) => other.at >= oldest);
		}
	}

	/**
	 * Finds the best evidence that a guard was at a zone around an instant.
	 * @param zone Zone name.
	 * @param from Start of the time window, site instant.
	 * @param to End of the time window, site instant.
	 * @param maxZonesAway How many zones away a hearing reader may be.
	 * @returns The nearest sighting (then the strongest signal), or null when no tag was heard.
	 */
	public sightingNear(zone: string, from: number, to: number, maxZonesAway: number): TagSighting | null {
		let best: TagSighting | null = null;

		for (const ping of this.pings) {
			if (ping.at < from || ping.at > to) {
				continue;
			}

			const zonesAway = this.site.distance(zone, ping.zone);

			if (zonesAway === null || zonesAway > maxZonesAway) {
				continue;
			}

			const closer = best === null || zonesAway < best.zonesAway;
			const sameButStronger = best !== null && zonesAway === best.zonesAway && ping.rssi > best.rssi;

			if (closer || sameButStronger) {
				best = { tag: ping.tag, zone: ping.zone, zonesAway, rssi: ping.rssi, at: ping.at };
			}
		}

		return best;
	}

	/**
	 * Where each tag was last heard, for the map.
	 * @param since Only tags heard at or after this site instant are returned.
	 */
	public positions(since: number): { tag: string; zone: string; seenAtMs: number }[] {
		const latest = new Map<string, PatrolPingEvent>();

		for (const ping of this.pings) {
			if (ping.at < since) {
				continue;
			}

			const known = latest.get(ping.tag);
			const newer = known === undefined || ping.at > known.at;
			const sameTimeStronger = ping.at === known?.at && ping.rssi > known.rssi;

			if (newer || sameTimeStronger) {
				latest.set(ping.tag, ping);
			}
		}

		return [...latest.values()].map((ping) => ({ tag: ping.tag, zone: ping.zone, seenAtMs: ping.at }));
	}
}
