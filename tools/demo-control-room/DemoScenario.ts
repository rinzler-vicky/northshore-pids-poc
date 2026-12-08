import { SiteTime } from "@/clock/SiteTime";
import { Cause, Classification } from "@/incidents/Classification";
import type { DemoSource } from "./DemoSource";

/** Site milliseconds in a second. */
const SECOND = 1000;

/** Site milliseconds in a minute. */
const MINUTE = 60 * SECOND;

/** How long the scripted night runs; after this only the clock moves. */
const SCRIPT_LENGTH = 45 * MINUTE;

/** Gap between two wind-driven nuisance alarms during the gusty part of the night. */
const GUST_ALARM_EVERY = 9 * SECOND;

/** Sea-facing zones that the wind shakes (north side in the site plan). */
const SEA_FACING = ["Z09", "Z10", "Z11", "Z13", "Z14", "Z15", "Z16", "Z17", "Z18"];

/** Zones guard G-03 walks, in order, one every {@link PATROL_STEP}. */
const PATROL_ROUTE = ["Z19", "Z20", "Z21", "Z22", "Z23", "Z25", "Z26"];

/** Time the patrolling guard takes per zone. */
const PATROL_STEP = 40 * SECOND;

/** One scripted moment: when, after the start, and what changes. */
interface Step {
	at: number;
	run: (world: DemoSource) => void;
}

/** Adds a step to the script at a site offset from minute zero. */
type Schedule = (offset: number, run: Step["run"]) => void;

/**
 * The demo night: quiet, then a gusty spell with many suppressed weather alarms on the sea-facing
 * fence, a guard patrol on the east side, an animal, an intrusion at Z12 confirmed on camera C4, a
 * gateway feed drop, a sensor fault on Z03, Z24 disabled for maintenance, and one alarm that needs
 * the operator's judgement. Drive it with {@link advance}.
 */
export class DemoScenario {
	private readonly steps: Step[];

	private nextStep = 0;

	/**
	 * @param world The demo source the script changes.
	 * @param startMs Site instant of minute zero.
	 */
	public constructor(
		private readonly world: DemoSource,
		private readonly startMs: number,
	) {
		this.steps = DemoScenario.script().sort((left, right) => left.at - right.at);
	}

	/**
	 * Moves the site clock to a new instant, plays every step due by then, and publishes once.
	 * @param siteTimeMs New site instant.
	 */
	public advance(siteTimeMs: number): void {
		for (let step = this.steps[this.nextStep]; step !== undefined; step = this.steps[this.nextStep]) {
			if (this.startMs + step.at > siteTimeMs) {
				break;
			}

			this.world.advanceTo(this.startMs + step.at);
			step.run(this.world);
			this.nextStep += 1;
		}

		this.world.advanceTo(siteTimeMs);
		this.world.publish();
	}

	/** Every scripted step, in any order. */
	private static script(): Step[] {
		const steps: Step[] = [];
		/**
		 * Adds a step.
		 * @param offset Site milliseconds after minute zero.
		 * @param run What changes.
		 */
		const at: Schedule = (offset, run) => {
			steps.push({ at: offset, run });
		};

		at(0, (world) => {
			world.setWeather({ windKmh: 9, gustKmh: 14, directionDeg: 300, rainMmPerHour: 0 });
			world.hearTag("S-01", "Z01");
			world.hearTag("G-05", "Z28");
		});

		for (let minute = 1; minute * MINUTE < SCRIPT_LENGTH; minute += 1) {
			at(minute * MINUTE, (world) => {
				world.hearTag("S-01", "Z01");
			});
		}

		at(2 * MINUTE, (world) => {
			world.setWeather({ windKmh: 34, gustKmh: 61, directionDeg: 315, rainMmPerHour: 0 });
		});
		at(5 * MINUTE, (world) => {
			world.setWeather({ windKmh: 38, gustKmh: 66, directionDeg: 320, rainMmPerHour: 0.6 });
		});

		DemoScenario.gusts(at);
		DemoScenario.patrol(at);
		DemoScenario.animal(at);
		DemoScenario.intrusion(at);
		DemoScenario.feedDrop(at);
		DemoScenario.sensorFault(at);
		DemoScenario.maintenance(at);
		DemoScenario.judgementCall(at);

		return steps;
	}

