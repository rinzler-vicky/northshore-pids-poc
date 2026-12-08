import { SiteClock } from "@/clock/SiteClock";
import { SiteTime } from "@/clock/SiteTime";
import {
	type ControlRoomSnapshot,
	type IncidentView,
	ZoneDisplayState,
	type ZoneView,
} from "@/control-room/ControlRoomSnapshot";
import type { CameraStill, ControlRoomSource } from "@/control-room/ControlRoomSource";
import { CameraDesk, type CameraPort } from "@/evidence/camera/CameraDesk";
import { AnimalSightings } from "@/evidence/AnimalSightings";
import { PatrolTracker } from "@/evidence/PatrolTracker";
import type { SiteRules } from "@/incidents/SiteRules";
import { WeatherContext } from "@/evidence/WeatherContext";
import { type HealthChange, ZoneHealth } from "@/evidence/ZoneHealth";
import type { FeedClientStatus } from "@/gateway/FeedClient";
import {
	type AlarmEvent,
	type FeedEvent,
	FeedEventKind,
	type PatrolPingEvent,
	type UnrecognisedEvent,
	ZoneHealthState,
} from "@/gateway/FeedEvent";
import { AlarmCase, CameraProgress } from "@/incidents/AlarmCase";
import { Cause, Classification, OPERATOR_FACING } from "@/incidents/Classification";
import { Classifier } from "@/incidents/Classifier";
import { Incident } from "@/incidents/Incident";
import type { IncidentPublisher } from "@/incidents/IncidentSink";
import type { Rules } from "@/incidents/Rules";
import type { SiteMap } from "@/site/SiteMap";

/** Longest the view waits to be told about a change, in wall-clock milliseconds; changes in between are sent as one. */
const NOTIFY_DELAY_MS = 100;

/** How long a zone stays marked "suppressed" on the map after a nuisance alarm, in site milliseconds. */
const SUPPRESSED_DISPLAY_MS = 2 * 60 * 1000;

/** How long a guard tag stays on the map after it was last heard, in site milliseconds. */
const PATROL_DISPLAY_MS = 60 * 1000;

/** Most incidents kept for the view; older ones drop off the end. */
const INCIDENTS_SHOWN = 2000;

/** What the engine is built from. */
export interface EngineParts {
	site: SiteMap;
	rules: Rules;
	/** The client's own rules, which override the evidence. */
	siteRules: SiteRules;
	/** The camera API. */
	cameras: CameraPort;
	/** Where incidents go. */
	publisher: IncidentPublisher;
	/** Fetches a camera still for the view. */
	stills: (path: string) => Promise<CameraStill>;
}

/** What the engine remembers about an incident beyond the incident itself. */
interface IncidentNotes {
	acknowledged: boolean;
	/** Path of the camera still on the camera host, if any. */
	stillPath: string | null;
	/** Number of alarm ids in the version last sent to the sink. */
	alarmsSent: number;
}

/**
 * The decision engine: takes decoded feed events one at a time, keeps the evidence, opens a
 * case for each disturbance on the fence, sends each case's incident to the sink as soon as
 * it can be judged, and publishes a snapshot of everything for the control-room view.
 * Invariants: all timing uses the site clock; an incident judged an intrusion is never
 * downgraded; an event the engine cannot read is counted and shown, never dropped.
 */
export class Engine implements ControlRoomSource {
	private readonly clock = new SiteClock();

	private readonly weather = new WeatherContext();

	private readonly patrols: PatrolTracker;

	private readonly health: ZoneHealth;

	private readonly classifier: Classifier;

	private readonly desk: CameraDesk;

	private readonly openCases = new Map<string, AlarmCase>();

	private readonly incidents: Incident[] = [];

	private readonly notes = new Map<string, IncidentNotes>();

	private readonly latestIncidentByZone = new Map<string, Incident>();

	private readonly faultByZone = new Map<string, Incident>();

	private readonly lastAlarmAt = new Map<string, number>();

