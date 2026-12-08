/**
 * Analysis CLI: reads the recorded nights and the static site files and prints the patterns a
 * decision engine needs: census, clocks, heartbeats, alarm bursts, weather, patrols, register
 * reconciliation, unexplained activity, rule evidence and oddities. It only reads files.
 *
 * Usage: node tools/analyse/main.ts [--dir data/captures] [--json]
 *   --dir   capture folder holding history-YYYY-MM-DD.jsonl and static/ (default data/captures)
 *   --json  print one JSON document (section title → data) instead of the Markdown tables
 */
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";

/** Site offset from UTC in milliseconds (+05:30, India Standard Time, used by every feed timestamp). */
const SITE_OFFSET_MS = 5.5 * 3_600_000;

/** Night files written by tools/capture: `history-<date the night starts>.jsonl`. */
const NIGHT_FILE_PATTERN = /^history-(\d{4}-\d{2}-\d{2})\.jsonl$/u;

/** Start of the recorded window, site time (integration-gateway.md: each night 22:00 to 04:00). */
const NIGHT_START_TIME = "22:00:00";

/** Length of the recorded window per night (22:00 to 04:00). */
const NIGHT_LENGTH_MS = 6 * 3_600_000;

/** Two alarms on the same zone at most this far apart (gateway clock) belong to one burst (brief: 30 s). */
const BURST_GAP_MS = 30_000;

/** Heartbeat interval above which a controller is reported as having a gap (brief: 15 s; nominal 10 s). */
const HEARTBEAT_GAP_MS = 15_000;

/** Window either side of a burst in which a tag ping counts as "near" (brief: ±60 s). */
const TAG_WINDOW_MS = 60_000;

/** Zones either side of the burst zone whose readers count as neighbours (reader range ~50 m, zones ~100 m). */
const TAG_NEIGHBOUR_ZONES = 1;

/** Window either side of a burst in which a burst on another zone counts as simultaneous. */
const SIMULTANEITY_MS = 60_000;

/** Width of the weather/alarm timeline buckets (brief: 15 min). */
const BUCKET_MS = 15 * 60_000;

/** Factor that puts controller B's 0–1 `intensity` on controller A's 0–100 `level` scale. */
const B_INTENSITY_SCALE = 100;

/** Number of fence zones on the site (Z01–Z32). */
const ZONE_COUNT = 32;

/** Heartbeat zone states that mean "armed and healthy" (A documents `OK`; B sends `ok`). */
const NORMAL_STATES = new Set(["OK", "ok"]);

/** Tag ids the patrol document lists (patrol-tags.md: G-01 to G-08 guards, S-01 supervisor). */
const KNOWN_TAGS = ["G-01", "G-02", "G-03", "G-04", "G-05", "G-06", "G-07", "G-08", "S-01"];

/** Gap in a tag's pings that ends one walk and starts the next. */
const ROUND_SPLIT_MS = 10 * 60_000;

/** Scheduled patrol departures, site time (patrol-tags.md: "leave the main gate at 00:00 and 02:00"). */
const PATROL_DEPARTURES = ["00:00", "02:00"];

/** How far from a scheduled departure a walk may start and still count as that patrol. */
const PATROL_TOLERANCE_MS = 15 * 60_000;

/** Time at one reader above which a tag is reported as standing still. */
const STATIONARY_MS = 5 * 60_000;

/** Two pings of one tag this close in time … */
const TWO_PLACES_MS = 20_000;

/** … and at least this many zones apart cannot be one person walking (reader range ~50 m). */
const TWO_PLACES_ZONES = 3;

/** Window either side of a register entry's time shown in its reconciliation. */
const REGISTER_WINDOW_MS = 30 * 60_000;

/** A burst within this time of a zone-specific register entry (and within one zone of it) is "in the register". */
const REGISTER_MATCH_MS = 10 * 60_000;

/** Zones either side of a register entry's zone that the entry also covers (an animal or person moves). */
const REGISTER_NEIGHBOUR_ZONES = 1;

/** Gust (km/h) at or above which a minute counts as windy; the feed has no gusts between 27 and 44. */
const WINDY_GUST_KMH = 40;

/** Rain rate (mm/h) at or above which a minute counts as rainy; the feed has no rain between 0 and 8. */
const RAINY_MM_H = 1;

/** Width of the gust bins in the rate table (km/h). */
const GUST_BIN_KMH = 5;

/** Rain-rate bin edges (mm/h) for the rate table; a bin is [edge, next edge). */
const RAIN_BIN_EDGES = [0, 0.1, 2, 5, 10];

/** Quantile of a zone's weather-burst peaks that defines its weather baseline. */
const WEATHER_BASELINE_QUANTILE = 0.9;

/** Fewest weather bursts a zone needs for its own baseline; below this the side's baseline is used. */
const WEATHER_BASELINE_MIN_BURSTS = 10;

/** A burst whose peak exceeds its zone's weather baseline by more than this is "clearly above" weather. */
const WEATHER_MARGIN = 15;

/** Most alarms a burst may have and still be explained by weather (observed weather bursts: 1–2 alarms). */
const WEATHER_MAX_SIZE = 2;

/** Unexplained bursts this close (end to start) on the same or an adjacent zone form one episode. */
const EPISODE_GAP_MS = 60_000;

/** Zone distance between consecutive bursts of one episode. */
const EPISODE_NEIGHBOUR_ZONES = 1;

/** Fewest alarms for the "rapid repeats on one zone" signature. */
const RAPID_MIN_ALARMS = 4;

/** Largest median gap between alarms (s) for the "rapid repeats on one zone" signature. */
const RAPID_MAX_GAP_S = 10;

/** Fewest alarms for the "moving along adjacent zones" signature. */
const WALK_MIN_ALARMS = 4;

/** Examples printed per oddity kind. */
const ODDITY_EXAMPLES = 5;

/** The four fence sides in clockwise order from the main gate. */
const SIDES = ["west", "north", "east", "south"] as const;

/** One fence side. */
type Side = (typeof SIDES)[number];

/** Weather condition at a moment. */
type Condition = "calm" | "wind" | "rain";

/** Why a burst is considered explained, or null when it is not. */
type Explanation = "patrol tag" | "register" | "weather" | null;

/** One fence zone from the site plan. */
interface Zone {
	/** Zone number 1–32. */
	number: number;
	/** Fence side. */
	side: Side;
	/** Controller id (A or B). */
	controller: string;
	/** Controller's own reference for the zone ("12", "E-03"). */
	ref: string;
	/** Camera covering the zone, or null. */
	camera: string | null;
}

/** One parsed gateway envelope, with its night and position in the file. */
interface Envelope {
	/** Night the file covers, as the date it starts (YYYY-MM-DD). */
	night: string;
	/** 1-based line number in the night file. */
	line: number;
	/** Gateway message id. */
	id: string;
	/** Gateway receive time, epoch ms. */
	gwMs: number;
	/** Source tag (`pids`, `weather`, `ble`, or anything else the feed sends). */
	src: string;
	/** Raw source message. */
	msg: Record<string, unknown>;
}

/** A line that could not be parsed as an envelope. */
interface Malformed {
	/** Night file it came from. */
	night: string;
	/** 1-based line number. */
	line: number;
	/** Why it was rejected. */
	reason: string;
	/** First characters of the raw line. */
	excerpt: string;
}

/** Fields every normalised event carries. */
interface EventBase {
	/** Night date (YYYY-MM-DD). */
	night: string;
	/** Gateway message id. */
	id: string;
	/** Gateway receive time, epoch ms. */
	gwMs: number;
	/** Source clock time, epoch ms. */
	srcMs: number;
}

/** A fence alarm from either controller, on A's 0–100 scale. */
interface Alarm extends EventBase {
	/** Controller id. */
	ctrl: string;
	/** Zone number 1–32. */
	zone: number;
	/** Level on the 0–100 scale (B's intensity × 100). */
	level: number;
	/** Level as sent (A level or B intensity). */
	raw: number;
}

/** A controller heartbeat with each reported zone's state. */
interface Heartbeat extends EventBase {
	/** Controller id. */
	ctrl: string;
	/** Zone number → reported state. */
	states: Map<number, string>;
}

/** One weather station reading. */
interface WeatherReading extends EventBase {
	/** Mean wind, km/h. */
	wind: number;
	/** Strongest gust in the minute, km/h. */
	gust: number;
	/** Direction the wind comes from, degrees. */
	dir: number;
	/** Rain rate, mm/h. */
	rain: number;
}

/** One BLE tag reading. */
interface Ping extends EventBase {
	/** Tag id (G-01, S-01, …). */
	tag: string;
	/** Zone of the reader that heard it. */
	zone: number;
	/** Signal strength, dBm. */
	rssi: number;
}

/** Something in the feed that does not match the documented protocol. */
interface Oddity {
	/** Short category, used to group. */
	kind: string;
	/** Night date. */
	night: string;
	/** Envelope src. */
	src: string;
	/** Gateway id of the message. */
	id: string;
	/** Gateway time, epoch ms (NaN if unknown). */
	gwMs: number;
	/** Size of the deviation where it has one (seconds out of order), else NaN. */
	amount: number;
	/** Human-readable detail. */
	detail: string;
}

/** Normalised content of all nights. */
interface Events {
	/** Night dates in order. */
	nights: string[];
	/** All alarms, sorted by gateway time. */
	alarms: Alarm[];
	/** All heartbeats, sorted by gateway time. */
	heartbeats: Heartbeat[];
	/** All weather readings, sorted by gateway time. */
	weather: WeatherReading[];
	/** All tag pings, sorted by gateway time. */
	pings: Ping[];
	/** Protocol deviations found while normalising. */
	oddities: Oddity[];
}

/** One zone-state change seen in heartbeats. */
interface StateChange {
	/** Controller id. */
	ctrl: string;
	/** Night date. */
	night: string;
	/** Zone number. */
	zone: number;
	/** State before ("(start)" if the night opened in this state). */
	from: string;
	/** State after. */
	to: string;
	/** Gateway time of the first heartbeat with the new state. */
	atMs: number;
	/** Gateway time of the first heartbeat back to a normal state, or null if it never returned. */
	untilMs: number | null;
	/** Heartbeat message id. */
	id: string;
}

/** Alarms on one zone with no gap longer than BURST_GAP_MS, plus derived context. */
interface Burst {
	/** Night date. */
	night: string;
	/** Zone number. */
	zone: number;
	/** Fence side. */
	side: Side;
	/** Controller id. */
	ctrl: string;
	/** The alarms, in time order. */
	alarms: Alarm[];
	/** First alarm, gateway epoch ms. */
	startMs: number;
	/** Last alarm, gateway epoch ms. */
	endMs: number;
	/** Highest level (0–100 scale). */
	peak: number;
	/** Median gap between consecutive alarms, seconds (NaN for one alarm). */
	medianGapS: number;
	/** Weather reading in force at the start. */
	weather: WeatherReading | undefined;
	/** Weather condition at the start. */
	condition: Condition;
	/** Other zones with a burst within SIMULTANEITY_MS. */
	simultaneousZones: number[];
	/** Tag pings near the burst. */
	tags: Ping[];
	/** Register entries the burst is attributed to. */
	register: RegisterEntry[];
	/** Why the burst is explained, or null. */
	explanation: Explanation;
}

/** One line of the guard-room register. */
interface RegisterEntry {
	/** Calendar date written. */
	date: string;
	/** Time written (HH:MM). */
	time: string;
	/** Zone column as written. */
	scope: string;
	/** Free text. */
	text: string;
	/** Night file the entry belongs to. */
	night: string;
	/** Entry time, epoch ms. */
	atMs: number;
	/** Zones the scope names (one zone, a side, or all). */
	zones: number[];
	/** Whether the scope is a single zone. */
	zoneSpecific: boolean;
	/** Whether the entry time lies inside the recorded window (false: a later discovery). */
	inWindow: boolean;
}

/** Continuous presence of one tag at one reader. */
interface Segment {
	/** Tag id. */
	tag: string;
	/** Reader zone. */
	zone: number;
	/** First ping, epoch ms. */
	fromMs: number;
	/** Last ping, epoch ms. */
	toMs: number;
	/** Pings in the segment. */
	count: number;
	/** Strongest RSSI. */
	maxRssi: number;
}

/** One walk of one tag (pings with no gap above ROUND_SPLIT_MS). */
interface Round {
	/** Night date. */
	night: string;
	/** Tag id. */
	tag: string;
	/** Readers in visiting order, consecutive repeats merged. */
	segments: Segment[];
	/** First ping, epoch ms. */
	startMs: number;
	/** Last ping, epoch ms. */
	endMs: number;
}

/** Unexplained bursts chained in time and space. */
interface Episode {
	/** Night date. */
	night: string;
	/** The bursts, in time order. */
	bursts: Burst[];
	/** All alarms of the bursts, in time order. */
	alarms: Alarm[];
	/** Descriptive signature. */
	signature: string;
}

/** A zone's weather baseline. */
interface Baseline {
	/** Peak level at WEATHER_BASELINE_QUANTILE of the weather bursts used. */
	level: number;
	/** Weather bursts used. */
	n: number;
	/** Whether the zone's own bursts or its side's were used. */
	source: "zone" | "side";
}

/** Everything the sections read. */
interface Context {
	/** Site zones by number. */
	zones: Map<number, Zone>;
	/** Normalised events. */
	events: Events;
	/** Weather lookup. */
	weather: WeatherIndex;
	/** Zone-state changes. */
	changes: StateChange[];
	/** All bursts, in time order. */
	bursts: Burst[];
	/** All tag walks. */
	rounds: Round[];
	/** Register entries. */
	register: RegisterEntry[];
	/** Weather baseline per zone. */
	baselines: Map<number, Baseline>;
	/** Unexplained episodes. */
	episodes: Episode[];
}

