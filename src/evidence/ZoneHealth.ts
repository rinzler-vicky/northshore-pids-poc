import { type HeartbeatEvent, ZoneHealthState } from "@/gateway/FeedEvent";
import type { SiteMap } from "@/site/SiteMap";

/** A change in what a controller says about a zone, or in whether the controller is reporting at all. */
export interface HealthChange {
	/** Site instant the change was noticed. */
	at: number;
	/** Zones affected. */
	zones: string[];
	/** Controller concerned. */
	controller: string;
	/** What the zones are now. */
	state: ZoneHealthState | "silent" | "missing";
	/** What they were before. */
	previous: ZoneHealthState | "silent" | "missing";
	/** The state text as the controller sent it, for states the documents do not describe. */
	rawState: string | null;
}

/**
 * Tracks whether the fence can be trusted: each zone's state from controller heartbeats, zones
 * a controller stops listing, and controllers that stop reporting altogether.
 * A blind stretch of fence is as important to the operator as an alarm on it.
 */
export class ZoneHealth {
	private readonly states = new Map<string, ZoneHealthState | "silent" | "missing">();

	private readonly rawStates = new Map<string, string | null>();

	private readonly lastHeartbeat = new Map<string, number>();

	private readonly silentControllers = new Set<string>();

	/**
	 * @param site Says which zones each controller should report.
	 */
	public constructor(private readonly site: SiteMap) {}

	/**
	 * Applies a heartbeat.
	 * @param heartbeat A decoded controller heartbeat.
	 * @returns The changes it revealed, grouped by new state; empty when nothing changed.
	 */
	public recordHeartbeat(heartbeat: HeartbeatEvent): HealthChange[] {
		this.lastHeartbeat.set(heartbeat.controller, heartbeat.at);
		this.silentControllers.delete(heartbeat.controller);
		const changes: HealthChange[] = [];

		for (const zone of this.site.zonesOfController(heartbeat.controller)) {
			const state = heartbeat.zones.get(zone.name) ?? "missing";
			const rawState = heartbeat.rawStates.get(zone.name) ?? null;
			// A zone not heard of before is taken to have been healthy, so one that is already
			// faulty in its controller's first heartbeat is reported rather than adopted as normal.
			const previous = this.states.get(zone.name) ?? ZoneHealthState.Ok;
			const previousRaw = this.rawStates.get(zone.name) ?? null;
			this.states.set(zone.name, state);
			this.rawStates.set(zone.name, rawState);

			if (previous === state && previousRaw === rawState) {
				continue;
			}

			const group = changes.find(
				(change) => change.state === state && change.previous === previous && change.rawState === rawState,
			);

			if (group === undefined) {
				changes.push({
					at: heartbeat.at,
					zones: [zone.name],
					controller: heartbeat.controller,
					state,
					previous,
					rawState,
				});
			} else {
				group.zones.push(zone.name);
			}
		}

		return changes;
	}

	/**
	 * Checks for controllers that have stopped reporting.
	 * @param now Site instant.
	 * @param silenceLimitMs How long without a heartbeat counts as silent.
	 * @returns One change per controller that has just gone silent.
	 */
	public checkSilence(now: number, silenceLimitMs: number): HealthChange[] {
		const changes: HealthChange[] = [];

		// A controller that has never been heard is timed from the first check after another
		// controller's heartbeat proved the feed carries them, so one that is dead from the start
		// is reported like one that dies later. With no heartbeat from anyone, the feed itself is
		// the problem, and feed health shows that.
		const feedCarriesHeartbeats = this.lastHeartbeat.size > 0;

		for (const controller of this.site.controllers()) {
			if (feedCarriesHeartbeats && !this.lastHeartbeat.has(controller)) {
				this.lastHeartbeat.set(controller, now);
			}
		}

		for (const [controller, last] of this.lastHeartbeat) {
			if (now - last <= silenceLimitMs || this.silentControllers.has(controller)) {
				continue;
			}

			this.silentControllers.add(controller);
			const zones = this.site.zonesOfController(controller).map((zone) => zone.name);

			for (const zone of zones) {
				this.states.set(zone, "silent");
			}

			changes.push({
				at: now,
				zones,
				controller,
				state: "silent",
				previous: ZoneHealthState.Ok,
				rawState: null,
			});
		}

		return changes;
	}

	/**
	 * The latest known state of a zone.
	 * @param zone Zone name.
	 * @returns The state, or null before the zone's controller has reported.
	 */
	public stateOf(zone: string): ZoneHealthState | "silent" | "missing" | null {
		return this.states.get(zone) ?? null;
	}

	/**
	 * Tells the tracker the feed itself was interrupted, so the gap is not read as a
	 * controller going silent.
	 * @param now Site instant at which the feed resumed.
	 */
	public feedResumed(now: number): void {
		for (const controller of this.lastHeartbeat.keys()) {
			this.lastHeartbeat.set(controller, now);
		}
	}
}
