import { SiteTime } from "@/clock/SiteTime";
import type { Cause, Classification } from "@/incidents/Classification";

/** The camera reading an incident's classification was based on. */
export interface CameraEvidence {
	/** Camera id, `C1` to `C8`. */
	id: string;
	/** What the vision system reported: `person`, `animal`, `vehicle` or `none`. */
	label: string;
	/** Confidence of the reading, 0 to 1. */
	confidence: number;
}

/** One incident exactly as the incident sink expects it (brief appendix, "Incident format"). */
export interface IncidentWire {
	incident_id: string;
	opened_at: string;
	updated_at: string;
	classification: Classification;
	cause: Cause;
	zones: string[];
	alarm_ids: string[];
	camera?: CameraEvidence;
	summary: string;
}

/**
 * One thing that happened on the fence: a group of alarms on one or more adjacent zones,
 * with the engine's current judgement of what it is and the evidence for that judgement.
 * An incident keeps its id for life; re-sending it to the sink updates it there.
 */
export class Incident {
	/** Plain-language evidence lines shown to the operator ("why"), oldest first. Never sent to the sink. */
	public readonly evidence: string[] = [];

	/** Gateway message ids of every alarm this incident covers. */
	public readonly alarmIds: string[] = [];

	/** Zone names (`Z01` to `Z32`) involved, in the order they joined. */
	public readonly zones: string[] = [];

	public classification: Classification;

	public cause: Cause;

	public camera: CameraEvidence | undefined;

	public summary = "";

	/** Site instant of the latest change, epoch milliseconds. */
	public updatedAt: number;

	/**
	 * @param id Stable identifier, e.g. `inc-0042`.
	 * @param openedAt Site instant of the first alarm, epoch milliseconds.
	 * @param classification Initial judgement.
	 * @param cause Initial cause.
	 */
	public constructor(
		public readonly id: string,
		public readonly openedAt: number,
		classification: Classification,
		cause: Cause,
	) {
		this.classification = classification;
		this.cause = cause;
		this.updatedAt = openedAt;
	}

	/** Renders the incident in the sink's JSON format. */
	public toWire(): IncidentWire {
		const wire: IncidentWire = {
			incident_id: this.id,
			opened_at: SiteTime.format(this.openedAt),
			updated_at: SiteTime.format(this.updatedAt),
			classification: this.classification,
			cause: this.cause,
			zones: [...this.zones],
			alarm_ids: [...this.alarmIds],
			summary: this.summary,
		};

		if (this.camera !== undefined) {
			wire.camera = { ...this.camera };
		}

		return wire;
	}
}
