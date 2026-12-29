import { EMPTY, h, type SafeHtml } from "../../framework/html.ts";
import { documentHtml, note, type NavigationOptions, type NoteKind } from "../../html.ts";
import type { GlobalImageCheckView } from "../../image-check.ts";
import { imageReferenceCell } from "../../web/docker-display.ts";
import { NOT_TRACKED_TEXT, REMOTE_REASON_TEXT } from "../stacks/views.ts";
import {
    inventoryGroupFacts,
    inventoryGroupStatus,
    type InventoryExcludedService,
    type InventoryReferenceGroup,
    type UpdatesInventoryDiscovery,
} from "./inventory.ts";

export type UpdatesFilter = "all" | "available" | "ready" | "unknown";

export function parseUpdatesFilter(value: string | null): UpdatesFilter {
    return value === "available" || value === "ready" || value === "unknown" ? value : "all";
}

export interface UpdatesPageOptions {
    csrf: string;
    access?: string;
    instanceName?: string;
    timezone?: string;
    nav?: NavigationOptions;
    /** Local inventory for this response, or the running check's point-in-time snapshot; it never includes registry traffic. */
    inventory: UpdatesInventoryDiscovery;
    check: GlobalImageCheckView | null;
    filter: UpdatesFilter;
    notice?: { kind: NoteKind; text: string };
}

const DEPLOYMENT_LABEL: Record<InventoryReferenceGroup["uses"][number]["deployment"], { label: string; cls: string }> = {
    "up-to-date": { label: "current", cls: "state-succeeded" },
    "update-ready": { label: "update downloaded", cls: "state-update" },
    unknown: { label: "deployment unknown", cls: "state-unknown" },
    "not-deployed": { label: "not deployed", cls: "state-stopped" },
    "not-running": { label: "not running", cls: "state-stopped" },
};

const SKIP_TEXT: Record<UpdatesInventoryDiscovery["skipped"][number]["reason"], string> = {
    "invalid-compose": "the effective Compose configuration could not be validated",
    "unsafe-env": "the environment file failed the panel's safety checks",
    "ambiguous-project": "more than one Docker project could match this directory",
    "docker-unavailable": "Docker could not answer the project query",
    "missing-project-identity": "the deployed project identity could not be proven",
    "inventory-limit": "the inventory stopped at its documented size limit",
    "discovery-timeout": "the bounded discovery time was exhausted before this stack could be verified",
};

function digestShort(digest: string): string {
    return digest.startsWith("sha256:") ? `sha256:${digest.slice(7, 19)}` : digest;
}

function digestDetails(items: { label: string; digest: string }[]): SafeHtml {
    if (items.length === 0) return EMPTY;
    const first = items[0]!;
    return h`<details class="digest-details"><summary title="${first.digest}">${first.label} ${digestShort(first.digest)}</summary>${items.map(
        (item) => h`<p><span class="muted">${item.label}</span><br><code class="docker-ref">${item.digest}</code></p>`,
    )}</details>`;
}

function deploymentBadge(use: InventoryReferenceGroup["uses"][number]): SafeHtml {
    const item = DEPLOYMENT_LABEL[use.deployment];
    return h`<span class="state ${item.cls}">${item.label}</span>`;
}

function usesCell(group: InventoryReferenceGroup): SafeHtml {
    return h`<ul class="update-use-list">${group.uses.map((use) => {
        const stack = use.stack;
        return h`<li><a href="/stacks/${encodeURIComponent(stack)}">${stack}</a> / <code>${use.service}</code> ${deploymentBadge(use)}</li>`;
    })}</ul>`;
}

function updateReadyDetail(group: InventoryReferenceGroup): SafeHtml {
    if (!group.uses.some((use) => use.deployment === "update-ready")) return EMPTY;
    return h`<br><span class="muted">a local update is already downloaded for at least one service</span>`;
}

