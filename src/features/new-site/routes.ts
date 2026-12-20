/**
 * Managed-site creation: form rendering, preview and the create mutation
 * (ADR 0042). Preview writes nothing; creation reserves the gateway port under
 * a shared lock, validates the generated Compose file and publishes the final
 * folder with one rename. The Linux host requirement is enforced here.
 */
import { join } from "node:path";
import type { Session } from "../../auth.ts";
import type { AuditLog } from "../../audit.ts";
import type { AppConfig } from "../../config.ts";
import type { ComposeProvider } from "../../compose-provider.ts";
import { createManagedSite, findManagedSitePortOwner, ManagedSiteCreationPartialError } from "../../create-managed-site.ts";
import { parseContainerLs } from "../../container-state.ts";
import type { ContainerInspector } from "../../containers.ts";
import { formState, schemaFromParser, validateForm, type FormIssue } from "../../framework/forms.ts";
import { htmlResponse, type NavigationOptions } from "../../html.ts";
import { StackBusyError, type StackLocks } from "../../locks.ts";
import { MANAGED_SITE_CHANNELS, type ManagedSiteDatabaseEngine } from "../../managed-site.ts";
import { buildManagedSite, parseManagedSiteDraft, type ManagedSiteDraft } from "../../managed-site-generate.ts";
import { OperationsDisabledError } from "../../operations.ts";
import { StackError } from "../../stacks.ts";
import { redirect } from "../../web/http.ts";
import type { GuardedForm, RouteGuardChrome } from "../../web/route-guards.ts";
import { newSitePage, newSitePreviewPage, type NewSiteDraft } from "./views.ts";

const newSiteDraftSchema = schemaFromParser<NewSiteDraft, ManagedSiteDraft>((raw) => {
    const parsed = parseManagedSiteDraft(raw);
    return parsed.ok ? { ok: true, value: parsed.draft } : parsed;
});

/** Fresh /new-site values: only the branch has a non-empty default. */
const EMPTY_NEW_SITE_DRAFT: NewSiteDraft = {
    name: "",
    siteId: "",
    project: "",
    port: "",
    channel: "",
    gitUrl: "",
    gitRef: "refs/heads/main",
    paths: "",
    databaseEngine: "",
    databaseNetwork: "",
    composer: false,
};

export interface NewSiteRoutesDependencies {
    stacksRoot: string;
    provider: ComposeProvider;
    inspector: ContainerInspector;
    config: Pick<AppConfig, "maxEditBytes">;
    pageChrome: (csrf?: string) => RouteGuardChrome;
    nav: () => Promise<NavigationOptions>;
    guardedForm: (request: Request, session: Session, options: { back: string; maxBytes?: number }) => Promise<GuardedForm>;
    locks: StackLocks;
    assertSessionActive: (sessionId: string) => void;
    isSessionEnded: (error: unknown) => boolean;
    sessionEnded: () => Response;
    recordAudit: (event: Parameters<AuditLog["record"]>[0]) => Promise<void>;
    actor: (request: Request) => string;
    addSave: (task: Promise<unknown>) => void;
    removeSave: (task: Promise<unknown>) => void;
    isShuttingDown: () => boolean;
    isUpdatePending: () => boolean;
    updateRunningMessage: string;
}

export interface NewSiteRoutes {
    renderNewSite(csrf: string, draft?: NewSiteDraft, issues?: readonly FormIssue[], status?: number): Promise<Response>;
    handlePreviewSite(request: Request, session: Session): Promise<Response>;
    handleCreateSite(request: Request, session: Session): Promise<Response>;
    requireSitePortFree(port: number, exceptStack?: string | null, exceptProject?: string | null): Promise<void>;
}

