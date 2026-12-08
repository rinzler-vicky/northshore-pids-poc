import { SiteTime } from "@/clock/SiteTime";
import type { AnimalSightings } from "@/evidence/AnimalSightings";
import type { PatrolTracker } from "@/evidence/PatrolTracker";
import type { WeatherContext } from "@/evidence/WeatherContext";
import type { ZoneHealth } from "@/evidence/ZoneHealth";
import { ZoneHealthState } from "@/gateway/FeedEvent";
import { type AlarmCase, CameraProgress, CameraVerdict } from "@/incidents/AlarmCase";
import { Cause, Classification } from "@/incidents/Classification";
import type { CameraEvidence } from "@/incidents/Incident";
import type { Rules } from "@/incidents/Rules";

/** The engine's judgement of a case at one moment. */
export interface Judgement {
	classification: Classification;
	cause: Cause;
	/** One line for the operator and the sink. */
	summary: string;
	/** The reasons, in plain language, strongest first. */
	evidence: string[];
	/** The camera reading the judgement rests on, if any. */
	camera: CameraEvidence | null;
	/** Path of that reading's still on the camera host, if any. */
	stillPath: string | null;
}

/**
 * Decides what a case is from the evidence gathered so far. The order of the rules is the
 * policy: proof of a person first, then the attack pattern, then the innocent explanations
 * (a guard, an animal, the weather), and only what nothing explains goes to the operator as
 * a review. Weather never rules a person out — it only explains weak, scattered alarms.
 */
export class Classifier {
	/**
	 * @param rules Thresholds.
	 * @param weather What the weather and the rest of the fence were doing.
	 * @param patrols Where guard tags were heard.
	 * @param health Which zones are disabled or faulty.
	 * @param animals Where a camera has confirmed animals; the classifier adds to it.
	 */
	public constructor(
		private readonly rules: Rules,
		private readonly weather: WeatherContext,
		private readonly patrols: PatrolTracker,
		private readonly health: ZoneHealth,
		private readonly animals: AnimalSightings,
	) {}

