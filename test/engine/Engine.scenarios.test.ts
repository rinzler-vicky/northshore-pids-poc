/**
 * The whole decision engine on scripted nights built from what the real site measured: each
 * scenario feeds gateway frames through the decoder into `Engine.handle`, with a scripted camera,
 * and asserts what reached the incident sink. Site time advances through the frames (a weather
 * reading every 3 s); the camera desk's wall-clock waits run on vitest's fake timers.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SiteTime } from "@/clock/SiteTime";
import { Engine } from "@/engine/Engine";
import { FeedEventKind } from "@/gateway/FeedEvent";
import { Cause, Classification, OPERATOR_FACING } from "@/incidents/Classification";
import type { IncidentWire } from "@/incidents/Incident";
import {
	CALM,
	CAMERA_FRAME_MS,
	CONTROLLER_B_INTRUSION_LEVELS,
	FEED_DECODER,
	GUARD_TAGS,
	GUST_HITS,
	HEARTBEAT_INTERVAL_MS,
	type Hit,
	INTRUSION_THIRD_HIT_SECONDS,
	MONKEY_HITS,
	NIGHT_START_MS,
	PATROL_PING_INTERVAL_MS,
	RULES,
	RecordingPublisher,
	SCENES,
	SECOND_MS,
	SITE,
	SITE_RULES,
	type Scene,
	ScriptedCamera,
	WINDY,
	type WeatherReading,
	alarmA,
	alarmOn,
	blePing,
	gatewayFrame,
	heartbeatA,
	heartbeatB,
	intrusionHits,
	nextMessageId,
	night,
	weatherFrame,
} from "@test/fixtures/FeedFixtures";

/** Wall-clock time let pass per 3 s site tick: a little over the camera desk's 120 ms poll. */
const WALL_PER_TICK_MS = 150;

/** Site seconds a case needs, after its last alarm, to close and send its last update. */
const CLOSE_SECONDS = RULES.value("caseQuietSeconds") + 2 * (CAMERA_FRAME_MS / SECOND_MS);

/** Heartbeat silence the engine tolerates, from the rules. */
const SILENCE_SECONDS = RULES.value("heartbeatSilenceSeconds");

/** Keys the sink accepts on an incident (brief appendix, "Incident format"). */
const SINK_KEYS = new Set([
	"incident_id",
	"opened_at",
	"updated_at",
	"classification",
	"cause",
	"zones",
	"alarm_ids",
	"camera",
	"summary",
]);

/** Keys every incident must carry. */
const REQUIRED_KEYS = [...SINK_KEYS].filter((key) => key !== "camera");

/** Site-time text with the +05:30 offset. */
const SITE_TEXT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+05:30$/u;

/** Zone names on the site plan: Z01 to Z32. */
const ZONE_NAME = /^Z(0[1-9]|[12]\d|3[0-2])$/u;

/** One scripted feed message: its site instant and the gateway frame. */
interface Cue {
	at: number;
	frame: string;
}

/**
 * A plant on one scripted night: the engine with a scripted camera and a recording publisher,
 * fed through the real decoder, with site time ticking on via weather readings.
 */
class PlantRun {
	public readonly camera: ScriptedCamera;

	public readonly publisher = new RecordingPublisher();

	public readonly engine: Engine;

	/** Gateway ids of every alarm the engine was fed. */
	public readonly alarmIds: string[] = [];

	private siteNow = NIGHT_START_MS;

	/**
	 * @param scenes What the cameras see per zone.
	 * @param weather What the weather station reports throughout.
	 */
	public constructor(
		scenes: Readonly<Record<string, Scene>>,
		private readonly weather: WeatherReading,
	) {
		this.camera = new ScriptedCamera(scenes);
		this.engine = new Engine({
			site: SITE,
			rules: RULES,
			siteRules: SITE_RULES,
			cameras: this.camera,
			publisher: this.publisher,
			stills: (path) => Promise.reject(new Error(`No stills in tests: ${path}`)),
		});
		this.camera.follow(() => this.engine.snapshot().siteTimeMs);
	}

