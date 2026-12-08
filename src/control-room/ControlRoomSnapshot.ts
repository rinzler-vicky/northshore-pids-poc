/**
 * The contract between the engine and the control-room view. The engine publishes a full
 * snapshot on connect and again whenever anything changes; the view only renders it.
 * Every instant is epoch milliseconds in site time (the feed's clock, not the wall clock).
 */
import type { CameraEvidence, IncidentWire } from "@/incidents/Incident";

/** What a fence zone looks like on the map right now. */
export enum ZoneDisplayState {
	/** Armed, healthy, nothing open. */
	Quiet = "quiet",
	/** An alarm is being assessed. */
	Assessing = "assessing",
	/** An open incident judged a likely intrusion. */
	Intrusion = "intrusion",
	/** An open incident the operator should look at. */
	Review = "review",
	/** A recent alarm judged a nuisance and not raised. */
	Suppressed = "suppressed",
	/** The zone or its controller is not reporting healthy. */
	Fault = "fault",
	/** Disabled by the operator for maintenance: the fence is blind here. */
	Disabled = "disabled",
}

/** One zone's state for the map. */
export interface ZoneView {
	/** Zone name, `Z01` to `Z32`. */
	zone: string;
	state: ZoneDisplayState;
	/** Id of the incident that explains the state, if any. */
	incidentId?: string;
}

/** An incident as the operator sees it: the sink record plus the reasons behind it. */
export interface IncidentView extends IncidentWire {
	/** Plain-language evidence lines, oldest first. */
	evidence: string[];
	/** Site instant the incident was opened, for sorting. */
	openedAtMs: number;
	/** Whether the operator has acknowledged it in the view. */
	acknowledged: boolean;
	/** URL of the camera still the reading came from, when there is one. */
	stillUrl?: string;
}

/** A guard tag's last known position. */
export interface PatrolView {
	/** Tag id, `G-01` to `G-08` or `S-01`. */
	tag: string;
	/** Zone whose reader heard the tag best most recently. */
	zone: string;
	/** Site instant of that reading. */
	seenAtMs: number;
}

/** A camera's current task. */
export interface CameraView {
	id: string;
	/** Zone the camera is pointing at or moving to, if known. */
	zone?: string;
	/** Latest reading taken by the engine, if any. */
	lastReading?: CameraEvidence;
	/** Whether the camera answered its last request. */
	healthy: boolean;
}

/** Health of the feed from the integration gateway. */
export interface FeedHealthView {
	connected: boolean;
	/** Site instant of the last message received, or null before the first. */
	lastMessageAtMs: number | null;
	/** Times the connection had to be re-established. */
	reconnects: number;
	/** Messages known to be missed (gaps in the gateway's id sequence). */
	missedMessages: number;
	/** Messages whose shape the engine did not recognise. */
	unrecognisedMessages: number;
}

/** Latest weather reading. */
export interface WeatherView {
	windKmh: number;
	gustKmh: number;
	directionDeg: number;
	rainMmPerHour: number;
	atMs: number;
}

/** Everything the control-room view needs to draw itself. */
export interface ControlRoomSnapshot {
	/** Current site instant, or null before the first message. */
	siteTimeMs: number | null;
	feed: FeedHealthView;
	weather: WeatherView | null;
	zones: ZoneView[];
	/** Open and recent incidents, newest first. Nuisance incidents are included, for the "not raised" list. */
	incidents: IncidentView[];
	patrols: PatrolView[];
	cameras: CameraView[];
	/** Tonight's totals: raw alarm messages received, and incidents by classification. */
	totals: {
		alarmMessages: number;
		intrusion: number;
		operatorReview: number;
		sensorFault: number;
		nuisance: number;
		/** Nuisance incidents broken down by cause (`weather`, `patrol`, `animal`, …). */
		nuisanceByCause: Record<string, number>;
	};
}
