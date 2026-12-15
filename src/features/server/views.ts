import { CONTAINER_CATEGORY_LABELS, documentHtml, escapeHtml, infoTip, note, type NavigationOptions } from "../../html.ts";
import type { ClassifiedContainer } from "../../container-state.ts";
import type { ImageRemovalView, MaintenancePreviewView, MaintenanceView } from "../../host-maintenance.ts";
import type { ImageStorageReport, ImageStorageState } from "../../image-storage.ts";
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
import { formatBytes, formatPercent } from "../../web/format.ts";

const ATTENTION_LABELS: Record<AttentionReason, string> = {
    unhealthy: "Unhealthy",
    restarting: "Restarting",
    "exited-nonzero": "Exited with an error",
};

/** A stack link for a managed container, else the category, else a dash. */
function stackCell(container: ClassifiedContainer | null): string {
    if (!container) return `<span class="muted">Unattributed</span>`;
    if (container.stack) return `<a href="/stacks/${encodeURIComponent(container.stack)}">${escapeHtml(container.stack)}</a>`;
    return `<span class="muted">${escapeHtml(CONTAINER_CATEGORY_LABELS[container.category])}</span>`;
}

/** Empty-state row shared by the first render and the Live refresh. */
function emptyRow(columns: number, text: string): string {
    return `<tr><td colspan="${columns}" class="muted">${escapeHtml(text)}</td></tr>`;
}

function statRows(stats: ClassifiedStat[]): string {
    return stats
        .map((stat) => {
            // Used memory is the figure that matters; the limit is a hover detail
            // (Mem % already gives the proportion).
            const limit = stat.memLimitBytes === null ? "" : ` title="of ${escapeHtml(formatBytes(stat.memLimitBytes))}"`;
            const memory =
                stat.memUsedBytes === null
                    ? `<span class="muted">—</span>`
                    : `<span${limit}>${escapeHtml(formatBytes(stat.memUsedBytes))}</span>${usageBar(stat.memPercent === null ? null : stat.memPercent / 100)}`;
            return (
                `<tr><td><a href="/containers/${encodeURIComponent(stat.id)}">${escapeHtml(statDisplayName(stat))}</a></td>` +
                `<td>${stackCell(stat.container)}</td>` +
                `<td class="num">${escapeHtml(formatPercent(stat.cpuPercent))}</td>` +
                `<td class="num">${memory}</td>` +
                `<td class="num col-optional">${escapeHtml(formatPercent(stat.memPercent))}</td>` +
                `<td class="col-optional"><code>${escapeHtml(stat.netIo || "—")}</code></td>` +
                `<td class="col-optional"><code>${escapeHtml(stat.blockIo || "—")}</code></td>` +
                `<td class="num col-optional">${stat.pids === null ? `<span class="muted">—</span>` : stat.pids}</td></tr>`
            );
        })
        .join("");
}

/**
 * Rows for the Live stats table, shared with the first render. null means "not
 * obtained"; the caller keeps the last rows instead of replacing them.
 */
