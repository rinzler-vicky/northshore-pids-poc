import type { ControlRoomSnapshot } from "@/control-room/ControlRoomSnapshot";
import type { ControlRoomSource } from "@/control-room/ControlRoomSource";

/** Receives throttled snapshots; one per connected browser. */
export type SnapshotListener = (snapshot: ControlRoomSnapshot) => void;

/**
 * Fans the source's change notifications out to every connected browser, at most one snapshot per
 * interval. A change that arrives inside the interval is held back and replaced by any newer one,
 * so the last snapshot of a burst is always delivered, never dropped.
 */
export class SnapshotBroadcast {
	private readonly listeners = new Set<SnapshotListener>();

	private readonly unsubscribe: () => void;

	/** Newest snapshot not yet delivered, or null when everyone is up to date. */
	private pending: ControlRoomSnapshot | null = null;

	private timer: ReturnType<typeof setTimeout> | undefined;

	/** Monotonic instant of the last delivery, milliseconds. */
	private lastDeliveredAt = Number.NEGATIVE_INFINITY;

	/**
	 * Subscribes to the source straight away; call {@link close} to let go of it.
	 * @param source Where snapshots come from.
	 * @param intervalMs Shortest gap between two deliveries, milliseconds.
	 */
	public constructor(
		source: ControlRoomSource,
		private readonly intervalMs: number,
	) {
		this.unsubscribe = source.subscribe((snapshot) => {
			this.offer(snapshot);
		});
	}

	/**
	 * Adds a browser to the broadcast.
	 * @param listener Called with each throttled snapshot; must not throw.
	 * @returns A function that removes the listener.
	 */
	public add(listener: SnapshotListener): () => void {
		this.listeners.add(listener);

		return () => {
			this.listeners.delete(listener);
		};
	}

	/** Stops listening to the source and drops any held-back snapshot. */
	public close(): void {
		clearTimeout(this.timer);
		this.timer = undefined;
		this.pending = null;
		this.listeners.clear();
		this.unsubscribe();
	}

	/**
	 * Takes a new snapshot from the source: delivers it now if the interval has passed, otherwise
	 * holds it until the interval ends.
	 * @param snapshot The source's latest full snapshot.
	 */
	private offer(snapshot: ControlRoomSnapshot): void {
		this.pending = snapshot;

		if (this.timer !== undefined) {
			return;
		}

		const wait = this.lastDeliveredAt + this.intervalMs - performance.now();

		if (wait <= 0) {
			this.deliver();

			return;
		}

		this.timer = setTimeout(() => {
			this.timer = undefined;
			this.deliver();
		}, wait);
	}

	/** Sends the held-back snapshot, if any, to every listener. */
	private deliver(): void {
		const snapshot = this.pending;

		if (snapshot === null) {
			return;
		}

		this.pending = null;
		this.lastDeliveredAt = performance.now();

		for (const listener of this.listeners) {
			listener(snapshot);
		}
	}
}