/** One printable analysis section with its machine-readable data. */
interface Section {
	/** Heading. */
	title: string;
	/** Markdown lines. */
	text: string[];
	/** Data for --json. */
	data: unknown;
}

/**
 * Formats an epoch-ms instant as site wall-clock time.
 * @param ms Epoch milliseconds.
 * @param withDate Whether to prefix the calendar month-day.
 */
function siteTime(ms: number, withDate = false): string {
	if (Number.isNaN(ms)) {
		return "?";
	}

	const iso = new Date(ms + SITE_OFFSET_MS).toISOString();

	return withDate ? `${iso.slice(5, 10)} ${iso.slice(11, 19)}` : iso.slice(11, 19);
}

/**
 * Start of a night's recorded window.
 * @param night Night date (YYYY-MM-DD).
 */
function nightStart(night: string): number {
	return Date.parse(`${night}T${NIGHT_START_TIME}+05:30`);
}

/**
 * The calendar date after `date`.
 * @param date YYYY-MM-DD.
 */
function nextDay(date: string): string {
	return new Date(Date.parse(`${date}T12:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
}

/**
 * The calendar date before `date`.
 * @param date YYYY-MM-DD.
 */
function previousDay(date: string): string {
	return new Date(Date.parse(`${date}T12:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
}

/**
 * Zone label, Z01–Z32.
 * @param zone Zone number.
 */
function zoneName(zone: number): string {
	return `Z${String(zone).padStart(2, "0")}`;
}

/**
 * Zones between two zones going the short way round the fence.
 * @param a Zone number.
 * @param b Zone number.
 */
function zoneDistance(a: number, b: number): number {
	const direct = Math.abs(a - b);

	return Math.min(direct, ZONE_COUNT - direct);
}

/**
 * Narrows an unknown JSON value to a plain object.
 * @param value Any parsed JSON value.
 */
function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Value at a quantile of a numeric list, linear interpolation (NaN when empty).
 * @param values Numbers in any order.
 * @param q Quantile between 0 and 1.
 */
function quantile(values: number[], q: number): number {
	if (values.length === 0) {
		return Number.NaN;
	}

	const sorted = [...values].sort((a, b) => a - b);
	const position = (sorted.length - 1) * q;
	const low = sorted[Math.floor(position)] ?? Number.NaN;
	const high = sorted[Math.ceil(position)] ?? Number.NaN;

	return low + (high - low) * (position - Math.floor(position));
}

/**
 * Median of a numeric list (NaN when empty).
 * @param values Numbers in any order.
 */
function median(values: number[]): number {
	return quantile(values, 0.5);
}

/**
 * Rounds a number for display.
 * @param value Number to round.
 * @param digits Decimal places.
 */
function round(value: number, digits = 1): number {
	const factor = 10 ** digits;

	return Math.round(value * factor) / factor;
}

/**
 * Compact distribution summary: n, min, p25, median, p75, max.
 * @param values Numbers in any order.
 */
function spread(values: number[]): string {
	if (values.length === 0) {
		return "n=0";
	}

	const [min, p25, med, p75, max] = [0, 0.25, 0.5, 0.75, 1].map((q) => round(quantile(values, q)));

	return `n=${values.length} min ${String(min)} p25 ${String(p25)} med ${String(med)} p75 ${String(p75)} max ${String(max)}`;
}

/**
 * Renders rows as a Markdown table followed by a blank line.
 * @param headers Column titles.
 * @param rows Cell values, one array per row.
 */
function table(headers: string[], rows: (string | number)[][]): string[] {
	const head = `| ${headers.join(" | ")} |`;
	const rule = `| ${headers.map(() => "---").join(" | ")} |`;
	const body = rows.map((row) => `| ${row.map((cell) => String(cell)).join(" | ")} |`);

	return [head, rule, ...body, ""];
}

/**
 * Returns the inner map for `key`, creating it on first use.
 * @param outer Map of maps.
 * @param key Outer key.
 */
function nested<K, IK, IV>(outer: Map<K, Map<IK, IV>>, key: K): Map<IK, IV> {
	let inner = outer.get(key);

	if (inner === undefined) {
		inner = new Map();
		outer.set(key, inner);
	}

	return inner;
}

/**
 * Returns the list for `key`, creating it on first use.
 * @param groups Map of lists.
 * @param key Group key.
 */
function listFor<K, V>(groups: Map<K, V[]>, key: K): V[] {
	let list = groups.get(key);

	if (list === undefined) {
		list = [];
		groups.set(key, list);
	}

	return list;
}

/**
 * Adds to a counter map.
 * @param counts Counter map.
 * @param key Key to count.
 * @param by Amount to add.
 */
function increment<K>(counts: Map<K, number>, key: K, by = 1): void {
	counts.set(key, (counts.get(key) ?? 0) + by);
}

/**
 * Index of the last element whose time is at or before `ms` in a time-sorted list (-1 if none).
 * @param items Items sorted by gwMs.
 * @param ms Instant, epoch ms.
 */
function lastAtOrBefore(items: { gwMs: number }[], ms: number): number {
	let low = 0;
	let high = items.length - 1;
	let found = -1;

	while (low <= high) {
		const middle = (low + high) >> 1;

		if ((items[middle]?.gwMs ?? Number.POSITIVE_INFINITY) <= ms) {
			found = middle;
			low = middle + 1;
		} else {
			high = middle - 1;
		}
	}

	return found;
}

/**
 * Compass sector (N, NE, …) of a direction in degrees.
 * @param degrees Direction the wind comes from.
 */
function compass(degrees: number): string {
	const names = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"];

	return names[Math.round((((degrees % 360) + 360) % 360) / 45) % 8] ?? "?";
}

/**
 * Circular mean of directions in degrees (0–360).
 * @param degrees Directions.
 */
function meanDirection(degrees: number[]): number {
	const sin = degrees.reduce((sum, value) => sum + Math.sin((value * Math.PI) / 180), 0);
	const cos = degrees.reduce((sum, value) => sum + Math.cos((value * Math.PI) / 180), 0);

	return ((Math.atan2(sin, cos) * 180) / Math.PI + 360) % 360;
}

/**
 * Gaps between consecutive gateway times, seconds.
 * @param items Items in time order.
 */
function gapsSeconds(items: { gwMs: number }[]): number[] {
	return items.slice(1).map((item, index) => (item.gwMs - (items[index]?.gwMs ?? item.gwMs)) / 1000);
}

/**
 * Loads the fence zones from the site plan.
 * Invariant: every zone 1–32 is present exactly once with a known side.
 * @param dir Capture folder holding static/site.geojson.
 */
async function loadSite(dir: string): Promise<Map<number, Zone>> {
	const text = await readFile(join(dir, "static", "site.geojson"), "utf8");
	const geo: unknown = JSON.parse(text);

	if (!isRecord(geo) || !Array.isArray(geo["features"])) {
		throw new Error("site.geojson is not a FeatureCollection");
	}

	const zones = new Map<number, Zone>();

	for (const feature of geo["features"] as unknown[]) {
		const props = isRecord(feature) ? feature["properties"] : undefined;

		if (!isRecord(props) || props["kind"] !== "fence_zone") {
			continue;
		}

		const number = Number(String(props["zone"]).slice(1));
		const side = String(props["side"]).split(" ")[0];
		const known = SIDES.find((candidate) => candidate === side);

		if (!Number.isInteger(number) || known === undefined) {
			throw new Error(`site.geojson zone ${String(props["zone"])} has an unknown number or side`);
		}

		const camera = props["camera"];
		zones.set(number, {
			number,
			side: known,
			controller: String(props["controller"]),
			ref: String(props["controller_ref"]),
			camera: typeof camera === "string" ? camera : null,
		});
	}

	if (zones.size !== ZONE_COUNT) {
		throw new Error(`site.geojson has ${String(zones.size)} fence zones, expected ${String(ZONE_COUNT)}`);
	}

	return zones;
}

/**
 * Reads every night file in `dir` and parses each line as a gateway envelope.
 * Invariant: a line that is not a JSON object with string `id`, `gw_ts`, `src` and object `msg`
 * is recorded as malformed, never silently dropped.
 * @param dir Capture folder.
 */
async function loadEnvelopes(
	dir: string,
): Promise<{ nights: string[]; envelopes: Envelope[]; malformed: Malformed[] }> {
	const names = await readdir(dir);
	const nightFiles = names.flatMap((name) => {
		const night = NIGHT_FILE_PATTERN.exec(name)?.[1];

		return night === undefined ? [] : [{ name, night }];
	});
	nightFiles.sort((a, b) => a.night.localeCompare(b.night));

	if (nightFiles.length === 0) {
		throw new Error(`no history-YYYY-MM-DD.jsonl files in ${dir}`);
	}

	const envelopes: Envelope[] = [];
	const malformed: Malformed[] = [];

	for (const { name, night } of nightFiles) {
		const text = await readFile(join(dir, name), "utf8");

		text.split(/\r?\n/u).forEach((raw, index) => {
			if (raw.trim() === "") {
				return;
			}

			const parsed = parseEnvelope(raw, night, index + 1);

			if ("reason" in parsed) {
				malformed.push(parsed);
			} else {
				envelopes.push(parsed);
			}
		});
	}

	return { nights: nightFiles.map((file) => file.night), envelopes, malformed };
}

/**
 * Validates one raw line as an envelope.
 * @param raw The line text.
 * @param night Night the file covers.
 * @param line 1-based line number.
 */
function parseEnvelope(raw: string, night: string, line: number): Envelope | Malformed {
	const excerpt = raw.slice(0, 160);
	let value: unknown;

	try {
		value = JSON.parse(raw);
	} catch (error) {
		return {
			night,
			line,
			reason: `invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
			excerpt,
		};
	}

	if (!isRecord(value)) {
		return { night, line, reason: "not a JSON object", excerpt };
	}

	const { id, gw_ts: gwTs, src, msg } = value;
	const extra = Object.keys(value).filter((key) => !["id", "gw_ts", "src", "msg"].includes(key));

	if (typeof id !== "string" || typeof gwTs !== "string" || typeof src !== "string" || !isRecord(msg)) {
		return { night, line, reason: "envelope lacks string id/gw_ts/src or object msg", excerpt };
	}

	if (extra.length > 0) {
		return { night, line, reason: `unknown envelope fields ${extra.join(",")}`, excerpt };
	}

	const gwMs = Date.parse(gwTs);

	if (Number.isNaN(gwMs)) {
		return { night, line, reason: `unparseable gw_ts ${gwTs}`, excerpt };
	}

	return { night, line, id, gwMs, src, msg };
}

/**
 * Shape census: per night, counts by `src` and by message shape (src, type/event, key set), every
 * distinct value of the discriminating fields, and numeric ranges per shape.
 */
class Census {
	/** Shape key → night → count. */
	public readonly shapes = new Map<string, Map<string, number>>();

	/** Night → src → count. */
	public readonly bySrc = new Map<string, Map<string, number>>();

	/** Field label → distinct value → count. */
	public readonly values = new Map<string, Map<string, number>>();

	/** Shape key → numeric field → [min, max]. */
	public readonly ranges = new Map<string, Map<string, [number, number]>>();

	/**
	 * Counts one envelope.
	 * @param envelope Parsed envelope.
	 */
	public add(envelope: Envelope): void {
		const { msg, night, src } = envelope;
		const kind = msg["type"] ?? msg["event"];
		const discriminator = typeof kind === "string" ? kind : "-";
		const shape = `${src} ${discriminator} {${Object.keys(msg).sort().join(",")}}`;
		increment(nested(this.shapes, shape), night);
		increment(nested(this.bySrc, night), src);

		for (const [key, value] of Object.entries(msg)) {
			if (typeof value === "number") {
				const range = nested(this.ranges, shape);
				const current = range.get(key);
				range.set(
					key,
					current === undefined ? [value, value] : [Math.min(current[0], value), Math.max(current[1], value)],
				);
			} else if (typeof value === "string") {
				if (key !== "ts") {
					increment(nested(this.values, `${src}.${key}`), value);
				}
			} else if (isRecord(value)) {
				for (const [inner, state] of Object.entries(value)) {
					increment(nested(this.values, `${src}.${key} states`), String(state));
					increment(nested(this.values, `${src}.${key} keys`), inner);
				}
			} else {
				increment(nested(this.values, `${src}.${key} non-scalar`), value === null ? "null" : typeof value);
			}
		}
	}

	/**
	 * Renders the census tables.
	 * @param nights Night dates in order.
	 */
	public section(nights: string[]): Section {
		const srcs = [...new Set([...this.bySrc.values()].flatMap((counts) => [...counts.keys()]))].sort();
		const text = [
			"Messages per night by src:",
			"",
			...table(
				["night", ...srcs, "total"],
				nights.map((night) => {
					const counts = this.bySrc.get(night) ?? new Map<string, number>();

					return [
						night,
						...srcs.map((src) => counts.get(src) ?? 0),
						[...counts.values()].reduce((a, b) => a + b, 0),
					];
				}),
			),
			"Messages per night by shape (src, type/event, key set):",
			"",
			...table(
				["shape", ...nights.map((night) => night.slice(5))],
				[...this.shapes].map(([shape, perNight]) => [
					`\`${shape}\``,
					...nights.map((night) => perNight.get(night) ?? 0),
				]),
			),
			"Distinct values (value×count):",
			"",
			...[...this.values].map(([field, counts]) => {
				const listed = [...counts].sort((a, b) => a[0].localeCompare(b[0], "en", { numeric: true }));

				return `- \`${field}\`: ${listed.map(([value, count]) => `${value}×${String(count)}`).join(", ")}`;
			}),
			"",
			"Numeric ranges per shape:",
			"",
			...[...this.ranges].map(
				([shape, fields]) =>
					`- \`${shape}\`: ${[...fields].map(([key, [low, high]]) => `${key} ${String(low)}..${String(high)}`).join("; ")}`,
			),
			"",
		];
		const data = {
			bySrc: Object.fromEntries([...this.bySrc].map(([night, counts]) => [night, Object.fromEntries(counts)])),
			shapes: Object.fromEntries([...this.shapes].map(([shape, counts]) => [shape, Object.fromEntries(counts)])),
			values: Object.fromEntries([...this.values].map(([field, counts]) => [field, Object.fromEntries(counts)])),
			ranges: Object.fromEntries([...this.ranges].map(([shape, fields]) => [shape, Object.fromEntries(fields)])),
		};

		return { title: "1. Census", text, data };
	}
}

