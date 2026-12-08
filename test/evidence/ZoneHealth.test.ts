import { describe, expect, it } from "vitest";
import { ZoneHealth } from "@/evidence/ZoneHealth";
import { FeedEventKind, ZoneHealthState } from "@/gateway/FeedEvent";
import {
	HEARTBEAT_INTERVAL_MS,
	RULES,
	SITE,
	decodeAs,
	heartbeatA,
	heartbeatB,
	night,
} from "@test/fixtures/FeedFixtures";

/** How long a controller may stay quiet, from the rules. */
const SILENCE_MS = RULES.milliseconds("heartbeatSilenceSeconds");

/** Names of the zones controller A monitors. */
const A_ZONES = SITE.zonesOfController("A").map((zone) => zone.name);

/**
 * Applies a heartbeat frame and returns the changes it revealed.
 * @param health The tracker.
 * @param frame A heartbeat gateway frame.
 */
function beat(health: ZoneHealth, frame: string): ReturnType<ZoneHealth["recordHeartbeat"]> {
	return health.recordHeartbeat(decodeAs(FeedEventKind.Heartbeat, frame));
}

describe("ZoneHealth", () => {
	it("reports nothing while every zone stays OK", () => {
		const health = new ZoneHealth(SITE);

		expect(beat(health, heartbeatA(night(0)))).toEqual([]);
		expect(beat(health, heartbeatA(night(10)))).toEqual([]);
		expect(health.stateOf("Z05")).toBe(ZoneHealthState.Ok);
	});

	it("knows nothing of a zone before its controller reports", () => {
		expect(new ZoneHealth(SITE).stateOf("Z05")).toBeNull();
	});

	it("reports a zone going from OK to a state the documents do not describe, with the raw text", () => {
		const health = new ZoneHealth(SITE);
		beat(health, heartbeatA(night(0)));
		const changes = beat(health, heartbeatA(night(10), { "5": "LINE_FAULT" }));

		expect(changes).toEqual([
			{
				at: night(10),
				zones: ["Z05"],
				controller: "A",
				state: ZoneHealthState.Other,
				previous: ZoneHealthState.Ok,
				rawState: "LINE_FAULT",
			},
		]);
	});

	it("groups zones that changed the same way into one change", () => {
		const health = new ZoneHealth(SITE);
		beat(health, heartbeatB(night(0)));
		const changes = beat(health, heartbeatB(night(10), { "E-02": "DISABLED", "E-03": "DISABLED" }));

		expect(changes).toHaveLength(1);
		expect(changes[0]).toMatchObject({ zones: ["Z20", "Z21"], state: ZoneHealthState.Disabled });
	});

	it("reports a zone the controller stops listing as missing, and its return", () => {
		const health = new ZoneHealth(SITE);
		beat(health, heartbeatA(night(0)));
		const gone = beat(health, heartbeatA(night(10), {}, ["9"]));
		const back = beat(health, heartbeatA(night(20)));

		expect(gone).toMatchObject([{ zones: ["Z09"], state: "missing", previous: ZoneHealthState.Ok }]);
		expect(back).toMatchObject([{ zones: ["Z09"], state: ZoneHealthState.Ok, previous: "missing" }]);
	});

	it("reports a controller silent for longer than the rule once, naming all its zones", () => {
		const health = new ZoneHealth(SITE);
		beat(health, heartbeatA(night(0)));

		expect(health.checkSilence(night(0) + SILENCE_MS, SILENCE_MS)).toEqual([]);

		const silent = health.checkSilence(night(0) + SILENCE_MS + 1, SILENCE_MS);

		expect(silent).toEqual([
			{
				at: night(0) + SILENCE_MS + 1,
				zones: A_ZONES,
				controller: "A",
				state: "silent",
				previous: ZoneHealthState.Ok,
				rawState: null,
			},
		]);
		expect(health.checkSilence(night(0) + 2 * SILENCE_MS, SILENCE_MS)).toEqual([]);
		expect(health.stateOf("Z12")).toBe("silent");
	});

	it("reports the zones of a silent controller recovering when it reports again", () => {
		const health = new ZoneHealth(SITE);
		beat(health, heartbeatA(night(0)));
		health.checkSilence(night(0) + 2 * SILENCE_MS, SILENCE_MS);
		const back = beat(health, heartbeatA(night(0) + 2 * SILENCE_MS + HEARTBEAT_INTERVAL_MS));

		expect(back).toMatchObject([{ zones: A_ZONES, state: ZoneHealthState.Ok, previous: "silent" }]);
		expect(health.checkSilence(night(0) + 2 * SILENCE_MS + HEARTBEAT_INTERVAL_MS, SILENCE_MS)).toEqual([]);
	});

	it("does not read a feed gap as a controller going silent", () => {
		const health = new ZoneHealth(SITE);
		beat(health, heartbeatA(night(0)));
		const resumedAt = night(0) + 4 * SILENCE_MS;
		health.feedResumed(resumedAt);

		expect(health.checkSilence(resumedAt, SILENCE_MS)).toEqual([]);
		expect(health.checkSilence(resumedAt + SILENCE_MS, SILENCE_MS)).toEqual([]);
		const silent = health.checkSilence(resumedAt + SILENCE_MS + 1, SILENCE_MS);

		// Controller A, timed from the resume; and B, never heard, timed from the first check.
		expect(silent.map((change) => change.controller).sort()).toEqual(["A", "B"]);
	});

	// Doubtful behaviour: every undocumented state maps to `Other`, and changes are detected on
	// that mapped state, so a zone going from "LINE_FAULT" to "CUT" is not reported at all.
	it("reports a zone changing from one undocumented state to another", () => {
		const health = new ZoneHealth(SITE);
		beat(health, heartbeatA(night(0)));
		beat(health, heartbeatA(night(10), { "5": "LINE_FAULT" }));
		const changes = beat(health, heartbeatA(night(20), { "5": "CUT" }));

		expect(changes).toMatchObject([{ zones: ["Z05"], rawState: "CUT" }]);
	});

	// Doubtful behaviour: the first heartbeat only sets a baseline, so a zone that is already
	// faulty (or already missing) when the engine starts is never reported. A blind stretch of
	// fence at start-up is as important to the operator as one that goes blind later.
	it("reports a zone that is already faulty in its controller's first heartbeat", () => {
		const health = new ZoneHealth(SITE);
		const changes = beat(health, heartbeatA(night(0), { "5": "LINE_FAULT" }));

		expect(changes).toMatchObject([{ zones: ["Z05"], state: ZoneHealthState.Other, rawState: "LINE_FAULT" }]);
	});
});
