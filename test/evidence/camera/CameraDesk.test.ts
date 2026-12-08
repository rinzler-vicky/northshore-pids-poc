import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SiteClock } from "@/clock/SiteClock";
import type { CameraReading } from "@/evidence/camera/CameraClient";
import { CameraDesk, type CameraRequest } from "@/evidence/camera/CameraDesk";
import { CAMERA_FRAME_MS, RULES, SCENES, SECOND_MS, SITE, ScriptedCamera, night } from "@test/fixtures/FeedFixtures";

/** Wall-clock time let pass per 3 s site frame: a little over the desk's 120 ms poll. */
const WALL_PER_FRAME_MS = 150;

/** Age past which a queued request is dropped, from the rules. */
const MAX_AGE_MS = RULES.milliseconds("cameraTaskMaxAgeSeconds");

/** Longest a look may run in site time, from the rules. */
const WINDOW_MS = RULES.milliseconds("cameraWindowSeconds");

/** Frames of a full look, from the rules. */
const FULL_LOOK = RULES.value("cameraReadings");

/** A request under test with everything the desk told it. */
interface Tracked {
	request: CameraRequest;
	readings: CameraReading[];
	/** Each `onDone` argument, in order; exactly one is expected. */
	done: boolean[];
	/** Set to make `isCancelled` answer true. */
	cancel: () => void;
}

/** Options for {@link tracked}. */
interface TrackedOptions {
	/** Site instant the request was made; the clock's now by default. */
	requestedAt?: number;
	/** Frames wanted before the look ends; unlimited by default. */
	frames?: number;
	/** Camera to ask; the zone's own camera by default. */
	camera?: string;
}

