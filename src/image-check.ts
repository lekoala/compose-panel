import type { CommandResult } from "./docker.ts";
import type { ComposeProvider, ServiceImageFact } from "./compose-provider.ts";
import { parseImageInspect, type ImageDetails } from "./compose-state.ts";
import { findByTag, normalizeReference } from "./updates.ts";
import { classifyRemoteResult, isFullImageId, parseRemoteManifest, resolveLocalDigest } from "./image-check-core.ts";
import type { LocalDigestResolution, RemoteCheckReason, RemoteVerdict } from "./image-check-core.ts";
import type { InventoryReferenceGroup, UpdatesInventoryDiscovery } from "./features/updates/inventory.ts";
export {
    classifyRemoteResult,
    isManifestMediaType,
    normalizeRepository,
    parseRemoteManifest,
    resolveLocalDigest,
} from "./image-check-core.ts";
export type { LocalDigestResolution, NotTrackedReason, RemoteCheckReason, RemoteVerdict } from "./image-check-core.ts";

/**
 * Remote image check (ADR 0041, part B). It answers exactly one question:
 * does the tag a service references still resolve, in its registry, to the
 * digest Docker recorded for that tag locally? Anything less certain is
 * `unknown` with a reason; nothing is downloaded and no container is touched.
 */

/** Whole-check deadline, covering every registry query it starts. */
export const IMAGE_CHECK_TIMEOUT_MS = 30_000;
/** At most this many registries are queried at once (bounded fan-out). */
const REMOTE_CONCURRENCY = 4;
/**
 * A stack check reserves the end of its deadline for validation. The read
 * timeout is slightly shorter so subprocess termination stays inside the
 * reserve; registry time is what remains before it.
 */
const VALIDATION_RESERVE_MAX_MS = 6_000;

function validationReserveMs(timeoutMs: number): number {
    return Math.min(VALIDATION_RESERVE_MAX_MS, Math.max(1, Math.floor(timeoutMs / 3)));
}

function validationReadTimeoutMs(timeoutMs: number): number {
    return Math.max(1, Math.floor((validationReserveMs(timeoutMs) * 5) / 6));
}

function registryPhaseMs(timeoutMs: number): number {
    return Math.max(1, timeoutMs - validationReserveMs(timeoutMs));
}
/** A stack with more pullable images than this is refused instead of hammering registries. */
const MAX_TRACKED_SERVICES = 50;
const GLOBAL_CHECK_SCOPE = "\0global-image-check";

export interface ServiceRemoteCheck {
    service: string;
    /** The validated reference the verdict belongs to; null when the service declares none. */
    reference: string | null;
    verdict: RemoteVerdict;
}

/** The last check of one stack, kept in memory only (no TTL cache, no persistence). */
export interface ImageCheckView {
    stack: string;
    status: "running" | "done";
    startedAt: number;
    finishedAt: number | null;
    /**
     * The result was not published because the local state changed while the
     * check ran. It carries no verdict: the page asks for another check.
     */
    discarded: boolean;
    services: ServiceRemoteCheck[];
}

export type GlobalImageCheckDiscardReason = "changed" | "deadline" | "discovery-failed" | "execution-refused" | "shutdown" | "failed";

/** The last cross-stack inventory check, kept in memory only like the stack-scoped result. */
export interface GlobalImageCheckView {
    status: "running" | "done";
    startedAt: number;
    finishedAt: number | null;
    /** Discarded results carry no inventory verdict: the page asks for another check. */
    discarded: boolean;
    discardReason: GlobalImageCheckDiscardReason | null;
    /** Locally discovered inventory. Present while running once discovery completed; verdicts are added only on publication. */
    inventory: UpdatesInventoryDiscovery | null;
    progress: { completed: number; total: number };
}

export interface GlobalImageCheckInput {
    /** Registry-free inventory discovery. It runs in the background after the single-flight reservation; the argument is the shared epoch deadline. */
    discover: (deadlineMs: number) => Promise<UpdatesInventoryDiscovery>;
    /** Checked after asynchronous discovery and before the first registry query. */
    beforeExecute?: () => boolean;
}

