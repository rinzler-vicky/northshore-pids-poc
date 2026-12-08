import type { ControlRoomSnapshot, IncidentView } from "@/control-room/ControlRoomSnapshot";
import { AttentionQueue, type NotRaisedGroup } from "@/control-room/web/AttentionQueue";
import * as Dom from "@/control-room/web/Dom";
import * as Presentation from "@/control-room/web/Presentation";

/** What the list asks the app to do when the operator clicks. */
export interface QueueActions {
	/**
	 * Select an incident in the list, on the map and in the detail panel.
	 * @param incidentId The incident clicked.
	 */
	select(incidentId: string): void;

	/**
	 * Acknowledge an incident.
	 * @param incidentId The incident whose Acknowledge button was pressed.
	 */
	acknowledge(incidentId: string): void;
}

/** Most nuisance incidents listed per cause; the rest are counted, not listed, to keep the column short. */
const NOT_RAISED_LISTED_PER_CAUSE = 15;

/**
 * The right-hand column: the operator's queue (intrusion, then review, then sensor fault; newest
 * first), acknowledged items folded away, and the collapsed "not raised" list grouped by cause so
 * the operator can see what was filtered and why.
 */
export class AttentionList {
	/** Whether the operator opened the acknowledged fold; kept across redraws. */
	private acknowledgedOpen = false;

	/** Whether the operator opened the not-raised fold; kept across redraws. */
	private notRaisedOpen = false;

	/**
	 * @param container Element the column is drawn into.
	 * @param actions What clicks do.
	 */
	public constructor(
		private readonly container: HTMLElement,
		private readonly actions: QueueActions,
	) {}

	/**
	 * Redraws the column. Keyboard focus stays on the selected card if it was inside the column.
	 * @param snapshot Latest snapshot.
	 * @param selectedId Selected incident, or null.
	 */
	public render(snapshot: ControlRoomSnapshot, selectedId: string | null): void {
		const hadFocus = this.container.contains(document.activeElement);
		const queue = new AttentionQueue(snapshot.incidents);
		const now = snapshot.siteTimeMs;
		const openList =
			queue.open.length === 0
				? Dom.element("p", { className: "queue__empty", text: "✓ Nothing needs you right now." })
				: this.cards(queue.open, selectedId, now);

		this.container.replaceChildren(
			Dom.element("p", { className: "queue__count", text: `${queue.open.length} open` }),
			openList,
			this.acknowledgedFold(queue.acknowledged, selectedId, now),
			this.notRaisedFold(snapshot, queue.notRaised, selectedId),
		);

		if (hadFocus) {
			this.container.querySelector<HTMLElement>("[aria-selected='true']")?.focus();
		}
	}

	/**
	 * A list of incident cards.
	 * @param incidents Cards in display order.
	 * @param selectedId Selected incident, or null.
	 * @param now Site instant for ages, or null before the first message.
	 */
	private cards(incidents: readonly IncidentView[], selectedId: string | null, now: number | null): HTMLElement {
		return Dom.element(
			"ol",
			{ className: "queue__list", attributes: { "aria-label": "Incidents needing attention" } },
			incidents.map((incident) => this.card(incident, incident.incident_id === selectedId, now)),
		);
	}

