import { CONTAINER_CATEGORY_LABELS, type ClassifiedContainer } from "../../container-state.ts";
import { documentHtml, infoTip, note, type NavigationOptions } from "../../html.ts";
import type { ImageRemovalView, MaintenancePreviewView, MaintenanceView, VolumeRemovalView } from "../../host-maintenance.ts";
import {
    VOLUME_IDENTITY_SEPARATOR,
    type ImageStorageReport,
    type ImageStorageState,
    type VolumeStorageEntry,
    type VolumeStorageReport,
    type VolumeStorageState,
} from "../../image-storage.ts";
import {
    statDisplayName,
    type AttentionItem,
    type AttentionReason,
    type ClassifiedStat,
    type DiskUsage,
    type DiskUsageRow,
    type EngineInfo,
    type Insights,
    type StackUsage,
} from "../../insights.ts";
import { MAINTENANCE_SCOPES, type MaintenanceScope } from "../../maintenance.ts";
import { imageIdCell, imageReferenceCell } from "../../web/docker-display.ts";
import { formatBytes, formatPercent } from "../../web/format.ts";
import type { ImageBuildCatalog, ImageBuildRecipe } from "../../image-catalog.ts";
import type { ServerAddress } from "../../server-addresses.ts";
import { EMPTY, h, type SafeHtml } from "../../framework/html.ts";

const ATTENTION_LABELS: Record<AttentionReason, string> = {
    unhealthy: "Unhealthy",
    restarting: "Restarting",
    "exited-nonzero": "Exited with an error",
};

/** A stack link for a managed container, else the category, else a dash. */
function stackCell(container: ClassifiedContainer | null): SafeHtml {
    if (!container) return h`<span class="muted">Unattributed</span>`;
    if (container.stack) return h`<a href="/stacks/${encodeURIComponent(container.stack)}">${container.stack}</a>`;
    return h`<span class="muted">${CONTAINER_CATEGORY_LABELS[container.category]}</span>`;
}

/** Empty-state row shared by the first render and the Live refresh. */
function emptyRow(columns: number, text: string): SafeHtml {
    return h`<tr><td colspan="${columns}" class="muted">${text}</td></tr>`;
}

function statRows(stats: ClassifiedStat[]): SafeHtml {
    return h`${stats.map((stat) => {
        // Used memory is the figure that matters; the limit is a hover detail
        // (Mem % already gives the proportion).
        const limit = stat.memLimitBytes === null ? "" : h` title="of ${formatBytes(stat.memLimitBytes)}"`;
        const memory =
            stat.memUsedBytes === null
                ? h`<span class="muted">—</span>`
                : h`<span${limit}>${formatBytes(stat.memUsedBytes)}</span>${usageBar(stat.memPercent === null ? null : stat.memPercent / 100)}`;
        return h`<tr><td><a href="/containers/${encodeURIComponent(stat.id)}">${statDisplayName(stat)}</a></td><td>${stackCell(stat.container)}</td><td class="num">${formatPercent(stat.cpuPercent)}</td><td class="num">${memory}</td><td class="num col-optional">${formatPercent(stat.memPercent)}</td><td class="col-optional"><code>${stat.netIo || "—"}</code></td><td class="col-optional"><code>${stat.blockIo || "—"}</code></td><td class="num col-optional">${stat.pids === null ? h`<span class="muted">—</span>` : stat.pids}</td></tr>`;
    })}`;
}

/**
 * Rows for the Live stats table, shared with the first render. null means "not
 * obtained"; the caller keeps the last rows instead of replacing them.
 */
export function serverStatsRows(stats: ClassifiedStat[] | null): SafeHtml | null {
    if (stats === null) return null;
    if (stats.length === 0) return emptyRow(8, "No running containers.");
    return statRows([...stats].sort((a, b) => (b.cpuPercent ?? -1) - (a.cpuPercent ?? -1)));
}

/**
 * A thin usage bar under a number. Inline SVG with the width as an attribute,
 * so the CSP (no inline styles) allows it; colors come from CSS. Decorative:
 * the number next to it carries the value, so the SVG is hidden from screen
 * readers. Nothing when the fraction is unknown.
 */
export function usageBar(fraction: number | null): SafeHtml {
    if (fraction === null || !Number.isFinite(fraction)) return EMPTY;
    const value = Math.min(Math.max(fraction, 0), 1);
    const width = Math.round(value * 1000) / 10;
    const high = value >= 0.9 ? " bar-high" : "";
    return h`<svg class="bar${high}" viewBox="0 0 100 4" preserveAspectRatio="none" aria-hidden="true" focusable="false"><rect class="bar-track" width="100" height="4" rx="2"/><rect class="bar-fill" width="${width}" height="4" rx="2"/></svg>`;
}

function stackRows(stacks: StackUsage[], memoryTotalBytes: number | null): SafeHtml {
    return h`${stacks.map(
        (usage) =>
            h`<tr><td><a href="/stacks/${encodeURIComponent(usage.stack)}">${usage.stack}</a></td><td class="num">${formatPercent(usage.cpuPercent)}</td><td class="num">${formatBytes(usage.memUsedBytes)}${usageBar(memoryTotalBytes ? usage.memUsedBytes / memoryTotalBytes : null)}</td><td class="num">${usage.containers}</td></tr>`,
    )}`;
}