export interface ImageCheckTarget {
    project?: string;
    composeFile: string;
    cwd: string;
    envFile?: string;
}

export class ImageCheckBusyError extends Error {
    constructor(message = "Another image check is already running. Wait for it to finish, then try again.") {
        super(message);
        this.name = "ImageCheckBusyError";
    }
}

export class ImageCheckDisabledError extends Error {
    constructor(message = "The panel is shutting down and no longer starts image checks.") {
        super(message);
        this.name = "ImageCheckDisabledError";
    }
}

export class ImageCheckRefusedError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "ImageCheckRefusedError";
    }
}

export interface ImageCheckOptions {
    timeoutMs?: number;
    /** Called once when a check finishes, for the audit log. Never allowed to throw. */
    onFinish?: (view: ImageCheckView) => void;
    /** Called once when a cross-stack check finishes, for the audit log. Never allowed to throw. */
    onGlobalFinish?: (view: GlobalImageCheckView) => void;
    now?: () => number;
}

/**
 * One check at a time for the whole panel, last result in memory per stack.
 * A check reads the registry through the provider and publishes only when the
 * stack's local state (generation, references, local digests) is still the one
 * it started from; otherwise its result is discarded, never displayed.
 */
export class ImageCheckManager {
    private readonly last = new Map<string, ImageCheckView>();
    private global: GlobalImageCheckView | null = null;
    private readonly generations = new Map<string, number>();
    private globalGeneration = 0;
    private readonly timeoutMs: number;
    private readonly now: () => number;
    private running: string | null = null;
    private task: Promise<void> | null = null;
    private shuttingDown = false;

    constructor(
        private readonly provider: ComposeProvider,
        private readonly options: ImageCheckOptions = {},
    ) {
        this.timeoutMs = options.timeoutMs ?? IMAGE_CHECK_TIMEOUT_MS;
        this.now = options.now ?? Date.now;
    }

    forStack(stack: string): ImageCheckView | null {
        return this.last.get(stack) ?? null;
    }

    forGlobal(): GlobalImageCheckView | null {
        return this.global;
    }

    /** One check for the whole panel, whatever the stack. */
    isRunning(stack?: string): boolean {
        return stack === undefined ? this.running !== null : this.running === stack;
    }

    /**
     * The stack's local state changed through a save: only its own references
     * can differ. A finished verdict is dropped; an in-flight check will discard
     * itself through the generation it recorded.
     */
    changed(stack: string): void {
        this.generations.set(stack, (this.generations.get(stack) ?? 0) + 1);
        const view = this.last.get(stack);
        if (view && view.status === "done") this.last.delete(stack);
        // A global inventory depends on every stack configuration.
        if (this.global?.status === "done") this.global = null;
    }

    /**
     * A mutation started or ended, so the engine-wide image store may have
     * changed. A tag can be shared by several stacks (Pull in one changes the
     * local digest the other compared against), so every stored verdict is
     * dropped and every in-flight check is invalidated, whichever stack it
     * belongs to. Re-running Check is the only way to get a fresh verdict.
     */
    imagesChanged(): void {
        this.globalGeneration += 1;
        for (const [stack, view] of this.last) {
            if (view.status === "done") this.last.delete(stack);
        }
        if (this.global?.status === "done") this.global = null;
    }