	private readonly unreadableByZone = new Map<string, Incident>();

	private readonly listeners = new Set<(snapshot: ControlRoomSnapshot) => void>();

	private feed: FeedClientStatus = { connected: false, reconnects: 0, missedMessages: 0 };

	private feedWasDown = false;

	private lastMessageAt: number | null = null;

	private alarmMessages = 0;

	private unrecognised = 0;

	private incidentCounter = 0;

	private notifyTimer: NodeJS.Timeout | null = null;

	/**
	 * @param parts Site plan, rules, camera API, incident publisher and still fetcher.
	 */
	public constructor(private readonly parts: EngineParts) {
		this.patrols = new PatrolTracker(parts.site);
		this.health = new ZoneHealth(parts.site);
		const animals = new AnimalSightings(parts.site);
		this.classifier = new Classifier(parts.rules, this.weather, this.patrols, this.health, animals);
		this.desk = new CameraDesk(parts.cameras, this.clock, parts.rules, () => {
			this.changed();
		});
		this.desk.register(parts.site.cameraIds());
	}

	/**
	 * Takes one decoded feed event.
	 * @param event The event.
	 */
	public handle(event: FeedEvent): void {
		this.clock.advance(event.at);
		this.lastMessageAt = event.at;

		if (this.feedWasDown) {
			this.health.feedResumed(event.at);
			this.feedWasDown = false;
		}

		switch (event.kind) {
			case FeedEventKind.Alarm:
				this.onAlarm(event);
				break;
			case FeedEventKind.Heartbeat:
				this.onHealthChanges(this.health.recordHeartbeat(event));
				break;
			case FeedEventKind.Weather:
				this.weather.recordWeather(event);
				break;
			case FeedEventKind.PatrolPing:
				this.onPatrolPing(event);
				break;
			case FeedEventKind.Unrecognised:
				this.onUnrecognised(event);
				break;
		}

		const silenceLimit = this.parts.rules.milliseconds("heartbeatSilenceSeconds");
		this.onHealthChanges(this.health.checkSilence(event.at, silenceLimit));
		this.changed();
	}

	/**
	 * Records the state of the feed connection.
	 * @param status Connection state and counters from the feed client.
	 */
	public feedStatus(status: FeedClientStatus): void {
		if (!status.connected) {
			this.feedWasDown = true;
		}

		this.feed = status;
		this.changed();
	}

	/** Every incident so far, oldest first, in the sink's format. For tools and tests. */
	public incidentRecords(): ReturnType<Incident["toWire"]>[] {
		return this.incidents.map((incident) => incident.toWire());
	}

	/** @inheritdoc */
	public snapshot(): ControlRoomSnapshot {
		const now = this.clock.now;
		const latestWeather = this.weather.latest();
		const shown = this.incidents.slice(-INCIDENTS_SHOWN).reverse();
		const nuisanceByCause: Record<string, number> = {};

		for (const incident of this.incidents) {
			if (incident.classification === Classification.Nuisance) {
				nuisanceByCause[incident.cause] = (nuisanceByCause[incident.cause] ?? 0) + 1;
			}
		}

		return {
			siteTimeMs: now,
			feed: {
				connected: this.feed.connected,
				lastMessageAtMs: this.lastMessageAt,
				reconnects: this.feed.reconnects,
				missedMessages: this.feed.missedMessages,
				unrecognisedMessages: this.unrecognised,
			},
			weather:
				latestWeather === null
					? null
					: {
							windKmh: latestWeather.windKmh,
							gustKmh: latestWeather.gustKmh,
							directionDeg: latestWeather.directionDeg,
							rainMmPerHour: latestWeather.rainMmPerHour,
							atMs: latestWeather.at,
						},
			zones: this.parts.site.zones.map((zone) => this.zoneView(zone.name, now)),
			incidents: shown.map((incident) => this.incidentView(incident)),
			patrols: now === null ? [] : this.patrols.positions(now - PATROL_DISPLAY_MS),
			cameras: this.desk.cameraViews(),
			totals: {
				alarmMessages: this.alarmMessages,
				intrusion: this.count(Classification.Intrusion),
				operatorReview: this.count(Classification.OperatorReview),
				sensorFault: this.count(Classification.SensorFault),
				nuisance: this.count(Classification.Nuisance),
				nuisanceByCause,
			},
		};
	}

