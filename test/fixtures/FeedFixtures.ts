/**
 * Named fixtures for the decision-engine tests: gateway frames in both controller dialects,
 * weather and patrol-tag frames, the site and rules the engine runs with, a scripted fake camera
 * and a recording incident publisher. Every measured fact about the real site lives here once.
 */
import { join } from "node:path";
import { SiteTime } from "@/clock/SiteTime";
import { type CameraReading, LookOutcome, type LookResult } from "@/evidence/camera/CameraClient";
import type { CameraPort } from "@/evidence/camera/CameraDesk";
import { FeedDecoder } from "@/gateway/FeedDecoder";
import type { FeedEvent, FeedEventKind } from "@/gateway/FeedEvent";
import type { IncidentWire } from "@/incidents/Incident";
import type { IncidentPublisher } from "@/incidents/IncidentSink";
import { Rules } from "@/incidents/Rules";
import { SiteRules } from "@/incidents/SiteRules";
import { SiteMap } from "@/site/SiteMap";
import { SITE_GEOJSON } from "@test/fixtures/ControlRoomFixtures";

/** Milliseconds in one second. */
export const SECOND_MS = 1000;

/** The site plan the engine runs on (zones Z01–Z32, cameras C1–C8). */
export const SITE = SiteMap.fromGeoJson(SITE_GEOJSON);

/** Location of the real thresholds file. */
export const RULES_PATH = join(import.meta.dirname, "..", "..", "data", "rules.json");

/** The real thresholds from `data/rules.json`. */
export const RULES = Rules.load(RULES_PATH);

/** The real site rules from `data/site-rules.json`. */
export const SITE_RULES = SiteRules.load(join(import.meta.dirname, "..", "..", "data", "site-rules.json"));

/** Decoder over {@link SITE}, shared by every test that needs decoded events. */
export const FEED_DECODER = new FeedDecoder(SITE);

/** Start of the fixture night: 23:00 site time, on a 3 s camera frame boundary. */
export const NIGHT_START_MS = SiteTime.parse("2026-12-07T23:00:00+05:30");

/** Camera frames arrive every 3 s of site time (camera API document). */
export const CAMERA_FRAME_MS = 3 * SECOND_MS;

/** Controller A's own `ts` runs about 190 s behind the gateway's `gw_ts`. */
export const CONTROLLER_A_CLOCK_LAG_MS = 190 * SECOND_MS;

/** Controllers send a heartbeat every 10 s of site time. */
export const HEARTBEAT_INTERVAL_MS = 10 * SECOND_MS;

/** A guard tag pings the reader of its zone about every 15 s. */
export const PATROL_PING_INTERVAL_MS = 15 * SECOND_MS;

/** The two guard tags seen on the recorded patrols. */
export const GUARD_TAGS = ["G-03", "G-04"] as const;

/** Signal strength of a guard tag heard by the reader of its own zone, dBm. */
export const GUARD_RSSI = -68;

/** Seconds the fake camera says it needs to arrive: kept small so tests stay fast. */
export const LOOK_ETA_SECONDS = 0.05;

/** Controller B reports intensity 0–1 where controller A reports level 0–100. */
export const CONTROLLER_B_SCALE = 100;

/** A site instant given as epoch milliseconds or as ISO 8601 text with an offset. */
export type SiteInstant = number | string;

/** One fence hit: when (seconds into a sequence), where and how hard (0–100). */
export interface Hit {
	offsetSeconds: number;
	zone: string;
	level: number;
}

/** What the weather station reports. */
export interface WeatherReading {
	windKmh: number;
	gustKmh: number;
	directionDeg: number;
	rainMmPerHour: number;
}

/** What a camera's vision system reports for one frame. */
export interface SceneFrame {
	label: string;
	confidence: number;
}

/** What a camera sees at a zone, as a function of the frame's site instant. */
export type Scene = (at: number) => SceneFrame;

/** A calm night: light breeze, no rain. */
export const CALM: WeatherReading = { windKmh: 8, gustKmh: 12, directionDeg: 300, rainMmPerHour: 0 };

