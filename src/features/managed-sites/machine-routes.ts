import type { AuditLog } from "../../audit.ts";
import { StackBusyError } from "../../locks.ts";
import { MachineAuthLimiter, machineRequestToken, verifyMachineToken, type MachineDigestCheck } from "../../machine-credential.ts";
import { readManagedSiteBackupAttempt } from "../../managed-site-backup.ts";
import {
    MANAGED_SITE_BACKUP_TRIGGER_MAX_BODY_BYTES,
    acceptManagedSiteBackupTriggerNonce,
    checkManagedSiteBackupTriggerVerifier,
    initialManagedSiteBackupTriggerState,
    managedSiteBackupFreshness,
    managedSiteBackupTriggerNonceSeen,
    parseManagedSiteBackupTriggerBody,
    readManagedSiteBackupTriggerState,
    recordBackupTriggerFact,
    writeManagedSiteBackupTriggerState,
    type ManagedSiteBackupTriggerResult,
} from "../../managed-site-backup-trigger.ts";
import {
    MANAGED_SITE_CI_MAX_BODY_BYTES,
    acceptManagedSiteCiNonce,
    checkManagedSiteCiVerifier,
    initialManagedSiteCiState,
    managedSiteCiNonceSeen,
    parseManagedSiteCiBody,
    readManagedSiteCiState,
    verifyManagedSiteCiToken,
    writeManagedSiteCiState,
} from "../../managed-site-ci.ts";
import { MANAGED_SITE_PENDING_MESSAGE, pendingDeployAttempt, readBaseline } from "../../managed-site-deploy.ts";
import type { ManagedSiteManifest, ManagedSiteManifestResult } from "../../managed-site.ts";
import { OperationsDisabledError, type AppActionOutcome, type OperationManager } from "../../operations.ts";
import { isValidStackName } from "../../caddy.ts";
import { BASE_HEADERS, methodNotAllowed, readTextLimited, safeName } from "../../web/http.ts";

export interface ManagedSiteExecution {
    name: string;
    manifest: ManagedSiteManifest;
    onOutput: (chunk: string) => void;
}

export interface ManagedSiteDeployExecution extends ManagedSiteExecution {
    record: (detail: { containerId?: string; imageId?: string; revision?: string }) => void;
    /** CI-triggered deploy: the ref tip must equal this commit (ADR 0050). */
    expectedReleaseId?: string;
}

interface MachineRoutesOptions {
    audit: Pick<AuditLog, "record">;
    operations: Pick<OperationManager, "startDeploy" | "startBackup">;
    clientKey: (request: Request) => string;
    managedSiteStackDir: (name: string) => Promise<string>;
    readManagedSiteManifest: (stackDir: string) => Promise<ManagedSiteManifestResult>;
    executeManagedSiteDeploy: (input: ManagedSiteDeployExecution) => Promise<AppActionOutcome>;
    executeManagedSiteBackup: (input: ManagedSiteExecution) => Promise<AppActionOutcome>;
    assertSelfUpdateIdle: () => void;
    ciCheckVerifier?: (stackDir: string) => Promise<MachineDigestCheck>;
    backupTriggerCheckVerifier?: (stackDir: string) => Promise<MachineDigestCheck>;
}

/** Machine endpoint answer: bounded JSON, never a rendered page. */
function machineJson(body: Record<string, unknown>, status: number): Response {
    return new Response(`${JSON.stringify(body)}\n`, {
        status,
        headers: { "Content-Type": "application/json; charset=utf-8", ...BASE_HEADERS },
    });
}