	/**
	 * One incident card: badge, zones, time, summary, camera reading and the Acknowledge button.
	 * @param incident The incident.
	 * @param selected Whether it is the selected one.
	 * @param now Site instant for its age, or null before the first message.
	 */
	private card(incident: IncidentView, selected: boolean, now: number | null): HTMLElement {
		const id = incident.incident_id;
		const header = Dom.element("div", { className: "card__header" }, [
			Dom.element("span", { className: "badge", text: Presentation.badge(incident.classification) }),
			Dom.element("span", { className: "card__zones", text: Presentation.zones(incident.zones) }),
			Dom.element("span", {
				className: "card__time",
				text: Presentation.when(incident.openedAtMs, now),
			}),
		]);
		const footer = Dom.element("div", { className: "card__footer" }, [
			Dom.element("span", { className: "card__camera", text: Presentation.camera(incident.camera) }),
		]);

		if (!incident.acknowledged) {
			const button = Dom.element("button", {
				className: "button",
				text: "Acknowledge",
				attributes: { type: "button", "aria-label": `Acknowledge ${Presentation.zones(incident.zones)}` },
			});

			button.addEventListener("click", (event) => {
				event.stopPropagation();
				this.actions.acknowledge(id);
			});
			footer.append(button);
		}

		const card = Dom.element(
			"li",
			{
				className: `card card--${incident.classification}${incident.acknowledged ? " card--acknowledged" : ""}`,
				attributes: { "aria-selected": String(selected), tabindex: selected ? "0" : "-1", "data-incident": id },
			},
			[header, Dom.element("p", { className: "card__summary", text: incident.summary }), footer],
		);

		card.addEventListener("click", () => {
			this.actions.select(id);
		});

		return card;
	}

	/**
	 * The acknowledged incidents, folded away unless the operator opened them.
	 * @param incidents Acknowledged operator-facing incidents in queue order.
	 * @param selectedId Selected incident, or null.
	 * @param now Site instant for ages, or null before the first message.
	 */
	private acknowledgedFold(
		incidents: readonly IncidentView[],
		selectedId: string | null,
		now: number | null,
	): HTMLElement {
		const fold = Dom.element("details", { className: "fold" }, [
			Dom.element("summary", { text: `Acknowledged (${incidents.length})` }),
			this.cards(incidents, selectedId, now),
		]);

		fold.open = this.acknowledgedOpen;
		fold.addEventListener("toggle", () => {
			this.acknowledgedOpen = fold.open;
		});

		return fold;
	}

	/**
	 * The "not raised" fold: tonight's filtered count by cause, then the recent nuisance incidents of
	 * each cause, each clickable to show the evidence for filtering it.
	 * @param snapshot Latest snapshot, for tonight's totals.
	 * @param groups Recent nuisance incidents grouped by cause.
	 * @param selectedId Selected incident, or null.
	 */
	private notRaisedFold(
		snapshot: ControlRoomSnapshot,
		groups: readonly NotRaisedGroup[],
		selectedId: string | null,
	): HTMLElement {
		const fold = Dom.element("details", { className: "fold fold--not-raised" }, [
			Dom.element("summary", { text: `Not raised tonight (${snapshot.totals.nuisance}): filtered, no action` }),
			...groups.map((group) => AttentionList.notRaisedGroup(group, selectedId, this.actions)),
		]);

		fold.open = this.notRaisedOpen;
		fold.addEventListener("toggle", () => {
			this.notRaisedOpen = fold.open;
		});

		return fold;
	}

	/**
	 * One cause's recent nuisance incidents as compact clickable rows.
	 * @param group The cause and its incidents, newest first.
	 * @param selectedId Selected incident, or null.
	 * @param actions What a click does.
	 */
	private static notRaisedGroup(
		group: NotRaisedGroup,
		selectedId: string | null,
		actions: QueueActions,
	): HTMLElement {
		const listed = group.incidents.slice(0, NOT_RAISED_LISTED_PER_CAUSE);
		const unlisted = group.incidents.length - listed.length;
		const rows = listed.map((incident) => {
			const row = Dom.element("li", {
				className: "not-raised__row",
				text: `${Presentation.clock(incident.openedAtMs)}  ${Presentation.zones(incident.zones)}  ${incident.summary}`,
				attributes: { "aria-selected": String(incident.incident_id === selectedId) },
			});

			row.addEventListener("click", () => {
				actions.select(incident.incident_id);
			});

			return row;
		});

		if (unlisted > 0) {
			rows.push(Dom.element("li", { className: "not-raised__more", text: `+ ${unlisted} earlier` }));
		}

		return Dom.element("section", { className: "not-raised" }, [
			Dom.element("h3", {
				className: "not-raised__cause",
				text: `${group.cause}: ${group.incidents.length} recent`,
			}),
			Dom.element("ul", { className: "not-raised__list" }, rows),
		]);
	}
}
