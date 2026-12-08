import type { SiteClock } from "@/clock/SiteClock";
import type { CameraView } from "@/control-room/ControlRoomSnapshot";
import { type CameraReading, LookOutcome, type LookResult } from "@/evidence/camera/CameraClient";
import type { Rules } from "@/incidents/Rules";

/**
 * Wall-clock gap between detection reads, in milliseconds. The camera publishes a new reading
 * every 3 s of site time (300 ms of wall time at the evaluation's 10×); reading faster than
 * that only returns the same reading, which is recognised by its timestamp and skipped.
 */
const POLL_INTERVAL_MS = 120;

/**
 * How far a frame's timestamp may be from the site clock and still count, in site milliseconds.
 * Frames run up to 5 s ahead of the feed (measured), so 20 s is generous. A frame further off
 * comes from a camera that is following another feed, and showing "nothing" there says nothing
 * about the fence here.
 */
const MAX_FRAME_SKEW_MS = 20_000;

/** Wall-clock gap before asking a busy camera again, in milliseconds. */
const BUSY_RETRY_MS = 150;

/** How many times a busy camera is asked again before the request is given up. */
const BUSY_RETRIES = 12;

/**
 * Longest wall-clock time one request may hold a camera, in milliseconds. A safety net for a
 * stalled feed, where the site clock that normally ends a request has stopped moving.
 */
const WALL_LIMIT_MS = 40_000;

/** What the engine needs from the camera API; implemented by {@link CameraClient} and by test doubles. */
export interface CameraPort {
	/**
	 * Asks a camera to point at a zone.
	 * @param camera Camera id.
	 * @param zone Zone name.
	 */
	look(camera: string, zone: string): Promise<LookResult>;

	/**
	 * Reads what a camera sees now; null while it is moving.
	 * @param camera Camera id.
	 */
	detection(camera: string): Promise<CameraReading | null>;
}

/** A request to look at a zone on behalf of one incident. */
export interface CameraRequest {
	camera: string;
	zone: string;
	/** Higher goes first. The engine uses the alarm level, so the least explainable hit is seen first. */
	priority: number;
	/** Site instant the request was made. */
	requestedAt: number;
	/** Called with each new reading as it arrives. */
	onReading: (reading: CameraReading) => void;
	/**
	 * Called exactly once when the camera has finished with the request.
	 * @param completed False when the camera never got to it or could not be read.
	 */
	onDone: (completed: boolean) => void;
	/** Whether the incident no longer needs the camera; checked between steps. */
	isCancelled: () => boolean;
	/**
	 * Whether the look should go on after the frames taken so far. Lets a look at a weak alarm
	 * end after a few empty frames, and one that has seen something run its full length.
	 * @param framesTaken Readings delivered to `onReading` so far.
	 */
	wantsMore: (framesTaken: number) => boolean;
}

/**
 * Shares the eight PTZ cameras between the alarms that want them. Each camera can point at one
 * zone at a time and one camera covers up to five zones, so requests queue per camera and the
 * strongest alarm goes first; a request that has waited too long is dropped rather than served
 * late, because the camera keeps no recordings and the moment has passed.
 * Invariant: every request's `onDone` is called exactly once.
 */
export class CameraDesk {
	private readonly queues = new Map<string, CameraRequest[]>();

	private readonly working = new Set<string>();

	private readonly views = new Map<string, CameraView>();

	/**
	 * @param port The camera API.
	 * @param clock Site clock, used to age requests and bound each look.
	 * @param rules Thresholds for readings per look, look window and request age.
	 * @param onChange Called when a camera's displayed state changes.
	 */
	public constructor(
		private readonly port: CameraPort,
		private readonly clock: SiteClock,
		private readonly rules: Rules,
		private readonly onChange: () => void,
	) {}

	/**
	 * Registers the cameras so that they appear in the view before their first request.
	 * @param cameras Camera ids.
	 */
	public register(cameras: readonly string[]): void {
		for (const id of cameras) {
			this.views.set(id, { id, healthy: true });
		}
	}

	/**
	 * Queues a look and starts the camera if it is idle.
	 * @param request What to look at and where the readings go.
	 */
	public request(request: CameraRequest): void {
		const queue = this.queues.get(request.camera) ?? [];
		queue.push(request);
		this.queues.set(request.camera, queue);

		if (!this.working.has(request.camera)) {
			void this.work(request.camera);
		}
	}

	/** Each camera's current task and health, for the control-room view. */
	public cameraViews(): CameraView[] {
		return [...this.views.values()];
	}

	/**
	 * Serves one camera's queue until it is empty.
	 * @param camera Camera id.
	 */
	private async work(camera: string): Promise<void> {
		this.working.add(camera);

		for (;;) {
			const request = this.next(camera);

			if (request === undefined) {
				break;
			}

			let completed = false;

			try {
				completed = await this.serve(request);
				this.setView(camera, { healthy: true });
			} catch (error) {
				const reason = error instanceof Error ? error.message : String(error);
				process.stderr.write(`camera ${camera} failed on ${request.zone}: ${reason}\n`);
				this.setView(camera, { healthy: false });
			}

			request.onDone(completed);
		}

		this.working.delete(camera);
	}