	/**
	 * Judges a case.
	 * @param alarmCase The case with its alarms and camera readings.
	 * @returns A judgement, or null while it is right to keep gathering evidence.
	 */
	public judge(alarmCase: AlarmCase): Judgement | null {
		const verdict = alarmCase.cameraVerdict(this.rules);
		const attack = alarmCase.hasAttackSignature(this.rules);
		const facts = this.facts(alarmCase);
		const cameraSettled =
			alarmCase.cameraProgress === CameraProgress.Done ||
			alarmCase.cameraProgress === CameraProgress.Unavailable ||
			alarmCase.cameraProgress === CameraProgress.NotRequested;

		// A guard on patrol is a person, and the camera will say so. A tag at the zone explains
		// both the alarm and the person, unless the fence shows the attack pattern (handled below).
		if (facts.patrolLine !== null && !attack && !facts.disabled) {
			const reading = alarmCase.bestReading("person");

			return {
				classification: Classification.Nuisance,
				cause: Cause.Patrol,
				summary: `Guard at ${alarmCase.zone}: ${facts.patrolLine}`,
				evidence: [facts.patrolLine, ...facts.lines],
				camera: reading === null ? null : this.cameraEvidence(reading),
				stillPath: reading?.stillPath ?? null,
			};
		}

		if (verdict === CameraVerdict.Person && cameraSettled) {
			const reading = alarmCase.bestReading("person");
			const camera = reading === null ? null : this.cameraEvidence(reading);
			const seen = `Person on camera ${alarmCase.camera ?? "?"} at ${alarmCase.zone}`;

			return {
				classification: Classification.Intrusion,
				cause: Cause.Person,
				summary: `${seen}, ${facts.alarmText}${facts.weatherSuffix}`,
				evidence: [
					`Camera ${alarmCase.camera ?? "?"} read "person" on ${this.countLabel(alarmCase, "person")} of ${alarmCase.readings.length} consecutive frames`,
					...facts.lines,
				],
				camera,
				stillPath: reading?.stillPath ?? null,
			};
		}

		if (attack) {
			return this.judgeAttack(alarmCase, verdict, facts);
		}

		if (facts.disabled) {
			return {
				classification: Classification.OperatorReview,
				cause: Cause.Unknown,
				summary: `Alarm on ${alarmCase.zone}, which the controller reports as disabled for maintenance`,
				evidence: ["The zone is marked disabled, yet it alarmed: check who is working there", ...facts.lines],
				camera: null,
				stillPath: null,
			};
		}

		if (!cameraSettled && !alarmCase.deadlinePassed) {
			return null;
		}

		if (verdict === CameraVerdict.Animal) {
			const reading = alarmCase.bestReading("animal");
			this.animals.record({ zone: alarmCase.zone, camera: alarmCase.camera ?? "?", at: alarmCase.lastAlarmAt });

			return {
				classification: Classification.Nuisance,
				cause: Cause.Animal,
				summary: `Animal on camera ${alarmCase.camera ?? "?"} at ${alarmCase.zone}, ${facts.alarmText}`,
				evidence: [
					`Camera ${alarmCase.camera ?? "?"} read "animal" on ${this.countLabel(alarmCase, "animal")} of ${alarmCase.readings.length} frames`,
					...facts.lines,
				],
				camera: reading === null ? null : this.cameraEvidence(reading),
				stillPath: reading?.stillPath ?? null,
			};
		}

		// Animals wander: the camera confirms them on one zone and they set off the next while it
		// is still looking at the first, or it looks back and they have gone. Only a person
		// verdict on this zone overrides this; single low-confidence "person" frames do not,
		// because monkeys read as a person about one frame in four.
		const animalWindow = this.rules.milliseconds("animalNearbySeconds");
		const nearby = this.animals.near(
			alarmCase.zone,
			alarmCase.openedAt - animalWindow,
			alarmCase.lastAlarmAt + animalWindow,
			this.rules.value("animalNearbyZones"),
		);

		if (nearby !== null && verdict !== CameraVerdict.Person) {
			const seen = `camera ${nearby.camera} confirmed an animal on ${nearby.zone} at ${SiteTime.clock(nearby.at)}`;
			const line = `Earlier, ${seen}`;

			return {
				classification: Classification.Nuisance,
				cause: Cause.Animal,
				summary: `Animal moving along the fence at ${alarmCase.zone}: ${facts.alarmText}; ${seen}`,
				evidence: [line, this.cameraText(alarmCase, verdict), ...facts.lines],
				camera: null,
				stillPath: null,
			};
		}

		const weak = alarmCase.peakLevel < this.rules.value("strongAlarmLevel");

		if (facts.storm && weak) {
			return {
				classification: Classification.Nuisance,
				cause: Cause.Weather,
				summary: `Weather on ${alarmCase.zone}: ${facts.alarmText}${facts.weatherSuffix}`,
				evidence: [...facts.lines],
				camera: null,
				stillPath: null,
			};
		}

		const quiet = alarmCase.peakLevel < this.rules.value("weakAlarmLevel") && alarmCase.alarms.length === 1;

		// Background noise: the recorded nights hold 217 lone alarms at level 5-35 in calm weather,
		// on every side, none of them part of anything. They are recorded, not raised, unless the
		// camera saw something.
		const nothingSeen = verdict === CameraVerdict.Clear || alarmCase.readings.length === 0;

		if (quiet && nothingSeen) {
			const cameraLine = this.cameraText(alarmCase, verdict);

			return {
				classification: Classification.Nuisance,
				cause: Cause.Unknown,
				summary: `Single weak alarm on ${alarmCase.zone} (level ${Math.round(alarmCase.peakLevel)}), ${cameraLine}`,
				evidence: [cameraLine, ...facts.lines],
				camera: null,
				stillPath: null,
			};
		}

		// "Nothing explains it" can only be said once the evidence has had time to arrive: the
		// first hit of a gust looks unexplained until its neighbours alarm seconds later.
		if (!alarmCase.deadlinePassed) {
			return null;
		}

		return {
			classification: Classification.OperatorReview,
			cause: Cause.Unknown,
			summary: `Unexplained alarm on ${alarmCase.zone}: ${facts.alarmText}, ${this.cameraText(alarmCase, verdict)}`,
			evidence: [this.cameraText(alarmCase, verdict), ...facts.lines],
			camera: null,
			stillPath: null,
		};
	}

	/**
	 * Judges a case that shows the attack pattern. The pattern alone is enough to call it an
	 * intrusion; only a guard on the spot or a confident animal on camera holds it back to a
	 * review, and nothing makes it a nuisance.
	 * @param alarmCase The case.
	 * @param verdict What the camera readings add up to.
	 * @param facts Context gathered for the case.
	 */
	private judgeAttack(alarmCase: AlarmCase, verdict: CameraVerdict, facts: CaseFacts): Judgement {
		const pattern = `Sustained strong hits on ${alarmCase.zone}: ${facts.alarmText}`;
		const base = { camera: null, stillPath: null };

		if (verdict === CameraVerdict.Animal) {
			const reading = alarmCase.bestReading("animal");

			return {
				classification: Classification.OperatorReview,
				cause: Cause.Animal,
				summary: `${pattern}, but camera ${alarmCase.camera ?? "?"} sees an animal`,
				evidence: [
					pattern,
					"Camera reads animal on most frames; pattern is unusual for an animal",
					...facts.lines,
				],
				camera: reading === null ? null : this.cameraEvidence(reading),
				stillPath: reading?.stillPath ?? null,
			};
		}

		if (facts.patrolLine !== null) {
			return {
				...base,
				classification: Classification.OperatorReview,
				cause: Cause.Patrol,
				summary: `${pattern}, with a guard there: ${facts.patrolLine}`,
				evidence: [pattern, facts.patrolLine, ...facts.lines],
			};
		}

		const person = alarmCase.bestReading("person");
		const cameraLine = this.cameraText(alarmCase, verdict);

		return {
			classification: Classification.Intrusion,
			cause: person === null ? Cause.Unknown : Cause.Person,
			summary: `${pattern}, ${cameraLine}${facts.weatherSuffix}`,
			evidence: [pattern, cameraLine, ...facts.lines],
			camera: person === null ? null : this.cameraEvidence(person),
			stillPath: person?.stillPath ?? null,
		};
	}

