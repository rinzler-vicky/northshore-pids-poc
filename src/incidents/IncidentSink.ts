import type { IncidentWire } from "@/incidents/Incident";

/** How long one POST may take before it is abandoned and retried, in wall-clock milliseconds. */
const REQUEST_TIMEOUT_MS = 5_000;

/** Wall-clock pauses before each retry of a failed POST, in milliseconds. */
const RETRY_DELAYS_MS = [200, 1_000, 3_000];

/** Where the engine sends its incidents; implemented by {@link IncidentSink} and by test doubles. */
export interface IncidentPublisher {
	/**
	 * Sends an incident, or an update to one already sent.
	 * @param incident The incident in the sink's format.
	 */
	publish(incident: IncidentWire): void;
}

/** Counters for the control-room view and the logs. */
export interface SinkStatus {
	/** POSTs the sink accepted. */
	sent: number;
	/** Incidents given up on after every retry failed. */
	failed: number;
}

/**
 * Sends incidents to the incident sink over HTTP. Updates to one incident are sent strictly in
 * order, one at a time, so a later update can never be overtaken by an earlier one; a failed
 * POST is retried, and if the sink stays down the failure is counted and logged, not hidden.
 */
export class IncidentSink implements IncidentPublisher {
	public readonly status: SinkStatus = { sent: 0, failed: 0 };

	private readonly chains = new Map<string, Promise<void>>();

	/**
	 * @param url Address incidents are POSTed to.
	 */
	public constructor(private readonly url: string) {}

	/**
	 * Queues an incident behind any earlier update of the same incident.
	 * @param incident The incident in the sink's format.
	 */
	public publish(incident: IncidentWire): void {
		const previous = this.chains.get(incident.incident_id) ?? Promise.resolve();
		const next = previous.then(() => this.send(incident));
		this.chains.set(incident.incident_id, next);
	}

	/** Resolves when everything queued so far has been sent or given up on. */
	public async drain(): Promise<void> {
		await Promise.all(this.chains.values());
	}

	/**
	 * POSTs one incident, retrying on failure.
	 * @param incident The incident in the sink's format.
	 */
	private async send(incident: IncidentWire): Promise<void> {
		let lastError = "";

		for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt += 1) {
			try {
				const response = await fetch(this.url, {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify(incident),
					signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
				});

				if (response.ok) {
					this.status.sent += 1;

					return;
				}

				const body = await response.text();
				lastError = `HTTP ${response.status} ${body.slice(0, 200)}`;
			} catch (error) {
				lastError = error instanceof Error ? error.message : String(error);
			}

			const delay = RETRY_DELAYS_MS[attempt];

			if (delay !== undefined) {
				await new Promise((resolve) => {
					setTimeout(resolve, delay);
				});
			}
		}

		this.status.failed += 1;
		process.stderr.write(`incident ${incident.incident_id} could not be sent: ${lastError}\n`);
	}
}