	/**
	 * Wind-driven alarms on the sea-facing fence, every few seconds, all filtered as weather.
	 * @param at Adds a step.
	 */
	private static gusts(at: Schedule): void {
		for (
			let offset = 2 * MINUTE + 10 * SECOND, index = 0;
			offset < SCRIPT_LENGTH;
			offset += GUST_ALARM_EVERY, index += 1
		) {
			const zone = SEA_FACING[index % SEA_FACING.length];
			const neighbour = SEA_FACING[(index + 1) % SEA_FACING.length];
			// Every third gust shakes two neighbouring zones and sends more alarm messages.
			const strong = index % 3 === 0;

			if (zone === undefined || neighbour === undefined) {
				throw new Error("Sea-facing zone list is empty");
			}

			at(offset, (world) => {
				world.raiseNuisance({
					cause: Cause.Weather,
					zones: strong ? [zone, neighbour] : [zone],
					alarms: strong ? 3 : 1,
					summary: `Fence shaking on ${zone} matches the wind gusts`,
					evidence: [
						`Alarm on ${zone} at ${SiteTime.clock(world.now)} during a 60+ km/h onshore gust`,
						"Long, rolling signature on several sea-facing zones within 20 s: the shape of wind, not a climb or a cut",
						"No guard tag nearby, no camera target",
					],
				});
			});
		}
	}

	/**
	 * Guard G-03 walks the east fence; each zone alarms as the guard passes and is filtered as patrol.
	 * @param at Adds a step.
	 */
	private static patrol(at: Schedule): void {
		PATROL_ROUTE.forEach((zone, index) => {
			at(6 * MINUTE + index * PATROL_STEP, (world) => {
				world.hearTag("G-03", zone);
				world.raiseNuisance({
					cause: Cause.Patrol,
					zones: [zone],
					alarms: 1,
					summary: `Guard G-03 on patrol at ${zone}`,
					evidence: [
						`Alarm on ${zone} at ${SiteTime.clock(world.now)}`,
						`Guard tag G-03 heard by the ${zone} reader 3 s before the alarm`,
						"Scheduled patrol route covers the east fence at this hour",
					],
				});
			});
		});
	}

	/**
	 * A fox at the south fence, seen by camera C8 and filtered as animal.
	 * @param at Adds a step.
	 */
	private static animal(at: Schedule): void {
		at(9 * MINUTE, (world) => {
			world.setCamera("C8", { zone: "Z30", lastReading: { id: "C8", label: "animal", confidence: 0.84 } });
			world.raiseNuisance({
				cause: Cause.Animal,
				zones: ["Z30"],
				alarms: 1,
				camera: { id: "C8", label: "animal", confidence: 0.84 },
				summary: "Small animal at the bottom of the fence on Z30",
				evidence: [
					`Low, brief signature on Z30 at ${SiteTime.clock(world.now)}`,
					"Camera C8 turned to Z30: animal, confidence 0.84",
				],
			});
		});
	}

