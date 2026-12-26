import { detailRow, documentHtml, note, type NavigationOptions, type NoteKind } from "../../html.ts";
import { EMPTY, h, type SafeHtml } from "../../framework/html.ts";
import {
    ROLLBACK_TAG,
    UPDATER_NAME,
    migrationRollbackCommands,
    recoveryCommands,
    rollbackCommands,
    updateReference,
    type SelfIdentity,
    type SelfUpdateStatus,
    type UpdaterOutcome,
} from "../../self-update.ts";
import { migrationBackupPath } from "../../self-update-migration.ts";
import { VERSION, versionText } from "../../web/version.ts";

export interface AboutPageOptions {
    csrf: string;
    access?: string;
    instanceName?: string;
    timezone?: string;
    nav?: NavigationOptions;
    status: SelfUpdateStatus;
    /** Bounded output of the last updater container, when Docker can read it. */
    output: string | null;
    /** This panel started an updater that has not ended yet. */
    pending: boolean;
    notice?: { kind: NoteKind; text: string };
    error?: { title: string; message: string };
}

const UPDATER_OUTCOMES: Record<UpdaterOutcome, { label: string; cls: string }> = {
    running: { label: "Running", cls: "state-running" },
    updated: { label: "Succeeded", cls: "state-succeeded" },
    refused: { label: "Refused, nothing changed", cls: "state-stopped" },
    failed: { label: "Failed", cls: "state-failed" },
};

/** The shared recovery commands, plus where to read the updater output. */
function recoveryText(identity: SelfIdentity): string {
    return [...recoveryCommands(identity), `docker logs ${UPDATER_NAME}`].join("\n");
}

/**
 * Version and self-update (ADR 0018). Check pulls the panel's own tag; Update
 * starts the one-shot updater after an explicit confirmation. Both are plain
 * forms; app.js only waits for the panel to come back after a restart.
 */