describe("CameraDesk", () => {
	let clock: SiteClock;
	let camera: ScriptedCamera;
	let desk: CameraDesk;

	/**
	 * Builds a request that records what the desk does with it.
	 * @param zone Zone to look at.
	 * @param priority Request priority (the alarm level).
	 * @param options Request time, frames wanted and camera.
	 */
	function tracked(zone: string, priority: number, options: TrackedOptions = {}): Tracked {
		const readings: CameraReading[] = [];
		const done: boolean[] = [];
		let cancelled = false;
		const frames = options.frames ?? Number.POSITIVE_INFINITY;
		const cameraId = options.camera ?? SITE.zone(zone)?.camera;

		if (cameraId === undefined || cameraId === null) {
			throw new Error(`No camera covers ${zone}; name one in the options`);
		}

		const request: CameraRequest = {
			camera: cameraId,
			zone,
			priority,
			requestedAt: options.requestedAt ?? clock.now ?? night(0),
			onReading: (reading) => readings.push(reading),
			onDone: (completed) => done.push(completed),
			isCancelled: () => cancelled,
			wantsMore: (framesTaken) => framesTaken < frames,
		};

		return {
			request,
			readings,
			done,
			cancel: () => {
				cancelled = true;
			},
		};
	}

	/**
	 * Lets site time and wall time run together, one camera frame at a time.
	 * @param seconds Site seconds to run.
	 */
	async function run(seconds: number): Promise<void> {
		const steps = Math.ceil((seconds * SECOND_MS) / CAMERA_FRAME_MS);

		for (let step = 0; step < steps; step += 1) {
			clock.advance((clock.now ?? night(0)) + CAMERA_FRAME_MS);
			await vi.advanceTimersByTimeAsync(WALL_PER_FRAME_MS);
		}
	}

	/**
	 * Zones the camera was pointed at, in order.
	 */
	function looked(): string[] {
		return camera.looks.map((look) => look.zone);
	}

	beforeEach(() => {
		vi.useFakeTimers();
		vi.spyOn(process.stderr, "write").mockReturnValue(true);
		clock = new SiteClock();
		clock.advance(night(0));
		camera = new ScriptedCamera({ Z12: SCENES.intruder });
		camera.follow(() => clock.now);
		desk = new CameraDesk(camera, clock, RULES, () => undefined);
		desk.register(SITE.cameraIds());
	});

	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	it("serves waiting requests strongest first", async () => {
		const first = tracked("Z10", 50, { frames: 1 });
		const weaker = tracked("Z11", 40, { frames: 1 });
		const stronger = tracked("Z12", 65, { frames: 1 });
		desk.request(first.request);
		desk.request(weaker.request);
		desk.request(stronger.request);
		await run(15);

		expect(looked()).toEqual(["Z10", "Z12", "Z11"]);
		expect([first.done, weaker.done, stronger.done]).toEqual([[true], [true], [true]]);
	});

	it("delivers each frame once, only for the zone asked about", async () => {
		const look = tracked("Z12", 80, { frames: FULL_LOOK });
		desk.request(look.request);
		await run(30);
		const instants = look.readings.map((reading) => reading.at);

		expect(look.readings).toHaveLength(FULL_LOOK);
		expect(new Set(instants).size).toBe(FULL_LOOK);
		expect(look.readings.every((reading) => reading.zone === "Z12" && reading.label === "person")).toBe(true);
	});

	it("drops a request older than the age rule without pointing the camera", async () => {
		const stale = tracked("Z12", 80, { requestedAt: night(0) - MAX_AGE_MS - 1 });
		const justInTime = tracked("Z11", 80, { requestedAt: night(0) - MAX_AGE_MS, frames: 1 });
		desk.request(stale.request);
		desk.request(justInTime.request);
		await run(6);

		expect(stale.done).toEqual([false]);
		expect(justInTime.done).toEqual([true]);
		expect(looked()).toEqual(["Z11"]);
	});

	it("drops a request that went stale while the camera was busy", async () => {
		const busy = tracked("Z10", 60, { frames: FULL_LOOK });
		const waiting = tracked("Z11", 50, { requestedAt: night(0) - MAX_AGE_MS / 2 });
		desk.request(busy.request);
		desk.request(waiting.request);
		await run(45);

		expect(busy.done).toEqual([true]);
		expect(waiting.done).toEqual([false]);
		expect(looked()).toEqual(["Z10"]);
	});

	it("lets a strong alarm pre-empt a weak alarm's look", async () => {
		const weak = tracked("Z10", 50, { frames: FULL_LOOK });
		desk.request(weak.request);
		await run(6);
		const strong = tracked("Z12", 85, { frames: 3 });
		desk.request(strong.request);
		await run(30);

		expect(looked()).toEqual(["Z10", "Z12"]);
		expect(weak.done).toEqual([true]);
		expect(weak.readings.length).toBeLessThan(FULL_LOOK);
		expect(strong.readings).toHaveLength(3);
	});

	it("does not let a request below the strong level pre-empt a look", async () => {
		const weak = tracked("Z10", 50, { frames: FULL_LOOK });
		desk.request(weak.request);
		await run(6);
		const less = tracked("Z11", 65, { frames: 1 });
		desk.request(less.request);
		await run(40);

		expect(weak.readings).toHaveLength(FULL_LOOK);
		expect(looked()).toEqual(["Z10", "Z11"]);
	});

	it("ends a look when its site-time window runs out", async () => {
		const endless = tracked("Z12", 80);
		desk.request(endless.request);
		await run(60);

		expect(endless.done).toEqual([true]);
		expect(endless.readings.length).toBeLessThanOrEqual(WINDOW_MS / CAMERA_FRAME_MS + 1);
	});

	it("waits out a camera that answers busy", async () => {
		camera.answerBusy(2);
		const look = tracked("Z12", 80, { frames: 1 });
		desk.request(look.request);
		await run(12);

		expect(looked()).toEqual(["Z12", "Z12", "Z12"]);
		expect(look.done).toEqual([true]);
	});

	it("calls onDone exactly once for every request, however it ends", async () => {
		const served = tracked("Z12", 80, { frames: 2 });
		const cancelledWhileWaiting = tracked("Z11", 70, { frames: 2 });
		const cancelledWhileLooking = tracked("Z15", 60);
		const notCovered = tracked("Z20", 60, { camera: "C4" });
		desk.request(served.request);
		desk.request(cancelledWhileWaiting.request);
		desk.request(cancelledWhileLooking.request);
		desk.request(notCovered.request);
		cancelledWhileWaiting.cancel();
		await run(6);
		cancelledWhileLooking.cancel();
		await run(30);

		expect(served.done).toEqual([true]);
		expect(cancelledWhileWaiting.done).toEqual([false]);
		expect(cancelledWhileLooking.done).toHaveLength(1);
		expect(notCovered.done).toEqual([false]);
		expect(notCovered.readings).toEqual([]);
	});

	it("marks a camera whose API throws unhealthy and still finishes the request", async () => {
		camera.failWith(new Error("connection refused"));
		const look = tracked("Z12", 80);
		desk.request(look.request);
		await run(3);
		const view = desk.cameraViews().find((candidate) => candidate.id === "C4");

		expect(look.done).toEqual([false]);
		expect(view?.healthy).toBe(false);
	});

	it("shows every registered camera as healthy before its first request", () => {
		expect(desk.cameraViews()).toHaveLength(SITE.cameraIds().length);
		expect(desk.cameraViews().every((view) => view.healthy)).toBe(true);
	});
});