/** Rows for the Live stack table; null keeps the last rows. */
export function serverStackRows(stacks: StackUsage[] | null, memoryTotalBytes: number | null): SafeHtml | null {
    if (stacks === null) return null;
    if (stacks.length === 0) return emptyRow(4, "No managed running containers.");
    return stackRows(stacks, memoryTotalBytes);
}

function attentionRows(items: AttentionItem[]): SafeHtml {
    return h`${items.map((item) => {
        const cls = item.reason === "unhealthy" ? "state-failed" : "state-stopped";
        const stack = item.stack
            ? h`<a href="/stacks/${encodeURIComponent(item.stack)}">${item.stack}</a>`
            : h`<span class="muted">—</span>`;
        return h`<tr><td><a href="/containers/${encodeURIComponent(item.id)}">${item.name}</a></td><td><span class="state ${cls}">${ATTENTION_LABELS[item.reason]}</span></td><td>${stack}</td></tr>`;
    })}`;
}

/** Rows for the Live attention table; null keeps the last rows. */
export function serverAttentionRows(items: AttentionItem[] | null): SafeHtml | null {
    if (items === null) return null;
    if (items.length === 0) return emptyRow(3, "No current issues.");
    return attentionRows(items);
}

function exitedRows(items: AttentionItem[]): SafeHtml {
    return h`${items.map((item) => {
        const stack = item.stack
            ? h`<a href="/stacks/${encodeURIComponent(item.stack)}">${item.stack}</a>`
            : h`<span class="muted">—</span>`;
        return h`<tr><td><a href="/containers/${encodeURIComponent(item.id)}">${item.name}</a></td><td>${stack}</td></tr>`;
    })}`;
}

/** Exited-with-error rows for the Live refresh; null keeps the last rows. */
function serverExitedRows(items: AttentionItem[] | null): SafeHtml | null {
    if (items === null) return null;
    return items.length === 0 ? h`` : exitedRows(items);
}

/**
 * Stopped-with-an-error containers, folded under Needs attention. Kept in the
 * page even when empty (hidden) so the Live refresh can fill it.
 */
function exitedSection(items: AttentionItem[] | null): SafeHtml {
    const list = items ?? [];
    const hidden = list.length === 0 ? h` hidden` : "";
    return h`<details class="exited" id="live-exited"${hidden}><summary>Stopped with an error (<span id="live-exited-count">${list.length}</span>)</summary><div class="table-wrap"><table class="table"><thead><tr><th>Container</th><th>Stack</th></tr></thead><tbody id="live-exited-rows">${serverExitedRows(list) ?? ""}</tbody></table></div></details>`;
}

function diskRows(rows: DiskUsageRow[]): SafeHtml {
    return h`${rows.map(
        (row) =>
            h`<tr><td>${row.type}</td><td>${row.totalCount === null ? h`<span class="muted">—</span>` : row.totalCount}</td><td>${row.active === null ? h`<span class="muted">—</span>` : row.active}</td><td class="num">${row.size || "—"}</td><td class="num">${row.reclaimable || "—"}${usageBar(row.sizeBytes && row.reclaimableBytes !== null ? row.reclaimableBytes / row.sizeBytes : null)}</td></tr>`,
    )}`;
}

function engineFacts(info: EngineInfo): SafeHtml {
    return h`<div class="table-wrap"><table class="table"><thead><tr><th>Operating system</th><th class="col-optional">Kernel</th><th>Architecture</th><th>Engine</th><th class="col-optional">Storage driver</th></tr></thead><tbody><tr><td>${info.operatingSystem ?? "—"}</td><td class="col-optional">${info.kernelVersion ?? "—"}</td><td>${info.architecture ?? "—"}</td><td>${info.engineVersion ?? "—"}</td><td class="col-optional">${info.driver ?? "—"}</td></tr></tbody></table></div>`;
}

const MAINTENANCE_CARDS: Record<MaintenanceScope, { title: string; button: string; confirm: string; warning: string }> = {
    "build-cache": {
        title: "Build cache",
        button: "Prune build cache…",
        confirm: "Yes, prune the build cache",
        warning:
            "Build cache entries older than 7 days are removed. The next builds are slower until the cache is rebuilt. Cache kept by a separate Buildx builder or collected by BuildKit garbage collection is not covered.",
    },
};

const IMAGE_STATE_LABELS: Record<ImageStorageState, string> = {
    used: "Used",
    desired: "Desired",
    protected: "Protected",
    reclaimable: "Reclaimable",
    recent: "Recent",
    unknown: "Unknown",
};

const VOLUME_STATE_LABELS: Record<VolumeStorageState, string> = {
    used: "In use",
    unused: "Not in use",
    unknown: "Unknown",
};

const IMAGE_REMOVAL_OUTCOMES: Record<string, string> = {
    removed: "Removed",
    skipped: "Skipped",
    refused: "Refused",
    unknown: "Unknown",
};