	/**
	 * Feeds cues in time order, ticking site time every 3 s between them, then on until a time.
	 * @param cues Scripted messages, in any order.
	 * @param untilSeconds Seconds into the night to keep ticking to.
	 */
	public async play(cues: readonly Cue[], untilSeconds: number): Promise<void> {
		const ordered = [...cues].sort((first, second) => first.at - second.at);
		let nextTick = this.siteNow + CAMERA_FRAME_MS;

		for (const cue of ordered) {
			for (; nextTick < cue.at; nextTick += CAMERA_FRAME_MS) {
				await this.tick(nextTick);
			}

			this.feed(cue.frame);
		}

		for (; nextTick <= night(untilSeconds); nextTick += CAMERA_FRAME_MS) {
			await this.tick(nextTick);
		}
	}

	/**
	 * Lets site time pass with no message at all, as during a feed outage.
	 * @param seconds Site seconds of silence.
	 */
	public silence(seconds: number): void {
		this.siteNow += seconds * SECOND_MS;
	}

	/** Incidents whose every version was published, latest version each. */
	public incidents(): IncidentWire[] {
		return this.publisher.latest();
	}

	/**
	 * Decodes a frame and hands it to the engine.
	 * @param frame A gateway frame.
	 */
	private feed(frame: string): void {
		const event = FEED_DECODER.decode(frame, this.siteNow);

		if (event.kind === FeedEventKind.Alarm) {
			this.alarmIds.push(event.id);
		}

		this.siteNow = Math.max(this.siteNow, event.at);
		this.engine.handle(event);
	}

	/**
	 * One 3 s step: a weather reading moves the site clock, then wall time runs for the camera.
	 * @param at Site instant of the tick.
	 */
	private async tick(at: number): Promise<void> {
		this.feed(weatherFrame(at, this.weather));
		await vi.advanceTimersByTimeAsync(WALL_PER_TICK_MS);
	}
}

/**
 * Cues for fence hits, each in its zone's controller dialect.
 * @param startSeconds Seconds into the night of the sequence's start.
 * @param hits The hits.
 */
function hitCues(startSeconds: number, hits: readonly Hit[]): Cue[] {
	return hits.map((hit) => {
		const at = night(startSeconds + hit.offsetSeconds);

		return { at, frame: alarmOn(at, hit.zone, hit.level) };
	});
}

/**
 * Cues repeated at a fixed interval.
 * @param fromSeconds Seconds into the night of the first.
 * @param toSeconds Seconds into the night after which none is sent.
 * @param intervalMs Site milliseconds between them.
 * @param build Builds the frame for an instant.
 */
function everyCue(fromSeconds: number, toSeconds: number, intervalMs: number, build: (at: number) => string): Cue[] {
	const cues: Cue[] = [];

	for (let at = night(fromSeconds); at <= night(toSeconds); at += intervalMs) {
		cues.push({ at, frame: build(at) });
	}

	return cues;
}

/**
 * Both controllers' heartbeats every 10 s.
 * @param fromSeconds Seconds into the night of the first.
 * @param toSeconds Seconds into the night of the last.
 */
function heartbeatCues(fromSeconds: number, toSeconds: number): Cue[] {
	return [
		...everyCue(fromSeconds, toSeconds, HEARTBEAT_INTERVAL_MS, (at) => heartbeatA(at)),
		...everyCue(fromSeconds, toSeconds, HEARTBEAT_INTERVAL_MS, (at) => heartbeatB(at)),
	];
}

/**
 * Site instant of a published version's last change.
 * @param version A published incident.
 */
function updatedAt(version: IncidentWire): number {
	return SiteTime.parse(version.updated_at);
}

/**
 * Whether a published version is put in front of the operator.
 * @param version A published incident.
 */
function operatorFacing(version: IncidentWire): boolean {
	return OPERATOR_FACING.has(version.classification);
}

/**
 * A value the test cannot go on without; fails the test, naming it, when it is absent.
 * @param value The value.
 * @param what What it is, for the failure message.
 */
function must<T>(value: T | undefined, what: string): T {
	if (value === undefined) {
		throw new Error(`Expected ${what}, found none`);
	}

	return value;
}

