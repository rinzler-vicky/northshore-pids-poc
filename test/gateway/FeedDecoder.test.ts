import { describe, expect, it } from "vitest";
import { FeedEventKind, ZoneHealthState } from "@/gateway/FeedEvent";
import {
	CALM,
	CONTROLLER_A_CLOCK_LAG_MS,
	CONTROLLER_B_SCALE,
	decodeAs,
	FEED_DECODER,
	GUARD_TAGS,
	alarmA,
	alarmB,
	blePing,
	gatewayFrame,
	gatewayTime,
	heartbeatA,
	heartbeatB,
	night,
	weatherFrame,
} from "@test/fixtures/FeedFixtures";

/** Receive time the decoder falls back on when a frame carries none. */
const FALLBACK_AT = night(-1);

/** The instant most frames in this file are stamped with. */
const AT = night(0);

/**
 * Decodes a frame with {@link FALLBACK_AT} as the fallback receive time.
 * @param frame A gateway frame.
 */
function decode(frame: string): ReturnType<typeof FEED_DECODER.decode> {
	return FEED_DECODER.decode(frame, FALLBACK_AT);
}

describe("FeedDecoder", () => {
	it("decodes a controller A alarm onto the zone name and the 0–100 scale", () => {
		const event = decodeAs(FeedEventKind.Alarm, alarmA(AT, 12, 74));

		expect(event).toMatchObject({ controller: "A", zone: "Z12", level: 74, at: AT });
	});

	it("decodes a controller B alarm onto the same zone names and the same 0–100 scale", () => {
		const event = decodeAs(FeedEventKind.Alarm, alarmB(AT, "E-06", 0.8));

		expect(event).toMatchObject({ controller: "B", zone: "Z24", at: AT });
		expect(event.level).toBeCloseTo(0.8 * CONTROLLER_B_SCALE);
	});

	it("puts the same vibration from either controller at the same level", () => {
		const fromA = decodeAs(FeedEventKind.Alarm, alarmA(AT, 12, 85));
		const fromB = decodeAs(FeedEventKind.Alarm, alarmB(AT, "E-06", 0.85));

		expect(fromB.level).toBeCloseTo(fromA.level);
	});

	it("times every event by the gateway, not by controller A's slow clock", () => {
		const event = decodeAs(FeedEventKind.Alarm, alarmA(AT, 3, 50));

		expect(event.at).toBe(AT);
		expect(event.at).not.toBe(AT - CONTROLLER_A_CLOCK_LAG_MS);
	});

	it("keeps the gateway's message id", () => {
		const frame = gatewayFrame("pids", AT, { ctrl: "A", type: "ALARM", zone: 1, level: 40 }, "m-0099999");
		const event = decodeAs(FeedEventKind.Alarm, frame);

		expect(event.id).toBe("m-0099999");
	});

	it("decodes controller A heartbeats, reading states in any letter case", () => {
		const event = decodeAs(FeedEventKind.Heartbeat, heartbeatA(AT, { "3": "DISABLED", "5": "ok", "7": "CUT" }));

		expect(event.zones.get("Z01")).toBe(ZoneHealthState.Ok);
		expect(event.zones.get("Z03")).toBe(ZoneHealthState.Disabled);
		expect(event.zones.get("Z05")).toBe(ZoneHealthState.Ok);
		expect(event.zones.get("Z07")).toBe(ZoneHealthState.Other);
		expect(event.rawStates).toEqual(new Map([["Z07", "CUT"]]));
		expect(event.zones.size).toBe(24);
	});

	it("decodes controller B heartbeats onto zones Z19 to Z26", () => {
		const event = decodeAs(FeedEventKind.Heartbeat, heartbeatB(AT, { "E-03": "fault" }));

		expect([...event.zones.keys()]).toEqual(["Z19", "Z20", "Z21", "Z22", "Z23", "Z24", "Z25", "Z26"]);
		expect(event.zones.get("Z21")).toBe(ZoneHealthState.Other);
		expect(event.rawStates.get("Z21")).toBe("fault");
	});

	it("leaves out heartbeat zones that are not on the site plan", () => {
		const frame = gatewayFrame("pids", AT, { ctrl: "A", type: "HEARTBEAT", zones: { "1": "OK", "99": "OK" } });
		const event = decodeAs(FeedEventKind.Heartbeat, frame);

		expect([...event.zones.keys()]).toEqual(["Z01"]);
	});

	it("decodes weather readings", () => {
		const event = decodeAs(FeedEventKind.Weather, weatherFrame(AT, CALM));

		expect(event).toMatchObject({
			windKmh: CALM.windKmh,
			gustKmh: CALM.gustKmh,
			directionDeg: CALM.directionDeg,
			rainMmPerHour: CALM.rainMmPerHour,
		});
	});

	it("decodes patrol pings onto the zone of the reader", () => {
		const event = decodeAs(FeedEventKind.PatrolPing, blePing(AT, GUARD_TAGS[0], "Z29", -70));

		expect(event).toMatchObject({ tag: GUARD_TAGS[0], zone: "Z29", rssi: -70 });
	});

	it("reports a ping from an unknown reader as unrecognised", () => {
		const frame = gatewayFrame("ble", AT, { tag: GUARD_TAGS[0], reader: "R-77", rssi: -70 });
		const event = decodeAs(FeedEventKind.Unrecognised, frame);

		expect(event).toMatchObject({ source: "ble", alarmLike: false, zone: null });
	});

	it("reports an unknown source as unrecognised and not alarm-like", () => {
		const event = decodeAs(FeedEventKind.Unrecognised, gatewayFrame("cctv", AT, { zone: 12 }));

		expect(event).toMatchObject({ source: "cctv", alarmLike: false, at: AT });
		expect(event.reason).toContain("cctv");
	});

	it("reports malformed JSON as unrecognised at the fallback time", () => {
		const event = decode('{"id": "m-1", "gw_ts": ');

		expect(event).toMatchObject({
			kind: FeedEventKind.Unrecognised,
			reason: "not JSON",
			at: FALLBACK_AT,
			alarmLike: false,
			zone: null,
		});
	});

	it("reports JSON that is not a gateway envelope as unrecognised", () => {
		const event = decodeAs(FeedEventKind.Unrecognised, JSON.stringify({ hello: "world" }));

		expect(event.reason).toBe("not a gateway envelope");
	});

	it("falls back on the receive time when gw_ts is not a timestamp", () => {
		const frame = JSON.stringify({ id: "m-1", gw_ts: "yesterday", src: "weather", msg: {} });
		const event = decode(frame);

		expect(event.at).toBe(FALLBACK_AT);
	});

	it("reports an alarm for a zone the controller does not own as unrecognised but alarm-like", () => {
		const fromA = decodeAs(FeedEventKind.Unrecognised, alarmA(AT, 20, 80));
		const fromB = decodeAs(FeedEventKind.Unrecognised, alarmB(AT, "E-12", 0.8));

		expect(fromA).toMatchObject({ source: "pids", alarmLike: true, zone: null });
		expect(fromB).toMatchObject({ source: "pids", alarmLike: true, zone: null });
		expect(fromA.reason).toContain("does not monitor");
	});

	it("salvages the zone of an unreadable alarm on a known zone", () => {
		const frame = gatewayFrame("pids", AT, { ctrl: "A", type: "ALARM", zone: 12, level: "high" });
		const event = decodeAs(FeedEventKind.Unrecognised, frame);

		expect(event).toMatchObject({ zone: "Z12", alarmLike: true, source: "pids" });
	});

	it("does not call an unreadable heartbeat alarm-like", () => {
		const frame = gatewayFrame("pids", AT, { controller: "B", event: "hb", zone_id: "E-01" });
		const event = decodeAs(FeedEventKind.Unrecognised, frame);

		expect(event).toMatchObject({ zone: "Z19", alarmLike: false });
	});

	it("tolerates unknown extra fields in the envelope and the message", () => {
		const msg = { ctrl: "A", type: "ALARM", zone: 12, level: 74, fw: "1.2.9", seq: 77 };
		const frame = JSON.stringify({ id: "m-2", gw_ts: gatewayTime(AT), src: "pids", msg, hop: 2 });
		const event = decodeAs(FeedEventKind.Alarm, frame);

		expect(event.zone).toBe("Z12");
	});

	it.each([
		"",
		"null",
		"42",
		"[]",
		'"text"',
		JSON.stringify({ id: 7, gw_ts: 1, src: null, msg: null }),
		gatewayFrame("pids", AT, null),
		gatewayFrame("pids", AT, "ALARM 12"),
		gatewayFrame("pids", AT, [1, 2]),
		gatewayFrame("pids", AT, { zone: { x: 1 } }),
		gatewayFrame("pids", AT, { ctrl: "A", type: "ALARM", zone: 12, level: null }),
		gatewayFrame("weather", AT, { wind_kmh: "x" }),
		gatewayFrame("ble", AT, { tag: 5 }),
	])("never throws, whatever the frame (%s)", (frame) => {
		const event = decode(frame);

		expect(event.kind).toBe(FeedEventKind.Unrecognised);
	});
});