/**
 * Turns envelopes into typed events, recording every deviation from the documented protocol as an
 * oddity rather than dropping it. Messages that cannot be typed are kept out of the analysis but
 * listed.
 */
class Normaliser {
	private readonly zones: Map<number, Zone>;

	private readonly zoneByRef = new Map<string, number>();

	private readonly events: Events;

	/**
	 * @param zones Site zones.
	 * @param nights Night dates in order.
	 */
	public constructor(zones: Map<number, Zone>, nights: string[]) {
		this.zones = zones;
		this.events = { nights, alarms: [], heartbeats: [], weather: [], pings: [], oddities: [] };

		for (const zone of zones.values()) {
			this.zoneByRef.set(`${zone.controller}:${zone.ref}`, zone.number);
		}
	}

	/**
	 * Normalises every envelope and runs the cross-message checks (duplicate ids, duplicate
	 * payloads, out-of-order gateway time, messages outside the night window).
	 * @param envelopes Envelopes in file order.
	 */
	public run(envelopes: Envelope[]): Events {
		const ids = new Map<string, Envelope>();
		const payloads = new Map<string, Envelope>();
		const latest = new Map<string, number>();

		for (const envelope of envelopes) {
			const earlier = ids.get(envelope.id);

			if (earlier !== undefined) {
				this.odd("duplicate id", envelope, `also ${earlier.night} line ${String(earlier.line)}`);
			}

			ids.set(envelope.id, envelope);
			const payload = `${envelope.src}:${JSON.stringify(envelope.msg)}`;
			const twin = payloads.get(payload);

			if (twin !== undefined) {
				this.odd("duplicate payload under another id", envelope, `same msg as ${twin.id}`);
			}

			payloads.set(payload, envelope);
			const last = latest.get(envelope.night) ?? Number.NEGATIVE_INFINITY;

			if (envelope.gwMs < last) {
				const lagS = (last - envelope.gwMs) / 1000;
				this.odd(
					"gw_ts earlier than a previous line of the file",
					envelope,
					`${String(round(lagS, 3))} s`,
					lagS,
				);
			}

			latest.set(envelope.night, Math.max(last, envelope.gwMs));
			const start = nightStart(envelope.night);

			if (envelope.gwMs < start || envelope.gwMs > start + NIGHT_LENGTH_MS) {
				this.odd("gw_ts outside the night window", envelope, siteTime(envelope.gwMs, true));
			}

			this.normalise(envelope);
		}

		for (const list of [this.events.alarms, this.events.heartbeats, this.events.weather, this.events.pings]) {
			list.sort((a, b) => a.gwMs - b.gwMs);
		}

		return this.events;
	}

	/**
	 * Routes one envelope to the parser for its source.
	 * @param envelope Parsed envelope.
	 */
	private normalise(envelope: Envelope): void {
		const { msg } = envelope;

		if (envelope.src === "pids" && msg["ctrl"] === "A") {
			this.controllerA(envelope);
		} else if (envelope.src === "pids" && msg["controller"] === "B") {
			this.controllerB(envelope);
		} else if (envelope.src === "weather") {
			this.weatherReading(envelope);
		} else if (envelope.src === "ble") {
			this.ping(envelope);
		} else {
			this.odd("unknown source or controller", envelope, JSON.stringify(msg));
		}
	}

	/**
	 * Parses a controller A message (ALARM or HEARTBEAT, protocol v1.2).
	 * @param envelope Envelope whose msg has ctrl A.
	 */
	private controllerA(envelope: Envelope): void {
		const { msg } = envelope;
		const srcMs = typeof msg["ts"] === "string" ? Date.parse(msg["ts"]) : Number.NaN;
		this.expectKeys(
			envelope,
			msg["type"] === "ALARM" ? ["ctrl", "level", "ts", "type", "zone"] : ["ctrl", "ts", "type", "zones"],
		);

		if (Number.isNaN(srcMs)) {
			this.odd("A message without a parseable ts", envelope, JSON.stringify(msg));

			return;
		}

		if (msg["type"] === "ALARM") {
			const zone = msg["zone"];
			const level = msg["level"];

			if (typeof zone !== "number" || typeof level !== "number" || !this.zones.has(zone)) {
				this.odd("A alarm with bad zone or level", envelope, JSON.stringify(msg));

				return;
			}

			if (this.zones.get(zone)?.controller !== "A") {
				this.odd(
					"A alarm on a zone outside A's range",
					envelope,
					`zone ${String(zone)} level ${String(level)}`,
				);
			}

			if (level < 0 || level > 100 || !Number.isInteger(level)) {
				this.odd("A level outside 0–100 integers", envelope, `zone ${String(zone)} level ${String(level)}`);
			}

			this.events.alarms.push({ ...this.base(envelope, srcMs), ctrl: "A", zone, level, raw: level });

			return;
		}

		if (msg["type"] === "HEARTBEAT" && isRecord(msg["zones"])) {
			this.events.heartbeats.push({
				...this.base(envelope, srcMs),
				ctrl: "A",
				states: this.states(envelope, "A", msg["zones"]),
			});

			return;
		}

		this.odd("A message of unknown type", envelope, JSON.stringify(msg));
	}

	/**
	 * Parses a controller B message (alm or hb; undocumented, inferred from the feed).
	 * @param envelope Envelope whose msg has controller B.
	 */
	private controllerB(envelope: Envelope): void {
		const { msg } = envelope;
		const time = msg["time"];
		this.expectKeys(
			envelope,
			msg["event"] === "alm"
				? ["controller", "event", "intensity", "time", "zone_id"]
				: ["controller", "event", "status", "time"],
		);

		if (typeof time !== "number") {
			this.odd("B message without numeric time", envelope, JSON.stringify(msg));

			return;
		}

		const srcMs = time * 1000;

		if (msg["event"] === "alm") {
			const ref = msg["zone_id"];
			const intensity = msg["intensity"];
			const zone = typeof ref === "string" ? this.zoneByRef.get(`B:${ref}`) : undefined;

			if (zone === undefined || typeof intensity !== "number") {
				this.odd("B alarm with unknown zone_id or bad intensity", envelope, JSON.stringify(msg));

				return;
			}

			if (intensity < 0 || intensity > 1) {
				this.odd("B intensity outside 0–1", envelope, `${String(ref)} ${String(intensity)}`);
			}

			const level = round(intensity * B_INTENSITY_SCALE, 3);
			this.events.alarms.push({ ...this.base(envelope, srcMs), ctrl: "B", zone, level, raw: intensity });

			return;
		}

		if (msg["event"] === "hb" && isRecord(msg["status"])) {
			this.events.heartbeats.push({
				...this.base(envelope, srcMs),
				ctrl: "B",
				states: this.states(envelope, "B", msg["status"]),
			});

			return;
		}

		this.odd("B message of unknown event", envelope, JSON.stringify(msg));
	}

	/**
	 * Maps a heartbeat's zone-state object to zone numbers, flagging unknown keys.
	 * @param envelope The heartbeat envelope.
	 * @param ctrl Controller id.
	 * @param raw The `zones` / `status` object.
	 */
	private states(envelope: Envelope, ctrl: string, raw: Record<string, unknown>): Map<number, string> {
		const states = new Map<number, string>();

		for (const [key, state] of Object.entries(raw)) {
			const zone = this.zoneByRef.get(`${ctrl}:${key}`);

			if (zone === undefined || typeof state !== "string") {
				this.odd(`${ctrl} heartbeat with unknown zone key or state type`, envelope, `${key}=${String(state)}`);
			} else {
				states.set(zone, state);
			}
		}

		return states;
	}

	/**
	 * Parses a weather station reading.
	 * @param envelope Envelope with src weather.
	 */
	private weatherReading(envelope: Envelope): void {
		const { msg } = envelope;
		const { wind_kmh: wind, gust_kmh: gust, dir_deg: dir, rain_mm_h: rain, ts } = msg;
		this.expectKeys(envelope, ["dir_deg", "gust_kmh", "rain_mm_h", "ts", "wind_kmh"]);

		if (
			typeof wind !== "number" ||
			typeof gust !== "number" ||
			typeof dir !== "number" ||
			typeof rain !== "number" ||
			typeof ts !== "string"
		) {
			this.odd("weather reading with missing fields", envelope, JSON.stringify(msg));

			return;
		}

		if (gust < wind) {
			this.odd(
				"weather gust below mean wind",
				envelope,
				`wind ${String(wind)} gust ${String(gust)}`,
				wind - gust,
			);
		}

		if (wind < 0 || rain < 0 || dir < 0 || dir >= 360) {
			this.odd("weather value out of range", envelope, JSON.stringify(msg));
		}

		this.events.weather.push({ ...this.base(envelope, Date.parse(ts)), wind, gust, dir, rain });
	}

	/**
	 * Parses a BLE tag reading.
	 * @param envelope Envelope with src ble.
	 */
	private ping(envelope: Envelope): void {
		const { msg } = envelope;
		const { tag, reader, rssi, ts } = msg;
		const zone = typeof reader === "string" ? Number(/^R-(\d{2})$/u.exec(reader)?.[1]) : Number.NaN;
		this.expectKeys(envelope, ["reader", "rssi", "tag", "ts"]);

		if (typeof tag !== "string" || typeof rssi !== "number" || typeof ts !== "string" || !this.zones.has(zone)) {
			this.odd("tag reading with bad tag, reader or rssi", envelope, JSON.stringify(msg));

			return;
		}

		if (!KNOWN_TAGS.includes(tag)) {
			this.odd("unknown tag id", envelope, tag);
		}

		if (rssi >= 0) {
			this.odd("RSSI not negative", envelope, `${tag} ${String(rssi)}`);
		}

		this.events.pings.push({ ...this.base(envelope, Date.parse(ts)), tag, zone, rssi });
	}

	/**
	 * Records an oddity when a message's key set differs from the documented one.
	 * @param envelope The envelope.
	 * @param expected Expected keys, sorted.
	 */
	private expectKeys(envelope: Envelope, expected: string[]): void {
		const actual = Object.keys(envelope.msg).sort();

		if (actual.join(",") !== expected.join(",")) {
			this.odd("unexpected key set", envelope, `${actual.join(",")} (expected ${expected.join(",")})`);
		}
	}

	/**
	 * Fields every event carries.
	 * @param envelope The envelope.
	 * @param srcMs Source clock time.
	 */
	private base(envelope: Envelope, srcMs: number): EventBase {
		return { night: envelope.night, id: envelope.id, gwMs: envelope.gwMs, srcMs };
	}

	/**
	 * Records one oddity.
	 * @param kind Category.
	 * @param envelope Offending envelope.
	 * @param detail Explanation.
	 * @param amount Size of the deviation, if it has one.
	 */
	private odd(kind: string, envelope: Envelope, detail: string, amount = Number.NaN): void {
		this.events.oddities.push({
			kind,
			night: envelope.night,
			src: envelope.src,
			id: envelope.id,
			gwMs: envelope.gwMs,
			amount,
			detail,
		});
	}
}

/**
 * Weather lookup by time, per night.
 */
class WeatherIndex {
	private readonly byNight = new Map<string, WeatherReading[]>();

	/**
	 * @param readings All weather readings, sorted by gateway time.
	 */
	public constructor(readings: WeatherReading[]) {
		for (const reading of readings) {
			listFor(this.byNight, reading.night).push(reading);
		}
	}

	/**
	 * Reading in force at an instant: the latest at or before it, else the first of the night.
	 * @param night Night date.
	 * @param ms Instant, epoch ms.
	 */
	public at(night: string, ms: number): WeatherReading | undefined {
		const readings = this.byNight.get(night) ?? [];
		const index = lastAtOrBefore(readings, ms);

		return readings[Math.max(0, index)];
	}

	/**
	 * Readings of one night between two instants.
	 * @param night Night date.
	 * @param fromMs Start, inclusive.
	 * @param toMs End, exclusive.
	 */
	public between(night: string, fromMs: number, toMs: number): WeatherReading[] {
		return (this.byNight.get(night) ?? []).filter((reading) => reading.gwMs >= fromMs && reading.gwMs < toMs);
	}
}

/**
 * Weather condition of a reading: rain first, then wind, else calm.
 * @param reading Weather reading, if any.
 */
function conditionOf(reading: WeatherReading | undefined): Condition {
	if (reading === undefined) {
		return "calm";
	}

	if (reading.rain >= RAINY_MM_H) {
		return "rain";
	}

	return reading.gust >= WINDY_GUST_KMH ? "wind" : "calm";
}

/**
 * Zone-state changes from heartbeats, with how long each non-normal state lasted.
 * @param events Normalised events.
 */
function stateChanges(events: Events): StateChange[] {
	const changes: StateChange[] = [];

	for (const ctrl of ["A", "B"]) {
		for (const night of events.nights) {
			const state = new Map<number, { value: string; open: StateChange | undefined }>();

			for (const beat of events.heartbeats.filter((item) => item.ctrl === ctrl && item.night === night)) {
				for (const [zone, value] of beat.states) {
					const known = state.get(zone);

					if ((known === undefined && NORMAL_STATES.has(value)) || known?.value === value) {
						if (known === undefined) {
							state.set(zone, { value, open: undefined });
						}

						continue;
					}

					if (known?.open !== undefined) {
						known.open.untilMs = beat.gwMs;
					}

					const change: StateChange = {
						ctrl,
						night,
						zone,
						from: known?.value ?? "(start)",
						to: value,
						atMs: beat.gwMs,
						untilMs: null,
						id: beat.id,
					};
					changes.push(change);
					state.set(zone, { value, open: NORMAL_STATES.has(value) ? undefined : change });
				}
			}
		}
	}

	return changes;
}