/**
 * The one incident on a zone, failing the test if there is not exactly one.
 * @param run The finished run.
 * @param zone Zone name.
 */
function onlyIncidentOn(run: PlantRun, zone: string): IncidentWire {
	const found = run.publisher.latestOn(zone);

	expect(found, `incidents on ${zone}`).toHaveLength(1);

	return must(found[0], `an incident on ${zone}`);
}

/**
 * The first version of an incident published as an intrusion.
 * @param run The finished run.
 * @param incident The incident.
 */
function firstIntrusionOf(run: PlantRun, incident: IncidentWire): IncidentWire {
	const versions = run.publisher.versionsOf(incident.incident_id);
	const intrusion = versions.find((version) => version.classification === Classification.Intrusion);

	return must(intrusion, `an intrusion version of ${incident.incident_id}`);
}

/** Scenario a: the recorded intrusion on Z12 while wind sets off the sea-side fence. */
async function intrusionDuringWind(): Promise<PlantRun> {
	const run = new PlantRun({ Z12: SCENES.intruder }, WINDY);
	const attackStart = 10;
	const later = [
		{ offsetSeconds: 50, zone: "Z12", level: 45 },
		{ offsetSeconds: 58, zone: "Z12", level: 52 },
	];
	await run.play(
		[
			...hitCues(0, GUST_HITS),
			...hitCues(40, GUST_HITS),
			...hitCues(attackStart, intrusionHits("Z12")),
			...hitCues(0, later),
			{ at: night(75), frame: blePing(night(75), GUARD_TAGS[0], "Z13") },
		],
		58 + CLOSE_SECONDS,
	);

	return run;
}

/** Scenario b: the same attack pattern on controller B, zone E-06 (Z24). */
async function intrusionOnControllerB(): Promise<PlantRun> {
	const run = new PlantRun({ Z24: SCENES.intruder }, CALM);
	await run.play(hitCues(0, intrusionHits("Z24", CONTROLLER_B_INTRUSION_LEVELS)), 30 + CLOSE_SECONDS);

	return run;
}

/** Scenario c: monkeys wandering Z14 → Z15 → Z16. */
async function monkeys(): Promise<PlantRun> {
	const run = new PlantRun({ Z14: SCENES.monkeys, Z15: SCENES.monkeys, Z16: SCENES.monkeys }, CALM);
	const last = Math.max(...MONKEY_HITS.map((hit) => hit.offsetSeconds));
	await run.play(hitCues(0, MONKEY_HITS), last + CLOSE_SECONDS);

	return run;
}

/** Scenario d: one gust sets off six sea-side zones at levels 30–60. */
async function gust(): Promise<PlantRun> {
	const run = new PlantRun({}, WINDY);
	await run.play(hitCues(0, GUST_HITS), 5 + CLOSE_SECONDS);

	return run;
}

/** Zones the patrol walks along, one every 30 s. */
const PATROL_ROUTE = ["Z29", "Z30", "Z31", "Z32"] as const;

/** Site seconds the patrol spends at each zone of its route. */
const PATROL_SECONDS_PER_ZONE = 30;

/** Scenario e: two guards walk Z29 → Z32 pinging their readers, brushing the fence on the way. */
async function patrol(): Promise<PlantRun> {
	const scenes = Object.fromEntries(PATROL_ROUTE.map((zone) => [zone, SCENES.guard]));
	const run = new PlantRun(scenes, CALM);
	const walkEnd = PATROL_ROUTE.length * PATROL_SECONDS_PER_ZONE - 1;

	/**
	 * Where the guards are at an instant.
	 * @param at Site instant.
	 */
	const zoneAt = (at: number): string => {
		const leg = Math.floor((at - night(0)) / (PATROL_SECONDS_PER_ZONE * SECOND_MS));

		return must(PATROL_ROUTE[leg], `a patrol zone at ${SiteTime.clock(at)}`);
	};
	const [firstGuard, secondGuard] = GUARD_TAGS;
	const pings = [
		...everyCue(0, walkEnd, PATROL_PING_INTERVAL_MS, (at) => blePing(at, firstGuard, zoneAt(at))),
		...everyCue(2, walkEnd, PATROL_PING_INTERVAL_MS, (at) => blePing(at, secondGuard, zoneAt(at))),
	];
	const brushes = PATROL_ROUTE.map((zone, index) => ({
		offsetSeconds: index * PATROL_SECONDS_PER_ZONE + 8,
		zone,
		level: 44 + 6 * index,
	}));
	await run.play([...pings, ...hitCues(0, brushes)], walkEnd + CLOSE_SECONDS);

	return run;
}

