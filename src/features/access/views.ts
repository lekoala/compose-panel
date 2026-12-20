import type { AccessReport, AccessStatus } from "../../access.ts";
import { h, type SafeHtml } from "../../framework/html.ts";
import { documentHtml, note, type NavigationOptions } from "../../html.ts";

const ACCESS_STATUS: Record<AccessStatus, { label: string; cls: string }> = {
    verified: { label: "Verified", cls: "state state-done" },
    configured: { label: "Configured", cls: "state" },
    unknown: { label: "Verify externally", cls: "state" },
};

export interface AccessPageOptions {
    csrf: string;
    access?: string;
    instanceName?: string;
    timezone?: string;
    nav?: NavigationOptions;
    report: AccessReport;
}

/**
 * Read-only access diagnostic (ADR 0013). Reports only what the panel can check
 * itself; a configured access is never shown as verified or secure.
 */
export function accessPage(options: AccessPageOptions): SafeHtml {
    const report = options.report;
    const rows = h`${report.findings.map((finding) => {
        const status = ACCESS_STATUS[finding.status];
        return h`<tr><td>${finding.area}</td><td><span class="${status.cls}">${status.label}</span></td><td>${finding.detail}</td></tr>`;
    })}`;
    const warnings = h`${report.warnings.map((warning) => note("warn", warning))}`;
    const summary = note(
        "info",
        `${report.verifiedCount} checks verified by the panel · ${report.externalCount} require an external check. The panel never marks an access secure from its configuration alone.`,
    );
    const body = h`<p class="crumbs"><a href="/">← All stacks</a></p>
<div class="page-head"><h1>Access &amp; security</h1></div>
<p class="lead">Read-only. This page reports only what the panel can check itself; a configured access is not a verified one. Network-level protection (firewall, VPN, IP allow-list, identity proxy) is verified by you, not here.</p>
${summary}
<section class="card"><h2>This request</h2><p>Arrived through <strong>${report.request}</strong>.</p></section>
${warnings}
<section class="card"><h2>Access</h2><div class="table-wrap"><table class="table"><thead><tr><th>Area</th><th>Status</th><th>Detail</th></tr></thead><tbody>${rows}</tbody></table></div></section>`;
    return documentHtml("Access & security", body, {
        logoutCsrf: options.csrf,
        access: options.access,
        instanceName: options.instanceName,
        timezone: options.timezone,
        scripts: ["/app.js"],
        nav: options.nav,
    });
}
