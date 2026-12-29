import { constants } from "node:fs";
import { open, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { CommandResult } from "./docker.ts";
import type { ComposeProjectFiles } from "./compose-provider.ts";
import { parseContainerInspect, type ContainerDetails } from "./container-state.ts";
import { parseImageInspect } from "./compose-state.ts";
import {
    canonicalImageId,
    composeDeclaresEnvFile,
    composeDeclaresExternalComposition,
    isImageDigest,
    promoteEnvDigest,
    readEnvValue,
    resolveDigestDeployTarget,
    type DigestDeployDeclaration,
    type ServiceDeployFact,
} from "./digest-deploy.ts";
import {
    readDigestDeployState,
    writeDigestDeployState,
    type DigestDeployOutcome,
    type DigestDeployPhase,
    type DigestDeployState,
} from "./digest-deploy-state.ts";
import { anchorDir, backupFile, ensureBackupDir, ensureManagedDir, randomSuffix, readFileSafe, writeFileAtomic } from "./fs-safe.ts";
import { ENV_FILENAME } from "./stacks.ts";
import { pruneBackups } from "./backups.ts";
import { digestReferenceMatches } from "./image-reference.ts";
import type { ProjectContext } from "./status.ts";

/**
 * Manual digest deployment phase machine (ADR 0065). The caller holds the
 * per-stack lock; this module revalidates inside that critical section and
 * never replays interrupted work automatically.
 */
const HEALTH_VERIFY_DEADLINE_MS = 30_000;
const HEALTH_POLL_MS = 250;

export interface DigestDeployProvider {
    serviceDeployFacts(input: {
        project?: string;
        composeFile: string;
        cwd: string;
        envFile?: string;
    }): Promise<Map<string, ServiceDeployFact> | null>;
    verifyDigestPromotion(input: {
        project?: string;
        composeFile: string;
        cwd: string;
        envFile?: string;
        candidateEnvFile: string;
        service: string;
        repository: string;
        digest: string;
        digestEnv: string;
        timeoutMs?: number;
    }): Promise<{ ok: true; fingerprint: string } | { ok: false; reason: string } | null>;
    digestPromotionFingerprint(input: {
        project?: string;
        composeFile: string;
        cwd: string;
        envFile?: string;
        service: string;
        timeoutMs?: number;
    }): Promise<string | null>;
    pullImageExact(input: { reference: string; timeoutMs?: number; onOutput?: (chunk: string) => void }): Promise<CommandResult>;
    inspectImages(refs: string[]): Promise<CommandResult>;
    runningContainerIds(input: {
        project: string;
        composeFile: string;
        cwd: string;
        service: string;
        envFile?: string;
    }): Promise<string[] | null>;
    recreateService(
        input: ComposeProjectFiles & { service: string; timeoutMs?: number; onOutput?: (chunk: string) => void },
    ): Promise<CommandResult>;
}

export interface DigestDeployInspector {
    inspect(id: string): Promise<CommandResult>;
}

export interface DigestDeployRunDependencies {
    root: string;
    stack: string;
    service: string;
    digest: string;
    maxBytes: number;
    commandTimeoutMs: number;
    /** Configured per-file backup retention applied after a successful publication. */
    backupRetain?: number;
    resolveContext: () => Promise<ProjectContext>;
    provider: DigestDeployProvider;
    inspector: DigestDeployInspector;
    onOutput: (chunk: string) => void;
    record?: (detail: { imageId?: string }) => void;
    isShuttingDown?: () => boolean;
    /** Liveness of the administrator session that requested activation. */
    isSessionActive?: () => boolean;
    now?: () => number;
    sleep?: (ms: number) => Promise<void>;
    readState?: typeof readDigestDeployState;
    writeState?: typeof writeDigestDeployState;
    publishEnv?: typeof publishDigestEnvFile;
}

export type DigestDeployRunOutcome = CommandResult | { refused: string } | { intervention: string } | { unknown: string };

interface ResolvedTarget {
    stack: string;
    context: ProjectContext & { kind: "resolved"; project: string };
    composeFile: string;
    cwd: string;
    envFile: string;
    composeHash: string;
    envHash: string;
    declaration: DigestDeployDeclaration;
    containerId: string;
    container: ContainerDetails;
    runningImageId: string;
    runningDigest: string | null;
    recoveryDigest: string;
    recoveryImageId: string;
    existingState: DigestDeployState | null;
}

function commandFailure(message: string): CommandResult {
    return { code: 1, stdout: `${message}\n`, stderr: "", timedOut: false, truncated: false };
}

function reportedFailure(deps: DigestDeployRunDependencies, message: string): CommandResult {
    deps.onOutput(`${message}\n`);
    return commandFailure(message);
}

function sameContext(a: ProjectContext, b: ProjectContext): boolean {
    return (
        a.kind === "resolved" &&
        b.kind === "resolved" &&
        a.project === b.project &&
        a.composeFile === b.composeFile &&
        a.cwd === b.cwd &&
        a.envFile === b.envFile
    );
}

function contextRefusal(context: ProjectContext): string | null {
    if (context.kind === "resolved") return null;
    if (context.kind === "invalid") return "This stack's .env is a symbolic link or not a regular file. Nothing was deployed.";
    if (context.kind === "ambiguous")
        return "The panel cannot tell which Docker Compose project belongs to this stack. Nothing was deployed.";
    if (context.kind === "unavailable") return "Docker did not respond, so the deployment was not started.";
    return "This stack is not deployed yet. Initial digest deployment is not supported by this operation.";
}

/** Publish only `.env`, preserving bytes outside the digest value and refusing concurrent file replacement. */
export async function publishDigestEnvFile(input: {
    composePath: string;
    envPath: string;
    candidateSource: string;
    baseComposeHash: string;
    baseEnvHash: string;
    maxBytes: number;
    backupRoot: string;
    stack: string;
}): Promise<{ changed: boolean; backupPath: string | null }> {
    const composeAnchor = await anchorDir(dirname(input.composePath), "The Compose folder is a symbolic link or not a folder.");
    const sameDirectory = dirname(input.composePath) === dirname(input.envPath);
    let envAnchor: typeof composeAnchor | null = null;
    try {
        envAnchor = sameDirectory
            ? composeAnchor
            : await anchorDir(dirname(input.envPath), "The .env folder is a symbolic link or not a folder.");
        const composePath = join(composeAnchor.path, basename(input.composePath));
        const envPath = join(envAnchor.path, basename(input.envPath));
        const compose = await readFileSafe(composePath, input.maxBytes);
        const env = await readFileSafe(envPath, input.maxBytes);
        if (!compose) throw new Error("The Compose file is missing.");
        if (!env) throw new Error("The .env file is missing.");
        if (compose.hash !== input.baseComposeHash) throw new Error("The Compose file changed while the deployment was being prepared.");
        if (env.hash !== input.baseEnvHash) throw new Error("The .env file changed while the deployment was being prepared.");
        if (env.source === input.candidateSource) return { changed: false, backupPath: null };
        const backupDir = await ensureBackupDir(input.backupRoot, input.stack);
        const backupPath = await backupFile(envPath, backupDir, ENV_FILENAME);
        // The backup itself is slow I/O. Re-read through the anchored directory
        // immediately before the atomic rename so an edit made during backup is
        // still a refusal rather than a silent overwrite.
        const finalCompose = await readFileSafe(composePath, input.maxBytes);
        const finalEnv = await readFileSafe(envPath, input.maxBytes);
        if (!finalCompose || finalCompose.hash !== input.baseComposeHash) {
            throw new Error("The Compose file changed while the deployment was being prepared.");
        }
        if (!finalEnv || finalEnv.hash !== input.baseEnvHash) {
            throw new Error("The .env file changed while the deployment was being prepared.");
        }
        await writeFileAtomic(envPath, input.candidateSource, finalEnv);
        return { changed: true, backupPath };
    } finally {
        if (!sameDirectory) await envAnchor?.close();
        await composeAnchor.close();
    }
}

async function inspectOneContainer(deps: DigestDeployRunDependencies, id: string): Promise<ContainerDetails | null> {
    try {
        const result = await deps.inspector.inspect(id);
        if (result.code !== 0 || result.timedOut || result.truncated) return null;
        return parseContainerInspect(result.stdout);
    } catch {
        return null;
    }
}

async function inspectedImageId(
    provider: DigestDeployProvider,
    reference: string,
): Promise<{ id: string; matchesReference: boolean } | null> {
    try {
        const result = await provider.inspectImages([reference]);
        if (result.code !== 0 || result.timedOut || result.truncated) return null;
        const images = parseImageInspect(result.stdout);
        if (images.length !== 1) return null;
        const id = canonicalImageId(images[0]!.id);
        if (!id) return null;
        const digest = reference.split("@")[1];
        const matchesReference =
            images[0]!.repoDigests.some((entry) => digestReferenceMatches(entry, reference)) || images[0]!.descriptor?.digest === digest;
        return { id, matchesReference };
    } catch {
        return null;
    }
}

async function imageExists(provider: DigestDeployProvider, imageId: string): Promise<boolean> {
    try {
        const result = await provider.inspectImages([imageId]);
        if (result.code !== 0 || result.timedOut || result.truncated) return false;
        const images = parseImageInspect(result.stdout);
        return images.length === 1 && canonicalImageId(images[0]!.id) === imageId;
    } catch {
        return false;
    }
}

async function currentPromotionFingerprint(deps: DigestDeployRunDependencies, target: ResolvedTarget): Promise<string | null> {
    return deps.provider
        .digestPromotionFingerprint({
            project: target.context.project,
            composeFile: target.composeFile,
            cwd: target.cwd,
            envFile: target.envFile,
            service: deps.service,
            timeoutMs: deps.commandTimeoutMs,
        })
        .catch(() => null);
}

function stateRecord(
    target: ResolvedTarget,
    digest: string,
    targetImageId: string | null,
    phase: DigestDeployPhase,
    outcome: DigestDeployOutcome,
    now: number,
): DigestDeployState {
    return {
        version: 1,
        stack: target.stack,
        service: target.declaration.service,
        project: target.context.project,
        repository: target.declaration.repository,
        requestedDigest: digest,
        previousDesiredDigest: target.declaration.currentDigest,
        recoveryDigest: target.recoveryDigest,
        recoveryImageId: target.recoveryImageId,
        targetImageId,
        phase,
        outcome,
        updatedAt: new Date(now).toISOString(),
    };
}

/**
 * Resolve every fact needed before Docker or filesystem mutation. Everything
 * here is read-only and conservative: an ambiguous answer is a refusal.
 */
async function resolveTarget(
    deps: DigestDeployRunDependencies,
): Promise<{ ok: true; target: ResolvedTarget } | { ok: false; reason: string }> {
    const context = await deps.resolveContext();
    const refusal = contextRefusal(context);
    if (refusal) return { ok: false, reason: refusal };
    if (context.kind !== "resolved" || !context.project) return { ok: false, reason: "The Compose project identity is not established." };
    if (!context.envFile) return { ok: false, reason: "This service needs a safe .env file holding its digest variable." };
    const compose = await readFileSafe(context.composeFile, deps.maxBytes).catch(() => null);
    const env = await readFileSafe(context.envFile, deps.maxBytes).catch(() => null);
    if (!compose || !env) return { ok: false, reason: "The Compose file or .env file cannot be read safely." };
    if (composeDeclaresEnvFile(compose.source)) {
        return {
            ok: false,
            reason: "Compose env_file declarations are not supported by digest deployment because their future contents cannot be proven from the candidate .env.",
        };
    }
    if (composeDeclaresExternalComposition(compose.source)) {
        return {
            ok: false,
            reason: "Compose include or extends declarations are not supported by digest deployment because their merged inputs cannot be proven completely in this first slice.",
        };
    }

    const input = { project: context.project, composeFile: context.composeFile, cwd: context.cwd, envFile: context.envFile };
    const facts = await deps.provider.serviceDeployFacts(input).catch(() => null);
    const fact = facts?.get(deps.service);
    if (!fact) return { ok: false, reason: "The selected service is not in the effective Compose configuration." };
    const resolved = resolveDigestDeployTarget(deps.service, fact);
    if (resolved.kind === "disabled") return { ok: false, reason: "This service does not opt in to digest deployment." };
    if (resolved.kind === "invalid") return { ok: false, reason: resolved.reason };
    const declaration = resolved.declaration;
    const envValue = readEnvValue(env.source, declaration.digestEnv);
    if (!envValue.ok || envValue.value !== declaration.currentDigest) {
        return { ok: false, reason: "The digest variable in .env does not control the currently resolved service image." };
    }

    const ids = await deps.provider.runningContainerIds({ ...input, service: deps.service }).catch(() => null);
    if (!ids) return { ok: false, reason: "Docker did not give a reliable container list for this service." };
    if (ids.length !== 1) {
        return { ok: false, reason: "Digest deployment currently requires exactly one running container for the selected service." };
    }
    const container = await inspectOneContainer(deps, ids[0]!);
    if (!container || !container.running) return { ok: false, reason: "The running container cannot be inspected reliably." };
    const runningImageId = canonicalImageId(container.imageId);
    if (!runningImageId) return { ok: false, reason: "The running container image ID cannot be identified." };
    const prefix = `${declaration.repository}@`;
    const runningDigest =
        container.image?.startsWith(prefix) && isImageDigest(container.image.slice(prefix.length))
            ? container.image.slice(prefix.length)
            : null;

    const readState = deps.readState ?? readDigestDeployState;
    const stateRead = await readState(deps.root, deps.stack, deps.service);
    if (stateRead.kind === "unreadable") {
        return { ok: false, reason: "The existing digest deployment state is incomplete or unreadable, so recovery cannot be protected." };
    }
    const existingState = stateRead.kind === "ok" ? stateRead.state : null;
    let recoveryDigest: string;
    let recoveryImageId: string;
    if (existingState) {
        if (existingState.project !== context.project || existingState.repository !== declaration.repository) {
            return { ok: false, reason: "The existing recovery record does not match this project and repository." };
        }
        if (!existingState.recoveryDigest || !existingState.recoveryImageId) {
            return { ok: false, reason: "The existing recovery record is incomplete, so deployment is refused conservatively." };
        }
        recoveryDigest = existingState.recoveryDigest;
        recoveryImageId = existingState.recoveryImageId;
        // A new activation protects the currently running artifact only when
        // the record proves its previous verification and Docker still runs
        // that exact image. A failed or externally replaced runtime must never
        // replace the last recoverable image.
        if (
            (existingState.outcome === "deployed" || existingState.outcome === "healthy") &&
            deps.digest !== existingState.requestedDigest &&
            existingState.targetImageId !== null &&
            runningDigest === existingState.requestedDigest &&
            runningImageId === existingState.targetImageId
        ) {
            recoveryDigest = existingState.requestedDigest;
            recoveryImageId = existingState.targetImageId;
        }
    } else {
        if (!runningDigest) {
            return {
                ok: false,
                reason: "The running image is not identified as an immutable digest of the declared repository, so no recovery point can be established.",
            };
        }
        recoveryDigest = runningDigest;
        recoveryImageId = runningImageId;
    }
    if (!(await imageExists(deps.provider, recoveryImageId))) {
        return { ok: false, reason: "The protected recovery image cannot be inspected locally, so deployment is refused." };
    }

    return {
        ok: true,
        target: {
            stack: deps.stack,
            context: context as ProjectContext & { kind: "resolved"; project: string },
            composeFile: context.composeFile,
            cwd: context.cwd,
            envFile: context.envFile,
            composeHash: compose.hash,
            envHash: env.hash,
            declaration,
            containerId: ids[0]!,
            container,
            runningImageId,
            runningDigest,
            recoveryDigest,
            recoveryImageId,
            existingState,
        },
    };
}

async function writePhase(
    deps: DigestDeployRunDependencies,
    target: ResolvedTarget,
    digest: string,
    targetImageId: string | null,
    phase: DigestDeployPhase,
    outcome: DigestDeployOutcome,
): Promise<boolean> {
    try {
        const now = (deps.now ?? Date.now)();
        await (deps.writeState ?? writeDigestDeployState)(deps.root, stateRecord(target, digest, targetImageId, phase, outcome, now));
        return true;
    } catch {
        return false;
    }
}

/**
 * Run the deployment. `deps.resolveContext` is evaluated again after the pull;
 * any changed project or file identity refuses publication of the candidate.
 */
export async function runDigestDeploy(deps: DigestDeployRunDependencies): Promise<DigestDeployRunOutcome> {
    if (!isImageDigest(deps.digest)) return { refused: "The requested digest must be one full lowercase sha256 digest." };
    const now = deps.now ?? Date.now;
    const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    const shuttingDown = deps.isShuttingDown ?? (() => false);
    const sessionActive = deps.isSessionActive ?? (() => true);
    if (!sessionActive()) return { refused: "The administrator session ended before the deployment could be admitted." };
    let resolved: Awaited<ReturnType<typeof resolveTarget>>;
    try {
        resolved = await resolveTarget(deps);
    } catch {
        return { refused: "The deployment target could not be revalidated safely." };
    }
    if (!resolved.ok) return { refused: resolved.reason };
    const { target } = resolved;
    const { declaration } = target;
    const requestedReference = `${declaration.repository}@${deps.digest}`;

    const envNow = await readFileSafe(target.envFile, deps.maxBytes).catch(() => null);
    if (!envNow || envNow.hash !== target.envHash) return { refused: "The .env file changed while the deployment was being prepared." };
    const promoted = promoteEnvDigest(envNow.source, declaration.digestEnv, deps.digest);
    if (!promoted.ok) return { refused: promoted.reason };

    const candidateDir = await ensureManagedDir(
        deps.root,
        [".compose-panel", "tmp"],
        "The digest deployment temporary folder is unsafe.",
    ).catch(() => null);
    if (!candidateDir) return { refused: "The candidate .env file could not be created safely." };
    const candidateEnvFile = join(candidateDir, `.cp-digest-env-${randomSuffix()}`);
    const candidateHandle = await open(candidateEnvFile, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600).catch(
        () => null,
    );
    if (!candidateHandle) return { refused: "The candidate .env file could not be created safely." };
    try {
        await candidateHandle.writeFile(promoted.source, "utf8");
    } catch {
        await rm(candidateEnvFile, { force: true }).catch(() => {});
        return { refused: "The candidate .env file could not be written safely." };
    } finally {
        await candidateHandle.close();
    }
    let promotionFingerprint: string;
    try {
        const verification = await deps.provider
            .verifyDigestPromotion({
                project: target.context.project,
                composeFile: target.composeFile,
                cwd: target.cwd,
                envFile: target.envFile,
                candidateEnvFile,
                service: deps.service,
                repository: declaration.repository,
                digest: deps.digest,
                digestEnv: declaration.digestEnv,
                timeoutMs: deps.commandTimeoutMs,
            })
            .catch(() => null);
        if (verification === null) return { refused: "Docker Compose could not prove the candidate configuration safely." };
        if (!verification.ok) return { refused: verification.reason };
        promotionFingerprint = verification.fingerprint;
    } finally {
        await rm(candidateEnvFile, { force: true }).catch(() => {});
    }

    if (shuttingDown()) return { refused: "The panel is shutting down; the image was not pulled and nothing was deployed." };

    // Inspect the immutable reference locally before pulling. Only the
    // protected recovery artifact may skip the registry round trip: it was
    // verified on this host when it became the recovery point. Merely finding
    // another local image for the digest does not prove that its cached
    // platform is the one Compose would select, because image inspection does
    // not apply Docker's default platform. Never substitute a mutable tag or a
    // bare image ID.
    const localRecoveryDigest = target.existingState?.recoveryDigest ?? target.recoveryDigest;
    const localRecoveryImageId = target.existingState?.recoveryImageId ?? target.recoveryImageId;
    let pulledImage = await inspectedImageId(deps.provider, requestedReference);
    if (pulledImage?.matchesReference && deps.digest === localRecoveryDigest && pulledImage.id === localRecoveryImageId) {
        deps.onOutput(`Using locally available exact artifact ${requestedReference}\n`);
    } else {
        deps.onOutput(`Pulling ${requestedReference}\n`);
        const pulled = await deps.provider
            .pullImageExact({ reference: requestedReference, timeoutMs: deps.commandTimeoutMs, onOutput: deps.onOutput })
            .catch((error): CommandResult => ({
                code: -1,
                stdout: "",
                stderr: error instanceof Error ? error.message : "pull failed",
                timedOut: false,
                truncated: false,
            }));
        const cleanPullFailure = pulled.code !== 0 && !pulled.timedOut && !pulled.terminationUnconfirmed;
        if ((pulled.code !== 0 || pulled.timedOut || pulled.terminationUnconfirmed) && !cleanPullFailure) return pulled;

        // A rollback must not depend on the registry still serving a retired
        // digest: the protected recovery artifact is already local. Use that exact
        // image only after proving that the immutable reference resolves to the
        // recorded recovery image ID; never turn a partial or unconfirmed pull
        // into success.
        const mayUseLocalRecovery = cleanPullFailure && deps.digest === localRecoveryDigest;
        if (pulled.code !== 0 && !mayUseLocalRecovery) return pulled;

        pulledImage = await inspectedImageId(deps.provider, requestedReference);
        if (!pulledImage || !pulledImage.matchesReference) {
            return reportedFailure(
                deps,
                "The pulled image could not be resolved to the requested immutable reference; .env was left unchanged.",
            );
        }
        if (pulled.code !== 0 && pulledImage.id !== localRecoveryImageId) return pulled;
        if (pulled.code !== 0) {
            deps.onOutput(
                "The registry pull failed, but the exact protected recovery image is present locally; using it for this rollback.\n",
            );
        }
    }
    const targetImageId = pulledImage.id;
    deps.record?.({ imageId: targetImageId });

    if (!sessionActive()) {
        return reportedFailure(deps, "The administrator session ended during preparation; .env was left unchanged.");
    }
    if (!(await imageExists(deps.provider, target.recoveryImageId))) {
        return reportedFailure(
            deps,
            "The protected recovery image disappeared while the new artifact was pulled; .env was left unchanged.",
        );
    }
    const currentContainer = await inspectOneContainer(deps, target.containerId);
    if (!currentContainer?.running || canonicalImageId(currentContainer.imageId) !== target.runningImageId) {
        return reportedFailure(deps, "The running container changed while the new artifact was pulled; .env was left unchanged.");
    }
    if ((await currentPromotionFingerprint(deps, target)) !== promotionFingerprint) {
        return reportedFailure(
            deps,
            "The effective Compose configuration changed while the artifact was resolved; .env was left unchanged.",
        );
    }
    if (!(await writePhase(deps, target, deps.digest, targetImageId, "protect", "pending"))) {
        return reportedFailure(deps, "The recovery state could not be written, so the deployment was stopped before changing .env.");
    }

    const persistPhase = async (phase: DigestDeployPhase, outcome: DigestDeployOutcome): Promise<boolean> => {
        const persisted = await writePhase(deps, target, deps.digest, targetImageId, phase, outcome);
        if (!persisted) {
            deps.onOutput(
                `The deployment state could not record the ${phase}/${outcome} outcome; the operation output is the only immediate evidence.\n`,
            );
        }
        return persisted;
    };
    const finishWithState = async (
        phase: DigestDeployPhase,
        outcome: DigestDeployOutcome,
        result: DigestDeployRunOutcome,
    ): Promise<DigestDeployRunOutcome> => {
        await persistPhase(phase, outcome);
        return result;
    };

    if (shuttingDown()) {
        const message = "The panel started shutting down after the recovery point was protected; .env was left unchanged.";
        deps.onOutput(`${message}\n`);
        return finishWithState("publish", "unknown", { unknown: message });
    }

    const refreshed = await deps.resolveContext().catch(() => null);
    if (!refreshed || !sameContext(target.context, refreshed)) {
        return finishWithState(
            "publish",
            "failed",
            reportedFailure(deps, "The Compose project or stack identity changed during preparation; .env was left unchanged."),
        );
    }
    // Activation starts here: re-check the administrator's session immediately
    // before desired state is published, after every slow preparation read.
    if (!sessionActive()) {
        return finishWithState(
            "publish",
            "failed",
            reportedFailure(deps, "The administrator session ended before activation; .env was left unchanged."),
        );
    }
    if ((await currentPromotionFingerprint(deps, target)) !== promotionFingerprint) {
        return finishWithState(
            "publish",
            "failed",
            reportedFailure(deps, "The effective Compose configuration changed before publication; .env was left unchanged."),
        );
    }
    try {
        await (deps.publishEnv ?? publishDigestEnvFile)({
            composePath: target.composeFile,
            envPath: target.envFile,
            candidateSource: promoted.source,
            baseComposeHash: target.composeHash,
            baseEnvHash: target.envHash,
            maxBytes: deps.maxBytes,
            backupRoot: deps.root,
            stack: deps.stack,
        });
    } catch (error) {
        return finishWithState(
            "publish",
            "failed",
            reportedFailure(deps, error instanceof Error ? error.message : "The .env publication failed before making a change."),
        );
    }
    if (deps.backupRetain !== undefined) {
        await pruneBackups(deps.root, deps.stack, deps.backupRetain).catch((error) => {
            console.error(`Could not prune old backups of ${deps.stack}:`, error instanceof Error ? error.message : error);
        });
    }
    await persistPhase("publish", "pending");

    // Publication is already a change of desired state. Prove that the exact
    // verified bytes are still in force before recreating anything; an
    // external edit must neither be overwritten nor silently deployed.
    const [composeBeforeRecreate, envBeforeRecreate] = await Promise.all([
        readFileSafe(target.composeFile, deps.maxBytes).catch(() => null),
        readFileSafe(target.envFile, deps.maxBytes).catch(() => null),
    ]);
    if (
        !composeBeforeRecreate ||
        !envBeforeRecreate ||
        composeBeforeRecreate.hash !== target.composeHash ||
        envBeforeRecreate.source !== promoted.source
    ) {
        return finishWithState("recreate", "intervention", {
            intervention: (() => {
                const message =
                    ".env was published, but the Compose files changed before recreation. The service was not recreated; inspect the files and deploy manually if needed.";
                deps.onOutput(`Intervention required: ${message}\n`);
                return message;
            })(),
        });
    }
    const fingerprintBeforeRecreate = await currentPromotionFingerprint(deps, target);
    if (fingerprintBeforeRecreate !== promotionFingerprint) {
        return finishWithState("recreate", "intervention", {
            intervention: (() => {
                const message =
                    ".env was published, but the effective Compose configuration changed before recreation. The service was not recreated; inspect its external configuration dependencies and deploy manually if needed.";
                deps.onOutput(`Intervention required: ${message}\n`);
                return message;
            })(),
        });
    }

    if (shuttingDown()) {
        const message =
            "The panel started shutting down after .env was published. The new digest is desired state, but recreation was not attempted.";
        deps.onOutput(`${message}\n`);
        return finishWithState("recreate", "unknown", { unknown: message });
    }

    const files: ComposeProjectFiles = {
        project: target.context.project,
        cwd: target.cwd,
        composeFiles: [target.composeFile],
        envFiles: [target.envFile],
    };
    deps.onOutput(`Recreating service ${deps.service}\n`);
    const recreated = await deps.provider
        .recreateService({ ...files, service: deps.service, timeoutMs: deps.commandTimeoutMs, onOutput: deps.onOutput })
        .catch((error): CommandResult => ({
            code: -1,
            stdout: "",
            stderr: error instanceof Error ? error.message : "recreate failed",
            timedOut: false,
            truncated: false,
        }));
    if (recreated.terminationUnconfirmed) {
        deps.onOutput("Recreation outcome is unknown: the command termination could not be confirmed. .env remains published.\n");
        await persistPhase("recreate", "unknown");
        return recreated;
    }
    if (recreated.code !== 0 || recreated.timedOut) {
        deps.onOutput("Recreation did not complete successfully. .env remains published; inspect the service before retrying.\n");
        await persistPhase("recreate", "failed");
        return recreated;
    }

    const verifyContainer = async (): Promise<{ id: string; details: ContainerDetails } | null> => {
        const ids = await deps.provider
            .runningContainerIds({
                project: target.context.project,
                composeFile: target.composeFile,
                cwd: target.cwd,
                envFile: target.envFile,
                service: deps.service,
            })
            .catch(() => null);
        if (!ids || ids.length !== 1) return null;
        const details = await inspectOneContainer(deps, ids[0]!);
        return details ? { id: ids[0]!, details } : null;
    };

    const deployed = await verifyContainer();
    if (!deployed || !deployed.details.running) {
        const message = "The service was recreated, but its running container could not be inspected. The deployment outcome is unknown.";
        deps.onOutput(`${message}\n`);
        return finishWithState("verify", "unknown", { unknown: message });
    }
    const actualImageId = canonicalImageId(deployed.details.imageId);
    if (actualImageId !== targetImageId) {
        return finishWithState(
            "verify",
            "failed",
            reportedFailure(deps, "The recreated container is not running the pulled image identity. The deployment is not successful."),
        );
    }

    if (!deployed.details.health) {
        if (!(await writePhase(deps, target, deps.digest, targetImageId, "verify", "deployed"))) {
            const message = "The artifact is deployed, but the verified recovery record could not be written. The outcome is unknown.";
            deps.onOutput(`${message}\n`);
            return { unknown: message };
        }
        deps.onOutput("Deployed: the running image ID matches the requested immutable artifact.\n");
        return { code: 0, stdout: "", stderr: "", timedOut: false, truncated: false };
    }

    const started = now();
    for (;;) {
        const current = await verifyContainer();
        if (!current || !current.details.running) {
            const message = "The artifact is deployed, but Docker health could not be inspected. The outcome is unknown.";
            deps.onOutput(`${message}\n`);
            return finishWithState("verify", "unknown", { unknown: message });
        }
        if (canonicalImageId(current.details.imageId) !== targetImageId) {
            return finishWithState(
                "verify",
                "failed",
                reportedFailure(deps, "The recreated container image changed unexpectedly during health verification."),
            );
        }
        const health = current.details.health?.toLowerCase() ?? "";
        if (health === "healthy") {
            if (!(await writePhase(deps, target, deps.digest, targetImageId, "verify", "healthy"))) {
                const message =
                    "The artifact is deployed and healthy, but the verified recovery record could not be written. The outcome is unknown.";
                deps.onOutput(`${message}\n`);
                return { unknown: message };
            }
            deps.onOutput("Healthy: the running image ID matches and the declared Docker healthcheck passed.\n");
            return { code: 0, stdout: "", stderr: "", timedOut: false, truncated: false };
        }
        if (health === "unhealthy") {
            return finishWithState(
                "verify",
                "unhealthy",
                reportedFailure(deps, "Unhealthy: the artifact is deployed, but the declared Docker healthcheck failed."),
            );
        }
        if (now() - started >= HEALTH_VERIFY_DEADLINE_MS) {
            const message =
                "The artifact is deployed, but Docker still reports the healthcheck as starting after the bounded verification time. The outcome is unknown.";
            deps.onOutput(`${message}\n`);
            return finishWithState("verify", "unknown", { unknown: message });
        }
        await sleep(HEALTH_POLL_MS);
    }
}
