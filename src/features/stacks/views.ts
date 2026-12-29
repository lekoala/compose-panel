import { isValidDomain } from "../../caddy.ts";
import type { ComposeService, StackState } from "../../compose-state.ts";
import { isExplorerHref } from "../../database.ts";
import { metadataUrl, type DeclaredMetadata, type DeployedImage } from "../../deployment.ts";
import { EMPTY, h, type SafeHtml } from "../../framework/html.ts";
import { documentHtml, infoTip, note, type NavigationOptions, type NoteKind } from "../../html.ts";
import type { ImageCheckView, NotTrackedReason, RemoteCheckReason, ServiceRemoteCheck } from "../../image-check.ts";
import type { OperationAction, OperationView } from "../../operations.ts";
import type { StackRecipe } from "../../recipes.ts";
import { normalizeReference, type ServiceUpdate } from "../../updates.ts";
import { imageReferenceCell } from "../../web/docker-display.ts";
import { formatBytes } from "../../web/format.ts";
import { versionText } from "../../web/version.ts";

export interface EditPageOptions {
    name: string;
    csrf: string;
    access?: string;
    instanceName?: string;
    timezone?: string;
    nav?: NavigationOptions;
    composeFilename: string;
    composeSource: string;
    composeHash: string;
    envSource: string;
    envHash: string;
    envExists: boolean;
    error?: { title: string; message: string } | null;
    notice?: { kind: NoteKind; text: string };
    /** null when the backup folder could not be read. */
    backups: { count: number; bytes: number; retain: number } | null;
}

export function createStackPage(options: {
    csrf: string;
    root: string;
    name?: string;
    composeSource?: string;
    envSource?: string;
    error?: string;
    access?: string;
    instanceName?: string;
    timezone?: string;
    nav?: NavigationOptions;
    /** Curated starting points offered above the form (ADR 0058). */
    recipes?: readonly StackRecipe[];
    /** The recipe whose prefill is active, if any. */
    recipe?: StackRecipe | null;
}): SafeHtml {
    const recipes = options.recipes ?? [];
    const recipeLinks = h`${recipes.map(
        (entry) =>
            h`<li><a href="/new-stack?recipe=${encodeURIComponent(entry.id)}">${entry.label}</a><span class="muted"> — ${entry.summary}</span></li>`,
    )}`;
    const recipesSection =
        recipes.length > 0
            ? h`<section class="card recipes"><h2>Start from a recipe</h2><p class="lead">A recipe only pre-fills this form with a reviewed starting point. After creation the stack is ordinary: you own every line, and the panel applies no special lifecycle to it.</p><ul>${recipeLinks}</ul></section>`
            : "";
    const recipeNote = options.recipe ? note("warn", options.recipe.note) : "";
    const recipeField = options.recipe ? h`<input type="hidden" name="recipe" value="${options.recipe.id}">` : "";
    const body = h`<p class="crumbs"><a href="/">← All stacks</a></p>
<h1>New stack</h1>
<p class="lead">Create a folder under <code>${options.root}</code> with your Compose file and optional variables. The files are checked before the stack becomes available. Creating a stack does not pull images or start containers.</p>
${recipeNote}
${recipesSection}
${options.error ? note("error", options.error) : ""}
<form method="post" action="/new-stack" class="form edit-form" data-edit-form>
  <input type="hidden" name="csrf" value="${options.csrf}">
  ${recipeField}
  <label>Stack name <span class="hint">Lowercase letters, digits, hyphens and underscores; up to 63 characters. An existing folder cannot be replaced.</span>
    <input type="text" name="name" value="${options.name ?? ""}" pattern="[a-z0-9][a-z0-9_-]{0,62}" maxlength="63" autocapitalize="none" spellcheck="false" required autofocus>
  </label>
  <label>compose.yaml <textarea name="compose" rows="24" spellcheck="false" autocapitalize="none" required data-code>${options.composeSource ?? ""}</textarea></label>
  <label>.env <span class="hint">Optional. Leave empty to create only the Compose file. Do not paste secrets into Compose labels.</span>
    <textarea name="env" rows="10" spellcheck="false" autocapitalize="none" data-sensitive data-code>${options.envSource ?? ""}</textarea>
  </label>
  <div class="form-actions"><button type="submit" class="btn btn-primary" data-busy-label="Checking and creating…">Check and create stack</button><a href="/" class="btn">Cancel</a></div>
</form>`;
    return documentHtml("New stack", body, {
        logoutCsrf: options.csrf,
        access: options.access,
        instanceName: options.instanceName,
        timezone: options.timezone,
        nav: options.nav,
        scripts: ["/app.js"],
    });
}

function backupsSection(name: string, csrf: string, backups: EditPageOptions["backups"]): SafeHtml {
    const head = h`<section class="card"><h2>Backups</h2>`;
    if (backups === null)
        return h`${head}${note("warn", "The backup folder could not be read, so backups are not listed. Saving still makes a backup or reports why it cannot.")}</section>`;
    const policy = `The panel keeps the ${backups.retain} most recent backups of each file and deletes older ones after a save.`;
    if (backups.count === 0) return h`${head}<p class="muted">No backups yet. ${policy}</p></section>`;
    const files = backups.count === 1 ? "1 backup" : `${backups.count} backups`;
    return h`${head}<p class="muted">${files} (${formatBytes(backups.bytes)}) in <code>.compose-panel/backups/${name}/</code>. ${policy}</p>
        <details class="confirm"><summary><span class="btn btn-danger">Delete all backups…</span></summary>
        <div class="confirm-panel">${note("warn", "Previous versions of the Compose file and .env of this stack are deleted for good. The current files are not affected. Click the button above again to cancel.")}
        <form method="post" action="/stacks/${encodeURIComponent(name)}/backups/purge"><input type="hidden" name="csrf" value="${csrf}">
        <button type="submit" class="btn btn-danger" data-busy-label="Deleting…">Yes, delete ${files}</button></form></div></details></section>`;
}

