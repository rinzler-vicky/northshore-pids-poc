import type { CameraReading } from "@/evidence/camera/CameraClient";
import type { AlarmEvent } from "@/gateway/FeedEvent";
import type { Incident } from "@/incidents/Incident";
import type { Rules } from "@/incidents/Rules";

/**
 * Fewest "person" frames that can make a person verdict. Animals read "person" on about one
 * frame in four, so one or two such frames prove nothing.
 */
const MIN_PERSON_FRAMES = 3;

/**
 * How far before a strong hit a camera frame may be taken and still count towards it, in
 * milliseconds: one camera frame interval (3 s) plus slack for the two clocks.
 */
const READING_LEAD_MS = 5_000;

/**
 * Confidence at which a non-empty camera label is worth a longer look. An empty fence flickers
 * "animal" at up to 0.24; real animals and people read 0.45 and above.
 */
const NOTICE_CONFIDENCE = 0.3;

/** Where a case stands with its camera. */
export enum CameraProgress {
	/** No camera can see the zone, or none was asked. */
	NotRequested = "not_requested",
	/** Waiting for the camera or still reading. */
	Pending = "pending",
	/** The camera took its readings. */
	Done = "done",
	/** The camera was asked but could not be used in time. */
	Unavailable = "unavailable",
}

/** What several consecutive camera readings add up to. */
export enum CameraVerdict {
	Person = "person",
	Animal = "animal",
	/** The camera looked and saw nothing that counts. */
	Clear = "clear",
	/** No usable readings. */
	None = "none",
}

/**
 * The alarms on one zone that belong together, with the evidence gathered about them, from the
 * first hit until the fence there has been quiet for a while. A case is the engine's working
 * file; the {@link Incident} is what it tells the sink and the operator.
 */
export class AlarmCase {
	public readonly alarms: AlarmEvent[] = [];

	public readonly readings: CameraReading[] = [];

	public cameraProgress = CameraProgress.NotRequested;

	/** Camera asked to look, if any. */
	public camera: string | null = null;

	/** The incident sent for this case, once the engine has judged it. */
	public incident: Incident | null = null;

	/** Whether the camera's current or latest look was prompted by a strong alarm. */
	public lookedOnStrongAlarm = false;

	/** Whether the assessment deadline has passed. */
	public deadlinePassed = false;

	/** Whether the fence has gone quiet and the case is finished. */
	public closed = false;

	/** Cancels the pending close timer; replaced each time an alarm arrives. */
	public cancelClose: (() => void) | null = null;

	/**
	 * @param zone Zone the case is about.
	 * @param first The alarm that opened it.
	 */
	public constructor(
		public readonly zone: string,
		first: AlarmEvent,
	) {
		this.alarms.push(first);
	}

	/** Site instant of the first alarm. */
	public get openedAt(): number {
		return this.alarms[0]?.at ?? 0;
	}

	/** Site instant of the latest alarm. */
	public get lastAlarmAt(): number {
		return this.alarms.at(-1)?.at ?? this.openedAt;
	}

	/** The strongest level among the alarms. */
	public get peakLevel(): number {
		return Math.max(...this.alarms.map((alarm) => alarm.level));
	}

	/**
	 * Whether the alarms show a sustained attack on the fence: enough strong hits in quick
	 * succession on this one zone.
	 * @param rules Thresholds for "strong", "enough" and "quick".
	 */
	public hasAttackSignature(rules: Rules): boolean {
		const strongLevel = rules.value("strongAlarmLevel");
		const maxGap = rules.milliseconds("signatureMaxGapSeconds");
		const needed = rules.value("signatureMinStrongAlarms");
		let run = 0;
		let previous: number | null = null;

		for (const alarm of this.alarms) {
			if (alarm.level < strongLevel) {
				continue;
			}

			run = previous !== null && alarm.at - previous <= maxGap ? run + 1 : 1;
			previous = alarm.at;

			if (run >= needed) {
				return true;
			}
		}

		return false;
	}

	/**
	 * Adds up the camera readings into a verdict. A single reading is never trusted: animals
	 * read "person" on some frames and an empty fence reads "animal" at low confidence.
	 * @param rules Shares and confidences a label needs.
	 */
	public cameraVerdict(rules: Rules): CameraVerdict {
		const frames = this.relevantReadings(rules);
		const total = frames.length;

		if (total === 0) {
			return CameraVerdict.None;
		}

		const personMin = rules.value("personMinConfidence");
		const animalMin = rules.value("animalMinConfidence");
		const people = frames.filter((reading) => reading.label === "person" && reading.confidence >= personMin);
		const animals = frames.filter((reading) => reading.label === "animal" && reading.confidence >= animalMin);

		if (animals.length / total >= rules.value("animalShare")) {
			return CameraVerdict.Animal;
		}

		const enoughFrames = people.length >= MIN_PERSON_FRAMES;

		if (enoughFrames && people.length / total >= rules.value("personShare")) {
			return CameraVerdict.Person;
		}

		return people.length + animals.length === 0 ? CameraVerdict.Clear : CameraVerdict.None;
	}

	/**
	 * The camera readings that speak to what is happening now. Once a strong hit has arrived,
	 * frames taken before it show the fence as it was for an earlier, weaker alarm and are
	 * left out.
	 * @param rules Threshold for "strong".
	 */
	public relevantReadings(rules: Rules): CameraReading[] {
		const strongLevel = rules.value("strongAlarmLevel");
		const firstStrong = this.alarms.find((alarm) => alarm.level >= strongLevel);

		if (firstStrong === undefined) {
			return this.readings;
		}

		return this.readings.filter((reading) => reading.at >= firstStrong.at - READING_LEAD_MS);
	}

	/** Whether any camera frame so far showed anything other than an empty fence. */
	public sawSomething(): boolean {
		return this.readings.some((reading) => reading.label !== "none" && reading.confidence >= NOTICE_CONFIDENCE);
	}

	/**
	 * Whether any alarm so far is strong.
	 * @param rules Threshold for "strong".
	 */
	public hasStrongAlarm(rules: Rules): boolean {
		return this.peakLevel >= rules.value("strongAlarmLevel");
	}

	/**
	 * The reading that best represents a label, for the incident record.
	 * @param label Label to look for.
	 * @returns The most confident reading with that label, or null.
	 */
	public bestReading(label: string): CameraReading | null {
		const matching = this.readings.filter((reading) => reading.label === label);
		matching.sort((first, second) => second.confidence - first.confidence);

		return matching[0] ?? null;
	}
}
