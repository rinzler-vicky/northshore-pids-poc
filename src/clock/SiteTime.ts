/** Offset of the site's timezone (India Standard Time) from UTC, in milliseconds. Every feed timestamp uses +05:30. */
const SITE_UTC_OFFSET_MS = 5.5 * 60 * 60 * 1000;

/** The same offset as it is written in ISO 8601 timestamps. */
const SITE_UTC_OFFSET_TEXT = "+05:30";

/**
 * Parses a feed timestamp such as `2026-12-05T23:41:12.418+05:30`.
 * @param text ISO 8601 timestamp with an offset.
 * @throws {Error} If the text is not a valid timestamp.
 */
function parse(text: string): number {
	const instant = Date.parse(text);

	if (Number.isNaN(instant)) {
		throw new Error(`Not a timestamp: "${text}"`);
	}

	return instant;
}

/**
 * Formats an instant in site time, to the second, e.g. `2026-12-05T23:41:12+05:30`.
 * @param instant Epoch milliseconds.
 */
function format(instant: number): string {
	const shifted = new Date(instant + SITE_UTC_OFFSET_MS);
	const local = shifted.toISOString().slice(0, "YYYY-MM-DDTHH:MM:SS".length);

	return `${local}${SITE_UTC_OFFSET_TEXT}`;
}

/**
 * Formats the time of day in site time for the operator, e.g. `23:41:12`.
 * @param instant Epoch milliseconds.
 */
function clock(instant: number): string {
	const text = format(instant);

	return text.slice("YYYY-MM-DDT".length, "YYYY-MM-DDTHH:MM:SS".length);
}

/**
 * Conversions between site instants (epoch milliseconds, used everywhere inside the engine)
 * and the ISO 8601 text with a +05:30 offset that the feeds and the incident sink use.
 */
export const SiteTime = { parse, format, clock };