export function editPage(options: EditPageOptions): SafeHtml {
    const error = options.error ? note("error", options.error.message, { title: options.error.title }) : "";
    const notice = options.notice ? note(options.notice.kind, options.notice.text) : "";
    const stackHref = `/stacks/${encodeURIComponent(options.name)}`;
    const envHint = options.envExists
        ? "Variables for this stack. Values are secret: they are never logged and are hidden from error messages."
        : "This stack has no .env file. One is created only if you type something here.";
    const body = h`<p class="crumbs"><a href="${stackHref}">← ${options.name}</a></p>
<h1>Edit files</h1>
<p class="lead">Changes are checked with <code>docker compose config</code> before anything is written. If the check fails, nothing changes on disk. Each save keeps a backup of the previous version. Saving does <strong>not</strong> restart anything: use <em>Up</em> on the stack page to apply the changes.</p>
${error}${notice}
<form method="post" action="${stackHref}/edit" class="form edit-form" data-edit-form>
  <input type="hidden" name="csrf" value="${options.csrf}">
  <input type="hidden" name="composeHash" value="${options.composeHash}">
  <input type="hidden" name="envHash" value="${options.envHash}">
  <input type="hidden" name="envExists" value="${options.envExists ? "1" : "0"}">
  <label>${options.composeFilename}
    <textarea name="compose" rows="24" spellcheck="false" autocapitalize="none" required data-code>${options.composeSource}</textarea>
  </label>
  <label>.env <span class="hint">${envHint}</span>
    <textarea name="env" rows="12" spellcheck="false" autocapitalize="none" data-sensitive data-code>${options.envSource}</textarea>
  </label>
  <div class="form-actions">
    <button type="submit" class="btn btn-primary" data-busy-label="Checking and saving…">Check and save</button>
    <a href="${stackHref}" class="btn">Cancel</a>
  </div>
    </form>
${backupsSection(options.name, options.csrf, options.backups)}`;
    return documentHtml(`Edit ${options.name}`, body, {
        logoutCsrf: options.csrf,
        access: options.access,
        instanceName: options.instanceName,
        timezone: options.timezone,
        scripts: ["/app.js"],
        nav: options.nav,
    });
}

const STATE_LABELS: Record<string, string> = {
    running: "Running",
    stopped: "Stopped",
    "not-created": "Not deployed",
    unknown: "Unknown",
};

/** Declared deployment owner: informational, never a trust or permission signal. */
export function managedByBadge(owner: string | null): SafeHtml {
    return owner ? h`<span class="state state-managed">Managed by ${owner}</span>` : EMPTY;
}

export function stateBadge(state: string): SafeHtml {
    return h`<span class="state state-${state}">${STATE_LABELS[state] ?? state}</span>`;
}

/** Badge for a single container as reported by `docker compose ps`. */
function serviceBadge(service: ComposeService): SafeHtml {
    const state = service.state.toLowerCase();
    if (state === "exited") {
        // An init job that exited 0 is finished, not broken. A non-zero code is
        // not necessarily a crash either: `docker stop` itself yields 137/143.
        const done = service.exitCode === 0;
        const label = service.exitCode === null ? "Exited" : `Exited (code ${service.exitCode})`;
        return h`<span class="state ${done ? "state-done" : "state-stopped"}">${label}</span>`;
    }
    const cls = state === "running" ? "state-running" : state === "restarting" || state === "dead" ? "state-failed" : "state-stopped";
    const label = state.charAt(0).toUpperCase() + state.slice(1);
    return h`<span class="state ${cls}">${label}</span>`;
}

const HEALTH_LABELS: Record<string, string> = { healthy: "Healthy", unhealthy: "Unhealthy", starting: "Starting" };

/**
 * Health is Docker's own check result, a separate badge next to the run-state
 * badge (never merged into it). Nothing is shown without a health check.
 */
function healthBadge(health: string | null): SafeHtml {
    if (!health) return EMPTY;
    const key = health.toLowerCase();
    const cls = key === "healthy" ? "state-done" : key === "unhealthy" ? "state-failed" : "state-stopped";
    return h`<span class="state ${cls}" title="Docker health check">${HEALTH_LABELS[key] ?? health}</span>`;
}

/**
 * Stack-level health marker, kept apart from the run-state badge: a container
 * can be Running while Docker's health check fails. Empty when nothing is wrong.
 */
export function healthSummaryBadge(services: ComposeService[]): SafeHtml {
    const count = (value: string) => services.filter((service) => (service.health ?? "").toLowerCase() === value).length;
    const unhealthy = count("unhealthy");
    if (unhealthy > 0) return h`<span class="state state-failed">Health: ${unhealthy} unhealthy</span>`;
    const starting = count("starting");
    if (starting > 0) return h`<span class="state state-stopped">Health: ${starting} starting</span>`;
    return EMPTY;
}

