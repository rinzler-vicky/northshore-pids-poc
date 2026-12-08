import { describe, expect, it } from "vitest";
import type { CameraReading } from "@/evidence/camera/CameraClient";
import { FeedEventKind } from "@/gateway/FeedEvent";
import { AlarmCase, CameraVerdict } from "@/incidents/AlarmCase";
import {
	CAMERA_FRAME_MS,
	MONKEY_HITS,
	RULES,
	SCENES,
	type Scene,
	alarmOn,
	cameraReading,
	decodeAs,
	intrusionHits,
	night,
} from "@test/fixtures/FeedFixtures";

/** Zone the cases in this file are about. */
const ZONE = "Z12";

/** Camera that covers {@link ZONE}. */
const CAMERA = "C4";

/** The level at which a hit counts as strong, from the rules. */
const STRONG = RULES.value("strongAlarmLevel");

/** Longest gap between strong hits of one attack, from the rules. */
const MAX_GAP_SECONDS = RULES.value("signatureMaxGapSeconds");

/** Frames the camera takes before a verdict, from the rules. */
const FULL_LOOK = RULES.value("cameraReadings");

/**
 * A case on {@link ZONE} holding alarms at the given seconds and levels.
 * @param hits Seconds into the night and level of each alarm, in time order.
 */
function caseOf(...hits: [seconds: number, level: number][]): AlarmCase {
	const [first, ...rest] = hits.map(([seconds, level]) =>
		decodeAs(FeedEventKind.Alarm, alarmOn(night(seconds), ZONE, level)),
	);

	if (first === undefined) {
		throw new Error("A case needs at least one alarm");
	}

	const alarmCase = new AlarmCase(ZONE, first);
	alarmCase.alarms.push(...rest);

	return alarmCase;
}

/**
 * Consecutive camera frames of a scene, one per 3 s frame.
 * @param fromSeconds Seconds into the night of the first frame.
 * @param count How many frames.
 * @param scene What the camera sees.
 */
function frames(fromSeconds: number, count: number, scene: Scene): CameraReading[] {
	return Array.from({ length: count }, (_, index) => {
		const at = night(fromSeconds) + index * CAMERA_FRAME_MS;

		return cameraReading(CAMERA, ZONE, at, scene(at));
	});
}

describe("AlarmCase attack signature", () => {
	it("is the recorded intrusion: five strong hits 7–8 s apart", () => {
		const hits = intrusionHits(ZONE).map((hit): [number, number] => [hit.offsetSeconds, hit.level]);

		expect(caseOf(...hits).hasAttackSignature(RULES)).toBe(true);
	});

	it("needs the third strong hit", () => {
		expect(caseOf([0, 80], [7, 80]).hasAttackSignature(RULES)).toBe(false);
		expect(caseOf([0, 80], [7, 80], [14, 80]).hasAttackSignature(RULES)).toBe(true);
	});

	it("counts a hit at exactly the strong level, but not one below", () => {
		expect(caseOf([0, STRONG], [7, STRONG], [14, STRONG]).hasAttackSignature(RULES)).toBe(true);
		expect(caseOf([0, STRONG - 1], [7, STRONG - 1], [14, STRONG - 1]).hasAttackSignature(RULES)).toBe(false);
	});

	it("allows a gap of exactly the rule, but not a second more", () => {
		const gap = MAX_GAP_SECONDS;

		expect(caseOf([0, 80], [gap, 80], [2 * gap, 80]).hasAttackSignature(RULES)).toBe(true);
		expect(caseOf([0, 80], [gap + 1, 80], [2 * gap + 2, 80]).hasAttackSignature(RULES)).toBe(false);
	});

	it("is not broken by weak hits between the strong ones", () => {
		expect(caseOf([0, 80], [3, 40], [7, 80], [10, 45], [14, 80]).hasAttackSignature(RULES)).toBe(true);
	});

	it("is not the monkeys' rhythm, even if every hit were strong", () => {
		const monkeyRhythm = MONKEY_HITS.map((hit): [number, number] => [hit.offsetSeconds, STRONG]);

		expect(caseOf(...monkeyRhythm).hasAttackSignature(RULES)).toBe(false);
	});
});

