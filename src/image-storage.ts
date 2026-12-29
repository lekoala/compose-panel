import { readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { ComposeProvider } from "./compose-provider.ts";
import { composeEnvironment, type DockerRunner } from "./docker.ts";
import { readFileSafe } from "./fs-safe.ts";
import { parseHumanBytes } from "./insights.ts";
import { MAINTENANCE_MIN_AGE_HOURS, MAINTENANCE_PREVIEW_ARGV, parseDockerTime, type ScopeEstimate } from "./maintenance.ts";
import { ROLLBACK_TAG } from "./self-update.ts";
import { COMPOSE_ANY_FILES, ENV_FILENAME, isStackName, locateComposeFile } from "./stacks.ts";
import { readDigestDeployProtectedImageIds } from "./digest-deploy-state.ts";

/**
 * Local image classification and safe reclamation (ADR 0064).
 *
 * One pure classifier is shared by the read-only preview and the removal
 * revalidation. Docker knows which images a container references; the panel
 * adds the declared images (Desired) and the images kept for an identified
 * rollback (Protected). An image is Reclaimable only when it is none of those
 * and old enough by Docker's creation date. Anything the panel cannot prove
 * is Unknown and never eligible.
 */
export type ImageStorageState = "used" | "desired" | "protected" | "reclaimable" | "recent" | "unknown";

export const IMAGE_STORAGE_STATES: ImageStorageState[] = ["used", "desired", "protected", "reclaimable", "recent", "unknown"];

const MIN_AGE_MS = MAINTENANCE_MIN_AGE_HOURS * 3600 * 1000;
/** Bound on declared references resolved with one `image inspect` each. */
const MAX_DESIRED_REFS = 128;
const MAX_ENV_BYTES = 1024 * 1024;

export class StorageListingParseError extends Error {
    constructor() {
        super("Docker returned an unexpected disk usage listing.");
        this.name = "StorageListingParseError";
    }
}

export interface ImageListingRow {
    /** Canonical `sha256:<64 hex>` image ID, or null when Docker did not print one. */
    id: string | null;
    repository: string;
    tag: string;
    /** Number of containers referencing this image; unreadable is treated as referenced. */
    containers: number;
    createdAt: number | null;
    uniqueBytes: number | null;
}

export interface ImageStorageEntry {
    /** Immutable Docker image ID, or null when the listing did not provide one. */
    id: string | null;
    references: string[];
    uniqueBytes: number | null;
    createdAt: number | null;
    state: ImageStorageState;
}

export interface ImageStorageCount {
    count: number;
    /** Sum of Docker's rounded unique sizes; null when any size is unavailable. */
    bytes: number | null;
}

export type VolumeStorageState = "used" | "unused" | "unknown";

export interface VolumeListingRow {
    name: string;
    driver: string;
    scope: string;
    /** Number of containers using the volume; null when Docker's count is unreadable. */
    links: number | null;
    sizeBytes: number | null;
    /** Compose project label when present and readable. */
    project: string | null;
    anonymous: boolean;
}

export interface VolumeStorageEntry extends VolumeListingRow {
    state: VolumeStorageState;
    /** True only for an unused local volume whose exact name is safe to pass back to Docker. */
    removable: boolean;
}

export interface VolumeStorageReport {
    volumes: VolumeStorageEntry[];
    summary: Record<VolumeStorageState, ImageStorageCount>;
    removableNames: string[];
}

export interface ImageStorageReport {
    images: ImageStorageEntry[];
    summary: Record<ImageStorageState, ImageStorageCount>;
    /** Docker IDs that passed every rule; safe to submit for revalidated removal. */
    reclaimableIds: string[];
    /** False when the declared images of every stack could not be fully read. */
    desiredComplete: boolean;
}

export interface VolumeStorageResult {
    volumes: VolumeStorageReport;
    failure: "unavailable" | "slow" | "invalid" | null;
}

export interface ImageStorageResult {
    buildCache: ScopeEstimate;
    images: ImageStorageReport;
    volumes: VolumeStorageReport;
    failure: "unavailable" | "slow" | "invalid" | null;
}

function record(value: unknown): Record<string, unknown> {
    if (typeof value !== "object" || value === null || Array.isArray(value)) throw new StorageListingParseError();
    return value as Record<string, unknown>;
}

function list(value: unknown): Record<string, unknown>[] {
    if (value === undefined || value === null) return [];
    if (!Array.isArray(value)) throw new StorageListingParseError();
    return value.map(record);
}

function text(value: unknown): string {
    return typeof value === "string" ? value : "";
}

/**
 * Canonical immutable image identity for every decision: one full 64-hex ID
 * with the `sha256:` prefix. A short ID is display-only and must never be used
 * for classification, equality or a destructive command.
 */
function canonicalImageId(value: unknown): string | null {
    const raw = text(value).trim();
    const match = /^(?:sha256:)?([0-9a-f]{64})$/.exec(raw);
    return match ? `sha256:${match[1]!}` : null;
}

function containersReferenced(value: unknown): number {
    const raw = text(value).trim();
    if (!/^\d+$/.test(raw)) return 1; // unreadable: assume referenced, never reclaimable
    return Number(raw);
}

function displayReference(repository: string, tag: string): string {
    if (repository === "" && tag === "") return "<none>:<none>";
    const repo = repository === "" ? "<none>" : repository;
    if (tag === "" || tag === "<none>") return repo === "<none>" ? "<none>:<none>" : `${repo}@<none>`;
    return `${repo}:${tag}`;
}

function old(createdAt: number | null, now: number): boolean {
    return createdAt !== null && now - createdAt >= MIN_AGE_MS;
}

function emptyCount(): ImageStorageCount {
    return { count: 0, bytes: 0 };
}

function addCount(count: ImageStorageCount, bytes: number | null): void {
    count.count += 1;
    count.bytes = count.bytes === null || bytes === null ? null : count.bytes + bytes;
}

function isProtected(repository: string, tag: string): boolean {
    return `${repository}:${tag}` === ROLLBACK_TAG;
}

export interface StorageListing {
    rows: ImageListingRow[];
    volumes: VolumeListingRow[];
    buildCache: ScopeEstimate;
}

const VOLUME_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{1,255}$/;
const VOLUME_CREATED_AT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
/** Upper bound shared by one volume review/inspect selection. */
export const MAX_VOLUME_INSPECT = 64;
/** A maximum-size inspect answer is a little over 20 KiB; keep the read bounded just above it. */
const VOLUME_INSPECT_MAX_BYTES = 24 * 1024;
/** Bounded body allowance for one maximum-size volume review or confirmation form. */
export const VOLUME_SELECTION_FORM_BYTES = 24 * 1024;

/** Separator between the two parts of a reviewed volume identity. Neither part can contain it. */
export const VOLUME_IDENTITY_SEPARATOR = "#";

export function isVolumeName(value: string): boolean {
    return VOLUME_NAME.test(value);
}

/** Docker's RFC 3339 creation timestamp, kept as an exact identity string rather than parsed into a date. */
export function isVolumeCreatedAt(value: string): boolean {
    return value.length <= 64 && VOLUME_CREATED_AT.test(value);
}

function linksReferenced(value: unknown): number | null {
    const raw = text(value).trim();
    if (!/^\d+$/.test(raw)) return null;
    return Number(raw);
}

function labelMap(value: string): Map<string, string> {
    const labels = new Map<string, string>();
    for (const part of value.split(",")) {
        const index = part.indexOf("=");
        if (index <= 0) continue;
        labels.set(part.slice(0, index), part.slice(index + 1));
    }
    return labels;
}

function parseVolumeRow(entry: Record<string, unknown>): VolumeListingRow {
    const labels = labelMap(text(entry.Labels));
    return {
        name: text(entry.Name),
        driver: text(entry.Driver),
        scope: text(entry.Scope),
        links: linksReferenced(entry.Links),
        sizeBytes: parseHumanBytes(text(entry.Size)),
        project: labels.get("com.docker.compose.project") || null,
        anonymous: labels.has("com.docker.volume.anonymous"),
    };
}

/** Parse `docker system df -v --format '{{json .}}'` into image rows, volumes and a build-cache estimate. */
export function parseStorageListing(stdout: string, now: number): StorageListing {
    let parsed: unknown;
    try {
        parsed = JSON.parse(stdout.trim());
    } catch {
        throw new StorageListingParseError();
    }
    const listing = record(parsed);
    const rows: ImageListingRow[] = [];
    for (const image of list(listing.Images)) {
        rows.push({
            id: canonicalImageId(image.ID),
            repository: text(image.Repository),
            tag: text(image.Tag),
            containers: containersReferenced(image.Containers),
            createdAt: parseDockerTime(text(image.CreatedAt)),
            uniqueBytes: parseHumanBytes(text(image.UniqueSize)),
        });
    }
    const volumes: VolumeListingRow[] = [];
    for (const entry of list(listing.Volumes)) volumes.push(parseVolumeRow(entry));
    const buildCache: ScopeEstimate = emptyCount();
    for (const entry of list(listing.BuildCache)) {
        if (text(entry.InUse) === "true" || text(entry.Shared) === "true") continue;
        const time = parseDockerTime(text(entry.LastUsedAt) || text(entry.CreatedAt));
        if (time === null || now - time < MIN_AGE_MS) continue;
        addCount(buildCache, parseHumanBytes(text(entry.Size)));
    }
    return { rows, volumes, buildCache };
}

/**
 * Classify the local images. Precedence is Used, Desired, Protected, then
 * Reclaimable or Recent; an unreadable ID, creation date or declared-image set
 * makes the image Unknown and never reclaimable.
 */
export function classifyImages(
    rows: ImageListingRow[],
    options: {
        now: number;
        desiredIds: ReadonlySet<string> | null;
        /** Authoritative IDs resolved by `image inspect` (not just the listing's first tag). */
        protectedIds?: ReadonlySet<string>;
        /** False when the protected-image set could not be resolved completely. */
        protectedComplete?: boolean;
    },
): ImageStorageReport {
    const summary: Record<ImageStorageState, ImageStorageCount> = {
        used: emptyCount(),
        desired: emptyCount(),
        protected: emptyCount(),
        reclaimable: emptyCount(),
        recent: emptyCount(),
        unknown: emptyCount(),
    };
    const groups = new Map<string, ImageListingRow[]>();
    for (const [index, row] of rows.entries()) {
        // Rows without an ID cannot be removed; keep each one separate.
        const key = row.id ?? `unknown-${index}`;
        const group = groups.get(key);
        if (group) group.push(row);
        else groups.set(key, [row]);
    }
    const images: ImageStorageEntry[] = [];
    const reclaimableIds: string[] = [];
    const desiredComplete = options.desiredIds !== null;
    const protectedIds = options.protectedIds ?? new Set<string>();
    const protectedComplete = options.protectedComplete ?? true;
    for (const group of groups.values()) {
        const id = group[0]!.id;
        const references = [...new Set(group.map((row) => displayReference(row.repository, row.tag)))];
        const used = group.some((row) => row.containers > 0);
        const desired = id !== null && options.desiredIds !== null && options.desiredIds.has(id);
        const protectedImage = (id !== null && protectedIds.has(id)) || group.some((row) => isProtected(row.repository, row.tag));
        const createdAt = group.find((row) => row.createdAt !== null)?.createdAt ?? null;
        const uniqueBytes = group.find((row) => row.uniqueBytes !== null)?.uniqueBytes ?? null;
        let state: ImageStorageState;
        if (used) state = "used";
        else if (desired) state = "desired";
        else if (protectedImage) state = "protected";
        else if (!old(createdAt, options.now)) state = createdAt === null ? "unknown" : "recent";
        else if (id === null || !desiredComplete || !protectedComplete) state = "unknown";
        else state = "reclaimable";
        addCount(summary[state], uniqueBytes);
        if (state === "reclaimable" && id !== null) reclaimableIds.push(id);
        images.push({ id, references, uniqueBytes, createdAt, state });
    }
    const order: Record<ImageStorageState, number> = {
        used: 0,
        desired: 1,
        protected: 2,
        reclaimable: 3,
        recent: 4,
        unknown: 5,
    };
    images.sort((a, b) => order[a.state] - order[b.state] || (a.references[0] ?? "").localeCompare(b.references[0] ?? ""));
    return { images, summary, reclaimableIds, desiredComplete };
}

/** Classify volumes by Docker's current container reference count only. Unused means unused right now, never unimportant. */
export function classifyVolumes(rows: VolumeListingRow[]): VolumeStorageReport {
    const summary: Record<VolumeStorageState, ImageStorageCount> = {
        used: emptyCount(),
        unused: emptyCount(),
        unknown: emptyCount(),
    };
    const volumes: VolumeStorageEntry[] = [];
    const removableNames: string[] = [];
    for (const row of rows) {
        const state: VolumeStorageState = row.links === null ? "unknown" : row.links > 0 ? "used" : "unused";
        const removable = state === "unused" && row.driver === "local" && row.scope === "local" && isVolumeName(row.name);
        addCount(summary[state], row.sizeBytes);
        if (removable) removableNames.push(row.name);
        volumes.push({ ...row, state, removable });
    }
    const order: Record<VolumeStorageState, number> = { used: 0, unused: 1, unknown: 2 };
    volumes.sort((a, b) => order[a.state] - order[b.state] || a.name.localeCompare(b.name));
    return { volumes, summary, removableNames };
}

export interface ResolutionBudget {
    /** Absolute epoch-ms deadline shared by every command of one inspection. */
    deadline?: number;
    /** Cap for one command; the caller supplies a shared deadline for the whole run. */
    timeoutMs?: number;
}

function remainingMs(budget: ResolutionBudget): number | null {
    let remaining = Number.POSITIVE_INFINITY;
    if (budget.deadline !== undefined) remaining = budget.deadline - Date.now();
    if (budget.timeoutMs !== undefined) remaining = Math.min(remaining, budget.timeoutMs);
    return Number.isFinite(remaining) ? Math.max(0, remaining) : null;
}

function expired(budget: ResolutionBudget): boolean {
    const remaining = remainingMs(budget);
    return remaining !== null && remaining <= 0;
}

function callTimeout(budget: ResolutionBudget): number | undefined {
    const remaining = remainingMs(budget);
    return remaining === null ? undefined : Math.max(1, remaining);
}

/**
 * Read Docker's creation timestamps for exact validated volume names. The
 * timestamp is the closest stable identity the local volume API exposes: a
 * replacement under the same name is expected to receive a new one. Any
 * incomplete or malformed answer is null, never a partial identity map.
 */
export async function readVolumeCreationTimes(
    runner: DockerRunner,
    names: readonly string[],
    budget: ResolutionBudget = {},
    maxBytes: number = VOLUME_INSPECT_MAX_BYTES,
): Promise<Map<string, string> | null> {
    const unique = [...new Set(names)];
    if (unique.length === 0 || unique.length > MAX_VOLUME_INSPECT || !unique.every(isVolumeName) || expired(budget)) return null;
    let result;
    try {
        result = await runner(["volume", "inspect", "--format", `{{.Name}}${VOLUME_IDENTITY_SEPARATOR}{{.CreatedAt}}`, ...unique], {
            timeoutMs: callTimeout(budget),
            maxBytes: Math.min(maxBytes, VOLUME_INSPECT_MAX_BYTES),
        });
    } catch {
        return null;
    }
    if (result.timedOut || result.code !== 0 || result.truncated) return null;
    const lines = result.stdout.trimEnd().split("\n").filter(Boolean);
    if (lines.length !== unique.length) return null;
    const identities = new Map<string, string>();
    for (const line of lines) {
        const first = line.indexOf(VOLUME_IDENTITY_SEPARATOR);
        if (first <= 0 || first !== line.lastIndexOf(VOLUME_IDENTITY_SEPARATOR)) return null;
        const name = line.slice(0, first);
        const createdAt = line.slice(first + 1);
        if (!isVolumeName(name) || !isVolumeCreatedAt(createdAt) || identities.has(name)) return null;
        identities.set(name, createdAt);
    }
    return unique.every((name) => identities.has(name)) ? identities : null;
}

export interface DesiredImageRead {
    ids: Set<string>;
    complete: boolean;
}

/**
 * Resolve the images declared by every stack to local image IDs. Any stack
 * whose effective configuration cannot be read makes the set incomplete: the
 * caller then classifies nothing as reclaimable rather than guessing. Every
 * Docker-backed step receives the remaining shared budget, so a slow stack
 * cannot hold the engine lock far past the caller's deadline.
 */
export async function readDesiredImageIds(
    root: string,
    provider: ComposeProvider,
    budget: ResolutionBudget = {},
): Promise<DesiredImageRead> {
    const ids = new Set<string>();
    let complete = true;
    let entries;
    try {
        entries = await readdir(root, { withFileTypes: true });
    } catch {
        return { ids, complete: false };
    }
    const refs = new Set<string>();
    for (const entry of entries) {
        if (expired(budget)) return { ids, complete: false };
        if (!isStackName(entry.name)) continue;
        // A symlinked folder with a stack-like name cannot be inspected safely:
        // mark the whole declared set incomplete instead of ignoring it.
        if (entry.isSymbolicLink()) {
            complete = false;
            continue;
        }
        if (!entry.isDirectory()) continue;
        let contents;
        try {
            contents = await readdir(join(root, entry.name), { withFileTypes: true });
        } catch {
            complete = false;
            continue;
        }
        // A folder without any Compose-looking file is not a stack. A folder
        // with one that the panel cannot analyze (override file, several
        // primary files, linked Compose file) is detected and makes the set
        // incomplete instead of being silently skipped like listStacks does.
        if (!contents.some((item) => (COMPOSE_ANY_FILES as readonly string[]).includes(item.name))) continue;
        try {
            const located = await locateComposeFile(root, entry.name);
            const cwd = dirname(located.path);
            const env = await readFileSafe(join(cwd, ENV_FILENAME), MAX_ENV_BYTES);
            if (expired(budget)) return { ids, complete: false };
            const facts = await provider.serviceImageFacts({
                composeFile: located.path,
                cwd,
                envFile: env?.path,
                timeoutMs: callTimeout(budget),
            });
            if (!facts) {
                complete = false;
                continue;
            }
            for (const fact of facts.values()) {
                if (fact.image) refs.add(fact.image);
            }
        } catch {
            complete = false;
        }
    }
    if (refs.size > MAX_DESIRED_REFS) return { ids, complete: false };
    for (const ref of refs) {
        if (expired(budget)) return { ids, complete: false };
        try {
            const result = await provider.inspectImages([ref], { timeoutMs: callTimeout(budget) });
            if (result.timedOut || result.truncated) {
                complete = false;
                continue;
            }
            if (result.code !== 0) {
                // A declared image that is simply not pulled locally protects nothing.
                if (/no such image/i.test(result.stderr)) continue;
                complete = false;
                continue;
            }
            let parsed: unknown;
            try {
                parsed = JSON.parse(result.stdout);
            } catch {
                complete = false;
                continue;
            }
            // One inspected ref must yield exactly one local image. An empty
            // array means the provider filtered out the reference, not success.
            if (!Array.isArray(parsed) || parsed.length !== 1) {
                complete = false;
                continue;
            }
            const entry = parsed[0];
            if (typeof entry !== "object" || entry === null) {
                complete = false;
                continue;
            }
            const value = canonicalImageId((entry as Record<string, unknown>).Id);
            if (value !== null) ids.add(value);
            else complete = false;
        } catch {
            complete = false;
        }
    }
    return { ids, complete };
}

async function readProtectedImageIds(
    provider: ComposeProvider,
    budget: ResolutionBudget,
    stacksRoot: string,
): Promise<{ ids: Set<string>; complete: boolean }> {
    const ids = new Set<string>();
    if (expired(budget)) return { ids, complete: false };
    let rollbackComplete = false;
    try {
        const result = await provider.inspectImages([ROLLBACK_TAG], { timeoutMs: callTimeout(budget) });
        if (!result.timedOut && !result.truncated) {
            if (result.code !== 0) {
                rollbackComplete = /no such image/i.test(result.stderr);
            } else {
                try {
                    const parsed: unknown = JSON.parse(result.stdout);
                    if (Array.isArray(parsed) && parsed.length === 1) {
                        const entry = parsed[0];
                        if (typeof entry === "object" && entry !== null) {
                            const value = canonicalImageId((entry as Record<string, unknown>).Id);
                            if (value !== null) {
                                ids.add(value);
                                rollbackComplete = true;
                            }
                        }
                    }
                } catch {
                    rollbackComplete = false;
                }
            }
        }
    } catch {
        rollbackComplete = false;
    }
    if (!rollbackComplete) return { ids, complete: false };
    // Digest deployment records are the second protection source (ADR 0065).
    // A malformed state area must make the whole protected set incomplete:
    // otherwise a recovery image could look reclaimable.
    try {
        const digestProtection = await readDigestDeployProtectedImageIds(stacksRoot);
        for (const id of digestProtection.ids) ids.add(id);
        return { ids, complete: digestProtection.complete };
    } catch {
        return { ids, complete: false };
    }
}

export interface VolumeStorageDependencies {
    runner: DockerRunner;
    timeoutMs: number;
    maxBytes: number;
    /** Shared deadline for the listing read. */
    deadline?: number;
}

/**
 * Read only the volume portion of Docker's detailed storage listing. Volume
 * removal revalidation uses this lighter read: unlike image classification it
 * does not need every stack's effective Compose configuration.
 */
export async function loadVolumeStorage(deps: VolumeStorageDependencies, now: number = Date.now()): Promise<VolumeStorageResult> {
    const failure = (code: "unavailable" | "slow" | "invalid"): VolumeStorageResult => ({ volumes: classifyVolumes([]), failure: code });
    const budget: ResolutionBudget = { deadline: deps.deadline, timeoutMs: deps.timeoutMs };
    if (expired(budget)) return failure("slow");
    let result;
    try {
        result = await deps.runner(MAINTENANCE_PREVIEW_ARGV, {
            timeoutMs: callTimeout(budget) ?? deps.timeoutMs,
            maxBytes: deps.maxBytes,
            env: { ...composeEnvironment(), BUILDX_BUILDER: "default" },
        });
    } catch {
        return failure("unavailable");
    }
    if (result.timedOut) return failure("slow");
    if (result.code !== 0 || result.truncated) return failure("unavailable");
    try {
        const listing = parseStorageListing(result.stdout, now);
        return { volumes: classifyVolumes(listing.volumes), failure: null };
    } catch {
        return failure("invalid");
    }
}

export interface ImageStorageDependencies {
    runner: DockerRunner;
    provider: ComposeProvider;
    stacksRoot: string;
    timeoutMs: number;
    maxBytes: number;
    /** Shared deadline for the listing and every declared/protected resolution. */
    deadline?: number;
}

/**
 * Read Docker's listing once and classify images against the declared set.
 * A failed read is reported as a failure code, never as an empty inventory.
 */
export async function loadImageStorage(deps: ImageStorageDependencies, now: number = Date.now()): Promise<ImageStorageResult> {
    const empty = classifyImages([], { now, desiredIds: new Set() });
    const failure = (code: "unavailable" | "slow" | "invalid"): ImageStorageResult => ({
        buildCache: { count: 0, bytes: 0 },
        images: empty,
        volumes: classifyVolumes([]),
        failure: code,
    });
    const budget: ResolutionBudget = { deadline: deps.deadline, timeoutMs: deps.timeoutMs };
    if (expired(budget)) return failure("slow");
    let result;
    try {
        result = await deps.runner(MAINTENANCE_PREVIEW_ARGV, {
            timeoutMs: callTimeout(budget) ?? deps.timeoutMs,
            maxBytes: deps.maxBytes,
            env: { ...composeEnvironment(), BUILDX_BUILDER: "default" },
        });
    } catch {
        return failure("unavailable");
    }
    if (result.timedOut) return failure("slow");
    if (result.code !== 0 || result.truncated) return failure("unavailable");
    let listing: StorageListing;
    try {
        listing = parseStorageListing(result.stdout, now);
    } catch {
        return failure("invalid");
    }
    if (expired(budget)) return failure("slow");
    let desiredIds: Set<string> | null = null;
    try {
        const desired = await readDesiredImageIds(deps.stacksRoot, deps.provider, budget);
        if (desired.complete) desiredIds = desired.ids;
    } catch {
        desiredIds = null;
    }
    if (expired(budget)) return failure("slow");
    let protectedIds = new Set<string>();
    let protectedComplete: boolean;
    try {
        const protectedRead = await readProtectedImageIds(deps.provider, budget, deps.stacksRoot);
        protectedIds = protectedRead.ids;
        protectedComplete = protectedRead.complete;
    } catch {
        protectedComplete = false;
    }
    return {
        buildCache: listing.buildCache,
        images: classifyImages(listing.rows, { now, desiredIds, protectedIds, protectedComplete }),
        volumes: classifyVolumes(listing.volumes),
        failure: null,
    };
}