	/** @inheritdoc */
	public subscribe(listener: (snapshot: ControlRoomSnapshot) => void): () => void {
		this.listeners.add(listener);

		return () => {
			this.listeners.delete(listener);
		};
	}

	/** @inheritdoc */
	public acknowledge(incidentId: string): void {
		const notes = this.notes.get(incidentId);

		if (notes !== undefined) {
			notes.acknowledged = true;
			this.changed();
		}
	}

	/** @inheritdoc */
	public siteGeoJson(): unknown {
		return this.parts.site.geoJson;
	}

	/** @inheritdoc */
	public fetchStill(path: string): Promise<CameraStill> {
		return this.parts.stills(path);
	}

	/**
	 * Adds an alarm to the open case on its zone, or opens one, and reassesses it.
	 * @param alarm The alarm.
	 */
	private onAlarm(alarm: AlarmEvent): void {
		const rules = this.parts.rules;
		this.alarmMessages += 1;
		this.weather.recordAlarm(alarm);
		this.lastAlarmAt.set(alarm.zone, alarm.at);
		let alarmCase = this.openCases.get(alarm.zone);

		if (alarmCase === undefined) {
			const opened = new AlarmCase(alarm.zone, alarm);
			alarmCase = opened;
			this.openCases.set(alarm.zone, opened);
			this.clock.at(alarm.at + rules.milliseconds("assessSeconds"), () => {
				opened.deadlinePassed = true;
				this.reassess(opened);
			});
		} else {
			alarmCase.alarms.push(alarm);
		}

		const current = alarmCase;
		const neverLooked =
			current.cameraProgress === CameraProgress.NotRequested ||
			current.cameraProgress === CameraProgress.Unavailable;
		// A camera that finished looking for an earlier, weaker alarm saw the fence as it was
		// then. A strong hit is a new moment: look again (the case judges on the new frames).
		const strong = alarm.level >= rules.value("strongAlarmLevel");
		const lookAgain = strong && current.cameraProgress === CameraProgress.Done && !current.lookedOnStrongAlarm;

		if (neverLooked || lookAgain) {
			current.lookedOnStrongAlarm = strong;
			this.requestCamera(current, alarm);
		}

		current.cancelClose?.();
		current.cancelClose = this.clock.at(alarm.at + rules.milliseconds("caseQuietSeconds"), () => {
			this.close(current);
		});
		this.reassess(current);
	}

	/**
	 * Asks the camera that covers a case's zone to look at it.
	 * @param alarmCase The case.
	 * @param alarm The alarm that prompted the look; its level is the request's priority.
	 */
	private requestCamera(alarmCase: AlarmCase, alarm: AlarmEvent): void {
		const camera = this.parts.site.zone(alarmCase.zone)?.camera ?? null;

		if (camera === null) {
			return;
		}

		alarmCase.camera = camera;
		alarmCase.cameraProgress = CameraProgress.Pending;
		this.desk.request({
			camera,
			zone: alarmCase.zone,
			priority: alarm.level,
			requestedAt: alarm.at,
			onReading: (reading) => {
				alarmCase.readings.push(reading);
				this.reassess(alarmCase);
			},
			onDone: (completed) => {
				alarmCase.cameraProgress = completed ? CameraProgress.Done : CameraProgress.Unavailable;
				const strongest = alarmCase.alarms.reduce((best, other) => (other.level > best.level ? other : best));
				const strongHitDuringLook =
					alarmCase.hasStrongAlarm(this.parts.rules) && !alarmCase.lookedOnStrongAlarm && !alarmCase.closed;

				// A strong hit arrived while the camera was busy with the weaker alarm before it:
				// most of those frames predate it, so look once more.
				if (strongHitDuringLook) {
					alarmCase.lookedOnStrongAlarm = true;
					this.requestCamera(alarmCase, strongest);

					return;
				}

				this.reassess(alarmCase);
				this.changed();
			},
			isCancelled: () => alarmCase.closed,
			wantsMore: (framesTaken) => {
				const rules = this.parts.rules;
				const worthAFullLook = alarmCase.hasStrongAlarm(rules) || alarmCase.sawSomething();
				const wanted = worthAFullLook ? rules.value("cameraReadings") : rules.value("cameraQuickReadings");

				return framesTaken < wanted;
			},
		});
	}

