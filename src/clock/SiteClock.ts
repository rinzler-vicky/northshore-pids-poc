/** A callback waiting for the site clock to reach an instant. */
interface Timer {
	/** Site instant at which to fire, epoch milliseconds. */
	at: number;
	/** What to run. */
	run: () => void;
}

/**
 * The plant's clock, advanced only by the timestamps of feed messages. The evaluation replays
 * a night at 10×, so every "after N seconds" in the engine is scheduled here, never with
 * `setTimeout`. Any message from any source advances it: a controller that has gone silent
 * cannot report its own silence, but the weather station ticking on reveals it.
 * Invariant: the clock never runs backwards; timers fire in order of their instant.
 */
export class SiteClock {
	private current: number | null = null;

	private timers: Timer[] = [];

	/** The current site instant in epoch milliseconds, or null before the first message. */
	public get now(): number | null {
		return this.current;
	}

	/**
	 * Moves the clock forward to a message's time and fires every timer that has come due.
	 * Earlier instants are ignored.
	 * @param instant Gateway receive time of a feed message, epoch milliseconds.
	 */
	public advance(instant: number): void {
		if (this.current !== null && instant <= this.current) {
			return;
		}

		this.current = instant;

		for (;;) {
			const due = this.timers[0];

			if (due === undefined || due.at > instant) {
				return;
			}

			this.timers.shift();
			due.run();
		}
	}

	/**
	 * Runs a callback once the site clock reaches an instant.
	 * @param at Site instant, epoch milliseconds.
	 * @param run What to run.
	 * @returns A function that cancels the timer.
	 */
	public at(at: number, run: () => void): () => void {
		const timer: Timer = { at, run };
		const position = this.timers.findIndex((other) => other.at > at);

		if (position === -1) {
			this.timers.push(timer);
		} else {
			this.timers.splice(position, 0, timer);
		}

		return () => {
			this.timers = this.timers.filter((other) => other !== timer);
		};
	}
}