/** A windy night off the sea: gusts 45–55 km/h, as when wind set off many sea-side zones. */
export const WINDY: WeatherReading = { windKmh: 32, gustKmh: 52, directionDeg: 340, rainMmPerHour: 0 };

/** When the recorded intruders hit the fence: five times, 7–8 s apart. */
const INTRUSION_OFFSETS_SECONDS = [0, 7, 15, 22, 30] as const;

/** Levels of the recorded intrusion on controller A: 72–90. */
export const INTRUSION_LEVELS: readonly number[] = [72, 84, 78, 90, 86];

/** Levels of the recorded intrusion on controller B: intensities 0.80–0.90, on the 0–100 scale. */
export const CONTROLLER_B_INTRUSION_LEVELS: readonly number[] = [80, 86, 90, 83, 88];

/**
 * The recorded intrusion: five strong hits on one zone, 7–8 s apart.
 * @param zone Zone attacked.
 * @param levels Level of each hit, 0–100.
 */
export function intrusionHits(zone: string, levels: readonly number[] = INTRUSION_LEVELS): Hit[] {
	return INTRUSION_OFFSETS_SECONDS.map((offsetSeconds, index) => {
		const level = levels[index];

		if (level === undefined) {
			throw new Error(`An intrusion needs ${INTRUSION_OFFSETS_SECONDS.length} levels`);
		}

		return { offsetSeconds, zone, level };
	});
}

/** Seconds into an intrusion of its third strong hit: the latest it may be raised. */
export const INTRUSION_THIRD_HIT_SECONDS = INTRUSION_OFFSETS_SECONDS[2];

/** Monkeys: hits ~35 s apart at levels 51–80, wandering Z14 → Z15 → Z16. */
export const MONKEY_HITS: readonly Hit[] = [
	{ offsetSeconds: 0, zone: "Z14", level: 61 },
	{ offsetSeconds: 35, zone: "Z14", level: 74 },
	{ offsetSeconds: 70, zone: "Z15", level: 55 },
	{ offsetSeconds: 105, zone: "Z15", level: 80 },
	{ offsetSeconds: 140, zone: "Z16", level: 67 },
	{ offsetSeconds: 175, zone: "Z16", level: 51 },
];

/** A gust: single hits at levels 30–60 on six sea-side zones within a few seconds. */
export const GUST_HITS: readonly Hit[] = [
	{ offsetSeconds: 0, zone: "Z09", level: 45 },
	{ offsetSeconds: 1, zone: "Z10", level: 38 },
	{ offsetSeconds: 2, zone: "Z11", level: 52 },
	{ offsetSeconds: 2, zone: "Z13", level: 30 },
	{ offsetSeconds: 3, zone: "Z14", level: 60 },
	{ offsetSeconds: 4, zone: "Z16", level: 41 },
];

/**
 * Index of the 3 s camera frame an instant falls in.
 * @param at Site instant, epoch ms.
 */
function frameIndex(at: number): number {
	return Math.floor(at / CAMERA_FRAME_MS);
}

/** What the cameras showed on the recorded nights. */
export const SCENES = {
	/**
	 * An intruder at night in wind: `person` at 0.57–0.60 on every frame.
	 * @param at Frame instant.
	 */
	intruder: (at: number): SceneFrame => ({ label: "person", confidence: 0.57 + 0.01 * (frameIndex(at) % 4) }),

	/**
	 * Monkeys: `animal` 0.60–0.90 on three frames in four, `person` 0.46–0.52 on the fourth.
	 * @param at Frame instant.
	 */
	monkeys: (at: number): SceneFrame => {
		const index = frameIndex(at);
		const step = index % 4;

		return step === 3
			? { label: "person", confidence: 0.46 + 0.02 * (Math.floor(index / 4) % 4) }
			: { label: "animal", confidence: 0.6 + 0.15 * step };
	},

	/**
	 * An empty fence: `none` at up to 0.10, flickering `animal` at 0.00–0.24 on one frame in five.
	 * @param at Frame instant.
	 */
	emptyFence: (at: number): SceneFrame => {
		const index = frameIndex(at);

		return index % 5 === 4
			? { label: "animal", confidence: 0.04 * (index % 7) }
			: { label: "none", confidence: 0.02 * (index % 6) };
	},

	/** A guard on patrol: a confident `person` on every frame. */
	guard: (): SceneFrame => ({ label: "person", confidence: 0.85 }),
} satisfies Record<string, Scene>;