function timeTag(ms: number): SafeHtml {
    const iso = new Date(ms).toISOString();
    return h`<time datetime="${iso}" data-local-time="full">${iso.slice(0, 19).replace("T", " ")} UTC</time>`;
}

function bytesText(bytes: number | null): string {
    return bytes === null ? "unknown" : formatBytes(bytes);
}

/** Short, display-only form of an immutable image ID; the full ID stays in the form value. */
function shortId(id: string | null): string {
    if (!id) return "unknown";
    return id.replace(/^sha256:/, "").slice(0, 12);
}

function imageRows(images: ImageStorageReport): SafeHtml {
    if (images.images.length === 0) return emptyRow(4, "No local images.");
    return h`${images.images.map((entry) => {
        const refs = entry.references.join(", ") || "<none>";
        const selectable = entry.state === "reclaimable" && entry.id !== null;
        const box = selectable
            ? h`<input type="checkbox" name="image" value="${entry.id!}" checked aria-label="Select ${refs} (${shortId(entry.id)})">`
            : "";
        const referenceList = entry.references.length
            ? h`<span class="docker-ref-list">${entry.references.map((reference) => imageReferenceCell(reference))}</span>`
            : h`<span class="muted">&lt;none&gt;</span>`;
        const id = entry.id ? imageIdCell(entry.id) : h`<span class="muted">unknown</span>`;
        return h`<tr><td>${box}</td><td>${referenceList}<div class="muted">ID ${id}</div></td><td class="num">${bytesText(entry.uniqueBytes)}</td><td>${IMAGE_STATE_LABELS[entry.state]}</td></tr>`;
    })}`;
}

function imageStorageSummary(report: ImageStorageReport): SafeHtml {
    const states: ImageStorageState[] = ["used", "desired", "protected", "reclaimable"];
    return h`<div class="stats" aria-label="Local image storage">${states.map((state) => {
        const count = report.summary[state];
        return h`<div class="stat"><span class="stat-value">${bytesText(count.bytes)}</span><span class="stat-label">${IMAGE_STATE_LABELS[state]} (${count.count})</span></div>`;
    })}</div>`;
}

function imageTableHead(): SafeHtml {
    return h`<thead><tr><th></th><th>Image</th><th class="num">Size</th><th>Status</th></tr></thead>`;
}

function volumeRows(volumes: VolumeStorageReport): SafeHtml {
    if (volumes.volumes.length === 0) return emptyRow(6, "No local volumes.");
    return h`${volumes.volumes.map((entry) => volumeRow(entry))}`;
}

function volumeRow(entry: VolumeStorageEntry): SafeHtml {
    const box = entry.removable
        ? h`<input type="checkbox" name="volume" value="${entry.name}" aria-label="Select volume ${entry.name}">`
        : "";
    const kind = entry.anonymous ? "anonymous" : "named";
    const project = entry.project ? h`<span>${entry.project}</span>` : h`<span class="muted">—</span>`;
    return h`<tr><td>${box}</td><td><code>${entry.name}</code><div class="muted">${kind} · ${entry.driver || "unknown driver"}</div></td><td>${project}</td><td class="num">${bytesText(entry.sizeBytes)}</td><td>${entry.links === null ? h`<span class="muted">—</span>` : entry.links}</td><td>${VOLUME_STATE_LABELS[entry.state]}</td></tr>`;
}

function volumeStorageSummary(report: VolumeStorageReport): SafeHtml {
    const states: VolumeStorageState[] = ["used", "unused", "unknown"];
    return h`<div class="stats" aria-label="Docker volumes">${states.map((state) => {
        const count = report.summary[state];
        return h`<div class="stat"><span class="stat-value">${bytesText(count.bytes)}</span><span class="stat-label">${VOLUME_STATE_LABELS[state]} (${count.count})</span></div>`;
    })}</div>`;
}

function volumeSection(report: VolumeStorageReport, csrf: string, running: boolean): SafeHtml {
    const table = h`<div class="table-wrap"><table class="table"><thead><tr><th></th><th>Volume</th><th>Stack</th><th class="num">Size</th><th class="num">Containers</th><th>Status</th></tr></thead><tbody>${volumeRows(report)}</tbody></table></div>`;
    const removal =
        report.removableNames.length > 0
            ? h`<form method="post" action="/server/volumes/review" class="form"><input type="hidden" name="csrf" value="${csrf}">${table}<p class="muted">Only volumes Docker reports as not in use can be selected. They are not preselected: removing one deletes its data permanently. The review step shows the exact list before anything is removed.</p><button type="submit" class="btn" data-busy-label="Checking…"${running ? h` disabled` : ""}>Review selected volumes</button></form>`
            : table;
    return h`<h3>Volumes</h3>${volumeStorageSummary(report)}${note("warn", "“Not in use” only means no container references the volume right now. It can still contain the only copy of important data.")}${removal}`;
}