/**
 * Groups alarms into bursts per night and zone (gap ≤ BURST_GAP_MS) and attaches weather,
 * simultaneous zones and nearby tags.
 * @param events Normalised events.
 * @param zones Site zones.
 * @param weather Weather index.
 */
function buildBursts(events: Events, zones: Map<number, Zone>, weather: WeatherIndex): Burst[] {
	const byZone = new Map<string, Alarm[]>();

	for (const alarm of events.alarms) {
		listFor(byZone, `${alarm.night}|${String(alarm.zone)}`).push(alarm);
	}

	const bursts: Burst[] = [];

	for (const alarms of byZone.values()) {
		let current: Alarm[] = [];

		for (const alarm of alarms) {
			const last = current.at(-1);

			if (last !== undefined && alarm.gwMs - last.gwMs > BURST_GAP_MS) {
				bursts.push(makeBurst(current, zones, weather));
				current = [];
			}

			current.push(alarm);
		}

		bursts.push(makeBurst(current, zones, weather));
	}

	bursts.sort((a, b) => a.startMs - b.startMs);

	for (const burst of bursts) {
		const others = bursts.filter(
			(other) =>
				other.night === burst.night &&
				other.zone !== burst.zone &&
				other.startMs <= burst.endMs + SIMULTANEITY_MS &&
				other.endMs >= burst.startMs - SIMULTANEITY_MS,
		);
		burst.simultaneousZones = [...new Set(others.map((other) => other.zone))].sort((a, b) => a - b);
		burst.tags = events.pings.filter(
			(ping) =>
				ping.night === burst.night &&
				ping.gwMs >= burst.startMs - TAG_WINDOW_MS &&
				ping.gwMs <= burst.endMs + TAG_WINDOW_MS &&
				zoneDistance(ping.zone, burst.zone) <= TAG_NEIGHBOUR_ZONES,
		);
	}

	return bursts;
}

/**
 * Builds one burst from consecutive alarms of one zone.
 * @param alarms Alarms in time order, at least one.
 * @param zones Site zones.
 * @param weather Weather index.
 */
function makeBurst(alarms: Alarm[], zones: Map<number, Zone>, weather: WeatherIndex): Burst {
	const first = alarms[0];
	const last = alarms.at(-1);

	if (first === undefined || last === undefined) {
		throw new Error("a burst needs at least one alarm");
	}

	const zone = zones.get(first.zone);

	if (zone === undefined) {
		throw new Error(`alarm ${first.id} on unknown zone ${String(first.zone)}`);
	}

	const reading = weather.at(first.night, first.gwMs);

	return {
		night: first.night,
		zone: first.zone,
		side: zone.side,
		ctrl: first.ctrl,
		alarms,
		startMs: first.gwMs,
		endMs: last.gwMs,
		peak: Math.max(...alarms.map((alarm) => alarm.level)),
		medianGapS: median(gapsSeconds(alarms)),
		weather: reading,
		condition: conditionOf(reading),
		simultaneousZones: [],
		tags: [],
		register: [],
		explanation: null,
	};
}

/**
 * Splits each tag's pings into walks and each walk into reader segments.
 * @param events Normalised events.
 */
function buildRounds(events: Events): Round[] {
	const byTag = new Map<string, Ping[]>();

	for (const ping of events.pings) {
		listFor(byTag, `${ping.night}|${ping.tag}`).push(ping);
	}

	const rounds: Round[] = [];

	for (const pings of byTag.values()) {
		let current: Ping[] = [];

		for (const ping of [...pings, undefined]) {
			const last = current.at(-1);

			if (last !== undefined && (ping === undefined || ping.gwMs - last.gwMs > ROUND_SPLIT_MS)) {
				const first = current[0] ?? last;
				rounds.push({
					night: first.night,
					tag: first.tag,
					segments: segmentsOf(current),
					startMs: first.gwMs,
					endMs: last.gwMs,
				});
				current = [];
			}

			if (ping !== undefined) {
				current.push(ping);
			}
		}
	}

	return rounds.sort((a, b) => a.startMs - b.startMs);
}

/**
 * Merges consecutive pings at the same reader into segments.
 * @param pings Pings of one tag in time order.
 */
function segmentsOf(pings: Ping[]): Segment[] {
	const segments: Segment[] = [];

	for (const ping of pings) {
		const last = segments.at(-1);

		if (last?.zone === ping.zone) {
			last.toMs = ping.gwMs;
			last.count += 1;
			last.maxRssi = Math.max(last.maxRssi, ping.rssi);
		} else {
			segments.push({
				tag: ping.tag,
				zone: ping.zone,
				fromMs: ping.gwMs,
				toMs: ping.gwMs,
				count: 1,
				maxRssi: ping.rssi,
			});
		}
	}

	return segments;
}

/**
 * Loads the guard-room register and resolves each entry to a night and zones. An entry before
 * noon belongs to the night that started the previous day.
 * @param dir Capture folder holding static/register.csv.
 * @param zones Site zones.
 */
async function loadRegister(dir: string, zones: Map<number, Zone>): Promise<RegisterEntry[]> {
	const text = await readFile(join(dir, "static", "register.csv"), "utf8");
	const [header, ...lines] = text.split(/\r?\n/u).filter((line) => line.trim() !== "");

	if (header !== "date,time,zone,entry") {
		throw new Error(`register.csv header is "${String(header)}", expected "date,time,zone,entry"`);
	}

	return lines.map((line) => {
		const match = /^(\d{4}-\d{2}-\d{2}),(\d{2}:\d{2}),([^,]+),(.*)$/u.exec(line);

		if (match === null) {
			throw new Error(`register.csv line not understood: ${line}`);
		}

		const [, date = "", time = "", scope = "", entryText = ""] = match;
		const atMs = Date.parse(`${date}T${time}:00+05:30`);
		const night = time < "12:00" ? previousDay(date) : date;
		const start = nightStart(night);
		const side = scope.toLowerCase().split(" ")[0];
		const zoneSpecific = /^Z\d{2}$/u.test(scope);
		let covered: number[];

		if (zoneSpecific) {
			covered = [Number(scope.slice(1))];
		} else if (scope === "All") {
			covered = [...zones.keys()];
		} else if (SIDES.some((candidate) => candidate === side)) {
			covered = [...zones.values()].filter((zone) => zone.side === side).map((zone) => zone.number);
		} else {
			throw new Error(`register scope "${scope}" is not a zone, a side or All`);
		}

		return {
			date,
			time,
			scope,
			text: entryText,
			night,
			atMs,
			zones: covered,
			zoneSpecific,
			inWindow: atMs >= start && atMs <= start + NIGHT_LENGTH_MS,
		};
	});
}

/**
 * Attributes bursts to register entries. A zone entry inside the recorded window covers bursts on
 * its zone ±REGISTER_NEIGHBOUR_ZONES within ±REGISTER_MATCH_MS. A zone entry outside the window
 * (found later) is attributed to that night's single most likely burst on the zone: no tag nearby,
 * most alarms, then highest peak. Side and "All" entries describe weather or supervisor rounds and
 * explain nothing by themselves.
 * @param register Register entries.
 * @param bursts All bursts.
 */
function matchRegister(register: RegisterEntry[], bursts: Burst[]): void {
	for (const entry of register.filter((item) => item.zoneSpecific)) {
		const zone = entry.zones[0] ?? 0;

		if (entry.inWindow) {
			for (const burst of bursts) {
				if (
					burst.night === entry.night &&
					zoneDistance(burst.zone, zone) <= REGISTER_NEIGHBOUR_ZONES &&
					Math.abs(burst.startMs - entry.atMs) <= REGISTER_MATCH_MS
				) {
					burst.register.push(entry);
				}
			}

			continue;
		}

		const candidates = bursts
			.filter((burst) => burst.night === entry.night && burst.zone === zone && burst.tags.length === 0)
			.sort((a, b) => b.alarms.length - a.alarms.length || b.peak - a.peak);
		candidates[0]?.register.push(entry);
	}
}

/**
 * Weather baseline per zone: the WEATHER_BASELINE_QUANTILE of peaks of that zone's bursts in wind
 * or rain with no tag nearby, or the side's when the zone has too few.
 * @param bursts All bursts.
 * @param zones Site zones.
 */
function weatherBaselines(bursts: Burst[], zones: Map<number, Zone>): Map<number, Baseline> {
	const weatherBursts = bursts.filter((burst) => burst.condition !== "calm" && burst.tags.length === 0);
	const baselines = new Map<number, Baseline>();

	for (const zone of zones.values()) {
		const own = weatherBursts.filter((burst) => burst.zone === zone.number).map((burst) => burst.peak);
		const side = weatherBursts.filter((burst) => burst.side === zone.side).map((burst) => burst.peak);
		const useOwn = own.length >= WEATHER_BASELINE_MIN_BURSTS;
		const peaks = useOwn ? own : side;
		baselines.set(zone.number, {
			level: round(quantile(peaks, WEATHER_BASELINE_QUANTILE)),
			n: peaks.length,
			source: useOwn ? "zone" : "side",
		});
	}

	return baselines;
}

/**
 * Sets each burst's explanation: a tag nearby, then the register, then weather (wind or rain, at
 * most WEATHER_MAX_SIZE alarms, peak within WEATHER_MARGIN of the zone's weather baseline).
 * @param bursts All bursts.
 * @param baselines Weather baseline per zone.
 */
function explain(bursts: Burst[], baselines: Map<number, Baseline>): void {
	for (const burst of bursts) {
		const baseline = baselines.get(burst.zone)?.level ?? Number.NaN;
		const weatherLike =
			burst.condition !== "calm" &&
			burst.alarms.length <= WEATHER_MAX_SIZE &&
			burst.peak <= baseline + WEATHER_MARGIN;

		if (burst.tags.length > 0) {
			burst.explanation = "patrol tag";
		} else if (burst.register.length > 0) {
			burst.explanation = "register";
		} else if (weatherLike) {
			burst.explanation = "weather";
		}
	}
}

/**
 * Chains bursts into episodes (next burst starts within EPISODE_GAP_MS of the previous one's end,
 * on the same or an adjacent zone) and labels each with a descriptive signature.
 * @param bursts The bursts to chain (already filtered), in time order.
 */
function buildEpisodes(bursts: Burst[]): Episode[] {
	const episodes: Episode[] = [];

	for (const burst of bursts) {
		const home = episodes.find((episode) => {
			const last = episode.bursts.at(-1);

			return (
				last?.night === burst.night &&
				burst.startMs - last.endMs <= EPISODE_GAP_MS &&
				zoneDistance(last.zone, burst.zone) <= EPISODE_NEIGHBOUR_ZONES
			);
		});

		if (home === undefined) {
			episodes.push({ night: burst.night, bursts: [burst], alarms: [], signature: "" });
		} else {
			home.bursts.push(burst);
		}
	}

	for (const episode of episodes) {
		episode.alarms = episode.bursts.flatMap((burst) => burst.alarms).sort((a, b) => a.gwMs - b.gwMs);
		episode.signature = signatureOf(episode);
	}

	return episodes;
}

/**
 * Descriptive label of an episode's shape.
 * @param episode The episode.
 */
function signatureOf(episode: Episode): string {
	const zones = new Set(episode.alarms.map((alarm) => alarm.zone));
	const rapid = episode.bursts.some(
		(burst) => burst.alarms.length >= RAPID_MIN_ALARMS && burst.medianGapS <= RAPID_MAX_GAP_S,
	);

	if (rapid) {
		return "rapid repeats on one zone";
	}

	if (episode.alarms.length >= WALK_MIN_ALARMS && zones.size >= 2) {
		return "moving along adjacent zones";
	}

	return episode.alarms.length === 1 ? "single alarm" : "small cluster";
}

/**
 * One-line description of a burst for tables.
 * @param burst The burst.
 */
function burstRow(burst: Burst): (string | number)[] {
	const reading = burst.weather;
	const strongest = [...burst.tags].sort((a, b) => b.rssi - a.rssi)[0];
	const ids = burst.alarms.map((alarm) => alarm.id);

	return [
		burst.night.slice(5),
		siteTime(burst.startMs),
		zoneName(burst.zone),
		burst.ctrl,
		burst.alarms.length,
		round((burst.endMs - burst.startMs) / 1000),
		round(burst.peak),
		burst.alarms.map((alarm) => round(alarm.level, 0)).join(" "),
		reading === undefined ? "-" : `${String(reading.gust)}/${String(reading.dir)}°/${String(reading.rain)}`,
		burst.simultaneousZones.length,
		strongest === undefined ? "-" : `${strongest.tag}@${zoneName(strongest.zone)} ${String(strongest.rssi)}`,
		burst.explanation ?? "none",
		ids.length <= 3 ? ids.join(" ") : `${ids[0] ?? ""}…${ids.at(-1) ?? ""}`,
	];
}

/** Column titles matching burstRow. */
const BURST_COLUMNS = [
	"night",
	"start",
	"zone",
	"ctrl",
	"alarms",
	"dur s",
	"peak",
	"levels",
	"gust/dir/rain",
	"simult zones",
	"nearest tag rssi",
	"explained by",
	"alarm ids",
];

/**
 * One-line description of an episode for tables.
 * @param episode The episode.
 * @param weather Weather index, for the reading at its start.
 */