	/**
	 * Takes the most urgent live request off a camera's queue, discarding cancelled and stale ones.
	 * @param camera Camera id.
	 */
	private next(camera: string): CameraRequest | undefined {
		const queue = this.queues.get(camera) ?? [];
		const now = this.clock.now ?? 0;
		const maxAge = this.rules.milliseconds("cameraTaskMaxAgeSeconds");
		const live: CameraRequest[] = [];

		for (const request of queue) {
			if (request.isCancelled() || now - request.requestedAt > maxAge) {
				request.onDone(false);
			} else {
				live.push(request);
			}
		}

		live.sort((first, second) => second.priority - first.priority);
		const chosen = live.shift();
		this.queues.set(camera, live);

		return chosen;
	}

	/**
	 * Points the camera and collects readings for one request.
	 * @param request The request to serve.
	 * @returns Whether at least one reading of the right zone was taken.
	 */
	private async serve(request: CameraRequest): Promise<boolean> {
		const startedWall = Date.now();
		const startedSite = this.clock.now ?? request.requestedAt;
		const moving = await this.point(request);

		if (!moving) {
			return false;
		}

		this.setView(request.camera, { zone: request.zone });
		const windowMs = this.rules.milliseconds("cameraWindowSeconds");
		const seen = new Set<number>();

		while (request.wantsMore(seen.size) && !request.isCancelled()) {
			const siteElapsed = (this.clock.now ?? startedSite) - startedSite;
			const outOfTime = siteElapsed > windowMs || Date.now() - startedWall > WALL_LIMIT_MS;

			if (outOfTime || this.strongerRequestWaiting(request)) {
				break;
			}

			const reading = await this.port.detection(request.camera);
			const now = this.clock.now;
			const current = reading !== null && now !== null && Math.abs(reading.at - now) <= MAX_FRAME_SKEW_MS;
			const fresh = reading !== null && current && reading.zone === request.zone && !seen.has(reading.at);

			if (fresh) {
				seen.add(reading.at);
				this.setView(request.camera, { lastReading: CameraDesk.evidence(reading) });
				request.onReading(reading);
			}

			await CameraDesk.pause(POLL_INTERVAL_MS);
		}

		return seen.size > 0;
	}

	/**
	 * Whether a strong alarm is waiting for the camera this request holds. A strong hit may be
	 * a person who will be gone in a minute; a weaker alarm's look gives way to it.
	 * @param current The request being served.
	 */
	private strongerRequestWaiting(current: CameraRequest): boolean {
		const strongLevel = this.rules.value("strongAlarmLevel");
		const queue = this.queues.get(current.camera) ?? [];

		return queue.some(
			(waiting) =>
				!waiting.isCancelled() && waiting.priority >= strongLevel && waiting.priority > current.priority,
		);
	}

	/**
	 * Sends the look, waiting out a camera that is still moving, and waits for it to arrive.
	 * @param request The request being served.
	 * @returns False when the camera cannot see the zone or stayed busy.
	 */
	private async point(request: CameraRequest): Promise<boolean> {
		for (let attempt = 0; attempt < BUSY_RETRIES; attempt += 1) {
			const look = await this.port.look(request.camera, request.zone);

			if (look.outcome === LookOutcome.NotCovered) {
				return false;
			}

			if (look.outcome === LookOutcome.Moving) {
				/** Milliseconds in one second: `eta_s` is in seconds of wall time at the current replay speed. */
				const msPerSecond = 1000;
				await CameraDesk.pause(look.etaSeconds * msPerSecond);

				return true;
			}

			await CameraDesk.pause(BUSY_RETRY_MS);
		}

		return false;
	}

	/**
	 * Updates what the view shows for a camera and announces the change.
	 * @param camera Camera id.
	 * @param change Fields to replace.
	 */
	private setView(camera: string, change: Partial<CameraView>): void {
		const current = this.views.get(camera) ?? { id: camera, healthy: true };
		this.views.set(camera, { ...current, ...change });
		this.onChange();
	}

	/**
	 * Reduces a reading to the form incidents and the view carry.
	 * @param reading A camera reading.
	 */
	private static evidence(reading: CameraReading): { id: string; label: string; confidence: number } {
		return { id: reading.camera, label: reading.label, confidence: reading.confidence };
	}

	/**
	 * Waits in wall-clock time. The camera API is a real HTTP service, so its travel time and
	 * polling are the one part of the engine that has to wait on the wall clock.
	 * @param ms Milliseconds to wait.
	 */
	private static pause(ms: number): Promise<void> {
		return new Promise((resolve) => {
			setTimeout(resolve, ms);
		});
	}
}
