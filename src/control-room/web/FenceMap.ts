import type { ControlRoomSnapshot, PatrolView } from "@/control-room/ControlRoomSnapshot";
import type { FenceZonePlan, Position, SitePlan } from "@/control-room/SitePlan";
import * as Dom from "@/control-room/web/Dom";
import { EquirectangularProjection, type ScreenPoint } from "@/control-room/web/EquirectangularProjection";
import * as Presentation from "@/control-room/web/Presentation";

/** Width of the drawing in SVG units; the height follows from the site's shape. */
const VIEW_WIDTH = 1000;

/** Margin around the site, SVG units; leaves room for zone labels outside the fence. */
const VIEW_PADDING = 90;

/** Distance from a zone's midpoint to its label, outwards, SVG units. */
const LABEL_OFFSET = 24;

/** Extra distance from the label to the state tag on north and south sides, SVG units. */
const TAG_OFFSET = 46;

/** Line height between label and tag on east and west sides, SVG units. */
const TAG_LINE = 20;

/** Distance from a zone's midpoint to the guards drawn on it, inwards, SVG units. */
const GUARD_INSET = 26;

/** Spacing between guards drawn on the same zone, along the fence, SVG units. */
const GUARD_SPACING = 30;

/** Radius of a guard marker, SVG units. */
const GUARD_RADIUS = 8;

/** Half the side of a camera marker, SVG units. */
const CAMERA_HALF_SIDE = 8;

/** Gap between a marker and its text, SVG units. */
const MARKER_TEXT_GAP = 12;

/** Radius of a gate marker, SVG units. */
const GATE_RADIUS = 6;

/** A guard tag not heard for this long is drawn faded: its position is a guess, milliseconds of site time. */
const PATROL_STALE_MS = 10 * 60_000;

/** CSS class of a zone the snapshot says nothing about. */
const UNKNOWN_ZONE_CLASS = "zone--unknown";

/** Tag drawn on a zone the snapshot says nothing about. */
const UNKNOWN_ZONE_TAG = "NO DATA";

/** Where one zone's parts sit on the drawing, worked out once from the site plan. */
interface ZoneLayout {
	group: SVGGElement;
	tag: SVGTextElement;
	title: SVGTitleElement;
	midpoint: ScreenPoint;
	/** Unit vector along the fence, from the zone's first point to its last. */
	along: ScreenPoint;
	/** Unit vector pointing into the site. */
	inward: ScreenPoint;
}

/**
 * The perimeter map, drawn as inline SVG from the site plan with a local equirectangular projection
 * (no tiles, no external resources). The static plan is drawn once; each snapshot only restyles the
 * zones and redraws camera rays and guard markers. Every state carries a text tag as well as a colour.
 */
export class FenceMap {
	private readonly projection: EquirectangularProjection;

	private readonly zones = new Map<string, ZoneLayout>();

	private readonly cameras = new Map<string, { group: SVGGElement; label: SVGTextElement; at: ScreenPoint }>();

	/** Camera-to-zone lines; under the zones so the fence stays readable. */
	private readonly rays: SVGGElement;

	/** Guard markers; on top of everything. */
	private readonly guards: SVGGElement;

	/**
	 * Draws the static site plan into the container.
	 * @param container Element the SVG is placed in.
	 * @param plan The validated site plan.
	 * @param onZone Called with the zone name when the operator clicks or activates a zone.
	 */
	public constructor(
		container: HTMLElement,
		plan: SitePlan,
		private readonly onZone: (zone: string) => void,
	) {
		this.projection = EquirectangularProjection.fit(FenceMap.positions(plan), VIEW_WIDTH, VIEW_PADDING);
		this.rays = Dom.svg("g", { class: "rays" });
		this.guards = Dom.svg("g", { class: "guards" });

		const centre = this.centre(plan.fenceZones);
		const svg = Dom.svg(
			"svg",
			{
				viewBox: `0 0 ${VIEW_WIDTH} ${Math.ceil(this.projection.height)}`,
				role: "group",
				"aria-label": "Perimeter map, north up",
				preserveAspectRatio: "xMidYMid meet",
			},
			[
				this.backdrop(plan),
				this.rays,
				Dom.svg(
					"g",
					{ class: "zones" },
					plan.fenceZones.map((zone) => this.zone(zone, centre)),
				),
				Dom.svg(
					"g",
					{ class: "cameras" },
					plan.cameras.map((camera) => this.camera(camera.id, camera.position)),
				),
				this.guards,
			],
		);

		container.replaceChildren(svg);
	}

