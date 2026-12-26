/**
 * About page and self-update routes (ADR 0018). Checking pulls the panel's own
 * tag without touching containers; installing starts the one-shot updater once
 * nothing else is running. Both reuse the browser form guard and audit log.
 */
import type { Session } from "../../auth.ts";
import type { AuditLog } from "../../audit.ts";
import { htmlResponse, type NavigationOptions, type NoteKind } from "../../html.ts";
import { stripAnsi } from "../../logs.ts";
import { SelfUpdateError, type SelfUpdater, isImageId, updateReference } from "../../self-update.ts";
import { redirect } from "../../web/http.ts";
import type { GuardedForm } from "../../web/route-guards.ts";
import { aboutPage } from "./views.ts";

export interface AboutRenderOptions {
    notice?: { kind: NoteKind; text: string };
    error?: { title: string; message: string };
    status?: number;
}

export interface AboutRoutesDependencies {
    access: string;
    instanceName?: string;
    timezone?: string;
    nav: () => Promise<NavigationOptions>;
    selfUpdater: SelfUpdater;
    guardedForm: (request: Request, session: Session, options: { back: string; maxBytes?: number }) => Promise<GuardedForm>;
    isShuttingDown: () => boolean;
    isSessionActive: (sessionId: string) => boolean;
    sessionEnded: () => Response;
    recordAudit: (event: Parameters<AuditLog["record"]>[0]) => Promise<void>;
    actor: (request: Request) => string;
    activeOperationCount: () => number;
    activeSaveCount: () => number;
    hasActiveLocks: () => boolean;
}

export interface AboutRoutes {
    isPending(): boolean;
    renderAbout(csrf: string, options?: AboutRenderOptions): Promise<Response>;
    handleSelfUpdateCheck(request: Request, session: Session): Promise<Response>;
    handleSelfUpdateStart(request: Request, session: Session): Promise<Response>;
}