	/**
	 * Gathers the context every judgement cites: the alarms, the weather, the fence as a whole,
	 * guards nearby and the zone's health.
	 * @param alarmCase The case.
	 */
	private facts(alarmCase: AlarmCase): CaseFacts {
		const stormWindow = this.rules.milliseconds("stormWindowSeconds");
		const patrolWindow = this.rules.milliseconds("patrolWindowSeconds");
		const from = alarmCase.openedAt;
		const to = alarmCase.lastAlarmAt;
		const others = this.weather.otherZonesAlarming(from - stormWindow, to + stormWindow, [alarmCase.zone]);
		const gust = this.weather.peakGust(to, stormWindow * 2);
		const rain = this.weather.peakRain(to, stormWindow * 2);
		const windy = gust !== null && gust >= this.rules.value("stormGustKmh");
		const rainy = rain !== null && rain >= this.rules.value("stormRainMmPerHour");
		const storm = others >= this.rules.value("stormOtherZones") && (windy || rainy);
		const sighting = this.patrols.sightingNear(
			alarmCase.zone,
			from - patrolWindow,
			to + patrolWindow,
			this.rules.value("patrolMaxZonesAway"),
		);
		const count = alarmCase.alarms.length;
		const seconds = Math.round((to - from) / 1000);
		const peak = Math.round(alarmCase.peakLevel);
		const alarmText =
			count === 1 ? `1 alarm, level ${peak}` : `${count} alarms in ${seconds} s, peak level ${peak}`;
		const lines = [`First alarm at ${SiteTime.clock(from)}; ${alarmText}`];

		if (gust !== null && rain !== null) {
			lines.push(`Weather: gusts to ${gust} km/h, rain ${rain} mm/h; ${others} other zones alarming around it`);
		}

		const patrolLine =
			sighting === null
				? null
				: `tag ${sighting.tag} heard at ${sighting.zone} at ${SiteTime.clock(sighting.at)} (${sighting.rssi} dBm)`;
		let weatherSuffix = "";

		if (windy && rainy) {
			weatherSuffix = ", during wind and rain";
		} else if (windy) {
			weatherSuffix = ", during wind";
		} else if (rainy) {
			weatherSuffix = ", during rain";
		}

		return {
			storm,
			alarmText,
			lines,
			patrolLine,
			weatherSuffix,
			disabled: this.health.stateOf(alarmCase.zone) === ZoneHealthState.Disabled,
		};
	}

	/**
	 * Describes what the camera contributed, for a summary.
	 * @param alarmCase The case.
	 * @param verdict What the readings add up to.
	 */
	private cameraText(alarmCase: AlarmCase, verdict: CameraVerdict): string {
		if (alarmCase.cameraProgress === CameraProgress.NotRequested) {
			return "no camera covers this zone";
		}

		if (alarmCase.readings.length === 0) {
			return `camera ${alarmCase.camera ?? "?"} could not be read in time`;
		}

		const frames = alarmCase.readings.length;

		switch (verdict) {
			case CameraVerdict.Person:
				return `person on camera ${alarmCase.camera ?? "?"}`;
			case CameraVerdict.Animal:
				return `animal on camera ${alarmCase.camera ?? "?"}`;
			case CameraVerdict.Clear:
				return `camera ${alarmCase.camera ?? "?"} shows nothing over ${frames} frames`;
			case CameraVerdict.None:
				return `camera ${alarmCase.camera ?? "?"} is inconclusive over ${frames} frames`;
		}
	}

	/**
	 * Counts readings with a label.
	 * @param alarmCase The case.
	 * @param label Label to count.
	 */
	private countLabel(alarmCase: AlarmCase, label: string): number {
		return alarmCase.readings.filter((reading) => reading.label === label).length;
	}

	/**
	 * Reduces a reading to the form the sink takes.
	 * @param reading A camera reading.
	 * @param reading.camera Camera id.
	 * @param reading.label Label read.
	 * @param reading.confidence Confidence of the label.
	 */
	private cameraEvidence(reading: { camera: string; label: string; confidence: number }): CameraEvidence {
		return { id: reading.camera, label: reading.label, confidence: reading.confidence };
	}
}

/** Context gathered once per judgement. */
interface CaseFacts {
	/** Whether the fence as a whole is alarming in wind or rain. */
	storm: boolean;
	/** The alarms in a few words. */
	alarmText: string;
	/** Evidence lines every judgement carries. */
	lines: string[];
	/** A guard tag near the zone, described, or null. */
	patrolLine: string | null;
	/** `, during wind` and the like, or empty. */
	weatherSuffix: string;
	/** Whether the controller reports the zone as disabled. */
	disabled: boolean;
}