	/**
	 * Records a guard tag ping and reassesses any open case it could explain.
	 * @param ping The ping.
	 */
	private onPatrolPing(ping: PatrolPingEvent): void {
		this.patrols.record(ping);
		const reach = this.parts.rules.value("patrolMaxZonesAway");

		for (const alarmCase of this.openCases.values()) {
			const distance = this.parts.site.distance(alarmCase.zone, ping.zone);

			if (distance !== null && distance <= reach) {
				this.reassess(alarmCase);
			}
		}
	}

	/**
	 * Counts a message the decoder could not read and, when it looks like an alarm on a known
	 * zone, puts it in front of the operator.
	 * @param event The unread message.
	 */
	private onUnrecognised(event: UnrecognisedEvent): void {
		this.unrecognised += 1;
		process.stderr.write(`unrecognised feed message ${event.id}: ${event.reason}\n`);

		if (!event.alarmLike || event.zone === null) {
			return;
		}

		const quiet = this.parts.rules.milliseconds("caseQuietSeconds");
		const open = this.unreadableByZone.get(event.zone);

		// Further unreadable messages soon after the first belong to the same incident: every
		// id is kept and the sink is updated, so none is lost and the operator is told once.
		if (open !== undefined && event.at - open.updatedAt < quiet) {
			open.alarmIds.push(event.id);
			open.updatedAt = event.at;
			open.summary = `${open.alarmIds.length} fence messages for ${event.zone} that the system could not read: ${event.reason}`;
			this.send(open);

			return;
		}

		const incident = this.openIncident(event.at, Classification.OperatorReview, Cause.Unknown, [event.zone]);
		incident.alarmIds.push(event.id);
		incident.summary = `Fence message for ${event.zone} that the system could not read: ${event.reason}`;
		incident.evidence.push(incident.summary);
		this.unreadableByZone.set(event.zone, incident);
		this.send(incident);
	}

	/**
	 * Turns changes in zone health into fault incidents, and closes them on recovery.
	 * @param changes Changes from the health tracker.
	 */
	private onHealthChanges(changes: HealthChange[]): void {
		for (const change of changes) {
			if (change.state === ZoneHealthState.Ok || change.state === ZoneHealthState.Disabled) {
				this.onRecovered(change);

				continue;
			}

			const linkWindow = this.parts.rules.milliseconds("faultAlarmLinkSeconds");
			const alarmedJustBefore = change.zones.filter((zone) => {
				const last = this.lastAlarmAt.get(zone);

				return last !== undefined && change.at - last <= linkWindow;
			});
			const suspicious = alarmedJustBefore.length > 0;
			const classification = suspicious ? Classification.OperatorReview : Classification.SensorFault;
			const cause = suspicious ? Cause.Tamper : Cause.Unknown;
			const incident = this.openIncident(change.at, classification, cause, change.zones);
			const what = Engine.describeFault(change);
			incident.summary = suspicious
				? `${what} right after alarms on ${alarmedJustBefore.join(", ")}: possible tampering`
				: what;
			incident.evidence.push(`${SiteTime.clock(change.at)}: ${what}`);

			for (const zone of change.zones) {
				this.faultByZone.set(zone, incident);
			}

			this.send(incident);
		}
	}

