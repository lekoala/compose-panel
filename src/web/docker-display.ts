import { h, type SafeHtml } from "../framework/html.ts";

const IMAGE_ID = /^sha256:([0-9a-f]{64})$/;
const DIGEST = /^sha256:([0-9a-f]{64})$/;

/** A full immutable image ID in its Docker short form, with the full value in the tooltip. */
export function imageIdCell(id: string): SafeHtml {
    const match = IMAGE_ID.exec(id);
    if (!match) return h`<code class="docker-ref">${id}</code>`;
    return h`<code class="docker-ref" title="${id}">sha256:${match[1]!.slice(0, 12)}</code>`;
}

/**
 * Compact display of a Docker image reference for listing tables. A digest is
 * identity metadata, not the primary reading text: pinned references show the
 * tag first and the short digest below; bare image IDs show Docker's short ID.
 * Detail pages keep rendering the complete reference instead.
 */
export function imageReferenceCell(reference: string): SafeHtml {
    const bare = IMAGE_ID.exec(reference);
    if (bare) return imageIdCell(reference);
    const at = reference.indexOf("@");
    if (at === -1) return h`<code class="docker-ref" title="${reference}">${reference}</code>`;
    const name = reference.slice(0, at);
    const digest = reference.slice(at + 1);
    const match = DIGEST.exec(digest);
    if (!name || !match) return h`<code class="docker-ref" title="${reference}">${reference}</code>`;
    return h`<span class="docker-ref-stack"><code class="docker-ref" title="${reference}">${name}</code><code class="docker-ref docker-ref-secondary" title="${digest}">sha256:${match[1]!.slice(0, 12)}</code></span>`;
}
