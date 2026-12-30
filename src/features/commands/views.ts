import { h, type SafeHtml } from "../../framework/html.ts";
import { documentHtml, note, type NavigationOptions, type NoteKind } from "../../html.ts";
import type { OperationView } from "../../operations.ts";
import { operationPanel } from "../stacks/views.ts";
import { historyEntryText, type CommandHistoryEntry } from "../../command-history.ts";

export interface CommandTargetView {
    containerId: string;
    imageId: string | null;
}

export interface CommandHistoryView {
    enabled: boolean;
    entries: CommandHistoryEntry[];
    error: string | null;
}

export interface CommandPageOptions {
    csrf: string;
    access?: string;
    instanceName?: string;
    timezone?: string;
    nav?: NavigationOptions;
    stack: string;
    project: string | null;
    service: string;
    target: CommandTargetView | null;
    unavailable: string | null;
    operation?: OperationView | null;
    notice?: { kind: NoteKind; text: string };
    error?: { title: string; message: string };
    draft?: string;
    remember?: boolean;
    history: CommandHistoryView;
    maxCommands: number;
}

function outcomeBadge(overall: CommandHistoryEntry["overall"]): SafeHtml {
    if (overall === "succeeded") return h`<span class="state state-healthy">Succeeded</span>`;
    if (overall === "failed") return h`<span class="state state-unhealthy">Failed</span>`;
    if (overall === "running") return h`<span class="state">Running</span>`;
    return h`<span class="state state-unknown">Unknown/interrupted</span>`;
}

function stepSummary(entry: CommandHistoryEntry): string {
    if (!entry.steps) return `${entry.commands.length} command${entry.commands.length === 1 ? "" : "s"}`;
    const counts = new Map<string, number>();
    for (const step of entry.steps) counts.set(step.state, (counts.get(step.state) ?? 0) + 1);
    const parts = [...counts.entries()].map(([state, count]) => `${count} ${state}`);
    return `${entry.commands.length} command${entry.commands.length === 1 ? "" : "s"} · ${parts.join(", ")}`;
}

function historyRow(stack: string, service: string, entry: CommandHistoryEntry, csrf: string): SafeHtml {
    const text = historyEntryText(entry);
    const base = `/stacks/${encodeURIComponent(stack)}/commands/${encodeURIComponent(service)}`;
    const stamp = new Date(entry.createdAt).toISOString();
    return h`<article class="history-entry" data-history-entry>
  <div class="history-head"><div>${outcomeBadge(entry.overall)} <time datetime="${stamp}" data-local-time>${stamp.slice(0, 19)} UTC</time> <span class="muted">${stepSummary(entry)}</span></div><div class="row-actions"><a class="btn btn-quiet" href="${base}?recall=${encodeURIComponent(entry.id)}">Recall</a><button type="button" class="btn btn-quiet copy-button" data-copy="${text}" hidden>Copy</button><form method="post" action="${base}/history/delete" class="op-form"><input type="hidden" name="csrf" value="${csrf}"><input type="hidden" name="entry" value="${entry.id}"><button type="submit" class="btn btn-quiet btn-danger">Delete</button></form></div></div>
  <pre class="output history-commands">${text}</pre>
</article>`;
}

function historyCard(options: CommandPageOptions): SafeHtml {
    if (!options.history.enabled) return h``;
    const base = `/stacks/${encodeURIComponent(options.stack)}/commands/${encodeURIComponent(options.service)}`;
    const warning = note(
        "warn",
        "Remembered commands are stored on disk in plain text. Do not put passwords, tokens or other secrets in command arguments.",
    );
    const error = options.history.error ? note("error", options.history.error) : "";
    const rows = options.history.entries.map((entry) => historyRow(options.stack, options.service, entry, options.csrf));
    const content =
        rows.length > 0
            ? h`<div class="history-list">${rows}</div><details class="confirm"><summary><span class="btn btn-quiet btn-danger">Clear all history…</span></summary><div class="confirm-panel">${note("warn", "This deletes every remembered command entry for every service in every stack. Audit entries are not deleted. Close this confirmation to cancel.")}<form method="post" action="${base}/history/clear"><input type="hidden" name="csrf" value="${options.csrf}"><input type="hidden" name="confirm" value="1"><button type="submit" class="btn btn-danger">Yes, clear all history</button></form></div></details>`
            : h`<p class="muted">No remembered commands for this service yet.</p>`;
    return h`<section class="card"><h2>Recent command history</h2>${warning}${error}${content}</section>`;
}