function estimateBlock(view: MaintenancePreviewView | null, csrf: string, running: boolean): SafeHtml {
    const href = "/server?estimate=1#maintenance";
    if (view === null) return h`<p><a class="btn" href="${href}">Inspect Docker storage</a></p>`;
    if (view.preview === null) {
        return h`${note("warn", view.note ?? "The estimate is unavailable.")}<p><a class="btn" href="${href}">Try again</a></p>`;
    }
    const readAt = view.readAt === null ? "" : h` ${timeTag(view.readAt)}`;
    const build = view.preview.buildCache;
    const buildSpace = build.count === 0 ? "—" : build.bytes === null ? "unknown" : formatBytes(build.bytes);
    const images = view.preview.images;
    const reclaimable = images.summary.reclaimable;
    const warning = images.desiredComplete
        ? ""
        : note("warn", "The images declared by every stack could not be fully resolved, so no image is marked Reclaimable.");
    const table = h`<div class="table-wrap"><table class="table">${imageTableHead()}<tbody>${imageRows(images)}</tbody></table></div>`;
    const imageSection =
        reclaimable.count > 0
            ? h`<form method="post" action="/server/images/review" class="form"><input type="hidden" name="csrf" value="${csrf}">${table}<p class="muted">Reclaimable images are preselected. The review step shows the exact list and cumulative image size before anything is removed.</p><button type="submit" class="btn" data-busy-label="Checking…"${running ? h` disabled` : ""}>Review removal</button></form>`
            : table;
    return h`<div class="table-wrap"><table class="table"><thead><tr><th>Scope</th><th>Estimated items</th><th class="num">Estimated space</th></tr></thead><tbody><tr><td>${MAINTENANCE_CARDS["build-cache"].title}</td><td>${build.count}</td><td class="num">${buildSpace}</td></tr></tbody></table></div><p class="muted">Estimated${readAt} from Docker's rounded disk usage figures. Actual results can differ. · <a href="${href}">Inspect again</a></p><h3>Local images</h3>${imageStorageSummary(images)}${warning}${imageSection}${volumeSection(view.preview.volumes, csrf, running)}`;
}

export interface ServerImageReview {
    items: { id: string; references: string[] }[];
    bytes: number | null;
}

export interface ServerVolumeReview {
    items: { name: string; project: string | null; createdAt: string }[];
    bytes: number | null;
}

function volumeReviewBlock(review: ServerVolumeReview, csrf: string): SafeHtml {
    const count = review.items.length;
    const plural = count === 1 ? "volume" : "volumes";
    const size = review.bytes === null ? "cumulative size unknown" : `${formatBytes(review.bytes)} cumulative size`;
    const names = h`${review.items.map((item) => {
        const project = item.project ? h` <span class="muted">stack ${item.project}</span>` : "";
        return h`<li><code>${item.name}</code>${project} <span class="muted">created ${item.createdAt}</span></li>`;
    })}`;
    return h`<section class="card" id="volume-review"><h2>Confirm volume removal</h2>${note(
        "warn",
        "Removing a volume permanently deletes its data. Docker removes these exact identities only after fresh checks that no container uses them and their creation timestamps still match; nothing is forced and there is no backup.",
    )}<p><strong>${count}</strong> ${plural} selected · ${size}</p><ul>${names}</ul><form method="post" action="/server/volumes/remove" class="form inline-form"><input type="hidden" name="csrf" value="${csrf}">${review.items.map((item) => h`<input type="hidden" name="volume" value="${item.name}${VOLUME_IDENTITY_SEPARATOR}${item.createdAt}">`)}<input type="hidden" name="confirm" value="1"><button type="submit" class="btn btn-danger" data-busy-label="Starting…">Remove ${count} ${plural}</button></form><p class="muted"><a href="/server?estimate=1#maintenance">Cancel and inspect again</a></p></section>`;
}

function imageReviewBlock(review: ServerImageReview, csrf: string): SafeHtml {
    const count = review.items.length;
    const size = review.bytes === null ? "cumulative size unknown" : `${formatBytes(review.bytes)} cumulative image size`;
    const refs = h`${review.items.map((item) => {
        const references = [...new Set(item.references)].join(", ") || "<none>";
        return h`<li><code>${references}</code> <span class="muted">ID <code>${shortId(item.id)}</code></span></li>`;
    })}`;
    const plural = count === 1 ? "image" : "images";
    return h`<section class="card" id="image-review"><h2>Confirm image removal</h2>${note(
        "warn",
        "Docker removes these images by immutable ID. A tag, stopped container or build reference can make Docker refuse one; nothing is forced. A removed image must be pulled or rebuilt to be used again.",
    )}<p><strong>${count}</strong> ${plural} selected · ${size}</p><ul>${refs}</ul><form method="post" action="/server/images/remove" class="form inline-form"><input type="hidden" name="csrf" value="${csrf}">${review.items.map((item) => h`<input type="hidden" name="image" value="${item.id}">`)}<input type="hidden" name="confirm" value="1"><button type="submit" class="btn btn-danger" data-busy-label="Starting…">Remove ${count} ${plural}</button></form><p class="muted"><a href="/server?estimate=1#maintenance">Cancel and inspect again</a></p></section>`;
}

