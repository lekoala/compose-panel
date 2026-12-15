import { composeEnvironment, type CommandResult, type DockerRunner } from "./docker.ts";
import type { ImageStorageReport, ImageStorageResult } from "./image-storage.ts";
import type { StackLocks } from "./locks.ts";
import { MaintenanceBusyError } from "./locks.ts";
import { maintenanceArgv, parseReclaimedBytes, type MaintenanceScope, type ScopeEstimate } from "./maintenance.ts";

export type MaintenanceStatus = "running" | "succeeded" | "failed" | "unknown";

/** In-memory record of the last build-cache prune. No persistence, no replay. */
export interface MaintenanceView {
    scope: MaintenanceScope;
    status: MaintenanceStatus;
    startedAt: number;
    endedAt: number | null;
    exitCode: number | null;
    timedOut: boolean;
    truncated: boolean;
    /** Best effort only: null when Docker's summary line was absent or cut. */
    reclaimedBytes: number | null;
    /** Bounded command output for display. Never written to the audit log. */
    output: string;
}

export type ImageRemovalOutcome = "removed" | "skipped" | "refused" | "unknown";

export interface ImageRemovalItem {
    id: string;
    references: string[];
    outcome: ImageRemovalOutcome;
    detail: string | null;
}

/**
 * In-memory record of the last explicit image removal (ADR 0064). Each selected
 * image gets its own result; the run is not replayed and nothing is persisted.
 */
export interface ImageRemovalView {
    status: MaintenanceStatus;
    startedAt: number;
    endedAt: number | null;
    selectedCount: number;
    items: ImageRemovalItem[];
}

/** Build-cache estimate and the shared local-image classification (ADR 0064). */
export interface StoragePreview {
    buildCache: ScopeEstimate;
    images: ImageStorageReport;
}

/** What each maintenance read would remove, read on demand. */
export interface MaintenancePreviewView {
    /** null = not obtained; `note` says why. */
    preview: StoragePreview | null;
    readAt: number | null;
    note: string | null;
}

export const PREVIEW_UNAVAILABLE = "Docker did not answer the estimate request, so the estimate is unavailable.";
export const PREVIEW_SLOW = "Docker did not answer the estimate request in time, so the estimate is unavailable.";
export const PREVIEW_STALE = "A maintenance run ended while the listing was being read. Inspect again to see what is left.";
export const PREVIEW_INVALID = "Docker returned an unexpected listing, so the estimate is unavailable.";

export class MaintenanceDisabledError extends Error {
    constructor(message = "The panel is shutting down and no longer accepts maintenance actions.") {
        super(message);
        this.name = "MaintenanceDisabledError";
    }
}

export class ImageRemovalSelectionError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "ImageRemovalSelectionError";
    }
}

/** Upper bound on one explicit image removal selection. */
export const IMAGE_REMOVAL_MAX = 64;

export interface HostMaintenanceOptions {
    timeoutMs: number;
    maxBytes: number;
    /** Deadline of the on-demand listing read (`docker system df -v`). */
    previewTimeoutMs: number;
    /** How long a listing is reused before Docker is read again. */
    previewTtlMs: number;
    /** Classifier/listing source shared by preview, review and removal (ADR 0064). */
    loadImageStorage: (runner: DockerRunner, now: number, deadline?: number) => Promise<ImageStorageResult>;
    /** Called once when a build-cache run reaches a final status (e.g. for the audit log). */
    onFinish?: (view: MaintenanceView) => void;
    /** Called once when an image removal run reaches a final status. */
    onImageRemovalFinish?: (view: ImageRemovalView) => void;
}

/**
 * One global Docker storage operation at a time (ADR 0040, ADR 0064), tied to
 * the server lifetime and not to any client: the command keeps running after
 * the browser disconnects, its outcome is kept in memory, and nothing is
 * replayed after a crash. No SSE channel: the page is refreshed by the
 * administrator.
 *
 * The engine is held through `StackLocks.tryAcquireMaintenance`, which refuses
 * every stack mutation for the duration. An exit Docker could not confirm
 * (`terminationUnconfirmed`) is reported as unknown and keeps the lock.
 */
