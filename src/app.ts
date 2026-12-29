import { documentHtml, htmlResponse, loginPage, messagePage, note } from "./html.ts";
import { createContainerRoutes } from "./features/containers/routes.ts";
import { createAboutRoutes } from "./features/about/routes.ts";
import { createNewSiteRoutes } from "./features/new-site/routes.ts";
import { createAuditRoutes } from "./features/audit/routes.ts";
import { createAccessRoutes } from "./features/access/routes.ts";
import { createUpdatesRoutes } from "./features/updates/routes.ts";
import { createCommandRoutes } from "./features/commands/routes.ts";
import { otherContainersSection } from "./features/containers/views.ts";
import {
    createStackPage,
    databaseSection,
    deploymentSection,
    domainsSection,
    editPage,
    healthSummaryBadge,
    logsPanel,
    managedByBadge,
    operationControls,
    operationPanel,
    servicesSection,
    stateBadge,
    type AttachedDomain,
    type PublishedUpstream,
} from "./features/stacks/views.ts";
import { toolboxPage, type ToolboxSourceView } from "./features/toolbox/views.ts";
import { rolloutPage, type RolloutReadinessView } from "./features/rollout/views.ts";
import { digestDeployPage, type DigestDeployEntry } from "./features/digest-deploy/views.ts";
import { serverLiveView, serverPage, type ServerImageReview, type ServerVolumeReview } from "./features/server/views.ts";
import type { NavSection, NavigationOptions, NoteKind } from "./html.ts";
import { EMPTY, h, type SafeHtml } from "./framework/html.ts";
import { SelfUpdater } from "./self-update.ts";
import { createCommandHistoryStore } from "./command-history.ts";
import { managedBy } from "./deployment.ts";
import { createStack, StackCreationPartialError, type CreateStackRequest } from "./create-stack.ts";
import { lstat, unlink } from "node:fs/promises";
import { dirname, join, posix } from "node:path";
import { listStacks, locateComposeFile, readStackCompose, StackError, validateStackName } from "./stacks.ts";
import {
    loadProjects,
    loadStackDetail,
    loadStackStates,
    resolveProjectContext,
    type ProjectContext,
    type StackDetailStatus,
} from "./status.ts";
import { loadContainers } from "./container-status.ts";
import { parseContainerFilter } from "./container-state.ts";
import { createContainerInspector, type ContainerInspector } from "./containers.ts";
import { createContainerMutator, type ContainerMutator } from "./container-mutations.ts";
import { createActionRunner, type ActionRunner } from "./action-runner.ts";
import { checkRolloutEligibility, parseRolloutDeclaration, parseRolloutInspect, type RolloutInspect } from "./rollout.ts";
import { runRollout, type RolloutDependencies, type RolloutPreparation } from "./rollout-run.ts";
import { runDigestDeploy } from "./digest-deploy-run.ts";
import {
    canonicalImageId,
    composeDeclaresEnvFile,
    composeDeclaresExternalComposition,
    isImageDigest,
    readEnvValue,
    resolveDigestDeployTarget,
} from "./digest-deploy.ts";
import { readDigestDeployState } from "./digest-deploy-state.ts";
import { parseImageInspect, parseComposePs, summarizeServices } from "./compose-state.ts";
import { actionArgv, buildCatalog, isActionName, parseToolboxSources, type ToolboxAction, type ToolboxSource } from "./toolbox.ts";
import { buildExplorerUrl, parseDatabaseExplorer, type DatabaseExplorer } from "./database.ts";
import { STACK_RECIPES, stackRecipe, type StackRecipe } from "./recipes.ts";
import {
    buildSiteFile,
    isValidDomain,
    isValidServiceName,
    isValidStackName,
    isValidUpstreamPort,
    matchesGeneratedUpstream,
    normalizeDomain,
    splitHostBinding,
} from "./caddy.ts";
import { CaddyHelperError, callCaddyHelper } from "./caddy-client.ts";
import { parseContainerInspect, parseContainerLs, type ContainerPort } from "./container-state.ts";
import { createDiskUsageCache, loadInsights } from "./insights.ts";
import { StackConflictError, StackPartialError, StackValidationError, readEditableStack, saveEditableStack } from "./editor.ts";
import { OperationManager, OperationsDisabledError, isOperationAction, type AppActionOutcome, type OperationView } from "./operations.ts";
import {
    ImageCheckBusyError,
    ImageCheckDisabledError,
    ImageCheckManager,
    ImageCheckRefusedError,
    summarizeCheck,
    summarizeGlobalCheck,
} from "./image-check.ts";
import {
    HostMaintenance,
    ImageRemovalSelectionError,
    MaintenanceDisabledError,
    IMAGE_REMOVAL_MAX,
    VOLUME_REMOVAL_MAX,
    VolumeRemovalSelectionError,
    type VolumeRemovalSelection,
} from "./host-maintenance.ts";
import { readImageBuildCatalog } from "./image-catalog.ts";
import { collectServerAddresses } from "./server-addresses.ts";
import {
    isVolumeCreatedAt,
    isVolumeName,
    loadImageStorage,
    loadVolumeStorage,
    VOLUME_IDENTITY_SEPARATOR,
    VOLUME_SELECTION_FORM_BYTES,
} from "./image-storage.ts";
import { isMaintenanceScope } from "./maintenance.ts";
import { MaintenanceBusyError, StackBusyError, StackLocks } from "./locks.ts";
import { listBackups, pruneBackups } from "./backups.ts";
import { anchorDir, FileSafetyError, randomSuffix, readFileSafe, writeFileAtomic } from "./fs-safe.ts";
import { LogManager, stripAnsi } from "./logs.ts";
import { AuditLog } from "./audit.ts";
import { formatSseEvent, formatSseHeartbeat, sseHeaders } from "./sse.ts";
import { createComposeProvider, COMPOSE_LOG_TAIL_OPTIONS, isComposeServiceName, type ComposeProvider } from "./compose-provider.ts";
import {
    isManagedSiteAttemptId,
    MANAGED_SITE_MANIFEST_FILE,
    MANAGED_SITE_MANIFEST_MAX_BYTES,
    MANAGED_SITE_PATHS,
    parseManagedSiteManifest,
    type ManagedSiteManifest,
    type ManagedSiteManifestResult,
} from "./managed-site.ts";
import {
    generatedGatewayPort,
    renderManagedSiteArtifacts,
    MANAGED_SITE_GATEWAY_CONFIG,
    MANAGED_SITE_OPCACHE_CONFIG,
} from "./managed-site-generate.ts";
import { publishManagedSiteBaseline } from "./managed-site-baseline.ts";
import { checkManagedSiteProfile } from "./managed-site-profile.ts";
import { checkManagedSiteDatabaseEnvFile } from "./managed-site-database.ts";
import {
    checkManagedSiteBackupCredentials,
    readManagedSiteBackupAttempt,
    removeManagedSiteBackupAttempt,
    type ManagedSiteBackupAttemptRead,
    type ManagedSiteBackupCheck,
} from "./managed-site-backup.ts";
import { runManagedSiteBackup } from "./managed-site-backup-run.ts";
import {
    managedSiteBackupRetentionSummary,
    managedSiteRetentionProtection,
    runManagedSiteBackupRetentionPreview,
} from "./managed-site-backup-retention.ts";
import { runManagedSiteBackupSnapshotList } from "./managed-site-backup-snapshots.ts";
import { runManagedSiteBackupCheck } from "./managed-site-backup-check.ts";
import { isManagedSiteSnapshotId, runManagedSiteRestore } from "./managed-site-restore.ts";
import {
    checkManagedSiteCiVerifier,
    readManagedSiteCiState,
    type ManagedSiteCiCheck,
    type ManagedSiteCiStateRead,
} from "./managed-site-ci.ts";
import type { MachineDigestCheck } from "./machine-credential.ts";
import {
    checkManagedSiteBackupTriggerVerifier,
    managedSiteBackupFreshness,
    readManagedSiteBackupTriggerState,
    recordBackupTriggerFact,
    type ManagedSiteBackupTriggerState,
    type ManagedSiteBackupTriggerStateRead,
} from "./managed-site-backup-trigger.ts";
import { composerPreparation, MANAGED_SITE_RELEASE_LIMITS } from "./managed-site-build.ts";
import { fetchAndPublishGitRelease } from "./git-release.ts";
import {
    MANAGED_SITE_PENDING_MESSAGE,
    managedSiteAttemptPath,
    parseProbeAnswer,
    pendingDeployAttempt,
    readBaseline,
    readPendingDeployAttempt,
    runManagedSiteDeploy,
    type ManagedSiteDeployResult,
    type PendingDeployAttemptRead,
} from "./managed-site-deploy.ts";
import { createManagedSiteProbe } from "./managed-site-probe.ts";
import type { Access } from "./access.ts";
import type { DockerRunner } from "./docker.ts";
import {
    CSRF_COOKIE,
    SESSION_COOKIE,
    LoginRateLimiter,
    SessionStore,
    type Session,
    clearedSessionCookie,
    csrfCookie,
    isTokenValue,
    parseCookies,
    randomToken,
    safeEqual,
    sessionCookie,
    verifyPassword,
} from "./auth.ts";
import type { AppConfig } from "./config.ts";
import { BASE_HEADERS, methodNotAllowed, plain, redirect, safeName, withoutBody } from "./web/http.ts";
import { createRouteGuards } from "./web/route-guards.ts";
import {
    createManagedSiteMachineRoutes,
    type ManagedSiteExecution,
    type ManagedSiteDeployExecution,
} from "./features/managed-sites/machine-routes.ts";

/** Brand assets served unauthenticated (login page included). Fixed map, no user input. */
const BRAND_FILES: Record<string, { file: string; type: string }> = {
    "/favicon.svg": { file: "favicon.svg", type: "image/svg+xml; charset=utf-8" },
    // Not linked from pages; browsers still request it on their own.
    "/favicon.ico": { file: "favicon.ico", type: "image/x-icon" },
    "/brand-mark.svg": { file: "brand-mark.svg", type: "image/svg+xml; charset=utf-8" },
    "/apple-touch-icon.png": { file: "apple-touch-icon.png", type: "image/png" },
    "/icon-active-on-light.svg": { file: "icon-active-on-light.svg", type: "image/svg+xml; charset=utf-8" },
    "/icon-active-on-dark.svg": { file: "icon-active-on-dark.svg", type: "image/svg+xml; charset=utf-8" },
    "/icon-boot-on-light.svg": { file: "icon-boot-on-light.svg", type: "image/svg+xml; charset=utf-8" },
    "/icon-boot-on-dark.svg": { file: "icon-boot-on-dark.svg", type: "image/svg+xml; charset=utf-8" },
};

const unavailableRunner: DockerRunner = async () => ({ code: -1, stdout: "", stderr: "", timedOut: false, truncated: false });

export interface AppOptions {
    config: AppConfig;
    /** Absolute, canonical stacks directory resolved at startup. */
    stacksRoot: string;
    /** Docker runner. Defaults to an unavailable stub so callers opt in explicitly. */
    runner?: DockerRunner;
    /** Pre-built Compose provider. Built from `runner` when omitted. */
    provider?: ComposeProvider;
    /** Read-only Docker container inspector. Built from `runner` when omitted. */
    inspector?: ContainerInspector;
    /** Application toolbox Docker adapter (ADR 0026). Built from `runner` when omitted. */
    actionRunner?: ActionRunner;
    /** Narrow container mutation boundary for the opt-in rollout (ADR 0035). */
    containerMutator?: ContainerMutator;
    /** Test seam for the one-shot backup adapter (ADR 0049); production uses the fixed runner. */
    backupDocker?: DockerRunner;
    /** Test seam for the verify/restore adapter (ADR 0049). */
    restoreDocker?: DockerRunner;
    /** Test seam for the private backup credential metadata check. */
    backupCheckCredentials?: (stackDir: string, manifest: ManagedSiteManifest) => Promise<ManagedSiteBackupCheck>;
    /** Test seam for the backup trigger verifier metadata check (ADR 0051). */
    backupTriggerCheckVerifier?: (stackDir: string) => Promise<MachineDigestCheck>;
    /** Test seam for the CI verifier metadata check (ADR 0050). */
    ciCheckVerifier?: (stackDir: string) => Promise<ManagedSiteCiCheck>;
    /** Per-stack modifying-operation lock. */
    locks?: StackLocks;
    /** Activity log. Built from `config` and `stacksRoot` when omitted. */
    audit?: AuditLog;
    /** Panel self-update (ADR 0018). Built from `runner` when omitted. */
    selfUpdater?: SelfUpdater;
}

export interface App {
    fetch(request: Request): Promise<Response>;
    operations: OperationManager;
    images: ImageCheckManager;
    logs: LogManager;
    maintenance: HostMaintenance;
    sseSubscriptions(): number;
    beginShutdown(graceMs: number): Promise<void>;
}

interface SaveDraft {
    composeSource: string;
    envSource: string;
    baseComposeHash: string;
    baseEnvHash: string;
    baseEnvExists: boolean;
}

/** Floor for attach/detach helper calls: the helper deadline with its default
 * per-command timeout (135 s, see `helperDeadlineMs`) plus slack. */
const CADDY_MUTATION_MIN_TIMEOUT_MS = 150_000;

type PublishedPortsRead =
    | { kind: "no-answer" }
    | { kind: "bad-answer" }
    | { kind: "ok"; running: number; inspected: number; ports: { service: string; binding: ContainerPort }[] };

const LOOPBACK_HOSTS = ["127.0.0.1", "localhost", "[::1]", "::1"] as const;

/**
 * The access point a request arrived on, resolved from its Host header. This
 * decides which origin, cookie attribute and X-Forwarded-* trust apply. It is
 * NOT proof that the request came through the reverse proxy: Caddy and an SSH
 * tunnel both reach the loopback listener, and a local client can present a
 * proxy-origin Host. See ADR 0012 for the trusted-local assumption behind it.
 */
function requestHost(request: Request): string | null {
    // In production Bun always supplies the Host header (HTTP/1.1, or the
    // :authority pseudo-header for HTTP/2, from which `request.url` is built),
    // so the URL fallback only matters for synthetic requests and resolves to
    // the server's own authority. On the hard-coded loopback listener that is
    // the loopback path: the correct classification for a direct connection.
    // A missing Host therefore cannot be smuggled into a proxy access point.
    const raw = request.headers.get("host") ?? new URL(request.url).host;
    return raw ? raw.toLowerCase() : null;
}

function resolveAccess(request: Request, config: AppConfig): Access | null {
    const host = requestHost(request);
    if (!host) return null;
    // The loopback path is implicit when no proxy origin is configured;
    // otherwise it must be opted in, so unexpected Hosts stay refused.
    // A bare loopback name without `:PORT` is tolerated (some clients send
    // `Host: localhost`): on the hard-coded loopback listener it can only be
    // a direct connection, never a proxy access point.
    if (config.proxyOrigins.length === 0 || config.allowLoopback) {
        for (const name of LOOPBACK_HOSTS) {
            if (host === name || host === `${name}:${config.port}`) return { kind: "loopback" };
        }
    }
    for (const origin of config.proxyOrigins) {
        if (new URL(origin).host.toLowerCase() === host) return { kind: "proxy", origin };
    }
    return null;
}

/** Per-request memo so Host/origin/cookie resolution runs once. */
const accessCache = new WeakMap<Request, Access | null>();
function accessOf(request: Request, config: AppConfig): Access | null {
    if (accessCache.has(request)) return accessCache.get(request) ?? null;
    const access = resolveAccess(request, config);
    accessCache.set(request, access);
    return access;
}

/** The origin of the request as the client used it, ignoring forwarded headers. */
function directRequestOrigin(request: Request): string | null {
    const host = request.headers.get("host") ?? new URL(request.url).host;
    if (!host) return null;
    return `${new URL(request.url).protocol.replace(":", "")}://${host}`;
}

/**
 * The origin a state-changing request must present for the access point it
 * arrived on: the configured proxy origin exactly, or the loopback origin the
 * client used. A request that mixes the two paths (proxy Host with loopback
 * Origin, or the reverse) is refused.
 */
function expectedOrigin(request: Request, access: Access): string | null {
    if (access.kind === "proxy") return access.origin;
    return directRequestOrigin(request);
}

/** Cookie `Secure` for this request: the proxy origin's scheme decides, otherwise the direct default. */
function cookieSecureFor(request: Request, config: AppConfig): boolean {
    const access = accessOf(request, config);
    if (access?.kind === "proxy") return access.origin.startsWith("https:");
    return config.cookieSecure;
}

const ENV_NOT_REGULAR = "This stack's .env is a symbolic link or not a regular file. For safety, the panel will not run Docker with it.";

const ORIGIN_BLOCKED_MESSAGE =
    "Sign-in was blocked because the request did not come from this panel's own page. Open the panel address directly in a browser tab: embedding the panel in another page or app is not allowed.";

/** Strict same-origin check for state-changing requests. Fails closed. */
function isAllowedOrigin(request: Request, config: AppConfig): boolean {
    const access = accessOf(request, config);
    if (!access) return false;
    const expected = expectedOrigin(request, access);
    if (!expected) return false;
    let candidate: string | null = request.headers.get("origin");
    if (!candidate) {
        const referer = request.headers.get("referer");
        if (referer) {
            try {
                candidate = new URL(referer).origin;
            } catch {
                candidate = null;
            }
        }
    }
    if (candidate === expected) return true;
    // A sandboxed frame / opaque context sends the literal `Origin: null` (or no
    // Origin at all). Rejected by default: the panel must not be driven from an
    // embedded context. The opt-in COMPOSE_PANEL_ALLOW_OPAQUE_ORIGIN relaxes this
    // for local testing only, and only when Fetch Metadata confirms the request
    // is same-origin/none (a cross-site frame is still refused).
    if (config.allowOpaqueOrigin && (candidate === "null" || candidate === null)) {
        const site = request.headers.get("sec-fetch-site");
        return site === "same-origin" || site === "none" || site === null;
    }
    return false;
}

/** The session was revoked or expired while a mutation was being prepared. */
class SessionEndedError extends Error {}

/**
 * Accept only the loopback authorities (on the configured port, when the
 * loopback path is enabled) and the configured proxy origins. This rejects an
 * unexpected Host before routing, which protects against DNS rebinding and
 * proxy misrouting.
 */
function isAllowedHost(request: Request, config: AppConfig): boolean {
    return accessOf(request, config) !== null;
}

function clientKey(request: Request, config: AppConfig): string {
    // X-Forwarded-For is trusted only on a proxy access point. Elsewhere it is
    // client-controlled and ignored, so it cannot forge the throttle key or the
    // audit actor.
    if (accessOf(request, config)?.kind === "proxy") {
        // The last entry is the one our own proxy appended. Earlier entries
        // come from the client and can be forged, which would let an attacker
        // dodge the throttle or put someone else's address in the audit log.
        const forwarded = request.headers.get("x-forwarded-for");
        const last = forwarded
            ?.split(",")
            .map((part) => part.trim())
            .filter(Boolean)
            .pop();
        if (last) return last;
    }
    return "direct";
}

/**
 * The stack memory total echoed by the page only sizes a decorative bar: the
 * refresh deliberately avoids `docker info`, so the server cannot read it. A
 * strict bounded integer, never used for a decision.
 */
function parseMemoryTotalParam(value: string | null): number | null {
    if (!value || !/^[1-9][0-9]{0,14}$/.test(value)) return null;
    const total = Number(value);
    return Number.isSafeInteger(total) ? total : null;
}

