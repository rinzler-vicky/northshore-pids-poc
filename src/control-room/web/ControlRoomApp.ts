import { acknowledgePath, ApiPath } from "@/control-room/ControlRoomApi";
import type { ControlRoomSnapshot } from "@/control-room/ControlRoomSnapshot";
import type { SitePlan } from "@/control-room/SitePlan";
import { AttentionList } from "@/control-room/web/AttentionList";
import { AttentionQueue } from "@/control-room/web/AttentionQueue";
import * as Dom from "@/control-room/web/Dom";
import { FeedConnection, LinkState } from "@/control-room/web/FeedConnection";
import { FenceMap } from "@/control-room/web/FenceMap";
import { IncidentDetail } from "@/control-room/web/IncidentDetail";
import { Selection } from "@/control-room/web/Selection";
import { StatusBar } from "@/control-room/web/StatusBar";
import { OPERATOR_FACING } from "@/incidents/Classification";

/** Keys that move through the queue, and by how many places. */
const QUEUE_STEPS: Readonly<Record<string, number>> = { ArrowDown: 1, ArrowUp: -1 };

/** Keys that acknowledge the selected incident. */
const ACKNOWLEDGE_KEYS: ReadonlySet<string> = new Set(["Enter", " "]);

/** Elements that handle Enter and Space themselves; the global shortcut must leave them alone. */
const SELF_ACTIVATING = "button, summary, a, input, select, textarea, [role='button']";

/**
 * The control-room page: loads the site plan, keeps the latest snapshot from the event stream, owns
 * the selection, and redraws the status bar, map, queue and detail panel whenever either changes.
 * Start it with {@link start}.
 */
export class ControlRoomApp {
	private snapshot: ControlRoomSnapshot | null = null;

	private link = LinkState.Connecting;

	/** The last acknowledgement failure, shown in the banner until the next acknowledgement succeeds. */
	private failure: string | null = null;

	private readonly selection = new Selection();

	private readonly map: FenceMap;

	private readonly queue: AttentionList;

	private readonly detail: IncidentDetail;

	/**
	 * @param plan The validated site plan from the server.
	 * @param statusBar The status bar, already showing that the page is connecting.
	 */
	private constructor(
		plan: SitePlan,
		private readonly statusBar: StatusBar,
	) {
		this.map = new FenceMap(Dom.required("map"), plan, (zone) => {
			this.chooseZone(zone);
		});
		this.queue = new AttentionList(Dom.required("queue"), {
			select: (incidentId) => {
				this.selection.chooseIncident(incidentId);
				this.render();
			},
			acknowledge: (incidentId) => {
				this.acknowledge(incidentId);
			},
		});
		this.detail = new IncidentDetail(Dom.required("detail"), plan, (incidentId) => {
			this.acknowledge(incidentId);
		});
		FenceMap.legend(Dom.required("legend"));
	}

	/**
	 * Loads the site plan, draws the page and opens the event stream.
	 * @throws {Error} If the site plan cannot be loaded; the banner says so first.
	 */
	public static async start(): Promise<ControlRoomApp> {
		const statusBar = new StatusBar(Dom.required("status-bar"), Dom.required("banner"));

		statusBar.render(null, LinkState.Connecting, []);

		const plan = await ControlRoomApp.loadPlan(statusBar);
		const app = new ControlRoomApp(plan, statusBar);
		const feed = new FeedConnection(
			(snapshot) => {
				app.snapshot = snapshot;
				app.render();
			},
			(state) => {
				app.link = state;
				app.render();
			},
		);

		document.addEventListener("keydown", (event) => {
			app.onKey(event);
		});
		feed.open();

		return app;
	}

	/**
	 * Fetches the site plan, reporting a failure in the banner before rethrowing it.
	 * @param statusBar Where to report a failure.
	 */
	private static async loadPlan(statusBar: StatusBar): Promise<SitePlan> {
		try {
			const response = await fetch(ApiPath.Site);

			if (!response.ok) {
				throw new Error(`server answered ${response.status}`);
			}

			const plan: unknown = await response.json();

			return plan as SitePlan;
		} catch (error) {
			statusBar.render(null, LinkState.Connecting, [
				`Could not load the site plan: ${String(error)}. Reload the page.`,
			]);
			throw error;
		}
	}

