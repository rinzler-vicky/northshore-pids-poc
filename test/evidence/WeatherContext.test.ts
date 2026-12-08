import { describe, expect, it } from "vitest";
import { WeatherContext } from "@/evidence/WeatherContext";
import { FeedEventKind } from "@/gateway/FeedEvent";
import { CALM, FEED_DECODER, WINDY, alarmOn, night, weatherFrame } from "@test/fixtures/FeedFixtures";

/** A look-back window long enough to cover the readings in these tests. */
const WINDOW_MS = night(120) - night(0);

/**
 * A weather context holding the given readings and alarms.
 * @param frames Gateway frames of weather readings and alarms, in time order.
 */
function contextOf(...frames: string[]): WeatherContext {
	const context = new WeatherContext();

	for (const frame of frames) {
		const event = FEED_DECODER.decode(frame, night(0));

		if (event.kind === FeedEventKind.Weather) {
			context.recordWeather(event);
		} else if (event.kind === FeedEventKind.Alarm) {
			context.recordAlarm(event);
		} else {
			throw new Error(`Not a weather reading or an alarm: ${frame}`);
		}
	}

	return context;
}

describe("WeatherContext", () => {
	it("has no latest reading before the first", () => {
		expect(new WeatherContext().latest()).toBeNull();
	});

	it("keeps the latest reading", () => {
		const context = contextOf(weatherFrame(night(0), CALM), weatherFrame(night(60), WINDY));

		expect(context.latest()?.gustKmh).toBe(WINDY.gustKmh);
	});

	it("reports the strongest gust and heaviest rain in the window, and null outside it", () => {
		const rainy = { ...CALM, rainMmPerHour: 6 };
		const context = contextOf(weatherFrame(night(0), WINDY), weatherFrame(night(60), rainy));

		expect(context.peakGust(night(60), WINDOW_MS)).toBe(WINDY.gustKmh);
		expect(context.peakRain(night(60), WINDOW_MS)).toBe(rainy.rainMmPerHour);
		expect(context.peakGust(night(1000), WINDOW_MS)).toBeNull();
		expect(context.peakRain(night(1000), WINDOW_MS)).toBeNull();
	});

	it("counts the other zones alarming in a window, once each", () => {
		const context = contextOf(
			alarmOn(night(0), "Z12", 80),
			alarmOn(night(1), "Z10", 40),
			alarmOn(night(2), "Z10", 45),
			alarmOn(night(3), "Z14", 35),
			alarmOn(night(500), "Z15", 35),
		);

		expect(context.otherZonesAlarming(night(0), night(10), ["Z12"])).toBe(2);
		expect(context.otherZonesAlarming(night(0), night(10), ["Z12", "Z10"])).toBe(1);
	});

	it("gives the median level of the other zones as the background", () => {
		const context = contextOf(
			alarmOn(night(0), "Z12", 90),
			alarmOn(night(1), "Z10", 30),
			alarmOn(night(2), "Z11", 50),
			alarmOn(night(3), "Z13", 40),
		);

		expect(context.backgroundLevel(night(0), night(10), ["Z12"])).toBe(40);
		expect(context.backgroundLevel(night(0), night(10), ["Z10", "Z11", "Z12", "Z13"])).toBeNull();
	});
});
