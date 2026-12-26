import {
    CONTAINER_CATEGORY_LABELS,
    matchesContainerFilter,
    type ClassifiedContainer,
    type ContainerCategory,
    type ContainerDetails,
    type ContainerFilter,
} from "../../container-state.ts";
import { documentHtml, detailRow, note, type NavigationOptions } from "../../html.ts";
import { h, type SafeHtml } from "../../framework/html.ts";
import { imageReferenceCell } from "../../web/docker-display.ts";

const HEALTH_LABELS: Record<string, string> = { healthy: "Healthy", unhealthy: "Unhealthy", starting: "Starting" };

const CONTAINER_STATE_CLASS: Record<string, string> = {
    running: "state-running",
    restarting: "state-running",
    paused: "state-stopped",
    exited: "state-stopped",
    created: "state-stopped",
    dead: "state-failed",
};

/** Badge for a single Docker container state (`docker ps` vocabulary). */
export function containerStateBadge(state: string): SafeHtml {
    const key = state.toLowerCase();
    const label = key ? key.charAt(0).toUpperCase() + key.slice(1) : "Unknown";
    return h`<span class="state ${CONTAINER_STATE_CLASS[key] ?? "state-stopped"}">${label}</span>`;
}

/** The `docker ps` port summary, escaped; an empty value is a dash. */
function portsCell(ports: string): SafeHtml {
    const value = ports.trim();
    return value ? h`<code>${value}</code>` : h`<span class="muted">—</span>`;
}

function containerNameCell(container: ClassifiedContainer): SafeHtml {
    const name = container.name || container.id.slice(0, 12);
    return h`<a href="/containers/${encodeURIComponent(container.id)}">${name}</a>`;
}

/** Docker's compact status (`Up 3 weeks (healthy)`), with health on a second line. */
function containerStatusCell(status: string): SafeHtml {
    if (!status) return h`<span class="muted">—</span>`;
    const match = /^(.*) \(([^)]+)\)$/.exec(status);
    if (!match) return h`${status}`;
    return h`<span class="container-status-main">${match[1]}</span><span class="container-status-secondary">${match[2]}</span>`;
}

function containerRows(containers: ClassifiedContainer[], columns: "full" | "compact"): SafeHtml {
    return h`${containers.map((container) => {
        const detail = columns === "full" ? h`<td class="col-detail col-optional">${containerStatusCell(container.status)}</td>` : "";
        const category = columns === "compact" ? h`<td class="col-category">${CONTAINER_CATEGORY_LABELS[container.category]}</td>` : "";
        const image = container.image ? imageReferenceCell(container.image) : h`<span class="muted">—</span>`;
        return h`<tr><td class="col-name">${containerNameCell(container)}</td><td class="col-state">${containerStateBadge(container.state)}</td>${category}${detail}<td class="col-image">${image}</td><td class="col-ports">${portsCell(container.ports)}</td></tr>`;
    })}`;
}

/**
 * Home-page section: the containers the panel does not manage, so the stacks
 * table stays the management view and this stays observation. Managed containers
 * are omitted here (they already appear under their stack).
 */
export function otherContainersSection(
    containers: ClassifiedContainer[],
    filter: ContainerFilter = "running",
    unavailable: string | null = null,
): SafeHtml {
    if (unavailable) return h`<section class="card"><h2>Other containers</h2>${note("warn", unavailable)}</section>`;
    const others = containers.filter((container) => container.category !== "managed" && matchesContainerFilter(container.state, filter));
    const link = h`<p><a href="/containers">View all containers →</a></p>`;
    const head = h`<th>Name</th><th>State</th><th>Category</th><th>Image</th><th>Ports</th>`;
    const columns = h`<colgroup><col class="col-name"><col class="col-state"><col class="col-category"><col class="col-image"><col class="col-ports"></colgroup>`;
    const content =
        others.length > 0
            ? h`<p class="muted">Docker containers outside managed stacks. Read only: Compose Panel never starts, stops or removes them.</p><div class="table-wrap"><table class="table containers-table containers-table-compact">${columns}<thead><tr>${head}</tr></thead><tbody>${containerRows(others, "compact")}</tbody></table></div>${link}`
            : h`<p class="muted">No other containers running. <a href="/containers?state=all">See all containers</a>.</p>`;
    return h`<section class="card"><h2>Other containers</h2>${content}</section>`;
}

export interface ContainersPageOptions {
    csrf: string;
    access?: string;
    instanceName?: string;
    timezone?: string;
    nav?: NavigationOptions;
    filter: ContainerFilter;
    containers: ClassifiedContainer[];
    note?: string | null;
}

const CONTAINER_FILTERS: readonly [ContainerFilter, string][] = [
    ["running", "Running"],
    ["stopped", "Stopped"],
    ["all", "All"],
];

/**
 * Full read-only container list. Shows all three categories (including Managed,
 * so a container can be traced back to its stack), filtered by state. Filters
 * are plain links: no JavaScript. Managed containers are observation only here;
 * their lifecycle is on the stack page.
 */