function targetCard(options: CommandPageOptions): SafeHtml {
    if (!options.target) return note("warn", options.unavailable ?? "The service cannot accept commands right now.");
    const image = options.target.imageId ? h`<p class="meta">Image <code>${options.target.imageId}</code></p>` : "";
    return h`<section class="card command-target"><h2>Target</h2><p class="meta">Stack <code>${options.stack}</code>${options.project ? h` · Compose project <code>${options.project}</code>` : ""} · service <code>${options.service}</code></p><p class="meta">Container <code>${options.target.containerId}</code></p>${image}<p class="muted">The command runs in this verified container with its default user and working directory. It is not a shell and not a sandbox: arguments can change the application or its data.</p></section>`;
}

/**
 * Advanced command page. HTML-first and deliberately not a terminal: one
 * textarea, one explicit submit, then the shared bounded operation stream.
 */
export function commandPage(options: CommandPageOptions): SafeHtml {
    const stackHref = `/stacks/${encodeURIComponent(options.stack)}`;
    const base = `${stackHref}/commands/${encodeURIComponent(options.service)}`;
    const busy = options.operation?.status === "running";
    const disabled = busy || !options.target;
    const notice = options.notice ? note(options.notice.kind, options.notice.text) : "";
    const error = options.error ? note("error", options.error.message, { title: options.error.title }) : "";
    const draft = options.draft ?? "";
    const remember = options.history.enabled
        ? h`<label class="check"><input type="checkbox" name="remember" value="1"${options.remember !== false ? h` checked` : ""}> Remember commands <span class="muted">Stored without output; never store secrets in arguments.</span></label>`
        : "";
    const reviewedContainer = options.target ? h`<input type="hidden" name="container" value="${options.target.containerId}">` : "";
    const form = h`<section class="card"><h2>Execute commands</h2><p class="muted">Enter one non-interactive command per line. Quotes group arguments; pipes, redirection, variables, globbing and command separators are rejected instead of interpreted. At most ${options.maxCommands} commands run in order, always stopping at the first failure or unknown outcome. The live operation stream can contain full arguments and command output; never use secrets as arguments.</p><form method="post" action="${base}/execute" class="form command-form"><input type="hidden" name="csrf" value="${options.csrf}">${reviewedContainer}<label>Commands <textarea name="commands" rows="8" spellcheck="false" autocomplete="off" required data-op-input${!options.target ? h` data-state-locked` : ""}${disabled ? h` disabled` : ""}>${draft}</textarea></label><p class="muted">Example: <code>php bin/console app:message "Hello world"</code></p>${remember}<button type="submit" class="btn btn-primary"${disabled ? h` disabled` : ""}${!options.target ? h` data-state-locked` : ""} data-op-button data-busy-label="Starting…">Execute sequence</button>${busy ? h`<span class="muted">Wait for the running action to finish.</span>` : ""}</form></section>`;
    const content = h`<p class="crumbs"><a href="${stackHref}">← Back to ${options.stack}</a></p><div class="page-head"><h1>Execute commands</h1><a href="${stackHref}" class="btn">Stack</a></div>${notice}${error}${operationPanel(options.operation ?? null, options.stack)}${targetCard(options)}${form}${historyCard(options)}`;
    return documentHtml(`${options.stack} · Commands`, content, {
        logoutCsrf: options.csrf,
        access: options.access,
        instanceName: options.instanceName,
        timezone: options.timezone,
        nav: options.nav,
        scripts: ["/app.js"],
    });
}