function episodeCells(episode: Episode, weather: WeatherIndex): (string | number)[] {
	const first = episode.alarms[0];
	const last = episode.alarms.at(-1);
	const reading = first === undefined ? undefined : weather.at(episode.night, first.gwMs);
	const entries = [
		...new Set(
			episode.bursts.flatMap((burst) =>
				burst.register.map((entry) => `${entry.date} ${entry.time} ${entry.scope}`),
			),
		),
	];

	return [
		episode.night,
		siteTime(first?.gwMs ?? Number.NaN),
		siteTime(last?.gwMs ?? Number.NaN),
		[...new Set(episode.alarms.map((alarm) => zoneName(alarm.zone)))].join("→"),
		episode.alarms.length,
		episode.alarms.map((alarm) => round(alarm.level, 0)).join(" "),
		round(median(gapsSeconds(episode.alarms))),
		reading === undefined ? "-" : `${String(reading.gust)}/${String(reading.dir)}°/${String(reading.rain)}`,
		episode.signature,
		entries.join("; ") || "-",
		episode.alarms.length <= 4
			? episode.alarms.map((alarm) => alarm.id).join(" ")
			: `${first?.id ?? ""}…${last?.id ?? ""}`,
	];
}

/** Column titles matching episodeCells. */
const EPISODE_COLUMNS = [
	"night",
	"first",
	"last",
	"zones",
	"alarms",
	"levels",
	"median gap s",
	"gust/dir/rain",
	"signature",
	"register",
	"alarm ids",
];

/**
 * Data form of a burst for --json.
 * @param burst The burst.
 */
function burstData(burst: Burst): Record<string, unknown> {
	return {
		night: burst.night,
		zone: zoneName(burst.zone),
		side: burst.side,
		ctrl: burst.ctrl,
		start: siteTime(burst.startMs),
		durationS: (burst.endMs - burst.startMs) / 1000,
		size: burst.alarms.length,
		peak: burst.peak,
		levels: burst.alarms.map((alarm) => alarm.level),
		ids: burst.alarms.map((alarm) => alarm.id),
		condition: burst.condition,
		weather:
			burst.weather === undefined
				? null
				: {
						gust: burst.weather.gust,
						wind: burst.weather.wind,
						dir: burst.weather.dir,
						rain: burst.weather.rain,
					},
		simultaneousZones: burst.simultaneousZones.map(zoneName),
		tags: burst.tags.map((ping) => ({
			tag: ping.tag,
			zone: zoneName(ping.zone),
			rssi: ping.rssi,
			at: siteTime(ping.gwMs),
		})),
		explanation: burst.explanation,
		register: burst.register.map((entry) => `${entry.date} ${entry.time} ${entry.scope}`),
	};
}

/**
 * Deviations found while normalising, grouped by kind: count per night and source, the largest
 * deviation, and a few examples.
 * @param context Analysis context.
 */
function odditySection(context: Context): Section {
	const byKind = new Map<string, Oddity[]>();

	for (const oddity of context.events.oddities) {
		listFor(byKind, oddity.kind).push(oddity);
	}

	const text = [`${String(context.events.oddities.length)} deviations in ${String(byKind.size)} kinds.`, ""];

	for (const [kind, list] of byKind) {
		const perNight = context.events.nights.map(
			(night) => `${night.slice(5)}: ${String(list.filter((oddity) => oddity.night === night).length)}`,
		);
		const perSrc = new Map<string, number>();

		for (const oddity of list) {
			increment(perSrc, oddity.src);
		}

		const amounts = list.map((oddity) => oddity.amount).filter((amount) => !Number.isNaN(amount));
		text.push(
			`- **${kind}** ×${String(list.length)} (per night ${perNight.join(", ")}; per src ${[...perSrc].map(([src, count]) => `${src} ${String(count)}`).join(", ")})`,
		);

		if (amounts.length > 0) {
			text.push(`  - size: ${spread(amounts)}`);
		}

		for (const oddity of list.slice(0, ODDITY_EXAMPLES)) {
			text.push(`  - e.g. ${oddity.night} ${siteTime(oddity.gwMs)} ${oddity.id}: ${oddity.detail}`);
		}
	}

	text.push("");

	return { title: "1b. Census: deviations from the documented protocol", text, data: context.events.oddities };
}

/**
 * Source clock minus gateway clock of one event, seconds (negative: the source clock is behind).
 * @param item Any normalised event.
 */
function clockOffset(item: EventBase): number {
	return (item.srcMs - item.gwMs) / 1000;
}

/**
 * Source clock minus gateway clock, per source and night: median, min, max, and the median over
 * the first and last hour to show drift within a night.
 * @param context Analysis context.
 */
function clockSection(context: Context): Section {
	const { events } = context;
	const streams: [string, EventBase[]][] = [
		["A HEARTBEAT", events.heartbeats.filter((beat) => beat.ctrl === "A")],
		["A ALARM", events.alarms.filter((alarm) => alarm.ctrl === "A")],
		["B hb", events.heartbeats.filter((beat) => beat.ctrl === "B")],
		["B alm", events.alarms.filter((alarm) => alarm.ctrl === "B")],
		["weather", events.weather],
		["ble", events.pings],
	];
	const rows: (string | number)[][] = [];

	for (const [name, items] of streams) {
		for (const night of events.nights) {
			const start = nightStart(night);
			const inNight = items.filter((item) => item.night === night);
			const all = inNight.map(clockOffset);
			const firstHour = inNight.filter((item) => item.gwMs < start + 3_600_000).map(clockOffset);
			const lastHour = inNight
				.filter((item) => item.gwMs >= start + NIGHT_LENGTH_MS - 3_600_000)
				.map(clockOffset);
			rows.push([
				name,
				night,
				inNight.length,
				round(median(all), 2),
				round(Math.min(...all), 2),
				round(Math.max(...all), 2),
				firstHour.length === 0 ? "-" : round(median(firstHour), 2),
				lastHour.length === 0 ? "-" : round(median(lastHour), 2),
			]);
		}
	}

	return {
		title: "2. Clocks: source timestamp minus gw_ts (seconds)",
		text: table(["source", "night", "n", "median", "min", "max", "median 22–23h", "median 03–04h"], rows),
		data: rows,
	};
}

/**
 * Heartbeat health: gaps above HEARTBEAT_GAP_MS, every zone-state change with its duration and
 * the alarms around it, and heartbeats that omit or add zones.
 * @param context Analysis context.
 */
function heartbeatSection(context: Context): Section {
	const { events, zones, changes } = context;
	const gaps: { ctrl: string; night: string; fromMs: number; toMs: number }[] = [];
	const membership: string[] = [];
	const intervals: number[] = [];

	for (const ctrl of ["A", "B"]) {
		const expected = [...zones.values()].filter((zone) => zone.controller === ctrl).map((zone) => zone.number);

		for (const night of events.nights) {
			const beats = events.heartbeats.filter((beat) => beat.ctrl === ctrl && beat.night === night);

			beats.forEach((beat, index) => {
				const previous = beats[index - 1];

				if (previous !== undefined) {
					intervals.push((beat.gwMs - previous.gwMs) / 1000);

					if (beat.gwMs - previous.gwMs > HEARTBEAT_GAP_MS) {
						gaps.push({ ctrl, night, fromMs: previous.gwMs, toMs: beat.gwMs });
					}
				}

				const missing = expected.filter((zone) => !beat.states.has(zone));
				const extra = [...beat.states.keys()].filter((zone) => !expected.includes(zone));

				if (missing.length > 0 || extra.length > 0) {
					membership.push(
						`- ${ctrl} ${night} ${siteTime(beat.gwMs)} ${beat.id}: missing ${missing.map(zoneName).join(",") || "-"} extra ${extra.map(zoneName).join(",") || "-"}`,
					);
				}
			});
		}
	}

	const changeRows = changes.map((change) => {
		const until = change.untilMs ?? nightStart(change.night) + NIGHT_LENGTH_MS;
		const near = events.alarms.filter(
			(alarm) =>
				alarm.night === change.night &&
				zoneDistance(alarm.zone, change.zone) <= 1 &&
				alarm.gwMs >= change.atMs - 600_000 &&
				alarm.gwMs <= until + 600_000,
		);
		const beatsInState = events.heartbeats.filter(
			(beat) =>
				beat.ctrl === change.ctrl &&
				beat.night === change.night &&
				beat.gwMs >= change.atMs &&
				beat.gwMs < until,
		).length;

		return [
			change.ctrl,
			change.night,
			zoneName(change.zone),
			`${change.from} → ${change.to}`,
			siteTime(change.atMs),
			change.untilMs === null ? "-" : siteTime(change.untilMs),
			change.untilMs === null ? "-" : round((change.untilMs - change.atMs) / 1000),
			NORMAL_STATES.has(change.to) ? "-" : beatsInState,
			NORMAL_STATES.has(change.to)
				? "-"
				: near.length === 0
					? "none"
					: near
							.map((alarm) => `${zoneName(alarm.zone)} ${siteTime(alarm.gwMs)} ${String(alarm.level)}`)
							.join("; "),
			change.id,
		];
	});
	const text = [
		`Heartbeats: ${String(events.heartbeats.length)}; interval (gateway clock) ${spread(intervals)} s.`,
		"",
		`Gaps above ${String(HEARTBEAT_GAP_MS / 1000)} s: ${String(gaps.length)}.`,
		"",
		...gaps.map(
			(gap) =>
				`- ${gap.ctrl} ${gap.night} ${siteTime(gap.fromMs)} → ${siteTime(gap.toMs)} (${String(round((gap.toMs - gap.fromMs) / 1000))} s)`,
		),
		`Zone-state changes: ${String(changes.length)} (the "alarms Z±1 ±10 min" column lists alarms on the zone or its neighbours from 10 min before to 10 min after the abnormal state).`,
		"",
		...table(
			[
				"ctrl",
				"night",
				"zone",
				"from → to",
				"at (gw)",
				"normal again at",
				"lasted s",
				"heartbeats in state",
				"alarms Z±1 ±10 min",
				"heartbeat id",
			],
			changeRows,
		),
		`Heartbeats with missing or extra zones: ${String(membership.length)}.`,
		"",
		...membership,
		"",
	];

	return { title: "3. Heartbeats", text, data: { gaps, changes, membership } };
}

/**
 * Per-night burst statistics and distributions of size, duration and peak by controller and
 * weather condition, plus the A-versus-B scale check.
 * @param context Analysis context.
 */
function burstSection(context: Context): Section {
	const { events, bursts } = context;
	const hours = ["22", "23", "00", "01", "02", "03"];
	const text: string[] = [
		`Burst = alarms on one zone with gaps ≤ ${String(BURST_GAP_MS / 1000)} s (gateway clock). Total alarms ${String(events.alarms.length)}, bursts ${String(bursts.length)}.`,
		"",
		...table(
			[
				"night",
				"alarms A",
				"alarms B",
				"bursts",
				...SIDES.map((side) => `bursts ${side}`),
				`bursts by hour (${hours.join(",")})`,
			],
			events.nights.map((night) => {
				const inNight = bursts.filter((burst) => burst.night === night);

				return [
					night,
					events.alarms.filter((alarm) => alarm.night === night && alarm.ctrl === "A").length,
					events.alarms.filter((alarm) => alarm.night === night && alarm.ctrl === "B").length,
					inNight.length,
					...SIDES.map((side) => inNight.filter((burst) => burst.side === side).length),
					hours
						.map((hour) => inNight.filter((burst) => siteTime(burst.startMs).startsWith(hour)).length)
						.join(", "),
				];
			}),
		),
		"Bursts per zone per night (last column: alarms):",
		"",
		...table(
			["zone", "side", ...events.nights.map((night) => night.slice(5)), "total", "alarms"],
			[...context.zones.values()].map((zone) => {
				const perNight = events.nights.map(
					(night) => bursts.filter((burst) => burst.zone === zone.number && burst.night === night).length,
				);

				return [
					zoneName(zone.number),
					zone.side,
					...perNight,
					perNight.reduce((a, b) => a + b, 0),
					events.alarms.filter((alarm) => alarm.zone === zone.number).length,
				];
			}),
		),
		"Burst size, duration and peak by controller and weather condition at the burst start:",
		"",
	];
	const rows: (string | number)[][] = [];

	for (const ctrl of ["A", "B"]) {
		for (const condition of ["calm", "wind", "rain"]) {
			const group = bursts.filter((burst) => burst.ctrl === ctrl && burst.condition === condition);
			rows.push([
				ctrl,
				condition,
				group.length,
				spread(group.map((burst) => burst.alarms.length)),
				spread(group.map((burst) => (burst.endMs - burst.startMs) / 1000)),
				spread(group.map((burst) => burst.peak)),
			]);
		}
	}

	text.push(...table(["ctrl", "condition", "bursts", "size", "duration s", "peak level"], rows));
	const sizes = new Map<number, number>();

	for (const burst of bursts) {
		increment(sizes, burst.alarms.length);
	}

	text.push(
		`Burst size histogram: ${[...sizes]
			.sort((a, b) => a[0] - b[0])
			.map(([size, count]) => `${String(size)} alarm(s): ${String(count)}`)
			.join("; ")}.`,
		"",
	);
	text.push("Scale check, B intensity × 100 against A level, for the same stimulus:", "");
	/**
	 * A and B peak distributions for the bursts a stimulus selects.
	 * @param label Stimulus name.
	 * @param pick Whether a burst belongs to the stimulus.
	 */
	const scaleRow = (label: string, pick: (burst: Burst) => boolean): (string | number)[] => [
		label,
		spread(bursts.filter((burst) => burst.ctrl === "A" && pick(burst)).map((burst) => burst.peak)),
		spread(bursts.filter((burst) => burst.ctrl === "B" && pick(burst)).map((burst) => burst.peak)),
	];
	text.push(
		...table(
			["stimulus", "A peak", "B peak (×100)"],
			[
				scaleRow(
					"patrol walking past (tag nearby, calm)",
					(burst) => burst.tags.length > 0 && burst.condition === "calm",
				),
				scaleRow("rain (no tag)", (burst) => burst.tags.length === 0 && burst.condition === "rain"),
				scaleRow(
					"calm, no tag, unexplained single alarm (background)",
					(burst) =>
						burst.explanation === null &&
						burst.alarms.length === 1 &&
						!context.episodes.some(
							(episode) => episode.bursts.length > 1 && episode.bursts.includes(burst),
						),
				),
			],
		),
	);

	return { title: "4. Alarm bursts", text, data: bursts.map(burstData) };
}