function imageRemovalStatus(view: ImageRemovalView): SafeHtml {
    const plural = view.selectedCount === 1 ? "image" : "images";
    if (view.status === "running") {
        return h`<div data-maintenance-wait="/server/maintenance/status" data-started-at="${view.startedAt}">
${note("info", `Image removal: removing ${view.selectedCount} selected ${plural}.`)}
<p class="muted">Started ${timeTag(view.startedAt)}<span data-maintenance-elapsed></span>. <span data-maintenance-hint data-live-text="This page shows the outcome when it ends." data-signed-out-text="Your session ended: sign in again to see the outcome.">Reload to see the outcome.</span></p>
<form method="get" action="/server#maintenance"><button type="submit" class="btn btn-quiet">Refresh status</button></form>
</div>`;
    }
    const kind = view.status === "succeeded" ? "success" : view.status === "failed" ? "error" : "warn";
    const text =
        view.status === "succeeded"
            ? `Image removal finished for ${view.selectedCount} selected ${plural}.`
            : view.status === "failed"
              ? "Image removal failed before a definite result."
              : "The image removal outcome is unknown because Docker did not confirm every command. Check Docker disk usage before retrying.";
    const rows = h`${view.items.map((item) => {
        const refs = item.references.join(", ") || item.id || "unknown";
        return h`<tr><td><code>${refs}</code></td><td>${IMAGE_REMOVAL_OUTCOMES[item.outcome] ?? item.outcome}</td><td>${item.detail ?? ""}</td></tr>`;
    })}`;
    const table =
        view.items.length === 0
            ? ""
            : h`<div class="table-wrap"><table class="table"><thead><tr><th>Image</th><th>Result</th><th>Detail</th></tr></thead><tbody>${rows}</tbody></table></div>`;
    return h`${note(kind, text)}<p class="muted">Started ${timeTag(view.startedAt)}${view.endedAt === null ? "" : h` · ended ${timeTag(view.endedAt)}`}</p><form method="get" action="/server"><button type="submit" class="btn btn-quiet">Refresh status</button></form>${table}`;
}

function copyButton(value: string, label = "Copy"): SafeHtml {
    return h`<button type="button" class="btn btn-quiet copy-button" data-copy="${value}" hidden>${label}</button>`;
}

function serverAddressRows(addresses: ServerAddress[]): SafeHtml {
    return h`${addresses.map(
        (entry) =>
            h`<tr><td><code>${entry.address}</code></td><td>${entry.family}</td><td><code>${entry.interfaceName}</code></td><td>${entry.scope}</td><td><input class="copy-value" readonly value="${entry.address}" aria-label="${entry.family} address ${entry.address}">${copyButton(entry.address)}</td></tr>`,
    )}`;
}

function serverAddressCard(addresses: ServerAddress[]): SafeHtml {
    const table =
        addresses.length === 0
            ? h`<p class="muted">No non-loopback address was found in the panel network namespace.</p>`
            : h`<div class="table-wrap"><table class="table"><thead><tr><th>Address</th><th>Family</th><th>Interface</th><th>Scope</th><th>Copy</th></tr></thead><tbody>${serverAddressRows(addresses)}</tbody></table></div>`;
    return h`<section class="card"><h2>Server addresses${infoTip("Read from the network namespace of the panel. With the documented host-network deployment, these are the host interfaces; virtual Docker bridges are hidden.")}</h2>${table}<p class="muted">Select the address field manually when JavaScript or clipboard access is unavailable.</p></section>`;
}

function recipeBlock(recipe: ImageBuildRecipe): SafeHtml {
    const source = recipe.sourceUrl?.startsWith("https://") ? recipe.sourceUrl : null;
    const summary = recipe.summary === "" ? "" : h`<p>${recipe.summary}</p>`;
    const notes = recipe.notes.length === 0 ? "" : h`<ul>${recipe.notes.map((text) => h`<li>${text}</li>`)}</ul>`;
    const verify =
        recipe.verify === null
            ? ""
            : h`<h4>Verify</h4><div class="copy-toolbar">${copyButton(recipe.verify, "Copy verification")}</div><pre class="output">${recipe.verify}</pre>`;
    const sourceBlock = source === null ? "" : h`<p class="muted">Source: <a href="${source}" rel="noopener noreferrer">${source}</a></p>`;
    return h`<details class="image-recipe" id="recipe-${recipe.id}"><summary><strong>${recipe.label}</strong> <span class="muted">builds <code>${recipe.image}</code></span></summary>${summary}${notes}<div class="copy-toolbar">${copyButton(recipe.script, "Copy build script")}</div><pre class="output">${recipe.script}</pre>${verify}${sourceBlock}</details>`;
}

