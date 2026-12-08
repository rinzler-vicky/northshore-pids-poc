import WebSocket from "ws";

/**
 * How long a connection may stay silent, in wall-clock milliseconds, before it is treated as
 * dead. Controllers heartbeat every 10 s of site time, so even at 1× a healthy feed is never
 * quiet this long. This is the one place the engine uses the wall clock: a dead socket sends
 * no timestamps to measure with.
 */
const IDLE_LIMIT_MS = 25_000;

/**
 * Age at which a connection is joined by its successor, in wall-clock milliseconds. The gateway
 * was observed to drop every connection about 46 s after it opens (16 s after its 30 s ping),
 * whatever the client answers; opening the next one first means no message falls in the gap.
 */
const HANDOVER_AGE_MS = 32_000;

/** First pause before reconnecting after a connection that delivered nothing, in milliseconds. */
const FIRST_RETRY_DELAY_MS = 250;

/** Longest pause between reconnect attempts, in milliseconds. */
const MAX_RETRY_DELAY_MS = 5_000;

/** How many recent message ids are remembered to drop duplicates across overlapping connections. */
const REMEMBERED_IDS = 20_000;

/** Counters describing the feed's health, for the control-room view. */
export interface FeedClientStatus {
	/** Whether at least one connection is open. */
	connected: boolean;
	/** Connections opened after the first. */
	reconnects: number;
	/** Messages known to be missed: gaps in the gateway's id sequence. */
	missedMessages: number;
}

/** What the client needs from its owner. */
export interface FeedClientOptions {
	/**
	 * Address to connect to. Called for every connection with the gateway timestamp of the last
	 * message received (null before the first), so a history replay can resume where it stopped.
	 */
	url: (lastGatewayTime: string | null) => string;
	/**
	 * Whether to open each connection's successor before it dies. Right for the live stream,
	 * where every connection shows the same night; wrong for a history replay, where each
	 * connection starts its own replay.
	 */
	overlap: boolean;
	/** Receives each new frame's text exactly once, in arrival order. */
	onFrame: (frame: string) => void;
	/** Called whenever {@link FeedClientStatus} changes. */
	onStatus: (status: FeedClientStatus) => void;
	/** Called when the gateway ends the feed with a normal close and no successor is wanted. */
	onEnd?: () => void;
}

/**
 * Keeps the feed flowing from the integration gateway. Connections there are short-lived, so
 * the client overlaps each connection with its successor and drops duplicate messages by id;
 * if a connection still dies without one, it reconnects at once, backing off only while the
 * gateway is unreachable.
 * Invariant: every frame is delivered to `onFrame` at most once.
 */
export class FeedClient {
	private readonly sockets = new Set<WebSocket>();

	private readonly seenIds = new Set<string>();

	private readonly status: FeedClientStatus = { connected: false, reconnects: 0, missedMessages: 0 };

	private lastGatewayTime: string | null = null;

	private lastSequence: number | null = null;

	private retryDelayMs = FIRST_RETRY_DELAY_MS;

	private connectionsOpened = 0;

	private stopped = false;

	/**
	 * @param options Where to connect and where frames and status go.
	 */
	public constructor(private readonly options: FeedClientOptions) {}

	/** Opens the first connection. */
	public start(): void {
		this.connect();
	}

	/** Closes every connection and stops reconnecting. */
	public stop(): void {
		this.stopped = true;

		for (const socket of this.sockets) {
			socket.terminate();
		}
	}