export class HostMaintenance {
    private current: MaintenanceView | null = null;
    private currentImages: ImageRemovalView | null = null;
    private task: Promise<void> | null = null;
    private imageTask: Promise<void> | null = null;
    private disabled = false;
    private estimate: { view: MaintenancePreviewView; at: number } | null = null;
    /** Bumped when a run ends: a listing read across it describes the old state. */
    private generation = 0;

    constructor(
        private readonly locks: StackLocks,
        private readonly runner: DockerRunner,
        private readonly options: HostMaintenanceOptions,
    ) {}

    last(): MaintenanceView | null {
        return this.current;
    }

    lastImageRemoval(): ImageRemovalView | null {
        return this.currentImages;
    }

    isRunning(): boolean {
        return this.current?.status === "running" || this.currentImages?.status === "running";
    }

    /**
     * Reserve the engine and start the build-cache prune. Throws synchronously
     * when the engine is held by a stack mutation or another maintenance run,
     * so the HTTP handler can answer before any Docker call is made.
     */
    start(scope: MaintenanceScope): MaintenanceView {
        if (this.disabled) throw new MaintenanceDisabledError();
        const release = this.locks.tryAcquireMaintenance();
        if (!release) throw new MaintenanceBusyError();
        const view: MaintenanceView = {
            scope,
            status: "running",
            startedAt: Date.now(),
            endedAt: null,
            exitCode: null,
            timedOut: false,
            truncated: false,
            reclaimedBytes: null,
            output: "",
        };
        this.current = view;
        let released = false;
        const releaseOnce = () => {
            if (released) return;
            released = true;
            release();
        };
        const task = this.execute(view, releaseOnce);
        this.task = task;
        void task.finally(() => {
            if (this.task === task) this.task = null;
        });
        return view;
    }

    /**
     * Start one explicit image removal. The request carries Docker image IDs
     * only; each one is revalidated against a fresh classification immediately
     * before `docker image rm <id>` (never `--force`).
     */
    startImageRemoval(ids: string[]): ImageRemovalView {
        if (this.disabled) throw new MaintenanceDisabledError();
        const unique = [...new Set(ids)];
        if (unique.length === 0) throw new ImageRemovalSelectionError("No image was selected.");
        if (unique.length > IMAGE_REMOVAL_MAX)
            throw new ImageRemovalSelectionError(`Select at most ${IMAGE_REMOVAL_MAX} images at a time.`);
        if (!unique.every((id) => /^(sha256:)?[0-9a-f]{12,64}$/.test(id))) {
            throw new ImageRemovalSelectionError("The image selection is not valid.");
        }
        const release = this.locks.tryAcquireMaintenance();
        if (!release) throw new MaintenanceBusyError();
        const view: ImageRemovalView = {
            status: "running",
            startedAt: Date.now(),
            endedAt: null,
            selectedCount: unique.length,
            items: [],
        };
        this.currentImages = view;
        let released = false;
        const releaseOnce = () => {
            if (released) return;
            released = true;
            release();
        };
        const task = this.executeImageRemoval(view, unique, releaseOnce);
        this.imageTask = task;
        void task.finally(() => {
            if (this.imageTask === task) this.imageTask = null;
        });
        return view;
    }

    /**
     * Estimate what maintenance would remove and classify local images. Read
     * only when asked, reused for `previewTtlMs`, and dropped when a run ends so
     * the next read shows what is left. A failure is not cached, so a later
     * attempt retries. `now` is the caller's clock for the reuse window and the
     * age floor.
     */
    async preview(now: number = Date.now()): Promise<MaintenancePreviewView> {
        if (this.estimate && now - this.estimate.at < this.options.previewTtlMs) return this.estimate.view;
        const generation = this.generation;
        let result: ImageStorageResult;
        try {
            result = await this.options.loadImageStorage(this.runner, now, Date.now() + this.options.previewTimeoutMs);
        } catch {
            return { preview: null, readAt: null, note: PREVIEW_UNAVAILABLE };
        }
        // A run ended while Docker was listing: the figures predate it.
        if (this.generation !== generation) return { preview: null, readAt: null, note: PREVIEW_STALE };
        if (result.failure === "slow") return { preview: null, readAt: null, note: PREVIEW_SLOW };
        if (result.failure === "invalid") return { preview: null, readAt: null, note: PREVIEW_INVALID };
        if (result.failure === "unavailable") return { preview: null, readAt: null, note: PREVIEW_UNAVAILABLE };
        const view: MaintenancePreviewView = {
            preview: { buildCache: result.buildCache, images: result.images },
            readAt: Date.now(),
            note: null,
        };
        this.estimate = { view, at: now };
        return view;
    }