let messageCounter = 0;

/** A fresh gateway message id, unique within the test file. */
export function nextMessageId(): string {
	messageCounter += 1;

	return `m-${String(messageCounter).padStart(7, "0")}`;
}

/**
 * Converts a site instant to epoch milliseconds.
 * @param at Epoch ms or ISO 8601 text.
 */
export function siteMs(at: SiteInstant): number {
	return typeof at === "number" ? at : SiteTime.parse(at);
}

/**
 * The fixture night's instant a number of seconds after {@link NIGHT_START_MS}.
 * @param seconds Seconds into the night.
 */
export function night(seconds: number): number {
	return NIGHT_START_MS + seconds * SECOND_MS;
}

/**
 * Formats an instant as the gateway does: site time with milliseconds and `+05:30`.
 * @param at Epoch milliseconds.
 */
export function gatewayTime(at: number): string {
	const text = SiteTime.format(at);
	const secondsEnd = "YYYY-MM-DDTHH:MM:SS".length;
	const millis = String(((at % SECOND_MS) + SECOND_MS) % SECOND_MS).padStart(3, "0");

	return `${text.slice(0, secondsEnd)}.${millis}${text.slice(secondsEnd)}`;
}

/**
 * A gateway frame wrapping a source message, as received on the WebSocket.
 * @param src Source name: `pids`, `weather`, `ble` or anything else.
 * @param at Gateway receive time.
 * @param msg The source's message.
 * @param id Gateway message id; a fresh one by default.
 */
export function gatewayFrame(src: string, at: SiteInstant, msg: unknown, id = nextMessageId()): string {
	return JSON.stringify({ id, gw_ts: gatewayTime(siteMs(at)), src, msg });
}

/**
 * Controller A alarm (PZ-400 protocol v1.2), with A's own clock running behind the gateway's.
 * @param at Gateway receive time.
 * @param zone Controller A zone number, e.g. 12 for Z12.
 * @param level Vibration level 0–100.
 */
export function alarmA(at: SiteInstant, zone: number, level: number): string {
	const instant = siteMs(at);
	const msg = { ctrl: "A", type: "ALARM", zone, level, ts: SiteTime.format(instant - CONTROLLER_A_CLOCK_LAG_MS) };

	return gatewayFrame("pids", instant, msg);
}

/**
 * Controller B alarm, in B's undocumented dialect.
 * @param at Gateway receive time.
 * @param zoneId Controller B zone id, e.g. `E-06` for Z24.
 * @param intensity Vibration intensity 0–1.
 */
export function alarmB(at: SiteInstant, zoneId: string, intensity: number): string {
	const instant = siteMs(at);
	const msg = { controller: "B", event: "alm", zone_id: zoneId, intensity, time: SiteTime.format(instant) };

	return gatewayFrame("pids", instant, msg);
}

/**
 * An alarm frame for a zone in whichever dialect its controller speaks.
 * @param at Gateway receive time.
 * @param zone Zone name, e.g. `Z12`.
 * @param level Vibration level 0–100.
 * @throws {Error} If the zone is not on the site plan.
 */
export function alarmOn(at: SiteInstant, zone: string, level: number): string {
	const known = SITE.zone(zone);

	if (known === undefined) {
		throw new Error(`Fixture asked for unknown zone ${zone}`);
	}

	return known.controller === "A"
		? alarmA(at, Number(known.controllerRef), level)
		: alarmB(at, known.controllerRef, level / CONTROLLER_B_SCALE);
}

/**
 * Each of a controller's zone references reporting healthy, with overrides and omissions.
 * @param controller Controller id.
 * @param healthy How the controller spells a healthy zone (`OK` for A, `ok` for B).
 * @param overrides State text per controller zone reference.
 * @param missing Controller zone references to leave out.
 */
