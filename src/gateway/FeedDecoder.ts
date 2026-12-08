import { z } from "zod";
import {
	type FeedEvent,
	FeedEventKind,
	type HeartbeatEvent,
	type UnrecognisedEvent,
	ZoneHealthState,
} from "@/gateway/FeedEvent";
import type { SiteMap } from "@/site/SiteMap";

/**
 * Controller B reports vibration as `intensity` from 0 to 1 where controller A (PZ-400 protocol
 * v1.2) reports `level` from 0 to 100. Multiplying by this puts both on A's documented scale.
 */
const CONTROLLER_B_INTENSITY_SCALE = 100;

/** The gateway envelope (integration gateway document, Rev 3). */
const envelopeSchema = z.looseObject({
	id: z.string(),
	gw_ts: z.string(),
	src: z.string(),
	msg: z.unknown(),
});

/** Controller A alarm, as in the PZ-400 protocol v1.2. */
const alarmASchema = z.looseObject({
	ctrl: z.string(),
	type: z.literal("ALARM"),
	zone: z.union([z.number(), z.string()]),
	level: z.number(),
});

/** Controller A heartbeat, as in the PZ-400 protocol v1.2. */
const heartbeatASchema = z.looseObject({
	ctrl: z.string(),
	type: z.literal("HEARTBEAT"),
	zones: z.record(z.string(), z.string()),
});

/** Controller B alarm. Undocumented; shape learned from the recorded nights. */
const alarmBSchema = z.looseObject({
	controller: z.string(),
	event: z.literal("alm"),
	zone_id: z.string(),
	intensity: z.number(),
});

/** Controller B heartbeat. Undocumented; shape learned from the recorded nights. */
const heartbeatBSchema = z.looseObject({
	controller: z.string(),
	event: z.literal("hb"),
	status: z.record(z.string(), z.string()),
});

/** Weather station reading (weather station document, Rev 1). */
const weatherSchema = z.looseObject({
	wind_kmh: z.number(),
	gust_kmh: z.number(),
	dir_deg: z.number(),
	rain_mm_h: z.number(),
});

/** Patrol tag ping (guard patrol tags document, Rev 1). */
const patrolPingSchema = z.looseObject({
	tag: z.string(),
	reader: z.string(),
	rssi: z.number(),
});

/** Loose view of a fence message used only to salvage a zone from one we cannot decode. */
const fenceHintSchema = z.looseObject({
	ctrl: z.string().optional(),
	controller: z.string().optional(),
	zone: z.union([z.number(), z.string()]).optional(),
	zone_id: z.string().optional(),
	type: z.string().optional(),
	event: z.string().optional(),
});

/**
 * Turns raw gateway frames into {@link FeedEvent}s. It is the single boundary where feed data
 * is validated; everything after it trusts the events.
 * Invariant: `decode` never throws on bad input — an unreadable frame becomes an
 * `Unrecognised` event so the operator can be told the feed is saying something we cannot read.
 */
export class FeedDecoder {
	/**
	 * @param site Resolves each controller's own zone reference to a zone name.
	 */
	public constructor(private readonly site: SiteMap) {}

	/**
	 * Decodes one frame.
	 * @param frame The text of one WebSocket message.
	 * @param fallbackAt Receive time to use if the frame carries none, epoch milliseconds.
	 */
	public decode(frame: string, fallbackAt: number): FeedEvent {
		let parsed: unknown;

		try {
			parsed = JSON.parse(frame);
		} catch {
			return this.unrecognised(`frame:${frame.slice(0, 40)}`, fallbackAt, "", "not JSON", frame);
		}

		const envelope = envelopeSchema.safeParse(parsed);

		if (!envelope.success) {
			return this.unrecognised(`frame:${frame.slice(0, 40)}`, fallbackAt, "", "not a gateway envelope", parsed);
		}

		const { id, gw_ts: gatewayTime, src, msg } = envelope.data;
		const parsedAt = Date.parse(gatewayTime);
		const at = Number.isNaN(parsedAt) ? fallbackAt : parsedAt;

		switch (src) {
			case "pids":
				return this.decodeFence(id, at, msg);
			case "weather":
				return this.decodeWeather(id, at, msg);
			case "ble":
				return this.decodePatrolPing(id, at, msg);
			default:
				return this.unrecognised(id, at, src, `unknown source "${src}"`, msg);
		}
	}

	/**
	 * Decodes a fence controller message in either controller's dialect.
	 * @param id Gateway message id.
	 * @param at Gateway receive time.
	 * @param message The controller's message.
	 */
	private decodeFence(id: string, at: number, message: unknown): FeedEvent {
		const alarmA = alarmASchema.safeParse(message);

		if (alarmA.success) {
			return this.alarm(id, at, alarmA.data.ctrl, String(alarmA.data.zone), alarmA.data.level, message);
		}

		const alarmB = alarmBSchema.safeParse(message);

		if (alarmB.success) {
			const level = alarmB.data.intensity * CONTROLLER_B_INTENSITY_SCALE;

			return this.alarm(id, at, alarmB.data.controller, alarmB.data.zone_id, level, message);
		}

		const heartbeatA = heartbeatASchema.safeParse(message);

		if (heartbeatA.success) {
			return this.heartbeat(id, at, heartbeatA.data.ctrl, heartbeatA.data.zones);
		}

		const heartbeatB = heartbeatBSchema.safeParse(message);

		if (heartbeatB.success) {
			return this.heartbeat(id, at, heartbeatB.data.controller, heartbeatB.data.status);
		}

		return this.unrecognised(id, at, "pids", "unknown fence message shape", message);
	}

