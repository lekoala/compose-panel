import type { ComposeProvider, ServiceImageFact } from "../../compose-provider.ts";
import { isFullImageId } from "../../image-check-core.ts";
import { parseComposeImages, parseComposePs, parseContainerImages, parseImageInspect, type ImageDetails } from "../../compose-state.ts";
import type { LocalDigestResolution, NotTrackedReason, RemoteCheckReason, RemoteVerdict } from "../../image-check-core.ts";
import { resolveLocalDigest } from "../../image-check-core.ts";
import { listStacks } from "../../stacks.ts";
import { resolveProjectContext, type ProjectContext, type ProjectListCache } from "../../status.ts";
import { findByTag, normalizeReference } from "../../updates.ts";

/** Cross-stack inventory bounds (ADR 0070): fixed, never multiplied by stack count. */
export const UPDATE_INVENTORY_MAX_STACKS = 100;
export const UPDATE_INVENTORY_MAX_SERVICES = 200;
export const UPDATE_INVENTORY_MAX_REFERENCES = 100;
/** Local discovery is bounded independently of the number of stacks. */
export const UPDATE_INVENTORY_DISCOVERY_TIMEOUT_MS = 15_000;

export type InventoryDeploymentState = "not-deployed" | "not-running" | "up-to-date" | "update-ready" | "unknown";

export type InventorySkipReason =
    | "invalid-compose"
    | "unsafe-env"
    | "ambiguous-project"
    | "docker-unavailable"
    | "missing-project-identity"
    | "inventory-limit"
    | "discovery-timeout";

export interface InventorySkippedStack {
    stack: string;
    reason: InventorySkipReason;
}

export interface InventoryServiceUse {
    stack: string;
    service: string;
    /** Effective image reference exactly as Compose resolved it. */
    reference: string;
    /** Verified Compose project identity when one exists or is provable for creation. */
    project: string | null;
    /** Image IDs the service's active containers run, when Docker answered. */
    runningImageIds: string[];
    /** Local deployment comparison, independent of the remote registry verdict. */
    deployment: InventoryDeploymentState;
}

export interface InventoryReferenceGroup {
    /** Normalized mutable reference used for deduplication. */
    key: string;
    /** Canonical display/check reference (the normalized form). */
    reference: string;
    uses: InventoryServiceUse[];
    localImageId: string | null;
    /** Local digest when this reference is inside the bounded local/remote-check scope. */
    localDigest: LocalDigestResolution | null;
    /** Whether this reference is inside the bounded remote-check scope. */
    withinCheckLimit: boolean;
    /** Null before a check, or when the reference-limit slice deliberately did not check it. */
    verdict: RemoteVerdict | null;
}

export interface InventoryExcludedService {
    stack: string;
    service: string;
    reference: string | null;
    reason: NotTrackedReason;
}

export interface UpdatesInventoryDiscovery {
    /** Exact projection whose change makes a completed global result unpublishable. */
    signature: string;
    groups: InventoryReferenceGroup[];
    excluded: InventoryExcludedService[];
    skipped: InventorySkippedStack[];
    totalStacks: number;
    totalServices: number;
    totalReferences: number;
    omittedStacks: number;
    omittedServices: number;
    omittedReferences: number;
}

interface PendingUse {
    stack: string;
    service: string;
    reference: string;
    project: string | null;
    deployedProject: boolean;
    runningContainers: RunningContainerFact[];
    runningComplete: boolean;
}

interface PendingGroup {
    key: string;
    reference: string;
    uses: PendingUse[];
}

interface RunningContainerFact {
    container: string;
    imageId: string;
    /** Reference this container was created with, when it can be proven. */
    reference: string | null;
}

interface RunningFacts {
    complete: boolean;
    containers: Map<string, RunningContainerFact[]>;
}

function emptyRunningFacts(complete: boolean): RunningFacts {
    return { complete, containers: new Map() };
}

/** Whether a mutable reference is eligible for the remote comparison (ADR 0041 rules). */
export function trackedImageReason(fact: ServiceImageFact): NotTrackedReason | null {
    if (fact.build) return "build";
    if (!fact.image) return "no-image";
    if (fact.image.includes("@")) return "digest-pinned";
    if (isFullImageId(fact.image)) return "image-id";
    return null;
}

function targetOf(context: ProjectContext): {
    project?: string;
    composeFile: string;
    cwd: string;
    envFile?: string;
    disableOciRemote: true;
} {
    return {
        project: context.project ?? undefined,
        composeFile: context.composeFile,
        cwd: context.cwd,
        envFile: context.envFile ?? undefined,
        // A remote OCI include would turn local inventory discovery into a
        // registry read. Compose fails closed instead; the stack is skipped.
        disableOciRemote: true,
    };
}