function verdictCell(group: InventoryReferenceGroup): SafeHtml {
    if (!group.withinCheckLimit) {
        return h`<span class="state state-unknown">Not checked</span><br><span class="muted">outside this run's reference limit</span>`;
    }
    const verdict = group.verdict;
    if (!verdict)
        return h`<span class="state state-unknown">Not checked</span><br><span class="muted">use Check all to query the registry</span>${updateReadyDetail(group)}`;
    if (verdict.kind === "unknown") {
        return h`<span class="state state-unknown">Unknown</span><br><span class="muted">${REMOTE_REASON_TEXT[verdict.reason]}</span>${updateReadyDetail(group)}`;
    }
    if (verdict.kind === "update-available") {
        return h`<span class="state state-update">Update available</span>${digestDetails([
            { label: "local", digest: verdict.localDigest },
            { label: "remote", digest: verdict.remoteDigest },
        ])}${updateReadyDetail(group)}`;
    }
    if (verdict.kind === "up-to-date") {
        if (group.uses.some((use) => use.deployment === "update-ready")) {
            return h`<span class="state state-update">Update ready</span><br><span class="muted">the registry tag matches the local image; at least one service runs an older image</span>${digestDetails(
                [{ label: "local", digest: verdict.localDigest }],
            )}`;
        }
        if (group.uses.some((use) => use.deployment === "unknown")) {
            return h`<span class="state state-unknown">Unknown</span><br><span class="muted">the registry comparison is current, but deployment state could not be proven</span>`;
        }
        return h`<span class="state state-succeeded">Up to date</span>${digestDetails([{ label: "local", digest: verdict.localDigest }])}`;
    }
    return h`<span class="state state-unknown">Not tracked</span><br><span class="muted">${NOT_TRACKED_TEXT[verdict.reason]}</span>`;
}

function stat(label: string, count: number): SafeHtml {
    return h`<div class="stat"><strong class="stat-value">${count}</strong><span class="stat-label">${label}</span></div>`;
}

function filterLink(filter: UpdatesFilter, key: UpdatesFilter, label: string): SafeHtml {
    const href = key === "all" ? "/updates" : `/updates?filter=${key}`;
    return h`<a class="filter-link${filter === key ? " is-current" : ""}" href="${href}"${filter === key ? h` aria-current="true"` : ""}>${label}</a>`;
}

function summaryCounts(groups: InventoryReferenceGroup[]): {
    available: number;
    ready: number;
    current: number;
    unknown: number;
    unchecked: number;
} {
    const counts = { available: 0, ready: 0, current: 0, unknown: 0, unchecked: 0 };
    for (const group of groups) {
        const facts = inventoryGroupFacts(group);
        if (facts.updateAvailable) counts.available += 1;
        if (facts.updateReady) counts.ready += 1;
        if (facts.upToDate) counts.current += 1;
        if (facts.unknown) counts.unknown += 1;
        if (facts.unchecked) counts.unchecked += 1;
    }
    return counts;
}

function skippedSection(inventory: UpdatesInventoryDiscovery): SafeHtml {
    if (inventory.skipped.length === 0) return EMPTY;
    return h`<section class="card"><h2>Skipped stacks</h2><div class="table-wrap"><table class="table"><thead><tr><th>Stack</th><th>Reason</th></tr></thead><tbody>${inventory.skipped.map(
        (entry) => h`<tr><td>${entry.stack}</td><td>${SKIP_TEXT[entry.reason]}</td></tr>`,
    )}</tbody></table></div></section>`;
}

function excludedSection(excluded: InventoryExcludedService[]): SafeHtml {
    if (excluded.length === 0) return EMPTY;
    return h`<section class="card"><h2>Not tracked</h2><p class="muted">${excluded.length} service${excluded.length === 1 ? "" : "s"} outside the mutable-tag inventory. These services are not counted in the image-reference summary.</p><div class="table-wrap"><table class="table"><thead><tr><th>Service</th><th>Image</th><th>Reason</th></tr></thead><tbody>${excluded.map(
        (entry) =>
            h`<tr><td><a href="/stacks/${encodeURIComponent(entry.stack)}">${entry.stack}</a> / <code>${entry.service}</code></td><td>${
                entry.reference ? imageReferenceCell(entry.reference) : h`<span class="muted">—</span>`
            }</td><td>${NOT_TRACKED_TEXT[entry.reason]}</td></tr>`,
    )}</tbody></table></div></section>`;
}