    /**
     * Start a check. Only the effective configuration is read before this
     * returns, so the caller can redirect at once; the registry queries run in
     * the background, bounded by one shared deadline.
     */
    async start(input: { stack: string; target: ImageCheckTarget }): Promise<ImageCheckView> {
        if (this.shuttingDown) throw new ImageCheckDisabledError();
        if (this.running !== null) throw new ImageCheckBusyError();
        // Reserve synchronously: two requests cannot both pass the check above.
        this.running = input.stack;
        const startedAt = this.now();
        const generation = this.generations.get(input.stack) ?? 0;
        const globalGeneration = this.globalGeneration;
        let facts: Map<string, ServiceImageFact> | null;
        try {
            facts = await this.provider.serviceImageFacts({ ...input.target, timeoutMs: registryPhaseMs(this.timeoutMs) });
        } catch {
            facts = null;
        }
        if (!facts) {
            this.running = null;
            throw new ImageCheckRefusedError("The Compose configuration could not be read, so the registry was not checked.");
        }
        // The configuration read awaits a subprocess: shutdown may have begun.
        if (this.shuttingDown) {
            this.running = null;
            throw new ImageCheckDisabledError();
        }
        const untracked: ServiceRemoteCheck[] = [];
        const tracked: TrackedImage[] = [];
        for (const [service, fact] of sortedFacts(facts)) {
            if (fact.build) {
                untracked.push({ service, reference: fact.image, verdict: { kind: "not-tracked", reason: "build" } });
                continue;
            }
            const reference = fact.image;
            if (!reference) {
                untracked.push({ service, reference: null, verdict: { kind: "not-tracked", reason: "no-image" } });
                continue;
            }
            if (reference.includes("@")) {
                untracked.push({ service, reference, verdict: { kind: "not-tracked", reason: "digest-pinned" } });
                continue;
            }
            if (isFullImageId(reference)) {
                untracked.push({ service, reference, verdict: { kind: "not-tracked", reason: "image-id" } });
                continue;
            }
            tracked.push({ service, reference });
        }
        if (tracked.length > MAX_TRACKED_SERVICES) {
            this.running = null;
            throw new ImageCheckRefusedError("This stack declares more images than the panel checks at once. Nothing was checked.");
        }
        const view: ImageCheckView = {
            stack: input.stack,
            status: "running",
            startedAt,
            finishedAt: null,
            discarded: false,
            // Only services that are known not to be checked yet: tracked ones
            // get their verdict when (and only if) the result is published.
            services: untracked,
        };
        this.last.set(input.stack, view);
        const task = this.check({
            stack: input.stack,
            target: input.target,
            generation,
            globalGeneration,
            signature: signatureOf(facts),
            tracked,
            untracked,
            startedAt,
        });
        this.task = task;
        void task
            .catch(() => undefined)
            .then(() => {
                // An unexpected failure must not leave the page waiting forever.
                if (this.last.get(input.stack)?.status === "running") this.last.delete(input.stack);
                if (this.task === task) this.task = null;
                this.running = null;
            });
        return view;
    }

    /**
     * Start a cross-stack inventory check. The single-flight reservation is
     * synchronous; discovery then runs in the background and the session/state
     * gate is evaluated again before the first registry query (ADR 0070).
     */
    async startGlobal(input: GlobalImageCheckInput): Promise<GlobalImageCheckView> {
        if (this.shuttingDown) throw new ImageCheckDisabledError();
        if (this.running !== null) throw new ImageCheckBusyError();
        this.running = GLOBAL_CHECK_SCOPE;
        const startedAt = this.now();
        const view: GlobalImageCheckView = {
            status: "running",
            startedAt,
            finishedAt: null,
            discarded: false,
            discardReason: null,
            inventory: null,
            progress: { completed: 0, total: 0 },
        };
        this.global = view;
        const task = this.checkGlobal(input, view);
        this.task = task;
        void task
            .catch(() => {
                if (this.global?.status === "running") {
                    const failed: GlobalImageCheckView = {
                        ...this.global,
                        status: "done",
                        finishedAt: this.now(),
                        discarded: true,
                        discardReason: "failed",
                        inventory: null,
                    };
                    this.global = failed;
                    this.finishGlobal(failed);
                }
            })
            .then(() => {
                if (this.task === task) this.task = null;
                this.running = null;
            });
        return view;
    }