/** Read running image IDs and join them to services through `compose ps`; no mutation and no registry access. */
async function loadRunningFacts(
    provider: ComposeProvider,
    target: {
        project: string;
        composeFile: string;
        cwd: string;
        envFile?: string;
        timeoutMs?: number;
        deadlineMs?: number;
        now?: () => number;
    },
): Promise<RunningFacts> {
    try {
        const [servicesResult, imagesResult] = await Promise.all([
            provider.projectServices({ ...target, activeOnly: true }),
            provider.projectImages(target),
        ]);
        if (
            servicesResult.code !== 0 ||
            servicesResult.timedOut ||
            servicesResult.truncated ||
            imagesResult.code !== 0 ||
            imagesResult.timedOut ||
            imagesResult.truncated
        ) {
            return emptyRunningFacts(false);
        }
        const services = parseComposePs(servicesResult.stdout);
        const images = new Map(parseComposeImages(imagesResult.stdout).map((row) => [row.container, row.imageId]));
        const containers = new Map<string, RunningContainerFact[]>();
        const recoverable: RunningContainerFact[] = [];
        for (const service of services) {
            // Only a container that is actually up can prove the image the
            // service currently runs; a stopped container is not a running fact.
            if (!service.container || !["running", "restarting", "paused"].includes(service.state.toLowerCase())) continue;
            const imageId = images.get(service.container);
            if (!imageId) continue;
            const fact: RunningContainerFact = { container: service.container, imageId, reference: service.image };
            const list = containers.get(service.name) ?? [];
            list.push(fact);
            containers.set(service.name, list);
            // With the containerd image store `compose ps` can degrade to the
            // bare image ID after a tag moves. The container still carries the
            // reference it was created with, exactly like the stack-scoped
            // update detection recovers it.
            if (!service.image || isFullImageId(service.image)) recoverable.push(fact);
        }
        if (recoverable.length > 0) {
            // The two project reads may have consumed most of the budget;
            // recovery gets only what remains of the same deadline.
            const recoveryTimeout =
                target.deadlineMs === undefined
                    ? target.timeoutMs
                    : Math.max(0, Math.floor(target.deadlineMs - (target.now ?? Date.now)()));
            const recoveredResult =
                recoveryTimeout === 0
                    ? null
                    : await provider.inspectContainers(
                          recoverable.map((fact) => fact.container),
                          { timeoutMs: recoveryTimeout },
                      );
            if (recoveredResult && recoveredResult.code === 0 && !recoveredResult.timedOut && !recoveredResult.truncated) {
                const recovered = parseContainerImages(recoveredResult.stdout);
                for (const fact of recoverable) {
                    const metadata = recovered.get(fact.container);
                    if (metadata && metadata.detail.id === fact.imageId) fact.reference = metadata.reference;
                }
            } else {
                for (const fact of recoverable) fact.reference = null;
            }
        }
        for (const list of containers.values()) list.sort((a, b) => a.container.localeCompare(b.container));
        return { complete: true, containers };
    } catch {
        return emptyRunningFacts(false);
    }
}

async function inspectLocalImages(
    provider: ComposeProvider,
    references: string[],
    options: { timeoutMs?: number } = {},
): Promise<{ details: ImageDetails[]; failure: RemoteCheckReason | null }> {
    if (references.length === 0) return { details: [], failure: null };
    try {
        const result = await provider.inspectImages(references, options);
        if (result.timedOut) return { details: [], failure: "timeout" };
        if (result.truncated) return { details: [], failure: "invalid-output" };
        // A missing reference makes the CLI exit non-zero while still printing
        // the others, so whatever came back is parsed and checked by reference.
        return { details: parseImageInspect(result.stdout), failure: null };
    } catch {
        return { details: [], failure: "unsupported" };
    }
}

function unknownDigest(reference: string, reason: RemoteCheckReason): LocalDigestResolution {
    return { kind: "unknown", reference, reason };
}

function deploymentOf(use: PendingUse, localImageId: string | null): InventoryServiceUse {
    let deployment: InventoryDeploymentState;
    if (!use.deployedProject) deployment = "not-deployed";
    else if (!use.runningComplete) deployment = "unknown";
    else if (use.runningContainers.length === 0) deployment = "not-running";
    else if (!localImageId) deployment = "unknown";
    else {
        let outdated = false;
        let unproven = false;
        for (const container of use.runningContainers) {
            // A pending configuration edit is not an update of the running service:
            // every active container must be traceable to the same normalized
            // reference before its image ID is compared. Replicas may be mixed.
            if (
                !container.reference ||
                isFullImageId(container.reference) ||
                normalizeReference(container.reference) !== normalizeReference(use.reference)
            ) {
                unproven = true;
                break;
            }
            if (container.imageId !== localImageId) outdated = true;
        }
        if (unproven) deployment = "unknown";
        else deployment = outdated ? "update-ready" : "up-to-date";
    }
    return {
        stack: use.stack,
        service: use.service,
        reference: use.reference,
        project: use.project,
        runningImageIds: use.runningContainers.map((container) => container.imageId),
        deployment,
    };
}