	/** Opens one connection and wires its lifecycle. */
	private connect(): void {
		if (this.stopped) {
			return;
		}

		const socket = new WebSocket(this.options.url(this.lastGatewayTime));
		let framesReceived = 0;
		let idleTimer: NodeJS.Timeout | undefined;
		let handoverTimer: NodeJS.Timeout | undefined;

		/** Restarts the silence watchdog for this connection. */
		const watchIdle = (): void => {
			clearTimeout(idleTimer);
			idleTimer = setTimeout(() => {
				socket.terminate();
			}, IDLE_LIMIT_MS);
		};

		this.sockets.add(socket);
		watchIdle();

		socket.on("open", () => {
			this.connectionsOpened += 1;
			this.status.connected = true;
			this.status.reconnects = Math.max(0, this.connectionsOpened - 1);
			this.options.onStatus({ ...this.status });

			if (this.options.overlap) {
				handoverTimer = setTimeout(() => {
					this.connect();
				}, HANDOVER_AGE_MS);
			}
		});

		socket.on("message", (data: Buffer) => {
			framesReceived += 1;
			this.retryDelayMs = FIRST_RETRY_DELAY_MS;
			watchIdle();
			this.accept(data.toString("utf8"));
		});

		socket.on("error", (error: Error) => {
			process.stderr.write(`feed connection error: ${error.message}\n`);
		});

		socket.on("close", (code: number) => {
			clearTimeout(idleTimer);
			clearTimeout(handoverTimer);
			this.sockets.delete(socket);
			this.onClosed(code, framesReceived);
		});
	}

	/**
	 * Reacts to a connection ending: reconnect unless a successor is already carrying the feed.
	 * @param code WebSocket close code.
	 * @param framesReceived Frames the connection delivered in its life.
	 */
	private onClosed(code: number, framesReceived: number): void {
		const stillConnected = [...this.sockets].some((socket) => socket.readyState === WebSocket.OPEN);
		this.status.connected = stillConnected;
		this.options.onStatus({ ...this.status });

		if (this.stopped || this.sockets.size > 0) {
			return;
		}

		/** Close code for a normal, intentional close (RFC 6455 section 7.4.1): the replay is over. */
		const normalClose = 1000;

		if (code === normalClose && this.options.onEnd !== undefined) {
			this.options.onEnd();

			return;
		}

		if (framesReceived > 0) {
			this.connect();

			return;
		}

		setTimeout(() => {
			this.connect();
		}, this.retryDelayMs);
		this.retryDelayMs = Math.min(this.retryDelayMs * 2, MAX_RETRY_DELAY_MS);
	}

	/**
	 * Delivers a frame unless its id was already seen, and tracks gaps in the id sequence.
	 * @param frame Text of one WebSocket message.
	 */
	private accept(frame: string): void {
		const id = /"id"\s*:\s*"([^"]+)"/u.exec(frame)?.[1];
		const gatewayTime = /"gw_ts"\s*:\s*"([^"]+)"/u.exec(frame)?.[1];

		if (id !== undefined) {
			if (this.seenIds.has(id)) {
				return;
			}

			this.remember(id);
			this.trackSequence(id);
		}

		if (gatewayTime !== undefined) {
			this.lastGatewayTime = gatewayTime;
		}

		this.options.onFrame(frame);
	}

	/**
	 * Remembers an id, forgetting the oldest once the memory is full.
	 * @param id Gateway message id.
	 */
	private remember(id: string): void {
		this.seenIds.add(id);

		if (this.seenIds.size > REMEMBERED_IDS) {
			const oldest = this.seenIds.values().next().value;

			if (oldest !== undefined) {
				this.seenIds.delete(oldest);
			}
		}
	}

	/**
	 * Counts messages missed between this id and the previous one. Gateway ids are a running
	 * sequence (`m-0002410`, `m-0002411`, …), so a jump forward means messages were lost.
	 * @param id Gateway message id.
	 */
	private trackSequence(id: string): void {
		const digits = /(\d+)$/u.exec(id)?.[1];

		if (digits === undefined) {
			return;
		}

		const sequence = Number(digits);

		if (this.lastSequence !== null && sequence > this.lastSequence + 1) {
			this.status.missedMessages += sequence - this.lastSequence - 1;
			this.options.onStatus({ ...this.status });
		}

		if (this.lastSequence === null || sequence > this.lastSequence) {
			this.lastSequence = sequence;
		}
	}
}
