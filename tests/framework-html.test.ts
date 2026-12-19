import { describe, expect, test } from "bun:test";
import { mergeAssets, moduleAsset, scriptAsset, styleAsset } from "../src/framework/assets.ts";
import { EMPTY, escapeHtml, h, isSafeHtml, raw, scriptTags, styleLinks, withAssets } from "../src/framework/html.ts";

describe("escapeHtml", () => {
    test("escapes the five HTML special characters", () => {
        expect(escapeHtml(`<script>alert("x")</script> & 'quotes'`)).toBe(
            "&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; &#39;quotes&#39;",
        );
    });

    test("leaves ordinary text untouched", () => {
        expect(escapeHtml("Stacks and services")).toBe("Stacks and services");
        expect(escapeHtml("")).toBe("");
    });
});

describe("h tagged template", () => {
    test("keeps static markup and escapes interpolated text and attributes", () => {
        const view = h`<a href="/stacks/${'a" onclick="x'}" title="${"<b>"}">${"<script>alert(1)</script>"}</a>`;
        expect(view.markup).toBe('<a href="/stacks/a&quot; onclick=&quot;x" title="&lt;b&gt;">&lt;script&gt;alert(1)&lt;/script&gt;</a>');
        expect(view.markup).not.toContain("<script>");
    });

    test("renders numbers, zero, empty string and skips null, undefined and false", () => {
        const view = h`${0}|${42}|${""}|${null}|${undefined}|${false}`;
        expect(view.markup).toBe("0|42||||");
    });

    test("inserts SafeHtml as-is and merges its assets in interpolation order", () => {
        const grid = withAssets(h`<data-grid src="/rows"></data-grid>`, [moduleAsset("/grid.js")]);
        const logs = withAssets(h`<log-viewer></log-viewer>`, [styleAsset("/logs.css"), moduleAsset("/logs.js")]);
        const page = h`<h1>${"Containers"}</h1>${grid}${logs}`;
        expect(page.markup).toBe('<h1>Containers</h1><data-grid src="/rows"></data-grid><log-viewer></log-viewer>');
        expect(page.assets).toEqual([moduleAsset("/grid.js"), styleAsset("/logs.css"), moduleAsset("/logs.js")]);
    });

    test("flattens arrays and nested arrays in order, merging their assets", () => {
        const first = withAssets(h`<i>a</i>`, [styleAsset("/a.css")]);
        const second = withAssets(h`<i>b</i>`, [styleAsset("/b.css")]);
        const view = h`${[first, [null, "x", [second]], false]}`;
        expect(view.markup).toBe("<i>a</i>x<i>b</i>");
        expect(view.assets).toEqual([styleAsset("/a.css"), styleAsset("/b.css")]);
    });

    test("deduplicates assets shared by several interpolated fragments", () => {
        const left = withAssets(h`<div>left</div>`, [styleAsset("/shared.css"), moduleAsset("/shared.js")]);
        const right = withAssets(h`<div>right</div>`, [styleAsset("/shared.css")]);
        const page = h`${left}${right}`;
        expect(page.assets).toEqual([styleAsset("/shared.css"), moduleAsset("/shared.js")]);
    });

    test("refuses values that could render an unexpected representation", () => {
        const cases: unknown[] = [true, {}, { markup: "<b>x</b>", assets: [] }, () => "x", Symbol("x"), 10n];
        for (const value of cases) {
            expect(() => h`${value as never}`).toThrow(TypeError);
        }
    });
});