    /**
     * Fresh classification for the review step and for removal revalidation.
     * Never cached. Returns null when Docker or the declared-image set cannot
     * be read completely enough to classify.
     */
    async freshStorage(now: number = Date.now()): Promise<ImageStorageResult | null> {
        try {
            const result = await this.options.loadImageStorage(this.runner, now, Date.now() + this.options.previewTimeoutMs);
            return result.failure === null && result.images.desiredComplete ? result : null;
        } catch {
            return null;
        }
    }

    /** Refuse new maintenance synchronously. A running one keeps going. */
    refuseNew(): void {
        this.disabled = true;
    }

    /** Stop accepting new maintenance and wait (bounded) for the current run. */
    async shutdown(graceMs: number): Promise<void> {
        this.refuseNew();
        const pending = [this.task, this.imageTask].filter((task): task is Promise<void> => task !== null);
        if (pending.length === 0) return;
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
            await Promise.race([
                Promise.all(pending).then(() => undefined),
                new Promise<void>((resolve) => {
                    timer = setTimeout(resolve, graceMs);
                }),
            ]);
        } finally {
            clearTimeout(timer);
        }
    }

    private async execute(view: MaintenanceView, release: () => void): Promise<void> {
        try {
            const result: CommandResult = await this.runner(maintenanceArgv(view.scope), {
                timeoutMs: this.options.timeoutMs,
                maxBytes: this.options.maxBytes,
                // Pin the default builder: with Buildx installed, `builder prune`
                // otherwise follows BUILDX_BUILDER or the current builder, which
                // may be a remote BuildKit. `default` is the local docker driver,
                // and the legacy CLI ignores the variable.
                env: { ...composeEnvironment(), BUILDX_BUILDER: "default" },
            });
            this.finalize(view, result);
            // Same rule as a stack mutation: keep the engine locked when the
            // process exit could not be confirmed, so nothing overlaps it.
            if (!result.terminationUnconfirmed) release();
        } catch (error) {
            view.status = "unknown";
            view.endedAt = Date.now();
            const cut = bound(error instanceof Error ? error.message : "maintenance failed", this.options.maxBytes);
            view.output = cut.text;
            view.truncated ||= cut.truncated;
            release();
        } finally {
            this.report(view);
        }
    }

    private async executeImageRemoval(view: ImageRemovalView, ids: string[], release: () => void): Promise<void> {
        let keepLock = false;
        const deadline = view.startedAt + this.options.timeoutMs;
        const markUnprocessed = (fromIndex: number, detail: string) => {
            for (const remainingId of ids.slice(fromIndex)) {
                view.items.push({ id: remainingId, references: [], outcome: "skipped", detail });
            }
        };
        const markBudgetExhausted = (fromIndex: number) => {
            markUnprocessed(fromIndex, "Not processed because the time budget for this image removal run was reached.");
            view.status = "unknown";
        };
        try {
            for (const [index, requestedId] of ids.entries()) {
                if (Date.now() >= deadline) {
                    markBudgetExhausted(index);
                    break;
                }
                let fresh: ImageStorageResult | null;
                try {
                    fresh = await this.options.loadImageStorage(this.runner, Date.now(), deadline);
                } catch {
                    fresh = null;
                }
                if (Date.now() >= deadline) {
                    markBudgetExhausted(index);
                    break;
                }
                if (!fresh || fresh.failure !== null || !fresh.images.desiredComplete) {
                    view.items.push({
                        id: requestedId,
                        references: [],
                        outcome: "skipped",
                        detail: "The current storage state or the declared images could not be read, so nothing was removed.",
                    });
                    continue;
                }
                const entry = fresh.images.images.find((image) => image.id === requestedId);
                if (!entry) {
                    view.items.push({
                        id: requestedId,
                        references: [],
                        outcome: "skipped",
                        detail: "Docker no longer lists this image, so nothing was removed.",
                    });
                    continue;
                }
                if (entry.state !== "reclaimable" || entry.id === null) {
                    const reason = entry.state === "used" ? "a container still references it" : `its current state is ${entry.state}`;
                    view.items.push({
                        id: requestedId,
                        references: entry.references,
                        outcome: "skipped",
                        detail: `Skipped because ${reason}.`,
                    });
                    continue;
                }
                let result: CommandResult;
                try {
                    result = await this.runner(["image", "rm", "--no-prune", entry.id], {
                        timeoutMs: Math.max(1, Math.min(this.options.timeoutMs, deadline - Date.now())),
                        maxBytes: this.options.maxBytes,
                    });
                } catch (error) {
                    view.items.push({
                        id: requestedId,
                        references: entry.references,
                        outcome: "unknown",
                        detail: "Docker did not confirm the end of the command. Check Docker disk usage before retrying.",
                    });
                    markUnprocessed(index + 1, "Not processed because the run stopped after an unconfirmed command.");
                    view.status = "unknown";
                    break;
                }
                if (result.terminationUnconfirmed) {
                    keepLock = true;
                    view.items.push({
                        id: requestedId,
                        references: entry.references,
                        outcome: "unknown",
                        detail: "Docker did not confirm the end of the command. Check Docker disk usage before retrying.",
                    });
                    markUnprocessed(index + 1, "Not processed because the run stopped after an unconfirmed command.");
                    view.status = "unknown";
                    break;
                }
                if (result.timedOut) {
                    view.items.push({
                        id: requestedId,
                        references: entry.references,
                        outcome: "unknown",
                        detail: "Docker did not answer in time. Check Docker disk usage before retrying.",
                    });
                    markUnprocessed(index + 1, "Not processed because the run stopped after a timed-out command.");
                    view.status = "unknown";
                    break;
                }
                if (result.code === 0) {
                    view.items.push({ id: requestedId, references: entry.references, outcome: "removed", detail: null });
                } else {
                    view.items.push({
                        id: requestedId,
                        references: entry.references,
                        outcome: "refused",
                        detail: "Docker refused to remove this image; a tag, container or build reference still uses it.",
                    });
                }
            }
            if (view.status === "running") view.status = "succeeded";
        } catch (error) {
            view.status = "unknown";
            view.items.push({
                id: "",
                references: [],
                outcome: "unknown",
                detail:
                    error instanceof Error
                        ? bound(error.message, this.options.maxBytes).text
                        : "Image removal failed before its outcome could be confirmed.",
            });
        } finally {
            view.endedAt = Date.now();
            // The listing changed (or may have): drop any cached estimate.
            this.estimate = null;
            this.generation += 1;
            if (!keepLock) release();
            this.reportImages(view);
        }
    }

    private finalize(view: MaintenanceView, result: CommandResult): void {
        const combined = [result.stdout, result.stderr].filter((text) => text.length > 0).join("\n");
        const cut = bound(combined, this.options.maxBytes);
        view.endedAt = Date.now();
        view.exitCode = result.code;
        view.timedOut = result.timedOut;
        view.truncated = result.truncated || cut.truncated;
        view.output = cut.text;
        // Docker's own summary is best effort; a truncated tail simply yields null.
        view.reclaimedBytes = parseReclaimedBytes(result.stdout);
        // Success is only announced after a clean exit 0.
        if (result.timedOut || result.terminationUnconfirmed) view.status = "unknown";
        else if (result.code === 0) view.status = "succeeded";
        else view.status = "failed";
    }

    private report(view: MaintenanceView): void {
        this.estimate = null;
        this.generation += 1;
        if (!this.options.onFinish) return;
        try {
            this.options.onFinish(view);
        } catch {
            /* recording must not fail the run */
        }
    }

    private reportImages(view: ImageRemovalView): void {
        if (!this.options.onImageRemovalFinish) return;
        try {
            this.options.onImageRemovalFinish(view);
        } catch {
            /* recording must not fail the run */
        }
    }
}

/** Byte-capped, UTF-8-safe display text. */
function bound(text: string, maxBytes: number): { text: string; truncated: boolean } {
    if (!text) return { text: "", truncated: false };
    const bytes = Buffer.from(text, "utf8");
    if (bytes.byteLength <= maxBytes) return { text, truncated: false };
    return { text: new TextDecoder().decode(bytes.subarray(0, maxBytes), { stream: true }), truncated: true };
}
