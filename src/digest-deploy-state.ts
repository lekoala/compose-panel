import { constants } from "node:fs";
import { open, readdir, rename, unlink } from "node:fs/promises";
import { join } from "node:path";
import { canonicalImageId, isImageDigest, isImageRepository } from "./digest-deploy.ts";
import { isComposeServiceName } from "./compose-provider.ts";
import { checkManagedDir, ensureManagedDir, randomSuffix, readFileSafe } from "./fs-safe.ts";
import { isStackName } from "./stacks.ts";

/**
 * Bounded operational state for manual digest deployment (ADR 0065). One JSON
 * file per stack service lives below `<stacksRoot>/.compose-panel/digest-deploy/`.
 * It is evidence and recovery protection, never a second desired-state store.
 */
export const DIGEST_DEPLOY_STATE_COMPONENTS = [".compose-panel", "digest-deploy"] as const;
export const DIGEST_DEPLOY_STATE_BYTES = 4096;
const MAX_STATE_FILES = 512;
const MANAGED_STATE_ERROR = "The digest deployment state folder is a symbolic link or not a folder.";

export const DIGEST_DEPLOY_PHASES = ["preflight", "pull", "protect", "publish", "recreate", "verify"] as const;
export type DigestDeployPhase = (typeof DIGEST_DEPLOY_PHASES)[number];
export const DIGEST_DEPLOY_OUTCOMES = ["pending", "deployed", "healthy", "unhealthy", "intervention", "failed", "unknown"] as const;
export type DigestDeployOutcome = (typeof DIGEST_DEPLOY_OUTCOMES)[number];

export interface DigestDeployState {
    version: 1;
    stack: string;
    service: string;
    project: string;
    repository: string;
    requestedDigest: string;
    previousDesiredDigest: string;
    /** Previous verified deployment protected as the rollback image. */
    recoveryDigest: string | null;
    recoveryImageId: string | null;
    /** Local immutable image ID resolved after pulling the requested reference. */
    targetImageId: string | null;
    phase: DigestDeployPhase;
    outcome: DigestDeployOutcome;
    updatedAt: string;
}

function text(value: unknown, max = 256): string | null {
    return typeof value === "string" && value.length > 0 && value.length <= max ? value : null;
}

function digestOrNull(value: unknown): string | null | undefined {
    if (value === null) return null;
    return typeof value === "string" && isImageDigest(value) ? value : undefined;
}

function imageIdOrNull(value: unknown): string | null | undefined {
    if (value === null) return null;
    return typeof value === "string" ? (canonicalImageId(value) ?? undefined) : undefined;
}

/** Strict parse of the bounded state record; anything unexpected is unreadable. */
export function parseDigestDeployState(source: string): DigestDeployState | null {
    if (Buffer.byteLength(source, "utf8") > DIGEST_DEPLOY_STATE_BYTES) return null;
    let value: unknown;
    try {
        value = JSON.parse(source);
    } catch {
        return null;
    }
    if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
    const record = value as Record<string, unknown>;
    const expected =
        "outcome,phase,previousDesiredDigest,project,recoveryDigest,recoveryImageId,repository,requestedDigest,service,stack,targetImageId,updatedAt,version";
    if (Object.keys(record).sort().join(",") !== expected) return null;
    if (record.version !== 1) return null;
    const stack = text(record.stack, 63);
    const service = text(record.service, 129);
    const project = text(record.project, DIGEST_DEPLOY_STATE_BYTES);
    const repository = text(record.repository, 255);
    const requestedDigest =
        typeof record.requestedDigest === "string" && isImageDigest(record.requestedDigest) ? record.requestedDigest : null;
    const previousDesiredDigest =
        typeof record.previousDesiredDigest === "string" && isImageDigest(record.previousDesiredDigest)
            ? record.previousDesiredDigest
            : null;
    const recoveryDigest = digestOrNull(record.recoveryDigest);
    const recoveryImageId = imageIdOrNull(record.recoveryImageId);
    const targetImageId = imageIdOrNull(record.targetImageId);
    const updatedAt = text(record.updatedAt, 64);
    if (
        !stack ||
        !isStackName(stack) ||
        !service ||
        !isComposeServiceName(service) ||
        !project ||
        !repository ||
        !isImageRepository(repository) ||
        !requestedDigest ||
        !previousDesiredDigest ||
        recoveryDigest === undefined ||
        recoveryImageId === undefined ||
        targetImageId === undefined ||
        (recoveryDigest === null) !== (recoveryImageId === null) ||
        !updatedAt ||
        typeof record.phase !== "string" ||
        !(DIGEST_DEPLOY_PHASES as readonly string[]).includes(record.phase) ||
        typeof record.outcome !== "string" ||
        !(DIGEST_DEPLOY_OUTCOMES as readonly string[]).includes(record.outcome)
    ) {
        return null;
    }
    return {
        version: 1,
        stack,
        service,
        project,
        repository,
        requestedDigest,
        previousDesiredDigest,
        recoveryDigest,
        recoveryImageId,
        targetImageId,
        phase: record.phase as DigestDeployPhase,
        outcome: record.outcome as DigestDeployOutcome,
        updatedAt,
    };
}