/** Scenario f: the attack pattern on Z09, which no camera covers. */
async function intrusionWithoutCamera(): Promise<PlantRun> {
	const run = new PlantRun({}, CALM);
	await run.play(hitCues(0, intrusionHits("Z09")), 30 + CLOSE_SECONDS);

	return run;
}

/** Scenario g: one level-55 alarm on a calm night, and an empty fence on camera. */
async function loneAlarm(): Promise<PlantRun> {
	const run = new PlantRun({}, CALM);
	await run.play(hitCues(0, [{ offsetSeconds: 0, zone: "Z05", level: 55 }]), CLOSE_SECONDS);

	return run;
}

/** Scenario h, plain: Z05 reports an undocumented state for 50 s, then OK again. */
async function zoneFault(): Promise<PlantRun> {
	const run = new PlantRun({}, CALM);
	const beats = everyCue(0, 150, HEARTBEAT_INTERVAL_MS, (at) =>
		at >= night(30) && at < night(80) ? heartbeatA(at, { "5": "LINE_FAULT" }) : heartbeatA(at),
	);
	await run.play(beats, 150);

	return run;
}

/** Scenario h, after an alarm: Z07 alarms, then its controller reports it cut. */
async function faultAfterAlarm(): Promise<PlantRun> {
	const run = new PlantRun({}, CALM);
	const beats = everyCue(0, 150, HEARTBEAT_INTERVAL_MS, (at) =>
		at >= night(30) ? heartbeatA(at, { "7": "CUT" }) : heartbeatA(at),
	);
	await run.play([...beats, ...hitCues(20, [{ offsetSeconds: 0, zone: "Z07", level: 50 }])], 150);

	return run;
}

/** Scenario i: controller A stops sending heartbeats for two minutes, then comes back. */
async function controllerSilent(): Promise<PlantRun> {
	const run = new PlantRun({}, CALM);
	const beatsA = [
		...everyCue(0, 30, HEARTBEAT_INTERVAL_MS, (at) => heartbeatA(at)),
		...everyCue(150, 180, HEARTBEAT_INTERVAL_MS, (at) => heartbeatA(at)),
	];
	const beatsB = everyCue(0, 180, HEARTBEAT_INTERVAL_MS, (at) => heartbeatB(at));
	await run.play([...beatsA, ...beatsB], 180);

	return run;
}

/** Scenario i, feed gap: the gateway connection drops for two minutes, then events resume. */
async function feedGap(): Promise<PlantRun> {
	const run = new PlantRun({}, CALM);
	await run.play(heartbeatCues(0, 30), 30);
	run.engine.feedStatus({ connected: false, reconnects: 0, missedMessages: 0 });
	run.silence(120);
	run.engine.feedStatus({ connected: true, reconnects: 1, missedMessages: 0 });
	await run.play(heartbeatCues(160, 220), 220);

	return run;
}

/**
 * An alarm from controller A for Z12 whose level cannot be read.
 * @param at Gateway receive time.
 * @param id Gateway message id.
 */
function unreadableAlarmCue(at: number, id = nextMessageId()): Cue {
	return { at, frame: gatewayFrame("pids", at, { ctrl: "A", type: "ALARM", zone: 12, level: "high" }, id) };
}

/** Scenario j: a fence message for Z12 that cannot be read, and one for a zone A does not own. */
async function unreadableAlarm(): Promise<PlantRun> {
	const run = new PlantRun({}, CALM);
	await run.play([unreadableAlarmCue(night(5)), { at: night(10), frame: alarmA(night(10), 20, 80) }], CLOSE_SECONDS);

	return run;
}

