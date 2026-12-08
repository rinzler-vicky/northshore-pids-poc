import { SiteTime } from "@/clock/SiteTime";
import {
	type CameraView,
	type ControlRoomSnapshot,
	type FeedHealthView,
	type IncidentView,
	type PatrolView,
	type WeatherView,
	ZoneDisplayState,
	type ZoneView,
} from "@/control-room/ControlRoomSnapshot";
import type { CameraStill, ControlRoomSource } from "@/control-room/ControlRoomSource";
import type { SitePlan } from "@/control-room/SitePlan";
import { type Cause, Classification } from "@/incidents/Classification";
import { type CameraEvidence, Incident } from "@/incidents/Incident";

/** How long a zone shows as "suppressed" after a nuisance alarm, in site milliseconds. */
const SUPPRESSED_FOR_MS = 90_000;

/** Nuisance incidents kept in the snapshot for the "not raised" list; older ones only count in the totals. */
const RECENT_NUISANCE_LIMIT = 80;

/** Camera-host still paths this demo can draw: `/v1/stills/<camera>-<epoch seconds>.svg` (camera API document). */
const STILL_PATH = /^\/v1\/stills\/(C\d+)-(\d+)\.svg$/;

/** MIME type of the stills the camera host serves. */
const SVG_CONTENT_TYPE = "image/svg+xml";

/** Milliseconds per second, for still names stamped in epoch seconds. */
const MS_PER_SECOND = 1000;

/** One incident as the demo tracks it: the engine's record plus view-only fields. */
interface DemoIncident {
	incident: Incident;
	acknowledged: boolean;
	/** True while the camera is still on its way to look; the zone shows "assessing". */
	assessing: boolean;
	stillUrl?: string;
}

/** What the scenario says about a new incident. */
export interface IncidentOpening {
	classification: Classification;
	cause: Cause;
	zones: string[];
	summary: string;
	evidence: string[];
	/** Number of alarm messages the incident starts with. */
	alarms: number;
	camera?: CameraEvidence;
	assessing?: boolean;
}

/** Changes the scenario makes to an open incident; every field is optional. */
export interface IncidentChange {
	classification?: Classification;
	cause?: Cause;
	addZones?: string[];
	summary?: string;
	addEvidence?: string[];
	addAlarms?: number;
	camera?: CameraEvidence;
	assessing?: boolean;
	/** Set a still for the current camera reading. */
	withStill?: boolean;
}

/**
 * A stand-in for the engine: holds a scripted world (site clock, weather, incidents, guards,
 * cameras, feed health) and serves it through {@link ControlRoomSource}. The scenario mutates it;
 * every mutation is published to the subscribers with {@link publish}.
 */
export class DemoSource implements ControlRoomSource {
	private readonly listeners = new Set<(snapshot: ControlRoomSnapshot) => void>();

	private readonly incidents = new Map<string, DemoIncident>();

	private readonly suppressedUntil = new Map<string, number>();

	private readonly faulted = new Set<string>();

	private readonly disabled = new Set<string>();

	private readonly patrols = new Map<string, PatrolView>();

	private readonly cameras = new Map<string, CameraView>();

	private readonly nuisanceByCause: Record<string, number> = {};

	private weather: WeatherView | null = null;

	private feed: FeedHealthView = {
		connected: true,
		lastMessageAtMs: null,
		reconnects: 0,
		missedMessages: 0,
		unrecognisedMessages: 0,
	};

	private alarmMessages = 0;

	private nextIncident = 1;

	/**
	 * @param geoJson The site plan as GeoJSON, served unchanged through {@link siteGeoJson}.
	 * @param plan The same plan, parsed, for zone and camera names.
	 * @param siteTimeMs Site instant the demo night starts at.
	 */
	public constructor(
		private readonly geoJson: unknown,
		private readonly plan: SitePlan,
		private siteTimeMs: number,
	) {
		for (const camera of plan.cameras) {
			this.cameras.set(camera.id, { id: camera.id, healthy: true });
		}
	}