function skipReasonForContext(kind: ProjectContext["kind"]): InventorySkipReason {
    if (kind === "invalid") return "unsafe-env";
    if (kind === "ambiguous") return "ambiguous-project";
    if (kind === "unavailable") return "docker-unavailable";
    return "missing-project-identity";
}

/**
 * Discover the local cross-stack inventory without contacting any registry.
 * Every fact comes through existing safe filesystem/project resolution and the
 * ComposeProvider boundary. One invalid stack becomes a skipped entry; the
 * remaining stacks are still inventoried.
 */
export async function discoverUpdatesInventory(
    root: string,
    provider: ComposeProvider,
    options: {
        maxStacks?: number;
        maxServices?: number;
        maxReferences?: number;
        /** Epoch millisecond deadline shared by every Docker/Compose read. */
        deadlineMs?: number;
        now?: () => number;
    } = {},
): Promise<UpdatesInventoryDiscovery> {
    const maxStacks = options.maxStacks ?? UPDATE_INVENTORY_MAX_STACKS;
    const maxServices = options.maxServices ?? UPDATE_INVENTORY_MAX_SERVICES;
    const maxReferences = options.maxReferences ?? UPDATE_INVENTORY_MAX_REFERENCES;
    const now = options.now ?? Date.now;
    const deadlineMs = options.deadlineMs ?? now() + UPDATE_INVENTORY_DISCOVERY_TIMEOUT_MS;
    const remaining = (): number => deadlineMs - now();
    const expired = (): boolean => remaining() <= 0;
    const budget = (): { timeoutMs: number } => ({ timeoutMs: Math.max(1, Math.floor(remaining())) });
    const descriptors = await listStacks(root);
    const projectListCache: ProjectListCache = {};
    const skipped: InventorySkippedStack[] = [];
    const pending = new Map<string, PendingGroup>();
    const excluded: InventoryExcludedService[] = [];
    let totalServices = 0;
    let acceptedServices = 0;
    let omittedServices = 0;
    let omittedStackCount = 0;

    for (const [index, descriptor] of descriptors.entries()) {
        if (index >= maxStacks) {
            skipped.push({ stack: descriptor.name, reason: "inventory-limit" });
            omittedStackCount += 1;
            continue;
        }
        if (expired()) {
            skipped.push({ stack: descriptor.name, reason: "discovery-timeout" });
            omittedStackCount += 1;
            continue;
        }
        let context: ProjectContext;
        try {
            // verifyCreation: an undeployed stack is included only when Compose
            // itself can prove the effective project identity from its files.
            context = await resolveProjectContext(root, descriptor.name, provider, true, {
                deadlineMs,
                now,
                disableOciRemote: true,
                projectListCache,
            });
        } catch {
            skipped.push({ stack: descriptor.name, reason: "invalid-compose" });
            continue;
        }
        if (context.kind !== "resolved" && context.kind !== "absent") {
            const reason = expired() ? "discovery-timeout" : skipReasonForContext(context.kind);
            skipped.push({ stack: descriptor.name, reason });
            if (reason === "discovery-timeout") omittedStackCount += 1;
            continue;
        }
        if (!context.project) {
            skipped.push({ stack: descriptor.name, reason: "missing-project-identity" });
            continue;
        }
        const target = targetOf(context);
        if (expired()) {
            skipped.push({ stack: descriptor.name, reason: "discovery-timeout" });
            omittedStackCount += 1;
            continue;
        }
        let facts: Map<string, ServiceImageFact> | null;
        try {
            facts = await provider.serviceImageFacts({ ...target, ...budget() });
        } catch {
            facts = null;
        }
        if (!facts) {
            const reason = expired() ? "discovery-timeout" : "invalid-compose";
            skipped.push({ stack: descriptor.name, reason });
            if (reason === "discovery-timeout") omittedStackCount += 1;
            continue;
        }
        totalServices += facts.size;
        const running =
            context.kind !== "resolved"
                ? emptyRunningFacts(true)
                : expired()
                  ? emptyRunningFacts(false)
                  : await loadRunningFacts(provider, { ...target, project: context.project, ...budget(), deadlineMs, now });
        for (const [service, fact] of [...facts].sort(([a], [b]) => a.localeCompare(b))) {
            if (acceptedServices >= maxServices) {
                omittedServices += 1;
                continue;
            }
            acceptedServices += 1;
            const untracked = trackedImageReason(fact);
            if (untracked) {
                excluded.push({ stack: descriptor.name, service, reference: fact.image, reason: untracked });
                continue;
            }
            const reference = fact.image!;
            const key = normalizeReference(reference);
            let group = pending.get(key);
            if (!group) {
                group = { key, reference: key, uses: [] };
                pending.set(key, group);
            }
            group.uses.push({
                stack: descriptor.name,
                service,
                reference,
                project: context.project,
                deployedProject: context.kind === "resolved",
                runningContainers: running.containers.get(service) ?? [],
                runningComplete: running.complete,
            });
        }
    }

    const sortedPending = [...pending.values()].sort((a, b) => a.key.localeCompare(b.key));
    const checkable = sortedPending.slice(0, maxReferences);
    const local = expired()
        ? { details: [], failure: "timeout" as const }
        : await inspectLocalImages(
              provider,
              checkable.map((group) => group.reference),
              budget(),
          );
    const groups: InventoryReferenceGroup[] = sortedPending.map((group, index) => {
        const withinCheckLimit = index < maxReferences;
        const detail = withinCheckLimit && !local.failure ? findByTag(local.details, group.reference) : undefined;
        const localImageId = detail?.id ?? null;
        const localDigest = withinCheckLimit
            ? local.failure
                ? unknownDigest(group.reference, local.failure)
                : resolveLocalDigest(detail, group.reference)
            : null;
        return {
            key: group.key,
            reference: group.reference,
            uses: group.uses.map((use) => deploymentOf(use, localImageId)),
            localImageId,
            localDigest,
            withinCheckLimit,
            verdict: null,
        };
    });
    excluded.sort((a, b) => `${a.stack}\0${a.service}`.localeCompare(`${b.stack}\0${b.service}`));

    const omittedReferences = Math.max(0, sortedPending.length - maxReferences);
    const omittedStacks = omittedStackCount;
    const signature = JSON.stringify({
        skipped,
        groups: groups.map((group) => ({
            key: group.key,
            reference: group.reference,
            localImageId: group.localImageId,
            localDigest: group.localDigest,
            withinCheckLimit: group.withinCheckLimit,
            uses: group.uses.map((use) => ({
                stack: use.stack,
                service: use.service,
                reference: use.reference,
                project: use.project,
                runningImageIds: use.runningImageIds,
                deployment: use.deployment,
            })),
        })),
        excluded,
        totalStacks: descriptors.length,
        totalServices,
        totalReferences: sortedPending.length,
        omittedStacks,
        omittedServices,
        omittedReferences,
    });
    return {
        signature,
        groups,
        excluded,
        skipped,
        totalStacks: descriptors.length,
        totalServices,
        totalReferences: sortedPending.length,
        omittedStacks,
        omittedServices,
        omittedReferences,
    };
}