	/**
	 * Updates the fault incident of zones that are healthy (or deliberately disabled) again.
	 * @param change The recovery.
	 */
	private onRecovered(change: HealthChange): void {
		const recovered = new Set<Incident>();

		for (const zone of change.zones) {
			const incident = this.faultByZone.get(zone);

			if (incident !== undefined) {
				recovered.add(incident);
				this.faultByZone.delete(zone);
			}
		}

		for (const incident of recovered) {
			const seconds = Math.round((change.at - incident.openedAt) / 1000);
			const line = `${SiteTime.clock(change.at)}: reporting ${change.state} again after ${seconds} s`;
			incident.evidence.push(line);
			incident.summary = `${incident.summary}; back after ${seconds} s`;
			incident.updatedAt = change.at;
			this.send(incident);
		}
	}

	/**
	 * Judges a case again and, when the judgement is new or has changed, sends its incident.
	 * @param alarmCase The case.
	 */
	private reassess(alarmCase: AlarmCase): void {
		const judged = this.classifier.judge(alarmCase);
		const count = alarmCase.alarms.length;
		const alarmText = `${String(count)} alarm${count === 1 ? "" : "s"}, peak level ${String(Math.round(alarmCase.peakLevel))}`;
		const judgement = this.parts.siteRules.apply(alarmCase.zone, judged, alarmText);

		if (judgement === null) {
			return;
		}

		const now = this.clock.now ?? alarmCase.lastAlarmAt;
		const existing = alarmCase.incident;
		const incident =
			existing ??
			this.openIncident(alarmCase.openedAt, judgement.classification, judgement.cause, [alarmCase.zone]);
		alarmCase.incident = incident;
		const settledIntrusion =
			existing?.classification === Classification.Intrusion &&
			judgement.classification !== Classification.Intrusion;
		const changed =
			existing === null ||
			(!settledIntrusion &&
				(incident.classification !== judgement.classification || incident.cause !== judgement.cause));

		if (!settledIntrusion) {
			incident.classification = judgement.classification;
			incident.cause = judgement.cause;
			incident.summary = judgement.summary;
			incident.camera = judgement.camera ?? undefined;
			incident.evidence.splice(0, incident.evidence.length, ...judgement.evidence);
			const notes = this.notes.get(incident.id);

			if (notes !== undefined && judgement.stillPath !== null) {
				notes.stillPath = judgement.stillPath;
			}
		}

		incident.alarmIds.splice(0, incident.alarmIds.length, ...alarmCase.alarms.map((alarm) => alarm.id));

		if (changed) {
			incident.updatedAt = now;
			this.send(incident);
		}
	}

	/**
	 * Finishes a case once its zone has been quiet: a last judgement, and a last update to the
	 * sink if alarms were added since the previous one.
	 * @param alarmCase The case.
	 */
	private close(alarmCase: AlarmCase): void {
		alarmCase.deadlinePassed = true;
		this.reassess(alarmCase);
		alarmCase.closed = true;
		this.openCases.delete(alarmCase.zone);
		const incident = alarmCase.incident;

		if (incident === null) {
			return;
		}

		const notes = this.notes.get(incident.id);

		if (notes !== undefined && notes.alarmsSent !== incident.alarmIds.length) {
			incident.updatedAt = this.clock.now ?? incident.updatedAt;
			this.send(incident);
		}

		this.changed();
	}

	/**
	 * Creates an incident and registers it against its zones.
	 * @param openedAt Site instant it began.
	 * @param classification Initial classification.
	 * @param cause Initial cause.
	 * @param zones Zones involved.
	 */
	private openIncident(openedAt: number, classification: Classification, cause: Cause, zones: string[]): Incident {
		this.incidentCounter += 1;
		const id = `inc-${String(this.incidentCounter).padStart(4, "0")}`;
		const incident = new Incident(id, openedAt, classification, cause);
		incident.zones.push(...zones);
		this.incidents.push(incident);
		this.notes.set(id, { acknowledged: false, stillPath: null, alarmsSent: -1 });

		for (const zone of zones) {
			this.latestIncidentByZone.set(zone, incident);
		}

		return incident;
	}