export function deploymentSection(deployed: DeployedImage[] = [], declared?: DeclaredMetadata | null, showDeployed = true): SafeHtml {
    const link = (value: string): SafeHtml => {
        const href = metadataUrl(value);
        return href ? h`<a href="${href}" target="_blank" rel="noopener noreferrer">${value} ↗</a>` : h`${value}`;
    };
    const field = (label: string, value: string | null, url = false): SafeHtml =>
        value ? h`<dt>${label}</dt><dd>${url ? link(value) : h`<code>${value}</code>`}</dd>` : EMPTY;
    const images = h`${deployed.map(
        (image) => h`<article><h3>${image.service} <small>${image.container}</small></h3><dl>
${field("Version", image.version)}${field("Revision", image.revision)}${field("Source", image.source, true)}${field("Image ID", image.imageId)}
${image.digests.map((digest) => field("Repository digest", digest))}</dl></article>`,
    )}`;
    const labels = h`${Object.entries(declared ?? {}).map(([service, values]) => {
        const fields = h`${Object.entries(values).map(([key, value]) => field(key.slice(6), value, key.endsWith(".url") || key === "stack.source"))}`;
        return fields.markup ? h`<article><h3>${service}</h3><dl>${fields}</dl></article>` : "";
    })}`;
    const declaredBlock: SafeHtml = labels.markup
        ? h`<details><summary>Declared Compose metadata</summary><p class="muted">Resolved labels from the current Compose file. These may differ from the deployed containers.</p>${labels}</details>`
        : EMPTY;
    const warning: SafeHtml =
        declared === null
            ? note("warn", "Declared Compose metadata could not be read. Check the Compose file, .env and Docker availability.")
            : EMPTY;
    if (!showDeployed && !declaredBlock.markup && !warning.markup) return EMPTY;
    const heading = showDeployed ? "Deployed version" : "Deployment metadata";
    const deployedBlock: SafeHtml = showDeployed
        ? images.markup
            ? images
            : h`<p class="muted">Deployed image metadata is unavailable. No version is inferred from an image tag.</p>`
        : EMPTY;
    return h`<section class="card deployment"><h2>${heading}</h2>${deployedBlock}${warning}${declaredBlock}</section>`;
}

/**
 * External database explorer link (ADR 0027). Rendered only when the stack
 * declares an `x-compose-panel.database` extension and the panel has a global
 * explorer URL, or to report an invalid declaration. The panel never contacts
 * the explorer: this is a plain external link, opened without referrer or
 * opener access. The link carries only public, bounded query parameters, never
 * a secret.
 */
export function databaseSection(
    explorer: { url: string; label: string | null; query: Record<string, string> } | null,
    error: string | null = null,
): SafeHtml {
    if (!explorer) {
        return error ? h`<section class="card database"><h2>Database</h2>${note("warn", error)}</section>` : EMPTY;
    }
    const link = isExplorerHref(explorer.url)
        ? h`<p><a class="btn" href="${explorer.url}" target="_blank" rel="noopener noreferrer">Explore the database ↗</a></p>`
        : note("warn", "The configured database explorer URL is not valid, so no link is shown.");
    const context = [
        explorer.label ? h`${explorer.label}` : "",
        ...Object.entries(explorer.query).map(([key, value]) => h`<code>${key}=${value}</code>`),
    ].filter((item): item is SafeHtml => item !== "");
    const meta =
        context.length > 0 ? h`<p class="meta">${context.flatMap((item, index) => (index === 0 ? [item] : [" · ", item]))}</p>` : "";
    return h`<section class="card database"><h2>Database</h2>${meta}${link}</section>`;
}

/** A domain the helper reports as attached to a stack (ADR 0030). */
export interface AttachedDomain {
    domain: string;
    service: string;
    port: number;
}

/** A host port a running container of the stack publishes (ADR 0030). */
export interface PublishedUpstream {
    service: string;
    /** Container side, e.g. "3000/tcp". */
    container: string;
    /** Host binding as Docker reports it, e.g. "0.0.0.0:3080". */
    host: string;
    port: number;
    /** Exactly what the managed file dials: TCP on 127.0.0.1. */
    eligible: boolean;
}

export interface DomainsSectionOptions {
    stackName: string;
    csrf: string;
    /** Service names from Docker, offered as suggestions. */
    services: string[];
    /** Ports published by running containers; null when Docker could not tell. */
    published?: PublishedUpstream[] | null;
    /** Declared deployment owner (`stack.managed-by`), if any. */
    owner: string | null;
    /** Domains the helper reports for this stack. */
    attached: AttachedDomain[];
    /** Set when the helper status could not be read; the page stays 200. */
    statusError: string | null;
    /** Whether the helper socket is configured (real attach/detach). */
    socketReady: boolean;
    preview: { domain: string; service: string; port: string; file: string | null; error: string | null; hasInput: boolean };
    /** Domain awaiting detach confirmation (two-step, works without JS). */
    confirmDetach: string | null;
}

/**
 * Caddy site management (ADR 0030). One card with three parts: the attached
 * domains with an Open-application link and a two-step Detach, a shared form
 * for Attach (POST, only with a configured helper) and the GET preview of the
 * managed file (never a mutation). Stacks with a declared external owner get
 * a read-only card instead of the forms. Every dynamic value is escaped; the
 * domain link is only built for a strictly valid domain.
 */