describe("AlarmCase camera verdict", () => {
	it("calls seven intruder frames a person", () => {
		const alarmCase = caseOf([0, 80]);
		alarmCase.readings.push(...frames(0, FULL_LOOK, SCENES.intruder));

		expect(alarmCase.cameraVerdict(RULES)).toBe(CameraVerdict.Person);
	});

	it("calls the monkey mix an animal, although some frames read person", () => {
		const alarmCase = caseOf([0, 60]);
		alarmCase.readings.push(...frames(0, FULL_LOOK, SCENES.monkeys));

		expect(alarmCase.readings.some((reading) => reading.label === "person")).toBe(true);
		expect(alarmCase.cameraVerdict(RULES)).toBe(CameraVerdict.Animal);
	});

	it("does not call two person frames a person", () => {
		const alarmCase = caseOf([0, 80]);
		alarmCase.readings.push(...frames(0, 2, SCENES.intruder));

		expect(alarmCase.cameraVerdict(RULES)).not.toBe(CameraVerdict.Person);
	});

	it("calls an empty fence clear, flickering animal frames included", () => {
		const alarmCase = caseOf([0, 55]);
		alarmCase.readings.push(...frames(0, 10, SCENES.emptyFence));

		expect(alarmCase.readings.some((reading) => reading.label === "animal")).toBe(true);
		expect(alarmCase.cameraVerdict(RULES)).toBe(CameraVerdict.Clear);
		expect(alarmCase.sawSomething()).toBe(false);
	});

	it("has no verdict without readings", () => {
		expect(caseOf([0, 80]).cameraVerdict(RULES)).toBe(CameraVerdict.None);
	});

	it("does not count a person below the confidence rule", () => {
		const alarmCase = caseOf([0, 80]);
		const faint = RULES.value("personMinConfidence") - 0.01;
		alarmCase.readings.push(...frames(0, FULL_LOOK, () => ({ label: "person", confidence: faint })));

		expect(alarmCase.cameraVerdict(RULES)).not.toBe(CameraVerdict.Person);
	});

	it("ignores frames taken before the first strong alarm", () => {
		const alarmCase = caseOf([0, 50], [30, 85]);
		alarmCase.readings.push(...frames(0, 5, SCENES.emptyFence), ...frames(30, 3, SCENES.intruder));

		expect(alarmCase.relevantReadings(RULES)).toHaveLength(3);
		expect(alarmCase.cameraVerdict(RULES)).toBe(CameraVerdict.Person);
	});

	it("keeps every frame while no alarm is strong", () => {
		const alarmCase = caseOf([0, 50], [30, 55]);
		alarmCase.readings.push(...frames(0, 5, SCENES.emptyFence));

		expect(alarmCase.relevantReadings(RULES)).toHaveLength(5);
	});

	it("picks the most confident reading of a label for the record", () => {
		const alarmCase = caseOf([0, 60]);
		alarmCase.readings.push(...frames(0, FULL_LOOK, SCENES.monkeys));
		const best = alarmCase.bestReading("animal");

		expect(best?.confidence).toBe(Math.max(...alarmCase.readings.map((reading) => reading.confidence)));
		expect(alarmCase.bestReading("vehicle")).toBeNull();
	});

	it("reports its first and last alarm and its peak level", () => {
		const alarmCase = caseOf([0, 50], [30, 85], [40, 60]);

		expect(alarmCase.openedAt).toBe(night(0));
		expect(alarmCase.lastAlarmAt).toBe(night(40));
		expect(alarmCase.peakLevel).toBe(85);
		expect(alarmCase.hasStrongAlarm(RULES)).toBe(true);
	});
});