	/**
	 * Sends an incident's current state to the sink.
	 * @param incident The incident.
	 */
	private send(incident: Incident): void {
		const notes = this.notes.get(incident.id);

		if (notes !== undefined) {
			notes.alarmsSent = incident.alarmIds.length;
		}

		this.parts.publisher.publish(incident.toWire());
	}

	/**
	 * Works out how a zone should look on the map.
	 * @param zone Zone name.
	 * @param now Current site instant, or null before the first message.
	 */
	private zoneView(zone: string, now: number | null): ZoneView {
		const state = this.health.stateOf(zone);

		if (state === ZoneHealthState.Disabled) {
			return { zone, state: ZoneDisplayState.Disabled };
		}

		if (state !== null && state !== ZoneHealthState.Ok) {
			const fault = this.faultByZone.get(zone);

			return fault === undefined
				? { zone, state: ZoneDisplayState.Fault }
				: { zone, state: ZoneDisplayState.Fault, incidentId: fault.id };
		}

		const openCase = this.openCases.get(zone);

		if (openCase?.incident === null) {
			return { zone, state: ZoneDisplayState.Assessing };
		}

		const incident = openCase?.incident ?? this.latestIncidentByZone.get(zone);

		if (incident === undefined) {
			return { zone, state: ZoneDisplayState.Quiet };
		}

		const acknowledged = this.notes.get(incident.id)?.acknowledged ?? false;

		if (incident.classification === Classification.Intrusion && !acknowledged) {
			return { zone, state: ZoneDisplayState.Intrusion, incidentId: incident.id };
		}

		if (OPERATOR_FACING.has(incident.classification) && !acknowledged) {
			return { zone, state: ZoneDisplayState.Review, incidentId: incident.id };
		}

		const recent = now !== null && now - incident.updatedAt <= SUPPRESSED_DISPLAY_MS;

		if (incident.classification === Classification.Nuisance && (openCase !== undefined || recent)) {
			return { zone, state: ZoneDisplayState.Suppressed, incidentId: incident.id };
		}

		return { zone, state: ZoneDisplayState.Quiet };
	}

	/**
	 * Renders an incident for the view.
	 * @param incident The incident.
	 */
	private incidentView(incident: Incident): IncidentView {
		const notes = this.notes.get(incident.id);
		const view: IncidentView = {
			...incident.toWire(),
			evidence: [...incident.evidence],
			openedAtMs: incident.openedAt,
			acknowledged: notes?.acknowledged ?? false,
		};

		const stillPath = notes?.stillPath ?? null;

		if (stillPath !== null) {
			view.stillUrl = stillPath;
		}

		return view;
	}

	/**
	 * Counts incidents with a classification.
	 * @param classification The classification.
	 */
	private count(classification: Classification): number {
		return this.incidents.filter((incident) => incident.classification === classification).length;
	}

	/** Schedules a snapshot for the listeners, folding changes close together into one. */
	private changed(): void {
		if (this.notifyTimer !== null || this.listeners.size === 0) {
			return;
		}

		this.notifyTimer = setTimeout(() => {
			this.notifyTimer = null;
			const snapshot = this.snapshot();

			for (const listener of this.listeners) {
				listener(snapshot);
			}
		}, NOTIFY_DELAY_MS);
	}

	/**
	 * Describes a health change in a sentence.
	 * @param change The change.
	 */
	private static describeFault(change: HealthChange): string {
		const zones = change.zones.length > 4 ? `${change.zones.length} zones` : change.zones.join(", ");

		switch (change.state) {
			case "silent":
				return `Controller ${change.controller} stopped reporting: ${zones} not monitored`;
			case "missing":
				return `Controller ${change.controller} no longer lists ${zones}`;
			default:
				return `Controller ${change.controller} reports ${zones} as "${change.rawState ?? change.state}"`;
		}
	}
}