export type DigestDeployStateRead = { kind: "none" } | { kind: "unreadable" } | { kind: "ok"; state: DigestDeployState };

/** Read one state record without following symlinks. A malformed record blocks later deployments. */
export async function readDigestDeployState(root: string, stack: string, service: string): Promise<DigestDeployStateRead> {
    if (!isStackName(stack) || !isComposeServiceName(service)) return { kind: "unreadable" };
    try {
        const directory = await checkManagedDir(root, [...DIGEST_DEPLOY_STATE_COMPONENTS, stack], MANAGED_STATE_ERROR);
        if (!directory) return { kind: "none" };
        const file = await readFileSafe(join(directory, `${service}.json`), DIGEST_DEPLOY_STATE_BYTES);
        if (!file) return { kind: "none" };
        const state = parseDigestDeployState(file.source);
        return state && state.stack === stack && state.service === service ? { kind: "ok", state } : { kind: "unreadable" };
    } catch {
        return { kind: "unreadable" };
    }
}

/** Atomic owner-only write in the panel-managed state tree. */
export async function writeDigestDeployState(root: string, state: DigestDeployState): Promise<void> {
    if (!isStackName(state.stack) || !isComposeServiceName(state.service)) throw new Error("Invalid digest deployment state identity.");
    const directory = await ensureManagedDir(root, [...DIGEST_DEPLOY_STATE_COMPONENTS, state.stack], MANAGED_STATE_ERROR);
    const path = join(directory, `${state.service}.json`);
    const temp = join(directory, `.${state.service}.${randomSuffix()}.tmp`);
    const serialized = `${JSON.stringify(state)}\n`;
    if (Buffer.byteLength(serialized, "utf8") > DIGEST_DEPLOY_STATE_BYTES) {
        throw new Error("The digest deployment state record is too large to write safely.");
    }
    const handle = await open(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
    try {
        try {
            await handle.writeFile(serialized, "utf8");
            await handle.sync();
        } finally {
            await handle.close();
        }
        await rename(temp, path);
    } catch (error) {
        await unlink(temp).catch(() => {});
        throw error;
    }
}

/**
 * Resolve every protected recovery image ID for storage classification. Any
 * malformed or unreadable file makes the set incomplete, so nothing becomes
 * reclaimable on the strength of a partial inventory.
 */
export async function readDigestDeployProtectedImageIds(root: string): Promise<{ ids: Set<string>; complete: boolean }> {
    const ids = new Set<string>();
    let complete = true;
    let count = 0;
    let base: string | null;
    try {
        base = await checkManagedDir(root, [...DIGEST_DEPLOY_STATE_COMPONENTS], MANAGED_STATE_ERROR);
    } catch {
        return { ids, complete: false };
    }
    if (!base) return { ids, complete: true };
    let stacks;
    try {
        stacks = await readdir(base, { withFileTypes: true });
    } catch {
        return { ids, complete: false };
    }
    for (const stackEntry of stacks) {
        if (!stackEntry.isDirectory() || !isStackName(stackEntry.name)) {
            complete = false;
            continue;
        }
        let files;
        try {
            files = await readdir(join(base, stackEntry.name), { withFileTypes: true });
        } catch {
            complete = false;
            continue;
        }
        for (const fileEntry of files) {
            count += 1;
            if (count > MAX_STATE_FILES) return { ids, complete: false };
            if (!fileEntry.isFile() || !fileEntry.name.endsWith(".json")) {
                complete = false;
                continue;
            }
            const service = fileEntry.name.slice(0, -".json".length);
            if (!isComposeServiceName(service)) {
                complete = false;
                continue;
            }
            try {
                const file = await readFileSafe(join(base, stackEntry.name, fileEntry.name), DIGEST_DEPLOY_STATE_BYTES);
                const state = file ? parseDigestDeployState(file.source) : null;
                if (!state || state.stack !== stackEntry.name || state.service !== service) {
                    complete = false;
                    continue;
                }
                if (state.recoveryImageId) ids.add(state.recoveryImageId);
            } catch {
                complete = false;
            }
        }
    }
    return { ids, complete };
}