/**
 * Weather against alarms: coverage of the weather range, 15-minute timeline per night, burst rates
 * by gust, rain and direction per side, and how weather bursts differ from the rest.
 * @param context Analysis context.
 */
function weatherSection(context: Context): Section {
	const { events, bursts, weather } = context;
	const dryCalm = events.weather.filter((reading) => conditionOf(reading) === "calm");
	const windy = events.weather.filter((reading) => conditionOf(reading) === "wind");
	const wet = events.weather.filter((reading) => reading.rain > 0);
	const text: string[] = [
		`Coverage: ${String(events.weather.length)} readings. Calm minutes: gust ${spread(dryCalm.map((reading) => reading.gust))}. Windy minutes (gust ≥ ${String(WINDY_GUST_KMH)}): ${String(windy.length)}, gust ${spread(windy.map((reading) => reading.gust))}, direction ${spread(windy.map((reading) => reading.dir))}°. Rain minutes (> 0): ${String(wet.length)}, rate ${spread(wet.map((reading) => reading.rain))} mm/h, gust ${spread(wet.map((reading) => reading.gust))}.`,
		"",
		"Windy and rainy spells (consecutive minutes):",
		"",
	];

	for (const night of events.nights) {
		let spell: WeatherReading[] = [];
		const readings = events.weather.filter((reading) => reading.night === night);

		for (const reading of [...readings, undefined]) {
			const active = reading !== undefined && conditionOf(reading) !== "calm";

			if (active) {
				spell.push(reading);
			} else if (spell.length > 0) {
				const first = spell[0];
				const last = spell.at(-1);

				if (first !== undefined && last !== undefined) {
					const inSpell = bursts.filter(
						(burst) =>
							burst.night === night && burst.startMs >= first.gwMs && burst.startMs <= last.gwMs + 60_000,
					);
					text.push(
						`- ${night} ${siteTime(first.gwMs)}–${siteTime(last.gwMs + 60_000)} ${conditionOf(first)}: gust ${String(Math.min(...spell.map((item) => item.gust)))}–${String(Math.max(...spell.map((item) => item.gust)))} km/h, dir ${String(Math.round(meanDirection(spell.map((item) => item.dir))))}° ${compass(meanDirection(spell.map((item) => item.dir)))}, rain max ${String(Math.max(...spell.map((item) => item.rain)))} mm/h; bursts ${SIDES.map((side) => `${side} ${String(inSpell.filter((burst) => burst.side === side).length)}`).join(", ")}`,
					);
				}

				spell = [];
			}
		}
	}

	text.push("");

	for (const night of events.nights) {
		const start = nightStart(night);
		const rows: (string | number)[][] = [];

		for (let from = start; from < start + NIGHT_LENGTH_MS; from += BUCKET_MS) {
			const readings = weather.between(night, from, from + BUCKET_MS);
			const inBucket = bursts.filter(
				(burst) => burst.night === night && burst.startMs >= from && burst.startMs < from + BUCKET_MS,
			);
			const direction = meanDirection(readings.map((reading) => reading.dir));
			rows.push([
				siteTime(from).slice(0, 5),
				round(readings.reduce((sum, reading) => sum + reading.wind, 0) / Math.max(1, readings.length)),
				Math.max(...readings.map((reading) => reading.gust)),
				`${String(Math.round(direction))} ${compass(direction)}`,
				Math.max(...readings.map((reading) => reading.rain)),
				...SIDES.map((side) => inBucket.filter((burst) => burst.side === side).length),
				inBucket.reduce((sum, burst) => sum + burst.alarms.length, 0),
			]);
		}

		text.push(
			`Night ${night}, 15-minute buckets:`,
			"",
			...table(
				[
					"from",
					"wind avg",
					"gust max",
					"dir mean",
					"rain max",
					...SIDES.map((side) => `${side} bursts`),
					"alarms",
				],
				rows,
			),
		);
	}

	/**
	 * Bursts per hour of exposure, per side, for each bin of a weather variable.
	 * @param label Name of the binning, used as column title.
	 * @param pick Bin of a reading.
	 * @param order Bins to print, in order.
	 */
	const rateTable = (label: string, pick: (reading: WeatherReading) => string, order: string[]): string[] => {
		const minutes = new Map<string, number>();

		for (const reading of events.weather) {
			increment(minutes, pick(reading));
		}

		const rows = order.map((bin) => {
			const hoursInBin = (minutes.get(bin) ?? 0) / 60;
			const inBin = bursts.filter(
				(burst) => burst.weather !== undefined && pick(burst.weather) === bin && burst.tags.length === 0,
			);
			/**
			 * Count per hour in this bin, or "-" when the bin has no exposure.
			 * @param count Bursts in the bin.
			 */
			const rate = (count: number): string | number => (hoursInBin === 0 ? "-" : round(count / hoursInBin));

			return [
				bin,
				round(hoursInBin, 2),
				...SIDES.map((side) => rate(inBin.filter((burst) => burst.side === side).length)),
				rate(inBin.length),
				spread(inBin.map((burst) => burst.peak)),
			];
		});

		return [
			`Bursts per hour without a tag nearby, by ${label} (weather at burst start; hours = minutes of readings in the bin / 60):`,
			"",
			...table([label, "hours", ...SIDES.map((side) => `${side}/h`), "all/h", "peak"], rows),
		];
	};
	/**
	 * Gust bin of a dry reading ("wet" when it rains, so rain does not pollute the gust rates).
	 * @param reading Weather reading.
	 */
	const gustBin = (reading: WeatherReading): string => {
		const low = Math.floor(reading.gust / GUST_BIN_KMH) * GUST_BIN_KMH;

		return reading.rain > 0 ? "wet" : `${String(low).padStart(2, "0")}–${String(low + GUST_BIN_KMH - 1)}`;
	};
	const rainLabels = RAIN_BIN_EDGES.map((edge, index) => {
		const next = RAIN_BIN_EDGES[index + 1];

		return next === undefined ? `${String(edge)}+` : `${String(edge)}–${String(next)}`;
	});
	/**
	 * Rain-rate bin of a reading.
	 * @param reading Weather reading.
	 */
	const rainBin = (reading: WeatherReading): string =>
		rainLabels[RAIN_BIN_EDGES.findLastIndex((edge) => reading.rain >= edge)] ?? "?";
	/**
	 * Compass sector of a windy reading, or "not windy".
	 * @param reading Weather reading.
	 */
	const windyDirection = (reading: WeatherReading): string =>
		conditionOf(reading) === "wind" ? compass(reading.dir) : "not windy";
	text.push(
		...rateTable(
			"gust km/h, dry minutes",
			gustBin,
			[...new Set(events.weather.map(gustBin))].filter((bin) => bin !== "wet").sort(),
		),
	);
	text.push(...rateTable("rain mm/h", rainBin, rainLabels));
	text.push(...rateTable(`direction when windy`, windyDirection, ["SW", "W", "NW", "N", "not windy"]));
	text.push(
		"Weather bursts against the rest (no tag nearby): size, peak, and other zones alarming within ±60 s:",
		"",
	);
	text.push(
		...table(
			["condition", "side", "bursts", "size", "peak", "simultaneous zones"],
			(["calm", "wind", "rain"] as const).flatMap((condition) =>
				SIDES.map((side) => {
					const group = bursts.filter(
						(burst) => burst.condition === condition && burst.side === side && burst.tags.length === 0,
					);

					return [
						condition,
						side,
						group.length,
						spread(group.map((burst) => burst.alarms.length)),
						spread(group.map((burst) => burst.peak)),
						spread(group.map((burst) => burst.simultaneousZones.length)),
					];
				}),
			),
		),
	);
	const windNorth = bursts.filter(
		(burst) => burst.condition === "wind" && burst.side === "north" && burst.tags.length === 0,
	);
	const waves = new Map<number, number>();

	for (const burst of windNorth) {
		increment(waves, Math.round(burst.startMs / 1000) % 60);
	}

	const northZones = [...context.zones.values()].filter((zone) => zone.side === "north").length;
	text.push(
		`Wind bursts on the north side: ${String(windNorth.length)}; alarms per north zone per windy hour: ${String(round(windNorth.reduce((sum, burst) => sum + burst.alarms.length, 0) / northZones / Math.max(1, windy.length / 60)))}.`,
		"",
	);
	const strongest = bursts
		.filter((burst) => burst.condition !== "calm" && burst.tags.length === 0)
		.sort((a, b) => b.peak - a.peak)
		.slice(0, 8);
	text.push(
		"Highest-peak bursts in wind or rain with no tag nearby:",
		"",
		...table(BURST_COLUMNS, strongest.map(burstRow)),
	);
	text.push(
		`Weather baseline per zone (peak at quantile ${String(WEATHER_BASELINE_QUANTILE)} of wind/rain bursts with no tag nearby; side used when the zone has < ${String(WEATHER_BASELINE_MIN_BURSTS)}):`,
		"",
	);
	text.push(
		...table(
			["zone", "baseline", "n", "from"],
			[...context.baselines].map(([zone, baseline]) => [
				zoneName(zone),
				baseline.level,
				baseline.n,
				baseline.source,
			]),
		),
	);

	return {
		title: "5. Weather link",
		text,
		data: Object.fromEntries([...context.baselines].map(([zone, baseline]) => [zoneName(zone), baseline])),
	};
}

/**
 * Describes a walk: zones covered, share of clockwise steps, and a short path.
 * @param walk One walk.
 */
function describeRound(walk: Round): { zones: number; clockwise: number; path: string } {
	const zones = new Set(walk.segments.map((segment) => segment.zone)).size;
	const steps = walk.segments
		.slice(1)
		.map(
			(segment, index) => (segment.zone - (walk.segments[index]?.zone ?? segment.zone) + ZONE_COUNT) % ZONE_COUNT,
		);
	const forward = steps.filter((step) => step > 0 && step <= ZONE_COUNT / 2).length;
	const first = walk.segments[0];
	const last = walk.segments.at(-1);
	const path =
		walk.segments.length <= 8
			? walk.segments
					.map((segment) => `${zoneName(segment.zone)} ${siteTime(segment.fromMs).slice(0, 5)}`)
					.join(" → ")
			: `${zoneName(first?.zone ?? 0)} → … → ${zoneName(last?.zone ?? 0)}`;

	return { zones, clockwise: steps.length === 0 ? Number.NaN : forward / steps.length, path };
}

/**
 * Patrol reconstruction: every walk, the scheduled-departure check, stationary tags, one tag in
 * two places, crews per night, and the bursts a nearby tag explains.
 * @param context Analysis context.
 */