	/**
	 * Fills the legend list with every zone state and the map symbols.
	 * @param legend The `<ul>` under the map.
	 */
	public static legend(legend: HTMLElement): void {
		const states = Presentation.ZONE_STATES.map((state) =>
			Dom.element("li", {}, [
				Dom.element("span", { className: `swatch swatch--${state}`, attributes: { "aria-hidden": "true" } }),
				Dom.element("span", { text: Presentation.zoneWording(state).description }),
			]),
		);
		const symbols = [
			Dom.element("li", {}, [
				Dom.element("span", { className: "symbol symbol--camera", attributes: { "aria-hidden": "true" } }),
				Dom.element("span", { text: "Camera, line to where it looks" }),
			]),
			Dom.element("li", {}, [
				Dom.element("span", { className: "symbol symbol--guard", attributes: { "aria-hidden": "true" } }),
				Dom.element("span", { text: "Guard tag" }),
			]),
		];

		legend.replaceChildren(...states, ...symbols);
	}

	/**
	 * Restyles zones and redraws cameras and guards for a snapshot.
	 * @param snapshot Latest snapshot.
	 * @param highlighted Zones to outline as selected.
	 * @returns Problems the operator should know about, e.g. a zone that is not on the site plan.
	 */
	public render(snapshot: ControlRoomSnapshot, highlighted: ReadonlySet<string>): string[] {
		const problems: string[] = [];
		const states = new Map(snapshot.zones.map((view) => [view.zone, view.state]));

		for (const view of snapshot.zones) {
			if (!this.zones.has(view.zone)) {
				problems.push(`Zone ${view.zone} is in the feed but not on the site plan, so it is not drawn.`);
			}
		}

		for (const [name, layout] of this.zones) {
			const state = states.get(name);
			const wording = state === undefined ? null : Presentation.zoneWording(state);
			const stateClass = state === undefined ? UNKNOWN_ZONE_CLASS : `zone--${state}`;

			layout.group.setAttribute("class", `zone ${stateClass}${highlighted.has(name) ? " zone--selected" : ""}`);
			layout.tag.textContent = wording?.tag ?? UNKNOWN_ZONE_TAG;
			layout.title.textContent = `${name}: ${wording?.description ?? "no data in the feed"}`;
		}

		this.renderCameras(snapshot, problems);
		this.renderGuards(snapshot.patrols, snapshot.siteTimeMs, problems);

		return problems;
	}

	/**
	 * Marks unhealthy cameras and draws a line from each camera to the zone it is looking at.
	 * @param snapshot Latest snapshot.
	 * @param problems Collects cameras or zones the plan does not know.
	 */
	private renderCameras(snapshot: ControlRoomSnapshot, problems: string[]): void {
		const rays: SVGElement[] = [];

		for (const view of snapshot.cameras) {
			const camera = this.cameras.get(view.id);

			if (camera === undefined) {
				problems.push(`Camera ${view.id} is in the feed but not on the site plan, so it is not drawn.`);
				continue;
			}

			camera.group.setAttribute("class", view.healthy ? "camera" : "camera camera--down");
			camera.label.textContent = view.healthy ? view.id : `${view.id} ✕ no reply`;

			if (view.zone === undefined) {
				continue;
			}

			const target = this.zones.get(view.zone);

			if (target === undefined) {
				problems.push(`Camera ${view.id} looks at zone ${view.zone}, which is not on the site plan.`);
				continue;
			}

			rays.push(
				Dom.svg("line", {
					class: "ray",
					x1: camera.at.x,
					y1: camera.at.y,
					x2: target.midpoint.x,
					y2: target.midpoint.y,
				}),
			);
		}

		this.rays.replaceChildren(...rays);
	}

