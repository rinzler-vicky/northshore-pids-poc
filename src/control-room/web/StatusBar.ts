import type { ControlRoomSnapshot, FeedHealthView, WeatherView } from "@/control-room/ControlRoomSnapshot";
import * as Dom from "@/control-room/web/Dom";
import { LinkState } from "@/control-room/web/FeedConnection";
import * as Presentation from "@/control-room/web/Presentation";

/**
 * The top bar (site clock, feed health, weather, tonight's totals) and the warning banner under it.
 * The banner appears whenever the operator might be looking at stale or incomplete information.
 */
export class StatusBar {
	/**
	 * @param bar The `<header>` the bar is drawn into.
	 * @param banner The alert element shown only while something is wrong.
	 */
	public constructor(
		private readonly bar: HTMLElement,
		private readonly banner: HTMLElement,
	) {}

	/**
	 * Redraws the bar and the banner.
	 * @param snapshot Latest snapshot, or null before the first one.
	 * @param link State of the browser's link to the server.
	 * @param notices Problems to show the operator, e.g. a failed acknowledgement; empty when none.
	 */
	public render(snapshot: ControlRoomSnapshot | null, link: LinkState, notices: readonly string[]): void {
		this.bar.replaceChildren(
			StatusBar.clock(snapshot),
			StatusBar.feed(snapshot?.feed ?? null, link),
			StatusBar.weather(snapshot?.weather ?? null),
			StatusBar.totals(snapshot),
		);
		this.renderBanner(StatusBar.warnings(snapshot, link, notices));
	}

	/**
	 * Shows the banner with one line per warning, or hides it when there is none.
	 * @param warnings Lines to show, most serious first.
	 */
	private renderBanner(warnings: string[]): void {
		this.banner.hidden = warnings.length === 0;
		this.banner.replaceChildren(...warnings.map((warning) => Dom.element("p", { text: warning })));
	}

	/**
	 * Everything that makes the screen untrustworthy right now.
	 * @param snapshot Latest snapshot, or null.
	 * @param link Browser-to-server link state.
	 * @param notices Problems reported by the rest of the view.
	 */
	private static warnings(
		snapshot: ControlRoomSnapshot | null,
		link: LinkState,
		notices: readonly string[],
	): string[] {
		const warnings: string[] = [];
		const shownTime = Presentation.clock(snapshot?.siteTimeMs ?? null);

		if (link === LinkState.Reconnecting) {
			warnings.push(
				`DISCONNECTED from the control-room server, reconnecting. Screen frozen at ${shownTime} site time.`,
			);
		}

		if (snapshot !== null && !snapshot.feed.connected) {
			const since = Presentation.clock(snapshot.feed.lastMessageAtMs);

			warnings.push(`Gateway feed DOWN (last message ${since}): new alarms are not reaching this screen.`);
		}

		warnings.push(...notices);

		return warnings;
	}

	/**
	 * Site clock block.
	 * @param snapshot Latest snapshot, or null.
	 */
	private static clock(snapshot: ControlRoomSnapshot | null): HTMLElement {
		return StatusBar.block("Site time", [
			Dom.element("span", { className: "status__clock", text: Presentation.clock(snapshot?.siteTimeMs ?? null) }),
		]);
	}

	/**
	 * Link and gateway-feed health block.
	 * @param feed Feed health from the snapshot, or null before the first one.
	 * @param link Browser-to-server link state.
	 */
	private static feed(feed: FeedHealthView | null, link: LinkState): HTMLElement {
		if (link !== LinkState.Live || feed === null) {
			const text = link === LinkState.Reconnecting ? "✕ Server link lost" : "… Connecting";

			return StatusBar.block("Feed", [Dom.element("span", { className: "status__bad", text })]);
		}

		const state = feed.connected
			? Dom.element("span", { className: "status__good", text: "● Live" })
			: Dom.element("span", { className: "status__bad", text: "✕ Gateway down" });
		const counters = `missed ${feed.missedMessages} · unrecognised ${feed.unrecognisedMessages} · reconnects ${feed.reconnects}`;
		const counterClass = feed.missedMessages + feed.unrecognisedMessages > 0 ? "status__warn" : "status__muted";

		return StatusBar.block("Feed", [state, Dom.element("span", { className: counterClass, text: counters })]);
	}

	/**
	 * Weather block.
	 * @param weather Latest reading, or null before the first one.
	 */
	private static weather(weather: WeatherView | null): HTMLElement {
		if (weather === null) {
			return StatusBar.block("Weather", [
				Dom.element("span", { className: "status__muted", text: "no reading yet" }),
			]);
		}

		const wind = `Wind ${Math.round(weather.windKmh)} km/h ${Presentation.compass(weather.directionDeg)}`;
		const rest = `gust ${Math.round(weather.gustKmh)} · rain ${weather.rainMmPerHour.toFixed(1)} mm/h`;

		return StatusBar.block("Weather", [Dom.element("span", { text: wind }), Dom.element("span", { text: rest })]);
	}

	/**
	 * Tonight's totals: how many alarms came in, how many incidents need the operator, and what was
	 * filtered out by cause, so the operator can see the filtering at work.
	 * @param snapshot Latest snapshot, or null.
	 */
	private static totals(snapshot: ControlRoomSnapshot | null): HTMLElement {
		if (snapshot === null) {
			return StatusBar.block("Tonight", [
				Dom.element("span", { className: "status__muted", text: "waiting for data" }),
			]);
		}

		const { totals } = snapshot;
		const needYou = totals.intrusion + totals.operatorReview + totals.sensorFault;
		const causes = Object.entries(totals.nuisanceByCause)
			.sort(([, left], [, right]) => right - left)
			.map(([cause, count]) => `${count} ${cause}`)
			.join(", ");
		const headline = `${totals.alarmMessages} alarms → ${needYou} need you`;
		const filtered = `${totals.nuisance} not raised${causes === "" ? "" : `: ${causes}`}`;

		return StatusBar.block("Tonight", [
			Dom.element("span", { className: "status__headline", text: headline }),
			Dom.element("span", { className: "status__muted", text: filtered }),
		]);
	}

	/**
	 * One labelled block of the bar.
	 * @param label Small caption above the values.
	 * @param values The block's value lines.
	 */
	private static block(label: string, values: HTMLElement[]): HTMLElement {
		return Dom.element("div", { className: "status__block" }, [
			Dom.element("span", { className: "status__label", text: label }),
			...values,
		]);
	}
}