function patrolSection(context: Context): Section {
	const { events, rounds, bursts } = context;
	const text: string[] = [
		`Tag pings ${String(events.pings.length)}; walks (pings split at gaps > ${String(ROUND_SPLIT_MS / 60_000)} min): ${String(rounds.length)}.`,
		"",
	];
	text.push(
		...table(
			["night", "tag", "start", "end", "min", "pings", "zones", "clockwise share", "RSSI", "path"],
			rounds.map((walk) => {
				const description = describeRound(walk);
				const pings = events.pings.filter(
					(ping) =>
						ping.night === walk.night &&
						ping.tag === walk.tag &&
						ping.gwMs >= walk.startMs &&
						ping.gwMs <= walk.endMs,
				);

				return [
					walk.night,
					walk.tag,
					siteTime(walk.startMs),
					siteTime(walk.endMs),
					round((walk.endMs - walk.startMs) / 60_000),
					pings.length,
					description.zones,
					round(description.clockwise, 2),
					`${String(Math.min(...pings.map((ping) => ping.rssi)))}..${String(Math.max(...pings.map((ping) => ping.rssi)))}`,
					description.path,
				];
			}),
		),
	);
	const pingGaps = new Map<string, Ping[]>();

	for (const ping of events.pings) {
		listFor(pingGaps, `${ping.night}|${ping.tag}|${String(ping.zone)}`).push(ping);
	}

	const sameReaderGaps = [...pingGaps.values()].flatMap(gapsSeconds).filter((gap) => gap < ROUND_SPLIT_MS / 1000);
	text.push(
		`Ping interval for one tag at one reader: ${spread(sameReaderGaps)} s. Time per zone in a 32-zone walk: ${spread(rounds.filter((walk) => walk.segments.length >= ZONE_COUNT).flatMap((walk) => walk.segments.map((segment) => (segment.toMs - segment.fromMs) / 1000)))} s.`,
		"",
	);
	text.push("Scheduled departures (a guard walk starting within ±15 min of the time):", "");
	const scheduleRows: (string | number)[][] = [];

	for (const night of events.nights) {
		for (const departure of PATROL_DEPARTURES) {
			const due = Date.parse(`${departure < "12:00" ? nextDay(night) : night}T${departure}:00+05:30`);
			const matched = rounds.filter(
				(walk) =>
					walk.night === night &&
					walk.tag.startsWith("G-") &&
					Math.abs(walk.startMs - due) <= PATROL_TOLERANCE_MS,
			);
			scheduleRows.push([
				night,
				departure,
				matched.length === 0 ? "NONE" : matched.map((walk) => walk.tag).join(", "),
				matched.map((walk) => `${String(round((walk.startMs - due) / 1000))} s`).join(", ") || "-",
				matched
					.map(
						(walk) =>
							`${zoneName(walk.segments[0]?.zone ?? 0)}→${zoneName(walk.segments.at(-1)?.zone ?? 0)}`,
					)
					.join(", ") || "-",
				matched.map((walk) => round((walk.endMs - walk.startMs) / 60_000)).join(", ") || "-",
			]);
		}
	}

	text.push(
		...table(["night", "due", "tags", "first ping after due", "first→last zone", "duration min"], scheduleRows),
	);
	const unscheduled = rounds.filter(
		(walk) =>
			!PATROL_DEPARTURES.some(
				(departure) =>
					Math.abs(
						walk.startMs -
							Date.parse(
								`${departure < "12:00" ? nextDay(walk.night) : walk.night}T${departure}:00+05:30`,
							),
					) <= PATROL_TOLERANCE_MS,
			),
	);
	text.push(`Walks outside the schedule: ${String(unscheduled.length)}.`, "");
	text.push(
		...unscheduled.map((walk) => {
			const logged = context.register.filter(
				(entry) =>
					entry.night === walk.night &&
					entry.atMs >= walk.startMs - REGISTER_WINDOW_MS &&
					entry.atMs <= walk.endMs + REGISTER_WINDOW_MS &&
					walk.segments.some((segment) => entry.zones.includes(segment.zone)),
			);

			return `- ${walk.night} ${walk.tag} ${siteTime(walk.startMs)}–${siteTime(walk.endMs)} ${describeRound(walk).path}; register: ${logged.length === 0 ? "NOT LOGGED" : logged.map((entry) => `${entry.date} ${entry.time} ${entry.scope} "${entry.text}"`).join("; ")}`;
		}),
		"",
	);
	const stationary = rounds.flatMap((walk) =>
		walk.segments
			.filter((segment) => segment.toMs - segment.fromMs >= STATIONARY_MS)
			.map(
				(segment) =>
					`- ${walk.night} ${segment.tag} at ${zoneName(segment.zone)} ${siteTime(segment.fromMs)}–${siteTime(segment.toMs)}`,
			),
	);
	text.push(
		`Tags at one reader for ≥ ${String(STATIONARY_MS / 60_000)} min: ${String(stationary.length)}.`,
		"",
		...stationary,
		"",
	);
	const twoPlaces: string[] = [];
	const byTag = new Map<string, Ping[]>();

	for (const ping of events.pings) {
		listFor(byTag, `${ping.night}|${ping.tag}`).push(ping);
	}

	for (const pings of byTag.values()) {
		pings.forEach((ping, index) => {
			for (const later of pings.slice(index + 1)) {
				if (later.gwMs - ping.gwMs > TWO_PLACES_MS) {
					break;
				}

				if (zoneDistance(ping.zone, later.zone) >= TWO_PLACES_ZONES) {
					twoPlaces.push(
						`- ${ping.night} ${ping.tag}: ${zoneName(ping.zone)} ${siteTime(ping.gwMs)} (${ping.id}) and ${zoneName(later.zone)} ${siteTime(later.gwMs)} (${later.id})`,
					);
				}
			}
		});
	}

	text.push(
		`One tag at readers ≥ ${String(TWO_PLACES_ZONES)} zones apart within ${String(TWO_PLACES_MS / 1000)} s: ${String(twoPlaces.length)}.`,
		"",
		...twoPlaces,
		"",
	);
	text.push(
		`Tags seen per night: ${events.nights.map((night) => `${night.slice(5)} ${[...new Set(events.pings.filter((ping) => ping.night === night).map((ping) => ping.tag))].sort().join("+")}`).join("; ")}. Never seen: ${KNOWN_TAGS.filter((tag) => !events.pings.some((ping) => ping.tag === tag)).join(", ") || "none"}.`,
		"",
	);
	const near = bursts.filter((burst) => burst.tags.length > 0);
	const far = bursts.filter((burst) => burst.tags.length === 0);
	const guardWalks = rounds.filter((walk) => walk.segments.length >= ZONE_COUNT);
	const perWalk = guardWalks.map(
		(walk) =>
			near.filter(
				(burst) =>
					burst.night === walk.night &&
					burst.startMs >= walk.startMs - TAG_WINDOW_MS &&
					burst.startMs <= walk.endMs + TAG_WINDOW_MS &&
					burst.tags.some((ping) => ping.tag === walk.tag),
			).length,
	);
	text.push(
		`Bursts with a tag ping at the same or a neighbouring reader within ±${String(TAG_WINDOW_MS / 1000)} s: ${String(near.length)} of ${String(bursts.length)} (${String(round((100 * near.length) / Math.max(1, bursts.length)))} %); in calm ${String(near.filter((burst) => burst.condition === "calm").length)}, wind ${String(near.filter((burst) => burst.condition === "wind").length)}, rain ${String(near.filter((burst) => burst.condition === "rain").length)}. Bursts near one guard's tag during one 32-zone walk: ${spread(perWalk)}.`,
		"",
	);
	text.push(
		...table(
			["group", "bursts", "peak level", "size", "best RSSI of the tags nearby", "distance to tag zone"],
			[
				[
					"tag nearby",
					near.length,
					spread(near.map((burst) => burst.peak)),
					spread(near.map((burst) => burst.alarms.length)),
					spread(near.map((burst) => Math.max(...burst.tags.map((ping) => ping.rssi)))),
					spread(
						near.map((burst) => Math.min(...burst.tags.map((ping) => zoneDistance(ping.zone, burst.zone)))),
					),
				],
				[
					"tag nearby, calm",
					near.filter((burst) => burst.condition === "calm").length,
					spread(near.filter((burst) => burst.condition === "calm").map((burst) => burst.peak)),
					spread(near.filter((burst) => burst.condition === "calm").map((burst) => burst.alarms.length)),
					"-",
					"-",
				],
				[
					"no tag, calm",
					far.filter((burst) => burst.condition === "calm").length,
					spread(far.filter((burst) => burst.condition === "calm").map((burst) => burst.peak)),
					spread(far.filter((burst) => burst.condition === "calm").map((burst) => burst.alarms.length)),
					"-",
					"-",
				],
			],
		),
	);
	text.push(`All tag pings: RSSI ${spread(events.pings.map((ping) => ping.rssi))} dBm.`, "");

	return {
		title: "6. Patrol link",
		text,
		data: rounds.map((walk) => ({
			night: walk.night,
			tag: walk.tag,
			start: siteTime(walk.startMs),
			end: siteTime(walk.endMs),
			segments: walk.segments.map((segment) => ({
				zone: zoneName(segment.zone),
				from: siteTime(segment.fromMs),
				to: siteTime(segment.toMs),
				count: segment.count,
				maxRssi: segment.maxRssi,
			})),
		})),
	};
}

/**
 * Register reconciliation: for every entry, the weather, bursts, walks and state changes in its
 * window and scope, the bursts attributed to it with their signature, how they compare with the
 * other bursts on that side, and the first tag at the zone afterwards.
 * @param context Analysis context.
 */
function registerSection(context: Context): Section {
	const { events, bursts, rounds, changes, weather } = context;
	const text: string[] = [
		`Night = the file the entry belongs to (entries before noon belong to the previous evening's night). Window shown: ±${String(REGISTER_WINDOW_MS / 60_000)} min, or the whole night when the entry time is outside the recording (a later discovery). Zone entries cover the zone ±${String(REGISTER_NEIGHBOUR_ZONES)}.`,
		"",
	];
	const data: Record<string, unknown>[] = [];

	for (const entry of context.register) {
		const start = nightStart(entry.night);
		const [fromMs, toMs] = entry.inWindow
			? [entry.atMs - REGISTER_WINDOW_MS, entry.atMs + REGISTER_WINDOW_MS]
			: [start, start + NIGHT_LENGTH_MS];
		const scope = entry.zoneSpecific
			? [...context.zones.keys()].filter(
					(zone) => zoneDistance(zone, entry.zones[0] ?? 0) <= REGISTER_NEIGHBOUR_ZONES,
				)
			: entry.zones;
		const readings = weather.between(entry.night, fromMs, toMs);
		const inScope = bursts.filter(
			(burst) =>
				burst.night === entry.night &&
				burst.startMs >= fromMs &&
				burst.startMs <= toMs &&
				scope.includes(burst.zone),
		);
		const attributed = bursts.filter((burst) => burst.register.includes(entry));
		const walks = rounds.filter(
			(walk) =>
				walk.night === entry.night &&
				walk.endMs >= fromMs &&
				walk.startMs <= toMs &&
				walk.segments.some((segment) => scope.includes(segment.zone)),
		);
		const stateChangesInScope = changes.filter(
			(change) =>
				change.night === entry.night &&
				scope.includes(change.zone) &&
				change.atMs >= fromMs - REGISTER_WINDOW_MS &&
				change.atMs <= toMs,
		);
		text.push(`### ${entry.date} ${entry.time} ${entry.scope}: "${entry.text}"`, "");
		text.push(
			`- Night ${entry.night}; window ${siteTime(fromMs, true)} – ${siteTime(toMs, true)}; zones ${scope.length === ZONE_COUNT ? "all" : scope.map(zoneName).join(",")}.`,
			`- Weather in window: gust ${String(Math.min(...readings.map((reading) => reading.gust)))}–${String(Math.max(...readings.map((reading) => reading.gust)))} km/h, direction ${String(Math.round(meanDirection(readings.map((reading) => reading.dir))))}°, rain max ${String(Math.max(...readings.map((reading) => reading.rain)))} mm/h.`,
			`- Bursts in window and zones: ${String(inScope.length)} (calm ${String(inScope.filter((burst) => burst.condition === "calm").length)}, wind ${String(inScope.filter((burst) => burst.condition === "wind").length)}, rain ${String(inScope.filter((burst) => burst.condition === "rain").length)}; tag nearby ${String(inScope.filter((burst) => burst.tags.length > 0).length)}); peak ${spread(inScope.map((burst) => burst.peak))}; size ${spread(inScope.map((burst) => burst.alarms.length))}.`,
			`- Tag walks touching these zones in window: ${walks.length === 0 ? "none" : walks.map((walk) => `${walk.tag} ${siteTime(walk.startMs)}–${siteTime(walk.endMs)}`).join(", ")}.`,
			`- Zone-state changes: ${stateChangesInScope.length === 0 ? "none" : stateChangesInScope.map((change) => `${zoneName(change.zone)} ${change.from}→${change.to} at ${siteTime(change.atMs)}${change.untilMs === null ? "" : ` until ${siteTime(change.untilMs)}`} (${change.id})`).join("; ")}.`,
		);

		if (entry.zoneSpecific) {
			const alarms = attributed.flatMap((burst) => burst.alarms).sort((a, b) => a.gwMs - b.gwMs);
			const first = alarms[0];
			const last = alarms.at(-1);
			text.push(
				`- Bursts attributed to this entry: ${String(attributed.length)}${entry.inWindow ? ` (zone ±${String(REGISTER_NEIGHBOUR_ZONES)}, ±${String(REGISTER_MATCH_MS / 60_000)} min)` : " (most likely burst of the night on the zone: no tag nearby, most alarms, highest peak)"}.`,
			);

			if (first !== undefined && last !== undefined) {
				const zone = entry.zones[0] ?? 0;
				const strongest = [...attributed].sort(
					(a, b) => b.alarms.length * b.peak - a.alarms.length * a.peak,
				)[0];
				const anchorMs = strongest?.startMs ?? first.gwMs;
				const sameSide = bursts.filter(
					(burst) =>
						burst.night === entry.night &&
						burst.side === context.zones.get(zone)?.side &&
						burst !== strongest &&
						Math.abs(burst.startMs - anchorMs) <= REGISTER_MATCH_MS,
				);
				const after = events.pings.find(
					(ping) => ping.night === entry.night && ping.zone === zone && ping.gwMs > last.gwMs,
				);
				const calmAttributed = attributed.filter((burst) => burst.condition === "calm");
				text.push(
					`- Attributed activity: ${siteTime(first.gwMs)}–${siteTime(last.gwMs)} (controller ${first.ctrl} clock shows ${siteTime(first.srcMs)}), ${String(alarms.length)} alarms on ${[...new Set(alarms.map((alarm) => zoneName(alarm.zone)))].join("→")}; levels ${spread(alarms.map((alarm) => alarm.level))}; gaps between alarms ${spread(gapsSeconds(alarms))} s; register time minus first alarm ${String(round((entry.atMs - first.gwMs) / 60_000))} min, minus last ${String(round((entry.atMs - last.gwMs) / 60_000))} min. Calm bursts among them: ${String(calmAttributed.length)}.`,
					strongest === undefined
						? "- Strongest attributed burst: none."
						: `- Strongest attributed burst (alarms × peak): ${zoneName(strongest.zone)} ${siteTime(strongest.startMs)}–${siteTime(strongest.endMs)}, ${String(strongest.alarms.length)} alarms, levels ${strongest.alarms.map((alarm) => String(alarm.level)).join(" ")} (raw ${strongest.alarms.map((alarm) => String(alarm.raw)).join(" ")}), median gap ${String(round(strongest.medianGapS))} s, ids ${strongest.alarms.map((alarm) => alarm.id).join(" ")}; register time minus its start ${String(round((entry.atMs - strongest.startMs) / 60_000))} min.`,
					`- Every other burst on the same side within ±${String(REGISTER_MATCH_MS / 60_000)} min of the strongest: ${String(sameSide.length)}; size ${spread(sameSide.map((burst) => burst.alarms.length))}; peak ${spread(sameSide.map((burst) => burst.peak))}; gap inside bursts ${spread(sameSide.flatMap((burst) => gapsSeconds(burst.alarms)))} s.`,
					`- First tag at ${zoneName(zone)}'s reader afterwards: ${after === undefined ? "none that night" : `${after.tag} ${siteTime(after.gwMs)} (${String(round((after.gwMs - last.gwMs) / 60_000))} min later, ${after.id})`}.`,
					"",
					...table(
						BURST_COLUMNS,
						[...attributed]
							.sort((a, b) => b.peak * b.alarms.length - a.peak * a.alarms.length)
							.slice(0, 12)
							.sort((a, b) => a.startMs - b.startMs)
							.map(burstRow),
					),
				);
				data.push({
					entry: `${entry.date} ${entry.time} ${entry.scope}`,
					night: entry.night,
					alarms: alarms.map((alarm) => ({
						id: alarm.id,
						zone: zoneName(alarm.zone),
						at: siteTime(alarm.gwMs),
						level: alarm.level,
						raw: alarm.raw,
					})),
				});
			}

			if (entry.zones[0] !== undefined && !entry.inWindow) {
				const zone = entry.zones[0];
				const allNight = events.alarms.filter((alarm) => alarm.night === entry.night && alarm.zone === zone);
				text.push(
					`All ${zoneName(zone)} alarms that night (${String(allNight.length)}):`,
					"",
					...table(
						["id", "gw time", "source clock", "raw", "level", "weather", "explained by"],
						allNight.map((alarm) => {
							const burst = bursts.find((item) => item.alarms.includes(alarm));
							const reading = weather.at(alarm.night, alarm.gwMs);

							return [
								alarm.id,
								siteTime(alarm.gwMs),
								siteTime(alarm.srcMs),
								alarm.raw,
								alarm.level,
								reading === undefined
									? "-"
									: `${String(reading.gust)}/${String(reading.dir)}°/${String(reading.rain)}`,
								burst?.explanation ?? "none",
							];
						}),
					),
				);
				const otherNights = bursts.filter((burst) => burst.zone === zone && burst.night !== entry.night);
				text.push(
					`${zoneName(zone)} on the other nights: ${String(otherNights.length)} bursts, size ${spread(otherNights.map((burst) => burst.alarms.length))}, peak ${spread(otherNights.map((burst) => burst.peak))}.`,
					"",
				);
			}
		} else {
			text.push("");
		}
	}

	return { title: "7. Register reconciliation", text, data };
}