function imageCatalogCard(catalog: ImageBuildCatalog): SafeHtml {
    const problems = catalog.unavailable
        ? note("warn", catalog.unavailable)
        : h`${catalog.problems.map((problem) => note("warn", `${problem.file}: ${problem.reason}`))}`;
    const recipes =
        catalog.recipes.length === 0
            ? h`<p class="muted">No local recipes yet. Add one <code>.toml</code> file per image in <code>${catalog.directory}</code>, then reload this page. <a href="https://github.com/lekoala/compose-panel/blob/master/examples/image-catalog/frappe-lms-16.toml" target="_blank" rel="noopener noreferrer">Example recipe file</a></p>`
            : h`${catalog.recipes.map(recipeBlock)}`;
    return h`<section class="card" id="image-catalog"><h2>Local image build catalog${infoTip("TOML files maintained by the administrator in a local directory. They are shown and copied here, never executed by the panel.")}</h2><p class="muted">Choose a recipe, copy its script and run it in an SSH session on the Docker host. The resulting local image can then be referenced by a Compose stack. A recipe is shell code: review the current upstream source before running it.</p>${problems}${recipes}</section>`;
}

function volumeRemovalStatus(view: VolumeRemovalView): SafeHtml {
    const plural = view.selectedCount === 1 ? "volume" : "volumes";
    if (view.status === "running") {
        return h`<div data-maintenance-wait="/server/maintenance/status" data-started-at="${view.startedAt}">
${note("info", `Volume removal: removing ${view.selectedCount} selected ${plural}.`)}
<p class="muted">Started ${timeTag(view.startedAt)}<span data-maintenance-elapsed></span>. <span data-maintenance-hint data-live-text="This page shows the outcome when it ends." data-signed-out-text="Your session ended: sign in again to see the outcome.">Reload to see the outcome.</span></p>
<form method="get" action="/server#maintenance"><button type="submit" class="btn btn-quiet">Refresh status</button></form>
</div>`;
    }
    const kind = view.status === "succeeded" ? "success" : view.status === "failed" ? "error" : "warn";
    const text =
        view.status === "succeeded"
            ? `Volume removal finished for ${view.selectedCount} selected ${plural}.`
            : view.status === "failed"
              ? "Volume removal failed before a definite result."
              : "The volume removal outcome is unknown because Docker did not confirm every command. Check the volume list before retrying.";
    const rows = h`${view.items.map((item) => {
        const name = item.name || "unknown";
        return h`<tr><td><code>${name}</code></td><td>${item.project ?? ""}</td><td>${IMAGE_REMOVAL_OUTCOMES[item.outcome] ?? item.outcome}</td><td>${item.detail ?? ""}</td></tr>`;
    })}`;
    const table =
        view.items.length === 0
            ? ""
            : h`<div class="table-wrap"><table class="table"><thead><tr><th>Volume</th><th>Stack</th><th>Result</th><th>Detail</th></tr></thead><tbody>${rows}</tbody></table></div>`;
    return h`${note(kind, text)}<p class="muted">Started ${timeTag(view.startedAt)}${view.endedAt === null ? "" : h` · ended ${timeTag(view.endedAt)}`}</p><form method="get" action="/server"><button type="submit" class="btn btn-quiet">Refresh status</button></form>${table}`;
}

export interface ServerPageOptions {
    csrf: string;
    access?: string;
    instanceName?: string;
    timezone?: string;
    nav?: NavigationOptions;
    insights: Insights;
    serverAddresses: ServerAddress[];
    imageCatalog: ImageBuildCatalog;
    /** Disk usage when requested with ?disk=1; null shows the on-demand link. */
    disk: DiskUsage | null;
    /**
     * Last build-cache prune and image removal views in this process, if any,
     * and the on-demand storage inspection when requested with ?estimate=1.
     */
    maintenance: {
        last: MaintenanceView | null;
        imagesLast: ImageRemovalView | null;
        volumesLast: VolumeRemovalView | null;
        preview: MaintenancePreviewView | null;
    };
    /** Confirmation step before an explicit image removal (ADR 0064). */
    imageReview?: ServerImageReview | null;
    /** Confirmation step before an explicit volume removal. */
    volumeReview?: ServerVolumeReview | null;
}

/**
 * Read-only Docker diagnostics for the host's engine: what runs, what consumes,
 * and what needs attention. Honest by construction: engine facts are labelled as
 * the daemon's machine (not host monitoring), disk usage is Docker-managed only,
 * stack CPU is a cumulative figure that may exceed 100 %, and an unavailable
 * section is never rendered as zero.
 */
