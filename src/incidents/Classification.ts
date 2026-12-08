/**
 * What an incident is, in the vocabulary of the incident sink (brief appendix, "Incident format").
 * Only `Intrusion`, `OperatorReview` and `SensorFault` reach the operator; `Nuisance` is the
 * record of an alarm deliberately not raised.
 */
export enum Classification {
	Intrusion = "intrusion",
	OperatorReview = "operator_review",
	Nuisance = "nuisance",
	SensorFault = "sensor_fault",
}

/** Why the fence alarmed, in the vocabulary of the incident sink. */
export enum Cause {
	Person = "person",
	Animal = "animal",
	Weather = "weather",
	Patrol = "patrol",
	Tamper = "tamper",
	Unknown = "unknown",
}

/** Classifications that are put in front of the night operator. */
export const OPERATOR_FACING: ReadonlySet<Classification> = new Set([
	Classification.Intrusion,
	Classification.OperatorReview,
	Classification.SensorFault,
]);