export function createManagedSiteMachineRoutes({
    audit,
    operations,
    clientKey,
    managedSiteStackDir,
    readManagedSiteManifest,
    executeManagedSiteDeploy,
    executeManagedSiteBackup,
    assertSelfUpdateIdle,
    ciCheckVerifier = checkManagedSiteCiVerifier,
    backupTriggerCheckVerifier = checkManagedSiteBackupTriggerVerifier,
}: MachineRoutesOptions) {
    const machineAuth = new MachineAuthLimiter();

    async function refuseMachineAuth(
        event: "deploy" | "backup",
        actor: string,
        name: string,
        detail: string,
        status: 401 | 404 = 401,
        enabled = false,
    ): Promise<Response> {
        const key = `${event}:${name}`;
        const limited = enabled && machineAuth.limited(key);
        if (enabled && !limited) machineAuth.refuse(key);
        await audit.record(
            {
                event,
                result: "refused",
                actor,
                stack: name,
                action: event === "deploy" ? "ci-deploy" : "scheduled-backup",
                detail,
            },
            { noisy: true },
        );
        if (limited) return machineJson({ error: "Too Many Requests" }, 429);
        return machineJson({ error: status === 404 ? "Not Found" : "Unauthorized" }, status);
    }

    /**
     * CI-triggered deploy (ADR 0050). The route authenticates a site-scoped
     * machine token, validates one bounded request and starts the same deploy
     * operation as the browser. It never accepts a session cookie, never parses
     * a body before authentication and never returns output.
     */
    async function handleCiDeploy(request: Request, name: string, method: "GET" | "POST"): Promise<Response> {
        const actor = clientKey(request);
        const token = machineRequestToken(request.headers);
        if (!token) return refuseMachineAuth("deploy", actor, name, "invalid or missing machine credential");

        let stackDir: string;
        try {
            stackDir = await managedSiteStackDir(name);
        } catch {
            return refuseMachineAuth("deploy", actor, name, "the stack could not be located");
        }
        const manifestResult = await readManagedSiteManifest(stackDir);
        if (!manifestResult.ok) return refuseMachineAuth("deploy", actor, name, "the site manifest is unavailable");
        const manifest = manifestResult.manifest;
        if (manifest.owner !== "managed" || !manifest.ci) {
            return refuseMachineAuth("deploy", actor, name, "this site does not declare ci", 404);
        }

        const verifier = await ciCheckVerifier(stackDir);
        if (!verifier.ok) return refuseMachineAuth("deploy", actor, name, "the machine verifier is unavailable", 401, true);
        if (!verifyManagedSiteCiToken(token, verifier.digest)) {
            return refuseMachineAuth("deploy", actor, name, "the machine credential did not verify", 401, true);
        }
        machineAuth.clear(`deploy:${name}`);

        if (method === "GET") {
            const state = await readManagedSiteCiState(stackDir, manifest.siteId);
            if (state.kind === "unreadable") {
                return machineJson({ error: "The CI attempt record cannot be read; inspect it on the host." }, 409);
            }
            const baseline = await readBaseline(stackDir, manifest.siteId);
            return machineJson(
                {
                    siteId: manifest.siteId,
                    ref: manifest.deploy.git.ref,
                    currentRelease: baseline.ok ? baseline.releaseId : null,
                    lastAttempt: state.kind === "ok" ? state.state.lastAttempt : null,
                },
                200,
            );
        }

        const contentType = (request.headers.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase();
        if (contentType !== "application/json") {
            return machineJson({ error: "Content-Type must be application/json." }, 415);
        }
        const source = await readTextLimited(request, MANAGED_SITE_CI_MAX_BODY_BYTES);
        if (source === null) return machineJson({ error: "The request body is larger than the panel accepts." }, 413);
        const parsed = parseManagedSiteCiBody(source, manifest);
        if (!parsed.ok) return machineJson({ error: parsed.reason }, 400);
        const body = parsed.request;

        if (await pendingDeployAttempt(stackDir)) {
            return machineJson({ error: MANAGED_SITE_PENDING_MESSAGE }, 409);
        }
        const pendingBackup = await readManagedSiteBackupAttempt(stackDir);
        if (pendingBackup.kind !== "none") {
            return machineJson({ error: "A previous backup attempt has an unconfirmed outcome. Inspect it before deploying." }, 409);
        }
        const state = await readManagedSiteCiState(stackDir, manifest.siteId);
        if (state.kind === "unreadable") {
            return machineJson({ error: "The CI attempt record cannot be read; inspect it on the host." }, 409);
        }
        if (state.kind === "ok" && managedSiteCiNonceSeen(state.state, body.nonce)) {
            return machineJson({ error: "This request was already accepted; a replay is refused." }, 409);
        }

        try {
            assertSelfUpdateIdle();
            const operation = operations.startDeploy({
                stack: name,
                project: manifest.project,
                run: async ({ onOutput, record }) => {
                    // The authoritative re-check runs under the stack lock.
                    assertSelfUpdateIdle();
                    const currentDir = await managedSiteStackDir(name);
                    const current = await readManagedSiteManifest(currentDir);
                    if (!current.ok) return { refused: current.reason };
                    if (current.manifest.owner !== "managed" || !current.manifest.ci) {
                        return { refused: "This site no longer enables a CI-triggered deploy." };
                    }
                    const currentVerifier = await ciCheckVerifier(currentDir);
                    if (!currentVerifier.ok) return { refused: currentVerifier.reason };
                    if (!verifyManagedSiteCiToken(token, currentVerifier.digest)) {
                        return { refused: "The CI machine credential changed; nothing was run." };
                    }
                    if (await pendingDeployAttempt(currentDir)) return { refused: MANAGED_SITE_PENDING_MESSAGE };
                    const backup = await readManagedSiteBackupAttempt(currentDir);
                    if (backup.kind !== "none") {
                        return { refused: "A previous backup attempt has an unconfirmed outcome. Inspect it before deploying." };
                    }
                    const read = await readManagedSiteCiState(currentDir, current.manifest.siteId);
                    if (read.kind === "unreadable") {
                        return { refused: "The CI attempt record cannot be read; inspect it on the host." };
                    }
                    const base = read.kind === "ok" ? read.state : initialManagedSiteCiState(current.manifest);
                    if (managedSiteCiNonceSeen(base, body.nonce)) {
                        return { refused: "This request was already accepted; a replay is refused." };
                    }
                    const accepted = acceptManagedSiteCiNonce(base, body.nonce, body.timestamp);
                    const recorded = { ...accepted, lastAttempt: { at: body.timestamp, sha: body.sha, result: "accepted" as const } };
                    try {
                        await writeManagedSiteCiState(currentDir, recorded);
                    } catch {
                        return { refused: "The CI attempt record could not be written; nothing was run." };
                    }
                    const decided = (outcome: AppActionOutcome): "refused" | "failed" | "succeeded" =>
                        "refused" in outcome
                            ? "refused"
                            : "intervention" in outcome || "unknown" in outcome
                              ? "failed"
                              : "status" in outcome
                                ? outcome.status === "succeeded"
                                    ? "succeeded"
                                    : "failed"
                                : outcome.code === 0
                                  ? "succeeded"
                                  : "failed";
                    let outcome: AppActionOutcome;
                    try {
                        outcome = await executeManagedSiteDeploy({
                            name,
                            manifest: current.manifest,
                            onOutput,
                            record,
                            expectedReleaseId: body.sha,
                        });
                    } catch (error) {
                        await writeManagedSiteCiState(currentDir, {
                            ...recorded,
                            lastAttempt: { at: body.timestamp, sha: body.sha, result: "failed" },
                        }).catch(() => {});
                        throw error;
                    }
                    const result = decided(outcome);
                    await writeManagedSiteCiState(currentDir, {
                        ...recorded,
                        lastAttempt: { at: body.timestamp, sha: body.sha, result },
                    }).catch(() => {
                        onOutput("The CI attempt record could not be updated; the deploy result stands but the status record is stale.\n");
                    });
                    await audit.record({
                        event: "deploy",
                        result,
                        actor,
                        stack: name,
                        action: "ci-deploy",
                        detail: `site ${current.manifest.siteId}, sha ${body.sha}`,
                    });
                    return outcome;
                },
            });
            await audit.record({
                event: "deploy",
                result: "started",
                actor,
                stack: name,
                action: "ci-deploy",
                detail: `site ${manifest.siteId}, sha ${body.sha}, ${manifest.deploy.git.ref}`,
            });
            return machineJson({ siteId: manifest.siteId, sha: body.sha, operationId: operation.id }, 202);
        } catch (error) {
            if (error instanceof OperationsDisabledError) {
                await audit.record({ event: "deploy", result: "refused", actor, stack: name, action: "ci-deploy", detail: error.message });
                return machineJson({ error: error.message }, 503);
            }
            if (error instanceof StackBusyError) {
                await audit.record({ event: "deploy", result: "refused", actor, stack: name, action: "ci-deploy", detail: error.message });
                return machineJson({ error: error.message }, 409);
            }
            throw error;
        }
    }

    /**
     * Timer-triggered backup (ADR 0051). Authenticates one site-scoped machine
     * token, validates one bounded nonce/timestamp request and starts the same
     * backup operation as the browser button. It accepts no session cookie and
     * returns no output.
     */
    async function handleBackupTrigger(request: Request, name: string, method: "GET" | "POST"): Promise<Response> {
        const actor = clientKey(request);
        const token = machineRequestToken(request.headers);
        if (!token) return refuseMachineAuth("backup", actor, name, "invalid or missing machine credential");

        let stackDir: string;
        try {
            stackDir = await managedSiteStackDir(name);
        } catch {
            return refuseMachineAuth("backup", actor, name, "the stack could not be located");
        }
        const manifestResult = await readManagedSiteManifest(stackDir);
        if (!manifestResult.ok) return refuseMachineAuth("backup", actor, name, "the site manifest is unavailable");
        const manifest = manifestResult.manifest;
        const trigger = manifest.backup?.trigger;
        if (manifest.owner !== "managed" || !trigger) {
            return refuseMachineAuth("backup", actor, name, "this site declares no backup trigger", 404);
        }

        const verifier = await backupTriggerCheckVerifier(stackDir);
        if (!verifier.ok) return refuseMachineAuth("backup", actor, name, "the machine verifier is unavailable", 401, true);
        if (!verifyMachineToken(token, verifier.digest)) {
            return refuseMachineAuth("backup", actor, name, "the machine credential did not verify", 401, true);
        }
        machineAuth.clear(`backup:${name}`);

        if (method === "GET") {
            const state = await readManagedSiteBackupTriggerState(stackDir, manifest.siteId);
            if (state.kind === "unreadable") {
                return machineJson({ error: "The backup trigger record cannot be read; inspect it on the host." }, 409);
            }
            const current = state.kind === "ok" ? state.state : initialManagedSiteBackupTriggerState(manifest.siteId);
            const freshness = managedSiteBackupFreshness(current, trigger.everyHours);
            return machineJson(
                {
                    siteId: manifest.siteId,
                    everyHours: trigger.everyHours,
                    lastAttempt: current.lastAttempt,
                    lastSuccess: current.lastSuccess,
                    lastProof: current.lastProof,
                    overdue: freshness.overdue,
                    dueAt: freshness.dueAt,
                },
                200,
            );
        }

        const contentType = (request.headers.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase();
        if (contentType !== "application/json") {
            return machineJson({ error: "Content-Type must be application/json." }, 415);
        }
        const source = await readTextLimited(request, MANAGED_SITE_BACKUP_TRIGGER_MAX_BODY_BYTES);
        if (source === null) return machineJson({ error: "The request body is larger than the panel accepts." }, 413);
        const parsed = parseManagedSiteBackupTriggerBody(source);
        if (!parsed.ok) return machineJson({ error: parsed.reason }, 400);
        const body = parsed.request;

        if (await pendingDeployAttempt(stackDir)) {
            return machineJson({ error: MANAGED_SITE_PENDING_MESSAGE }, 409);
        }
        const pendingBackup = await readManagedSiteBackupAttempt(stackDir);
        if (pendingBackup.kind !== "none") {
            return machineJson({ error: "A previous backup attempt has an unconfirmed outcome. Inspect it before backing up." }, 409);
        }
        const state = await readManagedSiteBackupTriggerState(stackDir, manifest.siteId);
        if (state.kind === "unreadable") {
            return machineJson({ error: "The backup trigger record cannot be read; inspect it on the host." }, 409);
        }
        if (state.kind === "ok" && managedSiteBackupTriggerNonceSeen(state.state, body.nonce)) {
            return machineJson({ error: "This request was already accepted; a replay is refused." }, 409);
        }

        try {
            assertSelfUpdateIdle();
            const operation = operations.startBackup({
                stack: name,
                project: manifest.project,
                run: async ({ onOutput }) => {
                    // The authoritative re-check runs under the stack lock.
                    assertSelfUpdateIdle();
                    const currentDir = await managedSiteStackDir(name);
                    const current = await readManagedSiteManifest(currentDir);
                    if (!current.ok) return { refused: current.reason };
                    if (current.manifest.owner !== "managed" || !current.manifest.backup?.trigger) {
                        return { refused: "This site no longer enables a timer-triggered backup." };
                    }
                    const currentVerifier = await backupTriggerCheckVerifier(currentDir);
                    if (!currentVerifier.ok) return { refused: currentVerifier.reason };
                    if (!verifyMachineToken(token, currentVerifier.digest)) {
                        return { refused: "The backup machine credential changed; nothing was run." };
                    }
                    if (await pendingDeployAttempt(currentDir)) return { refused: MANAGED_SITE_PENDING_MESSAGE };
                    const pending = await readManagedSiteBackupAttempt(currentDir);
                    if (pending.kind !== "none") {
                        return {
                            refused:
                                "A previous backup attempt has an unconfirmed outcome. Inspect the repository and acknowledge it first.",
                        };
                    }
                    const read = await readManagedSiteBackupTriggerState(currentDir, current.manifest.siteId);
                    if (read.kind === "unreadable") {
                        return { refused: "The backup trigger record cannot be read; inspect it on the host." };
                    }
                    const base = read.kind === "ok" ? read.state : initialManagedSiteBackupTriggerState(current.manifest.siteId);
                    if (managedSiteBackupTriggerNonceSeen(base, body.nonce)) {
                        return { refused: "This request was already accepted; a replay is refused." };
                    }
                    const accepted = acceptManagedSiteBackupTriggerNonce(base, body.nonce, body.timestamp);
                    try {
                        await writeManagedSiteBackupTriggerState(currentDir, {
                            ...accepted,
                            lastAttempt: { at: body.timestamp, result: "accepted" },
                        });
                    } catch {
                        return { refused: "The backup trigger record could not be written; nothing was run." };
                    }
                    let outcome: AppActionOutcome;
                    try {
                        outcome = await executeManagedSiteBackup({
                            name,
                            manifest: current.manifest,
                            onOutput,
                        });
                    } catch (error) {
                        await recordBackupTriggerFact(
                            currentDir,
                            current.manifest.siteId,
                            (state) => ({ ...state, lastAttempt: { at: body.timestamp, result: "failed" } }),
                            onOutput,
                        );
                        throw error;
                    }
                    const result: ManagedSiteBackupTriggerResult =
                        "refused" in outcome
                            ? "refused"
                            : "intervention" in outcome || "unknown" in outcome
                              ? "failed"
                              : "status" in outcome
                                ? outcome.status === "succeeded"
                                    ? "succeeded"
                                    : "failed"
                                : outcome.code === 0
                                  ? "succeeded"
                                  : "failed";
                    await recordBackupTriggerFact(
                        currentDir,
                        current.manifest.siteId,
                        (state) => ({ ...state, lastAttempt: { at: body.timestamp, result } }),
                        onOutput,
                    );
                    await audit.record({
                        event: "backup",
                        result,
                        actor,
                        stack: name,
                        action: "scheduled-backup",
                        detail: `site ${current.manifest.siteId}, ${current.manifest.backup?.sql ? "files+sql" : "files"}`,
                    });
                    return outcome;
                },
            });
            await audit.record({
                event: "backup",
                result: "started",
                actor,
                stack: name,
                action: "scheduled-backup",
                detail: `site ${manifest.siteId}, ${manifest.backup?.sql ? "files+sql" : "files"}`,
            });
            return machineJson({ siteId: manifest.siteId, operationId: operation.id }, 202);
        } catch (error) {
            if (error instanceof OperationsDisabledError) {
                await audit.record({
                    event: "backup",
                    result: "refused",
                    actor,
                    stack: name,
                    action: "scheduled-backup",
                    detail: error.message,
                });
                return machineJson({ error: error.message }, 503);
            }
            if (error instanceof StackBusyError) {
                await audit.record({
                    event: "backup",
                    result: "refused",
                    actor,
                    stack: name,
                    action: "scheduled-backup",
                    detail: error.message,
                });
                return machineJson({ error: error.message }, 409);
            }
            throw error;
        }
    }

    return function machineRoute(request: Request, pathname: string, method: string): Response | Promise<Response> | undefined {
        const match = /^\/api\/managed-sites\/([^/]+)\/(deploy|backup)$/.exec(pathname);
        if (!match) return;
        if (method !== "GET" && method !== "POST") return methodNotAllowed("GET, POST");
        const name = safeName(match[1]!);
        if (!name || !isValidStackName(name)) return machineJson({ error: "Not Found" }, 404);
        const deploy = match[2] === "deploy";
        const handler = deploy ? handleCiDeploy : handleBackupTrigger;
        return handler(request, name, method).catch((error) => {
            console.error(deploy ? "CI deploy endpoint failed" : "Backup trigger endpoint failed", error);
            return machineJson({ error: "Internal error." }, 500);
        });
    };
}