export function createNewSiteRoutes(deps: NewSiteRoutesDependencies): NewSiteRoutes {
    async function renderNewSite(csrf: string, draft?: NewSiteDraft, issues: readonly FormIssue[] = [], status = 200): Promise<Response> {
        const form = formState(draft ?? EMPTY_NEW_SITE_DRAFT, issues, { submitted: draft !== undefined });
        return htmlResponse(
            newSitePage({
                ...deps.pageChrome(csrf),
                csrf,
                root: deps.stacksRoot,
                channels: MANAGED_SITE_CHANNELS,
                form,
                nav: await deps.nav(),
            }),
            status,
        );
    }

    function newSiteDraftFromForm(form: URLSearchParams): NewSiteDraft {
        return {
            name: form.get("name") ?? "",
            siteId: form.get("siteId") ?? "",
            project: form.get("project") ?? "",
            port: form.get("port") ?? "",
            channel: form.get("channel") ?? "",
            gitUrl: form.get("gitUrl") ?? "",
            gitRef: form.get("gitRef") ?? "",
            paths: form.get("paths") ?? "",
            databaseEngine: form.get("databaseEngine") ?? "",
            databaseNetwork: form.get("databaseNetwork") ?? "",
            composer: form.get("composer") === "on",
        };
    }

    function buildNewSite(stackDir: string, raw: NewSiteDraft) {
        const validation = validateForm(newSiteDraftSchema, raw);
        if (!validation.ok) return { ok: false as const, issues: validation.form.issues };
        const parsed = validation.output;
        const built = buildManagedSite({
            stackDir,
            siteId: parsed.siteId,
            project: parsed.project,
            port: parsed.port,
            gitUrl: parsed.gitUrl,
            gitRef: parsed.gitRef,
            channel: parsed.channel,
            paths: parsed.paths,
            ...(parsed.databaseEngine
                ? {
                      database: {
                          engine: parsed.databaseEngine as ManagedSiteDatabaseEngine,
                          network: parsed.databaseNetwork,
                      },
                  }
                : {}),
            composer: parsed.composer,
        });
        return built.ok ? { ok: true as const, built, draft: parsed } : { ok: false as const, issues: [{ message: built.reason }] };
    }

    async function handlePreviewSite(request: Request, session: Session): Promise<Response> {
        const csrf = session.csrf;
        if (process.platform === "win32") throw new StackError("Managed site creation requires a Linux host.", 501);
        const guard = await deps.guardedForm(request, session, { back: "/new-site" });
        if (!guard.ok) return guard.response;
        const form = guard.form;
        const raw = newSiteDraftFromForm(form);
        const built = buildNewSite(join(deps.stacksRoot, raw.name), raw);
        if (!built.ok) return renderNewSite(csrf, raw, built.issues, 400);
        return htmlResponse(
            newSitePreviewPage({
                ...deps.pageChrome(csrf),
                csrf,
                draft: {
                    ...raw,
                    siteId: built.draft.siteId,
                    project: built.draft.project,
                    port: String(built.draft.port),
                    paths: built.draft.paths.join("\n"),
                },
                manifestSource: built.built.manifestSource,
                compose: built.built.artifacts.compose,
                gateway: built.built.artifacts.gateway,
                opcache: built.built.artifacts.opcache,
                nav: await deps.nav(),
            }),
        );
    }

    /** Refuse a port another managed site declares or a running container publishes. */
    async function requireSitePortFree(
        port: number,
        exceptStack: string | null = null,
        exceptProject: string | null = null,
    ): Promise<void> {
        const declared = await findManagedSitePortOwner(deps.stacksRoot, port, exceptStack);
        if (declared.kind === "used") {
            throw new StackError(`Port ${port} is already reserved by the managed site "${declared.stack}".`, 409);
        }
        if (declared.kind === "unavailable") throw new StackError(`${declared.reason} Nothing was created.`, 503);
        let listed;
        try {
            listed = await deps.inspector.list();
        } catch {
            throw new StackError("Docker did not respond, so the gateway port could not be checked. Nothing was created.", 503);
        }
        if (listed.code !== 0 || listed.timedOut) {
            throw new StackError("Docker did not respond, so the gateway port could not be checked. Nothing was created.", 503);
        }
        let containers;
        try {
            containers = parseContainerLs(listed.stdout);
        } catch {
            throw new StackError("Docker gave an unexpected answer, so the gateway port could not be checked. Nothing was created.", 503);
        }
        const conflict = containers.find((container) => {
            if (exceptProject !== null && container.project === exceptProject) return false;
            for (const match of container.ports.matchAll(/:(\d+)->/g)) {
                if (Number(match[1]) === port) return true;
            }
            return false;
        });
        if (conflict) {
            throw new StackError(
                `Port ${port} is already published by the container "${conflict.name}"${conflict.project ? ` of the project "${conflict.project}"` : ""}. Nothing was created.`,
                409,
            );
        }
    }

    async function handleCreateSite(request: Request, session: Session): Promise<Response> {
        const csrf = session.csrf;
        if (process.platform === "win32") throw new StackError("Managed site creation requires a Linux host.", 501);
        const guard = await deps.guardedForm(request, session, { back: "/new-site" });
        if (!guard.ok) return guard.response;
        const form = guard.form;
        const raw = newSiteDraftFromForm(form);
        const stackDir = join(deps.stacksRoot, raw.name);
        const built = buildNewSite(stackDir, raw);
        if (!built.ok) return renderNewSite(csrf, raw, built.issues, 400);
        const actor = deps.actor(request);
        try {
            // The port is the only shared resource that is not covered by the
            // per-stack lock: serialize creations that would claim the same one.
            const task = deps.locks.run(`managed-site-port-${built.draft.port}`, async () => {
                deps.assertSessionActive(session.id);
                if (deps.isShuttingDown()) throw new OperationsDisabledError();
                if (deps.isUpdatePending()) throw new OperationsDisabledError(deps.updateRunningMessage);
                await requireSitePortFree(built.draft.port);
                deps.assertSessionActive(session.id);
                await createManagedSite(
                    deps.stacksRoot,
                    { stackName: built.draft.name, manifestSource: built.built.manifestSource, artifacts: built.built.artifacts },
                    deps.provider,
                    deps.config.maxEditBytes,
                    {
                        beforePublish: () => {
                            deps.assertSessionActive(session.id);
                        },
                    },
                );
            });
            deps.addSave(task);
            try {
                await task;
            } finally {
                deps.removeSave(task);
            }
            await deps.recordAudit({
                event: "create",
                result: "success",
                actor,
                stack: built.draft.name,
                detail: `managed site ${built.draft.siteId}, 127.0.0.1:${built.draft.port}`,
            });
            return redirect(`/stacks/${encodeURIComponent(built.draft.name)}?created=1`, 303);
        } catch (error) {
            if (deps.isSessionEnded(error)) {
                await deps.recordAudit({ event: "create", result: "refused", actor });
                return deps.sessionEnded();
            }
            const status =
                error instanceof StackError
                    ? error.status
                    : error instanceof StackBusyError || error instanceof OperationsDisabledError
                      ? 409
                      : 500;
            const message =
                error instanceof StackError || error instanceof StackBusyError || error instanceof OperationsDisabledError
                    ? error.message
                    : "The site could not be created. Check directory permissions and Docker availability.";
            if (error instanceof ManagedSiteCreationPartialError)
                console.error("Managed site creation incomplete", { stack: built.draft.name });
            await deps.recordAudit({
                event: "create",
                result: error instanceof ManagedSiteCreationPartialError ? "partial" : "refused",
                actor,
                stack: built.draft.name,
            });
            return renderNewSite(csrf, raw, [{ message }], status);
        }
    }

    return { renderNewSite, handlePreviewSite, handleCreateSite, requireSitePortFree };
}