	/**
	 * Builds an alarm event, or an unrecognised one when the zone reference is not on the site plan.
	 * @param id Gateway message id.
	 * @param at Gateway receive time.
	 * @param controller Controller id from the message.
	 * @param ref The controller's own zone reference.
	 * @param level Vibration strength on the 0 to 100 scale.
	 * @param raw The message as received.
	 */
	private alarm(id: string, at: number, controller: string, ref: string, level: number, raw: unknown): FeedEvent {
		const zone = this.site.zoneByControllerRef(controller, ref);

		if (zone === undefined) {
			const reason = `alarm for zone "${ref}" that controller ${controller} does not monitor on the site plan`;

			return this.unrecognised(id, at, "pids", reason, raw);
		}

		return { kind: FeedEventKind.Alarm, id, at, controller, zone: zone.name, level };
	}

	/**
	 * Builds a heartbeat event; zone references not on the site plan are ignored.
	 * @param id Gateway message id.
	 * @param at Gateway receive time.
	 * @param controller Controller id from the message.
	 * @param states Zone state per controller zone reference, as sent.
	 */
	private heartbeat(id: string, at: number, controller: string, states: Record<string, string>): HeartbeatEvent {
		const zones = new Map<string, ZoneHealthState>();
		const rawStates = new Map<string, string>();

		for (const [ref, state] of Object.entries(states)) {
			const zone = this.site.zoneByControllerRef(controller, ref);

			if (zone === undefined) {
				continue;
			}

			const health = FeedDecoder.zoneHealth(state);
			zones.set(zone.name, health);

			if (health === ZoneHealthState.Other) {
				rawStates.set(zone.name, state);
			}
		}

		return { kind: FeedEventKind.Heartbeat, id, at, controller, zones, rawStates };
	}

	/**
	 * Decodes a weather reading.
	 * @param id Gateway message id.
	 * @param at Gateway receive time.
	 * @param message The weather station's message.
	 */
	private decodeWeather(id: string, at: number, message: unknown): FeedEvent {
		const weather = weatherSchema.safeParse(message);

		if (!weather.success) {
			return this.unrecognised(id, at, "weather", "unknown weather message shape", message);
		}

		return {
			kind: FeedEventKind.Weather,
			id,
			at,
			windKmh: weather.data.wind_kmh,
			gustKmh: weather.data.gust_kmh,
			directionDeg: weather.data.dir_deg,
			rainMmPerHour: weather.data.rain_mm_h,
		};
	}

	/**
	 * Decodes a patrol tag ping.
	 * @param id Gateway message id.
	 * @param at Gateway receive time.
	 * @param message The tag reader's message.
	 */
	private decodePatrolPing(id: string, at: number, message: unknown): FeedEvent {
		const ping = patrolPingSchema.safeParse(message);

		if (!ping.success) {
			return this.unrecognised(id, at, "ble", "unknown patrol tag message shape", message);
		}

		const zone = this.site.zoneByReader(ping.data.reader);

		if (zone === undefined) {
			return this.unrecognised(id, at, "ble", `unknown reader "${ping.data.reader}"`, message);
		}

		return { kind: FeedEventKind.PatrolPing, id, at, tag: ping.data.tag, zone: zone.name, rssi: ping.data.rssi };
	}

	/**
	 * Builds an unrecognised event, salvaging a zone and "looks like an alarm" where possible.
	 * @param id Gateway message id, or a stand-in when the frame had none.
	 * @param at Receive time.
	 * @param source The envelope's `src`, or empty.
	 * @param reason Why decoding failed.
	 * @param raw The message as received.
	 */
	private unrecognised(id: string, at: number, source: string, reason: string, raw: unknown): UnrecognisedEvent {
		const hint = fenceHintSchema.safeParse(raw);
		let zone: string | null = null;
		let alarmLike = false;

		if (hint.success) {
			const controller = hint.data.ctrl ?? hint.data.controller;
			const ref = hint.data.zone_id ?? hint.data.zone;

			if (controller !== undefined && ref !== undefined) {
				zone = this.site.zoneByControllerRef(controller, String(ref))?.name ?? null;
			}

			const label = (hint.data.type ?? hint.data.event ?? "").toLowerCase();
			const looksLikeHeartbeat = label === "heartbeat" || label === "hb";
			alarmLike = source === "pids" && ref !== undefined && !looksLikeHeartbeat;
		}

		return { kind: FeedEventKind.Unrecognised, id, at, source, reason, zone, alarmLike, raw };
	}

	/**
	 * Maps a controller's zone state text to a health state, ignoring letter case.
	 * @param state State as sent, e.g. `OK`, `ok`, `DISABLED`.
	 */
	private static zoneHealth(state: string): ZoneHealthState {
		switch (state.toLowerCase()) {
			case "ok":
				return ZoneHealthState.Ok;
			case "disabled":
				return ZoneHealthState.Disabled;
			default:
				return ZoneHealthState.Other;
		}
	}
}