function zoneStates(
	controller: string,
	healthy: string,
	overrides: Readonly<Record<string, string>>,
	missing: readonly string[],
): Record<string, string> {
	const states: Record<string, string> = {};

	for (const zone of SITE.zonesOfController(controller)) {
		if (!missing.includes(zone.controllerRef)) {
			states[zone.controllerRef] = overrides[zone.controllerRef] ?? healthy;
		}
	}

	return states;
}

/**
 * Controller A heartbeat listing all its zones as `OK` unless told otherwise.
 * @param at Gateway receive time.
 * @param overrides State text per zone number, e.g. `{ "7": "CUT" }`.
 * @param missing Zone numbers the controller leaves out.
 */
export function heartbeatA(
	at: SiteInstant,
	overrides: Readonly<Record<string, string>> = {},
	missing: readonly string[] = [],
): string {
	const instant = siteMs(at);
	const zones = zoneStates("A", "OK", overrides, missing);
	const msg = { ctrl: "A", type: "HEARTBEAT", ts: SiteTime.format(instant - CONTROLLER_A_CLOCK_LAG_MS), zones };

	return gatewayFrame("pids", instant, msg);
}

/**
 * Controller B heartbeat listing all its zones as `ok` unless told otherwise.
 * @param at Gateway receive time.
 * @param overrides State text per zone id, e.g. `{ "E-03": "fault" }`.
 */
export function heartbeatB(at: SiteInstant, overrides: Readonly<Record<string, string>> = {}): string {
	const instant = siteMs(at);
	const status = zoneStates("B", "ok", overrides, []);
	const msg = { controller: "B", event: "hb", status, time: SiteTime.format(instant) };

	return gatewayFrame("pids", instant, msg);
}

/**
 * Weather station reading (weather station document, Rev 1).
 * @param at Gateway receive time.
 * @param reading What the station measured.
 */
export function weatherFrame(at: SiteInstant, reading: WeatherReading): string {
	const instant = siteMs(at);
	const msg = {
		ts: SiteTime.format(instant),
		wind_kmh: reading.windKmh,
		gust_kmh: reading.gustKmh,
		dir_deg: reading.directionDeg,
		rain_mm_h: reading.rainMmPerHour,
	};

	return gatewayFrame("weather", instant, msg);
}

/**
 * Patrol tag ping (guard patrol tags document, Rev 1).
 * @param at Gateway receive time.
 * @param tag Tag id, e.g. `G-03`.
 * @param zone Zone whose reader heard the tag, e.g. `Z29` (reader `R-29`).
 * @param rssi Signal strength, dBm.
 */
export function blePing(at: SiteInstant, tag: string, zone: string, rssi = GUARD_RSSI): string {
	const instant = siteMs(at);
	const msg = { ts: SiteTime.format(instant), tag, reader: zone.replace(/^Z/u, "R-"), rssi };

	return gatewayFrame("ble", instant, msg);
}

/**
 * Whether a decoded event is of a kind.
 * @param event The event.
 * @param kind The kind wanted.
 */
function isKind<K extends FeedEventKind>(event: FeedEvent, kind: K): event is Extract<FeedEvent, { kind: K }> {
	return event.kind === kind;
}

/**
 * Decodes a fixture frame and insists on its kind, for tests that need a typed event.
 * @param kind The kind the frame must decode to.
 * @param frame A gateway frame.
 * @throws {Error} If the frame decodes to another kind.
 */
export function decodeAs<K extends FeedEventKind>(kind: K, frame: string): Extract<FeedEvent, { kind: K }> {
	const event = FEED_DECODER.decode(frame, NIGHT_START_MS);

	if (!isKind(event, kind)) {
		throw new Error(`Fixture frame decoded to ${event.kind}, not ${kind}: ${frame}`);
	}

	return event;
}

/**
 * One camera reading, built the way the fake camera builds them.
 * @param camera Camera id.
 * @param zone Zone it points at.
 * @param at Frame instant, epoch ms.
 * @param frame What it reads.
 */
export function cameraReading(camera: string, zone: string, at: number, frame: SceneFrame): CameraReading {
	return { camera, zone, label: frame.label, confidence: frame.confidence, at, stillPath: null };
}