	/** Current site instant of the demo clock. */
	public get now(): number {
		return this.siteTimeMs;
	}

	/** @inheritdoc */
	public snapshot(): ControlRoomSnapshot {
		const incidents = [...this.incidents.values()];
		/**
		 * Incidents currently judged as one classification.
		 * @param classification The classification to count.
		 */
		const count = (classification: Classification): number =>
			incidents.filter((tracked) => tracked.incident.classification === classification).length;
		const nuisance = Object.values(this.nuisanceByCause).reduce((sum, value) => sum + value, 0);

		return {
			siteTimeMs: this.siteTimeMs,
			feed: { ...this.feed },
			weather: this.weather === null ? null : { ...this.weather },
			zones: this.plan.fenceZones.map((zone) => this.zoneView(zone.zone, incidents)),
			incidents: incidents
				.map((tracked) => DemoSource.view(tracked))
				.sort((left, right) => right.openedAtMs - left.openedAtMs),
			patrols: [...this.patrols.values()].map((patrol) => ({ ...patrol })),
			cameras: [...this.cameras.values()].map((camera) => ({ ...camera })),
			totals: {
				alarmMessages: this.alarmMessages,
				intrusion: count(Classification.Intrusion),
				operatorReview: count(Classification.OperatorReview),
				sensorFault: count(Classification.SensorFault),
				nuisance,
				nuisanceByCause: { ...this.nuisanceByCause },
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
		this.tracked(incidentId).acknowledged = true;
		this.publish();
	}

	/** @inheritdoc */
	public siteGeoJson(): unknown {
		return this.geoJson;
	}

	/**
	 * Draws a placeholder still for the demo, as the camera host would serve it.
	 * @param path Camera-host path, `/v1/stills/<camera>-<epoch seconds>.svg`.
	 * @throws {Error} If the path is not a still this demo issued.
	 */
	public fetchStill(path: string): Promise<CameraStill> {
		const [, camera, seconds] = STILL_PATH.exec(path) ?? [];

		if (camera === undefined || seconds === undefined) {
			return Promise.reject(new Error(`No still at "${path}"`));
		}

		const takenAt = SiteTime.clock(Number(seconds) * MS_PER_SECOND);
		const body = Buffer.from(DemoSource.stillSvg(camera, takenAt));

		return Promise.resolve({ contentType: SVG_CONTENT_TYPE, body });
	}

	/** Sends the current snapshot to every subscriber. */
	public publish(): void {
		const snapshot = this.snapshot();

		for (const listener of this.listeners) {
			listener(snapshot);
		}
	}

	/**
	 * Moves the site clock forward.
	 * @param siteTimeMs New site instant; never earlier than the current one.
	 */
	public advanceTo(siteTimeMs: number): void {
		this.siteTimeMs = siteTimeMs;
	}

	/**
	 * Records a new weather reading.
	 * @param reading Wind, gust and direction (degrees) and rain; the time is the demo clock.
	 */
	public setWeather(reading: Omit<WeatherView, "atMs">): void {
		this.weather = { ...reading, atMs: this.siteTimeMs };
	}

	/**
	 * Changes the gateway feed's health.
	 * @param change Fields to overwrite.
	 */
	public setFeed(change: Partial<FeedHealthView>): void {
		this.feed = { ...this.feed, ...change };
	}

	/**
	 * Records a nuisance incident (not raised) and dims its zones for a while.
	 * @param opening Zones, cause, summary and evidence; the classification is forced to nuisance.
	 */
	public raiseNuisance(opening: Omit<IncidentOpening, "classification">): void {
		this.open({ ...opening, classification: Classification.Nuisance });
		this.nuisanceByCause[opening.cause] = (this.nuisanceByCause[opening.cause] ?? 0) + 1;

		for (const zone of opening.zones) {
			this.suppressedUntil.set(zone, this.siteTimeMs + SUPPRESSED_FOR_MS);
		}

		this.pruneNuisance();
	}

	/**
	 * Opens an incident.
	 * @param opening What the incident is.
	 * @returns The new incident's id.
	 */
	public open(opening: IncidentOpening): string {
		const id = `inc-${String(this.nextIncident).padStart(4, "0")}`;
		const incident = new Incident(id, this.siteTimeMs, opening.classification, opening.cause);

		this.nextIncident += 1;
		incident.zones.push(...opening.zones);
		incident.evidence.push(...opening.evidence);
		incident.summary = opening.summary;
		incident.camera = opening.camera;
		this.addAlarms(incident, opening.alarms);
		this.incidents.set(id, { incident, acknowledged: false, assessing: opening.assessing ?? false });

		return id;
	}

	/**
	 * Updates an open incident.
	 * @param id The incident's id.
	 * @param change What changes.
	 */
	public change(id: string, change: IncidentChange): void {
		const tracked = this.tracked(id);
		const { incident } = tracked;

		incident.classification = change.classification ?? incident.classification;
		incident.cause = change.cause ?? incident.cause;
		incident.summary = change.summary ?? incident.summary;
		incident.zones.push(...(change.addZones ?? []));
		incident.evidence.push(...(change.addEvidence ?? []));
		incident.camera = change.camera ?? incident.camera;
		incident.updatedAt = this.siteTimeMs;
		tracked.assessing = change.assessing ?? tracked.assessing;
		this.addAlarms(incident, change.addAlarms ?? 0);

		if (change.withStill === true && incident.camera !== undefined) {
			tracked.stillUrl = `/v1/stills/${incident.camera.id}-${Math.floor(this.siteTimeMs / MS_PER_SECOND)}.svg`;
		}
	}

	/**
	 * Marks a zone as faulty.
	 * @param zone Zone name.
	 */
	public fault(zone: string): void {
		this.faulted.add(zone);
	}

	/**
	 * Marks a zone as disabled for maintenance.
	 * @param zone Zone name.
	 */
	public disable(zone: string): void {
		this.disabled.add(zone);
	}

	/**
	 * Records that a guard tag was heard on a zone now.
	 * @param tag Tag id.
	 * @param zone Zone whose reader heard it.
	 */
	public hearTag(tag: string, zone: string): void {
		this.patrols.set(tag, { tag, zone, seenAtMs: this.siteTimeMs });
	}

	/**
	 * Points a camera and optionally records what it saw.
	 * @param id Camera id.
	 * @param change Where it looks, its latest reading and whether it answers.
	 */
	public setCamera(id: string, change: Partial<Omit<CameraView, "id">>): void {
		const camera = this.cameras.get(id);

		if (camera === undefined) {
			throw new Error(`Camera ${id} is not on the site plan`);
		}

		this.cameras.set(id, { ...camera, ...change });
	}

	/**
	 * The map state of one zone. Precedence: disabled, fault, intrusion, review, assessing,
	 * suppressed, quiet; the incident behind the state is attached when there is one.
	 * @param zone Zone name.
	 * @param incidents Every tracked incident.
	 */
	private zoneView(zone: string, incidents: readonly DemoIncident[]): ZoneView {
		if (this.disabled.has(zone)) {
			return { zone, state: ZoneDisplayState.Disabled };
		}

		const open = incidents.filter(
			(tracked) =>
				tracked.incident.zones.includes(zone) && tracked.incident.classification !== Classification.Nuisance,
		);
		/**
		 * The zone's open incident of one classification, if any.
		 * @param classification The classification to look for.
		 */
		const find = (classification: Classification): DemoIncident | undefined =>
			open.find((tracked) => tracked.incident.classification === classification);
		const fault = find(Classification.SensorFault);
		const intrusion = find(Classification.Intrusion);
		const review = find(Classification.OperatorReview);

		if (this.faulted.has(zone)) {
			return DemoSource.zone(zone, ZoneDisplayState.Fault, fault);
		}

		if (intrusion !== undefined) {
			return DemoSource.zone(zone, ZoneDisplayState.Intrusion, intrusion);
		}

		if (review !== undefined) {
			return DemoSource.zone(
				zone,
				review.assessing ? ZoneDisplayState.Assessing : ZoneDisplayState.Review,
				review,
			);
		}

		if ((this.suppressedUntil.get(zone) ?? Number.NEGATIVE_INFINITY) > this.siteTimeMs) {
			return { zone, state: ZoneDisplayState.Suppressed };
		}

		return { zone, state: ZoneDisplayState.Quiet };
	}

	/**
	 * A zone view, with the incident id when an incident explains the state.
	 * @param zone Zone name.
	 * @param state Display state.
	 * @param tracked Incident behind the state, if any.
	 */
	private static zone(zone: string, state: ZoneDisplayState, tracked: DemoIncident | undefined): ZoneView {
		return tracked === undefined ? { zone, state } : { zone, state, incidentId: tracked.incident.id };
	}

	/**
	 * Adds gateway alarm ids to an incident and counts them as received.
	 * @param incident The incident.
	 * @param alarms How many alarm messages.
	 */
	private addAlarms(incident: Incident, alarms: number): void {
		for (let index = 0; index < alarms; index += 1) {
			this.alarmMessages += 1;
			incident.alarmIds.push(`msg-${String(this.alarmMessages).padStart(6, "0")}`);
		}

		this.feed.lastMessageAtMs = this.siteTimeMs;
	}

	/** Forgets the oldest nuisance incidents beyond the recent limit; the totals keep counting them. */
	private pruneNuisance(): void {
		const nuisance = [...this.incidents.values()].filter(
			(tracked) => tracked.incident.classification === Classification.Nuisance,
		);

		for (const tracked of nuisance.slice(0, Math.max(0, nuisance.length - RECENT_NUISANCE_LIMIT))) {
			this.incidents.delete(tracked.incident.id);
		}
	}

	/**
	 * Looks up a tracked incident.
	 * @param id Incident id.
	 * @throws {Error} If the demo has no such incident.
	 */
	private tracked(id: string): DemoIncident {
		const tracked = this.incidents.get(id);

		if (tracked === undefined) {
			throw new Error(`No incident "${id}"`);
		}

		return tracked;
	}

	/**
	 * The incident as the view sees it.
	 * @param tracked The tracked incident.
	 */
	private static view(tracked: DemoIncident): IncidentView {
		const { incident } = tracked;
		const view: IncidentView = {
			...incident.toWire(),
			evidence: [...incident.evidence],
			openedAtMs: incident.openedAt,
			acknowledged: tracked.acknowledged,
		};

		if (tracked.stillUrl !== undefined) {
			view.stillUrl = tracked.stillUrl;
		}

		return view;
	}

	/**
	 * A simple night-camera picture: fence, a figure, and the camera's caption.
	 * @param camera Camera id.
	 * @param takenAt Site time of day the still was taken.
	 */
	private static stillSvg(camera: string, takenAt: string): string {
		return [
			`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 360" width="640" height="360">`,
			`<rect width="640" height="360" fill="#101a14"/>`,
			`<path d="M0 250 H640 M0 150 H640" stroke="#4d6b57" stroke-width="3"/>`,
			`<path d="M0 150 V250 M80 150 V250 M160 150 V250 M240 150 V250 M320 150 V250 M400 150 V250 M480 150 V250 M560 150 V250" stroke="#4d6b57" stroke-width="2"/>`,
			`<circle cx="352" cy="148" r="16" fill="#cfe8d6"/>`,
			`<path d="M340 166 h24 l8 70 h-14 l-6 -40 l-6 40 h-14 z" fill="#cfe8d6"/>`,
			`<rect x="324" y="124" width="56" height="128" fill="none" stroke="#ff4040" stroke-width="3"/>`,
			`<text x="16" y="340" fill="#cfe8d6" font-family="monospace" font-size="20">${camera} ${takenAt} IR</text>`,
			`</svg>`,
		].join("");
	}
}