export function createApp(options: AppOptions): App {
    const { config, stacksRoot, locks = new StackLocks() } = options;
    const provider =
        options.provider ?? createComposeProvider({ runner: options.runner ?? unavailableRunner, engine: config.composeEngine });
    const inspector =
        options.inspector ?? createContainerInspector({ runner: options.runner ?? unavailableRunner, engine: config.composeEngine });
    const actionRunner =
        options.actionRunner ?? createActionRunner({ runner: options.runner ?? unavailableRunner, engine: config.composeEngine });
    const containerMutator =
        options.containerMutator ?? createContainerMutator({ runner: options.runner ?? unavailableRunner, engine: config.composeEngine });
    const audit =
        options.audit ??
        new AuditLog({
            dir: config.audit.dir ?? join(stacksRoot, ".compose-panel", "audit"),
            // The default layout is checked from the stacks root down, so a
            // symlinked .compose-panel cannot redirect the log.
            root: config.audit.dir ? undefined : stacksRoot,
            enabled: config.audit.enabled,
            rotation: config.audit.rotation,
            retainFiles: config.audit.retainFiles,
            maxReadLines: config.audit.maxReadLines,
            maxFileBytes: config.audit.maxFileBytes,
        });
    const imageCheck = new ImageCheckManager(provider, {
        // The outcome is recorded when the check ends, even if nobody watches it.
        // Counts only: raw registry output and digests stay out of the log.
        onFinish: (view) => {
            const summary = summarizeCheck(view);
            const detail = view.discarded
                ? "the stack changed while the check ran"
                : [
                      `${summary.compared} compared`,
                      `${summary.updates} update available`,
                      `${summary.unknown} unknown`,
                      `${summary.untracked} not tracked`,
                  ].join(", ");
            void audit.record({ event: "image-check", result: view.discarded ? "discarded" : "success", stack: view.stack, detail });
        },
        onGlobalFinish: (view) => {
            const summary = summarizeGlobalCheck(view);
            const detail = view.discarded
                ? `discarded: ${view.discardReason ?? "unknown"}`
                : [
                      `${summary.compared} compared references`,
                      `${summary.updates} update-available references`,
                      `${summary.unknown} unknown references`,
                      `${summary.unchecked} unchecked references`,
                      `${summary.untracked} not-tracked services`,
                      `${summary.skippedStacks} skipped`,
                      `${summary.omittedStacks} omitted stacks`,
                      `${summary.omittedServices} omitted services`,
                      `${summary.omittedReferences} omitted references`,
                  ].join(", ");
            void audit.record({
                event: "image-check",
                result: view.discarded ? "discarded" : "success",
                action: "global-inventory",
                detail,
            });
        },
    });
    const operations = new OperationManager(locks, provider, {
        timeoutMs: config.operationTimeoutMs,
        maxBytes: config.dockerMaxBytes,
        // A mutation starts and ends with a possibly different engine-wide
        // image store: a verdict recorded before it cannot describe any stack
        // afterwards (a tag can be shared, ADR 0041).
        onBegin: () => imageCheck.imagesChanged(),
        // Authoritative pending-deploy, drift, baseline and domain check, under
        // the lock. The route-level check cannot see a marker or a domain that
        // appears while the request awaits Docker.
        admit: async (stack, action) => {
            try {
                const stackDir = await managedSiteStackDir(stack);
                // A valid manifest is the only opt-in (ADR 0042, ADR 0063). An
                // ordinary stack keeps the generic admission rules; an invalid
                // manifest is refused instead of being treated as absent.
                const gate = await readManagedSiteManifestGate(stackDir);
                if (gate.kind === "absent") return null;
                if (gate.kind === "invalid") return `The site manifest cannot be used: ${gate.reason}`;
                // A pending deploy blocks everything, including a backup.
                if (await pendingDeployAttempt(stackDir)) return MANAGED_SITE_PENDING_MESSAGE;
                if (action === "backup") return await managedBackupAdmission(stackDir);
                if (action === "restore") return await managedRestoreAdmission(stackDir);
                if (action === "retention-preview") return await managedBackupAdmission(stackDir);
                if (action === "repository-check") return await managedBackupCheckAdmission(stackDir);
                const drift = await managedSiteDriftReason(stackDir);
                if (drift) return drift;
                if (action === "down") return await managedDownDomainAdmission(stack);
                if (action === "digest-deploy") return "Managed website runtimes are not eligible for manual digest deployment.";
                if (action === "rollout") return await managedDatabaseAdmission(stack, action);
                if (["up", "pull-up", "start", "restart"].includes(action)) {
                    const baseline = await managedBaselineAdmission(stack);
                    if (baseline) return baseline;
                    return await managedDatabaseAdmission(stack, action);
                }
                return null;
            } catch {
                return "The pending deploy, generated-file and domain state of this stack could not be checked, so nothing was run.";
            }
        },
        // The outcome is recorded when the action ends, even if nobody watches it.
        onFinish: (operation) => {
            imageCheck.imagesChanged();
            void audit.record({
                event: operation.source
                    ? "toolbox"
                    : operation.action === "command"
                      ? "command"
                      : operation.action === "rollout"
                        ? "rollout"
                        : operation.action === "deploy" || operation.action === "digest-deploy" || operation.action === "baseline"
                          ? "deploy"
                          : operation.action === "backup" || operation.action === "restore"
                            ? "backup"
                            : "operation",
                result: operation.status,
                actor: operation.actor,
                stack: operation.stack,
                action: operation.action,
                service: operation.service,
                // Identity of what actually ran, for an app action; never the output
                // (log lines may carry secrets). Exit code and timeout stay explicit.
                detail:
                    [
                        operation.source ? `source ${operation.source}` : "",
                        operation.commandCount !== undefined
                            ? `${operation.commandCount} command${operation.commandCount === 1 ? "" : "s"}`
                            : "",
                        operation.containerId ? `container ${operation.containerId}` : "",
                        operation.imageId ? `image ${operation.imageId}` : "",
                        operation.revision ? `revision ${operation.revision}` : "",
                        operation.exitCode !== null ? `exit code ${operation.exitCode}` : "",
                        operation.timedOut ? "timed out" : "",
                    ]
                        .filter(Boolean)
                        .join(", ") || undefined,
            });
        },
    });
    const logs = new LogManager(provider, {
        tailLines: config.logTailLines,
        maxBytes: config.logMaxBytes,
        timeoutMs: config.logTimeoutMs,
    });
    // `docker system df` is expensive, so it is read on demand and cached (ADR 0015).
    const diskCache = createDiskUsageCache();
    // Docker storage maintenance (ADR 0040). One run at a time, holding the
    // engine against every stack mutation. The outcome is recorded when the
    // command ends, even if nobody watches it; the cached disk usage is dropped
    // so the next read shows the new numbers.
    const maintenance = new HostMaintenance(locks, options.runner ?? unavailableRunner, {
        timeoutMs: config.maintenanceTimeoutMs,
        maxBytes: config.dockerMaxBytes,
        // The estimate is the same on-demand listing as disk usage, in detail.
        previewTimeoutMs: config.diskUsageTimeoutMs,
        previewTtlMs: config.diskUsageTtlMs,
        loadImageStorage: (runner, now, deadline) =>
            loadImageStorage(
                {
                    runner,
                    provider,
                    stacksRoot,
                    timeoutMs: config.diskUsageTimeoutMs,
                    maxBytes: config.dockerMaxBytes,
                    deadline,
                },
                now,
            ),
        loadVolumeStorage: (runner, now, deadline) =>
            loadVolumeStorage(
                {
                    runner,
                    timeoutMs: config.diskUsageTimeoutMs,
                    maxBytes: config.dockerMaxBytes,
                    deadline,
                },
                now,
            ),
        onFinish: (view) => {
            diskCache.clear();
            void recordAudit({
                event: "maintenance",
                result: view.status,
                action: view.scope,
                detail:
                    [
                        view.reclaimedBytes !== null ? `reclaimed ${view.reclaimedBytes} bytes` : "",
                        view.exitCode !== null ? `exit code ${view.exitCode}` : "",
                        view.timedOut ? "timed out" : "",
                        view.truncated ? "output truncated" : "",
                    ]
                        .filter(Boolean)
                        .join(", ") || undefined,
            });
        },
        onImageRemovalFinish: (view) => {
            diskCache.clear();
            const count = (outcome: string) => view.items.filter((item) => item.outcome === outcome).length;
            void recordAudit({
                event: "maintenance",
                result: view.status,
                action: "images",
                detail: `removed ${count("removed")}, skipped ${count("skipped")}, refused ${count("refused")}, unknown ${count("unknown")}`,
            });
        },
        onVolumeRemovalFinish: (view) => {
            diskCache.clear();
            const count = (outcome: string) => view.items.filter((item) => item.outcome === outcome).length;
            void recordAudit({
                event: "maintenance",
                result: view.status,
                action: "volumes",
                detail: `removed ${count("removed")}, skipped ${count("skipped")}, refused ${count("refused")}, unknown ${count("unknown")}`,
            });
        },
    });
    const selfUpdater =
        options.selfUpdater ??
        new SelfUpdater({
            runner: options.runner ?? unavailableRunner,
            provider,
            pullTimeoutMs: config.operationTimeoutMs,
            maxBytes: config.dockerMaxBytes,
        });
    const SELF_UPDATE_RUNNING = "Compose Panel is updating itself. Wait for it to restart, then try again.";
    let activeSse = 0;
    let shuttingDown = false;
    // SIGTERM/SIGINT must reach the long-running Git fetch and Composer build,
    // not only the operation drain: otherwise the panel can exit while a
    // container keeps installing. Aborting first lets each operation stop and
    // prove its cleanup inside the shutdown grace.
    const shutdownController = new AbortController();
    const saves = new Set<Promise<unknown>>();
    const sessions = new SessionStore(config.sessionTtlMs, config.sessionIdleMs);
    // Open streams are bound to their session id so logout or expiry can close
    // them; otherwise a revoked session would keep receiving streamed output.
    const sessionStreams = new Map<string, Set<() => void>>();
    function registerStream(id: string, close: () => void): void {
        let set = sessionStreams.get(id);
        if (!set) {
            set = new Set();
            sessionStreams.set(id, set);
        }
        set.add(close);
    }
    function unregisterStream(id: string, close: () => void): void {
        const set = sessionStreams.get(id);
        if (!set) return;
        set.delete(close);
        if (set.size === 0) sessionStreams.delete(id);
    }
    function closeSessionStreams(id: string): void {
        const set = sessionStreams.get(id);
        if (!set) return;
        sessionStreams.delete(id);
        for (const close of [...set]) {
            try {
                close();
            } catch {
                /* a broken stream must not block logout */
            }
        }
    }
    const limiter = new LoginRateLimiter(
        config.loginRateLimit.maxAttempts,
        config.loginRateLimit.windowMs,
        config.loginRateLimit.backoffMaxMs,
    );

    function sleep(ms: number): Promise<void> {
        return new Promise((resolve) => setTimeout(resolve, ms));
    }

    /** Best-effort activity record. `record` never throws, so awaiting is safe. */
    function recordAudit(event: Parameters<AuditLog["record"]>[0]): Promise<void> {
        return audit.record(event);
    }

    /** Sign-in refusals and failures: anyone can trigger them, so they are rate-capped in the log. */
    function recordLoginNoise(event: Parameters<AuditLog["record"]>[0]): Promise<void> {
        return audit.record(event, { noisy: true });
    }

    // Shared page options: sign-out form and how the panel is reached.
    const loopbackEnabled = config.proxyOrigins.length === 0 || config.allowLoopback;
    const access = [
        ...config.proxyOrigins.map((origin) => `${new URL(origin).host} (proxy)`),
        loopbackEnabled ? `127.0.0.1:${config.port} (loopback)` : "",
    ]
        .filter(Boolean)
        .join(", ");
    function pageChrome(csrf: string | undefined): { logoutCsrf?: string; access: string; instanceName?: string; timezone?: string } {
        return {
            logoutCsrf: csrf,
            access,
            instanceName: config.instanceName || undefined,
            timezone: config.timeZone || undefined,
        };
    }

    /**
     * Navigation data for the current page: section links plus the stack
     * switcher. Names only, one filesystem read, no Docker call. If the stacks
     * folder cannot be listed, the sidebar still shows the sections.
     */
    async function sidebarNav(section: NavSection, stack?: string): Promise<NavigationOptions> {
        let stacks: string[] = [];
        try {
            stacks = (await listStacks(stacksRoot)).map((entry) => entry.name);
        } catch {
            /* navigation stays usable without the stack list */
        }
        return { stacks, section, stack };
    }

    const { readForm, guardedForm, routeError, sessionEnded } = createRouteGuards({
        maxBodyBytes: config.maxBodyBytes,
        contentLimitBytes: config.maxEditBytes,
        isAllowedOrigin: (request) => isAllowedOrigin(request, config),
        isSessionActive: (id) => sessions.isActive(id),
        pageChrome,
    });

    const updatesRoutes = createUpdatesRoutes({
        stacksRoot,
        provider,
        imageCheck,
        access,
        instanceName: config.instanceName || undefined,
        timezone: config.timeZone || undefined,
        nav: () => sidebarNav("updates"),
        guardedForm,
        sessionEnded,
        isSessionActive: (id) => sessions.isActive(id),
        isShuttingDown: () => shuttingDown,
        isSelfUpdatePending: () => aboutRoutes.isPending(),
        actor: (request) => clientKey(request, config),
        audit: recordAudit,
    });

    const commandHistory = createCommandHistoryStore({ root: stacksRoot });
    const commandRoutes = createCommandRoutes({
        stacksRoot,
        provider,
        inspector,
        actionRunner,
        operations,
        history: commandHistory,
        commandExecEnabled: config.commandExecEnabled,
        commandHistoryEnabled: config.commandHistoryEnabled,
        commandPerCommandTimeoutMs: config.commandPerCommandTimeoutMs,
        commandSequenceTimeoutMs: config.commandSequenceTimeoutMs,
        dockerTimeoutMs: config.dockerTimeoutMs,
        dockerMaxBytes: config.dockerMaxBytes,
        access,
        instanceName: config.instanceName || undefined,
        timezone: config.timeZone || undefined,
        nav: (stack) => sidebarNav("stacks", stack),
        guardedForm,
        sessionEnded,
        isSessionActive: (id) => sessions.isActive(id),
        isShuttingDown: () => shuttingDown,
        isSelfUpdatePending: () => aboutRoutes.isPending(),
        refusePendingDeploy,
        actor: (request) => clientKey(request, config),
        audit: recordAudit,
    });

    /**
     * Reuse the token already in the double-submit cookie so every open sign-in
     * tab shares one form token (ADR 0055). Only a missing or malformed value is
     * replaced, and `issue` says whether the caller must send the cookie.
     */
    function loginCsrfToken(request: Request): { csrf: string; issue: boolean } {
        const existing = parseCookies(request.headers.get("cookie"))[CSRF_COOKIE];
        if (isTokenValue(existing)) return { csrf: existing, issue: false };
        return { csrf: randomToken(), issue: true };
    }

    function loginFailure(request: Request, message: string | null, status: number, retryAfterSec?: number): Response {
        const { csrf, issue } = loginCsrfToken(request);
        const response = htmlResponse(loginPage({ csrf, error: message, instanceName: config.instanceName || undefined }), status);
        if (issue) response.headers.append("Set-Cookie", csrfCookie(csrf, cookieSecureFor(request, config)));
        if (retryAfterSec !== undefined) response.headers.set("Retry-After", String(retryAfterSec));
        return response;
    }

    async function handleLoginGet(request: Request): Promise<Response> {
        const cookies = parseCookies(request.headers.get("cookie"));
        const id = cookies[SESSION_COOKIE];
        if (id && sessions.get(id)) return redirect("/", 302);
        const { csrf, issue } = loginCsrfToken(request);
        const blocked = new URL(request.url).searchParams.get("e") === "blocked";
        const response = htmlResponse(
            loginPage({ csrf, error: blocked ? ORIGIN_BLOCKED_MESSAGE : null, instanceName: config.instanceName || undefined }),
        );
        if (issue) response.headers.append("Set-Cookie", csrfCookie(csrf, cookieSecureFor(request, config)));
        return response;
    }

    async function handleLoginPost(request: Request): Promise<Response> {
        // A blocked Origin (mismatch, or the opaque `null` of an embedded/
        // sandboxed context) is refused, but as a soft POST→GET redirect to the
        // login page with an explanation instead of a bare 403.
        if (!isAllowedOrigin(request, config)) {
            // Name both sides so a misconfigured origin is diagnosable from the log.
            const received = request.headers.get("origin") ?? (request.headers.get("referer") ? "referer only" : "none");
            const access = accessOf(request, config);
            const expected = (access ? expectedOrigin(request, access) : null) ?? "unknown";
            await recordLoginNoise({
                event: "login",
                result: "refused",
                actor: clientKey(request, config),
                detail: `origin blocked: received ${received}, expected ${expected}`,
            });
            return redirect("/login?e=blocked", 303);
        }
        const form = await readForm(request);
        if (form === null) return plain("Payload too large", 413);

        const cookies = parseCookies(request.headers.get("cookie"));
        const cookieToken = cookies[CSRF_COOKIE] ?? "";
        const formToken = form.get("csrf") ?? "";
        if (!cookieToken || !formToken || !safeEqual(cookieToken, formToken)) {
            await recordLoginNoise({ event: "login", result: "refused", actor: clientKey(request, config), detail: "stale form" });
            return loginFailure(request, "The sign-in form expired. Please sign in again.", 403);
        }

        const key = clientKey(request, config);
        // Reserve the attempt synchronously, before any awaited password work,
        // so a burst of concurrent requests cannot all pass the limit before the
        // first failure is recorded. A per-key over-limit attempt is not refused
        // (that would let an attacker lock out the real admin); it is delayed.
        // Only a parallel attempt from the same key is refused, so a source
        // cannot bypass its own delay. The reservation is settled below.
        const verdict = limiter.tryReserve(key);
        if (!verdict.allowed && verdict.reason === "capacity") {
            await recordLoginNoise({ event: "login", result: "refused", actor: key, detail: "too many sources tracked" });
            return loginFailure(
                request,
                "The panel is busy with sign-in attempts from many addresses. Try again later.",
                429,
                verdict.retryAfterSec,
            );
        }
        if (!verdict.allowed) {
            await recordLoginNoise({ event: "login", result: "refused", actor: key, detail: "parallel attempt" });
            return loginFailure(
                request,
                "Another sign-in attempt from your address is still being checked. Try again in a moment.",
                429,
                verdict.retryAfterSec,
            );
        }

        const user = form.get("user") ?? "";
        const password = form.get("password") ?? "";
        let success = false;
        let slotHeld = false;
        try {
            // Wait before taking a global verification slot, so delayed attempts
            // never hold one of the scarce slots while sleeping.
            if (verdict.delayMs > 0) await sleep(verdict.delayMs);
            slotHeld = limiter.acquireSlot();
            if (!slotHeld) {
                await recordLoginNoise({ event: "login", result: "refused", actor: key, detail: "verification capacity reached" });
                return loginFailure(request, "The panel is busy with other sign-in attempts. Try again in a moment.", 429, 1);
            }
            // Verify unconditionally to keep the response time independent of the username.
            const passwordOk = await verifyPassword(config.adminPasswordHash, password);
            success = passwordOk && user === config.adminUser;
            if (!success) {
                // Never log the typed username itself: people regularly type
                // their password into that field by mistake.
                await recordLoginNoise({
                    event: "login",
                    result: "failure",
                    actor: key,
                    username: user === config.adminUser ? "admin account" : "unknown user",
                    detail: verdict.delayMs > 0 ? "over limit, delayed" : undefined,
                });
                return loginFailure(request, "Wrong username or password.", 401);
            }
            await recordAudit({ event: "login", result: "success", actor: key });

            const session = sessions.create(config.adminUser);
            const response = redirect("/", 303);
            response.headers.append(
                "Set-Cookie",
                sessionCookie(session.id, { secure: cookieSecureFor(request, config), maxAgeSec: Math.floor(config.sessionTtlMs / 1000) }),
            );
            return response;
        } finally {
            limiter.settle(key, success, slotHeld);
        }
    }

    async function renderStackList(csrf: string): Promise<Response> {
        // One `compose ls` shared by the stacks table and the container
        // classification, so the home page makes a single discovery call.
        const discovery = await loadProjects(provider);
        const { stacks, dockerNote } = await loadStackStates(stacksRoot, provider, discovery);
        const intro = h`<p class="lead">Stacks in <code>${stacksRoot}</code></p>`;
        let content: SafeHtml;
        if (stacks.length === 0) {
            content = h`<section class="card empty"><h2>No stacks found</h2><p><a href="/new-stack">Create a stack</a>, or add a folder in <code>${stacksRoot}</code> with a <code>compose.yaml</code> and reload this page.</p><p class="muted">Folder names may use lowercase letters, digits, <code>-</code> and <code>_</code>.</p><p class="muted">The panel never takes ownership of your stacks: the Compose files stay where they are, and every stack can still be managed with the <code>docker compose</code> CLI.</p></section>`;
        } else {
            const counts = new Map<string, number>();
            for (const stack of stacks) counts.set(stack.state, (counts.get(stack.state) ?? 0) + 1);
            // One tile per state present, in a fixed order; colors match the badges.
            const tiles = h`${(
                [
                    ["running", "Running"],
                    ["stopped", "Stopped"],
                    ["not-created", "Not deployed"],
                    ["unknown", "Unknown"],
                ] as const
            )
                .filter(([state]) => counts.has(state))
                .map(
                    ([state, label]) =>
                        h`<div class="stat stat-${state}"><span class="stat-value">${counts.get(state)}</span><span class="stat-label">${label}</span></div>`,
                )}`;
            const rows = h`${stacks.map((stack) => {
                const href = `/stacks/${encodeURIComponent(stack.name)}`;
                // The Docker-wide note is shown once above the table, not on every row.
                const rowNote = stack.note && stack.note !== dockerNote ? h`<div class="hint">${stack.note}</div>` : "";
                return h`<tr><td><a href="${href}" class="stack-name">${stack.name}</a>${rowNote}</td><td>${stateBadge(stack.state)}</td><td class="col-optional">${stack.project ? stack.project : h`<span class="muted">—</span>`}</td><td class="col-optional"><code>${stack.composeFile}</code></td></tr>`;
            })}`;
            content = h`<div class="stats" aria-label="Stacks by status">${tiles}</div><div class="table-wrap"><table class="table"><thead><tr><th>Stack</th><th>Status</th><th class="col-optional">Compose project</th><th class="col-optional">File</th></tr></thead><tbody>${rows}</tbody></table></div>`;
        }
        const warning = dockerNote ? note("warn", dockerNote) : "";
        const { containers, note: containerNote } = await loadContainers(
            stacksRoot,
            provider,
            inspector,
            config.hostStacksPathAliases,
            discovery,
        );
        const body = h`<div class="page-head"><h1>Stacks</h1><div class="actions"><a href="/new-site" class="btn">New site</a><a href="/new-stack" class="btn btn-primary">New stack</a></div></div>${intro}${warning}${content}${otherContainersSection(containers, "running", containerNote)}`;
        return htmlResponse(
            documentHtml("Stacks", body, { ...pageChrome(csrf), nav: { stacks: stacks.map((stack) => stack.name), section: "stacks" } }),
        );
    }

    const { renderAudit } = createAuditRoutes({
        audit,
        maxReadLines: config.audit.maxReadLines,
        access,
        instanceName: config.instanceName || undefined,
        timezone: config.timeZone || undefined,
        nav: () => sidebarNav("audit"),
    });

    const { renderAccess } = createAccessRoutes({
        config,
        access,
        instanceName: config.instanceName || undefined,
        timezone: config.timeZone || undefined,
        nav: () => sidebarNav("access"),
        currentAccess: (request) => accessOf(request, config),
    });

    async function renderServer(
        csrf: string,
        request: Request,
        imageReview: ServerImageReview | null = null,
        volumeReview: ServerVolumeReview | null = null,
    ): Promise<Response> {
        // Reuse the same classification as the container views (ADR 0014) so a
        // container is attributed to a stack on the same strict basis.
        const { containers, note: containerNote } = await loadContainers(stacksRoot, provider, inspector, config.hostStacksPathAliases);
        const insights = await loadInsights(inspector, containerNote === null ? containers : null, {
            timeoutMs: config.insightsTimeoutMs,
            maxBytes: config.dockerMaxBytes,
        });
        if (containerNote) insights.notes.unshift(containerNote);
        // Disk usage is only read when explicitly requested, and served from the
        // cache within its TTL so a repeated click does not hit the daemon.
        const params = new URL(request.url).searchParams;
        // The maintenance preview follows the same rule: read only when asked.
        // Both reads run together, so asking for both costs one deadline, not two.
        const [disk, preview, imageCatalog] = await Promise.all([
            params.get("disk") === "1"
                ? diskCache.read(inspector, Date.now(), config.diskUsageTtlMs, {
                      timeoutMs: config.diskUsageTimeoutMs,
                      maxBytes: config.dockerMaxBytes,
                  })
                : null,
            params.get("estimate") === "1" || imageReview !== null || volumeReview !== null ? maintenance.preview() : null,
            readImageBuildCatalog(stacksRoot),
        ]);
        return htmlResponse(
            serverPage({
                csrf,
                access,
                instanceName: config.instanceName || undefined,
                timezone: config.timeZone || undefined,
                insights,
                serverAddresses: collectServerAddresses(),
                imageCatalog,
                disk,
                maintenance: {
                    last: maintenance.last(),
                    imagesLast: maintenance.lastImageRemoval(),
                    volumesLast: maintenance.lastVolumeRemoval(),
                    preview,
                },
                imageReview,
                volumeReview,
                nav: await sidebarNav("server"),
            }),
        );
    }

    /**
     * Start one fixed Docker storage prune (ADR 0040). The command owns the
     * engine and keeps running after the redirect; its outcome is read from the
     * maintenance view on the next Server page load. Nothing is awaited here
     * beyond the synchronous reservation, so a slow prune cannot hold the HTTP
     * connection open.
     */
    async function handleMaintenanceStart(request: Request, session: Session): Promise<Response> {
        const guard = await guardedForm(request, session, { back: "/server" });
        if (!guard.ok) return guard.response;
        const form = guard.form;
        const actor = clientKey(request, config);
        const refuse = async (message: string, status = 409): Promise<never> => {
            await recordAudit({ event: "maintenance", result: "refused", actor, detail: message });
            throw new StackError(`${message} Nothing was run.`, status);
        };
        const scope = form.get("scope") ?? "";
        if (!isMaintenanceScope(scope)) return await refuse("This maintenance action is not available.", 400);
        if (form.get("confirm") !== "1") return await refuse("This maintenance action was not confirmed.", 400);
        if (shuttingDown) return await refuse("The panel is shutting down.", 503);
        if (aboutRoutes.isPending()) return await refuse(SELF_UPDATE_RUNNING, 409);
        const busy = maintenance.isRunning()
            ? "Docker maintenance is already running. Wait for it to finish."
            : "An action or save is still running. Wait for it to finish, then start maintenance.";
        try {
            maintenance.start(scope);
        } catch (error) {
            if (error instanceof MaintenanceDisabledError) return await refuse("The panel is shutting down.", 503);
            if (error instanceof MaintenanceBusyError) return await refuse(busy, 409);
            throw error;
        }
        // The run is not cancelled by a disconnected browser and is never replayed.
        // Land on the card, which shows the running state and follows it.
        return redirect("/server#maintenance", 303);
    }

    /** Whether a run is still going, for the card to reload once it ends. */
    function maintenanceStatus(): Response {
        const imageRemoval = maintenance.lastImageRemoval();
        const volumeRemoval = maintenance.lastVolumeRemoval();
        const build = maintenance.last();
        const running =
            imageRemoval?.status === "running"
                ? imageRemoval
                : volumeRemoval?.status === "running"
                  ? volumeRemoval
                  : build?.status === "running"
                    ? build
                    : null;
        const last = running ?? imageRemoval ?? volumeRemoval ?? build;
        const payload = { status: last?.status ?? "idle", startedAt: last?.startedAt ?? null };
        return new Response(JSON.stringify(payload), {
            headers: { "Content-Type": "application/json; charset=utf-8", ...BASE_HEADERS },
        });
    }

    function selectedImageIds(form: URLSearchParams): { ids: string[] } | { error: string } {
        const raw = form
            .getAll("image")
            .map((value) => value.trim())
            .filter(Boolean);
        const unique = [...new Set(raw)];
        if (unique.length === 0) return { error: "Select at least one image." };
        if (unique.length > IMAGE_REMOVAL_MAX) return { error: `Select at most ${IMAGE_REMOVAL_MAX} images at a time.` };
        if (!unique.every((id) => /^sha256:[0-9a-f]{64}$/.test(id))) return { error: "The image selection is not valid." };
        return { ids: unique };
    }

    /**
     * Revalidate the selected image IDs against a fresh classification and
     * show their concrete references and cumulative size before removal
     * (explicit operational intent, ADR 0064). Nothing is removed here.
     */
    async function handleImageRemovalReview(request: Request, session: Session): Promise<Response> {
        const csrf = session.csrf;
        const guard = await guardedForm(request, session, { back: "/server" });
        if (!guard.ok) return guard.response;
        const form = guard.form;
        const actor = clientKey(request, config);
        const refuse = async (message: string, status = 409): Promise<never> => {
            await recordAudit({ event: "maintenance", result: "refused", actor, action: "images", detail: message });
            throw new StackError(`${message} Nothing was removed.`, status);
        };
        const selection = selectedImageIds(form);
        if ("error" in selection) return await refuse(selection.error, 400);
        const fresh = await maintenance.freshStorage();
        if (!fresh) {
            return await refuse("The current storage state or the declared images could not be read. Inspect local images again.", 409);
        }
        const byId = new Map(fresh.images.images.map((image) => [image.id, image] as const));
        const selected = [];
        for (const id of selection.ids) {
            const entry = byId.get(id);
            if (!entry || entry.id === null || entry.state !== "reclaimable") {
                return await refuse("The image selection is no longer reclaimable. Inspect the current list and choose again.", 409);
            }
            selected.push(entry);
        }
        let bytes: number | null = 0;
        for (const entry of selected) {
            if (entry.uniqueBytes === null) {
                bytes = null;
                break;
            }
            bytes += entry.uniqueBytes;
        }
        const items = selected.map((entry) => ({
            id: entry.id!,
            references: entry.references.length > 0 ? entry.references : ["<none>"],
        }));
        return await renderServer(csrf, request, { items, bytes });
    }

    /**
     * Start an explicit per-image removal after the review confirmation. The
     * selection is revalidated again inside the engine lock before each
     * `docker image rm <id>`; a disconnected browser does not cancel the run.
     */
    async function handleImageRemovalStart(request: Request, session: Session): Promise<Response> {
        const guard = await guardedForm(request, session, { back: "/server" });
        if (!guard.ok) return guard.response;
        const form = guard.form;
        const actor = clientKey(request, config);
        const refuse = async (message: string, status = 409): Promise<never> => {
            await recordAudit({ event: "maintenance", result: "refused", actor, action: "images", detail: message });
            throw new StackError(`${message} Nothing was removed.`, status);
        };
        const selection = selectedImageIds(form);
        if ("error" in selection) return await refuse(selection.error, 400);
        if (form.get("confirm") !== "1") return await refuse("This image removal was not confirmed.", 400);
        if (shuttingDown) return await refuse("The panel is shutting down.", 503);
        if (aboutRoutes.isPending()) return await refuse(SELF_UPDATE_RUNNING, 409);
        const busy = maintenance.isRunning()
            ? "Docker maintenance is already running. Wait for it to finish."
            : "An action or save is still running. Wait for it to finish, then start maintenance.";
        try {
            maintenance.startImageRemoval(selection.ids);
        } catch (error) {
            if (error instanceof ImageRemovalSelectionError) return await refuse(error.message, 400);
            if (error instanceof MaintenanceDisabledError) return await refuse("The panel is shutting down.", 503);
            if (error instanceof MaintenanceBusyError) return await refuse(busy, 409);
            throw error;
        }
        // Removing an image can move or delete a mutable tag's local resolution,
        // so an in-flight or completed image comparison no longer describes it.
        imageCheck.imagesChanged();
        return redirect("/server?estimate=1#maintenance", 303);
    }

    function selectedVolumeNames(form: URLSearchParams): { names: string[] } | { error: string } {
        const raw = form
            .getAll("volume")
            .map((value) => value.trim())
            .filter(Boolean);
        const unique = [...new Set(raw)];
        if (unique.length === 0) return { error: "Select at least one volume." };
        if (unique.length > VOLUME_REMOVAL_MAX) return { error: `Select at most ${VOLUME_REMOVAL_MAX} volumes at a time.` };
        if (!unique.every(isVolumeName)) return { error: "The volume selection is not valid." };
        return { names: unique };
    }

    function selectedVolumeIdentities(form: URLSearchParams): { volumes: VolumeRemovalSelection[] } | { error: string } {
        const raw = form
            .getAll("volume")
            .map((value) => value.trim())
            .filter(Boolean);
        if (raw.length === 0) return { error: "Select at least one volume." };
        if (raw.length > VOLUME_REMOVAL_MAX) return { error: `Select at most ${VOLUME_REMOVAL_MAX} volumes at a time.` };
        const volumes: VolumeRemovalSelection[] = [];
        const seen = new Set<string>();
        for (const value of raw) {
            const first = value.indexOf(VOLUME_IDENTITY_SEPARATOR);
            if (first <= 0 || first !== value.lastIndexOf(VOLUME_IDENTITY_SEPARATOR))
                return { error: "The volume selection is not valid." };
            const name = value.slice(0, first);
            const createdAt = value.slice(first + 1);
            if (!isVolumeName(name) || !isVolumeCreatedAt(createdAt) || seen.has(name))
                return { error: "The volume selection is not valid." };
            seen.add(name);
            volumes.push({ name, createdAt });
        }
        return { volumes };
    }

    /**
     * Revalidate the selected volume names against a fresh listing, read their
     * creation timestamps and show their exact identity and cumulative size
     * before removal. Nothing is removed here.
     */
    async function handleVolumeRemovalReview(request: Request, session: Session): Promise<Response> {
        const csrf = session.csrf;
        const guard = await guardedForm(request, session, { back: "/server", maxBytes: VOLUME_SELECTION_FORM_BYTES });
        if (!guard.ok) return guard.response;
        const form = guard.form;
        const actor = clientKey(request, config);
        const refuse = async (message: string, status = 409): Promise<never> => {
            await recordAudit({ event: "maintenance", result: "refused", actor, action: "volumes", detail: message });
            throw new StackError(`${message} Nothing was removed.`, status);
        };
        const selection = selectedVolumeNames(form);
        if ("error" in selection) return await refuse(selection.error, 400);
        const fresh = await maintenance.freshVolumeStorage();
        if (!fresh) {
            return await refuse("The current volume state could not be read. Inspect volumes again.", 409);
        }
        const byName = new Map(fresh.volumes.volumes.map((volume) => [volume.name, volume] as const));
        const selected = [];
        for (const name of selection.names) {
            const entry = byName.get(name);
            if (!entry || !entry.removable) {
                return await refuse(
                    "The volume selection is no longer unused and removable. Inspect the current list and choose again.",
                    409,
                );
            }
            selected.push(entry);
        }
        const creationTimes = await maintenance.inspectVolumeCreationTimes(selection.names);
        if (!creationTimes) {
            return await refuse("The exact volume identities could not be read. Inspect volumes again.", 409);
        }
        let bytes: number | null = 0;
        for (const entry of selected) {
            if (entry.sizeBytes === null) {
                bytes = null;
                break;
            }
            bytes += entry.sizeBytes;
        }
        const items: ServerVolumeReview["items"] = [];
        for (const entry of selected) {
            const createdAt = creationTimes.get(entry.name);
            if (!createdAt) {
                return await refuse("The exact volume identities could not be read. Inspect volumes again.", 409);
            }
            items.push({ name: entry.name, project: entry.project, createdAt });
        }
        return await renderServer(csrf, request, null, { items, bytes });
    }

    /**
     * Start an explicit per-volume removal after review. Every exact identity
     * is revalidated inside the engine lock before its fixed Docker command.
     */
    async function handleVolumeRemovalStart(request: Request, session: Session): Promise<Response> {
        const guard = await guardedForm(request, session, { back: "/server", maxBytes: VOLUME_SELECTION_FORM_BYTES });
        if (!guard.ok) return guard.response;
        const form = guard.form;
        const actor = clientKey(request, config);
        const refuse = async (message: string, status = 409): Promise<never> => {
            await recordAudit({ event: "maintenance", result: "refused", actor, action: "volumes", detail: message });
            throw new StackError(`${message} Nothing was removed.`, status);
        };
        const selection = selectedVolumeIdentities(form);
        if ("error" in selection) return await refuse(selection.error, 400);
        if (form.get("confirm") !== "1") return await refuse("This volume removal was not confirmed.", 400);
        if (shuttingDown) return await refuse("The panel is shutting down.", 503);
        if (aboutRoutes.isPending()) return await refuse(SELF_UPDATE_RUNNING, 409);
        const busy = maintenance.isRunning()
            ? "Docker maintenance is already running. Wait for it to finish."
            : "An action or save is still running. Wait for it to finish, then start maintenance.";
        try {
            maintenance.startVolumeRemoval(selection.volumes);
        } catch (error) {
            if (error instanceof VolumeRemovalSelectionError) return await refuse(error.message, 400);
            if (error instanceof MaintenanceDisabledError) return await refuse("The panel is shutting down.", 503);
            if (error instanceof MaintenanceBusyError) return await refuse(busy, 409);
            throw error;
        }
        return redirect("/server?estimate=1#maintenance", 303);
    }

    /**
     * Live data for the Server page: the dynamic zones only, rendered by the
     * same view functions as the first render. It never reads `docker system df`
     * and never runs `docker info`; a browser polls it on demand while the page
     * is visible (ADR 0015, ADR 0044). Authenticated, `no-store`.
     */
    async function handleServerStats(memoryTotalBytes: number | null): Promise<Response> {
        const { containers, note: containerNote } = await loadContainers(stacksRoot, provider, inspector, config.hostStacksPathAliases);
        const insights = await loadInsights(inspector, containerNote === null ? containers : null, {
            includeInfo: false,
            timeoutMs: config.insightsTimeoutMs,
            maxBytes: config.dockerMaxBytes,
        });
        if (containerNote) insights.notes.unshift(containerNote);
        const payload = { ...serverLiveView(insights, memoryTotalBytes), notes: insights.notes };
        return new Response(JSON.stringify(payload), {
            headers: { "Content-Type": "application/json; charset=utf-8", ...BASE_HEADERS },
        });
    }

    const { renderContainers, renderContainerDetail, handleContainerLogs } = createContainerRoutes({
        stacksRoot,
        provider,
        inspector,
        access,
        config,
        nav: () => sidebarNav("containers"),
    });

    /**
     * Database explorer card (ADR 0027). Declarative only: the panel builds a
     * link to an external explorer and never contacts it. Nothing is shown
     * without a global explorer URL; an invalid stack declaration is reported
     * as a warning without affecting the rest of the page.
     *
     * A generated site keeps the same declaration in its manifest instead of
     * its generated Compose file (ADR 0059): `null` means "managed site, no
     * link declared", while `undefined` falls back to the Compose extension.
     */
    function databaseExplorerSection(composeSource: string, declared?: DatabaseExplorer | null): SafeHtml {
        if (!config.databaseExplorerUrl) return EMPTY;
        if (declared !== undefined) {
            if (!declared) return EMPTY;
            const url = buildExplorerUrl(config.databaseExplorerUrl, declared.query);
            return databaseSection({ url, label: declared.label, query: declared.query });
        }
        const parsed = parseDatabaseExplorer(composeSource);
        if (!parsed.ok) return databaseSection(null, parsed.error);
        if (!parsed.value) return EMPTY;
        const url = buildExplorerUrl(config.databaseExplorerUrl, parsed.value.query);
        return databaseSection({ url, label: parsed.value.label, query: parsed.value.query });
    }

    /**
     * Domains card (ADR 0030). Reads the attached sites from the helper when
     * the integration is enabled; a helper that cannot be reached leaves a
     * warning inside the card and never fails the page. Query values are only
     * ever reflected through escaped form fields.
     */
    async function domainsCard(
        stackName: string,
        project: string | null,
        csrf: string,
        serviceNames: string[],
        owner: string | null,
        query: URLSearchParams | null,
        confirmDetach: string | null,
    ): Promise<SafeHtml> {
        if (!config.caddyEnabled) return EMPTY;
        const domain = (query?.get("caddyDomain") ?? query?.get("domain") ?? "").slice(0, 253);
        const service = (query?.get("caddyService") ?? query?.get("service") ?? "").slice(0, 64);
        const portText = (query?.get("caddyPort") ?? query?.get("port") ?? "").slice(0, 5);
        const hasInput = ["caddyDomain", "caddyService", "caddyPort", "domain", "service", "port"].some((key) => query?.has(key));
        let preview: { file: string | null; error: string | null } = { file: null, error: null };
        if (hasInput && !owner) {
            preview = previewSiteFile(stackName, serviceNames, domain, service, portText);
        }
        let attached: AttachedDomain[] = [];
        let statusError: string | null = null;
        if (config.caddySocketPath) {
            try {
                const response = await callCaddyHelper(config.caddySocketPath, { action: "status" }, { timeoutMs: config.dockerTimeoutMs });
                if (!response.ok) {
                    statusError = "The domain list could not be read. Nothing was changed.";
                } else if (response.action !== "status") {
                    statusError = "The domain list could not be read. Nothing was changed.";
                } else {
                    attached = response.sites
                        .filter((site) => site.stack === stackName)
                        .map((site) => ({ domain: site.domain, service: site.service, port: site.port }));
                    if (response.unparseable.length > 0) {
                        statusError = "Some managed files could not be read. Inspect them on the host.";
                    }
                }
            } catch {
                statusError = "The Caddy helper did not answer. Check the helper socket on the host.";
            }
        }
        return domainsSection({
            stackName,
            csrf,
            services: serviceNames,
            published: owner ? null : await publishedUpstreams(project ?? stackName),
            owner,
            attached,
            statusError,
            socketReady: config.caddySocketPath !== null,
            preview: { domain, service, port: portText, file: preview.file, error: preview.error, hasInput },
            confirmDetach,
        });
    }

    /**
     * Host ports the running containers of a project publish, each marked
     * eligible when it is exactly what the managed file dials. Offered as
     * suggestions only: attach re-checks under the lock. Null when Docker
     * cannot tell, so the card simply shows no suggestion.
     */
    async function publishedUpstreams(project: string): Promise<PublishedUpstream[] | null> {
        const read = await readPublishedPorts(project, null);
        if (read.kind !== "ok" || (read.running > 0 && read.inspected === 0)) return null;
        const upstreams: PublishedUpstream[] = [];
        for (const { service, binding } of read.ports) {
            if (binding.host === null) continue;
            const split = splitHostBinding(binding.host);
            if (!split) continue;
            upstreams.push({
                service,
                container: binding.container,
                host: binding.host,
                port: split.port,
                eligible: matchesGeneratedUpstream(binding.container, binding.host, split.port),
            });
        }
        const seen = new Set<string>();
        return upstreams
            .filter((entry) => {
                const key = `${entry.service} ${entry.container} ${entry.host}`;
                if (seen.has(key)) return false;
                seen.add(key);
                return true;
            })
            .sort((a, b) => a.service.localeCompare(b.service) || a.port - b.port);
    }

    /** Validate preview input and render the canonical file. No mutation. */
    function previewSiteFile(
        stackName: string,
        serviceNames: string[],
        domain: string,
        service: string,
        portText: string,
    ): { file: string | null; error: string | null } {
        if (!isValidDomain(domain)) {
            return { file: null, error: "This domain is not valid. Use a public domain such as app.example.com." };
        }
        if (!isValidServiceName(service)) return { file: null, error: "This service name is not valid." };
        if (!serviceNames.includes(service)) return { file: null, error: "This service is not part of this stack." };
        const port = Number(portText);
        if (!isValidUpstreamPort(port)) {
            return { file: null, error: "This port is not valid. Use a number between 1 and 65535." };
        }
        if (!isValidStackName(stackName)) return { file: null, error: "This stack name is not valid." };
        return { file: buildSiteFile({ domain: normalizeDomain(domain)!, stack: stackName, service, port }), error: null };
    }

    async function renderStackDetail(
        name: string,
        csrf: string,
        notice?: { kind: NoteKind; text: string },
        statusCode = 200,
        query: URLSearchParams | null = null,
        extras: { confirmDetach?: string | null } = {},
    ): Promise<Response> {
        const stack = await readStackCompose(stacksRoot, name);
        let status: StackDetailStatus;
        try {
            status = await loadStackDetail(stacksRoot, name, provider, { rollout: config.rolloutEnabled, digestDeploy: true });
        } catch (error) {
            if (error instanceof StackError) throw error;
            status = { project: null, state: "unknown", note: "The status could not be read.", services: [] };
        }
        const href = `/stacks/${encodeURIComponent(stack.name)}`;
        const operation = operations.forStack(stack.name);
        const check = imageCheck.forStack(stack.name);
        const owner = managedBy(status.declared);
        const siteCard = await managedSiteCard(stack.name);
        // ADR 0053: the snapshot list pre-fills the restore form. Any value that
        // is not one exact id is ignored rather than reflected.
        const requestedSnapshot = query?.get("snapshot")?.trim().toLowerCase() ?? "";
        const restoreSnapshot = isManagedSiteSnapshotId(requestedSnapshot) ? requestedSnapshot : null;
        const project = status.project ? h`<span>Compose project <code>${status.project}</code></span>` : "";
        const body = h`<p class="crumbs"><a href="/">← All stacks</a></p><div class="page-head"><h1>${stack.name}</h1><span class="row-actions">${status.rolloutDeclared && status.rolloutDeclared.length > 0 ? h`<a href="${href}/rollout" class="btn">Rollout</a>` : ""}<a href="${href}/actions" class="btn">App actions</a><a href="${href}/edit" class="btn">Edit files</a></span></div><p class="meta">${stateBadge(status.state)}<span><code>${stack.filename}</code></span>${project}${healthSummaryBadge(status.services)}${managedByBadge(owner)}</p>${notice ? note(notice.kind, notice.text) : ""}${status.note ? note("warn", status.note) : ""}${operationControls(
            stack.name,
            csrf,
            {
                busy: operation?.status === "running",
                state: status.state,
                updatesReady: Object.keys(status.updates ?? {}),
                recreatePending: status.recreatePending,
                managedBy: owner,
            },
        )}${operationPanel(operation, stack.name)}${managedSiteSection(siteCard, stack.name, csrf, operation?.status === "running", restoreSnapshot)}${servicesSection(
            status.services,
            status.state,
            status.updates,
            { name: stack.name, csrf, busy: operation?.status === "running" },
            status.recreatePending,
            status.rolloutDeclared,
            {
                view: check,
                running: imageCheck.isRunning(),
                // Only a supported stack page offers the check: the route
                // refuses an unknown, ambiguous or undeployed project.
                enabled: status.project !== null && (status.state === "running" || status.state === "stopped"),
                mutationRunning: operation?.status === "running",
            },
            // A valid managed-site manifest keeps its own runtime lifecycle:
            // never offer the ordinary digest-deployment action there.
            siteCard?.manifest ? {} : status.digestDeploy,
            config.commandExecEnabled,
        )}${databaseExplorerSection(
            stack.source,
            // Only a generated site reads the link from its manifest; an
            // opt-in stack keeps declaring it in its own Compose file.
            siteCard?.manifest?.owner === "managed" ? (siteCard.manifest.databaseExplorer ?? null) : undefined,
        )}${await domainsCard(
            stack.name,
            status.project,
            csrf,
            status.services.map((service) => service.name),
            owner,
            query,
            extras.confirmDetach ?? null,
        )}${deploymentSection(status.deployed, status.declared, status.state !== "not-created")}${logsPanel(
            stack.name,
            config.logTailLines,
            config.timeZone,
            status.services.map((service) => service.name),
        )}<section class="card"><details><summary>${stack.filename}</summary><pre class="output">${stack.source}</pre></details></section>`;
        return htmlResponse(
            documentHtml(stack.name, body, {
                ...pageChrome(csrf),
                scripts: ["/app.js"],
                nav: await sidebarNav("stacks", stack.name),
                refreshSeconds: check?.status === "running" ? 5 : undefined,
            }),
            statusCode,
        );
    }

    function decodeName(raw: string): string {
        try {
            return decodeURIComponent(raw);
        } catch {
            throw new StackError("This stack name is not valid.");
        }
    }

    async function renderEdit(
        name: string,
        csrf: string,
        options: {
            error?: { title: string; message: string };
            notice?: { kind: NoteKind; text: string };
            draft?: SaveDraft;
            keepDraft?: boolean;
            status?: number;
        } = {},
    ): Promise<Response> {
        const stack = await readEditableStack(stacksRoot, name, config.maxEditBytes);
        const draft = options.keepDraft === true ? options.draft : undefined;
        // A broken backup folder must not lock the user out of the editor.
        const backups = await listBackups(stacksRoot, name).catch(() => null);
        return htmlResponse(
            editPage({
                name,
                csrf,
                access,
                instanceName: config.instanceName || undefined,
                timezone: config.timeZone || undefined,
                composeFilename: stack.composeFilename,
                // A kept draft keeps the versions it was based on, so a change made
                // on disk meanwhile is still detected as a conflict on the next save.
                composeSource: draft ? draft.composeSource : stack.composeSource,
                composeHash: draft ? draft.baseComposeHash : stack.composeHash,
                envSource: draft ? draft.envSource : stack.envSource,
                envHash: draft ? draft.baseEnvHash : stack.envHash,
                envExists: draft ? draft.baseEnvExists : stack.envExists,
                error: options.error ?? null,
                notice: options.notice,
                backups: backups && {
                    count: backups.length,
                    bytes: backups.reduce((total, entry) => total + entry.size, 0),
                    retain: config.backupRetain,
                },
                nav: await sidebarNav("stacks", name),
            }),
            options.status ?? 200,
        );
    }

    /** Best effort: a save that succeeded stays a success even if pruning fails. */
    async function pruneAfterSave(name: string): Promise<void> {
        try {
            await pruneBackups(stacksRoot, name, config.backupRetain);
        } catch (error) {
            console.error(`Could not prune old backups of ${name}:`, error instanceof Error ? error.message : error);
        }
    }

    async function handleBackupPurge(request: Request, name: string, session: Session): Promise<Response> {
        const csrf = session.csrf;
        const back = `/stacks/${encodeURIComponent(name)}/edit`;
        const guard = await guardedForm(request, session, { back });
        if (!guard.ok) return guard.response;
        // The folder must still be a stack: validates the name before any path use.
        await locateComposeFile(stacksRoot, name);

        try {
            const task = locks.run(name, async () => {
                if (shuttingDown) throw new OperationsDisabledError();
                if (aboutRoutes.isPending()) throw new OperationsDisabledError(SELF_UPDATE_RUNNING);
                return pruneBackups(stacksRoot, name, 0);
            });
            saves.add(task);
            let removed: number;
            try {
                removed = await task;
            } finally {
                saves.delete(task);
            }
            await recordAudit({
                event: "backup-purge",
                result: "success",
                actor: clientKey(request, config),
                stack: name,
                detail: `${removed} removed`,
            });
            return redirect(`${back}?purged=1`, 303);
        } catch (error) {
            if (error instanceof StackBusyError || error instanceof OperationsDisabledError) {
                await recordAudit({
                    event: "backup-purge",
                    result: "refused",
                    actor: clientKey(request, config),
                    stack: name,
                    detail: error.message,
                });
                return renderEdit(name, csrf, { error: { title: "Backups not deleted.", message: error.message }, status: 409 });
            }
            if (error instanceof FileSafetyError) {
                await recordAudit({
                    event: "backup-purge",
                    result: "failure",
                    actor: clientKey(request, config),
                    stack: name,
                    detail: error.message,
                });
                return renderEdit(name, csrf, { error: { title: "Backups not deleted.", message: error.message }, status: 500 });
            }
            throw error;
        }
    }

    async function renderCreate(
        csrf: string,
        draft?: CreateStackRequest,
        error?: string,
        status = 200,
        recipe?: StackRecipe | null,
    ): Promise<Response> {
        const active = recipe ?? null;
        return htmlResponse(
            createStackPage({
                ...pageChrome(csrf),
                csrf,
                root: stacksRoot,
                name: draft?.name ?? active?.name,
                composeSource: draft?.composeSource ?? active?.compose,
                envSource: draft?.envSource ?? active?.env,
                recipes: STACK_RECIPES,
                recipe: active,
                error,
                nav: await sidebarNav("stacks"),
            }),
            status,
        );
    }

    async function handleCreate(request: Request, session: Session): Promise<Response> {
        const csrf = session.csrf;
        const guard = await guardedForm(request, session, { back: "/new-stack", maxBytes: config.maxEditBytes });
        if (!guard.ok) return guard.response;
        const form = guard.form;
        const draft = { name: form.get("name") ?? "", composeSource: form.get("compose") ?? "", envSource: form.get("env") ?? "" };
        const recipe = stackRecipe(form.get("recipe"));
        let validName = false;
        try {
            validateStackName(draft.name);
            validName = true;
            const checkAuthorization = () => {
                if (!sessions.isActive(session.id)) throw new SessionEndedError();
                if (shuttingDown) throw new OperationsDisabledError();
                if (aboutRoutes.isPending()) throw new OperationsDisabledError(SELF_UPDATE_RUNNING);
            };
            const task = locks.run(draft.name, async () => {
                checkAuthorization();
                await createStack(stacksRoot, draft, provider, config.maxEditBytes, { beforeCommit: checkAuthorization });
            });
            saves.add(task);
            try {
                await task;
            } finally {
                saves.delete(task);
            }
            await recordAudit({ event: "create", result: "success", actor: clientKey(request, config), stack: draft.name });
            return redirect(`/stacks/${encodeURIComponent(draft.name)}?created=1`, 303);
        } catch (error) {
            if (error instanceof SessionEndedError) {
                await recordAudit({
                    event: "create",
                    result: "refused",
                    actor: clientKey(request, config),
                    stack: validName ? draft.name : undefined,
                });
                return sessionEnded();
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
                    : "The stack could not be created. Check directory permissions and Docker availability.";
            if (error instanceof StackCreationPartialError)
                console.error("Stack creation cleanup incomplete", { stack: draft.name, stage: error.stage });
            await recordAudit({
                event: "create",
                result: error instanceof StackCreationPartialError ? "partial" : "refused",
                actor: clientKey(request, config),
                stack: validName ? draft.name : undefined,
            });
            return renderCreate(csrf, draft, message, status, recipe);
        }
    }

    async function handleBaseline(request: Request, name: string, session: Session): Promise<Response> {
        const csrf = session.csrf;
        const back = `/stacks/${encodeURIComponent(name)}`;
        const guard = await guardedForm(request, session, { back });
        if (!guard.ok) return guard.response;

        const stackDir = await managedSiteStackDir(name);
        const manifestResult = await readManagedSiteManifest(stackDir);
        if (!manifestResult.ok) {
            await recordAudit({
                event: "deploy",
                result: "refused",
                actor: clientKey(request, config),
                stack: name,
                action: "baseline",
                detail: manifestResult.reason,
            });
            return renderStackDetail(name, csrf, { kind: "error", text: manifestResult.reason }, 409);
        }
        if (await pendingDeployAttempt(stackDir)) {
            const response = await refusePendingDeploy(request, name, csrf, "baseline");
            if (response) return response;
        }
        try {
            if (aboutRoutes.isPending()) throw new OperationsDisabledError(SELF_UPDATE_RUNNING);
            operations.startBaseline({
                stack: name,
                project: manifestResult.manifest.project,
                run: async ({ onOutput, record }) => {
                    if (aboutRoutes.isPending()) throw new OperationsDisabledError(SELF_UPDATE_RUNNING);
                    const currentDir = await managedSiteStackDir(name);
                    const current = await readManagedSiteManifest(currentDir);
                    if (!current.ok) return { refused: current.reason };
                    const refusal = await baselineRefusal(name, current.manifest);
                    if (refusal) return { refused: refusal };
                    const prepare = composerPreparation(current.manifest);
                    const result = await publishManagedSiteBaseline({
                        stackDir: currentDir,
                        manifest: current.manifest,
                        attemptId: randomSuffix(),
                        onOutput,
                        signal: shutdownController.signal,
                        ...(prepare ? { prepare, releaseLimits: MANAGED_SITE_RELEASE_LIMITS } : {}),
                    });
                    switch (result.kind) {
                        case "published":
                            record({ revision: result.releaseId });
                            onOutput(
                                `Baseline ${result.releaseId} is published${result.reused ? " (existing release reused)" : ""}. Start the site when ready.\n`,
                            );
                            return { code: 0, stdout: "", stderr: "", timedOut: false, truncated: false };
                        case "refused":
                            return { refused: result.reason };
                        case "failed":
                            onOutput(`${result.reason}\n`);
                            return { code: 1, stdout: "", stderr: "", timedOut: false, truncated: false };
                        case "unknown":
                            onOutput(`${result.reason}\n`);
                            return { code: -1, stdout: "", stderr: "", timedOut: false, truncated: false, terminationUnconfirmed: true };
                    }
                },
            });
            await recordAudit({
                event: "deploy",
                result: "started",
                actor: clientKey(request, config),
                stack: name,
                action: "baseline",
                detail: `site ${manifestResult.manifest.siteId}, ${manifestResult.manifest.deploy.git.ref}`,
            });
            return redirect(back, 303);
        } catch (error) {
            if (error instanceof StackBusyError || error instanceof OperationsDisabledError) {
                await recordAudit({
                    event: "deploy",
                    result: "refused",
                    actor: clientKey(request, config),
                    stack: name,
                    action: "baseline",
                    detail: error.message,
                });
                return renderStackDetail(name, csrf, { kind: "error", text: `${error.message} Nothing was run.` }, 409);
            }
            throw error;
        }
    }

    /**
     * The one backup execution, shared by the browser button and the timer route
     * (ADR 0051): re-read the manifest, re-check the admission under the stack
     * lock, run the fixed Restic path and record the last good snapshot for a
     * site that declares a trigger. It never starts a second backup path.
     */
    async function executeManagedSiteBackup(input: ManagedSiteExecution): Promise<AppActionOutcome> {
        if (aboutRoutes.isPending()) throw new OperationsDisabledError(SELF_UPDATE_RUNNING);
        const currentDir = await managedSiteStackDir(input.name);
        const current = await readManagedSiteManifest(currentDir);
        if (!current.ok) return { refused: current.reason };
        if (current.manifest.owner !== "managed" || !current.manifest.backup) {
            return { refused: "This site no longer declares a backup block." };
        }
        if (await pendingDeployAttempt(currentDir)) return { refused: MANAGED_SITE_PENDING_MESSAGE };
        const pendingBackup = await readManagedSiteBackupAttempt(currentDir);
        if (pendingBackup.kind !== "none") {
            return {
                refused: "A previous backup attempt has an unconfirmed outcome. Inspect the repository and acknowledge it first.",
            };
        }
        const baseline = await readBaseline(currentDir, current.manifest.siteId);
        const image = current.manifest.runtime.image
            ? { reference: current.manifest.runtime.image, id: await resolveLocalImageId(current.manifest.runtime.image) }
            : null;
        const result = await runManagedSiteBackup(
            {
                stackDir: currentDir,
                manifest: current.manifest,
                attemptId: randomSuffix(),
                releaseId: baseline.ok ? baseline.releaseId : null,
                runtimeImage: image,
                onOutput: input.onOutput,
                signal: shutdownController.signal,
            },
            {
                ...(options.backupDocker ? { docker: options.backupDocker } : {}),
                ...(options.backupCheckCredentials ? { checkCredentials: options.backupCheckCredentials } : {}),
            },
        );
        if (!result.ok) {
            input.onOutput(`Backup did not complete: ${result.reason}\n`);
            return {
                code: result.outcome === "unknown" ? -1 : 1,
                stdout: "",
                stderr: "",
                timedOut: false,
                truncated: false,
            };
        }
        input.onOutput(
            `Snapshot ${result.snapshotId} accepted: ${result.entries} entries, ${result.bytes} bytes${result.sqlBytes !== null ? `, ${result.sqlBytes} SQL bytes` : ""}.\n`,
        );
        if (current.manifest.backup.trigger) {
            await recordBackupTriggerFact(
                currentDir,
                current.manifest.siteId,
                (state) => ({
                    ...state,
                    lastSuccess: { at: new Date().toISOString(), snapshotId: result.snapshotId },
                }),
                input.onOutput,
            );
        }
        return { code: 0, stdout: "", stderr: "", timedOut: false, truncated: false };
    }

    async function handleBackup(request: Request, name: string, session: Session): Promise<Response> {
        const csrf = session.csrf;
        const back = `/stacks/${encodeURIComponent(name)}`;
        const guard = await guardedForm(request, session, { back });
        if (!guard.ok) return guard.response;

        const stackDir = await managedSiteStackDir(name);
        const manifestResult = await readManagedSiteManifest(stackDir);
        if (!manifestResult.ok) return renderStackDetail(name, csrf, { kind: "error", text: manifestResult.reason }, 409);
        if (manifestResult.manifest.owner !== "managed" || !manifestResult.manifest.backup) {
            return renderStackDetail(
                name,
                csrf,
                { kind: "error", text: "This site declares no backup block, so there is nothing to back up." },
                409,
            );
        }
        if (await pendingDeployAttempt(stackDir)) {
            const response = await refusePendingDeploy(request, name, csrf, "backup");
            if (response) return response;
        }
        const marker = await readManagedSiteBackupAttempt(stackDir);
        if (marker.kind !== "none") {
            const text =
                "A previous backup attempt has an unconfirmed outcome. Inspect the repository and acknowledge it before starting another backup.";
            return renderStackDetail(name, csrf, { kind: "error", text }, 409);
        }
        try {
            if (aboutRoutes.isPending()) throw new OperationsDisabledError(SELF_UPDATE_RUNNING);
            operations.startBackup({
                stack: name,
                project: manifestResult.manifest.project,
                run: ({ onOutput }) => executeManagedSiteBackup({ name, manifest: manifestResult.manifest, onOutput }),
            });
            await recordAudit({
                event: "backup",
                result: "started",
                actor: clientKey(request, config),
                stack: name,
                action: "backup",
                detail: `site ${manifestResult.manifest.siteId}, ${manifestResult.manifest.backup.sql ? "files+sql" : "files"}`,
            });
            return redirect(back, 303);
        } catch (error) {
            if (error instanceof StackBusyError || error instanceof OperationsDisabledError) {
                await recordAudit({
                    event: "backup",
                    result: "refused",
                    actor: clientKey(request, config),
                    stack: name,
                    action: "backup",
                    detail: error.message,
                });
                return renderStackDetail(name, csrf, { kind: "error", text: `${error.message} Nothing was run.` }, 409);
            }
            throw error;
        }
    }

    /**
     * Measure one declared retention policy (ADR 0052). The browser action holds
     * the stack lock, runs the pinned Restic dry-run and reports Restic's own
     * keep/remove split. Nothing is deleted and no preview is stored.
     */
    async function handleRetentionPreview(request: Request, name: string, session: Session): Promise<Response> {
        const csrf = session.csrf;
        const back = `/stacks/${encodeURIComponent(name)}`;
        const guard = await guardedForm(request, session, { back });
        if (!guard.ok) return guard.response;

        const stackDir = await managedSiteStackDir(name);
        const manifestResult = await readManagedSiteManifest(stackDir);
        if (!manifestResult.ok) return renderStackDetail(name, csrf, { kind: "error", text: manifestResult.reason }, 409);
        if (manifestResult.manifest.owner !== "managed" || !manifestResult.manifest.backup?.retention) {
            return renderStackDetail(
                name,
                csrf,
                { kind: "error", text: "This site declares no backup.retention policy, so there is no retention to preview." },
                409,
            );
        }
        try {
            if (aboutRoutes.isPending()) throw new OperationsDisabledError(SELF_UPDATE_RUNNING);
            operations.startRetentionPreview({
                stack: name,
                project: manifestResult.manifest.project,
                run: async ({ onOutput }) => {
                    if (aboutRoutes.isPending()) throw new OperationsDisabledError(SELF_UPDATE_RUNNING);
                    const currentDir = await managedSiteStackDir(name);
                    const current = await readManagedSiteManifest(currentDir);
                    if (!current.ok) return { refused: current.reason };
                    if (current.manifest.owner !== "managed" || !current.manifest.backup?.retention) {
                        return { refused: "This site no longer declares a backup.retention policy." };
                    }
                    const credentials = await (options.backupCheckCredentials ?? checkManagedSiteBackupCredentials)(
                        currentDir,
                        current.manifest,
                    );
                    if (!credentials.ok) return { refused: credentials.reason };
                    const pendingBackup = await readManagedSiteBackupAttempt(currentDir);
                    if (pendingBackup.kind !== "none") {
                        return {
                            refused:
                                "A previous backup attempt has an unconfirmed outcome. Inspect the repository and acknowledge it first.",
                        };
                    }
                    const result = await runManagedSiteBackupRetentionPreview(
                        { stackDir: currentDir, manifest: current.manifest, onOutput, signal: shutdownController.signal },
                        options.backupDocker ? { docker: options.backupDocker } : {},
                    );
                    if (!result.ok) {
                        onOutput(`The retention preview did not complete: ${result.reason}\n`);
                        await recordAudit({
                            event: "backup",
                            result: "failed",
                            actor: clientKey(request, config),
                            stack: name,
                            action: "retention-preview",
                        });
                        return { code: 1, stdout: "", stderr: "", timedOut: false, truncated: false };
                    }
                    let facts: ManagedSiteBackupTriggerState | null = null;
                    if (current.manifest.backup.trigger) {
                        try {
                            const read = await readManagedSiteBackupTriggerState(currentDir, current.manifest.siteId);
                            facts = read.kind === "ok" ? read.state : null;
                        } catch {
                            facts = null;
                        }
                    }
                    const protection = managedSiteRetentionProtection(result.remove, {
                        lastSuccess: facts?.lastSuccess?.snapshotId ?? null,
                        lastProof: facts?.lastProof?.snapshotId ?? null,
                    });
                    if (protection.removesLastSuccess) {
                        onOutput(
                            "Warning: this policy would remove the last good backup recorded for the site. Adjust the policy or protect that snapshot before pruning.\n",
                        );
                    }
                    if (protection.removesLastProof) {
                        onOutput("Warning: this policy would remove the last verified restore snapshot. Protect it before pruning.\n");
                    }
                    await recordAudit({
                        event: "backup",
                        result: "success",
                        actor: clientKey(request, config),
                        stack: name,
                        action: "retention-preview",
                        detail: `keep ${String(result.keep.length)}, remove ${String(result.remove.length)}`,
                    });
                    return { code: 0, stdout: "", stderr: "", timedOut: false, truncated: false };
                },
            });
            await recordAudit({
                event: "backup",
                result: "started",
                actor: clientKey(request, config),
                stack: name,
                action: "retention-preview",
                detail: `site ${manifestResult.manifest.siteId}, ${managedSiteBackupRetentionSummary(manifestResult.manifest.backup.retention)}`,
            });
            return redirect(back, 303);
        } catch (error) {
            if (error instanceof StackBusyError || error instanceof OperationsDisabledError) {
                await recordAudit({
                    event: "backup",
                    result: "refused",
                    actor: clientKey(request, config),
                    stack: name,
                    action: "retention-preview",
                    detail: error.message,
                });
                return renderStackDetail(name, csrf, { kind: "error", text: `${error.message} Nothing was run.` }, 409);
            }
            throw error;
        }
    }

    /**
     * Check one backup repository (ADR 0054). The operation holds the stack lock,
     * asks the pinned Restic client for a bounded read-only check and reports its
     * own answer. Nothing is repaired, deleted, unlocked or stored.
     */
    async function handleRepositoryCheck(request: Request, name: string, session: Session): Promise<Response> {
        const csrf = session.csrf;
        const back = `/stacks/${encodeURIComponent(name)}`;
        const guard = await guardedForm(request, session, { back });
        if (!guard.ok) return guard.response;

        const stackDir = await managedSiteStackDir(name);
        const manifestResult = await readManagedSiteManifest(stackDir);
        if (!manifestResult.ok) return renderStackDetail(name, csrf, { kind: "error", text: manifestResult.reason }, 409);
        if (manifestResult.manifest.owner !== "managed" || !manifestResult.manifest.backup) {
            return renderStackDetail(
                name,
                csrf,
                { kind: "error", text: "This site declares no backup block, so there is no repository to check." },
                409,
            );
        }
        try {
            if (aboutRoutes.isPending()) throw new OperationsDisabledError(SELF_UPDATE_RUNNING);
            operations.startRepositoryCheck({
                stack: name,
                project: manifestResult.manifest.project,
                run: async ({ onOutput }) => {
                    if (aboutRoutes.isPending()) throw new OperationsDisabledError(SELF_UPDATE_RUNNING);
                    const currentDir = await managedSiteStackDir(name);
                    const current = await readManagedSiteManifest(currentDir);
                    if (!current.ok) return { refused: current.reason };
                    if (current.manifest.owner !== "managed" || !current.manifest.backup) {
                        return { refused: "This site no longer declares a backup block." };
                    }
                    const credentials = await (options.backupCheckCredentials ?? checkManagedSiteBackupCredentials)(
                        currentDir,
                        current.manifest,
                    );
                    if (!credentials.ok) return { refused: credentials.reason };
                    const pendingBackup = await readManagedSiteBackupAttempt(currentDir);
                    if (pendingBackup.kind !== "none") {
                        return {
                            refused:
                                "A previous backup attempt has an unconfirmed outcome. Inspect the repository and acknowledge it first.",
                        };
                    }
                    onOutput(
                        "Checking the repository with the pinned Restic client: structure and a random 32 MiB data sample. The panel reads only; it cannot repair, delete or unlock.\n",
                    );
                    const result = await runManagedSiteBackupCheck(
                        { stackDir: currentDir, manifest: current.manifest, signal: shutdownController.signal },
                        options.backupDocker ? { docker: options.backupDocker } : {},
                    );
                    if (!result.ok) {
                        onOutput(`The repository check did not complete: ${result.reason}\n`);
                        await recordAudit({
                            event: "backup",
                            result: "failed",
                            actor: clientKey(request, config),
                            stack: name,
                            action: "repository-check",
                        });
                        return { code: 1, stdout: "", stderr: "", timedOut: false, truncated: false };
                    }
                    onOutput(
                        "Restic found no errors in the repository structure and in the random 32 MiB data sample. This is not a full restic check --read-data and does not replace a restore proof from the maintenance host.\n",
                    );
                    await recordAudit({
                        event: "backup",
                        result: "success",
                        actor: clientKey(request, config),
                        stack: name,
                        action: "repository-check",
                        detail: `site ${current.manifest.siteId}, structure and 32 MiB data sample`,
                    });
                    return { code: 0, stdout: "", stderr: "", timedOut: false, truncated: false };
                },
            });
            await recordAudit({
                event: "backup",
                result: "started",
                actor: clientKey(request, config),
                stack: name,
                action: "repository-check",
                detail: `site ${manifestResult.manifest.siteId}`,
            });
            return redirect(back, 303);
        } catch (error) {
            if (error instanceof StackBusyError || error instanceof OperationsDisabledError) {
                await recordAudit({
                    event: "backup",
                    result: "refused",
                    actor: clientKey(request, config),
                    stack: name,
                    action: "repository-check",
                    detail: error.message,
                });
                return renderStackDetail(name, csrf, { kind: "error", text: `${error.message} Nothing was run.` }, 409);
            }
            throw error;
        }
    }

    /**
     * List one site's tagged snapshots for restore selection (ADR 0053). The
     * page is read-only: one bounded Restic inventory call, no deletion, no
     * stored list and no lock, because it changes no state.
     */
    async function renderBackupSnapshots(name: string, csrf: string): Promise<Response> {
        const back = `/stacks/${encodeURIComponent(name)}`;
        const refuse = (message: string, status = 409): Response =>
            htmlResponse(
                messagePage("Snapshots unavailable", message, { href: back, label: "Back to the stack" }, pageChrome(csrf)),
                status,
            );
        const stackDir = await managedSiteStackDir(name);
        const manifestResult = await readManagedSiteManifest(stackDir);
        if (!manifestResult.ok) return refuse(manifestResult.reason);
        const manifest = manifestResult.manifest;
        if (manifest.owner !== "managed" || !manifest.backup) {
            return refuse("This site declares no backup block, so there is no repository to list.");
        }
        if (await pendingDeployAttempt(stackDir)) return refuse(MANAGED_SITE_PENDING_MESSAGE);
        if (aboutRoutes.isPending()) return refuse(SELF_UPDATE_RUNNING);
        if (shuttingDown) return refuse("Compose Panel is shutting down.", 503);
        const credentials = await (options.backupCheckCredentials ?? checkManagedSiteBackupCredentials)(stackDir, manifest);
        if (!credentials.ok) return refuse(credentials.reason);
        const pendingBackup = await readManagedSiteBackupAttempt(stackDir);
        if (pendingBackup.kind !== "none") {
            return refuse(
                "A previous backup attempt has an unconfirmed outcome. Inspect the repository and acknowledge it before listing snapshots.",
            );
        }
        const listed = await runManagedSiteBackupSnapshotList(
            { stackDir, manifest, signal: shutdownController.signal },
            options.backupDocker ? { docker: options.backupDocker } : {},
        );
        if (!listed.ok) return refuse(listed.reason, 502);
        const rows = h`${listed.snapshots.map(
            (snapshot) =>
                h`<tr><td>${snapshot.at}</td><td><code>${snapshot.id}</code></td><td><a class="btn" href="${back}?snapshot=${encodeURIComponent(snapshot.id)}#restore">Choose</a></td></tr>`,
        )}`;
        const table =
            listed.snapshots.length === 0
                ? note("info", "The repository holds no snapshot tagged for this site.")
                : h`<div class="table-wrap"><table class="table"><thead><tr><th>Created</th><th>Snapshot id</th><th>Restore</th></tr></thead><tbody>${rows}</tbody></table></div>`;
        const content = h`<p class="crumbs"><a href="${back}">Back to the stack</a></p><div class="page-head"><h1>Snapshots</h1><span class="row-actions"><a class="btn" href="${back}/backup/snapshots">Refresh</a></span></div><p class="meta"><span>Site <code>${manifest.siteId}</code></span><span>Repository <code>${manifest.backup.repository}</code></span><span>${String(listed.snapshots.length)} snapshot(s)</span></p>${note(
            "info",
            "Read-only list of this site's tagged snapshots, newest first. Nothing is extracted or deleted. Choose one to pre-fill the restore form, then submit that form to verify and restore.",
        )}${table}`;
        return htmlResponse(documentHtml(`Snapshots - ${name}`, content, { ...pageChrome(csrf), nav: await sidebarNav("stacks", name) }));
    }

    /**
     * Verify one exact snapshot and restore it into a private directory, with a
     * disposable database for a SQL snapshot. The live site is never written.
     */
    async function handleRestore(request: Request, name: string, session: Session): Promise<Response> {
        const csrf = session.csrf;
        const back = `/stacks/${encodeURIComponent(name)}`;
        const guard = await guardedForm(request, session, { back });
        if (!guard.ok) return guard.response;
        const form = guard.form;
        const snapshotId = (form.get("snapshot") ?? "").trim().toLowerCase();
        if (!isManagedSiteSnapshotId(snapshotId)) {
            return renderStackDetail(
                name,
                csrf,
                { kind: "error", text: "Select one exact 64-character hexadecimal snapshot id. latest is refused." },
                409,
            );
        }

        const stackDir = await managedSiteStackDir(name);
        const manifestResult = await readManagedSiteManifest(stackDir);
        if (!manifestResult.ok) return renderStackDetail(name, csrf, { kind: "error", text: manifestResult.reason }, 409);
        if (manifestResult.manifest.owner !== "managed" || !manifestResult.manifest.backup) {
            return renderStackDetail(
                name,
                csrf,
                { kind: "error", text: "This site declares no backup block, so there is no repository to restore from." },
                409,
            );
        }
        if (await pendingDeployAttempt(stackDir)) {
            const response = await refusePendingDeploy(request, name, csrf, "restore");
            if (response) return response;
        }
        const marker = await readManagedSiteBackupAttempt(stackDir);
        if (marker.kind !== "none") {
            const text =
                "A previous backup attempt has an unconfirmed outcome. Inspect the repository and acknowledge it before restoring.";
            return renderStackDetail(name, csrf, { kind: "error", text }, 409);
        }
        try {
            if (aboutRoutes.isPending()) throw new OperationsDisabledError(SELF_UPDATE_RUNNING);
            operations.startRestore({
                stack: name,
                project: manifestResult.manifest.project,
                run: async ({ onOutput }) => {
                    if (aboutRoutes.isPending()) throw new OperationsDisabledError(SELF_UPDATE_RUNNING);
                    const currentDir = await managedSiteStackDir(name);
                    const current = await readManagedSiteManifest(currentDir);
                    if (!current.ok) return { refused: current.reason };
                    if (current.manifest.owner !== "managed" || !current.manifest.backup) {
                        return { refused: "This site no longer declares a backup block." };
                    }
                    if (await pendingDeployAttempt(currentDir)) return { refused: MANAGED_SITE_PENDING_MESSAGE };
                    const pendingBackup = await readManagedSiteBackupAttempt(currentDir);
                    if (pendingBackup.kind !== "none") {
                        return {
                            refused:
                                "A previous backup attempt has an unconfirmed outcome. Inspect the repository and acknowledge it first.",
                        };
                    }
                    const result = await runManagedSiteRestore(
                        {
                            stackDir: currentDir,
                            manifest: current.manifest,
                            attemptId: randomSuffix(),
                            snapshotId,
                            onOutput,
                            signal: shutdownController.signal,
                        },
                        {
                            ...(options.restoreDocker ? { docker: options.restoreDocker } : {}),
                            ...(options.backupCheckCredentials ? { checkCredentials: options.backupCheckCredentials } : {}),
                        },
                    );
                    if (!result.ok) {
                        onOutput(`Restore did not complete in phase ${result.phase}: ${result.reason}\n`);
                        return { code: 1, stdout: "", stderr: "", timedOut: false, truncated: false };
                    }
                    onOutput(
                        `Restore verified: ${result.files} files (${result.bytes} bytes) from ${result.snapshotId} in ${result.restoreDir}${result.sql ? `, ${result.sql.tables} table(s) in a disposable ${result.sql.database} database` : ""}. The live site was not modified.\n`,
                    );
                    if (current.manifest.backup.trigger) {
                        await recordBackupTriggerFact(
                            currentDir,
                            current.manifest.siteId,
                            (state) => ({
                                ...state,
                                lastProof: { at: new Date().toISOString(), snapshotId: result.snapshotId },
                            }),
                            onOutput,
                        );
                    }
                    return { code: 0, stdout: "", stderr: "", timedOut: false, truncated: false };
                },
            });
            await recordAudit({
                event: "backup",
                result: "started",
                actor: clientKey(request, config),
                stack: name,
                action: "restore",
                detail: `snapshot ${snapshotId}`,
            });
            return redirect(back, 303);
        } catch (error) {
            if (error instanceof StackBusyError || error instanceof OperationsDisabledError) {
                await recordAudit({
                    event: "backup",
                    result: "refused",
                    actor: clientKey(request, config),
                    stack: name,
                    action: "restore",
                    detail: error.message,
                });
                return renderStackDetail(name, csrf, { kind: "error", text: `${error.message} Nothing was run.` }, 409);
            }
            throw error;
        }
    }

    /** Clear one backup marker after the operator inspected the repository. */
    async function handleBackupAcknowledge(request: Request, name: string, session: Session): Promise<Response> {
        const csrf = session.csrf;
        const back = `/stacks/${encodeURIComponent(name)}`;
        const guard = await guardedForm(request, session, { back });
        if (!guard.ok) return guard.response;
        const form = guard.form;
        const attempted = (form.get("attempt") ?? "").trim();

        const stackDir = await managedSiteStackDir(name);
        const manifestResult = await readManagedSiteManifest(stackDir);
        if (!manifestResult.ok) return renderStackDetail(name, csrf, { kind: "error", text: manifestResult.reason }, 409);
        const release = locks.tryAcquire(name);
        if (!release) {
            throw new StackBusyError("Another action is running for this stack. Wait for it to finish, then acknowledge the backup.");
        }
        try {
            const before = await readManagedSiteBackupAttempt(stackDir);
            if (before.kind === "none") return redirect(back, 303);
            if (before.kind === "pending" && attempted.length > 0 && attempted !== before.attempt.attemptId) {
                throw new StackError("The backup marker changed since this page was rendered. Reload it before acknowledging.", 409);
            }
            await removeManagedSiteBackupAttempt(stackDir);
        } finally {
            release();
        }
        await recordAudit({
            event: "backup",
            result: "acknowledged",
            actor: clientKey(request, config),
            stack: name,
            action: "backup",
            detail: attempted ? `operator cleared attempt ${attempted} after inspection` : "operator cleared an unreadable backup marker",
        });
        return redirect(back, 303);
    }

    /**
     * Explicitly rewrite the generated files from the manifest. Drift is never
     * repaired silently: the operator asks for this action, which replaces
     * every generated artifact with the deterministic rendering.
     */
    async function handleRegenerate(request: Request, name: string, session: Session): Promise<Response> {
        const csrf = session.csrf;
        const back = `/stacks/${encodeURIComponent(name)}`;
        const guard = await guardedForm(request, session, { back });
        if (!guard.ok) return guard.response;

        const stackDir = await managedSiteStackDir(name);
        const manifest = await readManagedSiteManifest(stackDir);
        if (!manifest.ok) {
            return renderStackDetail(name, csrf, { kind: "error", text: manifest.reason }, 409);
        }
        if (manifest.manifest.owner !== "managed") {
            return renderStackDetail(
                name,
                csrf,
                { kind: "error", text: "This stack keeps its own Compose file; there is nothing to regenerate." },
                409,
            );
        }
        if (await pendingDeployAttempt(stackDir)) {
            const response = await refusePendingDeploy(request, name, csrf, "regenerate");
            if (response) return response;
        }
        try {
            const task = locks.run(name, async () => {
                if (shuttingDown) throw new OperationsDisabledError();
                if (aboutRoutes.isPending()) throw new OperationsDisabledError(SELF_UPDATE_RUNNING);
                if (!sessions.isActive(session.id)) throw new SessionEndedError();
                if (await pendingDeployAttempt(stackDir)) throw new StackError(MANAGED_SITE_PENDING_MESSAGE, 409);
                const currentManifest = await readManagedSiteManifest(stackDir);
                if (!currentManifest.ok || currentManifest.manifest.owner !== "managed") {
                    throw new StackError(currentManifest.ok ? "This stack is not a managed site." : currentManifest.reason, 409);
                }
                const rendered = renderManagedSiteArtifacts(stackDir, currentManifest.manifest);
                if (!rendered.ok) throw new StackError(rendered.reason, 409);
                const nextPort = currentManifest.manifest.gateway?.port;
                if (nextPort === undefined) throw new StackError("The managed site has no gateway port.", 409);

                let stackAnchor;
                let generatedAnchor;
                try {
                    stackAnchor = await anchorDir(stackDir, "The stack folder is not a real directory. Nothing was rewritten.");
                    generatedAnchor = await anchorDir(
                        join(stackDir, MANAGED_SITE_PATHS.generated),
                        "The generated folder is a symbolic link or not a folder. Nothing was rewritten.",
                    );
                    const currentCompose = await readFileSafe(join(stackAnchor.path, "compose.yaml"), config.maxEditBytes);
                    if (!currentCompose) throw new StackError("The Compose file is missing. Nothing was rewritten.", 409);
                    const currentPort = generatedGatewayPort(currentCompose.source);
                    const portChanged = currentPort !== nextPort;
                    if (portChanged) {
                        // A port is a shared resource even while this site is
                        // stopped: another manifest may already reserve it.
                        await requireSitePortFree(nextPort, name, manifest.manifest.project);
                        const domains = await readManagedSiteDomains(name);
                        if (domains.kind === "unavailable") {
                            throw new StackError(
                                `${domains.reason} The gateway port cannot be proven detached from a domain, so nothing was rewritten.`,
                                503,
                            );
                        }
                        if (domains.kind === "attached") {
                            const list = domains.sites.map((site) => `${site.domain} (127.0.0.1:${site.port})`).join(", ");
                            throw new StackError(
                                `Detach the domains routed to this site before changing its gateway port: ${list}. Nothing was rewritten.`,
                                409,
                            );
                        }
                    }

                    const directory = await lstat(stackDir);
                    const files: [string, string][] = [
                        ["compose.yaml", rendered.artifacts.compose],
                        [MANAGED_SITE_GATEWAY_CONFIG, rendered.artifacts.gateway],
                        [MANAGED_SITE_OPCACHE_CONFIG, rendered.artifacts.opcache],
                    ];
                    const generatedPrefix = `${MANAGED_SITE_PATHS.generated}/`;
                    for (const [path, content] of files) {
                        const base = path.startsWith(generatedPrefix) ? generatedAnchor.path : stackAnchor.path;
                        const relative = path.startsWith(generatedPrefix) ? path.slice(generatedPrefix.length) : path;
                        const anchored = join(base, relative);
                        let attributes = { mode: 0o644, uid: directory.uid, gid: directory.gid };
                        try {
                            const current = await readFileSafe(anchored, Math.max(config.maxEditBytes, 64 * 1024));
                            if (current) attributes = { mode: current.mode, uid: current.uid, gid: current.gid };
                        } catch (error) {
                            if (error instanceof FileSafetyError) throw new StackError(`${path} cannot be replaced: ${error.message}`, 409);
                            throw error;
                        }
                        await writeFileAtomic(anchored, content, attributes);
                    }
                } catch (error) {
                    if (error instanceof FileSafetyError) throw new StackError(error.message, 409);
                    throw error;
                } finally {
                    await generatedAnchor?.close();
                    await stackAnchor?.close();
                }
            });
            saves.add(task);
            try {
                await task;
            } finally {
                saves.delete(task);
            }
            await recordAudit({
                event: "save",
                result: "success",
                actor: clientKey(request, config),
                stack: name,
                detail: "regenerated the managed site files from compose-panel-site.json",
            });
            return redirect(back, 303);
        } catch (error) {
            if (error instanceof SessionEndedError) return sessionEnded();
            if (error instanceof StackBusyError || error instanceof OperationsDisabledError || error instanceof StackError) {
                await recordAudit({
                    event: "save",
                    result: "refused",
                    actor: clientKey(request, config),
                    stack: name,
                    detail: error.message,
                });
                return renderStackDetail(name, csrf, { kind: "error", text: `${error.message} Nothing was changed.` }, 409);
            }
            throw error;
        }
    }

    async function handleSave(request: Request, name: string, session: Session): Promise<Response> {
        const csrf = session.csrf;
        const back = `/stacks/${encodeURIComponent(name)}/edit`;
        const guard = await guardedForm(request, session, { back, maxBytes: config.maxEditBytes });
        if (!guard.ok) return guard.response;
        const form = guard.form;

        const pendingDeploy = await refusePendingDeploy(request, name, csrf, "save");
        if (pendingDeploy) return pendingDeploy;

        // A generated Compose file is not editable: the manifest is the source
        // of truth and a raw save would be silently reverified as drift later.
        let siteManifest;
        try {
            siteManifest = await readFileSafe(
                join(await managedSiteStackDir(name), MANAGED_SITE_MANIFEST_FILE),
                MANAGED_SITE_MANIFEST_MAX_BYTES,
            );
        } catch {
            await recordAudit({
                event: "save",
                result: "refused",
                actor: clientKey(request, config),
                stack: name,
                detail: "the site manifest cannot be read as a regular file",
            });
            return renderEdit(name, csrf, {
                error: {
                    title: "The site manifest cannot be read.",
                    message:
                        "Inspect compose-panel-site.json on the host. Raw save is refused while a site manifest exists but cannot be used.",
                },
                status: 409,
            });
        }
        if (siteManifest) {
            const parsedSite = parseManagedSiteManifest(siteManifest.source);
            if (!parsedSite.ok || parsedSite.manifest.owner === "managed") {
                await recordAudit({
                    event: "save",
                    result: "refused",
                    actor: clientKey(request, config),
                    stack: name,
                    detail: "the stack carries a site manifest",
                });
                return renderEdit(name, csrf, {
                    error: {
                        title: "This stack has a site manifest.",
                        message: parsedSite.ok
                            ? "Its Compose file and gateway configuration come from compose-panel-site.json. Raw save is refused: edit the manifest on the host, then regenerate or recreate the files."
                            : `The site manifest cannot be used: ${parsedSite.reason} Raw save is refused while it exists; inspect it on the host.`,
                    },
                    status: 409,
                });
            }
        }

        const saveRequest = {
            composeSource: form.get("compose") ?? "",
            envSource: form.get("env") ?? "",
            baseComposeHash: form.get("composeHash") ?? "",
            baseEnvHash: form.get("envHash") ?? "",
            baseEnvExists: form.get("envExists") === "1",
        };

        try {
            const task = locks.run(name, async () => {
                if (shuttingDown) throw new OperationsDisabledError();
                if (aboutRoutes.isPending()) throw new OperationsDisabledError(SELF_UPDATE_RUNNING);
                const saved = await saveEditableStack(stacksRoot, name, saveRequest, provider, config.maxEditBytes, {
                    // Validation awaits a subprocess: re-check right before writing.
                    beforeCommit: () => {
                        if (!sessions.isActive(session.id)) throw new SessionEndedError();
                    },
                });
                // Still under the stack lock, so no other save adds a backup meanwhile.
                if (saved.changed) await pruneAfterSave(name);
                return saved;
            });
            saves.add(task);
            let result: Awaited<typeof task>;
            try {
                result = await task;
            } finally {
                saves.delete(task);
            }
            await recordAudit({
                event: "save",
                result: result.changed ? "success" : "no-change",
                actor: clientKey(request, config),
                stack: name,
            });
            // The effective configuration may now reference other images: a
            // remote verdict recorded before the save can no longer describe it.
            if (result.changed) imageCheck.changed(name);
            return redirect(`/stacks/${encodeURIComponent(name)}?saved=${result.changed ? "1" : "0"}`, 303);
        } catch (error) {
            if (error instanceof StackValidationError) {
                await recordAudit({
                    event: "save",
                    result: "failure",
                    actor: clientKey(request, config),
                    stack: name,
                    detail: "validation failed",
                });
                return renderEdit(name, csrf, {
                    error: { title: "Not saved: the Compose check failed.", message: error.message },
                    draft: saveRequest,
                    keepDraft: true,
                    status: 400,
                });
            }
            if (error instanceof StackConflictError) {
                await recordAudit({ event: "save", result: "conflict", actor: clientKey(request, config), stack: name });
                return renderEdit(name, csrf, {
                    error: {
                        title: "Not saved.",
                        message: `${error.message} The editor now shows the current files: apply your changes again, then save.`,
                    },
                    keepDraft: false,
                    status: 409,
                });
            }
            if (error instanceof StackBusyError || error instanceof OperationsDisabledError) {
                // Keep the draft: nothing was written, the user can retry.
                await recordAudit({
                    event: "save",
                    result: "refused",
                    actor: clientKey(request, config),
                    stack: name,
                    detail: error.message,
                });
                return renderEdit(name, csrf, {
                    error: { title: "Not saved.", message: error.message },
                    draft: saveRequest,
                    keepDraft: true,
                    status: 409,
                });
            }
            if (error instanceof SessionEndedError) {
                await recordAudit({
                    event: "save",
                    result: "refused",
                    actor: clientKey(request, config),
                    stack: name,
                    detail: "session ended",
                });
                return sessionEnded();
            }
            if (error instanceof StackPartialError) {
                await recordAudit({ event: "save", result: "partial", actor: clientKey(request, config), stack: name });
                return renderEdit(name, csrf, {
                    error: { title: "Save incomplete.", message: error.message },
                    draft: saveRequest,
                    keepDraft: true,
                    status: 500,
                });
            }
            if (error instanceof FileSafetyError) {
                await recordAudit({ event: "save", result: "failure", actor: clientKey(request, config), stack: name });
                return renderEdit(name, csrf, {
                    error: { title: "Not saved.", message: error.message },
                    draft: saveRequest,
                    keepDraft: true,
                    status: 500,
                });
            }
            throw error;
        }
    }

    async function handleOperation(request: Request, name: string, session: Session): Promise<Response> {
        const csrf = session.csrf;
        const back = `/stacks/${encodeURIComponent(name)}`;
        const guard = await guardedForm(request, session, { back });
        if (!guard.ok) return guard.response;
        const form = guard.form;

        const action = form.get("action") ?? "";
        if (!isOperationAction(action))
            return renderStackDetail(name, csrf, { kind: "error", text: "Unknown action. Nothing was run." }, 400);

        const pendingDeploy = await refusePendingDeploy(request, name, csrf, action);
        if (pendingDeploy) return pendingDeploy;

        // Scoped operations (ADR 0021, extended by ADR 0041): only `up`,
        // `restart` and `pull` accept a service. Anywhere else the field is
        // refused, never ignored.
        const serviceParam = (form.get("service") ?? "").trim();
        const scopedActions = new Set(["up", "restart", "pull"]);
        if (serviceParam !== "" && !scopedActions.has(action)) {
            return renderStackDetail(
                name,
                csrf,
                { kind: "error", text: "This action does not apply to a single service. Nothing was run." },
                400,
            );
        }
        if (serviceParam !== "" && !isComposeServiceName(serviceParam)) {
            return renderStackDetail(name, csrf, { kind: "error", text: "This service selection is not valid. Nothing was run." }, 400);
        }
        const service = serviceParam === "" ? null : serviceParam;

        // Fail closed: ambiguous or unreachable project identity never runs
        // blind. An undeployed stack can only be created (up / pull-up) or have
        // its images downloaded (pull, which touches no container); destructive
        // actions require a resolved project passed as explicit -p. Resolve a
        // new project's effective name through Compose, check for collisions,
        // then pin that identity explicitly.
        const creates = action === "up" || action === "pull-up" || action === "pull";
        const context = await resolveProjectContext(stacksRoot, name, provider, creates);
        if (context.kind === "invalid") {
            throw new StackError(ENV_NOT_REGULAR, 409);
        }
        if (context.kind === "ambiguous") {
            throw new StackError(
                "The panel cannot tell which Docker Compose project belongs to this stack: several projects match, or the project name is already used by another stack. It will not guess, so nothing was run.",
                409,
            );
        }
        if (context.kind === "unavailable") {
            throw new StackError(
                "Docker did not respond, so the panel could not check which project this stack belongs to. Nothing was run.",
                503,
            );
        }
        if (context.kind === "absent" && !creates) {
            throw new StackError(
                "This stack is not deployed yet, so there is nothing to stop, restart or remove. Use Up or Pull + up to create it.",
                409,
            );
        }
        // Scoped `up` never creates: it applies the Compose file to one
        // service of a deployed stack.
        if (service !== null && action === "up" && context.kind === "absent") {
            throw new StackError(
                "This stack is not deployed yet, so there is no service to update. Use Up without a service to create it.",
                409,
            );
        }
        let resolvedService: string | null = null;
        if (service !== null) {
            const names = await provider.listServices({
                project: context.project ?? undefined,
                composeFile: context.composeFile,
                cwd: context.cwd,
                envFile: context.envFile ?? undefined,
            });
            if (names === null) {
                throw new StackError(
                    "Docker did not respond, so the panel could not check which services this stack defines. Nothing was run.",
                    503,
                );
            }
            if (!names.includes(service)) {
                throw new StackError("This stack defines no such service. Nothing was run.", 409);
            }
            resolvedService = service;
        }
        // Project and service discovery await Docker: re-check before starting anything.
        if (!sessions.isActive(session.id)) {
            await recordAudit({
                event: "operation",
                result: "refused",
                actor: clientKey(request, config),
                stack: name,
                action,
                detail: "session ended",
            });
            return sessionEnded();
        }
        try {
            if (aboutRoutes.isPending()) throw new OperationsDisabledError(SELF_UPDATE_RUNNING);
            operations.start({
                stack: name,
                action,
                target: {
                    project: context.project ?? undefined,
                    composeFile: context.composeFile,
                    cwd: context.cwd,
                    envFile: context.envFile ?? undefined,
                    service: resolvedService ?? undefined,
                },
            });
            await recordAudit({
                event: "operation",
                result: "started",
                actor: clientKey(request, config),
                stack: name,
                action,
                service: resolvedService ?? undefined,
            });
            return redirect(`/stacks/${encodeURIComponent(name)}`, 303);
        } catch (error) {
            if (error instanceof StackBusyError || error instanceof OperationsDisabledError) {
                await recordAudit({
                    event: "operation",
                    result: "refused",
                    actor: clientKey(request, config),
                    stack: name,
                    action,
                    detail: error.message,
                });
                return renderStackDetail(name, csrf, { kind: "error", text: `${error.message} Nothing was run.` }, 409);
            }
            throw error;
        }
    }

    /**
     * Start an explicit remote image check (ADR 0041): does each tracked tag
     * still resolve, in its registry, to the digest Docker recorded for it?
     * Read-only and outbound; it never downloads, never touches a container and
     * never takes the stack lock. The page reads the result on its next render.
     */
    async function handleImageCheck(request: Request, name: string, session: Session): Promise<Response> {
        const csrf = session.csrf;
        const back = `/stacks/${encodeURIComponent(name)}`;
        const guard = await guardedForm(request, session, { back });
        if (!guard.ok) return guard.response;
        // Validates the name and rejects unknown stacks before any Docker call.
        await locateComposeFile(stacksRoot, name);
        const actor = clientKey(request, config);
        const refuse = async (message: string, status = 409): Promise<Response> => {
            await recordAudit({ event: "image-check", result: "refused", actor, stack: name, detail: message });
            return renderStackDetail(name, csrf, { kind: "error", text: `${message} Nothing was checked.` }, status);
        };
        if (shuttingDown) return await refuse("The panel is shutting down.", 503);
        if (aboutRoutes.isPending()) return await refuse(SELF_UPDATE_RUNNING);
        // Only a deployed stack has a verified project to read the effective
        // configuration and the local digests from.
        const context = await resolveProjectContext(stacksRoot, name, provider);
        if (context.kind === "invalid") throw new StackError(ENV_NOT_REGULAR, 409);
        if (context.kind === "ambiguous") {
            return await refuse("The panel cannot tell which Docker Compose project belongs to this stack.");
        }
        if (context.kind === "unavailable") {
            return await refuse("Docker did not respond, so the panel could not check this stack's images.", 503);
        }
        if (context.kind === "absent") {
            return await refuse("This stack is not deployed yet, so there is no project to check. Use Up or Pull + up first.");
        }
        // Discovery awaited Docker: re-check the session before starting anything.
        if (!sessions.isActive(session.id)) {
            await recordAudit({ event: "image-check", result: "refused", actor, stack: name, detail: "session ended" });
            return sessionEnded();
        }
        try {
            await imageCheck.start({
                stack: name,
                target: {
                    project: context.project ?? undefined,
                    composeFile: context.composeFile,
                    cwd: context.cwd,
                    envFile: context.envFile ?? undefined,
                },
            });
        } catch (error) {
            if (error instanceof ImageCheckBusyError || error instanceof ImageCheckRefusedError) {
                return await refuse(error.message);
            }
            if (error instanceof ImageCheckDisabledError) return await refuse("The panel is shutting down.", 503);
            throw error;
        }
        await recordAudit({ event: "image-check", result: "started", actor, stack: name });
        return redirect(back, 303);
    }

    /**
     * Whether the requested port is published by a running container of the
     * service exactly as the managed file will dial it (`reverse_proxy
     * 127.0.0.1:<port>` over TCP). Read-only, through the existing
     * `ContainerInspector` boundary: no new Docker capability. Throws a
     * `StackError` (409/503) when the port cannot be proven eligible.
     */
    async function requireLoopbackPort(project: string, service: string, port: number): Promise<void> {
        const read = await readPublishedPorts(project, service);
        if (read.kind === "no-answer") {
            throw new StackError("Docker did not respond, so the upstream port could not be checked. Nothing was changed.", 503);
        }
        if (read.kind === "bad-answer") {
            throw new StackError("Docker gave an unexpected answer, so the upstream port could not be checked. Nothing was changed.", 503);
        }
        if (read.running === 0) {
            throw new StackError(
                "This service has no running container, so there is no upstream port to check. Start the stack first.",
                409,
            );
        }
        if (read.ports.some(({ binding }) => matchesGeneratedUpstream(binding.container, binding.host, port))) return;
        if (read.inspected === 0) {
            throw new StackError("Docker did not respond, so the upstream port could not be checked. Nothing was changed.", 503);
        }
        throw new StackError("This port is not published on 127.0.0.1 (TCP) by this service. Only such ports can be attached.", 409);
    }

    /**
     * Published port bindings of the running containers of a project,
     * optionally narrowed to one service. Read-only, through the existing
     * `ContainerInspector` boundary; at most 16 containers are inspected.
     */
    async function readPublishedPorts(project: string, service: string | null): Promise<PublishedPortsRead> {
        let summaries;
        try {
            const listed = await inspector.list();
            if (listed.code !== 0 || listed.timedOut) return { kind: "no-answer" };
            summaries = parseContainerLs(listed.stdout);
        } catch {
            return { kind: "bad-answer" };
        }
        const candidates = summaries
            .filter(
                (entry) =>
                    entry.project === project &&
                    entry.service !== null &&
                    (service === null || entry.service === service) &&
                    entry.state.toLowerCase() === "running",
            )
            .slice(0, 16);
        let inspected = 0;
        const ports: { service: string; binding: ContainerPort }[] = [];
        for (const candidate of candidates) {
            let details;
            try {
                const result = await inspector.inspect(candidate.id);
                if (result.code !== 0 || result.timedOut) continue;
                details = parseContainerInspect(result.stdout);
            } catch {
                continue;
            }
            inspected += 1;
            for (const binding of details.ports) ports.push({ service: candidate.service ?? "", binding });
        }
        return { kind: "ok", running: candidates.length, inspected, ports };
    }

    /**
     * Call timeout for attach/detach. Never below the helper's own deadline
     * with its default per-command timeout (135 s, `helperDeadlineMs`) plus
     * slack, so the panel does not give up while the helper is still inside
     * a rollback. A longer helper budget configured on the host only makes
     * the outcome reported as unknown, never as success.
     */
    function caddyMutationTimeoutMs(): number {
        return Math.max(config.operationTimeoutMs, CADDY_MUTATION_MIN_TIMEOUT_MS);
    }

    /** Map a helper refusal code to an honest HTTP status. */
    function helperRefusalStatus(code: string): number {
        switch (code) {
            case "invalid":
                return 400;
            case "conflict":
                return 409;
            case "unavailable":
                return 503;
            default:
                return 500;
        }
    }

    /**
     * Notice text for a helper refusal. Only `invalid` and `conflict` are
     * refusals before any change; every other code already states its own
     * outcome (applied nothing, restored, or unknown), which a blanket
     * "nothing was changed" suffix would contradict.
     */
    function helperRefusalText(outcome: { error: string; code: string }, suffix: string): string {
        return outcome.code === "invalid" || outcome.code === "conflict" ? `${outcome.error} ${suffix}` : outcome.error;
    }

    /**
     * Declared deployment owner (`stack.managed-by`), if Docker can tell.
     * Informational by design (ADR 0025): an unreadable declaration means no
     * owner, never a block. Callers re-check under the per-stack lock where
     * the decision must not move between the check and the mutation.
     */
    async function readStackOwner(name: string): Promise<string | null> {
        try {
            const detail = await loadStackDetail(stacksRoot, name, provider);
            return managedBy(detail.declared);
        } catch {
            return null;
        }
    }

    /**
     * Attach a domain (ADR 0030). Same guards as every mutation (session,
     * Origin, CSRF, per-stack lock, shutdown/self-update refusal, audit), then
     * fail-closed Docker checks resolved under the per-stack lock: the stack
     * must be deployed, the service must belong to its effective config, and
     * the port must be loopback-published by a running container. The helper
     * re-validates the request fields under its own global lock before
     * publishing and reloading.
     */
    async function handleCaddyAttach(request: Request, name: string, session: Session): Promise<Response> {
        const csrf = session.csrf;
        const back = `/stacks/${encodeURIComponent(name)}`;
        if (!config.caddyEnabled || !config.caddySocketPath) throw new StackError("Domain management is not enabled.", 404);
        const guard = await guardedForm(request, session, { back });
        if (!guard.ok) return guard.response;
        const form = guard.form;

        const domain = (form.get("domain") ?? "").trim().slice(0, 253);
        const serviceParam = (form.get("service") ?? "").trim().slice(0, 64);
        const portText = (form.get("port") ?? "").trim().slice(0, 5);
        const prefill = new URLSearchParams({ caddyDomain: domain, caddyService: serviceParam, caddyPort: portText });
        const fail = (text: string, status: number): Promise<Response> =>
            renderStackDetail(name, csrf, { kind: "error", text }, status, prefill);
        const actor = clientKey(request, config);
        if (!isValidDomain(domain)) {
            await recordAudit({ event: "caddy", result: "refused", actor, stack: name, action: "attach", detail: "invalid domain" });
            return fail("This domain is not valid. Nothing was attached.", 400);
        }
        if (!isValidServiceName(serviceParam)) {
            await recordAudit({ event: "caddy", result: "refused", actor, stack: name, action: "attach", detail: "invalid service" });
            return fail("This service name is not valid. Nothing was attached.", 400);
        }
        const port = Number(portText);
        if (!isValidUpstreamPort(port)) {
            await recordAudit({ event: "caddy", result: "refused", actor, stack: name, action: "attach", detail: "invalid port" });
            return fail("This port is not valid. Nothing was attached.", 400);
        }
        try {
            // Joins the shared shutdown drain like saves: a SIGTERM waits for
            // the helper call instead of cutting it mid-reload. Every Docker
            // check below runs inside the per-stack lock: owner, project
            // identity, service membership and the loopback port are
            // re-resolved at mutation time, so a concurrent save or operation
            // cannot render them stale between inspection and the helper call.
            const task = locks.run(name, async () => {
                if (shuttingDown) throw new OperationsDisabledError();
                if (aboutRoutes.isPending()) throw new OperationsDisabledError(SELF_UPDATE_RUNNING);
                if (!sessions.isActive(session.id)) throw new SessionEndedError();
                const innerOwner: string | null = await readStackOwner(name);
                if (innerOwner) {
                    throw new StackError("Routing for this stack is managed externally. Nothing was attached.", 409);
                }
                const innerContext = await resolveProjectContext(stacksRoot, name, provider, false);
                if (innerContext.kind === "invalid") throw new StackError(ENV_NOT_REGULAR, 409);
                if (innerContext.kind === "ambiguous") {
                    throw new StackError(
                        "The panel cannot tell which Docker Compose project belongs to this stack. It will not guess, so nothing was attached.",
                        409,
                    );
                }
                if (innerContext.kind === "unavailable") {
                    throw new StackError("Docker did not respond, so the panel could not check this stack. Nothing was attached.", 503);
                }
                if (innerContext.kind === "absent") {
                    throw new StackError("This stack is not deployed yet. Use Up first, then attach the domain.", 409);
                }
                const innerNames = await provider.listServices({
                    project: innerContext.project ?? undefined,
                    composeFile: innerContext.composeFile,
                    cwd: innerContext.cwd,
                    envFile: innerContext.envFile ?? undefined,
                });
                if (innerNames === null)
                    throw new StackError("Docker did not respond, so the service could not be checked. Nothing was attached.", 503);
                if (!innerNames.includes(serviceParam)) {
                    throw new StackError("This service is not part of this stack. Nothing was attached.", 409);
                }
                await requireLoopbackPort(innerContext.project ?? name, serviceParam, port);
                return callCaddyHelper(
                    config.caddySocketPath!,
                    { action: "attach", domain, stack: name, service: serviceParam, port },
                    { timeoutMs: caddyMutationTimeoutMs() },
                );
            });
            saves.add(task);
            let outcome: Awaited<typeof task>;
            try {
                outcome = await task;
            } finally {
                saves.delete(task);
            }
            if (!outcome.ok) {
                const result =
                    outcome.code === "invalid" || outcome.code === "conflict"
                        ? "refused"
                        : outcome.code === "unknown"
                          ? "unknown"
                          : "failure";
                await recordAudit({
                    event: "caddy",
                    result,
                    actor,
                    stack: name,
                    action: "attach",
                    service: serviceParam,
                    detail: `${normalizeDomain(domain)}: ${outcome.code}`,
                });
                return fail(helperRefusalText(outcome, "Nothing was attached."), helperRefusalStatus(outcome.code));
            }
            await recordAudit({
                event: "caddy",
                result: "success",
                actor,
                stack: name,
                action: "attach",
                service: serviceParam,
                detail: normalizeDomain(domain) ?? domain,
            });
            return redirect(`${back}?attached=1`, 303);
        } catch (error) {
            if (error instanceof CaddyHelperError) {
                await recordAudit({
                    event: "caddy",
                    result: "unknown",
                    actor,
                    stack: name,
                    action: "attach",
                    service: serviceParam,
                    detail: "helper unreachable",
                });
                return fail("The Caddy helper did not answer. Check the helper socket on the host: the outcome is unknown.", 503);
            }
            if (error instanceof StackError) {
                await recordAudit({
                    event: "caddy",
                    result: "refused",
                    actor,
                    stack: name,
                    action: "attach",
                    service: serviceParam,
                    detail: error.message,
                });
                return fail(`${error.message}`, error.status);
            }
            if (error instanceof StackBusyError || error instanceof OperationsDisabledError) {
                await recordAudit({
                    event: "caddy",
                    result: "refused",
                    actor,
                    stack: name,
                    action: "attach",
                    service: serviceParam,
                    detail: error.message,
                });
                return fail(`${error.message} Nothing was attached.`, 409);
            }
            if (error instanceof SessionEndedError) {
                await recordAudit({
                    event: "caddy",
                    result: "refused",
                    actor,
                    stack: name,
                    action: "attach",
                    service: serviceParam,
                    detail: "session ended",
                });
                return sessionEnded();
            }
            throw error;
        }
    }

    /**
     * Detach a domain (ADR 0030). The first POST renders an explicit
     * confirmation (works without JavaScript); the confirmed POST removes the
     * managed file and reloads Caddy through the helper, with rollback on
     * reload failure. The domain must be attached to this stack right now.
     */
    async function handleCaddyDetach(request: Request, name: string, session: Session): Promise<Response> {
        const csrf = session.csrf;
        const back = `/stacks/${encodeURIComponent(name)}`;
        if (!config.caddyEnabled || !config.caddySocketPath) throw new StackError("Domain management is not enabled.", 404);
        const guard = await guardedForm(request, session, { back });
        if (!guard.ok) return guard.response;
        const form = guard.form;

        const rawDomain = (form.get("domain") ?? "").trim().slice(0, 253);
        const domain = normalizeDomain(rawDomain);
        const actor = clientKey(request, config);
        if (!domain || !isValidDomain(domain)) {
            await recordAudit({ event: "caddy", result: "refused", actor, stack: name, action: "detach", detail: "invalid domain" });
            return renderStackDetail(name, csrf, { kind: "error", text: "This domain is not valid. Nothing was detached." }, 400);
        }
        if (form.get("confirm") !== "1") {
            // The confirmation is only offered for a domain attached to this
            // stack right now. The confirmed POST skips this read: the helper
            // re-checks attachment and ownership under its own lock anyway.
            let attached: { domain: string; service: string; port: number }[] = [];
            try {
                const response = await callCaddyHelper(config.caddySocketPath, { action: "status" }, { timeoutMs: config.dockerTimeoutMs });
                if (response.ok && response.action === "status") {
                    attached = response.sites.filter((site) => site.stack === name);
                }
            } catch {
                await recordAudit({
                    event: "caddy",
                    result: "failure",
                    actor,
                    stack: name,
                    action: "detach",
                    detail: `${domain}: helper unreachable`,
                });
                return renderStackDetail(
                    name,
                    csrf,
                    { kind: "error", text: "The Caddy helper did not answer. Check the helper socket on the host. Nothing was detached." },
                    503,
                );
            }
            if (!attached.some((entry) => entry.domain === domain)) {
                await recordAudit({
                    event: "caddy",
                    result: "refused",
                    actor,
                    stack: name,
                    action: "detach",
                    detail: `${domain}: not attached`,
                });
                return renderStackDetail(
                    name,
                    csrf,
                    { kind: "error", text: "This domain is not attached to this stack. Nothing was detached." },
                    409,
                );
            }
            if (await readStackOwner(name)) {
                await recordAudit({
                    event: "caddy",
                    result: "refused",
                    actor,
                    stack: name,
                    action: "detach",
                    detail: `${domain}: managed externally`,
                });
                return renderStackDetail(
                    name,
                    csrf,
                    { kind: "error", text: "Routing for this stack is managed externally. Nothing was detached." },
                    409,
                );
            }
            return renderStackDetail(name, csrf, { kind: "warn", text: `Detach ${domain}? Caddy will reload without it.` }, 200, null, {
                confirmDetach: domain,
            });
        }
        try {
            // Joins the shared shutdown drain like saves and attaches.
            const task = locks.run(name, async () => {
                if (shuttingDown) throw new OperationsDisabledError();
                if (aboutRoutes.isPending()) throw new OperationsDisabledError(SELF_UPDATE_RUNNING);
                if (!sessions.isActive(session.id)) throw new SessionEndedError();
                // Re-checked under the lock: the read-only rule for externally
                // managed stacks must hold at mutation time, not just when the
                // confirmation was rendered.
                if (await readStackOwner(name)) {
                    throw new StackError("Routing for this stack is managed externally. Nothing was detached.", 409);
                }
                return callCaddyHelper(
                    config.caddySocketPath!,
                    { action: "detach", domain, stack: name },
                    { timeoutMs: caddyMutationTimeoutMs() },
                );
            });
            saves.add(task);
            let outcome: Awaited<typeof task>;
            try {
                outcome = await task;
            } finally {
                saves.delete(task);
            }
            if (!outcome.ok) {
                const result =
                    outcome.code === "invalid" || outcome.code === "conflict"
                        ? "refused"
                        : outcome.code === "unknown"
                          ? "unknown"
                          : "failure";
                await recordAudit({ event: "caddy", result, actor, stack: name, action: "detach", detail: `${domain}: ${outcome.code}` });
                return renderStackDetail(
                    name,
                    csrf,
                    { kind: "error", text: helperRefusalText(outcome, "Nothing was detached.") },
                    helperRefusalStatus(outcome.code),
                );
            }
            await recordAudit({ event: "caddy", result: "success", actor, stack: name, action: "detach", detail: domain });
            return redirect(`${back}?detached=1`, 303);
        } catch (error) {
            if (error instanceof StackError) {
                await recordAudit({ event: "caddy", result: "refused", actor, stack: name, action: "detach", detail: error.message });
                return renderStackDetail(name, csrf, { kind: "error", text: error.message }, error.status);
            }
            if (error instanceof CaddyHelperError) {
                await recordAudit({
                    event: "caddy",
                    result: "unknown",
                    actor,
                    stack: name,
                    action: "detach",
                    detail: `${domain}: helper unreachable`,
                });
                return renderStackDetail(
                    name,
                    csrf,
                    {
                        kind: "error",
                        text: "The Caddy helper did not answer. Check the helper socket on the host: the outcome is unknown.",
                    },
                    503,
                );
            }
            if (error instanceof StackBusyError || error instanceof OperationsDisabledError) {
                await recordAudit({ event: "caddy", result: "refused", actor, stack: name, action: "detach", detail: error.message });
                return renderStackDetail(name, csrf, { kind: "error", text: `${error.message} Nothing was detached.` }, 409);
            }
            if (error instanceof SessionEndedError) {
                await recordAudit({ event: "caddy", result: "refused", actor, stack: name, action: "detach", detail: "session ended" });
                return sessionEnded();
            }
            throw error;
        }
    }

    const aboutRoutes = createAboutRoutes({
        access,
        instanceName: config.instanceName || undefined,
        timezone: config.timeZone || undefined,
        nav: () => sidebarNav("about"),
        selfUpdater,
        guardedForm,
        isShuttingDown: () => shuttingDown,
        isSessionActive: (id) => sessions.isActive(id),
        sessionEnded,
        recordAudit,
        actor: (request) => clientKey(request, config),
        activeOperationCount: () => operations.activeCount(),
        activeSaveCount: () => saves.size,
        hasActiveLocks: () => locks.hasActive(),
    });
    const { renderAbout, handleSelfUpdateCheck, handleSelfUpdateStart } = aboutRoutes;

    const newSiteRoutes = createNewSiteRoutes({
        stacksRoot,
        provider,
        inspector,
        config,
        pageChrome,
        nav: () => sidebarNav("stacks"),
        guardedForm,
        locks,
        assertSessionActive: (sessionId) => {
            if (!sessions.isActive(sessionId)) throw new SessionEndedError();
        },
        isSessionEnded: (error) => error instanceof SessionEndedError,
        sessionEnded,
        recordAudit,
        actor: (request) => clientKey(request, config),
        addSave: (task) => {
            saves.add(task);
        },
        removeSave: (task) => {
            saves.delete(task);
        },
        isShuttingDown: () => shuttingDown,
        isUpdatePending: () => aboutRoutes.isPending(),
        updateRunningMessage: SELF_UPDATE_RUNNING,
    });
    const { renderNewSite, handlePreviewSite, handleCreateSite, requireSitePortFree } = newSiteRoutes;

    function operationSnapshot(operation: OperationView): string {
        return JSON.stringify({
            status: operation.status,
            exitCode: operation.exitCode,
            timedOut: operation.timedOut,
            truncated: operation.truncated,
            startedAt: operation.startedAt,
            endedAt: operation.endedAt,
            source: operation.source ?? null,
            output: operation.output,
        });
    }

    function operationDone(operation: OperationView): string {
        return JSON.stringify({
            status: operation.status,
            exitCode: operation.exitCode,
            timedOut: operation.timedOut,
            truncated: operation.truncated,
            startedAt: operation.startedAt,
            endedAt: operation.endedAt,
            source: operation.source ?? null,
        });
    }

    /**
     * Build an SSE response around a subscription. The subscriber limit bounds
     * concurrent streams; heartbeat keeps idle streams alive through proxies;
     * the timeout bounds stream lifetime; a full buffer drops slow readers so
     * one stuck client cannot grow server memory without bound.
     */
    function sseResponse(
        request: Request,
        wire: (send: (frame: string) => void, close: () => void) => () => void,
        guard?: { id: string; isAlive: () => boolean },
    ): Response {
        if (activeSse >= config.sseMaxSubscribers) return plain("Too many subscriptions", 503);
        activeSse += 1;
        let released = false;
        const release = () => {
            if (released) return;
            released = true;
            activeSse -= 1;
        };
        let cleanup = () => {};
        let doClose = () => {};
        let startError: unknown = null;
        let startFailed = false;
        const stream = new ReadableStream<Uint8Array>(
            {
                start(controller) {
                    const encoder = new TextEncoder();
                    let closed = false;
                    const close = () => {
                        if (closed) return;
                        closed = true;
                        if (guard) unregisterStream(guard.id, close);
                        try {
                            cleanup();
                        } catch {
                            /* ignore */
                        }
                        clearInterval(heartbeat);
                        clearTimeout(timeout);
                        release();
                        try {
                            controller.close();
                        } catch {
                            /* already closed */
                        }
                    };
                    doClose = close;
                    const send = (frame: string) => {
                        if (closed) return;
                        // Backpressure: drop a reader that stopped consuming instead of
                        // buffering large log volumes for it indefinitely.
                        if (controller.desiredSize !== null && controller.desiredSize <= 0) {
                            close();
                            return;
                        }
                        try {
                            controller.enqueue(encoder.encode(frame));
                        } catch {
                            close();
                        }
                    };
                    const heartbeat = setInterval(() => {
                        // Expiry check must not itself refresh idle activity, so a
                        // stream cannot keep a session alive past its limits.
                        if (guard && !guard.isAlive()) {
                            close();
                            return;
                        }
                        send(formatSseHeartbeat());
                    }, config.sseHeartbeatMs);
                    const timeout = setTimeout(close, config.sseTimeoutMs);
                    const onAbort = () => close();
                    if (request.signal.aborted) {
                        close();
                        return;
                    }
                    request.signal.addEventListener("abort", onAbort, { once: true });
                    try {
                        if (guard) registerStream(guard.id, close);
                        cleanup = wire(send, close);
                    } catch (error) {
                        // A synchronous subscription refusal (e.g. server shutting
                        // down) must surface as an error status, not an empty 200
                        // stream. start() runs synchronously, so rethrow below.
                        startFailed = true;
                        startError = error;
                        close();
                    }
                },
                cancel() {
                    doClose();
                },
            },
            { highWaterMark: 64 },
        );
        if (startFailed) throw startError;
        return new Response(stream, { headers: sseHeaders() });
    }

    async function handleOperationEvents(name: string, request: Request, sessionId: string): Promise<Response> {
        // Validates the name and rejects unknown stacks before a slot is taken.
        await locateComposeFile(stacksRoot, name);
        // The session may have been revoked while we awaited: re-check
        // synchronously before subscribing so a logout during discovery cannot
        // let the stream register and keep receiving data.
        if (!sessions.isActive(sessionId)) return plain("Unauthorized", 401);
        const guard = { id: sessionId, isAlive: () => sessions.isActive(sessionId) };
        return sseResponse(
            request,
            (send, close) => {
                let sentOutput = "";
                let sentTerminal = false;
                const sub = operations.subscribe(name, (operation) => {
                    const full = operation.output;
                    if (full.length >= sentOutput.length && full.startsWith(sentOutput)) {
                        const delta = full.slice(sentOutput.length);
                        sentOutput = full;
                        if (delta) send(formatSseEvent("output", JSON.stringify({ text: delta })));
                    } else {
                        sentOutput = full;
                        send(formatSseEvent("snapshot", operationSnapshot(operation)));
                        return;
                    }
                    if (operation.status !== "running" && !sentTerminal) {
                        sentTerminal = true;
                        send(formatSseEvent("done", operationDone(operation)));
                        close();
                    }
                });
                sentOutput = sub.snapshot?.output ?? "";
                if (sub.snapshot) send(formatSseEvent("snapshot", operationSnapshot(sub.snapshot)));
                else send(formatSseEvent("snapshot", JSON.stringify({ status: "none" })));
                return sub.unsubscribe;
            },
            guard,
        );
    }

    async function handleLogsEvents(name: string, request: Request, sessionId: string): Promise<Response> {
        // Same fail-closed context as mutations: a follow without a verified
        // project could attach to the wrong one. An undeployed stack simply
        // yields an empty/ended stream.
        const context = await resolveProjectContext(stacksRoot, name, provider);
        if (context.kind === "invalid") {
            throw new StackError(ENV_NOT_REGULAR, 409);
        }
        if (context.kind === "ambiguous") {
            throw new StackError("Several Docker Compose projects match this stack. The panel will not guess which logs to follow.", 409);
        }
        if (context.kind === "unavailable") {
            throw new StackError("Docker did not respond, so the panel could not check which project's logs to follow.", 503);
        }
        if (shuttingDown) throw new StackError("The panel is shutting down and no longer starts log streams.", 503);
        const query = new URL(request.url).searchParams;
        // Re-check the session after the awaited discovery, before subscribing.
        if (!sessions.isActive(sessionId)) return plain("Unauthorized", 401);
        const guard = { id: sessionId, isAlive: () => sessions.isActive(sessionId) };
        if (context.kind === "absent") {
            return sseResponse(
                request,
                (send, close) => {
                    send(formatSseEvent("replay", JSON.stringify({ text: "", truncated: false })));
                    send(formatSseEvent("end", "This stack is not deployed yet, so there are no logs."));
                    close();
                    return () => {};
                },
                guard,
            );
        }
        const selection = await resolveLogSelection(
            {
                project: context.project ?? undefined,
                composeFile: context.composeFile,
                cwd: context.cwd,
                envFile: context.envFile ?? undefined,
            },
            query.get("service"),
            query.get("tail"),
        );
        // The selection awaits Docker too: re-check before subscribing.
        if (!sessions.isActive(sessionId)) return plain("Unauthorized", 401);
        const target = {
            project: context.project ?? undefined,
            composeFile: context.composeFile,
            cwd: context.cwd,
            envFile: context.envFile ?? undefined,
            service: selection.service ?? undefined,
            tailLines: selection.tailLines,
        };
        return sseResponse(
            request,
            (send, close) => {
                const sub = logs.subscribe(
                    name,
                    target,
                    (chunk) => send(formatSseEvent("chunk", JSON.stringify({ text: chunk }))),
                    (reason) => {
                        send(
                            formatSseEvent(
                                "end",
                                reason === "timeout"
                                    ? `Stopped following after ${Math.round(config.logTimeoutMs / 60000)} minutes (time limit). Click Follow logs to continue.`
                                    : "The log stream ended, usually because the containers stopped.",
                            ),
                        );
                        close();
                    },
                );
                send(formatSseEvent("replay", JSON.stringify({ text: sub.replay.text, truncated: sub.replay.truncated })));
                return sub.unsubscribe;
            },
            guard,
        );
    }

    /**
     * Validate `?service=` against the effective config and `?tail=` against
     * the allow-list (ADR 0020). A refused selection throws before any `logs`
     * subprocess is spawned; the discovery call itself is expected.
     */
    async function resolveLogSelection(
        base: { project?: string; composeFile: string; cwd: string; envFile?: string },
        serviceParam: string | null,
        tailParam: string | null,
    ): Promise<{ service: string | null; tailLines: number }> {
        let service: string | null = null;
        const raw = (serviceParam ?? "").trim();
        if (raw !== "") {
            if (!isComposeServiceName(raw)) {
                throw new StackError("This service selection is not valid. Nothing was started.", 400);
            }
            const names = await provider.listServices(base);
            if (names === null) {
                throw new StackError("Docker did not respond, so the panel could not check which services this stack defines.", 503);
            }
            if (!names.includes(raw)) {
                throw new StackError("This stack defines no such service. Nothing was started.", 409);
            }
            service = raw;
        }
        const tail = tailParam !== null && /^\d+$/.test(tailParam) ? Number(tailParam) : NaN;
        return { service, tailLines: (COMPOSE_LOG_TAIL_OPTIONS as readonly number[]).includes(tail) ? tail : config.logTailLines };
    }

    /**
     * Bounded one-shot log history for the stack page. Same fail-closed project
     * context as the follow, but no subprocess is left running. Returns plain
     * text so the page can show it inline and a browser without JavaScript can
     * open the same URL. Docker stderr is never echoed (logs may hold secrets):
     * failures get a fixed message.
     */
    async function handleLogsSnapshot(name: string, sessionId: string, query: URLSearchParams): Promise<Response> {
        // An unknown or invalid stack name is a plain-text refusal, not an
        // HTML error page: this endpoint always answers `text/plain`.
        let context: Awaited<ReturnType<typeof resolveProjectContext>>;
        try {
            context = await resolveProjectContext(stacksRoot, name, provider);
        } catch (error) {
            if (error instanceof StackError) return plain(error.message, error.status);
            throw error;
        }
        if (context.kind === "invalid") return plain(ENV_NOT_REGULAR, 409);
        if (context.kind === "ambiguous") {
            return plain("Several Docker Compose projects match this stack. The panel will not guess which logs to read.", 409);
        }
        if (context.kind === "unavailable") {
            return plain("Docker did not respond, so the panel could not read this stack's logs.", 503);
        }
        if (context.kind === "absent") return plain("This stack is not deployed yet, so there are no logs.", 200);
        // Re-check the session after the awaited discovery.
        if (!sessions.isActive(sessionId)) return plain("Unauthorized", 401);
        let selection: Awaited<ReturnType<typeof resolveLogSelection>>;
        try {
            selection = await resolveLogSelection(
                {
                    project: context.project ?? undefined,
                    composeFile: context.composeFile,
                    cwd: context.cwd,
                    envFile: context.envFile ?? undefined,
                },
                query.get("service"),
                query.get("tail"),
            );
        } catch (error) {
            if (error instanceof StackError) return plain(error.message, error.status);
            throw error;
        }
        // The selection awaits Docker too: re-check before reading.
        if (!sessions.isActive(sessionId)) return plain("Unauthorized", 401);
        const target = {
            project: context.project ?? undefined,
            composeFile: context.composeFile,
            cwd: context.cwd,
            envFile: context.envFile ?? undefined,
            service: selection.service ?? undefined,
            tailLines: selection.tailLines,
            timeoutMs: config.dockerTimeoutMs,
            maxBytes: config.logMaxBytes,
        };
        let result: Awaited<ReturnType<ComposeProvider["readLogs"]>>;
        try {
            result = await provider.readLogs(target);
        } catch {
            return plain("Docker could not read these logs. Reload the page to try again.", 502);
        }
        if (result.timedOut) return plain("Docker did not respond in time. Reload the page to try again.", 504);
        if (result.code !== 0)
            return plain("Docker could not read these logs. The stack or its containers may have changed; reload the page.", 502);
        const text = stripAnsi(result.stdout).replace(/\s+$/, "");
        if (!text) return plain("No recent logs for this stack.", 200);
        return plain(result.truncated ? `${text}\n\n[Output shortened: only the most recent part is kept.]` : text, 200);
    }

    const TOOLBOX_OFFLINE = "Docker did not respond, so the panel could not check this source.";

    interface ToolboxRuntime {
        imageId: string;
        workdir: string | null;
    }

    /** Minimal, fixed projection of one container: image ID and working dir. */
    async function containerRuntime(id: string): Promise<ToolboxRuntime | null> {
        let result: Awaited<ReturnType<ContainerInspector["inspect"]>>;
        try {
            result = await inspector.inspect(id);
        } catch {
            return null;
        }
        if (result.code !== 0 || result.timedOut || result.truncated) return null;
        try {
            const rows = JSON.parse(result.stdout) as unknown;
            const row = Array.isArray(rows) ? (rows[0] as Record<string, unknown>) : null;
            const imageId = row && typeof row["Image"] === "string" ? row["Image"] : null;
            if (!imageId) return null;
            const config =
                row && typeof row["Config"] === "object" && row["Config"] !== null ? (row["Config"] as Record<string, unknown>) : null;
            const configured = config ? config["WorkingDir"] : undefined;
            const workdir = typeof configured === "string" && configured !== "" ? configured : null;
            return { imageId, workdir };
        } catch {
            return null;
        }
    }

    function toolboxLimits(): { maxActions: number; maxTimeoutMs: number } {
        return { maxActions: config.toolboxMaxActions, maxTimeoutMs: config.toolboxMaxTimeoutMs };
    }

    function toolboxManifestPath(source: ToolboxSource, runtime: ToolboxRuntime): string {
        return posix.join(source.workdir ?? runtime.workdir ?? "/", source.manifestFile);
    }

    function toolboxFileFailure(kind: "too-large" | "not-file" | "error", filename: string): string {
        if (kind === "too-large") return `The ${filename} is larger than the panel reads.`;
        if (kind === "not-file") return `The ${filename} is not a regular file (a directory or symbolic link is refused).`;
        return `The panel could not read the ${filename} from the container.`;
    }

    /** One source's catalog, or the reason it cannot be used right now. */
    async function discoverToolboxSource(source: ToolboxSource, context: ProjectContext): Promise<ToolboxSourceView> {
        const base = { id: source.id, service: source.service, runner: source.runner, workdir: source.workdir, user: source.user };
        const off = (unavailable: string): ToolboxSourceView => ({ ...base, revision: null, actions: [], unavailable });
        if (context.kind === "invalid") return off(ENV_NOT_REGULAR);
        if (context.kind === "ambiguous") return off("Several Docker Compose projects match this stack, so the panel will not choose one.");
        if (context.kind === "unavailable") return off(TOOLBOX_OFFLINE);
        if (context.kind === "absent") return off("This stack is not deployed yet, so there is no container to run actions in.");
        const ids = await provider.runningContainerIds({
            project: context.project!,
            composeFile: context.composeFile,
            cwd: context.cwd,
            service: source.service,
            envFile: context.envFile ?? undefined,
        });
        if (ids === null) return off(TOOLBOX_OFFLINE);
        if (ids.length === 0) return off(`Service "${source.service}" is not running, so its actions are unavailable.`);
        if (ids.length > 1) return off(`Service "${source.service}" has several running containers; the toolbox needs exactly one.`);
        const id = ids[0]!;
        const runtime = await containerRuntime(id);
        if (!runtime) return off("The panel could not read this container's details from Docker.");
        const file = await actionRunner.readFile(id, toolboxManifestPath(source, runtime), {
            timeoutMs: config.dockerTimeoutMs,
            maxBytes: config.toolboxMaxManifestBytes,
        });
        if (file.kind !== "ok") return off(toolboxFileFailure(file.kind, source.manifestFile));
        const catalog = buildCatalog(source, file.content, { containerId: id, imageId: runtime.imageId }, toolboxLimits());
        if (!catalog.ok) return off(catalog.error);
        return { ...base, revision: catalog.value.revision, actions: catalog.value.actions, unavailable: null };
    }

    async function renderToolbox(
        name: string,
        csrf: string,
        options: { notice?: { kind: NoteKind; text: string }; error?: { title: string; message: string }; status?: number } = {},
    ): Promise<Response> {
        const stack = await readStackCompose(stacksRoot, name);
        const parsed = parseToolboxSources(stack.source);
        if (!parsed.ok) throw new StackError(`${parsed.error} Fix the x-compose-panel section of ${stack.filename}.`, 400);
        const context = await resolveProjectContext(stacksRoot, name, provider);
        const sources: ToolboxSourceView[] = await Promise.all(parsed.value.map((source) => discoverToolboxSource(source, context)));
        return htmlResponse(
            toolboxPage({
                csrf,
                access,
                instanceName: config.instanceName || undefined,
                timezone: config.timeZone || undefined,
                stack: name,
                sources,
                operation: operations.forStack(name),
                notice: options.notice,
                error: options.error,
                nav: await sidebarNav("stacks", name),
            }),
            options.status ?? 200,
        );
    }

    type ToolboxPrepare =
        | { kind: "ok"; containerId: string; imageId: string; manifestWorkdir: string; action: ToolboxAction; revision: string }
        | { kind: "refused"; message: string };

    /**
     * Resolve the pinned container, re-read the manifest and revalidate the
     * revision. Called once for a friendly pre-check and again inside the
     * operation, under the per-stack lock (ADR 0026).
     */
    async function prepareToolboxAction(
        source: ToolboxSource,
        context: ProjectContext,
        actionName: string,
        expectedRevision: string,
    ): Promise<ToolboxPrepare> {
        if (context.kind !== "resolved")
            return { kind: "refused", message: "This stack is not deployed with a single Compose project, so no action can run." };
        const ids = await provider.runningContainerIds({
            project: context.project!,
            composeFile: context.composeFile,
            cwd: context.cwd,
            service: source.service,
            envFile: context.envFile ?? undefined,
        });
        if (ids === null) return { kind: "refused", message: TOOLBOX_OFFLINE };
        if (ids.length === 0) return { kind: "refused", message: `Service "${source.service}" is not running.` };
        if (ids.length > 1)
            return {
                kind: "refused",
                message: `Service "${source.service}" has several running containers; the toolbox needs exactly one.`,
            };
        const id = ids[0]!;
        const runtime = await containerRuntime(id);
        if (!runtime) return { kind: "refused", message: "The panel could not read this container's details from Docker." };
        const manifestWorkdir = source.workdir ?? runtime.workdir ?? "/";
        const file = await actionRunner.readFile(id, posix.join(manifestWorkdir, source.manifestFile), {
            timeoutMs: config.dockerTimeoutMs,
            maxBytes: config.toolboxMaxManifestBytes,
        });
        if (file.kind !== "ok") return { kind: "refused", message: toolboxFileFailure(file.kind, source.manifestFile) };
        const catalog = buildCatalog(source, file.content, { containerId: id, imageId: runtime.imageId }, toolboxLimits());
        if (!catalog.ok) return { kind: "refused", message: catalog.error };
        const found = catalog.value.actions.find((action) => action.name === actionName);
        if (!found) return { kind: "refused", message: `This source does not declare the action "${actionName}".` };
        if (catalog.value.revision !== expectedRevision) {
            return { kind: "refused", message: "The action definition changed since this page was loaded. Reload the page and try again." };
        }
        return { kind: "ok", containerId: id, imageId: runtime.imageId, manifestWorkdir, action: found, revision: catalog.value.revision };
    }

    /**
     * Full revalidation under the lock: the Compose declaration, the project
     * context and the catalog are all re-read, so a save or a redeploy during
     * the awaited Docker calls cannot make the action run with a stale source
     * (ADR 0026). The project reserved by the caller is rechecked too.
     */
    async function revalidateToolboxAction(
        name: string,
        sourceId: string,
        actionName: string,
        expectedRevision: string,
        expectedProject: string | undefined,
    ): Promise<ToolboxPrepare> {
        let stack: Awaited<ReturnType<typeof readStackCompose>>;
        try {
            stack = await readStackCompose(stacksRoot, name);
        } catch {
            return { kind: "refused", message: "This stack could no longer be read." };
        }
        const parsed = parseToolboxSources(stack.source);
        if (!parsed.ok) return { kind: "refused", message: parsed.error };
        const source = parsed.value.find((entry) => entry.id === sourceId);
        if (!source) return { kind: "refused", message: "This action's source is no longer declared by this stack." };
        const context = await resolveProjectContext(stacksRoot, name, provider);
        if (context.kind !== "resolved") return { kind: "refused", message: "This stack's Compose project can no longer be resolved." };
        if (expectedProject !== undefined && context.project !== expectedProject) {
            return { kind: "refused", message: "This stack now belongs to another Compose project." };
        }
        return prepareToolboxAction(source, context, actionName, expectedRevision);
    }

    async function handleToolboxAction(request: Request, name: string, session: Session): Promise<Response> {
        const csrf = session.csrf;
        const back = `/stacks/${encodeURIComponent(name)}/actions`;
        const guard = await guardedForm(request, session, { back });
        if (!guard.ok) return guard.response;
        const form = guard.form;

        const pendingDeploy = await refusePendingDeploy(request, name, csrf, "action");
        if (pendingDeploy) return pendingDeploy;

        const sourceId = (form.get("source") ?? "").trim();
        const actionName = (form.get("action") ?? "").trim();
        const revision = (form.get("revision") ?? "").trim();

        const stack = await readStackCompose(stacksRoot, name);
        const parsed = parseToolboxSources(stack.source);
        if (!parsed.ok) throw new StackError(parsed.error, 400);
        const source = parsed.value.find((entry) => entry.id === sourceId) ?? null;
        if (!source) throw new StackError("This action's source is not declared by this stack. Nothing was run.", 404);
        if (!isActionName(actionName)) throw new StackError("This action name is not valid. Nothing was run.", 400);
        // The revision is always sent by the rendered page; a request without a
        // valid one cannot have come from a current page, so it is refused.
        if (!/^[0-9a-f]{64}$/.test(revision)) {
            return renderToolbox(name, csrf, {
                error: { title: "Nothing was run.", message: "This page is out of date. Reload the page and try again. Nothing was run." },
                status: 409,
            });
        }

        const context = await resolveProjectContext(stacksRoot, name, provider);
        if (context.kind === "invalid") throw new StackError(ENV_NOT_REGULAR, 409);
        if (context.kind === "ambiguous")
            throw new StackError("The panel cannot tell which Docker Compose project belongs to this stack. Nothing was run.", 409);
        if (context.kind === "unavailable")
            throw new StackError("Docker did not respond, so the panel could not check this stack. Nothing was run.", 503);
        if (context.kind === "absent") throw new StackError("This stack is not deployed yet, so there is nothing to run actions in.", 409);

        // A friendly pre-check without the lock; the authoritative revalidation
        // runs again inside the operation, under the per-stack lock.
        const prepared = await prepareToolboxAction(source, context, actionName, revision);
        if (prepared.kind === "refused") {
            await recordAudit({
                event: "toolbox",
                result: "refused",
                actor: clientKey(request, config),
                stack: name,
                action: actionName,
                detail: prepared.message,
            });
            return renderToolbox(name, csrf, { error: { title: "Nothing was run.", message: prepared.message }, status: 409 });
        }

        if (!sessions.isActive(session.id)) {
            await recordAudit({
                event: "toolbox",
                result: "refused",
                actor: clientKey(request, config),
                stack: name,
                action: actionName,
                detail: "session ended",
            });
            return sessionEnded();
        }
        try {
            if (aboutRoutes.isPending()) throw new OperationsDisabledError(SELF_UPDATE_RUNNING);
            operations.startApp({
                stack: name,
                source: source.id,
                script: actionName,
                label: prepared.action.label,
                project: context.project ?? undefined,
                run: async ({ onOutput, record }) => {
                    // Same critical section as the lock: re-read the Compose
                    // declaration, re-resolve the context, re-read the manifest,
                    // revalidate the revision, then exec.
                    const check = await revalidateToolboxAction(name, source.id, actionName, revision, context.project ?? undefined);
                    if (check.kind === "refused") return { refused: `${check.message} Nothing was run.` };
                    record({ containerId: check.containerId, imageId: check.imageId, revision: check.revision });
                    return actionRunner.exec({
                        id: check.containerId,
                        argv: actionArgv(source.runner, check.action),
                        user: source.user,
                        workdir: source.workdir,
                        timeoutMs: check.action.timeoutMs ?? config.operationTimeoutMs,
                        maxBytes: config.dockerMaxBytes,
                        onOutput,
                    });
                },
            });
            await recordAudit({
                event: "toolbox",
                result: "started",
                actor: clientKey(request, config),
                stack: name,
                action: actionName,
                detail: `source ${source.id}`,
            });
            return redirect(back, 303);
        } catch (error) {
            if (error instanceof StackBusyError || error instanceof OperationsDisabledError) {
                await recordAudit({
                    event: "toolbox",
                    result: "refused",
                    actor: clientKey(request, config),
                    stack: name,
                    action: actionName,
                    detail: error.message,
                });
                return renderToolbox(name, csrf, {
                    error: { title: "Nothing was run.", message: `${error.message} Nothing was run.` },
                    status: 409,
                });
            }
            throw error;
        }
    }

    const managedSiteProbe = createManagedSiteProbe();
    type ManagedSiteManifestGate =
        { kind: "absent" } | { kind: "invalid"; reason: string } | { kind: "valid"; manifest: ManagedSiteManifest };
    /**
     * One reading of the per-stack opt-in for every managed-site decision:
     * absent means the stack is ordinary and no internal managed-site file may
     * be interpreted; a present but invalid manifest is refused; a valid one
     * enables the existing guards.
     */
    async function readManagedSiteManifestGate(stackDir: string): Promise<ManagedSiteManifestGate> {
        try {
            const file = await readFileSafe(join(stackDir, MANAGED_SITE_MANIFEST_FILE), MANAGED_SITE_MANIFEST_MAX_BYTES);
            if (!file) return { kind: "absent" };
            const parsed = parseManagedSiteManifest(file.source);
            return parsed.ok ? { kind: "valid", manifest: parsed.manifest } : { kind: "invalid", reason: parsed.reason };
        } catch (error) {
            if (error instanceof FileSafetyError) return { kind: "invalid", reason: error.message };
            return { kind: "invalid", reason: "The site manifest could not be read." };
        }
    }
    async function readManagedSiteManifest(stackDir: string): Promise<ManagedSiteManifestResult> {
        const gate = await readManagedSiteManifestGate(stackDir);
        if (gate.kind === "valid") return { ok: true, manifest: gate.manifest };
        if (gate.kind === "absent") return { ok: false, reason: "This stack has no compose-panel-site.json site manifest." };
        return { ok: false, reason: gate.reason };
    }

    async function managedSiteStackDir(name: string): Promise<string> {
        return dirname((await locateComposeFile(stacksRoot, name)).path);
    }

    /**
     * Re-render the generated files from the manifest and compare them with
     * what is on disk. Any difference is drift: a managed mutation is refused
     * and the affected file is named. `null` means "not a managed site" or
     * "generated files still match".
     */
    async function managedSiteDriftReason(stackDir: string): Promise<string | null> {
        let stackAnchor;
        let generatedAnchor;
        try {
            stackAnchor = await anchorDir(stackDir, "The stack folder is not a real directory. Nothing was changed.");
            let source: string;
            try {
                const file = await readFileSafe(join(stackAnchor.path, MANAGED_SITE_MANIFEST_FILE), MANAGED_SITE_MANIFEST_MAX_BYTES);
                if (!file) return null;
                source = file.source;
            } catch {
                return "The site manifest cannot be read as a regular file. The managed site was left unchanged.";
            }
            const parsed = parseManagedSiteManifest(source);
            if (!parsed.ok) return `The site manifest cannot be used: ${parsed.reason}`;
            if (parsed.manifest.owner !== "managed") return null;
            const rendered = renderManagedSiteArtifacts(stackDir, parsed.manifest);
            if (!rendered.ok) return rendered.reason;
            try {
                generatedAnchor = await anchorDir(
                    join(stackDir, MANAGED_SITE_PATHS.generated),
                    "The generated folder is a symbolic link or not a folder. The managed site was left unchanged.",
                );
            } catch {
                return "The generated folder is a symbolic link or not a folder. The managed site was left unchanged.";
            }
            const expected: [string, string][] = [
                ["compose.yaml", rendered.artifacts.compose],
                [MANAGED_SITE_GATEWAY_CONFIG, rendered.artifacts.gateway],
                [MANAGED_SITE_OPCACHE_CONFIG, rendered.artifacts.opcache],
            ];
            const generatedPrefix = `${MANAGED_SITE_PATHS.generated}/`;
            for (const [path, content] of expected) {
                const anchored = path.startsWith(generatedPrefix)
                    ? join(generatedAnchor.path, path.slice(generatedPrefix.length))
                    : join(stackAnchor.path, path);
                let actual;
                try {
                    actual = await readFileSafe(anchored, Math.max(config.maxEditBytes, 64 * 1024));
                } catch {
                    return `The generated file "${path}" cannot be read as a regular file. The managed site was left unchanged.`;
                }
                if (!actual) return `The generated file "${path}" is missing. The managed site was left unchanged.`;
                if (actual.source !== content) {
                    return `The generated file "${path}" does not match compose-panel-site.json. Drift refuses this action; inspect it on the host and regenerate the site files explicitly.`;
                }
            }
            return null;
        } finally {
            await generatedAnchor?.close();
            await stackAnchor?.close();
        }
    }

    /**
     * Baseline eligibility checked under the stack lock. Publishing changes
     * what `runtime/current` resolves to, and the runtime directory is already
     * mounted by any container the operator started early. The site must be
     * stopped, its identity/profile must still match and Docker must confirm
     * the state instead of guessing.
     */
    async function baselineRefusal(name: string, manifest: ManagedSiteManifest): Promise<string | null> {
        const context = await resolveProjectContext(stacksRoot, name, provider);
        if (context.kind === "invalid") return "The stack environment file cannot be read safely.";
        if (context.kind === "ambiguous") return "The Compose project identity is ambiguous, so nothing was published.";
        if (context.kind === "unavailable")
            return "Docker did not respond, so the project identity could not be checked. Nothing was published.";
        if (context.project !== null && context.project !== manifest.project) {
            return `The deployed project is "${context.project}", not the declared project "${manifest.project}". Nothing was published.`;
        }
        const facts = await provider.managedSiteFacts({
            composeFile: context.composeFile,
            cwd: context.cwd,
            envFile: context.envFile ?? undefined,
        });
        if (!facts) return "Docker did not return the effective Compose configuration. Nothing was published.";
        if (facts.name !== manifest.project) {
            return `The effective Compose project is "${facts.name}", not "${manifest.project}". Nothing was published.`;
        }
        const profile = checkManagedSiteProfile({ manifest, stackDir: context.cwd, facts });
        if (!profile.ok) return `${profile.reason} Nothing was published.`;

        const servicesResult = await provider.projectServices({
            project: context.project ?? manifest.project,
            composeFile: context.composeFile,
            cwd: context.cwd,
            envFile: context.envFile ?? undefined,
        });
        if (servicesResult.code !== 0 || servicesResult.timedOut || servicesResult.truncated) {
            return "Docker did not give a complete service state, so the site may be running. Nothing was published.";
        }
        let services;
        try {
            services = parseComposePs(servicesResult.stdout);
        } catch {
            return "Docker gave an unexpected service state, so nothing was published.";
        }
        const state = summarizeServices(services);
        if (state === "running" || (state === "unknown" && services.length > 0)) {
            return "Stop the site before publishing a baseline: running containers would start serving the new release without verification.";
        }
        return null;
    }

    /** Admission checked under the stack lock: pending deploy, then drift. */
    /** A declared backup needs credentials and no unconfirmed attempt. */
    async function managedBackupAdmission(stackDir: string): Promise<string | null> {
        const site = await readManagedSiteManifest(stackDir);
        if (!site.ok) return site.reason;
        if (site.manifest.owner !== "managed" || !site.manifest.backup) {
            return "This site declares no backup block, so there is nothing to back up.";
        }
        if (!site.manifest.paths || site.manifest.paths.length === 0) {
            return "This site declares no persistent roots, so there is nothing to back up.";
        }
        const marker = await readManagedSiteBackupAttempt(stackDir);
        if (marker.kind !== "none") {
            return "A previous backup attempt has an unconfirmed outcome. Inspect the repository and acknowledge it before starting another backup.";
        }
        const credentials = await (options.backupCheckCredentials ?? checkManagedSiteBackupCredentials)(stackDir, site.manifest);
        return credentials.ok ? null : `${credentials.reason} Nothing was run.`;
    }

    /** A repository check needs the backup contract, its credentials and no unconfirmed attempt. */
    async function managedBackupCheckAdmission(stackDir: string): Promise<string | null> {
        const site = await readManagedSiteManifest(stackDir);
        if (!site.ok) return site.reason;
        if (site.manifest.owner !== "managed" || !site.manifest.backup) {
            return "This site declares no backup block, so there is no repository to check.";
        }
        const marker = await readManagedSiteBackupAttempt(stackDir);
        if (marker.kind !== "none") {
            return "A previous backup attempt has an unconfirmed outcome. Inspect the repository and acknowledge it before checking it.";
        }
        const credentials = await (options.backupCheckCredentials ?? checkManagedSiteBackupCredentials)(stackDir, site.manifest);
        return credentials.ok ? null : `${credentials.reason} Nothing was run.`;
    }

    /** A restore needs the backup contract and no unconfirmed attempt. */
    async function managedRestoreAdmission(stackDir: string): Promise<string | null> {
        const site = await readManagedSiteManifest(stackDir);
        if (!site.ok) return site.reason;
        if (site.manifest.owner !== "managed" || !site.manifest.backup) {
            return "This site declares no backup block, so there is no repository to restore from.";
        }
        const marker = await readManagedSiteBackupAttempt(stackDir);
        if (marker.kind !== "none") {
            return "A previous backup attempt has an unconfirmed outcome. Inspect the repository and acknowledge it before restoring.";
        }
        const credentials = await (options.backupCheckCredentials ?? checkManagedSiteBackupCredentials)(stackDir, site.manifest);
        return credentials.ok ? null : `${credentials.reason} Nothing was run.`;
    }

    /** Down must not leave a live Caddy route pointing at a removed port. */
    async function managedDownDomainAdmission(stack: string): Promise<string | null> {
        const site = await readManagedSiteManifest(await managedSiteStackDir(stack));
        if (!site.ok) return null;
        const domains = await readManagedSiteDomains(stack);
        if (domains.kind === "unavailable") {
            return `${domains.reason} The panel cannot prove that no domain still routes to this site, so nothing was run.`;
        }
        if (domains.kind === "attached") {
            const list = domains.sites.map((site) => `${site.domain} (127.0.0.1:${site.port})`).join(", ");
            return `Detach the domains routed to this site before Down: ${list}. Nothing was run.`;
        }
        return null;
    }

    /** A generated site needs a provable release before anything starts. */
    async function managedBaselineAdmission(stack: string): Promise<string | null> {
        const stackDir = await managedSiteStackDir(stack);
        const site = await readManagedSiteManifest(stackDir);
        if (!site.ok || site.manifest.owner !== "managed") return null;
        const baseline = await readBaseline(stackDir, site.manifest.siteId);
        return baseline.ok ? null : `${baseline.reason} Publish a baseline release before starting this site. Nothing was run.`;
    }

    /**
     * A declared database needs its private env file and the effective network
     * membership before anything starts. Managed sites are also drift-checked;
     * this closes the same check for an opt-in stack's ordinary Up/Start.
     */
    async function managedDatabaseAdmission(stack: string, action: string): Promise<string | null> {
        const stackDir = await managedSiteStackDir(stack);
        const site = await readManagedSiteManifest(stackDir);
        if (!site.ok || !site.manifest.database) return null;
        const checked = await checkManagedSiteDatabaseEnvFile(stackDir, site.manifest);
        if (!checked.ok) return `${checked.reason} Nothing was run.`;
        const context = await resolveProjectContext(stacksRoot, stack, provider, action === "up" || action === "pull-up");
        if (context.kind !== "resolved" && context.kind !== "absent") {
            return "The effective Compose project could not be resolved, so the database network could not be checked. Nothing was run.";
        }
        const facts = await provider.managedSiteFacts({
            composeFile: context.composeFile,
            cwd: context.cwd,
            envFile: context.envFile ?? undefined,
        });
        if (!facts) {
            return "Docker did not return the effective Compose configuration, so the database network could not be checked. Nothing was run.";
        }
        const profile = checkManagedSiteProfile({ manifest: site.manifest, stackDir, facts });
        return profile.ok ? null : `${profile.reason} Nothing was run.`;
    }

    type ManagedSiteDomains =
        | { kind: "none"; sites: [] }
        | { kind: "attached"; sites: { domain: string; port: number }[] }
        | { kind: "unavailable"; reason: string };

    /** Domains the Caddy helper currently routes to this stack. Read-only. */
    async function readManagedSiteDomains(name: string): Promise<ManagedSiteDomains> {
        if (!config.caddyEnabled || !config.caddySocketPath) return { kind: "none", sites: [] };
        try {
            const response = await callCaddyHelper(config.caddySocketPath, { action: "status" }, { timeoutMs: config.dockerTimeoutMs });
            if (!response.ok || response.action !== "status") {
                return { kind: "unavailable", reason: "The Caddy helper did not return its domain list." };
            }
            if (response.unparseable.length > 0) {
                return { kind: "unavailable", reason: "Some Caddy managed files cannot be read." };
            }
            const sites = response.sites.filter((site) => site.stack === name).map((site) => ({ domain: site.domain, port: site.port }));
            return sites.length > 0 ? { kind: "attached", sites } : { kind: "none", sites: [] };
        } catch {
            return { kind: "unavailable", reason: "The Caddy helper did not answer." };
        }
    }

    /**
     * The pending marker is evidence that a crash left an ambiguous serving
     * state. It refuses every modifying operation until the operator inspects
     * and acknowledges it; reads, logs and the probe stay available.
     */
    async function refusePendingDeploy(request: Request, name: string, csrf: string, action: string): Promise<Response | null> {
        const stackDir = await managedSiteStackDir(name);
        const gate = await readManagedSiteManifestGate(stackDir);
        // An ordinary stack has no site internals: its own files under a
        // `site/` folder are never interpreted as a managed-site marker.
        if (gate.kind === "absent") return null;
        if (gate.kind === "invalid") {
            await recordAudit({
                event: "deploy",
                result: "refused",
                actor: clientKey(request, config),
                stack: name,
                action,
                detail: "the site manifest cannot be used",
            });
            return routeError(new StackError(`The site manifest cannot be used: ${gate.reason}`, 409), csrf, name);
        }
        if (!(await pendingDeployAttempt(stackDir))) return null;
        await recordAudit({
            event: "deploy",
            result: "refused",
            actor: clientKey(request, config),
            stack: name,
            action,
            detail: "an unacknowledged deploy attempt needs inspection",
        });
        return routeError(new StackError(MANAGED_SITE_PENDING_MESSAGE, 409), csrf, name);
    }

    function deployResultOutcome(
        result: ManagedSiteDeployResult,
        record: (detail: { containerId?: string; imageId?: string; revision?: string }) => void,
        onOutput: (chunk: string) => void,
    ): AppActionOutcome {
        // The operation view treats any live chunk as the complete output for a
        // call, so the synthesized summary goes through the same stream instead
        // of relying on the post-call append.
        const emit = (text: string, code = 0): AppActionOutcome => {
            onOutput(`${text}\n`);
            return { code, stdout: "", stderr: "", timedOut: false, truncated: false };
        };
        switch (result.kind) {
            case "refused":
                return { refused: result.reason };
            case "failed":
                return emit(result.reason, 1);
            case "noop":
                record({ revision: result.releaseId });
                return emit(`Already serving ${result.releaseId}; nothing changed.`);
            case "deployed":
                record({ revision: result.releaseId });
                return emit(`Served revision verified: ${result.releaseId} (previous ${result.priorReleaseId}).`);
            case "rolled-back":
                record({ revision: result.servedReleaseId });
                return emit(
                    `Verification failed for ${result.releaseId}; the site was rolled back to ${result.servedReleaseId}, which the probe confirmed.`,
                    1,
                );
            case "intervention":
                if (result.releaseId) record({ revision: result.releaseId });
                onOutput(`\n${result.reason}\n`);
                return { intervention: result.reason };
            case "unknown":
                if (result.releaseId) record({ revision: result.releaseId });
                onOutput(`${result.reason}\n`);
                return {
                    code: -1,
                    stdout: "",
                    stderr: "",
                    timedOut: false,
                    truncated: false,
                    terminationUnconfirmed: true,
                };
        }
    }

    /** The locked body of a deploy: revalidation, fetch/publish, activation. */
    async function executeManagedSiteDeploy(input: ManagedSiteDeployExecution): Promise<AppActionOutcome> {
        const context = await resolveProjectContext(stacksRoot, input.name, provider);
        if (context.kind !== "resolved") {
            return { refused: "The panel could not resolve exactly one deployed Compose project for this stack." };
        }
        if (context.project !== input.manifest.project) {
            return { refused: `The deployed project is "${context.project}", not the declared project "${input.manifest.project}".` };
        }
        const stackDir = context.cwd;
        if (await pendingDeployAttempt(stackDir)) return { refused: MANAGED_SITE_PENDING_MESSAGE };
        const database = await checkManagedSiteDatabaseEnvFile(stackDir, input.manifest);
        if (!database.ok) return { refused: database.reason };
        const result = await runManagedSiteDeploy({
            stackDir,
            attemptId: randomSuffix(),
            signal: shutdownController.signal,
            loadManifest: async () => {
                const located = await locateComposeFile(stacksRoot, input.name);
                return readManagedSiteManifest(dirname(located.path));
            },
            inspectProfile: async (manifest) => {
                // No `-p` here: the effective project the files declare is what
                // the manifest must match before any command injects one.
                const facts = await provider.managedSiteFacts({
                    composeFile: context.composeFile,
                    cwd: context.cwd,
                    envFile: context.envFile ?? undefined,
                });
                if (!facts) return { ok: false, reason: "Docker did not return the effective Compose configuration." };
                if (facts.name !== manifest.project) {
                    return { ok: false, reason: `The effective Compose project is "${facts.name}", not "${manifest.project}".` };
                }
                const checked = checkManagedSiteProfile({ manifest, stackDir: context.cwd, facts });
                return checked.ok ? { ok: true, facts } : checked;
            },
            provider,
            inspector,
            files: (manifest) => ({
                project: manifest.project,
                cwd: context.cwd,
                composeFiles: [context.composeFile],
                envFiles: context.envFile ? [context.envFile] : [],
            }),
            fetchRelease: ({ manifest, attemptId, onOutput, signal }) => {
                const prepare = composerPreparation(manifest);
                return fetchAndPublishGitRelease({
                    stackDir: context.cwd,
                    attemptId,
                    siteId: manifest.siteId,
                    url: manifest.deploy.git.url,
                    ref: manifest.deploy.git.ref,
                    onOutput,
                    ...(signal ? { signal } : {}),
                    ...(prepare ? { prepare, releaseLimits: MANAGED_SITE_RELEASE_LIMITS } : {}),
                });
            },
            probe: managedSiteProbe,
            now: () => Date.now(),
            sleep,
            isShuttingDown: () => shuttingDown,
            onOutput: input.onOutput,
            commandTimeoutMs: config.operationTimeoutMs,
            ...(input.expectedReleaseId ? { expectedReleaseId: input.expectedReleaseId } : {}),
        });
        return deployResultOutcome(result, input.record, input.onOutput);
    }

    async function handleDeploy(request: Request, name: string, session: Session): Promise<Response> {
        const csrf = session.csrf;
        const back = `/stacks/${encodeURIComponent(name)}`;
        const guard = await guardedForm(request, session, { back });
        if (!guard.ok) return guard.response;

        const stackDir = await managedSiteStackDir(name);
        const manifestResult = await readManagedSiteManifest(stackDir);
        if (!manifestResult.ok) {
            await recordAudit({
                event: "deploy",
                result: "refused",
                actor: clientKey(request, config),
                stack: name,
                action: "deploy",
                detail: manifestResult.reason,
            });
            return renderStackDetail(name, csrf, { kind: "error", text: manifestResult.reason }, 409);
        }
        if (await pendingDeployAttempt(stackDir)) {
            const response = await refusePendingDeploy(request, name, csrf, "deploy");
            if (response) return response;
        }
        const manifest = manifestResult.manifest;
        if (!sessions.isActive(session.id)) return sessionEnded();

        try {
            if (aboutRoutes.isPending()) throw new OperationsDisabledError(SELF_UPDATE_RUNNING);
            operations.startDeploy({
                stack: name,
                project: manifest.project,
                run: async ({ onOutput, record }) => {
                    if (aboutRoutes.isPending()) throw new OperationsDisabledError(SELF_UPDATE_RUNNING);
                    return executeManagedSiteDeploy({ name, manifest, onOutput, record });
                },
            });
            await recordAudit({
                event: "deploy",
                result: "started",
                actor: clientKey(request, config),
                stack: name,
                action: "deploy",
                detail: `site ${manifest.siteId}, ${manifest.deploy.git.ref}`,
            });
            return redirect(back, 303);
        } catch (error) {
            if (error instanceof StackBusyError || error instanceof OperationsDisabledError) {
                await recordAudit({
                    event: "deploy",
                    result: "refused",
                    actor: clientKey(request, config),
                    stack: name,
                    action: "deploy",
                    detail: error.message,
                });
                return renderStackDetail(name, csrf, { kind: "error", text: `${error.message} Nothing was run.` }, 409);
            }
            throw error;
        }
    }

    async function handleDeployAcknowledge(request: Request, name: string, session: Session): Promise<Response> {
        const csrf = session.csrf;
        const back = `/stacks/${encodeURIComponent(name)}`;
        const guard = await guardedForm(request, session, { back });
        if (!guard.ok) return guard.response;
        const form = guard.form;
        const attempt = (form.get("attempt") ?? "").trim();
        if (!isManagedSiteAttemptId(attempt)) {
            return renderStackDetail(
                name,
                csrf,
                {
                    kind: "error",
                    text: "This page is out of date. Reload it, inspect the pending deploy and acknowledge the attempt it shows.",
                },
                409,
            );
        }
        const stackDir = await managedSiteStackDir(name);
        const gate = await readManagedSiteManifestGate(stackDir);
        if (gate.kind === "absent") throw new StackError("This stack has no site manifest.", 404);
        if (gate.kind === "invalid") throw new StackError(`The site manifest cannot be used: ${gate.reason}`, 409);
        const marker = managedSiteAttemptPath(stackDir);
        try {
            // The acknowledgement takes the same lock as every mutation and is
            // bound to the attempt id the operator saw.
            const task = locks.run(name, async () => {
                if (shuttingDown) throw new OperationsDisabledError();
                if (aboutRoutes.isPending()) throw new OperationsDisabledError(SELF_UPDATE_RUNNING);
                const before = await lstat(marker).catch((error: unknown) => {
                    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
                    throw error;
                });
                if (!before) return "none" as const;
                if (before.isDirectory()) throw new StackError("The deploy marker is not a file. Inspect it on the host instead.", 409);
                const read = await readPendingDeployAttempt(stackDir);
                if (read.kind === "none") return "none" as const;
                if (read.kind === "unreadable") {
                    throw new StackError("The deploy marker cannot be read as a regular file. Inspect it on the host.", 409);
                }
                if (read.attempt.attemptId !== attempt) {
                    throw new StackError(
                        "The pending deploy attempt changed since this page was rendered. Reload it and inspect the attempt before acknowledging it.",
                        409,
                    );
                }
                const after = await lstat(marker).catch(() => null);
                if (!after || after.dev !== before.dev || after.ino !== before.ino) {
                    throw new StackError("The deploy marker changed while it was being read. Inspect it on the host.", 409);
                }
                await unlink(marker);
                return "cleared" as const;
            });
            saves.add(task);
            let state: "none" | "cleared";
            try {
                state = await task;
            } finally {
                saves.delete(task);
            }
            if (state === "cleared") {
                await recordAudit({
                    event: "deploy",
                    result: "acknowledged",
                    actor: clientKey(request, config),
                    stack: name,
                    action: "deploy",
                    detail: `operator cleared attempt ${attempt} after inspection`,
                });
            }
            return redirect(back, 303);
        } catch (error) {
            if (error instanceof StackBusyError || error instanceof OperationsDisabledError) {
                await recordAudit({
                    event: "deploy",
                    result: "refused",
                    actor: clientKey(request, config),
                    stack: name,
                    action: "deploy",
                    detail: error.message,
                });
                return renderStackDetail(name, csrf, { kind: "error", text: `${error.message} Nothing was changed.` }, 409);
            }
            throw error;
        }
    }

    type ManagedSiteCard = {
        manifest?: ManagedSiteManifest;
        reason?: string;
        pending: PendingDeployAttemptRead;
        baseline: boolean;
        /** Pointer and probe answers, read again on every render (ADR 0043). */
        serving?: { pointer: string; probe: string | null };
        drift?: string;
        database?: { ok: true } | { ok: false; reason: string };
        backup?: { check: { ok: true } | { ok: false; reason: string }; attempt: ManagedSiteBackupAttemptRead };
        backupTrigger?: { check: MachineDigestCheck; state: ManagedSiteBackupTriggerStateRead };
        ci?: { check: ManagedSiteCiCheck; state: ManagedSiteCiStateRead };
    };

    async function managedSiteCard(name: string): Promise<ManagedSiteCard | null> {
        try {
            const stackDir = await managedSiteStackDir(name);
            // The manifest is the only opt-in: without it, no internal
            // managed-site file is read, even if a `site/` folder exists.
            const gate = await readManagedSiteManifestGate(stackDir);
            if (gate.kind === "absent") return null;
            if (gate.kind === "invalid") return { reason: gate.reason, pending: { kind: "none" }, baseline: false };
            const manifest = { ok: true as const, manifest: gate.manifest };
            const pending = await readPendingDeployAttempt(stackDir);
            const baseline = await readBaseline(stackDir, manifest.manifest.siteId);
            // The pointer and the answer of the fixed probe are the two facts a
            // crash can separate. Reading them on every render is what lets the
            // operator verify the state again after a documented host repair
            // instead of discovering the disagreement on the next deploy.
            const probeAnswer = baseline.ok && manifest.manifest.gateway ? await managedSiteProbe(manifest.manifest.gateway.port) : null;
            const served = probeAnswer ? parseProbeAnswer(probeAnswer.status, probeAnswer.body) : null;
            const serving = baseline.ok ? { pointer: baseline.releaseId, probe: served } : null;
            const drift = await managedSiteDriftReason(stackDir);
            const database = manifest.manifest.database ? await checkManagedSiteDatabaseEnvFile(stackDir, manifest.manifest) : undefined;
            const backup = manifest.manifest.backup
                ? {
                      check: await (options.backupCheckCredentials ?? checkManagedSiteBackupCredentials)(stackDir, manifest.manifest),
                      attempt: await readManagedSiteBackupAttempt(stackDir),
                  }
                : undefined;
            const backupTrigger = manifest.manifest.backup?.trigger
                ? {
                      check: await (options.backupTriggerCheckVerifier ?? checkManagedSiteBackupTriggerVerifier)(stackDir),
                      state: await readManagedSiteBackupTriggerState(stackDir, manifest.manifest.siteId),
                  }
                : undefined;
            const ci = manifest.manifest.ci
                ? {
                      check: await (options.ciCheckVerifier ?? checkManagedSiteCiVerifier)(stackDir),
                      state: await readManagedSiteCiState(stackDir, manifest.manifest.siteId),
                  }
                : undefined;
            return {
                manifest: manifest.manifest,
                pending,
                baseline: baseline.ok,
                ...(serving ? { serving } : {}),
                ...(drift ? { drift } : {}),
                ...(database ? { database } : {}),
                ...(backup ? { backup } : {}),
                ...(backupTrigger ? { backupTrigger } : {}),
                ...(ci ? { ci } : {}),
            };
        } catch {
            return null;
        }
    }

    function managedSiteBackupSection(
        card: ManagedSiteCard,
        manifest: ManagedSiteManifest,
        href: string,
        csrf: string,
        busy: boolean,
        restoreSnapshot: string | null,
    ): SafeHtml {
        const backup = manifest.backup;
        if (!backup) return EMPTY;
        const repository = h`<p class="meta"><span>Repository <code>${backup.repository}</code></span><span>Scope <code>${backup.sql ? h`files + ${backup.sql.database} (${backup.sql.engine})` : "files"}</code></span></p>`;
        const attempt = card.backup?.attempt;
        if (attempt?.kind === "unreadable") {
            return h`<h3>Offsite backup</h3>${repository}${note("warn", "A backup marker exists but cannot be read. Inspect the repository and the private backup folder, then acknowledge it.")}<form method="post" action="${href}/backup/acknowledge"><input type="hidden" name="csrf" value="${csrf}"><button class="btn" type="submit"${busy ? h` disabled` : ""}>Acknowledge unreadable attempt</button></form>`;
        }
        if (attempt?.kind === "pending") {
            return h`<h3>Offsite backup</h3>${repository}${note("warn", `Backup attempt ${attempt.attempt.attemptId} is ${attempt.attempt.outcome} (${attempt.attempt.phase})${attempt.attempt.reason ? `: ${attempt.attempt.reason}` : ""}. The repository may already hold it; inspect it before acknowledging.`)}<form method="post" action="${href}/backup/acknowledge"><input type="hidden" name="csrf" value="${csrf}"><input type="hidden" name="attempt" value="${attempt.attempt.attemptId}"><button class="btn" type="submit"${busy ? h` disabled` : ""}>Acknowledge attempt ${attempt.attempt.attemptId}</button></form>`;
        }
        const check = card.backup && !card.backup.check.ok ? note("warn", card.backup.check.reason) : "";
        const retention = backup.retention
            ? h`<h3>Retention preview</h3><p class="meta"><span>Declared policy <code>${managedSiteBackupRetentionSummary(backup.retention)}</code></span></p><form method="post" action="${href}/backup/retention"><input type="hidden" name="csrf" value="${csrf}"><button class="btn" type="submit"${busy ? h` disabled` : ""}>Preview retention</button></form>${note(
                  "info",
                  "Asks the pinned Restic client which snapshots this policy would remove, in dry-run mode. The panel deletes nothing and stores no preview; run the real forget and prune from the maintenance host with the deletion credential, then restic check.",
              )}`
            : "";
        const repositoryCheck = h`<h3>Repository check</h3><form method="post" action="${href}/backup/check"><input type="hidden" name="csrf" value="${csrf}"><button class="btn" type="submit"${busy ? h` disabled` : ""}>Check repository</button></form>${note(
            "info",
            "Asks the pinned Restic client to check the repository structure and read a random 32 MiB sample of its data. The panel never repairs, deletes or unlocks; a full restic check --read-data stays on the maintenance host.",
        )}`;
        return h`<h3>Offsite backup</h3>${repository}${check}<form method="post" action="${href}/backup"><input type="hidden" name="csrf" value="${csrf}"><button class="btn" type="submit"${busy ? h` disabled` : ""}>Back up now</button></form>${note(
            "info",
            "Copies the declared persistent roots to a private staging tree, dumps only the declared database when one is configured, uploads with a pinned Restic container and verifies the exact snapshot. The panel never reads the credential files.",
        )}<p class="meta"><span><a href="${href}/backup/snapshots">List this site's snapshots</a></span></p><form method="post" action="${href}/restore" id="restore"><input type="hidden" name="csrf" value="${csrf}"><label>Snapshot id <input type="text" name="snapshot" value="${restoreSnapshot ?? ""}" required minlength="64" maxlength="64" pattern="[0-9a-f]{64}" spellcheck="false" autocapitalize="none" placeholder="64 hexadecimal characters"></label><button class="btn" type="submit"${busy ? h` disabled` : ""}>Verify and restore</button></form>${note(
            "info",
            "Restores one exact snapshot into a new private directory and, for a SQL snapshot, imports it into a disposable database with no production credentials, no production network and no published port. The live site is not modified.",
        )}${repositoryCheck}${retention}`;
    }

    function managedSiteCiSection(card: ManagedSiteCard, manifest: ManagedSiteManifest, name: string): SafeHtml {
        if (!manifest.ci) return EMPTY;
        const endpoint = `/api/managed-sites/${encodeURIComponent(name)}/deploy`;
        const check = card.ci?.check;
        const state = card.ci?.state;
        const last = state?.kind === "ok" ? state.state.lastAttempt : null;
        const status = !check
            ? ""
            : check.ok
              ? note("info", "The machine credential verifier is provisioned. The panel stores only its SHA-256 digest, never the token.")
              : note("warn", check.reason);
        const record =
            state?.kind === "unreadable"
                ? note("warn", "The CI attempt record cannot be read; new CI requests are refused until it is fixed.")
                : last
                  ? h`<p class="meta"><span>Last accepted request <code>${last.sha}</code></span><span>${last.at}</span><span>${last.result}</span></p>`
                  : note("info", "No CI request has been accepted yet.");
        return h`<h3>CI deploy</h3><p class="meta"><span>Endpoint <code>${endpoint}</code></span><span>Ref <code>${manifest.deploy.git.ref}</code></span></p>${status}${record}${note(
            "info",
            "CI sends one POST with its bearer token in the Authorization header, the exact tested SHA, this ref, a nonce and a UTC timestamp. Only that SHA is deployed, and only while it is the branch tip. Remove the ci block or the verifier file to revoke.",
        )}`;
    }

    function managedSiteBackupTriggerSection(card: ManagedSiteCard, manifest: ManagedSiteManifest, name: string): SafeHtml {
        const trigger = manifest.backup?.trigger;
        if (!trigger) return EMPTY;
        const endpoint = `/api/managed-sites/${encodeURIComponent(name)}/backup`;
        const check = card.backupTrigger?.check;
        const state = card.backupTrigger?.state;
        const current = state?.kind === "ok" ? state.state : null;
        const freshness = current ? managedSiteBackupFreshness(current, trigger.everyHours) : null;
        const status = !check
            ? ""
            : check.ok
              ? note(
                    "info",
                    "The backup machine credential verifier is provisioned. The panel stores only its SHA-256 digest, never the token.",
                )
              : note("warn", check.reason);
        const facts =
            state?.kind === "unreadable"
                ? note("warn", "The backup trigger record cannot be read; machine requests are refused until it is fixed.")
                : current
                  ? h`<p class="meta"><span>Last attempt <code>${current.lastAttempt ? `${current.lastAttempt.result} at ${current.lastAttempt.at}` : "none"}</code></span><span>Last good snapshot <code>${current.lastSuccess ? `${current.lastSuccess.snapshotId} at ${current.lastSuccess.at}` : "none"}</code></span><span>Last verified restore <code>${current.lastProof ? `${current.lastProof.snapshotId} at ${current.lastProof.at}` : "none"}</code></span></p>`
                  : note("info", "No timer request has been accepted yet.");
        const age = freshness
            ? freshness.overdue
                ? note(
                      "warn",
                      freshness.dueAt
                          ? `The last good backup is older than the declared ${String(trigger.everyHours)}-hour interval (due ${freshness.dueAt}). The panel does not retry; check the host timer.`
                          : "No successful backup is recorded for this site. The panel does not retry; check the host timer.",
                  )
                : note(
                      "info",
                      `The last good backup is inside the declared ${String(trigger.everyHours)}-hour interval (due ${freshness.dueAt ?? "unknown"}).`,
                  )
            : "";
        return h`<h3>Backup timer</h3><p class="meta"><span>Endpoint <code>${endpoint}</code></span><span>Every <code>${String(trigger.everyHours)} h</code></span></p>${status}${facts}${age}${note(
            "info",
            "An administrator-installed host timer sends one POST with its bearer token, a nonce and a UTC timestamp. The panel runs no scheduler and deletes no snapshot; retention stays an off-panel procedure.",
        )}`;
    }

    /**
     * The documented host recovery (deployment.md, "Failures and recovery"),
     * with this site's real paths. Shown when the pointer and the probe
     * disagree or when an attempt is unconfirmed: the panel never repairs by
     * itself, and acknowledging does not choose between the two releases.
     */
    function managedSiteRecoveryCommands(name: string, manifest: ManagedSiteManifest): SafeHtml {
        const dir = join(stacksRoot, name);
        const compose = `${dir}/compose.yaml`;
        const port = manifest.gateway?.port;
        const lines = [
            `readlink ${dir}/site/runtime/current`,
            `docker compose -p ${manifest.project} -f ${compose} ps -a`,
            ...(port ? [`curl -fsS http://127.0.0.1:${port}/.compose-panel/revision`] : []),
            `docker compose -p ${manifest.project} -f ${compose} up -d --no-deps --no-build --pull never --force-recreate ${manifest.services.runtime}`,
            `docker compose -p ${manifest.project} -f ${compose} start ${manifest.services.gateway}`,
        ];
        return h`<details><summary>Recovery commands for this site</summary><pre><code>${lines.join("\n")}</code></pre></details>`;
    }

    function managedSiteSection(
        card: ManagedSiteCard | null,
        name: string,
        csrf: string,
        busy: boolean,
        restoreSnapshot: string | null,
    ): SafeHtml {
        if (!card) return EMPTY;
        const href = `/stacks/${encodeURIComponent(name)}`;
        if (card.pending.kind === "unreadable") {
            return h`<section class="card"><h2>Managed site</h2>${note(
                "warn",
                `${MANAGED_SITE_PENDING_MESSAGE} The marker itself could not be read; inspect it on the host before changing anything.`,
            )}</section>`;
        }
        if (card.pending.kind === "pending") {
            return h`<section class="card"><h2>Managed site</h2>${note("warn", MANAGED_SITE_PENDING_MESSAGE)}${note(
                "info",
                "Acknowledging only removes the guard: it resumes nothing, recreates nothing and chooses no release. Inspect the pointer, the containers and the probe below, repair from the host if you want the new release or the previous one, then acknowledge.",
            )}${card.manifest ? managedSiteRecoveryCommands(name, card.manifest) : ""}<form method="post" action="${href}/deploy/acknowledge"><input type="hidden" name="csrf" value="${csrf}"><input type="hidden" name="attempt" value="${card.pending.attempt.attemptId}"><button class="btn" type="submit">Acknowledge attempt ${card.pending.attempt.attemptId}</button></form></section>`;
        }
        if (!card.manifest) {
            return h`<section class="card"><h2>Managed site</h2>${note("warn", `The site manifest cannot be used: ${card.reason ?? "unknown reason"}`)}</section>`;
        }
        const manifest = card.manifest;
        const drift = card.drift ? note("warn", card.drift) : "";
        const incoherent =
            card.serving && card.serving.probe !== card.serving.pointer
                ? h`${note(
                      "warn",
                      `The pointer and the served revision disagree: current points at ${card.serving.pointer}, the probe answers ${card.serving.probe ?? "nothing"}. Nothing is resumed or repaired automatically; repair from the host with the commands below, then reload this page.`,
                  )}${managedSiteRecoveryCommands(name, manifest)}`
                : "";
        const databaseNote = card.database && !card.database.ok ? note("warn", card.database.reason) : "";
        const regenerate =
            card.drift && manifest.owner === "managed"
                ? h`<form method="post" action="${href}/regenerate"><input type="hidden" name="csrf" value="${csrf}"><button class="btn" type="submit"${busy ? h` disabled` : ""}>Regenerate generated files</button></form>`
                : "";
        const meta = h`<p class="meta"><span>Site <code>${manifest.siteId}</code></span><span>Project <code>${manifest.project}</code></span><span>Branch <code>${manifest.deploy.git.ref}</code></span>${manifest.gateway ? h`<span>Gateway <code>127.0.0.1:${manifest.gateway.port}</code></span>` : ""}${manifest.database ? h`<span>Database <code>${manifest.database.engine}</code> on <code>${manifest.database.network}</code></span>` : ""}${manifest.build ? h`<span>Composer <code>installed per release</code></span>` : ""}</p>`;
        if (!card.baseline) {
            return h`<section class="card"><h2>Managed site</h2>${meta}${incoherent}${drift}${databaseNote}${managedSiteBackupSection(card, manifest, href, csrf, busy, restoreSnapshot)}${managedSiteBackupTriggerSection(card, manifest, name)}${managedSiteCiSection(card, manifest, name)}${regenerate}${note(
                "info",
                "No release has been published yet. Publish one baseline from the configured branch before starting the site; a deployment always needs a release to return to.",
            )}<form method="post" action="${href}/baseline"><input type="hidden" name="csrf" value="${csrf}"><button class="btn" type="submit"${busy || card.drift ? h` disabled` : ""}>Publish baseline ${manifest.deploy.git.ref}</button></form></section>`;
        }
        return h`<section class="card"><h2>Managed site</h2>${meta}${incoherent}${drift}${databaseNote}${managedSiteBackupSection(card, manifest, href, csrf, busy, restoreSnapshot)}${managedSiteBackupTriggerSection(card, manifest, name)}${managedSiteCiSection(card, manifest, name)}${regenerate}<form method="post" action="${href}/deploy"><input type="hidden" name="csrf" value="${csrf}"><button class="btn" type="submit"${busy || card.drift ? h` disabled` : ""}>Deploy ${manifest.deploy.git.ref}</button></form>${note(
            "info",
            "Fetches the configured branch into an immutable release, briefly stops the gateway, switches the pointer atomically and recreates the runtime. A failed revision probe rolls back to the verified baseline.",
        )}</section>`;
    }

    type RolloutReadinessResult = { ok: true; entries: RolloutReadinessView[] } | { ok: false; reason: string };
    type PreparedRollout = { kind: "ok"; context: ProjectContext; preparation: RolloutPreparation } | { kind: "refused"; reason: string };

    function rolloutTarget(context: ProjectContext) {
        return {
            project: context.project!,
            composeFile: context.composeFile,
            cwd: context.cwd,
            envFile: context.envFile ?? undefined,
        };
    }

    async function inspectRolloutContainer(id: string): Promise<RolloutInspect | null> {
        try {
            const result = await inspector.inspect(id);
            if (result.code !== 0 || result.timedOut || result.truncated) return null;
            return parseRolloutInspect(result.stdout);
        } catch {
            return null;
        }
    }

    async function resolveLocalImageId(reference: string): Promise<string | null> {
        try {
            const result = await provider.inspectImages([reference]);
            if (result.code !== 0 || result.timedOut || result.truncated) return null;
            return parseImageInspect(result.stdout)[0]?.id ?? null;
        } catch {
            return null;
        }
    }

    /**
     * Read-only eligibility for one service or every declared service. Docker
     * is never mutated here; every failure becomes a displayed refusal.
     */
    async function collectRolloutReadiness(context: ProjectContext, requested: string | null): Promise<RolloutReadinessResult> {
        const target = rolloutTarget(context);
        const [names, factsMap] = await Promise.all([provider.listServices(target), provider.serviceRolloutFacts(target)]);
        if (names === null || factsMap === null) {
            return { ok: false, reason: "Docker did not respond, so the rollout eligibility could not be checked." };
        }
        if (requested !== null && !names.includes(requested)) {
            return {
                ok: true,
                entries: [
                    {
                        service: requested,
                        declared: false,
                        invalid: false,
                        ready: false,
                        reason: "This stack defines no such service.",
                        image: null,
                        containerId: null,
                        declaration: null,
                    },
                ],
            };
        }
        const candidates = requested === null ? names : [requested];
        const entries: RolloutReadinessView[] = [];
        for (const service of candidates) {
            const facts = factsMap.get(service);
            if (!facts) {
                if (requested !== null) {
                    entries.push({
                        service,
                        declared: false,
                        invalid: false,
                        ready: false,
                        reason: "This service is not in the resolved Compose configuration.",
                        image: null,
                        containerId: null,
                        declaration: null,
                    });
                }
                continue;
            }
            const parsed = parseRolloutDeclaration(facts.labels);
            if (parsed === null) {
                if (requested !== null) {
                    entries.push({
                        service,
                        declared: false,
                        invalid: false,
                        ready: false,
                        reason: "This service does not declare panel.rollout.enabled.",
                        image: facts.image,
                        containerId: null,
                        declaration: null,
                    });
                }
                continue;
            }
            if (!parsed.ok) {
                entries.push({
                    service,
                    declared: true,
                    invalid: true,
                    ready: false,
                    reason: parsed.reason,
                    image: facts.image,
                    containerId: null,
                    declaration: null,
                });
                continue;
            }
            const ids = await provider.serviceContainerIds({ ...target, service });
            if (ids === null) {
                entries.push({
                    service,
                    declared: true,
                    invalid: false,
                    ready: false,
                    reason: "Docker did not respond, so this service's containers could not be read.",
                    image: facts.image,
                    containerId: null,
                    declaration: parsed.value,
                });
                continue;
            }
            const inspected = ids.length === 1 ? await inspectRolloutContainer(ids[0]!) : null;
            const eligibility = checkRolloutEligibility({
                facts,
                declaration: parsed.value,
                inspect: inspected,
                containerCount: ids.length,
            });
            if (!eligibility.ok) {
                entries.push({
                    service,
                    declared: true,
                    invalid: false,
                    ready: false,
                    reason: eligibility.reason,
                    image: facts.image,
                    containerId: inspected?.id ?? null,
                    declaration: parsed.value,
                });
                continue;
            }
            entries.push({
                service,
                declared: true,
                invalid: false,
                ready: true,
                reason: null,
                image: eligibility.image,
                containerId: inspected!.id,
                declaration: parsed.value,
            });
        }
        return { ok: true, entries };
    }

    /**
     * Authoritative revalidation, called inside the rollout operation with the
     * per-stack lock held. Re-resolves the project, re-reads the resolved
     * Compose facts, rediscovers every container and re-runs every rule.
     */
    async function prepareRollout(name: string, service: string): Promise<PreparedRollout> {
        const context = await resolveProjectContext(stacksRoot, name, provider);
        if (context.kind === "invalid") return { kind: "refused", reason: ENV_NOT_REGULAR };
        if (context.kind === "ambiguous") {
            return { kind: "refused", reason: "The panel cannot tell which Docker Compose project belongs to this stack." };
        }
        if (context.kind === "unavailable") {
            return { kind: "refused", reason: "Docker did not respond, so the rollout was not started." };
        }
        if (context.kind === "absent") {
            return { kind: "refused", reason: "This stack is not deployed yet, so there is nothing to roll out." };
        }
        const readiness = await collectRolloutReadiness(context, service);
        if (!readiness.ok) return { kind: "refused", reason: readiness.reason };
        const entry = readiness.entries[0];
        if (!entry || !entry.ready || !entry.declaration || !entry.containerId || !entry.image) {
            return { kind: "refused", reason: entry?.reason ?? "This service is not ready for a rollout." };
        }
        return {
            kind: "ok",
            context,
            preparation: {
                oldContainerId: entry.containerId,
                declaration: entry.declaration,
                image: entry.image,
            },
        };
    }

    function rolloutDependencies(): RolloutDependencies {
        return {
            pull: (rolloutTargetValue, service, onOutput, timeoutMs) =>
                provider.pullService({ ...rolloutTargetValue, service, onOutput, timeoutMs }),
            scale: (rolloutTargetValue, service, onOutput, timeoutMs) =>
                provider.scaleService({ ...rolloutTargetValue, service, replicas: 2, onOutput, timeoutMs }),
            listServiceContainers: (rolloutTargetValue, service) => provider.serviceContainerIds({ ...rolloutTargetValue, service }),
            inspect: inspectRolloutContainer,
            imageId: resolveLocalImageId,
            stop: (id, seconds, onOutput, timeoutMs) => containerMutator.stop(id, seconds, { onOutput, timeoutMs }),
            remove: (id, onOutput, timeoutMs) => containerMutator.remove(id, { onOutput, timeoutMs }),
            markDrain: (id, path, onOutput, timeoutMs) => containerMutator.markDrain(id, path, { onOutput, timeoutMs }),
            sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
            now: () => Date.now(),
            isShuttingDown: () => shuttingDown || operations.isShuttingDown(),
        };
    }

    async function renderRollout(
        name: string,
        csrf: string,
        service: string | null,
        options: { notice?: { kind: NoteKind; text: string }; error?: { title: string; message: string }; status?: number } = {},
    ): Promise<Response> {
        if (!config.rolloutEnabled) throw new StackError("This page does not exist.", 404);
        const context = await resolveProjectContext(stacksRoot, name, provider);
        if (context.kind === "invalid") throw new StackError(ENV_NOT_REGULAR, 409);
        if (context.kind === "ambiguous") {
            throw new StackError("The panel cannot tell which Docker Compose project belongs to this stack.", 409);
        }
        if (context.kind === "unavailable") {
            throw new StackError("Docker did not respond, so rollout readiness could not be checked.", 503);
        }
        if (context.kind === "absent") {
            throw new StackError("This stack is not deployed yet, so there is nothing to roll out.", 409);
        }
        const readiness = await collectRolloutReadiness(context, service);
        if (!readiness.ok) throw new StackError(readiness.reason, 503);
        return htmlResponse(
            rolloutPage({
                stack: name,
                csrf,
                service,
                entries: readiness.entries,
                busy: operations.forStack(name)?.status === "running",
                notice: options.notice,
                error: options.error,
                access,
                instanceName: config.instanceName || undefined,
                timezone: config.timeZone || undefined,
                nav: await sidebarNav("stacks", name),
            }),
            options.status ?? 200,
        );
    }

    async function handleRolloutStart(request: Request, name: string, session: Session): Promise<Response> {
        if (!config.rolloutEnabled) throw new StackError("This page does not exist.", 404);
        const csrf = session.csrf;
        const back = `/stacks/${encodeURIComponent(name)}/rollout`;
        const guard = await guardedForm(request, session, { back });
        if (!guard.ok) return guard.response;
        const form = guard.form;

        const pendingDeploy = await refusePendingDeploy(request, name, csrf, "rollout");
        if (pendingDeploy) return pendingDeploy;

        const service = (form.get("service") ?? "").trim();
        if (!isComposeServiceName(service)) {
            return renderRollout(name, csrf, service || null, {
                error: { title: "Nothing was run.", message: "This service name is not valid." },
                status: 400,
            });
        }
        const pull = form.get("pull") === "1";

        const context = await resolveProjectContext(stacksRoot, name, provider);
        if (context.kind === "invalid") throw new StackError(ENV_NOT_REGULAR, 409);
        if (context.kind === "ambiguous") {
            throw new StackError("The panel cannot tell which Docker Compose project belongs to this stack. Nothing was run.", 409);
        }
        if (context.kind === "unavailable") {
            throw new StackError("Docker did not respond, so the panel could not check this stack. Nothing was run.", 503);
        }
        if (context.kind === "absent") {
            throw new StackError("This stack is not deployed yet, so there is nothing to roll out.", 409);
        }

        const readiness = await collectRolloutReadiness(context, service);
        if (!readiness.ok) {
            await recordAudit({
                event: "rollout",
                result: "refused",
                actor: clientKey(request, config),
                stack: name,
                action: "rollout",
                service,
                detail: readiness.reason,
            });
            return renderRollout(name, csrf, service, {
                error: { title: "Nothing was run.", message: readiness.reason },
                status: 503,
            });
        }
        const entry = readiness.entries[0];
        if (!entry || !entry.ready || !entry.declaration) {
            const reason = entry?.reason ?? "This service is not ready for a rollout.";
            await recordAudit({
                event: "rollout",
                result: "refused",
                actor: clientKey(request, config),
                stack: name,
                action: "rollout",
                service,
                detail: reason,
            });
            return renderRollout(name, csrf, service, {
                error: { title: "Nothing was run.", message: reason },
                status: 409,
            });
        }

        if (!sessions.isActive(session.id)) {
            await recordAudit({
                event: "rollout",
                result: "refused",
                actor: clientKey(request, config),
                stack: name,
                action: "rollout",
                service,
                detail: "session ended",
            });
            return sessionEnded();
        }

        try {
            if (aboutRoutes.isPending()) throw new OperationsDisabledError(SELF_UPDATE_RUNNING);
            operations.startRollout({
                stack: name,
                service,
                project: context.project ?? undefined,
                run: async ({ onOutput, record }) => {
                    if (aboutRoutes.isPending()) throw new OperationsDisabledError(SELF_UPDATE_RUNNING);
                    // The authoritative check runs under the per-stack lock.
                    const prepared = await prepareRollout(name, service);
                    if (prepared.kind === "refused") return { refused: prepared.reason };
                    record({ containerId: prepared.preparation.oldContainerId });
                    return runRollout(rolloutDependencies(), {
                        target: rolloutTarget(prepared.context),
                        service,
                        pull,
                        operationTimeoutMs: config.operationTimeoutMs,
                        rolloutTimeoutMs: config.rolloutTimeoutMs,
                        onOutput,
                        prepare: async () => ({ ok: true, preparation: prepared.preparation }),
                    });
                },
            });
            await recordAudit({
                event: "rollout",
                result: "started",
                actor: clientKey(request, config),
                stack: name,
                action: "rollout",
                service,
            });
            return redirect(`/stacks/${encodeURIComponent(name)}`, 303);
        } catch (error) {
            if (error instanceof StackBusyError || error instanceof OperationsDisabledError) {
                await recordAudit({
                    event: "rollout",
                    result: "refused",
                    actor: clientKey(request, config),
                    stack: name,
                    action: "rollout",
                    service,
                    detail: error.message,
                });
                return renderRollout(name, csrf, service, {
                    error: { title: "Nothing was run.", message: `${error.message} Nothing was run.` },
                    status: 409,
                });
            }
            throw error;
        }
    }

    type DigestReadinessResult = { ok: true; entries: DigestDeployEntry[] } | { ok: false; reason: string };

    /**
     * Read-only display validation for digest deployment. It intentionally
     * exposes malformed opt-in labels while keeping disabled services absent.
     */
    async function collectDigestReadiness(context: ProjectContext, requested: string | null, name: string): Promise<DigestReadinessResult> {
        if (!context.project) return { ok: false, reason: "The Compose project identity is not established." };
        const target = {
            project: context.project ?? undefined,
            composeFile: context.composeFile,
            cwd: context.cwd,
            envFile: context.envFile ?? undefined,
        };
        const factsMap = await provider.serviceDeployFacts(target).catch(() => null);
        if (factsMap === null) {
            return { ok: false, reason: "Docker did not respond, so the digest deployment declaration could not be checked." };
        }
        const compose = await readFileSafe(context.composeFile, config.maxEditBytes).catch(() => null);
        if (!compose) return { ok: false, reason: "The Compose file cannot be read safely for digest deployment validation." };
        const envFileUnsupported = composeDeclaresEnvFile(compose.source);
        const externalCompositionUnsupported = composeDeclaresExternalComposition(compose.source);
        const entries: DigestDeployEntry[] = [];
        const missingRequested = (reason: string): DigestDeployEntry => ({
            service: requested ?? "",
            invalid: false,
            ready: false,
            reason,
            repository: null,
            digestEnv: null,
            currentDigest: null,
            runningImage: null,
            runningImageId: null,
            recoveryDigest: null,
            recoveryImageId: null,
        });
        for (const [service, facts] of [...factsMap].sort(([a], [b]) => a.localeCompare(b))) {
            if (requested !== null && service !== requested) continue;
            const resolved = resolveDigestDeployTarget(service, facts);
            if (resolved.kind === "disabled") {
                if (requested !== null) entries.push(missingRequested("This service does not opt in to digest deployment."));
                continue;
            }
            if (resolved.kind === "invalid") {
                entries.push({
                    service,
                    invalid: true,
                    ready: false,
                    reason: resolved.reason,
                    repository: null,
                    digestEnv: null,
                    currentDigest: null,
                    runningImage: facts.image,
                    runningImageId: null,
                    recoveryDigest: null,
                    recoveryImageId: null,
                });
                continue;
            }
            const declaration = resolved.declaration;
            let ready = true;
            let reason: string | null = null;
            let runningImage: string | null = null;
            let runningImageId: string | null = null;
            if (envFileUnsupported) {
                ready = false;
                reason = "Compose env_file declarations cannot be proven safely by digest deployment.";
            } else if (externalCompositionUnsupported) {
                ready = false;
                reason = "Compose include or extends declarations cannot be proven safely by digest deployment.";
            } else if (!context.envFile) {
                ready = false;
                reason = "This service needs a safe .env file holding its digest variable.";
            } else {
                const env = await readFileSafe(context.envFile, config.maxEditBytes).catch(() => null);
                const envValue = env ? readEnvValue(env.source, declaration.digestEnv) : null;
                if (!env || !envValue?.ok || envValue.value !== declaration.currentDigest) {
                    ready = false;
                    reason = "The digest variable in .env does not control the currently resolved service image.";
                }
            }
            const ids = await provider.runningContainerIds({ ...target, project: context.project ?? undefined, service }).catch(() => null);
            if (ids === null) {
                ready = false;
                reason = "Docker did not respond, so this service's container could not be read.";
            } else if (ids.length !== 1) {
                ready = false;
                reason = "Digest deployment currently requires exactly one running container for the selected service.";
            } else {
                try {
                    const inspected = await inspector.inspect(ids[0]!);
                    const details =
                        inspected.code === 0 && !inspected.timedOut && !inspected.truncated
                            ? parseContainerInspect(inspected.stdout)
                            : null;
                    if (!details?.running) {
                        ready = false;
                        reason = "The running container cannot be inspected reliably.";
                    } else {
                        runningImage = details.image;
                        runningImageId = canonicalImageId(details.imageId);
                        if (!runningImageId) {
                            ready = false;
                            reason = "The running container image ID cannot be identified.";
                        }
                    }
                } catch {
                    ready = false;
                    reason = "The running container cannot be inspected reliably.";
                }
            }
            const repositoryPrefix = `${declaration.repository}@`;
            const runningDigest =
                runningImage?.startsWith(repositoryPrefix) && isImageDigest(runningImage.slice(repositoryPrefix.length))
                    ? runningImage.slice(repositoryPrefix.length)
                    : null;
            let recoveryDigest: string | null = null;
            let recoveryImageId: string | null = null;
            let protectedRecoveryImageId: string | null = null;
            let usedProspectiveRecovery = false;
            let lastRequestedDigest: string | null = null;
            let lastPhase: string | null = null;
            let lastOutcome: string | null = null;
            let lastUpdatedAt: string | null = null;
            const stateRead = await readDigestDeployState(stacksRoot, name, service).catch(() => ({ kind: "unreadable" as const }));
            if (stateRead.kind === "unreadable") {
                ready = false;
                reason = "The digest deployment recovery record cannot be read, so deployment is refused conservatively.";
            } else if (stateRead.kind === "ok") {
                if (stateRead.state.project !== context.project || stateRead.state.repository !== declaration.repository) {
                    ready = false;
                    reason = "The existing recovery record does not match this project and repository.";
                } else if (!stateRead.state.recoveryDigest || !stateRead.state.recoveryImageId) {
                    ready = false;
                    reason = "The existing recovery record is incomplete, so deployment is refused conservatively.";
                } else {
                    recoveryDigest = stateRead.state.recoveryDigest;
                    recoveryImageId = stateRead.state.recoveryImageId;
                    protectedRecoveryImageId = recoveryImageId;
                    // A missing predecessor must not block a different deployment
                    // when the verified artifact still running can become the
                    // recovery point. Display keeps the recorded predecessor;
                    // this identity is only the readiness protection check.
                    if (
                        (stateRead.state.outcome === "deployed" || stateRead.state.outcome === "healthy") &&
                        stateRead.state.targetImageId !== null &&
                        runningDigest === stateRead.state.requestedDigest &&
                        runningImageId === stateRead.state.targetImageId
                    ) {
                        protectedRecoveryImageId = stateRead.state.targetImageId;
                        usedProspectiveRecovery = true;
                    }
                    lastRequestedDigest = stateRead.state.requestedDigest;
                    lastPhase = stateRead.state.phase;
                    lastOutcome = stateRead.state.outcome;
                    lastUpdatedAt = stateRead.state.updatedAt;
                }
            } else {
                recoveryDigest = runningDigest;
                recoveryImageId = recoveryDigest ? runningImageId : null;
                protectedRecoveryImageId = recoveryImageId;
                if (!recoveryDigest || !recoveryImageId) {
                    ready = false;
                    reason =
                        "The running image is not identified as an immutable digest of the declared repository, so no recovery point can be established.";
                }
            }
            let sameDigestRecoveryMissing = false;
            const inspectLocalImage = async (imageId: string): Promise<boolean> => {
                try {
                    const inspected = await provider.inspectImages([imageId]);
                    const images =
                        inspected.code === 0 && !inspected.timedOut && !inspected.truncated ? parseImageInspect(inspected.stdout) : [];
                    return images.length === 1 && canonicalImageId(images[0]!.id) === imageId;
                } catch {
                    return false;
                }
            };
            if (protectedRecoveryImageId && !(await inspectLocalImage(protectedRecoveryImageId))) {
                ready = false;
                reason = "The protected recovery image cannot be inspected locally, so deployment is refused.";
            }
            if (
                usedProspectiveRecovery &&
                recoveryImageId &&
                recoveryImageId !== protectedRecoveryImageId &&
                !(await inspectLocalImage(recoveryImageId))
            ) {
                sameDigestRecoveryMissing = true;
            }
            entries.push({
                service,
                invalid: false,
                ready,
                reason,
                repository: declaration.repository,
                digestEnv: declaration.digestEnv,
                currentDigest: declaration.currentDigest,
                runningImage,
                runningImageId,
                runningDigest,
                recoveryDigest,
                recoveryImageId,
                sameDigestRecoveryMissing,
                lastRequestedDigest,
                lastPhase,
                lastOutcome,
                lastUpdatedAt,
            });
        }
        if (requested !== null && entries.length === 0)
            entries.push(missingRequested("This service is not in the resolved Compose configuration."));
        return { ok: true, entries };
    }

    async function digestManagedSiteReason(context: ProjectContext): Promise<string | null> {
        const gate = await readManagedSiteManifestGate(context.cwd);
        return gate.kind === "valid" ? "Managed website runtimes are not eligible for manual digest deployment." : null;
    }

    async function renderDigestDeploy(
        name: string,
        csrf: string,
        service: string | null,
        options: { notice?: { kind: NoteKind; text: string }; error?: { title: string; message: string }; status?: number } = {},
    ): Promise<Response> {
        const context = await resolveProjectContext(stacksRoot, name, provider);
        if (context.kind === "invalid") throw new StackError(ENV_NOT_REGULAR, 409);
        if (context.kind === "ambiguous") {
            throw new StackError("The panel cannot tell which Docker Compose project belongs to this stack.", 409);
        }
        if (context.kind === "unavailable") {
            throw new StackError("Docker did not respond, so digest deployment readiness could not be checked.", 503);
        }
        if (context.kind === "absent") {
            throw new StackError("This stack is not deployed yet. Initial digest deployment is not supported.", 409);
        }
        const managedReason = await digestManagedSiteReason(context);
        if (managedReason) throw new StackError(managedReason, 409);
        const readiness = await collectDigestReadiness(context, service, name);
        if (!readiness.ok) throw new StackError(readiness.reason, 503);
        return htmlResponse(
            digestDeployPage({
                stack: name,
                csrf,
                service,
                entries: readiness.entries,
                busy: operations.forStack(name)?.status === "running",
                notice: options.notice,
                error: options.error,
                access,
                instanceName: config.instanceName || undefined,
                timezone: config.timeZone || undefined,
                nav: await sidebarNav("stacks", name),
            }),
            options.status ?? 200,
        );
    }

    async function handleDigestDeployStart(request: Request, name: string, session: Session): Promise<Response> {
        const csrf = session.csrf;
        const back = `/stacks/${encodeURIComponent(name)}/deploy-image`;
        const guard = await guardedForm(request, session, { back });
        if (!guard.ok) return guard.response;
        const form = guard.form;
        const service = (form.get("service") ?? "").trim();
        const digest = (form.get("digest") ?? "").trim();
        if (!isComposeServiceName(service)) {
            return renderDigestDeploy(name, csrf, null, {
                error: { title: "Nothing was run.", message: "This service name is not valid." },
                status: 400,
            });
        }
        if (!isImageDigest(digest)) {
            return renderDigestDeploy(name, csrf, service, {
                error: { title: "Nothing was run.", message: "The requested digest must be one full lowercase sha256 digest." },
                status: 400,
            });
        }
        const context = await resolveProjectContext(stacksRoot, name, provider);
        if (context.kind === "invalid") throw new StackError(ENV_NOT_REGULAR, 409);
        if (context.kind === "ambiguous") {
            throw new StackError("The panel cannot tell which Docker Compose project belongs to this stack. Nothing was run.", 409);
        }
        if (context.kind === "unavailable") {
            throw new StackError("Docker did not respond, so the panel could not check this stack. Nothing was run.", 503);
        }
        if (context.kind === "absent") {
            throw new StackError("This stack is not deployed yet. Initial digest deployment is not supported.", 409);
        }
        const managedReason = await digestManagedSiteReason(context);
        if (managedReason) throw new StackError(`${managedReason} Nothing was run.`, 409);
        const readiness = await collectDigestReadiness(context, service, name);
        const entry = readiness.ok ? readiness.entries.find((item) => item.service === service) : undefined;
        const sameDigestNeedsMissingPredecessor = entry?.ready && entry.sameDigestRecoveryMissing && digest === entry.runningDigest;
        if (!readiness.ok || !entry?.ready || sameDigestNeedsMissingPredecessor) {
            const reason = sameDigestNeedsMissingPredecessor
                ? "Redeploying the current digest cannot establish recovery while its recorded recovery image is missing; deploy a different digest or restore that image first."
                : readiness.ok
                  ? (entry?.reason ?? "This service is not ready for digest deployment.")
                  : readiness.reason;
            await recordAudit({
                event: "deploy",
                result: "refused",
                actor: clientKey(request, config),
                stack: name,
                action: "digest-deploy",
                service,
                detail: reason,
            });
            return renderDigestDeploy(name, csrf, service, {
                error: { title: "Nothing was run.", message: reason },
                status: readiness.ok ? 409 : 503,
            });
        }
        if (!sessions.isActive(session.id)) {
            await recordAudit({
                event: "deploy",
                result: "refused",
                actor: clientKey(request, config),
                stack: name,
                action: "digest-deploy",
                service,
                detail: "session ended",
            });
            return sessionEnded();
        }
        try {
            if (aboutRoutes.isPending()) throw new OperationsDisabledError(SELF_UPDATE_RUNNING);
            operations.startDigestDeploy({
                stack: name,
                service,
                project: context.project ?? undefined,
                run: async ({ onOutput, record }) => {
                    if (aboutRoutes.isPending()) throw new OperationsDisabledError(SELF_UPDATE_RUNNING);
                    return runDigestDeploy({
                        root: stacksRoot,
                        stack: name,
                        service,
                        digest,
                        maxBytes: config.maxEditBytes,
                        commandTimeoutMs: config.operationTimeoutMs,
                        backupRetain: config.backupRetain,
                        resolveContext: () => resolveProjectContext(stacksRoot, name, provider),
                        provider,
                        inspector,
                        onOutput,
                        record,
                        isShuttingDown: () => shuttingDown || operations.isShuttingDown(),
                        isSessionActive: () => sessions.isActive(session.id),
                    });
                },
            });
            await recordAudit({
                event: "deploy",
                result: "started",
                actor: clientKey(request, config),
                stack: name,
                action: "digest-deploy",
                service,
                detail: `${entry.repository}@${digest}`,
            });
            return redirect(`/stacks/${encodeURIComponent(name)}`, 303);
        } catch (error) {
            if (error instanceof StackBusyError || error instanceof OperationsDisabledError) {
                await recordAudit({
                    event: "deploy",
                    result: "refused",
                    actor: clientKey(request, config),
                    stack: name,
                    action: "digest-deploy",
                    service,
                    detail: error.message,
                });
                return renderDigestDeploy(name, csrf, service, {
                    error: { title: "Nothing was run.", message: `${error.message} Nothing was run.` },
                    status: 409,
                });
            }
            throw error;
        }
    }

    function sseError(error: unknown): Response {
        if (error instanceof StackError) return plain(error.message, error.status);
        console.error("Internal error", error);
        return plain("Internal error.", 500);
    }

    const machineRoute = createManagedSiteMachineRoutes({
        audit,
        operations,
        clientKey: (request) => clientKey(request, config),
        managedSiteStackDir,
        readManagedSiteManifest,
        executeManagedSiteDeploy,
        executeManagedSiteBackup,
        assertSelfUpdateIdle: () => {
            if (aboutRoutes.isPending()) throw new OperationsDisabledError(SELF_UPDATE_RUNNING);
        },
        ciCheckVerifier: options.ciCheckVerifier,
        backupTriggerCheckVerifier: options.backupTriggerCheckVerifier,
    });

    async function fetch(request: Request): Promise<Response> {
        const url = new URL(request.url);
        const method = request.method.toUpperCase();

        // Reject an unexpected Host before any routing. Health probes are
        // exempt so infrastructure checks with a service-name Host still work.
        if (url.pathname !== "/health/live" && !isAllowedHost(request, config)) {
            return plain("Invalid Host header.", 400);
        }

        if (url.pathname === "/health/live") {
            if (method !== "GET") return methodNotAllowed("GET");
            return new Response("ok", { headers: { "Content-Type": "text/plain; charset=utf-8", ...BASE_HEADERS } });
        }
        if (url.pathname === "/styles.css") {
            if (method !== "GET") return methodNotAllowed("GET");
            return new Response(Bun.file(new URL("../public/style.css", import.meta.url)), {
                headers: { "Content-Type": "text/css; charset=utf-8", ...BASE_HEADERS },
            });
        }
        if (url.pathname === "/app.js") {
            if (method !== "GET") return methodNotAllowed("GET");
            return new Response(Bun.file(new URL("../public/app.js", import.meta.url)), {
                headers: { "Content-Type": "text/javascript; charset=utf-8", ...BASE_HEADERS },
            });
        }
        const brandFile = BRAND_FILES[url.pathname];
        if (brandFile) {
            if (method !== "GET") return methodNotAllowed("GET");
            return new Response(Bun.file(new URL(`../public/${brandFile.file}`, import.meta.url)), {
                headers: { "Content-Type": brandFile.type, ...BASE_HEADERS },
            });
        }
        if (url.pathname === "/login") {
            if (method === "GET") return handleLoginGet(request);
            if (method === "POST") return handleLoginPost(request);
            return methodNotAllowed("GET, POST");
        }

        // Machine routes use their own credential gate before browser sessions.
        const machineResponse = machineRoute(request, url.pathname, method);
        if (machineResponse) return machineResponse;

        const opEventsMatch = /^\/stacks\/([^/]+)\/operations\/events$/.exec(url.pathname);
        const logEventsMatch = /^\/stacks\/([^/]+)\/logs\/events$/.exec(url.pathname);
        const isEventStream = opEventsMatch !== null || logEventsMatch !== null;
        // The Live refresh replaces page fragments: a login page would end up
        // inside the statistics, so this endpoint answers 401 like an event
        // stream instead of redirecting.
        const isServerStats = url.pathname === "/server/stats";

        // Everything below requires an authenticated session. Event streams
        // answer 401 instead of a login redirect so clients do not parse HTML.
        const cookies = parseCookies(request.headers.get("cookie"));
        const id = cookies[SESSION_COOKIE];
        const session = id ? sessions.get(id) : null;
        if (!session) {
            if (isEventStream || isServerStats) return plain("Unauthorized", 401);
            if (method === "GET" || method === "HEAD") return redirect("/login", 302);
            return sessionEnded();
        }

        if (isEventStream) {
            if (method !== "GET") return methodNotAllowed("GET");
            try {
                if (opEventsMatch) return await handleOperationEvents(decodeName(opEventsMatch[1]!), request, session.id);
                return await handleLogsEvents(decodeName(logEventsMatch![1]!), request, session.id);
            } catch (error) {
                return sseError(error);
            }
        }

        if (url.pathname === "/logout") {
            if (method !== "POST") return methodNotAllowed("POST");
            const guard = await guardedForm(request, session, { back: "/" });
            if (!guard.ok) return guard.response;
            sessions.destroy(session.id);
            closeSessionStreams(session.id);
            await recordAudit({ event: "logout", result: "success", actor: clientKey(request, config) });
            const response = redirect("/login", 303);
            response.headers.append("Set-Cookie", clearedSessionCookie(cookieSecureFor(request, config)));
            return response;
        }

        if (url.pathname === "/new-site/preview") {
            if (method !== "POST") return methodNotAllowed("POST");
            try {
                return await handlePreviewSite(request, session);
            } catch (error) {
                return routeError(error, session.csrf, "/new-site");
            }
        }
        if (url.pathname === "/new-site") {
            if (method === "POST") {
                try {
                    return await handleCreateSite(request, session);
                } catch (error) {
                    return routeError(error, session.csrf, "/new-site");
                }
            }
            if (method === "GET") return renderNewSite(session.csrf);
            return methodNotAllowed("GET, POST");
        }
        if (url.pathname === "/new-stack") {
            if (method === "POST") return handleCreate(request, session);
            if (method === "GET") return renderCreate(session.csrf, undefined, undefined, 200, stackRecipe(url.searchParams.get("recipe")));
            return methodNotAllowed("GET, POST");
        }
        const editMatch = /^\/stacks\/([^/]+)\/edit$/.exec(url.pathname);
        if (editMatch && method !== "GET" && method !== "HEAD") {
            if (method !== "POST") return methodNotAllowed("GET, POST");
            try {
                return await handleSave(request, decodeName(editMatch[1]!), session);
            } catch (error) {
                return routeError(error, session.csrf, safeName(editMatch[1]!));
            }
        }
        const backupsMatch = /^\/stacks\/([^/]+)\/backups\/purge$/.exec(url.pathname);
        if (backupsMatch) {
            if (method !== "POST") return methodNotAllowed("POST");
            try {
                return await handleBackupPurge(request, decodeName(backupsMatch[1]!), session);
            } catch (error) {
                return routeError(error, session.csrf, safeName(backupsMatch[1]!));
            }
        }
        const regenerateMatch = /^\/stacks\/([^/]+)\/regenerate$/.exec(url.pathname);
        if (regenerateMatch) {
            if (method !== "POST") return methodNotAllowed("POST");
            try {
                return await handleRegenerate(request, decodeName(regenerateMatch[1]!), session);
            } catch (error) {
                return routeError(error, session.csrf, safeName(regenerateMatch[1]!));
            }
        }
        const baselineMatch = /^\/stacks\/([^/]+)\/baseline$/.exec(url.pathname);
        if (baselineMatch) {
            if (method !== "POST") return methodNotAllowed("POST");
            try {
                return await handleBaseline(request, decodeName(baselineMatch[1]!), session);
            } catch (error) {
                return routeError(error, session.csrf, safeName(baselineMatch[1]!));
            }
        }
        const backupAcknowledgeMatch = /^\/stacks\/([^/]+)\/backup\/acknowledge$/.exec(url.pathname);
        if (backupAcknowledgeMatch) {
            if (method !== "POST") return methodNotAllowed("POST");
            try {
                return await handleBackupAcknowledge(request, decodeName(backupAcknowledgeMatch[1]!), session);
            } catch (error) {
                return routeError(error, session.csrf, safeName(backupAcknowledgeMatch[1]!));
            }
        }
        const backupCheckMatch = /^\/stacks\/([^/]+)\/backup\/check$/.exec(url.pathname);
        if (backupCheckMatch) {
            if (method !== "POST") return methodNotAllowed("POST");
            try {
                return await handleRepositoryCheck(request, decodeName(backupCheckMatch[1]!), session);
            } catch (error) {
                return routeError(error, session.csrf, safeName(backupCheckMatch[1]!));
            }
        }
        const backupRetentionMatch = /^\/stacks\/([^/]+)\/backup\/retention$/.exec(url.pathname);
        if (backupRetentionMatch) {
            if (method !== "POST") return methodNotAllowed("POST");
            try {
                return await handleRetentionPreview(request, decodeName(backupRetentionMatch[1]!), session);
            } catch (error) {
                return routeError(error, session.csrf, safeName(backupRetentionMatch[1]!));
            }
        }
        const backupMatch = /^\/stacks\/([^/]+)\/backup$/.exec(url.pathname);
        if (backupMatch) {
            if (method !== "POST") return methodNotAllowed("POST");
            try {
                return await handleBackup(request, decodeName(backupMatch[1]!), session);
            } catch (error) {
                return routeError(error, session.csrf, safeName(backupMatch[1]!));
            }
        }
        const restoreMatch = /^\/stacks\/([^/]+)\/restore$/.exec(url.pathname);
        if (restoreMatch) {
            if (method !== "POST") return methodNotAllowed("POST");
            try {
                return await handleRestore(request, decodeName(restoreMatch[1]!), session);
            } catch (error) {
                return routeError(error, session.csrf, safeName(restoreMatch[1]!));
            }
        }
        const deployAcknowledgeMatch = /^\/stacks\/([^/]+)\/deploy\/acknowledge$/.exec(url.pathname);
        if (deployAcknowledgeMatch) {
            if (method !== "POST") return methodNotAllowed("POST");
            try {
                return await handleDeployAcknowledge(request, decodeName(deployAcknowledgeMatch[1]!), session);
            } catch (error) {
                return routeError(error, session.csrf, safeName(deployAcknowledgeMatch[1]!));
            }
        }
        const deployMatch = /^\/stacks\/([^/]+)\/deploy$/.exec(url.pathname);
        if (deployMatch) {
            if (method !== "POST") return methodNotAllowed("POST");
            try {
                return await handleDeploy(request, decodeName(deployMatch[1]!), session);
            } catch (error) {
                return routeError(error, session.csrf, safeName(deployMatch[1]!));
            }
        }
        const digestDeployMatch = /^\/stacks\/([^/]+)\/deploy-image$/.exec(url.pathname);
        if (digestDeployMatch && method !== "GET" && method !== "HEAD") {
            if (method !== "POST") return methodNotAllowed("GET, POST");
            try {
                return await handleDigestDeployStart(request, decodeName(digestDeployMatch[1]!), session);
            } catch (error) {
                return routeError(error, session.csrf, safeName(digestDeployMatch[1]!));
            }
        }
        const operationsMatch = /^\/stacks\/([^/]+)\/operations$/.exec(url.pathname);
        if (operationsMatch) {
            if (method !== "POST") return methodNotAllowed("POST");
            try {
                return await handleOperation(request, decodeName(operationsMatch[1]!), session);
            } catch (error) {
                return routeError(error, session.csrf, safeName(operationsMatch[1]!));
            }
        }
        const imageCheckMatch = /^\/stacks\/([^/]+)\/image-check$/.exec(url.pathname);
        if (imageCheckMatch) {
            if (method !== "POST") return methodNotAllowed("POST");
            try {
                return await handleImageCheck(request, decodeName(imageCheckMatch[1]!), session);
            } catch (error) {
                return routeError(error, session.csrf, safeName(imageCheckMatch[1]!));
            }
        }
        const rolloutMatch = /^\/stacks\/([^/]+)\/rollout$/.exec(url.pathname);
        if (rolloutMatch && method !== "GET" && method !== "HEAD") {
            if (method !== "POST") return methodNotAllowed("GET, POST");
            try {
                return await handleRolloutStart(request, decodeName(rolloutMatch[1]!), session);
            } catch (error) {
                return routeError(error, session.csrf, safeName(rolloutMatch[1]!));
            }
        }
        const toolboxMatch = /^\/stacks\/([^/]+)\/actions$/.exec(url.pathname);
        if (toolboxMatch && method !== "GET" && method !== "HEAD") {
            if (method !== "POST") return methodNotAllowed("GET, POST");
            try {
                return await handleToolboxAction(request, decodeName(toolboxMatch[1]!), session);
            } catch (error) {
                return routeError(error, session.csrf, safeName(toolboxMatch[1]!));
            }
        }
        const commandExecuteMatch = /^\/stacks\/([^/]+)\/commands\/([^/]+)\/execute$/.exec(url.pathname);
        if (commandExecuteMatch) {
            if (method !== "POST") return methodNotAllowed("POST");
            try {
                return await commandRoutes.execute(
                    request,
                    session,
                    decodeName(commandExecuteMatch[1]!),
                    decodeName(commandExecuteMatch[2]!),
                );
            } catch (error) {
                return routeError(error, session.csrf, safeName(commandExecuteMatch[1]!));
            }
        }
        const commandDeleteMatch = /^\/stacks\/([^/]+)\/commands\/([^/]+)\/history\/delete$/.exec(url.pathname);
        if (commandDeleteMatch) {
            if (method !== "POST") return methodNotAllowed("POST");
            try {
                return await commandRoutes.deleteEntry(
                    request,
                    session,
                    decodeName(commandDeleteMatch[1]!),
                    decodeName(commandDeleteMatch[2]!),
                );
            } catch (error) {
                return routeError(error, session.csrf, safeName(commandDeleteMatch[1]!));
            }
        }
        const commandClearMatch = /^\/stacks\/([^/]+)\/commands\/([^/]+)\/history\/clear$/.exec(url.pathname);
        if (commandClearMatch) {
            if (method !== "POST") return methodNotAllowed("POST");
            try {
                return await commandRoutes.clear(request, session, decodeName(commandClearMatch[1]!), decodeName(commandClearMatch[2]!));
            } catch (error) {
                return routeError(error, session.csrf, safeName(commandClearMatch[1]!));
            }
        }
        const caddyAttachMatch = /^\/stacks\/([^/]+)\/domains\/attach$/.exec(url.pathname);
        if (caddyAttachMatch) {
            if (method !== "POST") return methodNotAllowed("POST");
            try {
                return await handleCaddyAttach(request, decodeName(caddyAttachMatch[1]!), session);
            } catch (error) {
                return routeError(error, session.csrf, safeName(caddyAttachMatch[1]!));
            }
        }
        const caddyDetachMatch = /^\/stacks\/([^/]+)\/domains\/detach$/.exec(url.pathname);
        if (caddyDetachMatch) {
            if (method !== "POST") return methodNotAllowed("POST");
            try {
                return await handleCaddyDetach(request, decodeName(caddyDetachMatch[1]!), session);
            } catch (error) {
                return routeError(error, session.csrf, safeName(caddyDetachMatch[1]!));
            }
        }
        if (url.pathname === "/about/check" || url.pathname === "/about/update") {
            if (method !== "POST") return methodNotAllowed("POST");
            try {
                return url.pathname === "/about/check"
                    ? await handleSelfUpdateCheck(request, session)
                    : await handleSelfUpdateStart(request, session);
            } catch (error) {
                return routeError(error, session.csrf);
            }
        }
        if (url.pathname === "/server/maintenance") {
            if (method !== "POST") return methodNotAllowed("POST");
            try {
                return await handleMaintenanceStart(request, session);
            } catch (error) {
                return routeError(error, session.csrf);
            }
        }
        if (url.pathname === "/server/images/review") {
            if (method !== "POST") return methodNotAllowed("POST");
            try {
                return await handleImageRemovalReview(request, session);
            } catch (error) {
                return routeError(error, session.csrf);
            }
        }
        if (url.pathname === "/server/images/remove") {
            if (method !== "POST") return methodNotAllowed("POST");
            try {
                return await handleImageRemovalStart(request, session);
            } catch (error) {
                return routeError(error, session.csrf);
            }
        }
        if (url.pathname === "/server/volumes/review") {
            if (method !== "POST") return methodNotAllowed("POST");
            try {
                return await handleVolumeRemovalReview(request, session);
            } catch (error) {
                return routeError(error, session.csrf);
            }
        }
        if (url.pathname === "/server/volumes/remove") {
            if (method !== "POST") return methodNotAllowed("POST");
            try {
                return await handleVolumeRemovalStart(request, session);
            } catch (error) {
                return routeError(error, session.csrf);
            }
        }
        if (url.pathname === "/updates/check") {
            if (method !== "POST") return methodNotAllowed("POST");
            try {
                return await updatesRoutes.check(request, session);
            } catch (error) {
                return routeError(error, session.csrf);
            }
        }
        if (method !== "GET" && method !== "HEAD") return methodNotAllowed("GET");

        try {
            if (url.pathname === "/") return await renderStackList(session.csrf);
            if (url.pathname === "/updates") return await updatesRoutes.render(session, url.searchParams.get("filter"));
            if (url.pathname === "/about") {
                // Fixed message only: the query flag is never reflected.
                const notice =
                    url.searchParams.get("checked") === "1"
                        ? { kind: "success" as const, text: "Checked: the latest image of this tag is downloaded." }
                        : undefined;
                return await renderAbout(session.csrf, { notice });
            }
            if (url.pathname === "/server/stats") {
                const response = await handleServerStats(parseMemoryTotalParam(url.searchParams.get("mem")));
                return method === "HEAD" ? withoutBody(response) : response;
            }
            if (url.pathname === "/server/maintenance/status") {
                const response = maintenanceStatus();
                return method === "HEAD" ? withoutBody(response) : response;
            }
            if (url.pathname === "/server") return await renderServer(session.csrf, request);
            if (url.pathname === "/audit") return await renderAudit(session.csrf, url.searchParams.get("period"));
            if (url.pathname === "/access") return await renderAccess(session.csrf, request);
            if (url.pathname === "/containers")
                return await renderContainers(session.csrf, parseContainerFilter(url.searchParams.get("state")));
            const containerLogsMatch = /^\/containers\/([^/]+)\/logs$/.exec(url.pathname);
            if (containerLogsMatch) {
                const response = await handleContainerLogs(decodeName(containerLogsMatch[1]!), url.searchParams.get("tail"));
                return method === "HEAD" ? withoutBody(response) : response;
            }
            const containerDetailMatch = /^\/containers\/([^/]+)$/.exec(url.pathname);
            if (containerDetailMatch) return await renderContainerDetail(decodeName(containerDetailMatch[1]!), session.csrf);
            if (editMatch) {
                // Fixed message only: the query flag is never reflected.
                const notice = url.searchParams.get("purged") === "1" ? { kind: "success" as const, text: "Backups deleted." } : undefined;
                return await renderEdit(decodeName(editMatch[1]!), session.csrf, { notice });
            }
            const logSnapshotMatch = /^\/stacks\/([^/]+)\/logs$/.exec(url.pathname);
            if (logSnapshotMatch) {
                const response = await handleLogsSnapshot(decodeName(logSnapshotMatch[1]!), session.id, url.searchParams);
                return method === "HEAD" ? withoutBody(response) : response;
            }
            const commandMatch = /^\/stacks\/([^/]+)\/commands\/([^/]+)$/.exec(url.pathname);
            if (commandMatch) {
                try {
                    return await commandRoutes.render(
                        session,
                        decodeName(commandMatch[1]!),
                        decodeName(commandMatch[2]!),
                        url.searchParams,
                    );
                } catch (error) {
                    return routeError(error, session.csrf, safeName(commandMatch[1]!));
                }
            }
            if (toolboxMatch) return await renderToolbox(decodeName(toolboxMatch[1]!), session.csrf);
            if (digestDeployMatch) {
                const serviceParam = url.searchParams.get("service");
                if (serviceParam !== null && !isComposeServiceName(serviceParam)) {
                    return await renderDigestDeploy(decodeName(digestDeployMatch[1]!), session.csrf, null, {
                        error: { title: "Not found.", message: "This service name is not valid." },
                        status: 400,
                    });
                }
                return await renderDigestDeploy(decodeName(digestDeployMatch[1]!), session.csrf, serviceParam || null);
            }
            if (rolloutMatch) {
                const serviceParam = url.searchParams.get("service");
                if (serviceParam !== null && !isComposeServiceName(serviceParam)) {
                    return await renderRollout(decodeName(rolloutMatch[1]!), session.csrf, null, {
                        error: { title: "Not found.", message: "This service name is not valid." },
                        status: 400,
                    });
                }
                return await renderRollout(decodeName(rolloutMatch[1]!), session.csrf, serviceParam || null);
            }
            const backupSnapshotsMatch = /^\/stacks\/([^/]+)\/backup\/snapshots$/.exec(url.pathname);
            if (backupSnapshotsMatch) {
                try {
                    return await renderBackupSnapshots(decodeName(backupSnapshotsMatch[1]!), session.csrf);
                } catch (error) {
                    return routeError(error, session.csrf, safeName(backupSnapshotsMatch[1]!));
                }
            }
            const detailMatch = /^\/stacks\/([^/]+)$/.exec(url.pathname);
            if (detailMatch) {
                // Fixed messages only: the query flag is never reflected.
                const saved = url.searchParams.get("saved");
                const notice =
                    url.searchParams.get("created") === "1"
                        ? {
                              kind: "success" as const,
                              text: "Stack created. No containers were started. Use Up when you are ready to deploy.",
                          }
                        : saved === "1"
                          ? {
                                kind: "success" as const,
                                text: "Saved. The running containers are unchanged: use Up to apply the new configuration.",
                            }
                          : saved === "0"
                            ? { kind: "info" as const, text: "No changes to save: the files on disk already match." }
                            : url.searchParams.get("attached") === "1"
                              ? { kind: "success" as const, text: "Domain attached. Caddy reloaded with the new site." }
                              : url.searchParams.get("detached") === "1"
                                ? { kind: "success" as const, text: "Domain detached. Caddy reloaded without it." }
                                : undefined;
                return await renderStackDetail(decodeName(detailMatch[1]!), session.csrf, notice, 200, url.searchParams);
            }
            return htmlResponse(
                messagePage(
                    "Not found",
                    "This page does not exist.",
                    { href: "/", label: "← Back to all stacks" },
                    pageChrome(session.csrf),
                ),
                404,
            );
        } catch (error) {
            return routeError(error, session.csrf);
        }
    }

    return {
        fetch,
        operations,
        images: imageCheck,
        logs,
        maintenance,
        sseSubscriptions: () => activeSse,
        beginShutdown: async (graceMs: number) => {
            // Refuse everything synchronously first: no new mutation, save or
            // follow can slip in while the drains below are awaited.
            shuttingDown = true;
            shutdownController.abort();
            operations.refuseNew();
            logs.refuseNew();
            maintenance.refuseNew();
            // One shared deadline for operations, saves, checks and follows; unresolved work stays
            // unknown and is never reported as done.
            let timer: ReturnType<typeof setTimeout> | undefined;
            try {
                await Promise.race([
                    Promise.allSettled([
                        logs.shutdown(graceMs),
                        operations.shutdown(graceMs),
                        maintenance.shutdown(graceMs),
                        imageCheck.shutdown(graceMs),
                        ...saves,
                    ]),
                    new Promise<void>((resolve) => {
                        timer = setTimeout(resolve, graceMs);
                    }),
                ]);
            } finally {
                clearTimeout(timer);
            }
        },
    };
}