/**
 * A camera API double driven by a script: per zone, what the camera sees as a function of site
 * time. `look` answers at once with a small eta; `detection` returns the frame for the latest
 * site time rounded down to a 3 s frame, so re-reading within a frame returns the same reading.
 */
export class ScriptedCamera implements CameraPort {
	/** Every `look` call, in order. */
	public readonly looks: { camera: string; zone: string }[] = [];

	private readonly pointedAt = new Map<string, string>();

	private now: () => number | null = () => null;

	private busyAnswers = 0;

	private failure: Error | null = null;

	/**
	 * @param scenes What each zone shows; zones not listed show {@link SCENES.emptyFence}.
	 */
	public constructor(private readonly scenes: Readonly<Record<string, Scene>> = {}) {}

	/**
	 * Ties readings to a site clock: the engine's or a bare {@link SiteClock}'s.
	 * @param now Returns the latest site instant, or null before the first message.
	 */
	public follow(now: () => number | null): void {
		this.now = now;
	}

	/**
	 * Makes the next `look` calls answer `409 BUSY`, as a camera still moving does.
	 * @param times How many looks to refuse.
	 */
	public answerBusy(times: number): void {
		this.busyAnswers = times;
	}

	/**
	 * Makes every later call fail, as an unreachable camera host does.
	 * @param error The error to throw.
	 */
	public failWith(error: Error): void {
		this.failure = error;
	}

	/**
	 * Points the camera, refusing zones it does not cover.
	 * @param camera Camera id.
	 * @param zone Zone name.
	 */
	public look(camera: string, zone: string): Promise<LookResult> {
		this.looks.push({ camera, zone });

		if (this.failure !== null) {
			return Promise.reject(this.failure);
		}

		if (!SITE.zonesCoveredBy(camera).includes(zone)) {
			return Promise.resolve({ outcome: LookOutcome.NotCovered, etaSeconds: 0 });
		}

		if (this.busyAnswers > 0) {
			this.busyAnswers -= 1;

			return Promise.resolve({ outcome: LookOutcome.Busy, etaSeconds: 0 });
		}

		this.pointedAt.set(camera, zone);

		return Promise.resolve({ outcome: LookOutcome.Moving, etaSeconds: LOOK_ETA_SECONDS });
	}

	/**
	 * Reads the scripted frame for the zone the camera points at.
	 * @param camera Camera id.
	 */
	public detection(camera: string): Promise<CameraReading | null> {
		if (this.failure !== null) {
			return Promise.reject(this.failure);
		}

		const zone = this.pointedAt.get(camera);
		const now = this.now();

		if (zone === undefined || now === null) {
			return Promise.resolve(null);
		}

		const at = frameIndex(now) * CAMERA_FRAME_MS;
		const scene = this.scenes[zone] ?? SCENES.emptyFence;

		return Promise.resolve(cameraReading(camera, zone, at, scene(at)));
	}
}

/** An {@link IncidentPublisher} that keeps a copy of every version it is given. */
export class RecordingPublisher implements IncidentPublisher {
	/** Every version published, oldest first. */
	public readonly published: IncidentWire[] = [];

	/**
	 * Records a copy, so later changes to the engine's incident cannot rewrite history.
	 * @param incident The incident in the sink's format.
	 */
	public publish(incident: IncidentWire): void {
		this.published.push(structuredClone(incident));
	}

	/** The latest version of each incident, in order of first publication. */
	public latest(): IncidentWire[] {
		const byId = new Map<string, IncidentWire>();

		for (const version of this.published) {
			byId.set(version.incident_id, version);
		}

		return [...byId.values()];
	}

	/**
	 * Every version of one incident, oldest first.
	 * @param id Incident id.
	 */
	public versionsOf(id: string): IncidentWire[] {
		return this.published.filter((version) => version.incident_id === id);
	}

	/**
	 * The latest version of each incident that involves a zone.
	 * @param zone Zone name.
	 */
	public latestOn(zone: string): IncidentWire[] {
		return this.latest().filter((incident) => incident.zones.includes(zone));
	}
}
