import type { IncidentView } from "@/control-room/ControlRoomSnapshot";
import { Classification, OPERATOR_FACING } from "@/incidents/Classification";

/** Nuisance incidents that share one cause, for the "not raised" list. */
export interface NotRaisedGroup {
	/** Cause as the engine wrote it (`weather`, `patrol`, `animal`, …). */
	cause: string;
	/** Newest first. */
	incidents: IncidentView[];
}

/**
 * Urgency of each operator-facing classification; lower comes first. Intrusions lead, then what
 * needs a human judgement, then equipment faults.
 */
const URGENCY: ReadonlyMap<Classification, number> = new Map([
	[Classification.Intrusion, 0],
	[Classification.OperatorReview, 1],
	[Classification.SensorFault, 2],
]);

/**
 * One snapshot's incidents, ordered into what the operator works through and what was filtered out.
 * Built per snapshot; the order is total (incident id breaks ties) so it never flickers between snapshots.
 */
export class AttentionQueue {
	/** Unacknowledged operator-facing incidents: intrusion, then operator review, then sensor fault; newest first inside each. */
	public readonly open: IncidentView[];

	/** Acknowledged operator-facing incidents, in the same order. */
	public readonly acknowledged: IncidentView[];

	/** Nuisance incidents grouped by cause: largest group first, then by cause name; newest first inside each. */
	public readonly notRaised: NotRaisedGroup[];

	/**
	 * @param incidents Every incident in the snapshot, in any order.
	 */
	public constructor(incidents: readonly IncidentView[]) {
		const operatorFacing = incidents
			.filter((incident) => OPERATOR_FACING.has(incident.classification))
			.sort((left, right) => urgency(left) - urgency(right) || newestFirst(left, right));
		const nuisance = incidents.filter((incident) => incident.classification === Classification.Nuisance);

		this.open = operatorFacing.filter((incident) => !incident.acknowledged);
		this.acknowledged = operatorFacing.filter((incident) => incident.acknowledged);
		this.notRaised = [...Map.groupBy(nuisance, (incident) => incident.cause)]
			.map(([cause, members]) => ({ cause, incidents: members.sort(newestFirst) }))
			.sort(
				(left, right) =>
					right.incidents.length - left.incidents.length || left.cause.localeCompare(right.cause),
			);
	}
}

/**
 * Newest opened first, incident id as the tie-breaker.
 * @param left First incident.
 * @param right Second incident.
 */
function newestFirst(left: IncidentView, right: IncidentView): number {
	return right.openedAtMs - left.openedAtMs || left.incident_id.localeCompare(right.incident_id);
}

/**
 * Urgency rank of an operator-facing incident.
 * @param incident An incident whose classification is in `OPERATOR_FACING`.
 * @throws {Error} If the classification has no rank, which means `OPERATOR_FACING` gained a member.
 */
function urgency(incident: IncidentView): number {
	const rank = URGENCY.get(incident.classification);

	if (rank === undefined) {
		throw new Error(`No urgency rank for classification "${incident.classification}"`);
	}

	return rank;
}
