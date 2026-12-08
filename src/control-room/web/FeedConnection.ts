import { ApiPath, SNAPSHOT_EVENT } from "@/control-room/ControlRoomApi";
import type { ControlRoomSnapshot } from "@/control-room/ControlRoomSnapshot";

/** State of the browser's own link to the control-room server (not the engine's gateway feed). */
export enum LinkState {
	/** First connection attempt in progress. */
	Connecting = "connecting",
	/** Event stream open; snapshots arrive as they change. */
	Live = "live",
	/** Stream lost; the browser is trying again and the screen shows the last snapshot received. */
	Reconnecting = "reconnecting",
}

/** Pause before re-opening a stream the browser gave up on (server answered with an error), milliseconds. */
const REOPEN_DELAY_MS = 3_000;

/**
 * Keeps an SSE stream to the server open for the life of the page and hands every snapshot to the
 * app. EventSource retries dropped connections itself; when it gives up for good, this re-opens it.
 */
export class FeedConnection {
	private source: EventSource | null = null;

	/**
	 * @param onSnapshot Called with every snapshot, in arrival order.
	 * @param onLinkState Called whenever the link state changes.
	 */
	public constructor(
		private readonly onSnapshot: (snapshot: ControlRoomSnapshot) => void,
		private readonly onLinkState: (state: LinkState) => void,
	) {}

	/** Opens the stream; call once. */
	public open(): void {
		this.onLinkState(LinkState.Connecting);
		this.connect();
	}

	/** Creates the EventSource and wires its events. */
	private connect(): void {
		const source = new EventSource(ApiPath.Events);

		this.source = source;
		source.addEventListener("open", () => {
			this.onLinkState(LinkState.Live);
		});
		source.addEventListener(SNAPSHOT_EVENT, (event) => {
			this.onSnapshot(FeedConnection.parse(event));
		});
		source.addEventListener("error", () => {
			this.onLinkState(LinkState.Reconnecting);

			if (source.readyState === EventSource.CLOSED) {
				this.reopenLater();
			}
		});
	}

	/** Replaces a stream EventSource will no longer retry with a fresh one after a pause. */
	private reopenLater(): void {
		this.source?.close();
		this.source = null;
		setTimeout(() => {
			this.connect();
		}, REOPEN_DELAY_MS);
	}

	/**
	 * Reads the snapshot out of an SSE message; the server is ours, so the shape is trusted once it is JSON.
	 * @param event A `snapshot` event from the stream.
	 * @throws {Error} If the event carries no text.
	 */
	private static parse(event: MessageEvent): ControlRoomSnapshot {
		const data: unknown = event.data;

		if (typeof data !== "string") {
			throw new Error("Snapshot event without text data");
		}

		const snapshot: unknown = JSON.parse(data);

		return snapshot as ControlRoomSnapshot;
	}
}
