/**
 * Turns snapshot values into the words and numbers the operator reads, imported as `* as Presentation`.
 * Times are site time from the snapshot, never the browser clock.
 */
import { SiteTime } from "@/clock/SiteTime";
import { ZoneDisplayState } from "@/control-room/ControlRoomSnapshot";
import type { CameraEvidence } from "@/incidents/Incident";
import { Classification } from "@/incidents/Classification";

/** How a zone state is named on the map and in the legend, so colour is never the only signal. */
export interface StateWording {
	/** Short tag drawn next to the zone; empty for states that need no tag. */
	tag: string;
	/** Legend and tooltip wording. */
	description: string;
}

/** Wording for each zone state. Quiet and suppressed zones carry no tag so the map stays calm. */
const ZONE_WORDING: Readonly<Record<ZoneDisplayState, StateWording>> = {
	[ZoneDisplayState.Intrusion]: { tag: "! INTRUSION", description: "Intrusion: likely real, act now" },
	[ZoneDisplayState.Review]: { tag: "? REVIEW", description: "Review: needs your judgement" },
	[ZoneDisplayState.Assessing]: { tag: "… CHECKING", description: "Checking: camera being moved to look" },
	[ZoneDisplayState.Fault]: { tag: "✕ FAULT", description: "Fault: zone not reporting healthy" },
	[ZoneDisplayState.Disabled]: { tag: "BLIND", description: "Disabled: fence blind here" },
	[ZoneDisplayState.Suppressed]: { tag: "", description: "Filtered: recent alarm judged a nuisance" },
	[ZoneDisplayState.Quiet]: { tag: "", description: "Quiet: armed and healthy" },
};

/** Badge text for each classification. */
const CLASSIFICATION_BADGE: Readonly<Record<Classification, string>> = {
	[Classification.Intrusion]: "! INTRUSION",
	[Classification.OperatorReview]: "? REVIEW",
	[Classification.SensorFault]: "✕ SENSOR FAULT",
	[Classification.Nuisance]: "NOT RAISED",
};

/** Eight compass points, clockwise from north, for wind direction. */
const COMPASS_POINTS = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"] as const;

/** Degrees in a full turn. */
const FULL_TURN_DEG = 360;

/** Milliseconds in a minute, for ages. */
const MINUTE_MS = 60_000;

/** Milliseconds in an hour, for ages. */
const HOUR_MS = 60 * MINUTE_MS;

/** Text shown where the site clock would be before the first feed message. */
const NO_TIME = "--:--:--";

/** Zone states in legend order, most urgent first. */
export const ZONE_STATES: readonly ZoneDisplayState[] = [
	ZoneDisplayState.Intrusion,
	ZoneDisplayState.Review,
	ZoneDisplayState.Assessing,
	ZoneDisplayState.Fault,
	ZoneDisplayState.Disabled,
	ZoneDisplayState.Suppressed,
	ZoneDisplayState.Quiet,
];

/**
 * Map tag and legend wording of a zone state.
 * @param state The zone's display state.
 */
export function zoneWording(state: ZoneDisplayState): StateWording {
	return ZONE_WORDING[state];
}

/**
 * Badge text of a classification.
 * @param classification The incident's classification.
 */
export function badge(classification: Classification): string {
	return CLASSIFICATION_BADGE[classification];
}

/**
 * Site time of day, `23:41:12`, or dashes before the first message.
 * @param instant Site instant, epoch milliseconds, or null.
 */
export function clock(instant: number | null): string {
	return instant === null ? NO_TIME : SiteTime.clock(instant);
}

/**
 * Site time of an event and its age, `23:41:12 · 4 min ago`; the age is left out while the
 * snapshot has no site time yet.
 * @param instant When it happened, site epoch milliseconds.
 * @param now Current site instant from the snapshot, or null.
 */
export function when(instant: number, now: number | null): string {
	const time = SiteTime.clock(instant);

	return now === null ? time : `${time} · ${age(instant, now)}`;
}

/**
 * How long ago something happened, measured on the site clock: `just now`, `12 min ago`, `2 h 5 min ago`.
 * @param instant When it happened, site epoch milliseconds.
 * @param now Current site instant from the snapshot.
 */
export function age(instant: number, now: number): string {
	const elapsed = Math.max(0, now - instant);

	if (elapsed < MINUTE_MS) {
		return "just now";
	}

	const hours = Math.floor(elapsed / HOUR_MS);
	const minutes = Math.floor((elapsed % HOUR_MS) / MINUTE_MS);

	return hours === 0 ? `${minutes} min ago` : `${hours} h ${minutes} min ago`;
}

/**
 * One-line camera reading, e.g. `C4: person 92%`.
 * @param reading The reading, or undefined when no camera looked.
 */
export function camera(reading: CameraEvidence | undefined): string {
	if (reading === undefined) {
		return "No camera reading";
	}

	return `${reading.id}: ${reading.label} ${Math.round(reading.confidence * 100)}%`;
}

/**
 * Compass point the wind comes from, e.g. `NW`.
 * @param degrees Direction in degrees, 0 = north, clockwise.
 * @throws {Error} Never for a finite number; guards the lookup the type system cannot prove.
 */
export function compass(degrees: number): string {
	const sector = FULL_TURN_DEG / COMPASS_POINTS.length;
	const normalised = ((degrees % FULL_TURN_DEG) + FULL_TURN_DEG) % FULL_TURN_DEG;
	const index = Math.round(normalised / sector) % COMPASS_POINTS.length;
	const point = COMPASS_POINTS[index];

	if (point === undefined) {
		throw new Error(`No compass point for ${degrees}°`);
	}

	return point;
}

/**
 * Zone list for a card, e.g. `Z11, Z12`.
 * @param names Zone names in the incident's order.
 */
export function zones(names: readonly string[]): string {
	return names.join(", ");
}