    /** Refuse new checks and wait (bounded) for a running one. */
    async shutdown(graceMs: number): Promise<void> {
        this.shuttingDown = true;
        const task = this.task;
        if (!task) return;
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
            await Promise.race([
                task,
                new Promise<void>((resolve) => {
                    timer = setTimeout(resolve, graceMs);
                }),
            ]);
        } finally {
            clearTimeout(timer);
        }
    }

    private async checkGlobal(input: GlobalImageCheckInput, view: GlobalImageCheckView): Promise<void> {
        const deadline = view.startedAt + this.timeoutMs;
        const engineGenerationAtStart = this.globalGeneration;
        let discovery: UpdatesInventoryDiscovery;
        try {
            discovery = await input.discover(deadline);
        } catch {
            this.discardGlobal(view, "discovery-failed");
            return;
        }
        if (this.shuttingDown) {
            this.discardGlobal(view, "shutdown");
            return;
        }
        if (this.globalGeneration !== engineGenerationAtStart) {
            this.discardGlobal(view, "changed");
            return;
        }
        if (this.now() >= deadline) {
            this.discardGlobal(view, "deadline");
            return;
        }
        if (input.beforeExecute && !input.beforeExecute()) {
            this.discardGlobal(view, "execution-refused");
            return;
        }

        const checkable = discovery.groups.filter((group) => group.withinCheckLimit);
        view.inventory = discovery;
        view.progress = { completed: 0, total: checkable.length };
        const stacks = new Set<string>();
        for (const group of discovery.groups) for (const use of group.uses) stacks.add(use.stack);
        for (const entry of discovery.excluded) stacks.add(entry.stack);
        for (const entry of discovery.skipped) stacks.add(entry.stack);
        const generations = this.generationSnapshot(stacks);
        const globalGeneration = this.globalGeneration;
        let completed = 0;
        const checked = await mapPool(checkable, REMOTE_CONCURRENCY, async (group): Promise<InventoryReferenceGroup> => {
            const verdict = group.localDigest ? await this.compareRemote(group.reference, group.localDigest, deadline) : null;
            completed += 1;
            view.progress = { completed, total: checkable.length };
            return { ...group, verdict };
        });
        const byKey = new Map(checked.map((group) => [group.key, group]));
        const groups = discovery.groups.map((group) => byKey.get(group.key) ?? group);
        const publish = await this.stillCurrentGlobal(input, discovery, generations, globalGeneration, deadline);
        const finishedAt = this.now();
        if (!publish) {
            const reason = this.shuttingDown ? "shutdown" : this.now() >= deadline ? "deadline" : "changed";
            this.discardGlobal(view, reason, finishedAt);
            return;
        }
        const done: GlobalImageCheckView = {
            status: "done",
            startedAt: view.startedAt,
            finishedAt,
            discarded: false,
            discardReason: null,
            inventory: { ...discovery, groups },
            progress: { completed, total: checkable.length },
        };
        this.global = done;
        this.finishGlobal(done);
    }

    /** The one authoritative remote comparison shared by stack-scoped and global checks. */
    private async compareRemote(reference: string, resolution: LocalDigestResolution, deadline: number): Promise<RemoteVerdict> {
        if (resolution.kind === "unknown") return { kind: "unknown", reason: resolution.reason };
        const remaining = deadline - this.now();
        if (remaining <= 0) return { kind: "unknown", reason: "timeout" };
        let result: CommandResult;
        try {
            result = await this.provider.inspectRemoteManifest(reference, {
                timeoutMs: Math.min(remaining, this.timeoutMs),
            });
        } catch {
            result = { code: -1, stdout: "", stderr: "", timedOut: false, truncated: false };
        }
        if (result.timedOut) return { kind: "unknown", reason: "timeout" };
        if (result.code !== 0 || result.truncated) return { kind: "unknown", reason: classifyRemoteResult(result) };
        const remote = parseRemoteManifest(result.stdout);
        if (!remote) return { kind: "unknown", reason: "invalid-output" };
        return remote.digest === resolution.digest
            ? { kind: "up-to-date", localDigest: resolution.digest, remoteDigest: remote.digest }
            : { kind: "update-available", localDigest: resolution.digest, remoteDigest: remote.digest };
    }

    private generationSnapshot(stacks: Iterable<string>): Map<string, number> {
        const snapshot = new Map<string, number>();
        for (const stack of stacks) snapshot.set(stack, this.generations.get(stack) ?? 0);
        return snapshot;
    }

    private sameGenerations(snapshot: Map<string, number>, globalGeneration: number): boolean {
        if (this.globalGeneration !== globalGeneration) return false;
        for (const [stack, generation] of snapshot) {
            if ((this.generations.get(stack) ?? 0) !== generation) return false;
        }
        return true;
    }

    /**
     * Global publish guard (ADR 0070): rediscover the whole scope and compare
     * its exact signature, including local digests, then close with deadline,
     * shutdown and generation checks after the last await.
     */
    private async stillCurrentGlobal(
        input: GlobalImageCheckInput,
        discovery: UpdatesInventoryDiscovery,
        generations: Map<string, number>,
        globalGeneration: number,
        deadline: number,
    ): Promise<boolean> {
        if (this.shuttingDown) return false;
        if (this.now() >= deadline) return false;
        if (!this.sameGenerations(generations, globalGeneration)) return false;
        let current: UpdatesInventoryDiscovery;
        try {
            current = await input.discover(deadline);
        } catch {
            return false;
        }
        if (this.shuttingDown || this.now() >= deadline) return false;
        if (current.signature !== discovery.signature) return false;
        return this.sameGenerations(generations, globalGeneration);
    }

    private discardGlobal(view: GlobalImageCheckView, reason: GlobalImageCheckDiscardReason, finishedAt = this.now()): void {
        const discarded: GlobalImageCheckView = {
            ...view,
            status: "done",
            finishedAt,
            discarded: true,
            discardReason: reason,
            inventory: null,
        };
        // A discard carries no verdict, so it is safe to publish even while the
        // panel shuts down; otherwise the running view would never settle.
        this.global = discarded;
        this.finishGlobal(discarded);
    }

    private finishGlobal(view: GlobalImageCheckView): void {
        try {
            this.options.onGlobalFinish?.(view);
        } catch {
            /* recording must not fail the check */
        }
    }

    private async check(input: {
        stack: string;
        target: ImageCheckTarget;
        generation: number;
        globalGeneration: number;
        signature: string;
        tracked: TrackedImage[];
        untracked: ServiceRemoteCheck[];
        startedAt: number;
    }): Promise<void> {
        const deadline = input.startedAt + this.timeoutMs;
        const registryDeadline = input.startedAt + registryPhaseMs(this.timeoutMs);
        const local = await this.readLocal(input.tracked, registryDeadline);
        // Equivalent spellings of one mutable tag share one local resolution and
        // one registry lookup inside a stack too; every service still gets its
        // own row from the shared verdict.
        const unique = [...new Map(input.tracked.map((image) => [normalizeReference(image.reference), image])).values()];
        const verdicts = await mapPool(unique, REMOTE_CONCURRENCY, async (image): Promise<RemoteVerdict> => {
            const resolution = local.get(image.service)!;
            return await this.compareRemote(image.reference, resolution, registryDeadline);
        });
        const verdictByReference = new Map(unique.map((image, index) => [normalizeReference(image.reference), verdicts[index]!]));
        const results = input.tracked.map((image): ServiceRemoteCheck => ({
            service: image.service,
            reference: image.reference,
            verdict: verdictByReference.get(normalizeReference(image.reference))!,
        }));

        const finishedAt = this.now();
        // The generations are read again once, synchronously, after the guard's
        // last await: a mutation that completed in that gap already bumped them,
        // and nothing can interleave between this read and the store below.
        const publish =
            (await this.stillCurrent(input, local, deadline)) &&
            (this.generations.get(input.stack) ?? 0) === input.generation &&
            this.globalGeneration === input.globalGeneration;
        if (!publish) {
            // The comparison no longer describes the stack: publish no verdict.
            this.last.delete(input.stack);
            const discarded: ImageCheckView = {
                stack: input.stack,
                status: "done",
                startedAt: input.startedAt,
                finishedAt,
                discarded: true,
                services: [],
            };
            if (!this.shuttingDown) this.last.set(input.stack, discarded);
            this.finish(discarded);
            return;
        }
        const done: ImageCheckView = {
            stack: input.stack,
            status: "done",
            startedAt: input.startedAt,
            finishedAt,
            discarded: false,
            services: [...input.untracked, ...results],
        };
        this.last.set(input.stack, done);
        this.finish(done);
    }

    /** Local digests of every distinct tracked reference, read once before the queries. */
    private async readLocal(tracked: TrackedImage[], deadline: number): Promise<Map<string, LocalDigestResolution>> {
        const resolutions = new Map<string, LocalDigestResolution>();
        if (tracked.length === 0) return resolutions;
        const unique = [...new Map(tracked.map((image) => [normalizeReference(image.reference), image])).values()];
        const read = await this.inspectLocal(
            unique.map((image) => image.reference),
            { timeoutMs: Math.max(1, Math.floor(deadline - this.now())) },
        );
        const byReference = new Map<string, LocalDigestResolution>();
        for (const image of unique) {
            const resolution = read.failure
                ? { kind: "unknown" as const, reference: image.reference, reason: read.failure }
                : resolveLocalDigest(findByTag(read.details, image.reference), image.reference);
            byReference.set(normalizeReference(image.reference), resolution);
        }
        for (const image of tracked) resolutions.set(image.service, byReference.get(normalizeReference(image.reference))!);
        return resolutions;
    }

    private async inspectLocal(
        refs: string[],
        options: { timeoutMs?: number } = {},
    ): Promise<{ details: ImageDetails[]; failure: RemoteCheckReason | null }> {
        let result: CommandResult;
        try {
            result = await this.provider.inspectImages(refs, options);
        } catch {
            return { details: [], failure: "unsupported" };
        }
        if (result.timedOut) return { details: [], failure: "timeout" };
        if (result.truncated) return { details: [], failure: "invalid-output" };
        // A missing reference makes the CLI exit non-zero while still printing
        // the others, so whatever came back is parsed and checked by reference.
        return { details: parseImageInspect(result.stdout), failure: null };
    }

    /**
     * Publish guard (ADR 0041): generation, references and local digests must
     * still be the ones the check started from. The final generation read
     * closes the window opened by the two re-reads above it.
     */
    private async stillCurrent(
        input: { stack: string; target: ImageCheckTarget; generation: number; globalGeneration: number; signature: string },
        local: Map<string, LocalDigestResolution>,
        deadline: number,
    ): Promise<boolean> {
        if (this.shuttingDown) return false;
        if (this.now() >= deadline) return false;
        if ((this.generations.get(input.stack) ?? 0) !== input.generation) return false;
        if (this.globalGeneration !== input.globalGeneration) return false;
        const verified = [...local.values()].filter(
            (entry): entry is Extract<LocalDigestResolution, { kind: "digest" }> => entry.kind === "digest",
        );
        const readTimeout = Math.min(validationReadTimeoutMs(this.timeoutMs), Math.max(1, Math.floor(deadline - this.now())));
        const factsRead = (async (): Promise<Map<string, ServiceImageFact> | null> => {
            try {
                return await this.provider.serviceImageFacts({ ...input.target, timeoutMs: readTimeout });
            } catch {
                return null;
            }
        })();
        const digestRead = verified.length
            ? this.inspectLocal(
                  verified.map((entry) => entry.reference),
                  { timeoutMs: readTimeout },
              )
            : Promise.resolve(null);
        // The two independent validation reads run together so the reserved
        // tail of the deadline is their parallel maximum, not their sum.
        const [facts, read] = await Promise.all([factsRead, digestRead]);
        if (!facts || signatureOf(facts) !== input.signature) return false;
        if (read) {
            if (read.failure) return false;
            for (const entry of verified) {
                const current = resolveLocalDigest(findByTag(read.details, entry.reference), entry.reference);
                if (current.kind !== "digest" || current.digest !== entry.digest) return false;
            }
        }
        if (this.shuttingDown || this.now() >= deadline) return false;
        return (this.generations.get(input.stack) ?? 0) === input.generation && this.globalGeneration === input.globalGeneration;
    }

    private finish(view: ImageCheckView): void {
        try {
            this.options.onFinish?.(view);
        } catch {
            /* recording must not fail the check */
        }
    }
}