	/**
	 * Draws guard tags just inside the zone whose reader heard them, spread along the fence when
	 * several share a zone.
	 * @param patrols Guard positions from the snapshot.
	 * @param now Current site instant, or null; without it no tag is judged stale.
	 * @param problems Collects tags on zones the plan does not know.
	 */
	private renderGuards(patrols: readonly PatrolView[], now: number | null, problems: string[]): void {
		const byZone = Map.groupBy(patrols, (patrol) => patrol.zone);
		const markers: SVGElement[] = [];

		for (const [zone, tags] of byZone) {
			const layout = this.zones.get(zone);

			if (layout === undefined) {
				problems.push(`Guard tag on zone ${zone}, which is not on the site plan.`);
				continue;
			}

			tags.forEach((patrol, index) => {
				const shift = (index - (tags.length - 1) / 2) * GUARD_SPACING;
				const at = {
					x: layout.midpoint.x + layout.inward.x * GUARD_INSET + layout.along.x * shift,
					y: layout.midpoint.y + layout.inward.y * GUARD_INSET + layout.along.y * shift,
				};
				const stale = now !== null && now - patrol.seenAtMs > PATROL_STALE_MS;

				markers.push(
					Dom.svg("g", { class: stale ? "guard guard--stale" : "guard" }, [
						Dom.svg("title", {}, [`${patrol.tag}, heard ${Presentation.clock(patrol.seenAtMs)}`]),
						Dom.svg("circle", { cx: at.x, cy: at.y, r: GUARD_RADIUS }),
						Dom.svg(
							"text",
							{
								x: at.x + layout.inward.x * MARKER_TEXT_GAP * 2,
								y: at.y + layout.inward.y * MARKER_TEXT_GAP * 2,
								"text-anchor": "middle",
								"dominant-baseline": "middle",
							},
							[patrol.tag],
						),
					]),
				);
			});
		}

		this.guards.replaceChildren(...markers);
	}

	/**
	 * Draws one fence zone (line, hit area, label, state tag) and records its layout.
	 * @param zone The zone from the site plan.
	 * @param centre Centre of the fence, to tell inside from outside.
	 */
	private zone(zone: FenceZonePlan, centre: ScreenPoint): SVGGElement {
		const points = zone.path.map((position) => this.projection.project(position));
		const first = points[0];
		const last = points.at(-1);

		if (first === undefined || last === undefined) {
			throw new Error(`Zone ${zone.zone} has no points`);
		}

		const midpoint = { x: (first.x + last.x) / 2, y: (first.y + last.y) / 2 };
		const along = FenceMap.unit({ x: last.x - first.x, y: last.y - first.y });
		const normal = { x: -along.y, y: along.x };
		const pointsInward = (centre.x - midpoint.x) * normal.x + (centre.y - midpoint.y) * normal.y > 0;
		const inward = pointsInward ? normal : { x: -normal.x, y: -normal.y };
		const outward = { x: -inward.x, y: -inward.y };
		const sideways = Math.abs(outward.x) > Math.abs(outward.y);
		const anchor = sideways ? (outward.x < 0 ? "end" : "start") : "middle";
		const label = { x: midpoint.x + outward.x * LABEL_OFFSET, y: midpoint.y + outward.y * LABEL_OFFSET };
		const tagAt = sideways
			? { x: label.x, y: label.y + TAG_LINE }
			: { x: midpoint.x + outward.x * TAG_OFFSET, y: midpoint.y + outward.y * TAG_OFFSET };
		const line = points.map((point) => `${point.x},${point.y}`).join(" ");
		const title = Dom.svg("title");
		const tag = Dom.svg("text", { class: "zone__tag", x: tagAt.x, y: tagAt.y, "text-anchor": anchor });
		const group = Dom.svg(
			"g",
			{ class: `zone ${UNKNOWN_ZONE_CLASS}`, tabindex: 0, role: "button", "data-zone": zone.zone },
			[
				title,
				Dom.svg("polyline", { class: "zone__halo", points: line }),
				Dom.svg("polyline", { class: "zone__hit", points: line }),
				Dom.svg("polyline", { class: "zone__line", points: line }),
				Dom.svg("text", { class: "zone__label", x: label.x, y: label.y, "text-anchor": anchor }, [zone.zone]),
				tag,
			],
		);

		group.addEventListener("click", () => {
			this.onZone(zone.zone);
		});
		group.addEventListener("keydown", (event) => {
			if (event.key === "Enter" || event.key === " ") {
				event.preventDefault();
				event.stopPropagation();
				this.onZone(zone.zone);
			}
		});
		this.zones.set(zone.zone, { group, tag, title, midpoint, along, inward });

		return group;
	}