export function createAboutRoutes(deps: AboutRoutesDependencies): AboutRoutes {
    // Set from the moment an update is accepted until its updater ends (or
    // this process is replaced): no action, save or purge may start meanwhile.
    let selfUpdatePending = false;
    let selfUpdateChecking = false;

    async function renderAbout(csrf: string, options: AboutRenderOptions = {}): Promise<Response> {
        const status = await deps.selfUpdater.status();
        const output = status.lastRun.kind === "run" ? await deps.selfUpdater.output() : null;
        return htmlResponse(
            aboutPage({
                csrf,
                access: deps.access,
                instanceName: deps.instanceName,
                timezone: deps.timezone,
                status,
                output: output === null ? null : stripAnsi(output),
                pending: selfUpdatePending,
                notice: options.notice,
                error: options.error,
                nav: await deps.nav(),
            }),
            options.status ?? 200,
        );
    }

    /** Refusal shared by both self-update forms, or null when the panel is idle. */
    function selfUpdateBusy(): string | null {
        if (deps.isShuttingDown()) return "The panel is shutting down.";
        if (selfUpdatePending) return "An update is already running.";
        if (selfUpdateChecking) return "A check for updates is already running.";
        return null;
    }

    /** Pull the panel's own tag (ADR 0018). Touches no container. */
    async function handleSelfUpdateCheck(request: Request, session: Session): Promise<Response> {
        const csrf = session.csrf;
        const guard = await deps.guardedForm(request, session, { back: "/about" });
        if (!guard.ok) return guard.response;
        const actor = deps.actor(request);
        const busy = selfUpdateBusy();
        if (busy) {
            await deps.recordAudit({ event: "self-update-check", result: "refused", actor, detail: busy });
            return renderAbout(csrf, { error: { title: "Nothing was checked.", message: busy }, status: 409 });
        }
        selfUpdateChecking = true;
        try {
            const support = await deps.selfUpdater.identify();
            const eligibility = support.eligibility;
            if (eligibility.kind !== "ready" || !support.identity) {
                await deps.recordAudit({ event: "self-update-check", result: "refused", actor, detail: "self-update unavailable" });
                return renderAbout(csrf, { status: 409 });
            }
            // Identification awaited Docker: re-check right before the pull.
            if (!deps.isSessionActive(session.id)) {
                await deps.recordAudit({ event: "self-update-check", result: "refused", actor, detail: "session ended" });
                return deps.sessionEnded();
            }
            if (deps.isShuttingDown()) {
                await deps.recordAudit({ event: "self-update-check", result: "refused", actor, detail: "shutting down" });
                return renderAbout(csrf, { error: { title: "Nothing was checked.", message: "The panel is shutting down." }, status: 503 });
            }
            const reference = updateReference(support.identity, eligibility.installation);
            const pulled = await deps.selfUpdater.pull(support.identity, reference);
            if (pulled.code !== 0 || pulled.timedOut) {
                const reason = pulled.timedOut
                    ? "the download did not finish in time"
                    : (
                          pulled.stderr
                              .split("\n")
                              .map((line) => line.trim())
                              .find(Boolean) ?? ""
                      ).slice(0, 300);
                await deps.recordAudit({
                    event: "self-update-check",
                    result: "failure",
                    actor,
                    detail: pulled.timedOut ? "timed out" : `exit code ${pulled.code}`,
                });
                return renderAbout(csrf, {
                    error: {
                        title: "Check failed.",
                        message: `Docker could not download ${reference}${reason ? `: ${reason}` : "."}`,
                    },
                    status: 502,
                });
            }
            // A newer image is downloaded: ask its release whether it may be
            // installed (ADR 0018). The verdict is shown on the About page.
            const status = await deps.selfUpdater.status();
            const verdict = status.available ? await deps.selfUpdater.verifyRelease(status.available) : null;
            await deps.recordAudit({
                event: "self-update-check",
                result: "success",
                actor,
                detail: verdict ? `release ${verdict.kind}` : "nothing newer",
            });
            return redirect("/about?checked=1", 303);
        } finally {
            selfUpdateChecking = false;
        }
    }

    /** Start the one-shot updater (ADR 0018) once nothing else is running. */
    async function handleSelfUpdateStart(request: Request, session: Session): Promise<Response> {
        const csrf = session.csrf;
        const guard = await deps.guardedForm(request, session, { back: "/about" });
        if (!guard.ok) return guard.response;
        const form = guard.form;
        const actor = deps.actor(request);
        const target = form.get("target") ?? "";
        const refuse = async (message: string, status = 409): Promise<Response> => {
            await deps.recordAudit({ event: "self-update", result: "refused", actor, detail: message });
            return renderAbout(csrf, { error: { title: "Not updated.", message: `${message} Nothing was changed.` }, status });
        };
        if (!isImageId(target)) return refuse("The update form is not valid. Reload the page and try again.", 400);
        const busy = selfUpdateBusy();
        if (busy) return refuse(busy);
        if (deps.activeOperationCount() > 0 || deps.activeSaveCount() > 0) {
            return refuse("An action or a save is still running. Wait for it to finish, then update.");
        }
        // A stack lock can outlive its operation when the process exit was not
        // confirmed: restarting the panel would drop that guard, so refuse.
        if (deps.hasActiveLocks()) {
            return refuse(
                "A stack is still locked by an action whose end Docker did not confirm. Check the stack on the host, then restart the panel from the host if needed.",
            );
        }
        // Synchronously, before any await: from here on no action, save or
        // purge can start until the updater ends or the panel is replaced.
        selfUpdatePending = true;
        let started = false;
        try {
            const status = await deps.selfUpdater.status();
            const identity = status.support.identity;
            const eligibility = status.support.eligibility;
            if (!identity) return await refuse("The panel deployment could not be identified.");
            if (eligibility.kind !== "ready") return await refuse(eligibility.reason);
            if (!status.available) return await refuse("No newer image is ready. Check for updates first.");
            if (status.available.imageId !== target)
                return await refuse("The image changed since this page was loaded. Review the update again.");
            // Fresh release check, never the cached one: the 72-hour period and
            // the digest are enforced here, with no bypass (ADR 0018).
            const verdict = await deps.selfUpdater.verifyRelease(status.available);
            if (verdict.kind === "refused") return await refuse(verdict.reason);
            if (verdict.kind === "waiting")
                return await refuse(
                    `Release ${verdict.version} becomes installable on ${new Date(verdict.installableAt).toISOString().slice(0, 16).replace("T", " ")} UTC.`,
                );
            // Status awaited Docker and GitHub: re-check right before the
            // mutation. Once the updater runs it is not cancelled, like an
            // accepted stack action.
            if (!deps.isSessionActive(session.id)) {
                await deps.recordAudit({ event: "self-update", result: "refused", actor, detail: "session ended" });
                return deps.sessionEnded();
            }
            // A shutdown may have begun while Docker and GitHub were awaited.
            if (deps.isShuttingDown()) return await refuse("The panel is shutting down.", 503);
            const targetReference = updateReference(identity, eligibility.installation);
            const launched = await deps.selfUpdater.launch(identity, {
                targetImageId: target,
                expectedDigest: verdict.expectedDigest,
                targetVersion: verdict.version,
                previousVersion: status.current?.version ?? null,
                migrateToOfficial: eligibility.installation === "local",
                targetReference,
            });
            // From here the updater may be running: mutations stay paused until
            // Docker confirms it ended or never started, even if the start
            // command itself failed or timed out.
            started = true;
            void deps.selfUpdater.settle().finally(() => {
                selfUpdatePending = false;
            });
            const detail = `${targetReference} ${verdict.version}`;
            if (launched === "unconfirmed") {
                await deps.recordAudit({ event: "self-update", result: "unknown", actor, detail: `${detail}, start not confirmed` });
                return renderAbout(csrf, {
                    error: {
                        title: "Update outcome unknown.",
                        message:
                            "Docker did not confirm whether the updater started. Actions stay paused until Docker shows it ended or never started. Check docker ps on the host if this lasts.",
                    },
                    status: 503,
                });
            }
            await deps.recordAudit({ event: "self-update", result: "started", actor, detail });
            return redirect("/about", 303);
        } catch (error) {
            if (error instanceof SelfUpdateError) return await refuse(error.message.replace(/ Nothing was changed\.$/, ""), error.status);
            throw error;
        } finally {
            if (!started) selfUpdatePending = false;
        }
    }

    return {
        isPending: () => selfUpdatePending,
        renderAbout,
        handleSelfUpdateCheck,
        handleSelfUpdateStart,
    };
}