interface TrackedImage {
    service: string;
    reference: string;
}

function sortedFacts(facts: Map<string, ServiceImageFact>): [string, ServiceImageFact][] {
    return [...facts].sort(([a], [b]) => a.localeCompare(b));
}

/** A comparable projection of the configuration: any edit that changes it discards a check. */
function signatureOf(facts: Map<string, ServiceImageFact>): string {
    return sortedFacts(facts)
        .map(([service, fact]) => `${service}\u0000${fact.image ?? ""}\u0000${fact.build ? "1" : "0"}`)
        .join("\u0001");
}

export interface ImageCheckSummary {
    /** Services the check could compare (up to date or update available). */
    compared: number;
    updates: number;
    unknown: number;
    /** Services the check deliberately skipped (`build:`, pinned reference…). */
    untracked: number;
}

/** Counts for the page and the audit line; never a verdict of its own. */
export function summarizeCheck(view: ImageCheckView): ImageCheckSummary {
    let compared = 0;
    let updates = 0;
    let unknown = 0;
    let untracked = 0;
    for (const entry of view.services) {
        switch (entry.verdict.kind) {
            case "up-to-date":
                compared += 1;
                break;
            case "update-available":
                compared += 1;
                updates += 1;
                break;
            case "unknown":
                unknown += 1;
                break;
            case "not-tracked":
                untracked += 1;
                break;
        }
    }
    return { compared, updates, unknown, untracked };
}