export function containersPage(options: ContainersPageOptions): SafeHtml {
    const visible = options.containers.filter((container) => matchesContainerFilter(container.state, options.filter));
    const filters = h`${CONTAINER_FILTERS.map(([value, label]) => {
        const active = value === options.filter;
        return h`<a href="/containers?state=${value}" class="btn${active ? " btn-primary" : ""}"${active ? h` aria-current="page"` : ""}>${label}</a>`;
    })}`;
    const order: ContainerCategory[] = ["managed", "external", "standalone"];
    const sections = h`${order.map((category) => {
        const list = visible.filter((container) => container.category === category);
        if (list.length === 0) return "";
        const columns = h`<colgroup><col class="col-name"><col class="col-state"><col class="col-detail col-optional"><col class="col-image"><col class="col-ports"></colgroup>`;
        const content = h`<div class="table-wrap"><table class="table containers-table containers-table-full">${columns}<thead><tr><th>Name</th><th>State</th><th class="col-optional">Detail</th><th>Image</th><th>Ports</th></tr></thead><tbody>${containerRows(list, "full")}</tbody></table></div>`;
        return h`<section class="card"><h2>${CONTAINER_CATEGORY_LABELS[category]} <span class="muted">(${list.length})</span></h2>${content}</section>`;
    })}`;
    const body = h`<p class="crumbs"><a href="/">← All stacks</a></p><div class="page-head"><h1>Containers</h1></div><p class="lead">Every container Docker reports. <strong>Managed</strong> containers belong to a stack and are driven from its page; <strong>External Compose</strong> and <strong>Standalone</strong> containers are observed only. Read only: no start, stop, restart or remove.</p>${options.note ? note("warn", options.note) : ""}<div class="toolbar">${filters}</div>${sections.markup || options.note ? sections : note("info", "No containers match this view.")}`;
    return documentHtml("Containers", body, {
        logoutCsrf: options.csrf,
        access: options.access,
        instanceName: options.instanceName,
        timezone: options.timezone,
        scripts: ["/app.js"],
        nav: options.nav,
    });
}

function containerTime(value: string | null): SafeHtml {
    if (!value) return h`<span class="muted">—</span>`;
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return h`${value}`;
    const iso = date.toISOString();
    return h`<time datetime="${iso}" data-local-time="full">${iso.slice(0, 19).replace("T", " ")} UTC</time>`;
}

function healthCell(health: string | null): SafeHtml {
    if (!health) return h`<span class="muted">Not configured</span>`;
    const key = health.toLowerCase();
    const cls = key === "healthy" ? "state-done" : key === "unhealthy" ? "state-failed" : "state-stopped";
    const label = HEALTH_LABELS[key] ?? health;
    return h`<span class="state ${cls}">${label}</span>`;
}

function containerPortsSection(details: ContainerDetails): SafeHtml {
    if (details.ports.length === 0) {
        return h`<section class="card"><h2>Ports</h2><p class="muted">No port published or exposed.</p></section>`;
    }
    const rows = h`${details.ports.map((port) => {
        const host = port.host ? h`<code>${port.host}</code>` : h`<span class="muted">Not published</span>`;
        const scope = port.publicInterface ? h` <span class="state state-stopped">All interfaces</span>` : "";
        return h`<tr><td><code>${port.container}</code></td><td>${host}${scope}</td></tr>`;
    })}`;
    return h`<section class="card"><h2>Ports</h2><p class="muted">“All interfaces” means Docker binds the port on every host interface. A firewall or NAT outside the panel may still block it.</p><div class="table-wrap"><table class="table"><thead><tr><th>Container</th><th>Host binding</th></tr></thead><tbody>${rows}</tbody></table></div></section>`;
}

function containerNetworksSection(details: ContainerDetails): SafeHtml {
    if (details.networks.length === 0) {
        return h`<section class="card"><h2>Networks</h2><p class="muted">No network attachments reported.</p></section>`;
    }
    const rows = h`${details.networks.map((network) => {
        const ipv4 = network.ipv4 ? h`<code>${network.ipv4}</code>` : h`<span class="muted">—</span>`;
        const names = network.dnsNames.length
            ? h`${network.dnsNames.map((name, index) => h`${index > 0 ? ", " : ""}<code>${name}</code>`)}`
            : h`<span class="muted">—</span>`;
        return h`<tr><td><code>${network.name}</code></td><td>${ipv4}</td><td>${names}</td></tr>`;
    })}`;
    return h`<section class="card"><h2>Networks</h2>
        <p class="muted">Attachments and DNS names reported by Docker; connectivity and name resolution are not checked.</p>
        <div class="table-wrap"><table class="table"><thead><tr><th>Network</th><th>IPv4</th><th>DNS names</th></tr></thead><tbody>${rows}</tbody></table></div></section>`;
}