	/**
	 * A fence cut at Z12 in the middle of the gusts: first held for a camera look, then confirmed as a
	 * person on C4, then spreading to Z13.
	 * @param at Adds a step.
	 */
	private static intrusion(at: Schedule): void {
		let id = "";

		at(11 * MINUTE, (world) => {
			id = world.open({
				classification: Classification.OperatorReview,
				cause: Cause.Unknown,
				zones: ["Z12"],
				alarms: 2,
				assessing: true,
				summary: "Cut-like signature on Z12; camera C4 turning to look",
				evidence: [
					`Alarm on Z12 at ${SiteTime.clock(world.now)}: short, sharp, repeated strikes unlike the wind alarms around it`,
					"Wind does not explain it: the neighbouring sea-facing zones were quiet at that moment",
					"No guard tag near Z12 (G-03 is on the east fence)",
				],
			});
			world.setCamera("C4", { zone: "Z12" });
		});
		at(11 * MINUTE + 20 * SECOND, (world) => {
			const reading = { id: "C4", label: "person", confidence: 0.91 };

			world.setCamera("C4", { zone: "Z12", lastReading: reading });
			world.change(id, {
				classification: Classification.Intrusion,
				cause: Cause.Person,
				camera: reading,
				assessing: false,
				withStill: true,
				addAlarms: 1,
				summary: "Person at the fence on Z12, confirmed on camera C4",
				addEvidence: [`Camera C4 turned to Z12 at ${SiteTime.clock(world.now)}: person, confidence 0.91`],
			});
		});
		at(11 * MINUTE + 50 * SECOND, (world) => {
			world.change(id, {
				addZones: ["Z13"],
				addAlarms: 2,
				addEvidence: [`Alarm on neighbouring Z13 at ${SiteTime.clock(world.now)}: movement along the fence`],
			});
		});
	}

	/**
	 * The gateway feed drops for twenty seconds and comes back with a gap in the message ids.
	 * @param at Adds a step.
	 */
	private static feedDrop(at: Schedule): void {
		at(13 * MINUTE, (world) => {
			world.setFeed({ connected: false });
		});
		at(13 * MINUTE + 20 * SECOND, (world) => {
			world.setFeed({ connected: true, reconnects: 1, missedMessages: 3 });
		});
	}

	/**
	 * Zone Z03 stops reporting supervision while the rest of its controller is fine.
	 * @param at Adds a step.
	 */
	private static sensorFault(at: Schedule): void {
		at(14 * MINUTE, (world) => {
			world.fault("Z03");
			world.setCamera("C2", { zone: "Z03", lastReading: { id: "C2", label: "none", confidence: 0.05 } });
			world.open({
				classification: Classification.SensorFault,
				cause: Cause.Unknown,
				zones: ["Z03"],
				alarms: 1,
				camera: { id: "C2", label: "none", confidence: 0.05 },
				summary: "Z03 stopped reporting: it cannot raise alarms until fixed",
				evidence: [
					"Controller A has not reported supervision for Z03 for 60 s (expected every 10 s)",
					"Z01, Z02 and Z04 to Z08 on the same controller are healthy, so the fault is in the zone",
					"Camera C2 turned to Z03: nobody seen (0.05)",
				],
			});
		});
	}

	/**
	 * Z24 is taken out for maintenance and camera C7, which covers it, stops answering.
	 * @param at Adds a step.
	 */
	private static maintenance(at: Schedule): void {
		at(16 * MINUTE, (world) => {
			world.disable("Z24");
			world.setCamera("C7", { healthy: false });
		});
	}

	/**
	 * One alarm with no wind, no guard and nothing on camera: the engine asks the operator.
	 * @param at Adds a step.
	 */
	private static judgementCall(at: Schedule): void {
		at(17 * MINUTE, (world) => {
			world.setCamera("C3", { zone: "Z07", lastReading: { id: "C3", label: "none", confidence: 0.12 } });
			world.open({
				classification: Classification.OperatorReview,
				cause: Cause.Unknown,
				zones: ["Z07"],
				alarms: 1,
				camera: { id: "C3", label: "none", confidence: 0.12 },
				summary: "Single alarm on Z07 the engine cannot explain",
				evidence: [
					`Alarm on Z07 at ${SiteTime.clock(world.now)}; the west fence is sheltered from this wind`,
					"No guard tag near Z07",
					"Camera C3 turned to Z07: nothing seen (0.12), but the view is partly behind the tank farm",
				],
			});
		});
	}
}