	/**
	 * Draws one camera marker and records where it is.
	 * @param id Camera id.
	 * @param position Where the camera mast stands.
	 */
	private camera(id: string, position: Position): SVGGElement {
		const at = this.projection.project(position);
		const label = Dom.svg("text", { x: at.x + MARKER_TEXT_GAP, y: at.y, "dominant-baseline": "middle" }, [id]);
		const group = Dom.svg("g", { class: "camera" }, [
			Dom.svg("rect", {
				x: at.x - CAMERA_HALF_SIDE,
				y: at.y - CAMERA_HALF_SIDE,
				width: CAMERA_HALF_SIDE * 2,
				height: CAMERA_HALF_SIDE * 2,
			}),
			label,
		]);

		this.cameras.set(id, { group, label, at });

		return group;
	}

	/**
	 * The parts of the plan that never change: coastline, tree lines, buildings and gates.
	 * @param plan The site plan.
	 */
	private backdrop(plan: SitePlan): SVGGElement {
		/**
		 * SVG `points` text for a path.
		 * @param path Site positions.
		 */
		const toPoints = (path: readonly Position[]): string =>
			path
				.map((position) => this.projection.project(position))
				.map((point) => `${point.x},${point.y}`)
				.join(" ");
		/**
		 * A named outline or line with its name as a tooltip.
		 * @param className CSS class of the feature kind.
		 * @param name Tooltip text.
		 * @param path Site positions.
		 * @param closed Whether to draw a closed polygon rather than an open line.
		 */
		const named = (className: string, name: string, path: readonly Position[], closed: boolean): SVGGElement =>
			Dom.svg("g", { class: className }, [
				Dom.svg("title", {}, [name]),
				Dom.svg(closed ? "polygon" : "polyline", { points: toPoints(path) }),
			]);

		return Dom.svg("g", { class: "backdrop", "aria-hidden": "true" }, [
			...plan.coastlines.map((coast) => named("coastline", coast.name, coast.path, false)),
			...plan.treeLines.map((trees) => named("tree-line", "Tree line", trees.outline, true)),
			...plan.buildings.map((building) => named("building", building.name, building.outline, true)),
			...plan.gates.map((gate) => {
				const at = this.projection.project(gate.position);

				return Dom.svg("g", { class: "gate" }, [
					Dom.svg("circle", { cx: at.x, cy: at.y, r: GATE_RADIUS }),
					Dom.svg("text", { x: at.x + MARKER_TEXT_GAP, y: at.y + MARKER_TEXT_GAP * 1.5 }, [gate.name]),
				]);
			}),
		]);
	}

	/**
	 * Centre of the fence on the drawing: the mean of every zone end point.
	 * @param zones Every fence zone; at least one.
	 */
	private centre(zones: readonly FenceZonePlan[]): ScreenPoint {
		const ends = zones.flatMap((zone) => zone.path).map((position) => this.projection.project(position));

		return {
			x: ends.reduce((sum, point) => sum + point.x, 0) / ends.length,
			y: ends.reduce((sum, point) => sum + point.y, 0) / ends.length,
		};
	}

	/**
	 * Every position in the plan, so the projection frames all of it.
	 * @param plan The site plan.
	 */
	private static positions(plan: SitePlan): Position[] {
		return [
			...plan.fenceZones.flatMap((zone) => zone.path),
			...plan.cameras.map((camera) => camera.position),
			...plan.gates.map((gate) => gate.position),
			...plan.buildings.flatMap((building) => building.outline),
			...plan.treeLines.flatMap((trees) => trees.outline),
			...plan.coastlines.flatMap((coast) => coast.path),
		];
	}

	/**
	 * Scales a vector to length one.
	 * @param vector A vector of non-zero length.
	 * @throws {Error} If the vector has no length (a zone whose ends coincide).
	 */
	private static unit(vector: ScreenPoint): ScreenPoint {
		const length = Math.hypot(vector.x, vector.y);

		if (length === 0) {
			throw new Error("Zone ends coincide; cannot tell which way the fence runs");
		}

		return { x: vector.x / length, y: vector.y / length };
	}
}