export function domainsSection(options: DomainsSectionOptions): SafeHtml {
    const { stackName, csrf, services, owner, attached, statusError, socketReady, preview, confirmDetach } = options;
    const published = options.published ?? null;
    const href = `/stacks/${encodeURIComponent(stackName)}`;
    const list =
        attached.length === 0
            ? h`<p class="muted">No domains attached.</p>`
            : h`<ul class="domains-list">${attached.map((site) => {
                  const open = isValidDomain(site.domain)
                      ? h`<a href="https://${site.domain}" target="_blank" rel="noopener noreferrer">${site.domain} ↗</a>`
                      : h`<code>${site.domain}</code>`;
                  const detach =
                      !owner && socketReady
                          ? confirmDetach === site.domain
                              ? h`<form method="post" action="${href}/domains/detach" class="form inline-form"><input type="hidden" name="csrf" value="${csrf}"><input type="hidden" name="domain" value="${site.domain}"><input type="hidden" name="confirm" value="1"><button type="submit" class="btn btn-danger">Confirm detach</button> <a href="${href}" class="btn">Cancel</a></form>`
                              : h`<form method="post" action="${href}/domains/detach" class="form inline-form"><input type="hidden" name="csrf" value="${csrf}"><input type="hidden" name="domain" value="${site.domain}"><button type="submit" class="btn">Detach</button></form>`
                          : "";
                  return h`<li>${open} <span class="meta"><code>${site.service}</code> · <code>127.0.0.1:${String(site.port)}</code></span>${detach}</li>`;
              })}</ul>`;
    const status = statusError ? note("warn", statusError) : "";
    if (owner) {
        return h`<section class="card domains"><h2>Domains</h2>${note("info", `Routing for this stack is managed externally (${owner}). Domains are shown here for information only and cannot be attached from this panel.`)}${status}${list}</section>`;
    }
    const explanation = socketReady
        ? h`<p class="muted">Attaching validates the service and port, publishes the Caddy file and reloads Caddy. Only TCP ports bound to 127.0.0.1 are eligible. DNS and HTTPS are not checked by the panel.</p>`
        : note(
              "info",
              "Preview only: the helper is not configured, so nothing can be attached. See the deployment guide to enable domain management.",
          );
    const serviceOptions = h`${services.map((name) => h`<option value="${name}">`)}`;
    // Only the Attach submitter sends the CSRF token, keeping it out of GET preview URLs.
    const attachButton = socketReady
        ? h`<button type="submit" class="btn btn-primary" name="csrf" value="${csrf}">Attach domain</button>`
        : "";
    const required = socketReady ? h` required` : "";
    const form = h`<form method="${socketReady ? "post" : "get"}" action="${socketReady ? `${href}/domains/attach` : href}" class="form domains-form">
        <label>Domain <input type="text" name="${socketReady ? "domain" : "caddyDomain"}" value="${preview.domain}" placeholder="app.example.com" autocomplete="off" spellcheck="false"${required}></label>
        <label>Target service <input type="text" name="${socketReady ? "service" : "caddyService"}" value="${preview.service}" placeholder="web" list="caddy-services" autocomplete="off" spellcheck="false"${required}><datalist id="caddy-services">${serviceOptions}</datalist></label>
        <label>Local upstream port <input type="text" name="${socketReady ? "port" : "caddyPort"}" value="${preview.port}" placeholder="8080" list="caddy-ports" autocomplete="off" spellcheck="false" inputmode="numeric"${required}>${portOptions("caddy-ports", published)}</label>
        <div class="form-actions">${attachButton}<button type="submit" class="btn" formmethod="get" formaction="${href}" formnovalidate>Preview configuration</button></div>
    </form>`;
    const output = preview.error
        ? note("warn", preview.error)
        : preview.file
          ? h`<details open><summary>Generated Caddy configuration</summary><pre class="output">${preview.file}</pre></details>`
          : "";
    return h`<section class="card domains"><h2>Domains</h2>${status}${list}${publishedPorts(published)}${socketReady ? "" : explanation}${form}${socketReady ? explanation : ""}${output}</section>`;
}

/** Eligible host ports as suggestions for the port field. */
function portOptions(id: string, published: PublishedUpstream[] | null): SafeHtml {
    const eligible = (published ?? []).filter((entry) => entry.eligible);
    if (eligible.length === 0) return EMPTY;
    const options = h`${eligible.map((entry) => h`<option value="${entry.port}" label="${entry.service} → ${entry.container}">`)}`;
    return h`<datalist id="${id}">${options}</datalist>`;
}

/**
 * What the running containers publish, so the right host port can be picked:
 * the host side (not the container side) and only on 127.0.0.1.
 */
function publishedPorts(published: PublishedUpstream[] | null): SafeHtml {
    if (published === null) return EMPTY;
    if (published.length === 0) {
        return h`<p class="muted">No running container of this stack publishes a port. Publish one on 127.0.0.1 (for example <code>127.0.0.1:3080:3000</code>) and run Up.</p>`;
    }
    const items = h`${published.map((entry) => {
        const mark = entry.eligible ? h`<span class="state state-running">Eligible</span>` : h`<span class="state">Not eligible</span>`;
        return h`<li><code>${entry.service}</code> · <code>${entry.host}</code> → <code>${entry.container}</code> ${mark}</li>`;
    })}`;
    const other = published.find((entry) => !entry.eligible);
    const hint = other
        ? h`<p class="muted">Only TCP ports published on 127.0.0.1 can be attached, by their host-side port. To make one eligible, bind it to 127.0.0.1 in the Compose file (for example <code>127.0.0.1:${other.port}:${other.container.split("/")[0] ?? ""}</code>), then run Up.</p>`
        : "";
    return h`<details class="domains-ports" open><summary>Published ports</summary><ul>${items}</ul>${hint}</details>`;
}

/** "1.27.1 → 1.27.2"; when both sides read the same, the digests tell them apart. */
function updateSides(update: ServiceUpdate): [string, string] {
    const from = versionText(update.from);
    const to = versionText(update.to);
    if (from !== to) return [from, to];
    return [`${from} (${update.from.digest ?? "?"})`, `${to} (${update.to.digest ?? "?"})`];
}

/**
 * "1.27.1 → 1.27.2"; when both sides read the same, the digests tell them
 * apart. Version strings come from untrusted image labels, so both sides are
 * HTML-escaped: the result is safe to interpolate into markup.
 */
