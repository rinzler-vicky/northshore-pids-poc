/**
 * The feed after decoding: one vocabulary for both fence controllers, the weather station and
 * the patrol tag readers. Every event carries the gateway's id and receive time, which is the
 * only clock all sources share (controller A's own clock runs minutes slow).
 */

/** Which kind of thing a decoded feed message is. */
export enum FeedEventKind {
	Alarm = "alarm",
	Heartbeat = "heartbeat",
	Weather = "weather",
	PatrolPing = "patrol_ping",
	Unrecognised = "unrecognised",
}

/** Health of one zone as its controller reports it. */
export enum ZoneHealthState {
	Ok = "ok",
	Disabled = "disabled",
	/** Any state the documents do not describe; treated as a fault. */
	Other = "other",
}

/** Fields every decoded event has. */
interface FeedEventBase {
	/** Gateway message id, e.g. `m-0002410`. */
	id: string;
	/** Gateway receive time, epoch milliseconds. */
	at: number;
}

/** Vibration on a zone crossed the controller's sensitivity setting. */
export interface AlarmEvent extends FeedEventBase {
	kind: FeedEventKind.Alarm;
	controller: string;
	/** Zone name, `Z01` to `Z32`. */
	zone: string;
	/** Vibration strength on a common 0 to 100 scale for both controllers. */
	level: number;
}

/** A controller's ten-second report of its own zones. */
export interface HeartbeatEvent extends FeedEventBase {
	kind: FeedEventKind.Heartbeat;
	controller: string;
	/** State per zone name. Zones the controller left out are absent. */
	zones: Map<string, ZoneHealthState>;
	/** The states exactly as sent, for zones whose state is `Other`. */
	rawStates: Map<string, string>;
}

/** One weather station reading. */
export interface WeatherEvent extends FeedEventBase {
	kind: FeedEventKind.Weather;
	windKmh: number;
	gustKmh: number;
	/** Direction the wind comes from, degrees, 0 is north. */
	directionDeg: number;
	rainMmPerHour: number;
}

/** A reader on the fence heard a guard's tag. */
export interface PatrolPingEvent extends FeedEventBase {
	kind: FeedEventKind.PatrolPing;
	/** Tag id: `G-01` to `G-08` guards, `S-01` shift supervisor. */
	tag: string;
	/** Zone the reader stands in. */
	zone: string;
	/** Signal strength in dBm; closer to zero is nearer. */
	rssi: number;
}

/** A message the decoder could not read. It is surfaced, never dropped silently. */
export interface UnrecognisedEvent extends FeedEventBase {
	kind: FeedEventKind.Unrecognised;
	/** The gateway's `src` field, if it had one. */
	source: string;
	/** Why the message could not be decoded. */
	reason: string;
	/** Zone the message seems to concern, when one could still be resolved. */
	zone: string | null;
	/** Whether it looks like an alarm (so the operator should see it rather than a log line). */
	alarmLike: boolean;
	/** The message exactly as received. */
	raw: unknown;
}

/** Any decoded feed message. */
export type FeedEvent = AlarmEvent | HeartbeatEvent | WeatherEvent | PatrolPingEvent | UnrecognisedEvent;