function containerMountsSection(details: ContainerDetails): SafeHtml {
    if (details.mounts.length === 0) {
        return h`<section class="card"><h2>Mounts</h2><p class="muted">No mounts.</p></section>`;
    }
    const rows = h`${details.mounts.map((mount) => {
        const mode = mount.mode || (mount.readOnly ? "ro" : "rw");
        return h`<tr><td>${mount.type}</td><td>${mount.source ? h`<code>${mount.source}</code>` : h`<span class="muted">—</span>`}</td><td><code>${mount.destination}</code></td><td>${mode}</td></tr>`;
    })}`;
    return h`<section class="card"><details><summary>Mounts (${details.mounts.length})</summary><p class="muted">Host source paths are shown for debugging: treat them as sensitive.</p><div class="table-wrap"><table class="table"><thead><tr><th>Type</th><th>Source (host)</th><th>Destination</th><th>Mode</th></tr></thead><tbody>${rows}</tbody></table></div></details></section>`;
}

/**
 * Read-only log snapshot panel for one container. No follow: the Docker `logs`
 * call is a single bounded read, re-run on demand. The `data-container-logs`
 * URL is fetched by app.js; the "Latest ... lines" link works without scripts.
 */
export function containerLogsPanel(id: string, tailLines: number, timezone = ""): SafeHtml {
    const base = `/containers/${encodeURIComponent(id)}/logs`;
    const zoneHint = timezone ? h` Times are shown in <strong>${timezone}</strong>.` : h` Times are shown in your browser's time zone.`;
    return h`<section class="card logs" data-container-logs="${base}"><h2>Logs</h2><p class="muted">Last ${tailLines} lines, read once on demand. Read only: the panel never follows or restarts this container.${zoneHint}</p><div class="toolbar"><a class="btn" href="${base}?tail=${tailLines}">Latest ${tailLines} lines</a><button type="button" class="btn" id="container-logs-refresh">Refresh</button></div><p id="container-logs-status" class="muted" role="status">Not loaded.</p><pre class="output" id="container-logs-output"></pre></section>`;
}

export interface ContainerDetailPageOptions {
    csrf: string;
    access?: string;
    instanceName?: string;
    timezone?: string;
    nav?: NavigationOptions;
    container: ClassifiedContainer;
    details: ContainerDetails | null;
    note?: string | null;
    logTailLines: number;
}

/**
 * Read-only detail of a single container. Shows the whitelisted `inspect`
 * projection, ports, networks, restart policy, health and mounts (collapsed); there is no
 * start/stop/remove/exec and no env or args.
 */
export function containerDetailPage(options: ContainerDetailPageOptions): SafeHtml {
    const container = options.container;
    const details = options.details;
    const name = container.name || container.id.slice(0, 12);
    const stackLink =
        container.category === "managed" && container.stack
            ? h` · <a href="/stacks/${encodeURIComponent(container.stack)}">Stack ${container.stack}</a>`
            : "";
    let extras: SafeHtml;
    if (details) {
        extras = h`<section class="card"><h2>Details</h2><div class="table-wrap"><table class="table table-details"><tbody>${detailRow("Container ID", h`<code>${details.id}</code>`)}${detailRow("Image", details.image ? h`<code>${details.image}</code>` : h`<span class="muted">—</span>`)}${detailRow("State", h`${containerStateBadge(details.state)} <span class="muted">${container.status}</span>`)}${detailRow("Health", healthCell(details.health))}${detailRow("Restart policy", details.restartPolicy ? h`<code>${details.restartPolicy}</code>` : h`<span class="muted">—</span>`)}${detailRow("Created", containerTime(details.created))}${detailRow("Started", containerTime(details.startedAt))}${detailRow("Finished", containerTime(details.finishedAt))}${detailRow("Exit code", details.exitCode !== null ? h`<code>${details.exitCode}</code>` : h`<span class="muted">—</span>`)}</tbody></table></div></section>${containerPortsSection(details)}${containerNetworksSection(details)}${containerMountsSection(details)}`;
    } else {
        extras = h`<section class="card"><h2>Details</h2><p class="muted">No details available.</p></section><section class="card"><h2>Ports</h2><p class="muted">Ports are shown from the container list: <code>${container.ports || "none"}</code>.</p></section>`;
    }
    const body = h`<p class="crumbs"><a href="/containers">← All containers</a></p><div class="page-head"><h1>${name}</h1></div><p class="meta">${containerStateBadge(container.state)}<span class="state">${CONTAINER_CATEGORY_LABELS[container.category]}</span><span class="muted">Read only: observation only, no action on this container.</span>${stackLink}</p>${options.note ? note("warn", options.note) : ""}${extras}${containerLogsPanel(container.id, options.logTailLines, options.timezone)}`;
    return documentHtml(name, body, {
        logoutCsrf: options.csrf,
        access: options.access,
        instanceName: options.instanceName,
        timezone: options.timezone,
        scripts: ["/app.js"],
        nav: options.nav,
    });
}
