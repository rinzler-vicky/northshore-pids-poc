import { SiteTime } from "@/clock/SiteTime";
import { stillPath } from "@/control-room/ControlRoomApi";
import type { ControlRoomSnapshot, IncidentView } from "@/control-room/ControlRoomSnapshot";
import type { SitePlan } from "@/control-room/SitePlan";
import * as Dom from "@/control-room/web/Dom";
import * as Presentation from "@/control-room/web/Presentation";
import type { Selection } from "@/control-room/web/Selection";
import { OPERATOR_FACING } from "@/incidents/Classification";

/**
 * The detail panel: for a selected incident, why the engine thinks what it thinks (evidence lines,
 * alarm count, camera reading and still); for a zone without an incident, what is known about the
 * zone; otherwise a short how-to.
 */
export class IncidentDetail {
	/** The still element last drawn, reused while the still is the same so redraws do not reload the image. */
	private still: { url: string; element: HTMLElement } | null = null;

	/**
	 * @param container Element the panel is drawn into.
	 * @param plan The site plan, for zone sides and cameras.
	 * @param acknowledge Called when the operator presses Acknowledge.
	 */
	public constructor(
		private readonly container: HTMLElement,
		private readonly plan: SitePlan,
		private readonly acknowledge: (incidentId: string) => void,
	) {}

	/**
	 * Redraws the panel for the current selection.
	 * @param snapshot Latest snapshot.
	 * @param selection What the operator has selected.
	 */
	public render(snapshot: ControlRoomSnapshot, selection: Selection): void {
		const incident = selection.incident(snapshot);

		if (incident !== null) {
			this.container.replaceChildren(...this.incident(incident, snapshot.siteTimeMs));

			return;
		}

		if (selection.zone !== null) {
			this.container.replaceChildren(...this.zone(selection.zone, snapshot));

			return;
		}

		this.container.replaceChildren(
			Dom.element("p", {
				className: "detail__hint",
				text: "Select an incident in the queue or a zone on the map.",
			}),
			Dom.element("p", {
				className: "detail__hint",
				text: "Keyboard: ↑ ↓ move through the queue, Enter or Space acknowledges.",
			}),
		);
	}

	/**
	 * The incident view: what, where, when, why, and the camera still.
	 * @param incident The selected incident.
	 * @param now Current site instant, or null.
	 */
	private incident(incident: IncidentView, now: number | null): HTMLElement[] {
		const parts: HTMLElement[] = [
			Dom.element("div", { className: `detail__header card--${incident.classification}` }, [
				Dom.element("span", { className: "badge", text: Presentation.badge(incident.classification) }),
				Dom.element("h2", { className: "detail__title", text: Presentation.zones(incident.zones) }),
			]),
			Dom.element("p", { className: "detail__summary", text: incident.summary }),
			IncidentDetail.facts([
				["Opened", Presentation.when(incident.openedAtMs, now)],
				["Updated", SiteTime.clock(SiteTime.parse(incident.updated_at))],
				["Cause", incident.cause],
				["Alarms", String(incident.alarm_ids.length)],
				["Camera", Presentation.camera(incident.camera)],
			]),
			Dom.element("h3", { className: "detail__subtitle", text: "Why" }),
			Dom.element(
				"ol",
				{ className: "detail__evidence" },
				incident.evidence.map((line) => Dom.element("li", { text: line })),
			),
		];

		if (incident.stillUrl !== undefined) {
			parts.push(this.stillFor(incident.stillUrl, incident.camera?.id));
		}

		if (OPERATOR_FACING.has(incident.classification)) {
			parts.push(this.acknowledgement(incident));
		}

		return parts;
	}

	/**
	 * The Acknowledge button, or a note that it is done.
	 * @param incident An operator-facing incident.
	 */
	private acknowledgement(incident: IncidentView): HTMLElement {
		if (incident.acknowledged) {
			return Dom.element("p", { className: "detail__acknowledged", text: "✓ Acknowledged" });
		}

		const button = Dom.element("button", {
			className: "button button--large",
			text: "Acknowledge",
			attributes: { type: "button" },
		});

		button.addEventListener("click", () => {
			this.acknowledge(incident.incident_id);
		});

		return button;
	}

	/**
	 * The zone view for a zone with no incident behind its state.
	 * @param zone Zone name.
	 * @param snapshot Latest snapshot.
	 */
	private zone(zone: string, snapshot: ControlRoomSnapshot): HTMLElement[] {
		const plan = this.plan.fenceZones.find((candidate) => candidate.zone === zone);
		const view = snapshot.zones.find((candidate) => candidate.zone === zone);
		const guards = snapshot.patrols.filter((patrol) => patrol.zone === zone).map((patrol) => patrol.tag);
		const watching = snapshot.cameras.filter((camera) => camera.zone === zone).map((camera) => camera.id);

		return [
			Dom.element("div", { className: `detail__header zone-header--${view?.state ?? "unknown"}` }, [
				Dom.element("h2", { className: "detail__title", text: zone }),
			]),
			IncidentDetail.facts([
				["State", view === undefined ? "not in snapshot" : Presentation.zoneWording(view.state).description],
				["Side", plan?.side ?? "not in site plan"],
				["Camera", plan === undefined ? "not in site plan" : (plan.camera ?? "none covers this zone")],
				["Pointing here", watching.length === 0 ? "no camera" : watching.join(", ")],
				["Guards here", guards.length === 0 ? "none" : guards.join(", ")],
			]),
		];
	}

	/**
	 * A two-column list of labelled facts.
	 * @param rows Label and value pairs, in display order.
	 */
	private static facts(rows: readonly (readonly [string, string])[]): HTMLElement {
		return Dom.element(
			"dl",
			{ className: "detail__facts" },
			rows.flatMap(([label, value]) => [Dom.element("dt", { text: label }), Dom.element("dd", { text: value })]),
		);
	}

	/**
	 * The still element for a still, reusing the one already on screen when the still is unchanged.
	 * @param stillUrl Camera-host path of the still.
	 * @param cameraId Camera that took it, for the caption, if known.
	 */
	private stillFor(stillUrl: string, cameraId: string | undefined): HTMLElement {
		if (this.still?.url !== stillUrl) {
			this.still = { url: stillUrl, element: IncidentDetail.stillElement(stillUrl, cameraId) };
		}

		return this.still.element;
	}

	/**
	 * The camera still, fetched through this server's proxy.
	 * @param stillUrl Camera-host path of the still.
	 * @param cameraId Camera that took it, for the caption, if known.
	 */
	private static stillElement(stillUrl: string, cameraId: string | undefined): HTMLElement {
		const path = stillPath(stillUrl);
		const caption = `Camera still${cameraId === undefined ? "" : ` from ${cameraId}`}`;

		if (path === null) {
			return Dom.element("p", {
				className: "detail__hint",
				text: `${caption}: not a camera-host path, cannot show`,
			});
		}

		return Dom.element("figure", { className: "detail__still" }, [
			Dom.element("img", { attributes: { src: path, alt: caption } }),
			Dom.element("figcaption", { text: caption }),
		]);
	}
}
