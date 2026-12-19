/**
 * Declarative asset dependencies carried by rendered views.
 *
 * The framework does not fetch, bundle or rewrite anything: it only records
 * which stylesheets and scripts a view needs so a complete document or a
 * fragment can emit them. Assets travel with the markup that needs them
 * instead of living in a mutable per-request collector.
 */

export type AssetKind = "style" | "script" | "module";

export interface Asset {
    readonly kind: AssetKind;
    readonly href: string;
}

/** A stylesheet link, emitted in the document head. */
export function styleAsset(href: string): Asset {
    return { kind: "style", href };
}

/** A classic script, emitted deferred at the end of the document body. */
export function scriptAsset(href: string): Asset {
    return { kind: "script", href };
}

/** An ES module script, emitted at the end of the document body. */
export function moduleAsset(href: string): Asset {
    return { kind: "module", href };
}

/**
 * Union of asset lists, keeping the first occurrence of each (kind, href) in
 * encounter order. The same href declared as a style and as a script stays two
 * distinct assets.
 */
export function mergeAssets(...lists: readonly (readonly Asset[])[]): readonly Asset[] {
    const seen = new Set<string>();
    const merged: Asset[] = [];
    for (const list of lists) {
        for (const asset of list) {
            const key = `${asset.kind}\u0000${asset.href}`;
            if (seen.has(key)) continue;
            seen.add(key);
            merged.push(asset);
        }
    }
    return merged;
}
