import { h, type SafeHtml } from "../../framework/html.ts";
import { documentHtml, note, type NavigationOptions, type NoteKind } from "../../html.ts";

export interface DigestDeployEntry {
    service: string;
    invalid: boolean;
    ready: boolean;
    reason: string | null;
    repository: string | null;
    digestEnv: string | null;
    currentDigest: string | null;
    runningImage: string | null;
    runningImageId: string | null;
    runningDigest?: string | null;
    recoveryDigest: string | null;
    recoveryImageId: string | null;
    /** True when redeploying the current digest cannot use the recorded recovery image locally. */
    sameDigestRecoveryMissing?: boolean;
    lastRequestedDigest?: string | null;
    lastPhase?: string | null;
    lastOutcome?: string | null;
    lastUpdatedAt?: string | null;
}

export interface DigestDeployPageOptions {
    stack: string;
    csrf: string;
    entries: DigestDeployEntry[];
    service?: string | null;
    busy?: boolean;
    notice?: { kind: NoteKind; text: string };
    error?: { title: string; message: string };
    access?: string;
    instanceName?: string;
    timezone?: string;
    nav?: NavigationOptions;
}

function identityRows(entry: DigestDeployEntry): SafeHtml {
    const rows: [string, SafeHtml | string][] = [
        ["Declared repository", h`<code>${entry.repository ?? "unknown"}</code>`],
        ["Digest variable", h`<code>${entry.digestEnv ?? "unknown"}</code>`],
        ["Current desired digest", h`<code>${entry.currentDigest ?? "unknown"}</code>`],
        ["Running image", h`<code>${entry.runningImage ?? "unknown"}</code>`],
        ["Running image ID", h`<code>${entry.runningImageId ?? "unknown"}</code>`],
        ["Recovery digest", h`<code>${entry.recoveryDigest ?? "not established yet"}</code>`],
        ["Recovery image ID", h`<code>${entry.recoveryImageId ?? "not established yet"}</code>`],
    ];
    if (entry.lastOutcome) {
        rows.push(
            ["Last attempted digest", h`<code>${entry.lastRequestedDigest ?? "unknown"}</code>`],
            ["Last attempt", `${entry.lastOutcome} in ${entry.lastPhase ?? "unknown"} phase at ${entry.lastUpdatedAt ?? "unknown time"}`],
        );
    }
    return h`<div class="table-wrap"><table class="table"><tbody>${rows.map(([label, value]) => h`<tr><th>${label}</th><td>${value}</td></tr>`)}</tbody></table></div>`;
}

function entryCard(stack: string, entry: DigestDeployEntry): SafeHtml {
    if (!entry.ready) {
        const badge = entry.invalid
            ? h`<span class="state state-failed">Declaration invalid</span>`
            : h`<span class="state state-refused">Not eligible</span>`;
        const identity = entry.recoveryDigest || entry.lastOutcome ? identityRows(entry) : "";
        return h`<section class="card"><h2><code>${entry.service}</code> ${badge}</h2>${entry.reason ? note("warn", entry.reason) : ""}${identity}</section>`;
    }
    const href = `/stacks/${encodeURIComponent(stack)}/deploy-image?service=${encodeURIComponent(entry.service)}`;
    return h`<section class="card"><h2><code>${entry.service}</code> <span class="state state-done">Declared</span></h2>${identityRows(entry)}<p><a class="btn" href="${href}">Review digest deployment</a></p></section>`;
}

function warnings(): SafeHtml {
    const items = [
        "This recreates only the selected service and is not a zero-downtime operation.",
        "The panel verifies the effective Compose configuration before publishing .env: only the selected service image may change.",
        "If the browser closes, the operation continues. Its progress can be followed by returning to the operation stream.",
        "A failure after recreation is not rolled back automatically and can require manual intervention.",
    ];
    return h`<div class="note note-warn"><strong>Before you deploy</strong><ul>${items.map((item) => h`<li>${item}</li>`)}</ul></div>`;
}

/**
 * Digest deployment review and manual start page (ADR 0065). The full
 * requested digest is visible in the form before the POST that starts it.
 */
export function digestDeployPage(options: DigestDeployPageOptions): SafeHtml {
    const href = `/stacks/${encodeURIComponent(options.stack)}`;
    const selected = options.service ? (options.entries.find((entry) => entry.service === options.service) ?? null) : null;
    const title = selected ? `Deploy image to ${selected.service}` : "Digest deployments";
    const notice = options.notice ? note(options.notice.kind, options.notice.text) : "";
    const error = options.error ? note("error", options.error.message, { title: options.error.title }) : "";
    let body: SafeHtml;
    if (!options.service) {
        body =
            options.entries.length > 0
                ? h`${options.entries.map((entry) => entryCard(options.stack, entry))}`
                : h`<section class="card"><h2>No service declares digest deployment</h2><p class="muted">Add the three <code>panel.deploy.*</code> labels documented for ADR 0065 to an ordinary Compose service.</p></section>`;
    } else if (!selected) {
        body = h`<section class="card"><h2>Digest deployment</h2>${note("warn", "This service does not declare digest deployment.")}</section>`;
    } else if (!selected.ready) {
        body = entryCard(options.stack, selected);
    } else {
        const form = h`<form method="post" action="/stacks/${encodeURIComponent(options.stack)}/deploy-image" class="op-form"><input type="hidden" name="csrf" value="${options.csrf}"><input type="hidden" name="service" value="${selected.service}"><p><label>Requested immutable digest<br><input type="text" name="digest" required pattern="sha256:[0-9a-f]{64}" autocomplete="off" spellcheck="false" placeholder="sha256:…" style="width: 100%; max-width: 48rem"></label></p><button type="submit" class="btn btn-primary"${options.busy ? h` disabled` : ""} data-op-button data-busy-label="Starting…">Deploy image</button></form>`;
        body = h`<section class="card"><h2><code>${selected.service}</code> <span class="state state-done">Declared</span></h2>${identityRows(selected)}${warnings()}${form}</section>`;
    }
    const content = h`<p class="crumbs"><a href="${href}">← Back to ${options.stack}</a></p><div class="page-head"><h1>${title}</h1><a href="${href}" class="btn">Stack</a></div><p class="lead">Deploy one exact immutable image digest to one explicitly opted-in ordinary Compose service. The immutable reference is the declared repository plus the digest below.</p>${notice}${error}${body}`;
    return documentHtml(`${options.stack} · ${title}`, content, {
        logoutCsrf: options.csrf,
        access: options.access,
        instanceName: options.instanceName,
        timezone: options.timezone,
        nav: options.nav,
        scripts: ["/app.js"],
    });
}