export function updateText(update: ServiceUpdate): SafeHtml {
    const [from, to] = updateSides(update);
    return h`${from} → ${to}`;
}

function imageCell(service: ComposeService, update: ServiceUpdate | undefined): SafeHtml {
    if (!service.image) return h`<span class="muted">—</span>`;
    const image = imageReferenceCell(service.image);
    if (!update) return image;
    // Link targets come from image labels: validated as http(s) in updates.ts,
    // escaped here, and opened without referrer or opener access.
    const link = update.link ? h` <a href="${update.link.href}" target="_blank" rel="noopener noreferrer">${update.link.label} ↗</a>` : "";
    return h`${image}<div class="update"><span class="state state-update">Update ready</span> <span><span class="version">${updateSides(update)[0]}</span> → <span class="version">${updateSides(update)[1]}</span></span>${link}</div>`;
}

/** One sentence per unknown reason; raw registry output is never shown. */
export const REMOTE_REASON_TEXT: Record<RemoteCheckReason, string> = {
    "not-found": "the registry has no such tag",
    unauthorized: "the registry refused access; check the Docker client configuration",
    "rate-limited": "the registry is rate limiting requests",
    timeout: "the registry did not answer in time",
    "invalid-output": "Docker returned an unexpected answer",
    unsupported: "this Docker installation cannot read registries",
    "no-local-digest": "no local digest is recorded for this tag yet; use Pull first",
    "ambiguous-local-digest": "several local digests are recorded for this repository, so the tag cannot be identified",
};

export const NOT_TRACKED_TEXT: Record<NotTrackedReason, string> = {
    build: "built from a Dockerfile; a rebuild, not a pull, updates it",
    "digest-pinned": "pinned by digest, which never moves",
    "image-id": "referenced by image ID, which has no tag to compare",
    "no-image": "declares no image",
};

/** What the remote check adds under the image of one service (ADR 0041). */
function remoteCell(view: ImageCheckView | null, service: string, displayed: string | null, localPending: boolean): SafeHtml {
    if (!view || view.status !== "done" || view.discarded) return EMPTY;
    const entry: ServiceRemoteCheck | undefined = view.services.find((item) => item.service === service);
    if (!entry) return EMPTY;
    // A registry verdict belongs to the reference the check verified. A service
    // whose displayed image is a different reference (the Compose file was
    // edited, the container still runs the previous one, or the tag was lost)
    // must not inherit it: an association by service name alone would mislabel
    // the row. "Not checked" describes the service itself, so it needs no tag.
    if (entry.verdict.kind !== "not-tracked") {
        if (!entry.reference || !displayed) return EMPTY;
        if (normalizeReference(entry.reference) !== normalizeReference(displayed)) return EMPTY;
    }
    const verdict = entry.verdict;
    switch (verdict.kind) {
        case "up-to-date":
            // "Up to date" means the running image, the local tag and the
            // registry all agree. When the container still runs the previous
            // image, the row already says "Update ready"; asserting both would
            // merge two different facts into a contradictory verdict.
            if (localPending) {
                return h`<div class="update" data-remote="same-as-local"><span class="muted">the registry resolves this tag to the local digest</span></div>`;
            }
            return h`<div class="update" data-remote="up-to-date"><span class="state state-done">Up to date</span> <span class="muted">the registry resolves this tag to the digest recorded locally (${shortDigest(verdict.remoteDigest)})</span></div>`;
        case "update-available":
            return h`<div class="update" data-remote="update-available"><span class="state state-update">Update available</span> <span class="muted">the registry now resolves this tag to ${shortDigest(verdict.remoteDigest)}; locally ${shortDigest(verdict.localDigest)}</span></div>`;
        case "unknown":
            return h`<div class="update" data-remote="unknown"><span class="state state-unknown">Unknown</span> <span class="muted">${REMOTE_REASON_TEXT[verdict.reason]}</span></div>`;
        case "not-tracked":
            return h`<div class="update" data-remote="not-tracked"><span class="state">Not checked</span> <span class="muted">${NOT_TRACKED_TEXT[verdict.reason]}</span></div>`;
    }
}

function shortDigest(digest: string): string {
    return digest.length > 19 ? `${digest.slice(0, 19)}…` : digest;
}

export interface RemoteCheckOptions {
    /** The last stored result for this stack, or null before the first check. */
    view: ImageCheckView | null;
    /** A check is running for the whole panel (single-flight). */
    running: boolean;
    /** This stack page may offer a check (deployed, verified project). */
    enabled: boolean;
    /** A mutation is running for this stack; a check started now would be discarded. */
    mutationRunning: boolean;
}