	/** Redraws everything from the latest snapshot and the selection. */
	private render(): void {
		const snapshot = this.snapshot;
		const notices: string[] = [];

		if (snapshot !== null) {
			notices.push(...this.map.render(snapshot, this.selection.zones(snapshot)));
			this.queue.render(snapshot, this.selection.incidentId);
			this.detail.render(snapshot, this.selection);
		}

		if (this.failure !== null) {
			notices.push(this.failure);
		}

		this.statusBar.render(snapshot, this.link, notices);
	}

	/**
	 * Selects a zone clicked on the map, with the incident behind its state.
	 * @param zone Zone name.
	 */
	private chooseZone(zone: string): void {
		const view = this.snapshot?.zones.find((candidate) => candidate.zone === zone);

		this.selection.chooseZone(zone, view?.incidentId ?? null);
		this.render();
	}

	/**
	 * Keyboard shortcuts: arrows move through the open queue, Enter or Space acknowledges the selection.
	 * @param event A keydown anywhere on the page.
	 */
	private onKey(event: KeyboardEvent): void {
		const step = QUEUE_STEPS[event.key];

		if (step !== undefined) {
			event.preventDefault();
			this.moveInQueue(step);

			return;
		}

		const selfActivating = event.target instanceof Element && event.target.closest(SELF_ACTIVATING) !== null;

		if (!ACKNOWLEDGE_KEYS.has(event.key) || selfActivating) {
			return;
		}

		const incident = this.snapshot === null ? null : this.selection.incident(this.snapshot);

		if (incident !== null && OPERATOR_FACING.has(incident.classification) && !incident.acknowledged) {
			event.preventDefault();
			this.acknowledge(incident.incident_id);
		}
	}

	/**
	 * Moves the selection through the open queue and puts keyboard focus on the selected card.
	 * @param step +1 for the next incident, -1 for the previous one.
	 */
	private moveInQueue(step: number): void {
		if (this.snapshot === null) {
			return;
		}

		const { open } = new AttentionQueue(this.snapshot.incidents);
		const current = open.findIndex((incident) => incident.incident_id === this.selection.incidentId);
		const target = current === -1 ? (step > 0 ? 0 : open.length - 1) : current + step;
		const next = open[Math.min(Math.max(target, 0), open.length - 1)];

		if (next === undefined) {
			return;
		}

		this.selection.chooseIncident(next.incident_id);
		this.render();
		document.querySelector<HTMLElement>(`[data-incident="${CSS.escape(next.incident_id)}"]`)?.focus();
	}

	/**
	 * Sends an acknowledgement; the server's next snapshot shows the result. When the acknowledged
	 * incident was selected, the selection moves on to the next open incident.
	 * @param incidentId The incident to acknowledge.
	 */
	private acknowledge(incidentId: string): void {
		this.post(incidentId).catch((error: unknown) => {
			this.failure = `Acknowledge failed: ${String(error)}`;
			this.render();
		});
	}

	/**
	 * Posts the acknowledgement and advances the selection on success.
	 * @param incidentId The incident to acknowledge.
	 * @throws {Error} If the server cannot be reached or refuses.
	 */
	private async post(incidentId: string): Promise<void> {
		const open = this.snapshot === null ? [] : new AttentionQueue(this.snapshot.incidents).open;
		const position = open.findIndex((incident) => incident.incident_id === incidentId);
		const following = open[position + 1] ?? open[position - 1];
		const response = await fetch(acknowledgePath(incidentId), { method: "POST" });

		if (!response.ok) {
			const reason = await response.text();

			throw new Error(`server answered ${response.status} ${reason}`);
		}

		this.failure = null;

		if (this.selection.incidentId === incidentId && following !== undefined) {
			this.selection.chooseIncident(following.incident_id);
		}

		this.render();
	}
}