export function aboutPage(options: AboutPageOptions): SafeHtml {
    const { status } = options;
    const timeTag = (iso: string | null): SafeHtml =>
        iso
            ? h`<time datetime="${iso}" data-local-time="full">${iso.slice(0, 19).replace("T", " ")} UTC</time>`
            : h`<span class="muted">—</span>`;
    const error = options.error ? note("error", options.error.message, { title: options.error.title }) : "";
    const notice = options.notice ? note(options.notice.kind, options.notice.text) : "";
    const support = status.support;
    const identity = support.identity;
    const eligibility = support.eligibility;
    const installation = eligibility.kind === "ready" ? eligibility.installation : null;

    const rows: SafeHtml[] = [detailRow("Version", h`<code>${VERSION}</code>`)];
    if (identity) {
        const running = status.current
            ? h`<span class="version">${versionText(status.current)}</span>`
            : h`<span class="muted">unknown</span>`;
        rows.push(
            detailRow("Image", h`<code>${identity.imageRef}</code>`),
            detailRow("Image source", installation === null ? h`unknown` : installation === "local" ? h`local build` : h`official release`),
            detailRow("Running image", running),
            detailRow("Compose project", h`<code>${identity.project}</code> · service <code>${identity.service}</code>`),
            detailRow("Deployment directory", h`<code>${identity.workingDir}</code>`),
        );
    }
    const unsupported =
        eligibility.kind === "unsupported"
            ? note("warn", `${eligibility.reason} The steps are in docs/deployment.md, under "Upgrade and rollback".`, {
                  title: "Self-update unavailable.",
              })
            : "";
    const panelCard = h`<section class="card"><h2>This panel</h2><div class="table-wrap"><table class="table table-details"><tbody>${rows}</tbody></table></div>${unsupported}</section>`;

    const lastRun = status.lastRun;
    const updating = options.pending || (lastRun.kind === "run" && lastRun.run.outcome === "running");
    let updatesCard: SafeHtml = EMPTY;
    if (identity && installation) {
        const migration = installation === "local";
        const targetReference = updateReference(identity, installation);
        let body: SafeHtml;
        if (updating) {
            const waiting = note(
                "info",
                "Compose Panel restarts during the update, so this page is unavailable for a moment. It reloads by itself when the panel is back; sign in again then. Your stacks keep running.",
                { title: migration ? "A migration is running." : "An update is running." },
            );
            body = h`<div data-self-update-wait>${waiting}</div>`;
        } else {
            const available = status.available;
            let ready: SafeHtml;
            if (available) {
                const from = status.current ? versionText(status.current) : "current";
                const link = available.link
                    ? h` · <a href="${available.link.href}" target="_blank" rel="noopener noreferrer">${available.link.label}</a>`
                    : "";
                const state = migration ? "Official image downloaded" : "Newer image downloaded";
                const sides = h`<p><span class="state state-update">${state}</span> <span class="version">${from}</span> → <span class="version">${versionText(available.version)}</span>${link}</p>`;
                const verdict = status.verdict;
                let install: SafeHtml;
                if (verdict === null) {
                    install = note("info", "Check again to verify this image against its published release before installing it.");
                } else if (verdict.kind === "refused") {
                    install = note("warn", verdict.reason, { title: "Not installable." });
                } else if (verdict.kind === "waiting") {
                    const at = new Date(verdict.installableAt).toISOString();
                    install = h`<div class="note note-info"><strong>Waiting period.</strong> Release ${verdict.version} was published ${timeTag(verdict.publishedAt)}. Installation waits 72 hours after both publication and the latest digest registration, until ${timeTag(at)}. To update sooner, use the host commands in docs/deployment.md.</div>`;
                } else {
                    const warning = note(
                        "warn",
                        migration
                            ? "Compose Panel restarts during migration: the page is unavailable for a moment and you sign in again afterwards. Your stacks keep running. The deployment Compose file is switched to the official image and its previous content is kept next to it. Wait for running actions and saves to finish first. Click the button above again to cancel."
                            : "Compose Panel restarts during the update: the page is unavailable for a moment and you sign in again afterwards. Your stacks keep running. Wait for running actions and saves to finish first. Click the button above again to cancel.",
                    );
                    const action = migration ? "Migrate to the official image…" : "Install update…";
                    install = h`<p class="muted">Release ${verdict.version}, published ${timeTag(verdict.publishedAt)}. The downloaded image matches the release digest and the versioned registry.</p>
<details class="confirm"><summary><span class="btn btn-primary">${action}</span></summary>
<div class="confirm-panel">${warning}<form method="post" action="/about/update"><input type="hidden" name="csrf" value="${options.csrf}"><input type="hidden" name="target" value="${available.imageId}"><button type="submit" class="btn btn-primary" data-busy-label="Starting…">${migration ? "Yes, migrate now" : "Yes, install now"}</button></form></div>
</details>`;
                }
                ready = h`${sides}${install}`;
            } else {
                ready = migration
                    ? h`<p class="muted">No official image has been downloaded yet. Checking downloads <code>${targetReference}</code> and verifies its release before migration.</p>`
                    : h`<p class="muted">No newer image of <code>${identity.imageRef}</code> has been downloaded. Use the <code>latest</code> tag on the host to follow new release versions.</p>`;
            }
            body = h`${ready}
<form method="post" action="/about/check" class="op-row"><input type="hidden" name="csrf" value="${options.csrf}"><button type="submit" class="btn" data-busy-label="Checking…">Check &amp; download update</button><p class="op-help">Downloads <code>${targetReference}</code> if a newer image was published, then checks its release and digest history on GitHub. Nothing restarts.</p></form>`;
        }
        updatesCard = h`<section class="card"><h2>Updates</h2>${body}<p class="muted"><a href="https://github.com/lekoala/compose-panel/blob/master/releases.json" target="_blank" rel="noopener noreferrer">Release registry</a> · <a href="https://github.com/lekoala/compose-panel/commits/master/releases.json" target="_blank" rel="noopener noreferrer">Digest history</a></p></section>`;
    }

    let lastCard: SafeHtml = EMPTY;
    if (lastRun.kind === "foreign") {
        lastCard = h`<section class="card"><h2>Last update</h2>${note("warn", `A container named ${UPDATER_NAME} exists but was not created by the panel. The panel does not read or remove it.`)}</section>`;
    } else if (lastRun.kind === "run") {
        const run = lastRun.run;
        const outcome = UPDATER_OUTCOMES[run.outcome];
        const open = run.outcome === "failed" || run.outcome === "refused" ? h` open` : "";
        const output =
            options.output === null
                ? h`<p class="muted">Docker could not read the updater output. Run <code>docker logs ${UPDATER_NAME}</code> on the host.</p>`
                : h`<details${open}><summary>Updater output</summary><pre class="output">${options.output.replace(/\s+$/, "") || "(no output)"}</pre></details>`;
        const recoveryIdentity = identity && run.targetReference ? { ...identity, imageRef: run.targetReference } : identity;
        const recovery =
            run.outcome === "failed" && recoveryIdentity
                ? h`${note("error", "The panel container may not be in the expected state. Run these commands on the host to finish or redo the update.", { title: "Update failed." })}<pre class="output">${recoveryText(recoveryIdentity)}</pre>`
                : "";
        // The updater kept the exact previous image; offer the way back after
        // any update that reached the recreate. A migration must restore its
        // Compose file first, so incomplete migration labels deliberately show
        // no simplified rollback rather than a command that cannot work. The
        // backup must also belong to the current Compose file: a finished
        // updater can survive a later redeployment from another checkout.
        const migrationMatchesIdentity =
            identity !== null &&
            identity.composeFiles.length === 1 &&
            run.migrationBackup !== null &&
            run.migrationBackup === migrationBackupPath(identity.composeFiles[0]!);
        const migrationLines =
            run.operation === "migrate" &&
            migrationMatchesIdentity &&
            identity &&
            run.previousReference &&
            run.migrationBackup &&
            run.previousImage
                ? migrationRollbackCommands({ ...identity, imageRef: run.previousReference }, run.migrationBackup, run.previousImage)
                : null;
        const rollback =
            (run.outcome === "failed" || run.outcome === "updated") && identity && run.previousImage
                ? migrationLines
                    ? h`<details${run.outcome === "failed" ? h` open` : ""}><summary>Roll back to the local deployment</summary><p class="muted">The previous Compose file is kept next to the deployment file and the previous image as <code>${ROLLBACK_TAG}</code>. These host commands restore the file, then recreate the panel from the local image.</p><pre class="output">${migrationLines.join("\n")}</pre></details>`
                    : run.operation === "migrate"
                      ? ""
                      : h`<details${run.outcome === "failed" ? h` open` : ""}><summary>Roll back to the previous image</summary><p class="muted">The previous image is kept locally as <code>${ROLLBACK_TAG}</code>. These host commands recreate the panel from it, without downloading anything or editing a file.</p><pre class="output">${rollbackCommands(identity, run.previousImage).join("\n")}</pre></details>`
                : "";
        const imageRow = (label: string, version: string | null, id: string | null): SafeHtml =>
            id ? detailRow(label, h`${version ? h`<span class="version">${version}</span> ` : ""}<code>${id}</code>`) : EMPTY;
        const images = h`${imageRow("Previous image", run.previousVersion, run.previousImage)}${imageRow("Target image", run.targetVersion, run.targetImage)}`;
        const imagesTable = images.markup
            ? h`<div class="table-wrap"><table class="table table-details"><tbody>${images}</tbody></table></div>`
            : "";
        const ended = run.finishedAt ? h`<span class="muted">ended ${timeTag(run.finishedAt)}</span>` : "";
        lastCard = h`<section class="card"><h2>Last update</h2>
<p class="meta"><span class="state ${outcome.cls}">${outcome.label}</span><span class="muted">started ${timeTag(run.startedAt)}</span>${ended}</p>
${imagesTable}${recovery}${rollback}${output}</section>`;
    }

    const body = h`<p class="crumbs"><a href="/">← All stacks</a></p>
<div class="page-head"><h1>About</h1></div>
<p class="lead">Compose Panel ${VERSION}. Updating replaces only the panel container; your stacks keep running.</p>
${error}${notice}${panelCard}${updatesCard}${lastCard}`;
    return documentHtml("About", body, {
        logoutCsrf: options.csrf,
        access: options.access,
        instanceName: options.instanceName,
        timezone: options.timezone,
        scripts: ["/app.js"],
        nav: options.nav,
    });
}