/** The explicit Check button and an honest status for the last result. */
function remoteCheckCard(actions: { name: string; csrf: string; busy: boolean }, options: RemoteCheckOptions): SafeHtml {
    const view = options.view;
    const disabledReason = options.mutationRunning
        ? "Wait for the running action to finish."
        : options.running
          ? "A check is already running."
          : !options.enabled
            ? "Available once this stack is deployed."
            : "";
    const disabled = disabledReason !== "";
    const form = h`<form method="post" action="/stacks/${encodeURIComponent(actions.name)}/image-check" class="toolbar"><input type="hidden" name="csrf" value="${actions.csrf}"><button type="submit" class="btn"${disabled ? h` disabled` : ""}${disabledReason ? h` title="${disabledReason}"` : ""} data-busy-label="Checking…">Check</button>${disabledReason ? h`<span class="muted">${disabledReason}</span>` : ""}</form>`;
    let status: SafeHtml;
    if (view?.status === "running") {
        status = note("info", "Checking the registry now. This page reloads when the result is ready. Nothing is downloaded.");
    } else if (view?.discarded) {
        status = note(
            "warn",
            "The last check was discarded because the stack changed while it ran, so no verdict was shown. Run Check again.",
        );
    } else if (view) {
        const counts = view.services.reduce(
            (total, entry) => {
                if (entry.verdict.kind === "up-to-date" || entry.verdict.kind === "update-available") total.compared += 1;
                if (entry.verdict.kind === "update-available") total.updates += 1;
                if (entry.verdict.kind === "unknown") total.unknown += 1;
                if (entry.verdict.kind === "not-tracked") total.untracked += 1;
                return total;
            },
            { compared: 0, updates: 0, unknown: 0, untracked: 0 },
        );
        const parts = [
            counts.updates > 0 ? `${counts.updates} update available` : "",
            counts.compared - counts.updates > 0 ? `${counts.compared - counts.updates} matching the local digest` : "",
            counts.unknown > 0 ? `${counts.unknown} unknown` : "",
            counts.untracked > 0 ? `${counts.untracked} not checked` : "",
        ].filter(Boolean);
        const at = new Date(view.finishedAt ?? view.startedAt).toISOString();
        status = h`<p class="muted">Last check <time datetime="${at}" data-local-time>${at.slice(11, 19)} UTC</time>${parts.length > 0 ? h` · ${parts.join(", ")}` : ""}</p>`;
    } else {
        status = h`<p class="muted">Check asks each registry whether its tag now resolves to a different digest. It downloads nothing and changes no container.</p>`;
    }
    return h`<div class="remote-check">${form}${status}</div>`;
}

export function servicesSection(
    services: ComposeService[],
    state: string,
    updates: Record<string, ServiceUpdate> = {},
    actions?: { name: string; csrf: string; busy: boolean },
    recreatePending: string[] = [],
    rolloutServices: string[] = [],
    remoteCheck?: RemoteCheckOptions,
    digestDeployServices: Record<string, { valid: boolean; reason: string | null }> = {},
    commandExecEnabled = false,
): SafeHtml {
    const check = actions && remoteCheck ? remoteCheckCard(actions, remoteCheck) : "";
    let content: SafeHtml;
    if (services.length > 0) {
        // Scoped Restart/Up (ADR 0021), plain POST forms like the Actions card.
        // Same state table: offered on `running`/`stopped` only, never on
        // `unknown`; the server re-validates every submission.
        const scoped = actions !== undefined && (state === "running" || state === "stopped");
        const rows = h`${services.map((service) => {
            const rollout = rolloutServices.includes(service.name) && service.state.toLowerCase() === "running";
            const deploy = digestDeployServices[service.name];
            const cell = scoped ? h`<td>${serviceActions(actions, service, rollout, deploy, commandExecEnabled)}</td>` : "";
            const pending =
                scoped && recreatePending.includes(service.name)
                    ? h`<div class="update" data-recreate-pending><span class="state state-update">Recreate pending</span>${infoTip("Up recreates this service with the current Compose file and .env. Restart keeps the existing container as it is.")}</div>`
                    : "";
            const status = h`<span class="badges">${serviceBadge(service)}${healthBadge(service.health)}</span>${pending}`;
            return h`<tr><td>${service.name}</td><td>${status}</td><td>${imageCell(service, updates[service.name])}${remoteCell(remoteCheck?.view ?? null, service.name, service.image, Boolean(updates[service.name]))}</td>${cell}</tr>`;
        })}`;
        const actionsHead = scoped ? h`<th>Actions</th>` : "";
        content = h`<div class="table-wrap"><table class="table services-table"><thead><tr><th>Service</th><th>Container</th><th>Image</th>${actionsHead}</tr></thead><tbody>${rows}</tbody></table></div>`;
    } else if (state === "not-created") {
        content = h`<p class="muted">No containers yet. Use <em>Up</em> to create them.</p>`;
    } else {
        content = h`<p class="muted">No container information available.</p>`;
    }
    return h`<section class="card"><h2>Services</h2>${check}${content}</section>`;
}

/** Per-service Pull, Restart, Up and opt-in Rollout for one table row (ADR 0021, ADR 0035, ADR 0041). */
function serviceActions(
    actions: { name: string; csrf: string; busy: boolean },
    service: ComposeService,
    rollout: boolean,
    deploy?: { valid: boolean; reason: string | null },
    commandExecEnabled = false,
): SafeHtml {
    const buttons = h`${(["pull", "restart", "up"] as const).map((action) => {
        const label = action === "pull" ? "Pull" : action === "restart" ? "Restart" : "Up";
        const disabled = actions.busy ? h` disabled` : "";
        return h`<form method="post" action="/stacks/${encodeURIComponent(actions.name)}/operations" class="op-form"><input type="hidden" name="csrf" value="${actions.csrf}"><input type="hidden" name="action" value="${action}"><input type="hidden" name="service" value="${service.name}"><button type="submit" class="btn btn-quiet"${disabled} data-op-button data-busy-label="Starting…">${label}</button></form>`;
    })}`;
    const rolloutLink =
        rollout && !actions.busy
            ? h`<a class="btn btn-quiet" href="/stacks/${encodeURIComponent(actions.name)}/rollout?service=${encodeURIComponent(service.name)}" title="Start a second instance, wait for it to become healthy, then remove the old one">Rollout…</a>`
            : "";
    const deployLink =
        deploy && (service.state.toLowerCase() === "running" || !deploy.valid) && !actions.busy
            ? h`<a class="btn btn-quiet" href="/stacks/${encodeURIComponent(actions.name)}/deploy-image?service=${encodeURIComponent(service.name)}"${deploy.valid ? "" : h` title="${deploy.reason ?? "The digest deployment declaration is invalid."}"`}>Deploy image…</a>`
            : "";
    const commandLink =
        commandExecEnabled && service.state.toLowerCase() === "running" && !actions.busy
            ? h`<a class="btn btn-quiet" href="/stacks/${encodeURIComponent(actions.name)}/commands/${encodeURIComponent(service.name)}" title="Run explicit non-interactive commands inside this service container">Execute command…</a>`
            : "";
    return h`<div class="row-actions">${buttons}${rolloutLink}${deployLink}${commandLink}</div>`;
}

