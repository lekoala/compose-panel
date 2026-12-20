import type { AuditEntry } from "../../audit.ts";
import { h, type SafeHtml } from "../../framework/html.ts";
import { documentHtml, note, type NavigationOptions } from "../../html.ts";

export interface AuditPageOptions {
    csrf: string;
    access?: string;
    instanceName?: string;
    timezone?: string;
    nav?: NavigationOptions;
    periods: string[];
    selected: string | null;
    entries: AuditEntry[];
}

const AUDIT_RESULT_CLASS: Record<string, string> = {
    success: "state-done",
    succeeded: "state-done",
    started: "state-running",
    failure: "state-failed",
    failed: "state-failed",
    partial: "state-failed",
    conflict: "state-stopped",
    refused: "state-stopped",
    intervention: "state-failed",
};

/** Read-only activity log: a period selector and the parsed entries of one file. */
export function auditPage(options: AuditPageOptions): SafeHtml {
    const periodOptions = h`${options.periods.map(
        (period) => h`<option value="${period}"${period === options.selected ? h` selected` : ""}>${period}</option>`,
    )}`;
    const selector =
        options.periods.length > 0
            ? h`<form method="get" action="/audit" class="toolbar period"><label for="audit-period">Period</label><select id="audit-period" name="period" data-auto-submit>${periodOptions}</select><button type="submit" class="btn" data-auto-submit-fallback>Show</button></form>`
            : "";
    let table: SafeHtml;
    if (options.periods.length === 0) {
        table = note("info", "No activity recorded yet. Sign-ins, edits and actions appear here.");
    } else if (options.entries.length === 0) {
        table = note("info", "No entries in this period.");
    } else {
        const rows = h`${options.entries.map((entry) => {
            const when = entry.ts ? `${entry.ts.slice(0, 19).replace("T", " ")}Z` : "";
            const resultClass = AUDIT_RESULT_CLASS[entry.result] ?? "state-stopped";
            const stack = entry.stack ? h`<code>${entry.stack}</code>` : h`<span class="muted">—</span>`;
            const action = entry.action
                ? h`${entry.action}${entry.service ? h` · ${entry.service}` : ""}`
                : h`<span class="muted">—</span>`;
            const actor = entry.username
                ? h`${entry.actor ?? "—"} <span class="muted">(${entry.username})</span>`
                : h`${entry.actor ?? "—"}`;
            const detail = entry.detail ? h`${entry.detail}` : "";
            return h`<tr><td><time datetime="${entry.ts ?? ""}" data-local-time="full">${when}</time></td><td>${entry.event}</td><td><span class="state ${resultClass}">${entry.result}</span></td><td>${actor}</td><td>${stack}</td><td>${action}</td><td class="col-optional">${detail}</td></tr>`;
        })}`;
        table = h`<div class="table-wrap"><table class="table"><thead><tr><th>Time</th><th>Event</th><th>Result</th><th>Actor</th><th>Stack</th><th>Action</th><th class="col-optional">Detail</th></tr></thead><tbody>${rows}</tbody></table></div>`;
    }
    const content = h`<p class="crumbs"><a href="/">← All stacks</a></p><div class="page-head"><h1>Activity log</h1></div><p class="lead">Read-only record of sign-ins, file saves and actions, kept in <code>.compose-panel/audit</code> on the host. It never contains passwords, hashes or <code>.env</code> values.</p>${selector}${options.selected ? h`<p class="muted">Showing <code>${options.selected}.log</code> (${options.entries.length} entries, most recent last).</p>` : ""}${table}`;
    return documentHtml("Activity log", content, {
        logoutCsrf: options.csrf,
        access: options.access,
        instanceName: options.instanceName,
        timezone: options.timezone,
        scripts: ["/app.js"],
        nav: options.nav,
    });
}
