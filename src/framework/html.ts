/**
 * Safe HTML composition with carried assets.
 *
 * `h` is a tagged template: the static parts are trusted source code, and
 * every interpolated value is escaped unless it is a `SafeHtml` value. A
 * `SafeHtml` value also carries the assets its rendering depends on; the tag
 * merges them into the result, so composing a page and collecting its assets
 * is the same operation. Nothing here reads global state.
 *
 * The tag is deliberately not named `html`: Bun's formatter treats `html`
 * templates as embedded HTML and rewrites their whitespace and tags, which
 * would silently change rendered markup.
 */
import { type Asset, mergeAssets } from "./assets.ts";

const SAFE_HTML = Symbol("framework.safeHtml");

/** Trusted HTML markup together with the assets it needs. */
export interface SafeHtml {
    readonly [SAFE_HTML]: true;
    readonly markup: string;
    readonly assets: readonly Asset[];
}

export function isSafeHtml(value: unknown): value is SafeHtml {
    return typeof value === "object" && value !== null && SAFE_HTML in value;
}

/**
 * Escapes the five characters that are special in HTML text and quoted
 * attributes. It is not context-aware: it does not validate URL schemes
 * (`javascript:` in href/src), unquoted attribute values, or content placed
 * inside `<script>` or `<style>`.
 */
export function escapeHtml(value: string): string {
    return value.replace(/[&<>"']/g, (char) => {
        switch (char) {
            case "&":
                return "&amp;";
            case "<":
                return "&lt;";
            case ">":
                return "&gt;";
            case '"':
                return "&quot;";
            case "'":
                return "&#39;";
            default:
                return char;
        }
    });
}

/**
 * Builds a SafeHtml value. The toString trap turns an accidental coercion — a
 * plain `${view}` template literal, string concatenation, String(view) — into
 * a thrown TypeError instead of a silent "[object Object]" in the page.
 */
function safeHtml(markup: string, assets: readonly Asset[]): SafeHtml {
    const value: SafeHtml = { [SAFE_HTML]: true, markup, assets };
    Object.defineProperty(value, "toString", {
        value(): string {
            throw new TypeError(
                "SafeHtml cannot be converted to a string: use .markup at the response boundary or interpolate it in an h template",
            );
        },
        enumerable: false,
    });
    return value;
}

/**
 * Wraps markup that is already trusted (a static string, or the output of a
 * legacy renderer). Never pass user input or a value that was not escaped.
 */
export function raw(markup: string, assets: readonly Asset[] = []): SafeHtml {
    return safeHtml(markup, mergeAssets(assets));
}

/** An empty SafeHtml fragment, for "render nothing" branches. */
export const EMPTY: SafeHtml = raw("");

/**
 * Attaches asset dependencies to a rendered fragment. Leaf components use
 * this; any enclosing `h` template that interpolates the result merges its
 * assets.
 */
export function withAssets(content: SafeHtml, assets: readonly Asset[]): SafeHtml {
    return safeHtml(content.markup, mergeAssets(content.assets, assets));
}

export type HtmlValue = SafeHtml | string | number | null | undefined | false | readonly HtmlValue[];

/**
 * Builds SafeHtml from a template. Interpolated strings and numbers are
 * escaped, SafeHtml values are inserted as-is and contribute their assets,
 * arrays are flattened in order, and null, undefined and false render nothing.
 * Anything else (true, objects, functions, symbols, bigints) throws rather
 * than rendering an unexpected representation.
 */
export function h(strings: TemplateStringsArray, ...values: readonly HtmlValue[]): SafeHtml {
    let markup = strings[0] ?? "";
    const lists: (readonly Asset[])[] = [];
    for (let index = 0; index < values.length; index++) {
        markup += renderValue(values[index], lists);
        markup += strings[index + 1] ?? "";
    }
    return safeHtml(markup, mergeAssets(...lists));
}

function renderValue(value: HtmlValue, lists: (readonly Asset[])[]): string {
    if (value === null || value === undefined || value === false) return "";
    if (typeof value === "string") return escapeHtml(value);
    if (typeof value === "number") return escapeHtml(String(value));
    if (isSafeHtml(value)) {
        lists.push(value.assets);
        return value.markup;
    }
    if (Array.isArray(value)) {
        let markup = "";
        for (const item of value as readonly HtmlValue[]) markup += renderValue(item, lists);
        return markup;
    }
    throw new TypeError(`Unsupported value in h template: ${typeof value}`);
}

/** Stylesheet links for the style assets, in order. Goes in the document head. */
export function styleLinks(assets: readonly Asset[]): SafeHtml {
    const tags = assets
        .filter((asset) => asset.kind === "style")
        .map((asset) => `<link rel="stylesheet" href="${escapeHtml(asset.href)}">`);
    return raw(tags.join("\n"));
}

/** Script tags for the script and module assets, in order. Goes at the end of the document body. */
export function scriptTags(assets: readonly Asset[]): SafeHtml {
    const tags = assets
        .filter((asset) => asset.kind !== "style")
        .map((asset) =>
            asset.kind === "module"
                ? `<script type="module" src="${escapeHtml(asset.href)}"></script>`
                : `<script src="${escapeHtml(asset.href)}" defer></script>`,
        );
    return raw(tags.join("\n"));
}
