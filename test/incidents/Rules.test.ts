import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { type RuleName, Rules } from "@/incidents/Rules";
import { RULES, RULES_PATH, SECOND_MS } from "@test/fixtures/FeedFixtures";

/** The real rules file as plain JSON, to compare against and to break on purpose. */
const RULES_FILE = z
	.record(z.string(), z.object({ description: z.string(), value: z.number() }))
	.parse(JSON.parse(readFileSync(RULES_PATH, "utf8")));

/**
 * Narrows a key of the real rules file to a rule name; the schema is strict, so every key is one.
 * @param name A key of {@link RULES_FILE}.
 */
function isRuleName(name: string): name is RuleName {
	return Object.hasOwn(RULES_FILE, name);
}

/**
 * A copy of the real rules file with one change.
 * @param change Edits the copy in place.
 */
function editedRules(change: (rules: Record<string, unknown>) => void): Record<string, unknown> {
	const copy: Record<string, unknown> = structuredClone(RULES_FILE);
	change(copy);

	return copy;
}

describe("Rules", () => {
	it("loads every rule in data/rules.json with its value", () => {
		const names = Object.keys(RULES_FILE).filter(isRuleName);

		expect(names).toHaveLength(Object.keys(RULES_FILE).length);

		for (const name of names) {
			expect(RULES.value(name)).toBe(RULES_FILE[name]?.value);
			expect(RULES.milliseconds(name)).toBe((RULES_FILE[name]?.value ?? Number.NaN) * SECOND_MS);
		}
	});

	it("rejects a file with a rule missing, naming it", () => {
		const json = editedRules((rules) => {
			delete rules["strongAlarmLevel"];
		});

		expect(() => Rules.fromJson(json)).toThrow(/strongAlarmLevel/u);
	});

	it("rejects a file with a misspelt rule", () => {
		const json = editedRules((rules) => {
			rules["strongAlarmLevl"] = rules["strongAlarmLevel"];
			delete rules["strongAlarmLevel"];
		});

		expect(() => Rules.fromJson(json)).toThrow(/Invalid rules file/u);
	});

	it("rejects a rule whose value is not a number", () => {
		const json = editedRules((rules) => {
			rules["assessSeconds"] = { description: "seconds", value: "45" };
		});

		expect(() => Rules.fromJson(json)).toThrow(/assessSeconds/u);
	});

	it("rejects a rule without a description", () => {
		const json = editedRules((rules) => {
			rules["assessSeconds"] = { description: "", value: 45 };
		});

		expect(() => Rules.fromJson(json)).toThrow(/assessSeconds/u);
	});

	it("fails loudly when the file is missing", () => {
		expect(() => Rules.load(join(import.meta.dirname, "no-such-rules.json"))).toThrow();
	});
});
