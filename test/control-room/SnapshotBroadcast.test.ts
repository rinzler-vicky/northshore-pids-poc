import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ControlRoomSnapshot } from "@/control-room/ControlRoomSnapshot";
import { SnapshotBroadcast } from "@/control-room/SnapshotBroadcast";
import { FakeSource, snapshot } from "@test/fixtures/ControlRoomFixtures";

/** Throttle interval under test, milliseconds. */
const INTERVAL_MS = 250;

/** Changes in the long burst test. */
const BURST_CHANGES = 40;

/** Gap between changes in the long burst test: ten changes per interval. */
const BURST_GAP_MS = INTERVAL_MS / 10;

/**
 * A fixture snapshot stamped with a distinguishable site time.
 * @param siteTimeMs The marker value.
 */
function stamped(siteTimeMs: number): ControlRoomSnapshot {
	return { ...snapshot(), siteTimeMs };
}

describe("SnapshotBroadcast", () => {
	let source: FakeSource;
	let broadcast: SnapshotBroadcast;
	let received: (number | null)[];

	beforeEach(() => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
		source = new FakeSource();
		broadcast = new SnapshotBroadcast(source, INTERVAL_MS);
		received = [];
		broadcast.add((delivered) => {
			received.push(delivered.siteTimeMs);
		});
	});

	afterEach(() => {
		broadcast.close();
		vi.useRealTimers();
	});

	it("delivers the first change at once", () => {
		source.emit(stamped(1));

		expect(received).toEqual([1]);
	});

	it("holds a burst back and delivers only its latest snapshot when the interval ends", () => {
		source.emit(stamped(1));
		source.emit(stamped(2));
		source.emit(stamped(3));

		expect(received).toEqual([1]);

		vi.advanceTimersByTime(INTERVAL_MS);

		expect(received).toEqual([1, 3]);
	});

	it("never delivers more than one snapshot per interval, and always the latest last", () => {
		for (let change = 1; change <= BURST_CHANGES; change += 1) {
			source.emit(stamped(change));
			vi.advanceTimersByTime(BURST_GAP_MS);
		}

		vi.advanceTimersByTime(INTERVAL_MS);

		const burstLengthMs = BURST_CHANGES * BURST_GAP_MS;

		expect(received.length).toBeLessThanOrEqual(burstLengthMs / INTERVAL_MS + 1);
		expect(received.at(-1)).toBe(BURST_CHANGES);
	});

	it("stops listening to the source when closed", () => {
		broadcast.close();

		expect(source.listenerCount).toBe(0);
	});
});