export interface InventoryGroupFacts {
    updateAvailable: boolean;
    updateReady: boolean;
    upToDate: boolean;
    unknown: boolean;
    unchecked: boolean;
}

/**
 * Independent facts of one reference. They deliberately overlap: a registry
 * failure does not erase a locally proven update-ready service, and a newer
 * remote digest does not erase the update already downloaded locally.
 */
export function inventoryGroupFacts(group: InventoryReferenceGroup): InventoryGroupFacts {
    const updateAvailable = group.verdict?.kind === "update-available";
    const updateReady = group.uses.some((use) => use.deployment === "update-ready");
    const unknown = group.verdict?.kind === "unknown" || group.uses.some((use) => use.deployment === "unknown");
    return {
        updateAvailable,
        updateReady,
        upToDate: group.verdict?.kind === "up-to-date" && !updateReady && !unknown,
        unknown,
        unchecked: group.verdict === null,
    };
}

/** Conservative group status for summary/filtering; per-service deployment badges stay separate. */
export function inventoryGroupStatus(
    group: InventoryReferenceGroup,
): "unchecked" | "update-available" | "update-ready" | "up-to-date" | "unknown" {
    const verdict = group.verdict;
    if (!verdict) return "unchecked";
    if (verdict.kind === "unknown") return "unknown";
    if (verdict.kind === "update-available") return "update-available";
    if (verdict.kind !== "up-to-date") return "unchecked";
    if (group.uses.some((use) => use.deployment === "update-ready")) return "update-ready";
    if (group.uses.some((use) => use.deployment === "unknown")) return "unknown";
    return "up-to-date";
}