export interface GlobalImageCheckSummary {
    /** Distinct normalized references with a completed remote comparison. */
    compared: number;
    updates: number;
    unknown: number;
    /** References inside the inventory without a verdict (unchecked or outside the bounded run). */
    unchecked: number;
    /** Services deliberately outside the mutable-tag check. */
    untracked: number;
    skippedStacks: number;
    omittedStacks: number;
    omittedServices: number;
    omittedReferences: number;
}

/** Aggregate counts for the Updates page and audit line; never a verdict of its own. */
export function summarizeGlobalCheck(view: GlobalImageCheckView): GlobalImageCheckSummary {
    let compared = 0;
    let updates = 0;
    let unknown = 0;
    let unchecked = 0;
    const inventory = view.inventory;
    for (const group of inventory?.groups ?? []) {
        switch (group.verdict?.kind) {
            case "up-to-date":
                compared += 1;
                break;
            case "update-available":
                compared += 1;
                updates += 1;
                break;
            case "unknown":
                unknown += 1;
                break;
            default:
                unchecked += 1;
                break;
        }
    }
    return {
        compared,
        updates,
        unknown,
        unchecked,
        untracked: inventory?.excluded.length ?? 0,
        skippedStacks: inventory?.skipped.length ?? 0,
        omittedStacks: inventory?.omittedStacks ?? 0,
        omittedServices: inventory?.omittedServices ?? 0,
        omittedReferences: inventory?.omittedReferences ?? 0,
    };
}

/** Smallest useful pool: at most `limit` calls in flight, results in input order. */
async function mapPool<T, R>(items: T[], limit: number, run: (item: T) => Promise<R>): Promise<R[]> {
    const results = new Array<R>(items.length);
    let next = 0;
    const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
        for (;;) {
            const index = next++;
            if (index >= items.length) return;
            results[index] = await run(items[index]!);
        }
    });
    await Promise.all(workers);
    return results;
}
