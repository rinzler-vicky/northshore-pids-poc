/**
 * Small DOM construction helpers for the view classes, imported as `* as Dom`. Text always goes in
 * as text nodes, so strings from the engine (summaries, evidence) can never inject markup.
 */

/** XML namespace every SVG element must be created in (fixed by the SVG specification). */
const SVG_NAMESPACE = "http://www.w3.org/2000/svg";

/** Optional parts of an HTML element built by {@link element}. */
export interface ElementOptions {
	/** Space-separated class names. */
	className?: string;
	/** Text content; set as text, never parsed as HTML. */
	text?: string;
	/** Attributes to set, e.g. `aria-label`. */
	attributes?: Record<string, string>;
}

/**
 * Creates an HTML element.
 * @param tag Tag name.
 * @param options Class, text and attributes.
 * @param children Nodes appended in order.
 */
export function element<Tag extends keyof HTMLElementTagNameMap>(
	tag: Tag,
	options: ElementOptions = {},
	children: readonly Node[] = [],
): HTMLElementTagNameMap[Tag] {
	const created = document.createElement(tag);

	if (options.className !== undefined) {
		created.className = options.className;
	}

	if (options.text !== undefined) {
		created.textContent = options.text;
	}

	for (const [name, value] of Object.entries(options.attributes ?? {})) {
		created.setAttribute(name, value);
	}

	created.append(...children);

	return created;
}

/**
 * Creates an SVG element.
 * @param tag Tag name.
 * @param attributes Attributes to set; numbers are written as they are.
 * @param children Nodes appended in order; strings become text nodes.
 */
export function svg<Tag extends keyof SVGElementTagNameMap>(
	tag: Tag,
	attributes: Record<string, string | number> = {},
	children: readonly (Node | string)[] = [],
): SVGElementTagNameMap[Tag] {
	const created = document.createElementNS(SVG_NAMESPACE, tag);

	for (const [name, value] of Object.entries(attributes)) {
		created.setAttribute(name, String(value));
	}

	created.append(...children);

	return created;
}

/**
 * Finds an element the page shell must contain.
 * @param id Element id from `index.html`.
 * @throws {Error} If the page shell lacks the element, which means `index.html` and the code disagree.
 */
export function required(id: string): HTMLElement {
	const found = document.getElementById(id);

	if (found === null) {
		throw new Error(`Page shell has no element #${id}`);
	}

	return found;
}