describe("SafeHtml boundary", () => {
    test("isSafeHtml recognizes only values built by the framework", () => {
        expect(isSafeHtml(h`<p>ok</p>`)).toBe(true);
        expect(isSafeHtml(raw("<p>ok</p>"))).toBe(true);
        expect(isSafeHtml("<p>ok</p>")).toBe(false);
        expect(isSafeHtml({ markup: "<p>ok</p>", assets: [] })).toBe(false);
        expect(isSafeHtml(null)).toBe(false);
    });

    test("raw keeps trusted markup unescaped and carries the given assets", () => {
        const view = raw("<h1>Legacy</h1>", [styleAsset("/legacy.css")]);
        expect(view.markup).toBe("<h1>Legacy</h1>");
        expect(view.assets).toEqual([styleAsset("/legacy.css")]);
    });

    test("withAssets adds dependencies without changing the markup", () => {
        const base = withAssets(h`<x-widget></x-widget>`, [styleAsset("/widget.css")]);
        const leaf = withAssets(base, [moduleAsset("/widget.js"), styleAsset("/widget.css")]);
        expect(leaf.markup).toBe("<x-widget></x-widget>");
        expect(leaf.assets).toEqual([styleAsset("/widget.css"), moduleAsset("/widget.js")]);
        // The original value is not mutated.
        expect(base.assets).toEqual([styleAsset("/widget.css")]);
    });

    test("accidental string coercion throws instead of rendering [object Object]", () => {
        const view = h`<p>ok</p>`;
        expect(() => `${view}`).toThrow(TypeError);
        expect(() => String(view)).toThrow(TypeError);
        expect(() => `${view}`).toThrow(/SafeHtml/);
        // The trap is not enumerable and does not leak into the value's shape.
        expect(Object.keys(view)).not.toContain("toString");
        // Interpolating it in an h template still works.
        expect(h`<div>${view}</div>`.markup).toBe("<div><p>ok</p></div>");
    });

    test("EMPTY is a SafeHtml value with no markup and no assets", () => {
        expect(EMPTY.markup).toBe("");
        expect(EMPTY.assets).toEqual([]);
        expect(isSafeHtml(EMPTY)).toBe(true);
    });
});

describe("asset lists and tags", () => {
    test("mergeAssets deduplicates by kind and href, keeping first-seen order", () => {
        expect(
            mergeAssets(
                [scriptAsset("/app.js"), styleAsset("/a.css")],
                [styleAsset("/a.css"), styleAsset("/app.js"), scriptAsset("/app.js")],
                [moduleAsset("/m.js")],
            ),
        ).toEqual([scriptAsset("/app.js"), styleAsset("/a.css"), styleAsset("/app.js"), moduleAsset("/m.js")]);
    });

    test("styleLinks renders only style assets, in order, with escaped hrefs", () => {
        const view = styleLinks([scriptAsset("/app.js"), styleAsset("/a.css"), moduleAsset("/m.js"), styleAsset(`/b.css?x="1"`)]);
        expect(view.markup).toBe('<link rel="stylesheet" href="/a.css">\n<link rel="stylesheet" href="/b.css?x=&quot;1&quot;">');
        expect(view.assets).toEqual([]);
    });

    test("scriptTags renders deferred scripts and modules in order, skipping styles", () => {
        const view = scriptTags([styleAsset("/a.css"), scriptAsset("/app.js"), moduleAsset("/m.js"), scriptAsset("/late.js")]);
        expect(view.markup).toBe(
            '<script src="/app.js" defer></script>\n<script type="module" src="/m.js"></script>\n<script src="/late.js" defer></script>',
        );
        expect(view.assets).toEqual([]);
    });

    test("empty asset lists render nothing", () => {
        expect(styleLinks([]).markup).toBe("");
        expect(scriptTags([]).markup).toBe("");
    });

    test("a document composed from content assets places styles in head and scripts at the end of body", () => {
        const widget = withAssets(h`<x-widget></x-widget>`, [styleAsset("/widget.css"), moduleAsset("/widget.js")]);
        const content = h`<main>${widget}</main>`;
        const layoutAssets = mergeAssets([styleAsset("/styles.css")], [scriptAsset("/app.js")], content.assets);
        const document = h`<!doctype html>
<html>
<head>${styleLinks(layoutAssets)}</head>
<body>${content}${scriptTags(layoutAssets)}</body>
</html>`;
        expect(document.markup).toBe(`<!doctype html>
<html>
<head><link rel="stylesheet" href="/styles.css">
<link rel="stylesheet" href="/widget.css"></head>
<body><main><x-widget></x-widget></main><script src="/app.js" defer></script>
<script type="module" src="/widget.js"></script></body>
</html>`);
        // The emitted tags do not feed their own assets back into the document.
        expect(document.assets).toEqual([styleAsset("/widget.css"), moduleAsset("/widget.js")]);
    });
});
