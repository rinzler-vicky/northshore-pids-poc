import { readFileSync } from "node:fs";
import { z } from "zod";

/** One maintained threshold: what it means and its value. */
const entrySchema = z.object({ description: z.string().min(1), value: z.number() });

/** Every threshold the engine uses. Adding one here makes it required in `data/rules.json`. */
const rulesSchema = z.strictObject({
	strongAlarmLevel: entrySchema,
	signatureMinStrongAlarms: entrySchema,
	signatureMaxGapSeconds: entrySchema,
	weakAlarmLevel: entrySchema,
	caseQuietSeconds: entrySchema,
	assessSeconds: entrySchema,
	patrolWindowSeconds: entrySchema,
	patrolMaxZonesAway: entrySchema,
	stormWindowSeconds: entrySchema,
	stormOtherZones: entrySchema,
	stormGustKmh: entrySchema,
	stormRainMmPerHour: entrySchema,
	cameraReadings: entrySchema,
	cameraQuickReadings: entrySchema,
	cameraWindowSeconds: entrySchema,
	cameraTaskMaxAgeSeconds: entrySchema,
	personShare: entrySchema,
	personMinConfidence: entrySchema,
	animalShare: entrySchema,
	animalMinConfidence: entrySchema,
	animalNearbySeconds: entrySchema,
	animalNearbyZones: entrySchema,
	heartbeatSilenceSeconds: entrySchema,
	faultAlarmLinkSeconds: entrySchema,
});

/** Names of the thresholds in `data/rules.json`. */
export type RuleName = keyof z.infer<typeof rulesSchema>;

/**
 * The thresholds and site rules the engine decides with. They live in `data/rules.json`, each
 * with a description, so that changing how the site behaves is a data edit, not a code edit.
 * Invariant: once loaded, every rule the engine can ask for exists.
 */
export class Rules {
	/**
	 * @param values Value per rule name.
	 */
	private constructor(private readonly values: Readonly<Record<RuleName, number>>) {}

	/**
	 * Loads and validates the rules file.
	 * @param path Location of `rules.json`.
	 * @throws {Error} If the file is missing, is not JSON, or lacks or misnames a rule.
	 */
	public static load(path: string | URL): Rules {
		const text = readFileSync(path, "utf8");
		const json: unknown = JSON.parse(text);

		return Rules.fromJson(json);
	}

	/**
	 * Validates rules already read from JSON.
	 * @param json Parsed content of a rules file.
	 * @throws {Error} If a rule is missing, misnamed or malformed.
	 */
	public static fromJson(json: unknown): Rules {
		const parsed = rulesSchema.safeParse(json);

		if (!parsed.success) {
			throw new Error(`Invalid rules file: ${z.prettifyError(parsed.error)}`);
		}

		const values = Object.fromEntries(
			Object.entries(parsed.data).map(([name, entry]) => [name, entry.value]),
		) as Record<RuleName, number>;

		return new Rules(values);
	}

	/**
	 * The value of a rule.
	 * @param name Rule name.
	 */
	public value(name: RuleName): number {
		return this.values[name];
	}

	/**
	 * The value of a rule expressed in site seconds, converted to milliseconds.
	 * @param name Name of a rule whose value is in seconds.
	 */
	public milliseconds(name: RuleName): number {
		/** Milliseconds in one second. */
		const msPerSecond = 1000;

		return this.values[name] * msPerSecond;
	}
}