/**
 * Unexplained activity: episodes of bursts with no tag nearby, no register entry and not
 * weather-like, with their signature.
 * @param context Analysis context.
 */
function unexplainedSection(context: Context): Section {
	const { bursts, episodes } = context;
	const counts = new Map<string, number>();

	for (const burst of bursts) {
		increment(counts, burst.explanation ?? "unexplained");
	}

	const unexplained = bursts.filter((burst) => burst.explanation === null);
	const notable = episodes.filter((episode) => episode.signature !== "single alarm");
	const singles = episodes.filter((episode) => episode.signature === "single alarm");
	const singleAlarms = singles.flatMap((episode) => episode.alarms);
	/**
	 * Table cells of one episode.
	 * @param episode The episode.
	 */
	const episodeRow = (episode: Episode): (string | number)[] => episodeCells(episode, context.weather);
	const text = [
		`Burst explanations: ${[...counts].map(([key, count]) => `${key} ${String(count)}`).join(", ")} (of ${String(bursts.length)}). Weather-like = wind or rain, ≤ ${String(WEATHER_MAX_SIZE)} alarms and peak ≤ zone baseline + ${String(WEATHER_MARGIN)}.`,
		"",
		`Unexplained bursts ${String(unexplained.length)} form ${String(episodes.length)} episodes (chained when the next burst starts ≤ ${String(EPISODE_GAP_MS / 1000)} s after the previous ends, on a zone ±${String(EPISODE_NEIGHBOUR_ZONES)}): ${[...new Set(episodes.map((episode) => episode.signature))].map((signature) => `${signature} ${String(episodes.filter((episode) => episode.signature === signature).length)}`).join(", ")}.`,
		"",
		`Unexplained in calm: ${String(unexplained.filter((burst) => burst.condition === "calm").length)}; in wind/rain (above baseline or > ${String(WEATHER_MAX_SIZE)} alarms): ${String(unexplained.filter((burst) => burst.condition !== "calm").length)}.`,
		"",
		"Episodes other than a single alarm:",
		"",
		...table(EPISODE_COLUMNS, notable.map(episodeRow)),
		`Single-alarm episodes: ${String(singles.length)}; level ${spread(singleAlarms.map((alarm) => alarm.level))}; by side ${SIDES.map((side) => `${side} ${String(singleAlarms.filter((alarm) => context.zones.get(alarm.zone)?.side === side).length)}`).join(", ")}; by controller A ${String(singleAlarms.filter((alarm) => alarm.ctrl === "A").length)}, B ${String(singleAlarms.filter((alarm) => alarm.ctrl === "B").length)}; per night ${context.events.nights.map((night) => `${night.slice(5)} ${String(singles.filter((episode) => episode.night === night).length)}`).join(", ")}.`,
		"",
		"Every single-alarm episode:",
		"",
		...table(EPISODE_COLUMNS, singles.map(episodeRow)),
	];

	return {
		title: "8. Unexplained activity",
		text,
		data: episodes.map((episode) => ({
			night: episode.night,
			signature: episode.signature,
			alarms: episode.alarms.map((alarm) => ({
				id: alarm.id,
				zone: zoneName(alarm.zone),
				at: siteTime(alarm.gwMs),
				level: alarm.level,
			})),
		})),
	};
}

/**
 * Evidence for candidate decision rules: how many bursts each rule fires on, split by what
 * explains the burst (and by the register entry for register-attributed bursts).
 * @param context Analysis context.
 */
function ruleSection(context: Context): Section {
	const { bursts } = context;
	/**
	 * What explains a burst, naming the register entry for register-attributed bursts.
	 * @param burst The burst.
	 */
	const label = (burst: Burst): string => {
		if (burst.register.length > 0 && burst.tags.length === 0) {
			return burst.register.map((entry) => `register ${entry.scope} ${entry.date.slice(5)}`).join("+");
		}

		return burst.explanation ?? `unexplained ${burst.condition}`;
	};
	const labels = [...new Set(bursts.map(label))].sort();
	const rules: [string, (burst: Burst) => boolean][] = [
		[
			`≥ ${String(RAPID_MIN_ALARMS)} alarms, median gap ≤ ${String(RAPID_MAX_GAP_S)} s`,
			(burst) => burst.alarms.length >= RAPID_MIN_ALARMS && burst.medianGapS <= RAPID_MAX_GAP_S,
		],
		["≥ 3 alarms", (burst) => burst.alarms.length >= 3],
		["peak ≥ 70", (burst) => burst.peak >= 70],
		["peak ≥ 60", (burst) => burst.peak >= 60],
		[
			"calm, no tag, peak ≥ 40",
			(burst) => burst.condition === "calm" && burst.tags.length === 0 && burst.peak >= 40,
		],
		[
			"peak > baseline + margin",
			(burst) =>
				burst.peak > (context.baselines.get(burst.zone)?.level ?? Number.POSITIVE_INFINITY) + WEATHER_MARGIN,
		],
		["all bursts", () => true],
	];
	const text = [
		"Rows: candidate rule. Columns: what explains the bursts it fires on (register-attributed bursts are split by entry).",
		"",
		...table(
			["rule", ...labels],
			rules.map(([name, test]) => [
				name,
				...labels.map((name2) => bursts.filter((burst) => label(burst) === name2 && test(burst)).length),
			]),
		),
		"Peak by explanation:",
		"",
		...table(
			["explained by", "bursts", "peak", "size"],
			labels.map((name) => {
				const group = bursts.filter((burst) => label(burst) === name);

				return [
					name,
					group.length,
					spread(group.map((burst) => burst.peak)),
					spread(group.map((burst) => burst.alarms.length)),
				];
			}),
		),
	];
	const calmEpisodes = buildEpisodes(bursts.filter((burst) => burst.condition === "calm" && burst.tags.length === 0));
	const multi = calmEpisodes.filter((episode) => episode.signature !== "single alarm");
	const singles = calmEpisodes
		.filter((episode) => episode.signature === "single alarm")
		.flatMap((episode) => episode.alarms);
	text.push(
		`Episodes over every calm burst with no tag nearby (register or not): ${String(calmEpisodes.length)}; ${[...new Set(calmEpisodes.map((episode) => episode.signature))].map((signature) => `${signature} ${String(calmEpisodes.filter((episode) => episode.signature === signature).length)}`).join(", ")}. Single-alarm episodes: level ${spread(singles.map((alarm) => alarm.level))}.`,
		"",
		...table(
			EPISODE_COLUMNS,
			multi.map((episode) => episodeCells(episode, context.weather)),
		),
	);

	return { title: "9a. Evidence for decision rules", text, data: null };
}

/**
 * Things a careful engineer would ask the client about: alarms on abnormal zones or during
 * heartbeat gaps, quiet zones, service-gate and no-camera activity, unused tags.
 * @param context Analysis context.
 */
function strangeSection(context: Context): Section {
	const { events, zones, bursts, changes } = context;
	const abnormal = events.alarms.filter((alarm) =>
		changes.some(
			(change) =>
				change.night === alarm.night &&
				change.zone === alarm.zone &&
				!NORMAL_STATES.has(change.to) &&
				alarm.gwMs >= change.atMs &&
				alarm.gwMs < (change.untilMs ?? Number.POSITIVE_INFINITY),
		),
	);
	const perZone = [...zones.values()].map((zone) => ({
		zone,
		alarms: events.alarms.filter((alarm) => alarm.zone === zone.number).length,
	}));
	const quietest = [...perZone].sort((a, b) => a.alarms - b.alarms).slice(0, 3);
	const serviceGate = bursts.filter((burst) => burst.zone === 20 && burst.tags.length === 0);
	const noCamera = [...zones.values()].filter((zone) => zone.camera === null).map((zone) => zone.number);
	const states = new Map<string, number>();

	for (const beat of events.heartbeats) {
		for (const state of beat.states.values()) {
			increment(states, `${beat.ctrl}:${state}`);
		}
	}

	const text = [
		`- Alarms on a zone while its heartbeat state is not normal: ${String(abnormal.length)}${abnormal.length > 0 ? ` (${abnormal.map((alarm) => `${alarm.night} ${zoneName(alarm.zone)} ${siteTime(alarm.gwMs)} ${alarm.id}`).join("; ")})` : ""}.`,
		`- Heartbeat states seen: ${[...states].map(([state, count]) => `${state}×${String(count)}`).join(", ")}. DISABLED never appears.`,
		`- Quietest zones by alarms over all nights: ${quietest.map((entry) => `${zoneName(entry.zone.number)} ${String(entry.alarms)}`).join(", ")}; zones with no alarm at all: ${
			perZone
				.filter((entry) => entry.alarms === 0)
				.map((entry) => zoneName(entry.zone.number))
				.join(", ") || "none"
		}.`,
		`- Service gate zone Z20, bursts with no tag nearby: ${String(serviceGate.length)} (${serviceGate.map((burst) => `${burst.night.slice(5)} ${siteTime(burst.startMs)} ${String(round(burst.peak))} ${burst.condition}`).join("; ")}).`,
		`- Zones without a camera: ${noCamera.map(zoneName).join(", ")}; their unexplained bursts: ${String(bursts.filter((burst) => noCamera.includes(burst.zone) && burst.explanation === null).length)}, all bursts ${String(bursts.filter((burst) => noCamera.includes(burst.zone)).length)}.`,
		`- Bursts whose alarms arrive out of id order (gateway id order ≠ gw_ts order): ${String(bursts.filter((burst) => burst.alarms.some((alarm, index) => index > 0 && alarm.id < (burst.alarms[index - 1]?.id ?? ""))).length)}.`,
		`- A alarms: ts minus gw_ts ${spread(events.alarms.filter((alarm) => alarm.ctrl === "A").map((alarm) => (alarm.srcMs - alarm.gwMs) / 1000))} s; A heartbeats ${spread(events.heartbeats.filter((beat) => beat.ctrl === "A").map((beat) => (beat.srcMs - beat.gwMs) / 1000))} s.`,
		"",
	];

	return { title: "9b. Strange things to ask about", text, data: null };
}

/** Parses the command line, runs every analysis and prints the result. */
async function main(): Promise<void> {
	const { values } = parseArgs({
		options: {
			dir: { type: "string", default: "data/captures" },
			json: { type: "boolean", default: false },
		},
	});
	const zones = await loadSite(values.dir);
	const loaded = await loadEnvelopes(values.dir);
	const census = new Census();

	for (const envelope of loaded.envelopes) {
		census.add(envelope);
	}

	const normaliser = new Normaliser(zones, loaded.nights);
	const events = normaliser.run(loaded.envelopes);

	for (const bad of loaded.malformed) {
		events.oddities.push({
			kind: "malformed line",
			night: bad.night,
			src: "?",
			id: `line ${String(bad.line)}`,
			gwMs: Number.NaN,
			amount: Number.NaN,
			detail: `${bad.reason}: ${bad.excerpt}`,
		});
	}

	const weather = new WeatherIndex(events.weather);
	const bursts = buildBursts(events, zones, weather);
	const register = await loadRegister(values.dir, zones);
	matchRegister(register, bursts);
	const baselines = weatherBaselines(bursts, zones);
	explain(bursts, baselines);
	const context: Context = {
		zones,
		events,
		weather,
		changes: stateChanges(events),
		bursts,
		rounds: buildRounds(events),
		register,
		baselines,
		episodes: buildEpisodes(bursts.filter((burst) => burst.explanation === null)),
	};
	const sections = [
		census.section(events.nights),
		odditySection(context),
		clockSection(context),
		heartbeatSection(context),
		burstSection(context),
		weatherSection(context),
		patrolSection(context),
		registerSection(context),
		unexplainedSection(context),
		ruleSection(context),
		strangeSection(context),
	];

	if (values.json) {
		process.stdout.write(
			`${JSON.stringify(Object.fromEntries(sections.map((section) => [section.title, section.data])))}\n`,
		);

		return;
	}

	process.stdout.write(
		`${sections.map((section) => [`## ${section.title}`, "", ...section.text].join("\n")).join("\n")}\n`,
	);
}

await main();