const OPERATIONS: { action: OperationAction; label: string; help: string; style: string; needsDeployment: boolean }[] = [
    {
        action: "up",
        label: "Up",
        help: "Create or update this stack's containers so they match the Compose file and the local images. Use this after editing or after Pull. Per-service Up is offered in the Services table.",
        style: "btn-primary",
        needsDeployment: false,
    },
    {
        action: "pull",
        label: "Pull",
        help: "Download this stack's images, except services built from a Dockerfile (those are built by Up). No container is touched: services with a newer image are then marked “Update ready”. Pull always refreshes the tag, even when a service declares pull_policy: missing or never. Per-service Pull is offered in the Services table.",
        style: "",
        needsDeployment: false,
    },
    {
        action: "pull-up",
        label: "Pull + up",
        help: "Pull this stack's images (except locally built services), then Up, in one step: services with a newer image are recreated right away.",
        style: "",
        needsDeployment: false,
    },
    {
        action: "restart",
        label: "Restart",
        help: "Restart all containers in this stack. Does not apply Compose file changes. Per-service Restart is offered in the Services table.",
        style: "",
        needsDeployment: true,
    },
    {
        action: "stop",
        label: "Stop",
        help: "Stop this stack's containers without removing them. Start brings them back; Up recreates them.",
        style: "",
        needsDeployment: true,
    },
    {
        action: "start",
        label: "Start",
        help: "Start this stack's stopped containers without recreating them. Unlike Up, it never applies Compose file changes.",
        style: "",
        needsDeployment: true,
    },
    {
        action: "down",
        label: "Down",
        help: "Stop and remove this stack's containers and networks. Volumes and images are kept.",
        style: "btn-danger",
        needsDeployment: true,
    },
];

export const OPERATION_LABELS: Record<OperationAction, string> = Object.fromEntries(
    OPERATIONS.map((op) => [op.action, op.label]),
) as Record<OperationAction, string>;

export function operationControls(
    name: string,
    csrf: string,
    options: { busy: boolean; state: StackState; updatesReady?: string[]; recreatePending?: string[]; managedBy?: string | null },
): SafeHtml {
    const action = `/stacks/${encodeURIComponent(name)}/operations`;
    // Which actions the panel offers for each honest state. `unknown` means the
    // panel cannot guarantee what it would manipulate, so nothing may run.
    const runnable = new Set<OperationAction>(
        options.state === "running" || options.state === "stopped"
            ? OPERATIONS.map((op) => op.action)
            : options.state === "not-created"
              ? OPERATIONS.filter((op) => !op.needsDeployment).map((op) => op.action)
              : [],
    );
    const rows = h`${OPERATIONS.map((op) => {
        // Buttons blocked by state (not by a running action) stay disabled when
        // app.js unlocks the page: only a reload can offer them again.
        const stateBlocked = !runnable.has(op.action);
        const blocked = options.busy || stateBlocked;
        const disabled = blocked ? h` disabled` : "";
        const lock = stateBlocked ? h` data-state-locked` : "";
        const form = (label: string) =>
            h`<form method="post" action="${action}" class="op-form"><input type="hidden" name="csrf" value="${csrf}"><input type="hidden" name="action" value="${op.action}"><button type="submit" class="btn ${op.style}"${disabled}${lock} data-op-button data-busy-label="Starting…">${label}</button></form>`;
        if (op.action === "down" && runnable.has("down")) {
            // Destructive: a disclosure asks for a second, explicit click. Works without JS.
            return h`<details class="op-confirm"><summary class="op-row"><span class="btn ${op.style}">${op.label}…</span><span class="op-help">${op.help}</span></summary><div class="op-confirm-panel">${note("warn", `This stops and removes every container and network of ${name}. Volumes and images are kept, and Up recreates the containers. Click Down… again to cancel.`)}${form("Yes, remove the containers")}</div></details>`;
        }
        return h`<div class="op-row">${form(op.label)}<p class="op-help">${op.help}</p></div>`;
    })}`;
    const status = options.busy
        ? note("info", "An action is running. The buttons unlock when it finishes.", { id: "op-busy-note" })
        : options.state === "unknown"
          ? h`<p class="muted">The panel could not determine this stack's state, so no action is available. The reason is shown above; reload the page to try again.</p>`
          : options.state === "not-created"
            ? h`<p class="muted">This stack is not deployed yet, so only <em>Up</em>, <em>Pull</em> and <em>Pull + up</em> are available.</p>`
            : stackNotes(options.updatesReady ?? [], options.recreatePending ?? []);
    const managed = options.managedBy
        ? note(
              "warn",
              `${options.managedBy} declares that it deploys this stack. Actions and edits made here stay possible, but its next deployment may overwrite them.`,
          )
        : "";
    return h`<section class="card"><h2>Actions</h2><p class="muted">These actions apply to this stack only. They run on the server and keep going if you close this page. Only one action or save runs at a time per stack.</p>${managed}${status}<div class="op-list">${rows}</div></section>`;
}