/** Server-rendered cross-stack inventory: facts first, one explicit registry check. */
export function updatesPage(options: UpdatesPageOptions): SafeHtml {
    const check = options.check;
    const freshResult =
        check?.status === "done" &&
        !check.discarded &&
        check.inventory !== null &&
        check.inventory.signature === options.inventory.signature
            ? check.inventory
            : null;
    const inventory = freshResult ?? options.inventory;
    const counts = summaryCounts(inventory.groups);
    const running = check?.status === "running";
    const progress = running ? check.progress : null;
    const filters: [UpdatesFilter, string][] = [
        ["all", "All"],
        ["available", "Updates available"],
        ["ready", "Updates ready"],
        ["unknown", "Unknown"],
    ];
    const visible = inventory.groups.filter((group) => {
        if (options.filter === "all") return true;
        const facts = inventoryGroupFacts(group);
        return (
            (options.filter === "available" && facts.updateAvailable) ||
            (options.filter === "ready" && facts.updateReady) ||
            (options.filter === "unknown" && facts.unknown)
        );
    });
    const rows = visible.map(
        (group) =>
            h`<tr data-inventory-status="${inventoryGroupStatus(group)}"><td>${imageReferenceCell(group.reference)}</td><td>${usesCell(group)}</td><td>${verdictCell(group)}</td></tr>`,
    );
    const coverage =
        inventory.omittedStacks > 0 || inventory.omittedServices > 0 || inventory.omittedReferences > 0
            ? note(
                  "warn",
                  `Coverage is partial: ${inventory.omittedStacks} stack${inventory.omittedStacks === 1 ? "" : "s"}, ${inventory.omittedServices} service${inventory.omittedServices === 1 ? "" : "s"} and ${inventory.omittedReferences} reference${inventory.omittedReferences === 1 ? "" : "s"} were left outside the documented inventory bounds.`,
              )
            : EMPTY;
    const stateNote = running
        ? note(
              "info",
              `Checking image references in the background${progress && progress.total > 0 ? `: ${progress.completed}/${progress.total} completed` : ""}. You can leave this page; it refreshes while the check runs.`,
              { title: "Check in progress." },
          )
        : check?.discarded
          ? note(
                "warn",
                "The last check was discarded because its inputs changed, timed out or could not be validated safely. Run Check all again for a fresh result.",
                {
                    title: "No current check result.",
                },
            )
          : freshResult
            ? note("success", `Last checked ${new Date(check!.finishedAt!).toISOString()}. Every Check all run queries the registry again.`)
            : check?.status === "done" && check.inventory !== null
              ? note(
                    "warn",
                    "The last completed result no longer matches the current local inventory, so it is not shown as current. Run Check all again.",
                    { title: "Result superseded." },
                )
              : note(
                    "info",
                    "Opening this page never contacts a registry. Local image state is shown first; use Check all for a remote comparison.",
                );
    const table =
        rows.length === 0
            ? h`<p class="empty">No image reference matches this view.</p>`
            : h`<div class="table-wrap"><table class="table"><thead><tr><th>Image reference</th><th>Affected services</th><th>Latest verified comparison</th></tr></thead><tbody>${rows}</tbody></table></div>`;
    const checkAction = options.filter === "all" ? "/updates/check" : `/updates/check?filter=${options.filter}`;
    const content = h`
${options.notice ? note(options.notice.kind, options.notice.text) : ""}
<div class="page-head"><div><h1>Updates</h1><p class="muted">Cross-stack image update inventory. Counts are distinct normalized image references; a reference can appear in both update counts. Every affected service remains listed individually.</p></div><form method="post" action="${checkAction}"><input type="hidden" name="csrf" value="${options.csrf}"><button class="btn btn-primary" type="submit"${running ? h` disabled` : ""}>Check all</button></form></div>
${stateNote}
${coverage}
<section class="stats">${stat("updates available", counts.available)}${stat("updates ready", counts.ready)}${stat("up to date", counts.current)}${stat("unknown", counts.unknown)}${stat("not checked", counts.unchecked)}</section>
<nav class="filter-links" aria-label="Inventory filters">${filters.map(([key, label]) => filterLink(options.filter, key, label))}</nav>
<section class="card"><h2>Image references</h2>${table}</section>
${skippedSection(inventory)}
${excludedSection(inventory.excluded)}
`;
    return documentHtml("Updates · Compose Panel", content, {
        logoutCsrf: options.csrf,
        access: options.access,
        instanceName: options.instanceName,
        timezone: options.timezone,
        nav: options.nav,
        refreshSeconds: running ? 5 : undefined,
    });
}
