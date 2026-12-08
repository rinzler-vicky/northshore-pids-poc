import type { AlarmEvent, WeatherEvent } from "@/gateway/FeedEvent";

/** How long alarms are remembered for measuring how widespread the alarming is, in milliseconds. */
const ALARM_RETENTION_MS = 15 * 60 * 1000;

/** How long weather readings are kept, in milliseconds. */
const WEATHER_RETENTION_MS = 30 * 60 * 1000;

/**
 * What the weather and the fence as a whole were doing around an instant. One alarm on a calm
 * night and one alarm among forty across the sea side in a gale are different events; this is
 * where the engine tells them apart.
 */
export class WeatherContext {
	private readings: WeatherEvent[] = [];

	private alarms: AlarmEvent[] = [];

	/**
	 * Records a weather reading.
	 * @param reading A decoded weather reading.
	 */
	public recordWeather(reading: WeatherEvent): void {
		this.readings.push(reading);
		const oldest = reading.at - WEATHER_RETENTION_MS;
		this.readings = this.readings.filter((other) => other.at >= oldest);
	}

	/**
	 * Records a fence alarm, for the site-wide picture.
	 * @param alarm A decoded alarm.
	 */
	public recordAlarm(alarm: AlarmEvent): void {
		this.alarms.push(alarm);
		const oldest = alarm.at - ALARM_RETENTION_MS;

		if ((this.alarms[0]?.at ?? alarm.at) < oldest) {
			this.alarms = this.alarms.filter((other) => other.at >= oldest);
		}
	}

	/** The most recent weather reading, or null before the first. */
	public latest(): WeatherEvent | null {
		return this.readings.at(-1) ?? null;
	}

	/**
	 * The strongest gust reported in a window ending now.
	 * @param now Site instant.
	 * @param windowMs How far back to look.
	 * @returns Gust in km/h, or null when no reading falls in the window.
	 */
	public peakGust(now: number, windowMs: number): number | null {
		const gusts = this.readings.filter((reading) => reading.at >= now - windowMs).map((reading) => reading.gustKmh);

		return gusts.length === 0 ? null : Math.max(...gusts);
	}

	/**
	 * The heaviest rain reported in a window ending now.
	 * @param now Site instant.
	 * @param windowMs How far back to look.
	 * @returns Rain rate in mm/h, or null when no reading falls in the window.
	 */
	public peakRain(now: number, windowMs: number): number | null {
		const rain = this.readings
			.filter((reading) => reading.at >= now - windowMs)
			.map((reading) => reading.rainMmPerHour);

		return rain.length === 0 ? null : Math.max(...rain);
	}

	/**
	 * How many other zones alarmed in a window, leaving out the zones asked about.
	 * @param from Start of the window, site instant.
	 * @param to End of the window, site instant.
	 * @param excluding Zones not to count (the incident's own).
	 */
	public otherZonesAlarming(from: number, to: number, excluding: readonly string[]): number {
		const zones = new Set<string>();

		for (const alarm of this.alarms) {
			if (alarm.at >= from && alarm.at <= to && !excluding.includes(alarm.zone)) {
				zones.add(alarm.zone);
			}
		}

		return zones.size;
	}

	/**
	 * Typical alarm level across the other zones in a window: what "the weather" is producing.
	 * @param from Start of the window, site instant.
	 * @param to End of the window, site instant.
	 * @param excluding Zones not to count (the incident's own).
	 * @returns The median level, or null when no other zone alarmed.
	 */
	public backgroundLevel(from: number, to: number, excluding: readonly string[]): number | null {
		const levels = this.alarms
			.filter((alarm) => alarm.at >= from && alarm.at <= to && !excluding.includes(alarm.zone))
			.map((alarm) => alarm.level)
			.sort((first, second) => first - second);
		const middle = levels[Math.floor(levels.length / 2)];

		return middle ?? null;
	}
}
