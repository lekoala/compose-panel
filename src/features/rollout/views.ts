import { h, type SafeHtml } from "../../framework/html.ts";
import { documentHtml, note, type NavigationOptions, type NoteKind } from "../../html.ts";
import type { RolloutDeclaration } from "../../rollout.ts";

export interface RolloutReadinessView {
    service: string;
    /** False when the requested service declares no `panel.rollout.*` label. */
    declared: boolean;
    invalid: boolean;
    ready: boolean;
    reason: string | null;
    image: string | null;
    containerId: string | null;
    declaration: RolloutDeclaration | null;
}

export interface RolloutPageOptions {
    stack: string;
    csrf: string;
    /** Null lists every declared service; a name renders its confirmation page. */
    service: string | null;
    entries: RolloutReadinessView[];
    busy?: boolean;
    notice?: { kind: NoteKind; text: string };
    error?: { title: string; message: string };
    access?: string;
    instanceName?: string;
    timezone?: string;
    nav?: NavigationOptions;
}

function rolloutParams(declaration: RolloutDeclaration): SafeHtml {
    const rows: [string, string][] = [
        ["Health timeout", `${declaration.timeoutSeconds} s`],
        ["Settle after healthy", `${declaration.settleSeconds} s`],
        ["Drain marker", declaration.drainFile ?? "none"],
        ["Drain detection", declaration.drainFile ? `${declaration.drainDetectSeconds} s` : "—"],
        ["Drain window", declaration.drainFile ? `${declaration.drainTimeSeconds} s` : "—"],
        ["Stop timeout", `${declaration.stopTimeoutSeconds} s`],
    ];
    const table = h`${rows.map(([label, value]) => h`<tr><th>${label}</th><td>${value.startsWith("/") ? h`<code>${value}</code>` : value}</td></tr>`)}`;
    return h`<div class="table-wrap"><table class="table"><tbody>${table}</tbody></table></div>`;
}

function rolloutWarnings(declaration: RolloutDeclaration): SafeHtml {
    const items = [
        "Two instances run at the same time during the rollout. The application must tolerate that: sessions, caches, shared files and database migrations included.",
        "A reverse proxy must discover both instances, route only to healthy ones and stop routing to the old one once it is drained. The Caddy domains managed by this panel use a published loopback port and are not compatible with rollout.",
        "If the panel crashes during a rollout, the outcome is unknown. Nothing is replayed automatically.",
        "From the first drain attempt onward, a failure requires manual intervention: the panel keeps the candidate and does not roll back automatically.",
    ];
    if (declaration.drainFile === null) {
        items.push(
            "No drain marker is declared. The old instance is stopped gracefully, but the panel cannot promise that in-flight requests finish.",
        );
    }
    return h`<div class="note note-warn"><strong>Before you start</strong><ul>${items.map((item) => h`<li>${item}</li>`)}</ul></div>`;
}

function rolloutReadyCard(stack: string, entry: RolloutReadinessView): SafeHtml {
    const href = `/stacks/${encodeURIComponent(stack)}/rollout?service=${encodeURIComponent(entry.service)}`;
    return h`<section class="card"><h2><code>${entry.service}</code> <span class="state state-done">Ready</span></h2><p class="meta">${entry.image ? h`<span>Image <code>${entry.image}</code></span>` : ""}${entry.containerId ? h`<span>Container <code title="${entry.containerId}">${entry.containerId.slice(0, 12)}</code></span>` : ""}</p>${entry.declaration ? rolloutParams(entry.declaration) : ""}<p><a class="btn" href="${href}">Review rollout</a></p></section>`;
}

function rolloutRefusedCard(entry: RolloutReadinessView): SafeHtml {
    const badge = entry.invalid
        ? h`<span class="state state-failed">Declaration invalid</span>`
        : h`<span class="state state-refused">Not eligible</span>`;
    return h`<section class="card"><h2><code>${entry.service}</code> ${badge}</h2>${entry.reason ? note("warn", entry.reason) : ""}</section>`;
}

/**
 * Rollout readiness and confirmation page (ADR 0035). HTML-first: the preview
 * is a plain GET and the action a plain POST, so it works without JavaScript.
 */
export function rolloutPage(options: RolloutPageOptions): SafeHtml {
    const href = `/stacks/${encodeURIComponent(options.stack)}`;
    const title = options.service === null ? "Rollout readiness" : `Rollout ${options.service}`;
    const notice = options.notice ? note(options.notice.kind, options.notice.text) : "";
    const error = options.error ? note("error", options.error.message, { title: options.error.title }) : "";
    const single = options.service === null ? null : (options.entries.find((entry) => entry.service === options.service) ?? null);
    let body: SafeHtml;
    if (options.service === null) {
        body =
            options.entries.length > 0
                ? h`${options.entries.map((entry) => (entry.ready ? rolloutReadyCard(options.stack, entry) : rolloutRefusedCard(entry)))}`
                : h`<section class="card"><h2>No service declares a rollout</h2><p class="muted">Add <code>panel.rollout.enabled: "true"</code> to the labels of an eligible service. A healthcheck, an image, no published port, no fixed container name and no shared namespace are required.</p></section>`;
    } else if (!single) {
        body = h`<section class="card"><h2>Rollout</h2>${note("warn", "This service is not declared for rollout.")}</section>`;
    } else if (!single.ready || !single.declaration) {
        body = rolloutRefusedCard(single);
    } else {
        const form = h`<form method="post" action="/stacks/${encodeURIComponent(options.stack)}/rollout" class="op-form"><input type="hidden" name="csrf" value="${options.csrf}"><input type="hidden" name="service" value="${single.service}"><p><label><input type="checkbox" name="pull" value="1" checked> Download the image before the rollout</label></p><button type="submit" class="btn btn-primary"${options.busy ? h` disabled` : ""} data-op-button data-busy-label="Starting…">Roll out ${single.service}</button></form>`;
        body = h`<section class="card"><h2><code>${single.service}</code> <span class="state state-done">Ready</span></h2><p class="meta">${single.image ? h`<span>Image <code>${single.image}</code></span>` : ""}</p>${rolloutParams(single.declaration)}${rolloutWarnings(single.declaration)}${form}</section>`;
    }
    const content = h`<p class="crumbs"><a href="${href}">← Back to ${options.stack}</a></p><div class="page-head"><h1>${title}</h1><a href="${href}" class="btn">Stack</a></div><p class="lead">Start a second instance of one service, wait for it to become healthy, then stop and remove only the old one. This is not a general zero-downtime guarantee.</p>${notice}${error}${body}`;
    return documentHtml(`${options.stack} · ${title}`, content, {
        logoutCsrf: options.csrf,
        access: options.access,
        instanceName: options.instanceName,
        timezone: options.timezone,
        nav: options.nav,
        scripts: ["/app.js"],
    });
}
