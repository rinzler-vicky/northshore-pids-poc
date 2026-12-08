/**
 * Named fixtures for the control-room tests: the simulated site plan, a controllable
 * {@link FakeSource}, and builders for snapshots and incidents. Every test value lives here once.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SiteTime } from "@/clock/SiteTime";
import { type ControlRoomSnapshot, type IncidentView, ZoneDisplayState } from "@/control-room/ControlRoomSnapshot";
import type { CameraStill, ControlRoomSource } from "@/control-room/ControlRoomSource";
import { Cause, Classification } from "@/incidents/Classification";

/** The simulated site plan (copy of the captured `site.geojson`), as parsed JSON. */
export const SITE_GEOJSON: unknown = JSON.parse(readFileSync(join(import.meta.dirname, "site.geojson"), "utf8"));

/** Site instant every fixture snapshot is taken at. */
export const SITE_NOW_MS = SiteTime.parse("2026-12-05T23:41:00+05:30");

/** Folder of the browser client sources, served by the server under test as its web root. */
export const WEB_SOURCE_ROOT = join(import.meta.dirname, "..", "..", "src", "control-room", "web");

/** Folder of the built browser client, present only after `npm run build`. */
export const WEB_BUILD_ROOT = join(import.meta.dirname, "..", "..", "dist", "web");

/** A camera-host still path the fake source can serve. */
export const STILL_PATH = "/v1/stills/C4-1796494267.svg";

/** The still served at {@link STILL_PATH}. */
export const STILL: CameraStill = {
	contentType: "image/svg+xml",
	body: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'),
};

/** Milliseconds in a minute, for incident ages. */
const MINUTE_MS = 60_000;

/**
 * An incident with plausible defaults; override what the test is about.
 * @param id Incident id.
 * @param classification Its classification.
 * @param minutesAgo How long before {@link SITE_NOW_MS} it opened.
 * @param overrides Any other fields.
 */
export function incident(
	id: string,
	classification: Classification,
	minutesAgo: number,
	overrides: Partial<IncidentView> = {},
): IncidentView {
	const openedAtMs = SITE_NOW_MS - minutesAgo * MINUTE_MS;

	return {
		incident_id: id,
		opened_at: SiteTime.format(openedAtMs),
		updated_at: SiteTime.format(openedAtMs),
		classification,
		cause: classification === Classification.Nuisance ? Cause.Weather : Cause.Unknown,
		zones: ["Z12"],
		alarm_ids: ["msg-000001"],
		summary: `Fixture incident ${id}`,
		evidence: ["Fixture evidence line"],
		openedAtMs,
		acknowledged: false,
		...overrides,
	};
}

/**
 * A snapshot with healthy feed, calm weather, every zone quiet, and the given incidents.
 * @param incidents Incidents to include, in any order.
 */
export function snapshot(incidents: IncidentView[] = []): ControlRoomSnapshot {
	return {
		siteTimeMs: SITE_NOW_MS,
		feed: {
			connected: true,
			lastMessageAtMs: SITE_NOW_MS,
			reconnects: 0,
			missedMessages: 0,
			unrecognisedMessages: 0,
		},
		weather: { windKmh: 12, gustKmh: 20, directionDeg: 315, rainMmPerHour: 0, atMs: SITE_NOW_MS },
		zones: Array.from({ length: 32 }, (_, index) => ({
			zone: `Z${String(index + 1).padStart(2, "0")}`,
			state: ZoneDisplayState.Quiet,
		})),
		incidents,
		patrols: [],
		cameras: [],
		totals: {
			alarmMessages: incidents.length,
			intrusion: 0,
			operatorReview: 0,
			sensorFault: 0,
			nuisance: 0,
			nuisanceByCause: {},
		},
	};
}

/** A {@link ControlRoomSource} the test drives by hand and inspects afterwards. */
export class FakeSource implements ControlRoomSource {
	/** Ids passed to {@link acknowledge}, in call order. */
	public readonly acknowledged: string[] = [];

	private readonly listeners = new Set<(snapshot: ControlRoomSnapshot) => void>();

	/**
	 * @param current Snapshot returned until the test {@link emit}s another.
	 */
	public constructor(private current: ControlRoomSnapshot = snapshot()) {}

	/** Number of subscribed listeners, to check that the server lets go. */
	public get listenerCount(): number {
		return this.listeners.size;
	}

	/** @inheritdoc */
	public snapshot(): ControlRoomSnapshot {
		return this.current;
	}

	/** @inheritdoc */
	public subscribe(listener: (snapshot: ControlRoomSnapshot) => void): () => void {
		this.listeners.add(listener);

		return () => {
			this.listeners.delete(listener);
		};
	}

	/** @inheritdoc */
	public acknowledge(incidentId: string): void {
		this.acknowledged.push(incidentId);
	}

	/** @inheritdoc */
	public siteGeoJson(): unknown {
		return SITE_GEOJSON;
	}

	/**
	 * Serves {@link STILL} at {@link STILL_PATH} and fails for anything else, like an unreachable camera host.
	 * @param path Camera-host path.
	 */
	public fetchStill(path: string): Promise<CameraStill> {
		return path === STILL_PATH ? Promise.resolve(STILL) : Promise.reject(new Error(`Camera host refused ${path}`));
	}

	/**
	 * Replaces the current snapshot and notifies every listener, as the engine does after a change.
	 * @param next The new snapshot.
	 */
	public emit(next: ControlRoomSnapshot): void {
		this.current = next;

		for (const listener of this.listeners) {
			listener(next);
		}
	}
}