/** Every scenario, for the checks that apply to all of them. */
const SCENARIOS: Record<string, () => Promise<PlantRun>> = {
	"intrusion during wind": intrusionDuringWind,
	"intrusion on controller B": intrusionOnControllerB,
	monkeys,
	gust,
	patrol,
	"intrusion without camera": intrusionWithoutCamera,
	"lone alarm": loneAlarm,
	"zone fault": zoneFault,
	"fault after alarm": faultAfterAlarm,
	"controller silent": controllerSilent,
	"feed gap": feedGap,
	"unreadable alarm": unreadableAlarm,
};

describe("Engine scenarios", () => {
	beforeEach(() => {
		vi.useFakeTimers();
		vi.spyOn(process.stderr, "write").mockReturnValue(true);
	});

	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	describe("a. intrusion on Z12 during wind", () => {
		it("is raised as an intrusion by a person no later than the third strong hit", async () => {
			const run = await intrusionDuringWind();
			const incident = onlyIncidentOn(run, "Z12");
			const thirdHit = night(10 + INTRUSION_THIRD_HIT_SECONDS);

			expect(updatedAt(firstIntrusionOf(run, incident))).toBeLessThanOrEqual(thirdHit);
			expect(incident).toMatchObject({ classification: Classification.Intrusion, cause: Cause.Person });
			expect(incident.camera?.label).toBe("person");
		});

		it("is never downgraded by later weak alarms or a guard arriving", async () => {
			const run = await intrusionDuringWind();
			const incident = onlyIncidentOn(run, "Z12");
			const versions = run.publisher.versionsOf(incident.incident_id);
			const firstIntrusion = versions.findIndex((version) => version.classification === Classification.Intrusion);
			const afterwards = versions.slice(firstIntrusion).map((version) => version.classification);

			expect(firstIntrusion).toBeGreaterThanOrEqual(0);
			expect(new Set(afterwards)).toEqual(new Set([Classification.Intrusion]));
			expect(incident.alarm_ids).toHaveLength(7);
		});
	});

	describe("b. intrusion on controller B", () => {
		it("raises the same attack pattern on E-06 (Z24) as an intrusion", async () => {
			const run = await intrusionOnControllerB();
			const incident = onlyIncidentOn(run, "Z24");

			expect(incident).toMatchObject({ classification: Classification.Intrusion, cause: Cause.Person });
			expect(updatedAt(firstIntrusionOf(run, incident))).toBeLessThanOrEqual(night(INTRUSION_THIRD_HIT_SECONDS));
		});
	});

	describe("c. monkeys", () => {
		it("records every zone they cross as a nuisance caused by an animal", async () => {
			const run = await monkeys();

			for (const zone of ["Z14", "Z15", "Z16"]) {
				expect(onlyIncidentOn(run, zone)).toMatchObject({
					classification: Classification.Nuisance,
					cause: Cause.Animal,
				});
			}
		});

		it("never puts anything in front of the operator", async () => {
			const run = await monkeys();

			expect(run.publisher.published.filter(operatorFacing)).toEqual([]);
		});
	});

	describe("d. gust on the sea side", () => {
		it("records all six zones as nuisance caused by the weather", async () => {
			const run = await gust();
			const incidents = run.incidents();

			expect(incidents.map((incident) => incident.zones[0]).sort()).toEqual(
				GUST_HITS.map((hit) => hit.zone).sort(),
			);

			for (const incident of incidents) {
				expect(incident, incident.zones.join()).toMatchObject({
					classification: Classification.Nuisance,
					cause: Cause.Weather,
				});
			}
		});

		// Bug: Z09 has no camera, so its case counts as settled at once and is judged on the first
		// hit of the gust, before any other zone has alarmed; with no storm yet it is sent as
		// operator_review, and only the 45 s deadline turns it into weather. The operator is paged
		// for every gust that reaches Z09 (or any zone whose camera is down) first.
		it("never puts any of them in front of the operator, not even for a moment", async () => {
			const run = await gust();
			const flagged = run.publisher.published.filter(operatorFacing);
			const described = flagged.map(
				(version) => `${version.zones.join()} ${version.classification} at ${version.updated_at}`,
			);

			expect(described).toEqual([]);
		});
	});

	describe("e. patrol Z29 → Z32", () => {
		it("records every alarm the guards cause as a patrol nuisance, though the camera sees a person", async () => {
			const run = await patrol();

			for (const zone of PATROL_ROUTE) {
				expect(onlyIncidentOn(run, zone)).toMatchObject({
					classification: Classification.Nuisance,
					cause: Cause.Patrol,
				});
			}

			expect(run.publisher.published.filter(operatorFacing)).toEqual([]);
		});
	});

	describe("f. attack on Z09, which has no camera", () => {
		it("is still raised as an intrusion by the third strong hit", async () => {
			const run = await intrusionWithoutCamera();
			const incident = onlyIncidentOn(run, "Z09");

			expect(incident.classification).toBe(Classification.Intrusion);
			expect(incident.camera).toBeUndefined();
			expect(updatedAt(firstIntrusionOf(run, incident))).toBeLessThanOrEqual(night(INTRUSION_THIRD_HIT_SECONDS));
		});
	});

	describe("g. lone alarm on a calm night", () => {
		it("goes to the operator for review when the camera sees nothing", async () => {
			const run = await loneAlarm();

			expect(onlyIncidentOn(run, "Z05")).toMatchObject({
				classification: Classification.OperatorReview,
				cause: Cause.Unknown,
			});
			expect(run.camera.looks.map((look) => look.zone)).toEqual(["Z05"]);
		});
	});

	describe("l. site rule: the tank-farm stretch is never filtered", () => {
		it("shows a weak alarm there to the operator at once and never files it as a nuisance", async () => {
			const run = new PlantRun({}, CALM);
			await run.play(hitCues(0, [{ offsetSeconds: 0, zone: "Z20", level: 12 }]), CLOSE_SECONDS);
			const incident = onlyIncidentOn(run, "Z20");
			const versions = run.publisher.versionsOf(incident.incident_id);
			const first = must(versions[0], "the first version");

			expect(versions.map((version) => version.classification)).not.toContain(Classification.Nuisance);
			expect(first.classification).toBe(Classification.OperatorReview);
			expect(first.updated_at).toBe(first.opened_at);
			expect(incident.summary).toContain("site rule");
		});

		it("records the same weak alarm anywhere else without raising it", async () => {
			const run = new PlantRun({}, CALM);
			await run.play(hitCues(0, [{ offsetSeconds: 0, zone: "Z05", level: 12 }]), CLOSE_SECONDS);

			expect(onlyIncidentOn(run, "Z05").classification).toBe(Classification.Nuisance);
		});
	});

	describe("h. zone health", () => {
		it("reports a zone going from OK to an unknown state as a sensor fault, and updates it on recovery", async () => {
			const run = await zoneFault();
			const incident = onlyIncidentOn(run, "Z05");
			const versions = run.publisher.versionsOf(incident.incident_id);
			const first = must(versions[0], "the fault's first version");

			expect(versions).toHaveLength(2);
			expect(first).toMatchObject({ classification: Classification.SensorFault, zones: ["Z05"] });
			expect(updatedAt(first)).toBe(night(30));
			expect(updatedAt(incident)).toBe(night(80));
			expect(incident.classification).toBe(Classification.SensorFault);
			expect(incident.summary).toContain("LINE_FAULT");
		});

		it("treats a fault right after an alarm on the zone as possible tampering", async () => {
			const run = await faultAfterAlarm();
			const tamper = run.incidents().filter((incident) => incident.cause === Cause.Tamper);

			expect(tamper).toHaveLength(1);
			expect(tamper[0]).toMatchObject({ classification: Classification.OperatorReview, zones: ["Z07"] });
		});
	});

	describe("i. controller silence", () => {
		it("reports a silent controller once, naming its zones, and updates it when it reports again", async () => {
			const run = await controllerSilent();
			const faults = run.incidents().filter((incident) => incident.classification === Classification.SensorFault);
			const zonesOfA = SITE.zonesOfController("A").map((zone) => zone.name);

			expect(faults).toHaveLength(1);

			const fault = must(faults[0], "the silence fault");
			const versions = run.publisher.versionsOf(fault.incident_id);
			const first = must(versions[0], "the silence fault's first version");

			expect(fault.zones).toEqual(zonesOfA);
			expect(versions).toHaveLength(2);
			expect(updatedAt(first)).toBeGreaterThan(night(30 + SILENCE_SECONDS));
			expect(updatedAt(fault)).toBeGreaterThanOrEqual(night(150));
		});

		it("does not read a gap in the feed as a silent controller", async () => {
			const run = await feedGap();

			expect(run.incidents()).toEqual([]);
		});

		// Doubtful behaviour: silence is only measured from a controller's first heartbeat, so a
		// controller that is already dead when the engine starts is never reported and its zones
		// stay unmonitored without anyone being told.
		it("reports a controller that never sends a heartbeat at all", async () => {
			const run = new PlantRun({}, CALM);
			await run.play(
				everyCue(0, 120, HEARTBEAT_INTERVAL_MS, (at) => heartbeatA(at)),
				120,
			);
			const faults = run.incidents().filter((incident) => incident.classification === Classification.SensorFault);

			expect(faults.map((incident) => incident.zones)).toEqual([
				SITE.zonesOfController("B").map((zone) => zone.name),
			]);
		});
	});

	describe("j. unreadable fence message", () => {
		it("puts an unreadable alarm-like message for a known zone in front of the operator", async () => {
			const run = await unreadableAlarm();
			const incidents = run.incidents();

			expect(incidents).toHaveLength(1);
			expect(incidents[0]).toMatchObject({
				classification: Classification.OperatorReview,
				zones: ["Z12"],
			});
			expect(run.engine.snapshot().feed.unrecognisedMessages).toBe(2);
		});

		// Doubtful behaviour: the 60 s suppression window restarts on every unreadable message, so
		// a zone that keeps sending them every 30 s gets one incident for the first and none of
		// the rest ever reaches the sink, against "never dropped" in the engine's own contract.
		it("reflects every unreadable alarm-like message in an incident, not only the first", async () => {
			const run = new PlantRun({}, CALM);
			const ids = Array.from({ length: 6 }, () => nextMessageId());
			const cues = ids.map((id, index) => unreadableAlarmCue(night(index * 30), id));
			await run.play(cues, 150 + CLOSE_SECONDS);
			const covered = new Set(run.incidents().flatMap((incident) => incident.alarm_ids));

			expect(ids.filter((id) => !covered.has(id))).toEqual([]);
		});
	});

	describe("k. sink format", () => {
		it.each(Object.keys(SCENARIOS))("every incident published in %s matches the sink format", async (name) => {
			const scenario = SCENARIOS[name];

			if (scenario === undefined) {
				throw new Error(`No scenario ${name}`);
			}

			const run = await scenario();

			for (const version of run.publisher.published) {
				const label = `${version.incident_id} ${version.summary}`;

				expect(
					Object.keys(version).filter((key) => !SINK_KEYS.has(key)),
					label,
				).toEqual([]);
				expect(Object.keys(version), label).toEqual(expect.arrayContaining(REQUIRED_KEYS));
				expect(version.opened_at, label).toMatch(SITE_TEXT);
				expect(version.updated_at, label).toMatch(SITE_TEXT);
				expect(updatedAt(version), label).toBeGreaterThanOrEqual(SiteTime.parse(version.opened_at));
				expect(Object.values(Classification), label).toContain(version.classification);
				expect(Object.values(Cause), label).toContain(version.cause);
				expect(version.zones.length, label).toBeGreaterThan(0);
				expect(
					version.zones.every((zone) => ZONE_NAME.test(zone)),
					label,
				).toBe(true);
				expect(version.summary.length, label).toBeGreaterThan(0);

				if (version.camera !== undefined) {
					expect(version.camera.id, label).toMatch(/^C[1-8]$/u);
					expect(version.camera.confidence, label).toBeGreaterThanOrEqual(0);
					expect(version.camera.confidence, label).toBeLessThanOrEqual(1);
				}
			}

			const covered = new Set(run.incidents().flatMap((incident) => incident.alarm_ids));

			expect(run.alarmIds.filter((id) => !covered.has(id))).toEqual([]);
		});
	});
});