function stackNotes(updatesReady: string[], recreatePending: string[]): SafeHtml {
    const updates =
        updatesReady.length > 0
            ? note(
                  "info",
                  `Update ready for ${updatesReady.join(", ")}: Up recreates ${updatesReady.length === 1 ? "it" : "them"} with the newer image. The other services are not affected by the image change. Details under Services.`,
              )
            : "";
    // ADR 0032: states the consequence (Up recreates), not a cause.
    const pending =
        recreatePending.length > 0
            ? note(
                  "info",
                  `Recreate pending for ${recreatePending.join(", ")}: Up recreates ${recreatePending.length === 1 ? "it" : "them"} with the current Compose file and .env. Restart does not apply configuration changes.`,
              )
            : "";
    return h`${updates}${pending}`;
}

const OPERATION_STATUS_LABELS: Record<string, string> = {
    running: "Running",
    succeeded: "Succeeded",
    failed: "Failed",
    unknown: "Outcome unknown",
    refused: "Refused",
    intervention: "Intervention required",
};

export function operationStatusLabel(status: string): string {
    return OPERATION_STATUS_LABELS[status] ?? status;
}

function formatDuration(ms: number): string {
    const seconds = Math.max(0, Math.round(ms / 1000));
    if (seconds < 60) return `${seconds} s`;
    const minutes = Math.floor(seconds / 60);
    return `${minutes} min ${seconds % 60} s`;
}

/** Plain-language details for an operation; shared by the server render and app.js. */
export function operationDetails(
    operation: Pick<OperationView, "exitCode" | "timedOut" | "truncated" | "startedAt" | "endedAt" | "source">,
): string {
    const parts: string[] = [];
    if (operation.endedAt !== null) parts.push(`took ${formatDuration(operation.endedAt - operation.startedAt)}`);
    if (operation.exitCode !== null) parts.push(`exit code ${operation.exitCode}`);
    // An app action runs inside a container; a Compose operation may still be
    // applying changes to the stack. Same behaviour, different wording.
    if (operation.timedOut)
        parts.push(
            operation.source
                ? "stopped waiting at the time limit — the action may still be running in the container, so check it before retrying"
                : "stopped at the time limit — the operation may still be applying changes, so check the stack before retrying",
        );
    if (operation.truncated) parts.push("output shortened (only the most recent part is kept)");
    return parts.join(" · ");
}

export function operationPanel(operation: OperationView | null, stack?: string): SafeHtml {
    if (!operation) return EMPTY;
    const stackHref = stack !== undefined ? `/stacks/${encodeURIComponent(stack)}` : "/";
    const stream = stack !== undefined ? h` data-op-stream="${stackHref}/operations/events"` : "";
    const started = new Date(operation.startedAt).toISOString();
    const details = operationDetails(operation);
    // An application action uses its own label: a script named `start` must not
    // be shown as the Compose "Start". `Object.hasOwn` keeps an app script named
    // `constructor`/`toString` from resolving to an inherited member.
    const title = operation.source
        ? operation.label
        : Object.hasOwn(OPERATION_LABELS, operation.action)
          ? OPERATION_LABELS[operation.action as OperationAction]
          : operation.label;
    return h`<section class="card operation"${stream} data-op-status="${operation.status}" data-op-started="${operation.startedAt}"><h2>Last action: ${title}${operation.service ? h` · ${operation.service}` : ""}</h2><p class="op-summary"><span class="state state-${operation.status}" id="op-status" aria-live="polite">${operationStatusLabel(operation.status)}</span> <span class="muted">started <time datetime="${started}" data-local-time>${started.slice(11, 19)} UTC</time></span><span class="muted" id="op-meta">${details ? h` · ${details}` : ""}</span></p><pre class="output" id="op-output">${operation.output}</pre><p class="muted" id="op-live-note" hidden>Live output. Closing this page does not stop the action.</p><div class="note note-success" id="op-refresh" hidden>Finished. <a href="${stackHref}">Reload the page</a> to see the updated service status.</div></section>`;
}

export function logsPanel(name: string, tailLines: number, timezone = "", services: string[] = []): SafeHtml {
    const base = `/stacks/${encodeURIComponent(name)}/logs`;
    const zoneHint = timezone ? h` Times are shown in <strong>${timezone}</strong>.` : h` Times are shown in your browser's time zone.`;
    // Server-known service names only (convenience: the server re-validates
    // against `config --services` on every request).
    const serviceOptions = h`<option value="">All services</option>${[...new Set(services)].map((service) => h`<option value="${service}">${service}</option>`)}`;
    const tails = [...new Set([100, 200, 500, 1000, tailLines])].sort((a, b) => a - b);
    const tailOptions = h`${tails.map((lines) => h`<option value="${lines}"${lines === tailLines ? h` selected` : ""}>${lines}</option>`)}`;
    return h`<section class="card logs" data-logs-snapshot="${base}" data-logs-stream="${base}/events"><h2>Logs</h2><p class="muted">Shows the last ${tailLines} lines. <em>Follow live</em> then keeps new lines arriving. Following stops when you click <em>Stop following</em>, change the selection, or leave the page.${zoneHint}</p><form method="get" action="${base}" class="toolbar" id="logs-form"><label for="logs-service">Service</label><select id="logs-service" name="service">${serviceOptions}</select><label for="logs-tail">Lines</label><select id="logs-tail" name="tail">${tailOptions}</select><button type="submit" class="btn" id="logs-show">Show</button><button type="button" class="btn" id="logs-refresh">Refresh</button><button type="button" class="btn" id="logs-follow">Follow live</button><button type="button" class="btn" id="logs-stop" disabled>Stop following</button></form><p id="logs-status" class="muted" role="status">Not following.</p><pre class="output" id="logs-output"></pre></section>`;
}
