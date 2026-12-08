import { readFileSync } from "node:fs";
import { z } from "zod";
import { Cause, Classification } from "@/incidents/Classification";
import type { Judgement } from "@/incidents/Classifier";

/** A zone name as the site plan writes it: `Z01` to `Z32`. */
const ZONE_NAME = /^Z\d{2}$/;

/** The site's own rules, as maintained in `data/site-rules.json`. */
const siteRulesSchema = z.strictObject({
	operatorMustSee: z.strictObject({
		description: z.string().min(1),
		reason: z.string().min(1),
		zones: z.array(z.string().regex(ZONE_NAME)),
	}),
});

/**
 * Rules the client sets for its own site, which override what the evidence alone would decide.
 * They live in `data/site-rules.json` so that a change of rule on site is a data edit.
 * Today there is one: zones where every alarm must reach the operator.
 */
export class SiteRules {
	/**
	 * @param mustSeeZones Zones where nothing is filtered.
	 * @param mustSeeReason Why, in a few words, for the operator and the record.
	 */
	private constructor(
		private readonly mustSeeZones: ReadonlySet<string>,
		private readonly mustSeeReason: string,
	) {}

	/**
	 * Loads and validates the site rules file.
	 * @param path Location of `site-rules.json`.
	 * @throws {Error} If the file is missing, is not JSON, or does not match the expected shape.
	 */
	public static load(path: string | URL): SiteRules {
		const text = readFileSync(path, "utf8");
		const json: unknown = JSON.parse(text);

		return SiteRules.fromJson(json);
	}

	/**
	 * Validates site rules already read from JSON.
	 * @param json Parsed content of a site rules file.
	 * @throws {Error} If a rule is missing, misnamed or malformed.
	 */
	public static fromJson(json: unknown): SiteRules {
		const parsed = siteRulesSchema.safeParse(json);

		if (!parsed.success) {
			throw new Error(`Invalid site rules file: ${z.prettifyError(parsed.error)}`);
		}

		const { zones, reason } = parsed.data.operatorMustSee;

		return new SiteRules(new Set(zones), reason);
	}

	/**
	 * Whether every alarm on a zone must reach the operator.
	 * @param zone Zone name.
	 */
	public mustReachOperator(zone: string): boolean {
		return this.mustSeeZones.has(zone);
	}

	/**
	 * Applies the site rules to what the evidence says about a case.
	 * @param zone Zone of the case.
	 * @param judgement The classifier's judgement, or null while it is still gathering evidence.
	 * @param alarmText The alarms in a few words, for a case shown before it is judged.
	 * @returns The judgement to act on. On a must-see zone it is never null and never a
	 * nuisance: an unjudged case is shown at once and an explained one is shown with its
	 * explanation. Elsewhere the judgement is returned unchanged.
	 */
	public apply(zone: string, judgement: Judgement | null, alarmText: string): Judgement | null {
		if (!this.mustReachOperator(zone)) {
			return judgement;
		}

		const rule = `Shown under site rule: ${this.mustSeeReason}`;

		if (judgement === null) {
			return {
				classification: Classification.OperatorReview,
				cause: Cause.Unknown,
				summary: `Alarm on ${zone}: ${alarmText}; checking camera and patrols. ${rule}`,
				evidence: [rule, "Evidence is still being gathered; this record will be updated"],
				camera: null,
				stillPath: null,
			};
		}

		if (judgement.classification !== Classification.Nuisance) {
			return judgement;
		}

		return {
			...judgement,
			classification: Classification.OperatorReview,
			summary: `${judgement.summary}. ${rule}`,
			evidence: [rule, ...judgement.evidence],
		};
	}
}