export function serverStatsRows(stats: ClassifiedStat[] | null): string | null {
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
export function usageBar(fraction: number | null): string {
    if (fraction === null || !Number.isFinite(fraction)) return "";
    const value = Math.min(Math.max(fraction, 0), 1);
    const width = Math.round(value * 1000) / 10;
    const high = value >= 0.9 ? " bar-high" : "";
    return `<svg class="bar${high}" viewBox="0 0 100 4" preserveAspectRatio="none" aria-hidden="true" focusable="false"><rect class="bar-track" width="100" height="4" rx="2"/><rect class="bar-fill" width="${width}" height="4" rx="2"/></svg>`;
}

function stackRows(stacks: StackUsage[], memoryTotalBytes: number | null): string {
    return stacks
        .map(
            (usage) =>
                `<tr><td><a href="/stacks/${encodeURIComponent(usage.stack)}">${escapeHtml(usage.stack)}</a></td>` +
                `<td class="num">${escapeHtml(formatPercent(usage.cpuPercent))}</td>` +
                `<td class="num">${escapeHtml(formatBytes(usage.memUsedBytes))}${usageBar(memoryTotalBytes ? usage.memUsedBytes / memoryTotalBytes : null)}</td>` +
                `<td class="num">${usage.containers}</td></tr>`,
        )
        .join("");
}

/** Rows for the Live stack table; null keeps the last rows. */
export function serverStackRows(stacks: StackUsage[] | null, memoryTotalBytes: number | null): string | null {
    if (stacks === null) return null;
    if (stacks.length === 0) return emptyRow(4, "No managed running containers.");
    return stackRows(stacks, memoryTotalBytes);
}

function attentionRows(items: AttentionItem[]): string {
    return items
        .map((item) => {
            const cls = item.reason === "unhealthy" ? "state-failed" : "state-stopped";
            const stack = item.stack
                ? `<a href="/stacks/${encodeURIComponent(item.stack)}">${escapeHtml(item.stack)}</a>`
                : `<span class="muted">—</span>`;
            return (
                `<tr><td><a href="/containers/${encodeURIComponent(item.id)}">${escapeHtml(item.name)}</a></td>` +
                `<td><span class="state ${cls}">${escapeHtml(ATTENTION_LABELS[item.reason])}</span></td><td>${stack}</td></tr>`
            );
        })
        .join("");
}

/** Rows for the Live attention table; null keeps the last rows. */
export function serverAttentionRows(items: AttentionItem[] | null): string | null {
    if (items === null) return null;
    if (items.length === 0) return emptyRow(3, "No current issues.");
    return attentionRows(items);
}

function exitedRows(items: AttentionItem[]): string {
    return items
        .map((item) => {
            const stack = item.stack
                ? `<a href="/stacks/${encodeURIComponent(item.stack)}">${escapeHtml(item.stack)}</a>`
                : `<span class="muted">—</span>`;
            return `<tr><td><a href="/containers/${encodeURIComponent(item.id)}">${escapeHtml(item.name)}</a></td><td>${stack}</td></tr>`;
        })
        .join("");
}

/** Exited-with-error rows for the Live refresh; null keeps the last rows. */
function serverExitedRows(items: AttentionItem[] | null): string | null {
    if (items === null) return null;
    return items.length === 0 ? "" : exitedRows(items);
}

/**
 * Stopped-with-an-error containers, folded under Needs attention. Kept in the
 * page even when empty (hidden) so the Live refresh can fill it.
 */
function exitedSection(items: AttentionItem[] | null): string {
    const list = items ?? [];
    const hidden = list.length === 0 ? " hidden" : "";
    return (
        `<details class="exited" id="live-exited"${hidden}><summary>Stopped with an error (<span id="live-exited-count">${list.length}</span>)</summary>` +
        `<div class="table-wrap"><table class="table"><thead><tr><th>Container</th><th>Stack</th></tr></thead><tbody id="live-exited-rows">${serverExitedRows(list) ?? ""}</tbody></table></div></details>`
    );
}

function diskRows(rows: DiskUsageRow[]): string {
    return rows
        .map(
            (row) =>
                `<tr><td>${escapeHtml(row.type)}</td>` +
                `<td>${row.totalCount === null ? `<span class="muted">—</span>` : row.totalCount}</td>` +
                `<td>${row.active === null ? `<span class="muted">—</span>` : row.active}</td>` +
                `<td class="num">${escapeHtml(row.size || "—")}</td>` +
                `<td class="num">${escapeHtml(row.reclaimable || "—")}${usageBar(row.sizeBytes && row.reclaimableBytes !== null ? row.reclaimableBytes / row.sizeBytes : null)}</td></tr>`,
        )
        .join("");
}

function engineFacts(info: EngineInfo): string {
    return (
        `<div class="table-wrap"><table class="table"><thead><tr><th>Operating system</th><th class="col-optional">Kernel</th><th>Architecture</th><th>Engine</th><th class="col-optional">Storage driver</th></tr></thead><tbody><tr>` +
        `<td>${escapeHtml(info.operatingSystem ?? "—")}</td>` +
        `<td class="col-optional">${escapeHtml(info.kernelVersion ?? "—")}</td>` +
        `<td>${escapeHtml(info.architecture ?? "—")}</td>` +
        `<td>${escapeHtml(info.engineVersion ?? "—")}</td>` +
        `<td class="col-optional">${escapeHtml(info.driver ?? "—")}</td></tr></tbody></table></div>`
    );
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

const IMAGE_REMOVAL_OUTCOMES: Record<string, string> = {
    removed: "Removed",
    skipped: "Skipped",
    refused: "Refused",
    unknown: "Unknown",
};

function timeTag(ms: number): string {
    const iso = new Date(ms).toISOString();
    return `<time datetime="${escapeHtml(iso)}" data-local-time="full">${escapeHtml(iso.slice(0, 19).replace("T", " "))} UTC</time>`;
}

function bytesText(bytes: number | null): string {
    return bytes === null ? "unknown" : formatBytes(bytes);
}

/** Short, display-only form of an immutable image ID; the full ID stays in the form value. */
function shortId(id: string | null): string {
    if (!id) return "unknown";
    return id.replace(/^sha256:/, "").slice(0, 12);
}

function imageRows(images: ImageStorageReport): string {
    if (images.images.length === 0) return emptyRow(4, "No local images.");
    return images.images
        .map((entry) => {
            const refs = entry.references.join(", ") || "<none>";
            const selectable = entry.state === "reclaimable" && entry.id !== null;
            const box = selectable
                ? `<input type="checkbox" name="image" value="${escapeHtml(entry.id!)}" checked aria-label="Select ${escapeHtml(refs)} (${escapeHtml(shortId(entry.id))})">`
                : "";
            return (
                `<tr><td>${box}</td>` +
                `<td><code>${escapeHtml(refs)}</code><div class="muted">ID <code>${escapeHtml(shortId(entry.id))}</code></div></td>` +
                `<td class="num">${escapeHtml(bytesText(entry.uniqueBytes))}</td>` +
                `<td>${escapeHtml(IMAGE_STATE_LABELS[entry.state])}</td></tr>`
            );
        })
        .join("");
}

function imageStorageSummary(report: ImageStorageReport): string {
    const states: ImageStorageState[] = ["used", "desired", "protected", "reclaimable"];
    return (
        `<div class="stats" aria-label="Local image storage">` +
        states
            .map((state) => {
                const count = report.summary[state];
                return `<div class="stat"><span class="stat-value">${escapeHtml(bytesText(count.bytes))}</span><span class="stat-label">${escapeHtml(IMAGE_STATE_LABELS[state])} (${count.count})</span></div>`;
            })
            .join("") +
        `</div>`
    );
}

function imageTableHead(): string {
    return `<thead><tr><th></th><th>Image</th><th class="num">Size</th><th>Status</th></tr></thead>`;
}

function estimateBlock(view: MaintenancePreviewView | null, csrf: string, running: boolean): string {
    const href = "/server?estimate=1#maintenance";
    if (view === null) return `<p><a class="btn" href="${href}">Inspect Docker storage</a></p>`;
    if (view.preview === null) {
        return `${note("warn", view.note ?? "The estimate is unavailable.")}<p><a class="btn" href="${href}">Try again</a></p>`;
    }
    const readAt = view.readAt === null ? "" : ` ${timeTag(view.readAt)}`;
    const build = view.preview.buildCache;
    const buildSpace = build.count === 0 ? "—" : build.bytes === null ? "unknown" : formatBytes(build.bytes);
    const images = view.preview.images;
    const reclaimable = images.summary.reclaimable;
    const warning = images.desiredComplete
        ? ""
        : note("warn", "The images declared by every stack could not be fully resolved, so no image is marked Reclaimable.");
    const table = `<div class="table-wrap"><table class="table">${imageTableHead()}<tbody>${imageRows(images)}</tbody></table></div>`;
    const imageSection =
        reclaimable.count > 0
            ? `<form method="post" action="/server/images/review" class="form">` +
              `<input type="hidden" name="csrf" value="${escapeHtml(csrf)}">` +
              table +
              `<p class="muted">Reclaimable images are preselected. The review step shows the exact list and cumulative image size before anything is removed.</p>` +
              `<button type="submit" class="btn" data-busy-label="Checking…"${running ? " disabled" : ""}>Review removal</button>` +
              `</form>`
            : table;
    return (
        `<div class="table-wrap"><table class="table"><thead><tr><th>Scope</th><th>Estimated items</th><th class="num">Estimated space</th></tr></thead>` +
        `<tbody><tr><td>${escapeHtml(MAINTENANCE_CARDS["build-cache"].title)}</td><td>${build.count}</td><td class="num">${escapeHtml(buildSpace)}</td></tr></tbody></table></div>` +
        `<p class="muted">Estimated${readAt} from Docker's rounded disk usage figures. Actual results can differ. · <a href="${href}">Inspect again</a></p>` +
        `<h3>Local images</h3>` +
        imageStorageSummary(images) +
        warning +
        imageSection
    );
}

export interface ServerImageReview {
    items: { id: string; references: string[] }[];
    bytes: number | null;
}

function imageReviewBlock(review: ServerImageReview, csrf: string): string {
    const count = review.items.length;
    const size = review.bytes === null ? "cumulative size unknown" : `${formatBytes(review.bytes)} cumulative image size`;
    const refs = review.items
        .map((item) => {
            const references = [...new Set(item.references)].join(", ") || "<none>";
            return `<li><code>${escapeHtml(references)}</code> <span class="muted">ID <code>${escapeHtml(shortId(item.id))}</code></span></li>`;
        })
        .join("");
    const plural = count === 1 ? "image" : "images";
    return (
        `<section class="card" id="image-review"><h2>Confirm image removal</h2>` +
        note(
            "warn",
            "Docker removes these images by immutable ID. A tag, stopped container or build reference can make Docker refuse one; nothing is forced. A removed image must be pulled or rebuilt to be used again.",
        ) +
        `<p><strong>${count}</strong> ${plural} selected · ${escapeHtml(size)}</p>` +
        `<ul>${refs}</ul>` +
        `<form method="post" action="/server/images/remove" class="form inline-form">` +
        `<input type="hidden" name="csrf" value="${escapeHtml(csrf)}">` +
        review.items.map((item) => `<input type="hidden" name="image" value="${escapeHtml(item.id)}">`).join("") +
        `<input type="hidden" name="confirm" value="1">` +
        `<button type="submit" class="btn btn-danger" data-busy-label="Starting…">Remove ${count} ${plural}</button>` +
        `</form>` +
        `<p class="muted"><a href="/server?estimate=1#maintenance">Cancel and inspect again</a></p></section>`
    );
}

function imageRemovalStatus(view: ImageRemovalView): string {
    const plural = view.selectedCount === 1 ? "image" : "images";
    if (view.status === "running") {
        return `<div data-maintenance-wait="/server/maintenance/status" data-started-at="${view.startedAt}">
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
    const rows = view.items
        .map((item) => {
            const refs = item.references.join(", ") || item.id || "unknown";
            return `<tr><td><code>${escapeHtml(refs)}</code></td><td>${escapeHtml(IMAGE_REMOVAL_OUTCOMES[item.outcome] ?? item.outcome)}</td><td>${escapeHtml(item.detail ?? "")}</td></tr>`;
        })
        .join("");
    const table =
        rows.length === 0
            ? ""
            : `<div class="table-wrap"><table class="table"><thead><tr><th>Image</th><th>Result</th><th>Detail</th></tr></thead><tbody>${rows}</tbody></table></div>`;
    return (
        note(kind, text) +
        `<p class="muted">Started ${timeTag(view.startedAt)}` +
        (view.endedAt === null ? "" : ` · ended ${timeTag(view.endedAt)}`) +
        `</p>` +
        `<form method="get" action="/server"><button type="submit" class="btn btn-quiet">Refresh status</button></form>` +
        table
    );
}

export interface ServerPageOptions {
    csrf: string;
    access?: string;
    instanceName?: string;
    timezone?: string;
    nav?: NavigationOptions;
    insights: Insights;
    /** Disk usage when requested with ?disk=1; null shows the on-demand link. */
    disk: DiskUsage | null;
    /**
     * Last build-cache prune and image removal views in this process, if any,
     * and the on-demand storage inspection when requested with ?estimate=1.
     */
    maintenance: {
        last: MaintenanceView | null;
        imagesLast: ImageRemovalView | null;
        preview: MaintenancePreviewView | null;
    };
    /** Confirmation step before an explicit image removal (ADR 0064). */
    imageReview?: ServerImageReview | null;
}

/**
 * Read-only Docker diagnostics for the host's engine: what runs, what consumes,
 * and what needs attention. Honest by construction: engine facts are labelled as
 * the daemon's machine (not host monitoring), disk usage is Docker-managed only,
 * stack CPU is a cumulative figure that may exceed 100 %, and an unavailable
 * section is never rendered as zero.
 */
export function serverPage(options: ServerPageOptions): string {
    const { insights } = options;

    const engineCard =
        `<section class="card"><h2>Docker engine${infoTip("As Docker sees it: this can be a virtual machine rather than the physical server.")}</h2>` +
        (insights.info
            ? `<div class="stats" aria-label="Docker Engine summary">` +
              `<div class="stat"><span class="stat-value">${insights.info.cpus ?? "—"}</span><span class="stat-label">CPUs</span></div>` +
              `<div class="stat"><span class="stat-value">${escapeHtml(formatBytes(insights.info.memoryTotalBytes))}</span><span class="stat-label">Memory</span></div>` +
              `<div class="stat"><span class="stat-value" id="live-running">${insights.runningContainers ?? "—"}</span><span class="stat-label">Running containers</span></div>` +
              `<div class="stat"><span class="stat-value" id="live-attention">${insights.attention === null ? "—" : insights.attention.length}</span><span class="stat-label">Needs attention</span></div>` +
              `</div>` +
              engineFacts(insights.info)
            : `<p class="muted">Engine details are unavailable.</p>`) +
        `</section>`;

    const topCard =
        `<section class="card"><h2>Top containers by CPU${infoTip("Network and block I/O are totals since each container started.")}</h2>` +
        `<div class="table-wrap"><table class="table"><thead><tr><th>Container</th><th>Stack</th><th class="num">CPU</th><th class="num">Memory</th><th class="num col-optional">Mem %</th><th class="col-optional">Network I/O</th><th class="col-optional">Block I/O</th><th class="num col-optional">PIDs</th></tr></thead><tbody id="live-stats">` +
        (serverStatsRows(insights.stats) ?? emptyRow(8, "Container usage is unavailable.")) +
        `</tbody></table></div>` +
        `</section>`;

    const stacksCard =
        `<section class="card"><h2>Usage by stack${infoTip("CPU adds up the stack's containers. 100 % is one core, so it can go higher.")}</h2>` +
        `<div class="table-wrap"><table class="table"><thead><tr><th>Stack</th><th class="num">CPU</th><th class="num">Memory</th><th class="num">Containers</th></tr></thead><tbody id="live-stacks"${insights.info?.memoryTotalBytes ? ` data-mem-total="${insights.info.memoryTotalBytes}"` : ""}>` +
        (serverStackRows(insights.stacks, insights.info?.memoryTotalBytes ?? null) ?? emptyRow(4, "Per-stack usage is unavailable.")) +
        `</tbody></table></div>` +
        `</section>`;

    const attentionCard =
        `<section class="card"><h2>Needs attention${infoTip("Unhealthy or restarting right now. Containers that stopped with an error are listed below: a finished job often ends that way.")}</h2>` +
        `<div class="table-wrap"><table class="table"><thead><tr><th>Container</th><th>Issue</th><th>Stack</th></tr></thead><tbody id="live-attention-rows">` +
        (serverAttentionRows(insights.attention) ?? emptyRow(3, "Container health could not be checked.")) +
        `</tbody></table></div>` +
        exitedSection(insights.exited) +
        `</section>`;

    let diskCard: string;
    if (options.disk === null) {
        diskCard = `<p><a class="btn" href="/server?disk=1">Show disk usage</a></p>`;
    } else if (options.disk.rows === null) {
        diskCard =
            note("warn", options.disk.note ?? "Docker disk usage is unavailable.") +
            `<p><a class="btn" href="/server?disk=1">Try again</a></p>`;
    } else {
        const readAt =
            options.disk.readAt === null
                ? ""
                : `<p class="muted">Read ${timeTag(options.disk.readAt)} · <a href="/server?disk=1">Read again</a></p>`;
        diskCard =
            `<div class="table-wrap"><table class="table"><thead><tr><th>Type</th><th>Items</th><th>Active</th><th class="num">Size</th><th class="num">Reclaimable</th></tr></thead><tbody>${diskRows(options.disk.rows)}</tbody></table></div>` +
            readAt;
    }
    const diskSection = `<section class="card"><h2>Docker disk usage${infoTip("Images, containers, volumes and build cache only, not the whole disk.")}</h2>${diskCard}</section>`;

    const last = options.maintenance.last;
    const imagesLast = options.maintenance.imagesLast;
    const running = last?.status === "running" || imagesLast?.status === "running";
    let status = `<p class="muted">No maintenance has run since the panel started.</p>`;
    if (last) {
        const card = MAINTENANCE_CARDS[last.scope];
        if (last.status === "running") {
            // With JavaScript the card polls the status and reloads when the run
            // ends; without it, the button below is the way to follow it.
            status = `<div data-maintenance-wait="/server/maintenance/status" data-started-at="${last.startedAt}">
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
            status =
                note(kind, text) +
                `<p class="muted">Started ${timeTag(last.startedAt)}` +
                (last.endedAt === null ? "" : ` · ended ${timeTag(last.endedAt)}`) +
                (last.timedOut ? " · reached its deadline" : "") +
                (last.truncated ? " · output truncated" : "") +
                `</p>` +
                `<form method="get" action="/server"><button type="submit" class="btn btn-quiet">Refresh status</button></form>` +
                (last.output.length === 0
                    ? ""
                    : `<details><summary>Command output</summary><pre class="output">${escapeHtml(last.output.replace(/\s+$/, "") || "(no output)")}</pre></details>`);
        }
    }
    const forms = MAINTENANCE_SCOPES.map((scope) => {
        const card = MAINTENANCE_CARDS[scope];
        return (
            `<details class="confirm"><summary><span class="btn btn-danger">${escapeHtml(card.button)}</span></summary>` +
            `<div class="confirm-panel">${note("warn", card.warning)}` +
            `<form method="post" action="/server/maintenance" class="form inline-form">` +
            `<input type="hidden" name="csrf" value="${escapeHtml(options.csrf)}">` +
            `<input type="hidden" name="scope" value="${scope}">` +
            `<input type="hidden" name="confirm" value="1">` +
            `<button type="submit" class="btn btn-danger" data-busy-label="Starting…"${running ? " disabled" : ""}>${escapeHtml(card.confirm)}</button>` +
            `</form></div></details>`
        );
    }).join("");
    const imageStatus = imagesLast ? imageRemovalStatus(imagesLast) : "";
    const maintenanceCard =
        `<section class="card" id="maintenance"><h2>Docker maintenance${infoTip("The build-cache prune is fixed; images are removed only after you select and review exact Docker IDs. Volumes are never removed and nothing runs on a schedule.")}</h2>` +
        `<p class="muted">Prune the build cache or remove selected local images on the engine this panel is connected to. Running and stopped containers keep their images; volumes are never removed. The build cache is limited to data older than 7 days, and a run keeps running if you close the page.</p>` +
        estimateBlock(options.maintenance.preview, options.csrf, running) +
        status +
        imageStatus +
        `<div class="op-list">${forms}</div>` +
        `</section>`;
    const reviewCard = options.imageReview ? imageReviewBlock(options.imageReview, options.csrf) : "";

    const body =
        `<p class="crumbs"><a href="/">← All stacks</a></p>` +
        `<div class="page-head"><h1>Server${infoTip("Only what Docker reports. Server load, uptime, filesystems and system updates are not shown.")}</h1></div>` +
        `<div class="server-toolbar" data-server-live data-server-stats="/server/stats" data-live-interval="15000">` +
        `<label class="live-toggle"><input type="checkbox" id="server-live"> Live (every 15 s)</label>` +
        `<span class="muted">Updated <time id="live-read-at" datetime="${escapeHtml(new Date(insights.readAt).toISOString())}" data-local-time="full">${escapeHtml(new Date(insights.readAt).toISOString().slice(0, 19).replace("T", " "))} UTC</time></span>` +
        `<span id="server-live-status" class="muted" role="status" aria-live="polite"></span>` +
        `<a class="btn btn-quiet" href="/server">Refresh</a>` +
        `</div>` +
        `<p class="lead">What runs on this Docker engine and what it uses.</p>` +
        insights.notes.map((text) => note("warn", text)).join("") +
        engineCard +
        topCard +
        stacksCard +
        attentionCard +
        diskSection +
        reviewCard +
        maintenanceCard;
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
        statsHtml: serverStatsRows(insights.stats),
        stacksHtml: serverStackRows(insights.stacks, memoryTotalBytes),
        attentionHtml: serverAttentionRows(insights.attention),
        exitedHtml: serverExitedRows(insights.exited),
        exitedCount: insights.exited === null ? null : insights.exited.length,
    };
}
