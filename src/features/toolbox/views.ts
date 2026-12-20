import { h, type SafeHtml } from "../../framework/html.ts";
import { documentHtml, note, type NavigationOptions, type NoteKind } from "../../html.ts";
import type { OperationView } from "../../operations.ts";
import type { ToolboxAction, ToolboxRunner } from "../../toolbox.ts";
import { operationPanel } from "../stacks/views.ts";

export interface ToolboxSourceView {
    id: string;
    service: string;
    runner: ToolboxRunner;
    workdir: string | null;
    user: string | null;
    /** Catalog revision captured at render time; null when unavailable. */
    revision: string | null;
    actions: ToolboxAction[];
    /** Reason the source cannot be used right now (service down, replicas…). */
    unavailable: string | null;
}

export interface ToolboxPageOptions {
    csrf: string;
    access?: string;
    instanceName?: string;
    timezone?: string;
    nav?: NavigationOptions;
    stack: string;
    sources: ToolboxSourceView[];
    operation?: OperationView | null;
    notice?: { kind: NoteKind; text: string };
    error?: { title: string; message: string };
}

const RUNNER_LABELS: Record<ToolboxRunner, string> = { composer: "Composer", npm: "npm", bun: "Bun", exec: "Command" };

function toolboxActionForm(stack: string, source: ToolboxSourceView, action: ToolboxAction, csrf: string, busy: boolean): SafeHtml {
    const actionUrl = `/stacks/${encodeURIComponent(stack)}/actions`;
    const disabled = busy ? h` disabled` : "";
    const form = h`<form method="post" action="${actionUrl}" class="op-form"><input type="hidden" name="csrf" value="${csrf}"><input type="hidden" name="source" value="${source.id}"><input type="hidden" name="action" value="${action.name}"><input type="hidden" name="revision" value="${source.revision ?? ""}"><button type="submit" class="btn"${disabled} data-op-button data-busy-label="Starting…">${action.label}</button></form>`;
    if (action.confirmation) {
        // Irreversible: a disclosure asks for a second, explicit click. Works without JS.
        return h`<details class="op-confirm"><summary class="op-row"><span class="btn">${action.label}…</span><span class="op-help"><code>${action.name}</code></span></summary><div class="op-confirm-panel">${note("warn", action.confirmation)}<div class="op-row">${form}</div></div></details>`;
    }
    return h`<div class="op-row">${form}<p class="op-help"><code>${action.name}</code>${action.group ? h` · ${action.group}` : ""}</p></div>`;
}

function toolboxSourceCard(stack: string, source: ToolboxSourceView, csrf: string, busy: boolean): SafeHtml {
    const context = [
        source.workdir ? h`workdir <code>${source.workdir}</code>` : "",
        source.user ? h`user <code>${source.user}</code>` : "",
    ].filter((item): item is SafeHtml => item !== "");
    const head = h`<h2><code>${source.service}</code> <small>${RUNNER_LABELS[source.runner]}</small></h2>`;
    const meta =
        context.length > 0 ? h`<p class="meta">${context.flatMap((item, index) => (index === 0 ? [item] : [" · ", item]))}</p>` : "";
    if (source.unavailable) {
        return h`<section class="card">${head}${meta}${note("warn", source.unavailable)}</section>`;
    }
    if (source.actions.length === 0) {
        return h`<section class="card">${head}${meta}<p class="muted">No action is declared for this source.</p></section>`;
    }
    const rows = h`${source.actions.map((action) => toolboxActionForm(stack, source, action, csrf, busy))}`;
    return h`<section class="card">${head}${meta}<div class="op-list">${rows}</div></section>`;
}

/**
 * Application actions page (ADR 0026). HTML-first: every action is a plain POST
 * form and a confirmation is a native `<details>`, so the page works without
 * JavaScript. Keeping it a dedicated page avoids reading container manifests on
 * every stack view.
 */
export function toolboxPage(options: ToolboxPageOptions): SafeHtml {
    const href = `/stacks/${encodeURIComponent(options.stack)}`;
    const busy = options.operation?.status === "running";
    const intro = h`<p class="lead">Run this stack's declared application actions (Composer, npm or Bun scripts). Each action runs non-interactively inside its container and is logged like any other operation.</p>`;
    const notice = options.notice ? note(options.notice.kind, options.notice.text) : "";
    const error = options.error ? note("error", options.error.message, { title: options.error.title }) : "";
    const body =
        options.sources.length > 0
            ? h`${options.sources.map((source) => toolboxSourceCard(options.stack, source, options.csrf, busy))}`
            : h`<section class="card"><h2>No application actions</h2><p class="muted">This stack declares no actions. Add an <code>x-compose-panel</code> section to its Compose file and a <code>compose-panel.actions</code> block to the project's manifest:</p><pre class="output">x-compose-panel:
  toolbox:
    sources:
      - id: backend
        service: app
        runner: composer</pre><p class="muted">The extension only says <em>where</em> to run. Each action must also be declared in the project's <code>composer.json</code> (<code>extra["compose-panel"]</code>) or <code>package.json</code> (<code>"compose-panel"</code>).</p></section>`;
    const operation = operationPanel(options.operation ?? null, options.stack);
    const content = h`<p class="crumbs"><a href="${href}">← Back to ${options.stack}</a></p><div class="page-head"><h1>Application actions</h1><a href="${href}" class="btn">Stack</a></div>${intro}${notice}${error}${operation}${body}`;
    return documentHtml(`${options.stack} · Actions`, content, {
        logoutCsrf: options.csrf,
        access: options.access,
        instanceName: options.instanceName,
        timezone: options.timezone,
        nav: options.nav,
        scripts: ["/app.js"],
    });
}