export function serverPage(options: ServerPageOptions): SafeHtml {
    const { insights } = options;

    const engineCard = h`<section class="card"><h2>Docker engine${infoTip("As Docker sees it: this can be a virtual machine rather than the physical server.")}</h2>${
        insights.info
            ? h`<div class="stats" aria-label="Docker Engine summary"><div class="stat"><span class="stat-value">${insights.info.cpus ?? "—"}</span><span class="stat-label">CPUs</span></div><div class="stat"><span class="stat-value">${formatBytes(insights.info.memoryTotalBytes)}</span><span class="stat-label">Memory</span></div><div class="stat"><span class="stat-value" id="live-running">${insights.runningContainers ?? "—"}</span><span class="stat-label">Running containers</span></div><div class="stat"><span class="stat-value" id="live-attention">${insights.attention === null ? "—" : insights.attention.length}</span><span class="stat-label">Needs attention</span></div></div>${engineFacts(insights.info)}`
            : h`<p class="muted">Engine details are unavailable.</p>`
    }</section>`;

    const topCard = h`<section class="card"><h2>Top containers by CPU${infoTip("Network and block I/O are totals since each container started.")}</h2><div class="table-wrap"><table class="table"><thead><tr><th>Container</th><th>Stack</th><th class="num">CPU</th><th class="num">Memory</th><th class="num col-optional">Mem %</th><th class="col-optional">Network I/O</th><th class="col-optional">Block I/O</th><th class="num col-optional">PIDs</th></tr></thead><tbody id="live-stats">${serverStatsRows(insights.stats) ?? emptyRow(8, "Container usage is unavailable.")}</tbody></table></div></section>`;

    const stacksCard = h`<section class="card"><h2>Usage by stack${infoTip("CPU adds up the stack's containers. 100 % is one core, so it can go higher.")}</h2><div class="table-wrap"><table class="table"><thead><tr><th>Stack</th><th class="num">CPU</th><th class="num">Memory</th><th class="num">Containers</th></tr></thead><tbody id="live-stacks"${insights.info?.memoryTotalBytes ? h` data-mem-total="${insights.info.memoryTotalBytes}"` : ""}>${serverStackRows(insights.stacks, insights.info?.memoryTotalBytes ?? null) ?? emptyRow(4, "Per-stack usage is unavailable.")}</tbody></table></div></section>`;

    const attentionCard = h`<section class="card"><h2>Needs attention${infoTip("Unhealthy or restarting right now. Containers that stopped with an error are listed below: a finished job often ends that way.")}</h2><div class="table-wrap"><table class="table"><thead><tr><th>Container</th><th>Issue</th><th>Stack</th></tr></thead><tbody id="live-attention-rows">${serverAttentionRows(insights.attention) ?? emptyRow(3, "Container health could not be checked.")}</tbody></table></div>${exitedSection(insights.exited)}</section>`;

    let diskCard: SafeHtml;
    if (options.disk === null) {
        diskCard = h`<p><a class="btn" href="/server?disk=1">Show disk usage</a></p>`;
    } else if (options.disk.rows === null) {
        diskCard = h`${note("warn", options.disk.note ?? "Docker disk usage is unavailable.")}<p><a class="btn" href="/server?disk=1">Try again</a></p>`;
    } else {
        const readAt =
            options.disk.readAt === null
                ? ""
                : h`<p class="muted">Read ${timeTag(options.disk.readAt)} · <a href="/server?disk=1">Read again</a></p>`;
        diskCard = h`<div class="table-wrap"><table class="table"><thead><tr><th>Type</th><th>Items</th><th>Active</th><th class="num">Size</th><th class="num">Reclaimable</th></tr></thead><tbody>${diskRows(options.disk.rows)}</tbody></table></div>${readAt}`;
    }
    const diskSection = h`<section class="card"><h2>Docker disk usage${infoTip("Images, containers, volumes and build cache only, not the whole disk.")}</h2>${diskCard}</section>`;

    const last = options.maintenance.last;
    const imagesLast = options.maintenance.imagesLast;
    const volumesLast = options.maintenance.volumesLast;
    const running = last?.status === "running" || imagesLast?.status === "running" || volumesLast?.status === "running";
    let status: SafeHtml = h`<p class="muted">No maintenance has run since the panel started.</p>`;
    if (last) {
        const card = MAINTENANCE_CARDS[last.scope];
        if (last.status === "running") {
            // With JavaScript the card polls the status and reloads when the run
            // ends; without it, the button below is the way to follow it.
            status = h`<div data-maintenance-wait="/server/maintenance/status" data-started-at="${last.startedAt}">
${note("info", `${card.title}: pruning is running.`)}
<p class="muted">Started ${timeTag(last.startedAt)}<span data-maintenance-elapsed></span>. <span data-maintenance-hint data-live-text="This page shows the outcome when it ends." data-signed-out-text="Your session ended: sign in again to see the outcome.">Reload to see the outcome.</span></p>
<form method="get" action="/server#maintenance"><button type="submit" class="btn btn-quiet">Refresh status</button></form>
</div>`;
        } else {
            const reclaimed =
                last.reclaimedBytes === null ? "Docker did not report a reclaimed size." : `${formatBytes(last.reclaimedBytes)} reclaimed.`;
            const kind = last.status === "succeeded" ? "success" : last.status === "failed" ? "error" : "warn";
            const text =
                last.status === "succeeded"
                    ? `${card.title} pruned. ${reclaimed}`
                    : last.status === "failed"
                      ? `${card.title} failed with exit code ${last.exitCode ?? "—"}. Some data may already have been removed: check Docker disk usage before retrying.`
                      : `${card.title}: the outcome is unknown because Docker did not confirm the end of the command. Check Docker disk usage before retrying.`;
            status = h`${note(kind, text)}<p class="muted">Started ${timeTag(last.startedAt)}${last.endedAt === null ? "" : h` · ended ${timeTag(last.endedAt)}`}${last.timedOut ? h` · reached its deadline` : ""}${last.truncated ? h` · output truncated` : ""}</p><form method="get" action="/server"><button type="submit" class="btn btn-quiet">Refresh status</button></form>${last.output.length === 0 ? "" : h`<details><summary>Command output</summary><pre class="output">${last.output.replace(/\s+$/, "") || "(no output)"}</pre></details>`}`;
        }
    }
    const forms = h`${MAINTENANCE_SCOPES.map((scope) => {
        const card = MAINTENANCE_CARDS[scope];
        return h`<details class="confirm"><summary><span class="btn btn-danger">${card.button}</span></summary><div class="confirm-panel">${note("warn", card.warning)}<form method="post" action="/server/maintenance" class="form inline-form"><input type="hidden" name="csrf" value="${options.csrf}"><input type="hidden" name="scope" value="${scope}"><input type="hidden" name="confirm" value="1"><button type="submit" class="btn btn-danger" data-busy-label="Starting…"${running ? h` disabled` : ""}>${card.confirm}</button></form></div></details>`;
    })}`;
    const imageStatus = imagesLast ? imageRemovalStatus(imagesLast) : "";
    const volumeStatus = volumesLast ? volumeRemovalStatus(volumesLast) : "";
    const maintenanceCard = h`<section class="card" id="maintenance"><h2>Docker maintenance${infoTip("The build-cache prune is fixed; images and volumes are removed only after you select and review exact entries. Nothing runs on a schedule.")}</h2><p class="muted">Prune the build cache, remove selected local images, or remove selected unused local volumes on the engine this panel is connected to. Running and stopped containers keep their images; a volume can only be selected while Docker reports it unused. The build cache is limited to data older than 7 days, and a run keeps running if you close the page.</p>${estimateBlock(options.maintenance.preview, options.csrf, running)}${status}${imageStatus}${volumeStatus}<div class="op-list">${forms}</div></section>`;
    const reviewCard = options.imageReview
        ? imageReviewBlock(options.imageReview, options.csrf)
        : options.volumeReview
          ? volumeReviewBlock(options.volumeReview, options.csrf)
          : "";

    const body = h`<p class="crumbs"><a href="/">← All stacks</a></p><div class="page-head"><h1>Server${infoTip("Only what Docker reports. Server load, uptime, filesystems and system updates are not shown.")}</h1></div><div class="server-toolbar" data-server-live data-server-stats="/server/stats" data-live-interval="15000"><label class="live-toggle"><input type="checkbox" id="server-live"> Live (every 15 s)</label><span class="muted">Updated <time id="live-read-at" datetime="${new Date(insights.readAt).toISOString()}" data-local-time="full">${new Date(insights.readAt).toISOString().slice(0, 19).replace("T", " ")} UTC</time></span><span id="server-live-status" class="muted" role="status" aria-live="polite"></span><a class="btn btn-quiet" href="/server">Refresh</a></div><p class="lead">What runs on this Docker engine and what it uses.</p>${insights.notes.map((text) => note("warn", text))}${serverAddressCard(options.serverAddresses)}${engineCard}${topCard}${stacksCard}${attentionCard}${diskSection}${imageCatalogCard(options.imageCatalog)}${reviewCard}${maintenanceCard}`;
    return documentHtml("Server", body, {
        logoutCsrf: options.csrf,
        access: options.access,
        instanceName: options.instanceName,
        timezone: options.timezone,
        scripts: ["/app.js"],
        nav: options.nav,
    });
}

/**
 * The dynamic zones of the Server page, rendered by the same functions as the
 * first render. A new column is therefore added once. A null section is a
 * collection failure: the browser keeps the last good rows instead of losing
 * data it already displayed. Counters are separate so an unavailable table
 * never makes the page look empty.
 */
export interface ServerLiveView {
    readAt: number;
    runningContainers: number | null;
    attentionCount: number | null;
    statsHtml: string | null;
    stacksHtml: string | null;
    attentionHtml: string | null;
    exitedHtml: string | null;
    exitedCount: number | null;
}

const wire = (view: SafeHtml | null): string | null => (view === null ? null : view.markup);

/**
 * `memoryTotalBytes` is the total already displayed by the page: the refresh
 * deliberately avoids `docker info`, and the stack memory bars must keep the
 * same scale. It only sizes a decorative bar and is never used for a decision.
 */
export function serverLiveView(insights: Insights, memoryTotalBytes: number | null): ServerLiveView {
    return {
        readAt: insights.readAt,
        runningContainers: insights.runningContainers,
        attentionCount: insights.attention === null ? null : insights.attention.length,
        statsHtml: wire(serverStatsRows(insights.stats)),
        stacksHtml: wire(serverStackRows(insights.stacks, memoryTotalBytes)),
        attentionHtml: wire(serverAttentionRows(insights.attention)),
        exitedHtml: wire(serverExitedRows(insights.exited)),
        exitedCount: insights.exited === null ? null : insights.exited.length,
    };
}
