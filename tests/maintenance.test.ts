import { describe, expect, test } from "bun:test";
import type { CommandResult, DockerRunner } from "../src/docker.ts";
import {
    HostMaintenance,
    IMAGE_REMOVAL_MAX,
    ImageRemovalSelectionError,
    MaintenanceDisabledError,
    PREVIEW_INVALID,
    PREVIEW_SLOW,
    PREVIEW_STALE,
    PREVIEW_UNAVAILABLE,
    type ImageRemovalView,
    type VolumeRemovalView,
    VOLUME_REMOVAL_MAX,
    VolumeRemovalSelectionError,
} from "../src/host-maintenance.ts";
import {
    classifyImages,
    classifyVolumes,
    type ImageListingRow,
    type ImageStorageResult,
    type VolumeListingRow,
} from "../src/image-storage.ts";
import { MaintenanceBusyError, StackLocks } from "../src/locks.ts";
import {
    MAINTENANCE_MIN_AGE_FILTER,
    MAINTENANCE_PREVIEW_ARGV,
    isMaintenanceScope,
    maintenanceArgv,
    parseDockerTime,
    parseReclaimedBytes,
} from "../src/maintenance.ts";

const ok = (stdout = ""): CommandResult => ({ code: 0, stdout, stderr: "", timedOut: false, truncated: false });

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
    const started = Date.now();
    while (!predicate()) {
        if (Date.now() - started > timeoutMs) throw new Error("condition not reached");
        await Bun.sleep(5);
    }
}

function emptyResult(): ImageStorageResult {
    return {
        buildCache: { count: 0, bytes: 0 },
        images: {
            images: [],
            summary: {
                used: { count: 0, bytes: 0 },
                desired: { count: 0, bytes: 0 },
                protected: { count: 0, bytes: 0 },
                reclaimable: { count: 0, bytes: 0 },
                recent: { count: 0, bytes: 0 },
                unknown: { count: 0, bytes: 0 },
            },
            reclaimableIds: [],
            desiredComplete: true,
        },
        volumes: classifyVolumes([]),
        failure: null,
    };
}

function manager(
    runner: DockerRunner,
    locks = new StackLocks(),
    maxBytes = 1024,
    loadImageStorage: (runner: DockerRunner, now: number) => Promise<ImageStorageResult> = async () => emptyResult(),
    onImageRemovalFinish?: (view: ImageRemovalView) => void,
) {
    return {
        maintenance: new HostMaintenance(locks, runner, {
            timeoutMs: 1000,
            maxBytes,
            previewTimeoutMs: 1000,
            previewTtlMs: 60_000,
            loadImageStorage,
            onImageRemovalFinish,
        }),
        locks,
    };
}

describe("maintenance argument arrays", () => {
    test("only the build cache keeps a fixed prune command with a one-week floor", () => {
        expect(maintenanceArgv("build-cache")).toEqual(["builder", "prune", "-f", "--filter", MAINTENANCE_MIN_AGE_FILTER]);
        for (const scope of ["dangling-images", "unused-images", "images", "all", ""]) {
            expect(isMaintenanceScope(scope)).toBe(false);
        }
    });

    test("no maintenance scope can remove volumes, containers or networks", () => {
        const argv = maintenanceArgv("build-cache").join(" ");
        expect(argv).not.toContain("system");
        expect(argv).not.toContain("volume");
        expect(argv).not.toContain("container");
        expect(argv).not.toContain("network");
    });
});

describe("reclaimed size parsing", () => {
    test("reads Docker's summary line", () => {
        // Docker prints decimal units: 1.5GB is 1.5 billion bytes, not 1.5 GiB.
        expect(parseReclaimedBytes("Deleted Images:\nfoo\n\nTotal reclaimed space: 1.5GB\n")).toBe(1_500_000_000);
        expect(parseReclaimedBytes("Total reclaimed space: 0B")).toBe(0);
        expect(parseReclaimedBytes("Total reclaimed space: 640.5MB")).toBe(640_500_000);
        expect(parseReclaimedBytes("Total reclaimed space: 2.5MiB")).toBe(Math.round(2.5 * 1024 ** 2));
    });

    test("an absent or unusable line is null, never zero", () => {
        expect(parseReclaimedBytes("")).toBeNull();
        expect(parseReclaimedBytes("Total reclaimed space: a lot")).toBeNull();
        expect(parseReclaimedBytes("Total reclaimed space: 12XB")).toBeNull();
    });
});

describe("host maintenance build-cache", () => {
    test("runs the fixed command and reports the outcome", async () => {
        const calls: string[][] = [];
        const finished: string[] = [];
        const locks = new StackLocks();
        const maintenance = new HostMaintenance(
            locks,
            async (args) => {
                calls.push(args);
                return ok("Deleted build cache objects\n\nTotal reclaimed space: 2.5MB\n");
            },
            {
                timeoutMs: 1000,
                maxBytes: 1024,
                previewTimeoutMs: 1000,
                previewTtlMs: 60_000,
                loadImageStorage: async () => emptyResult(),
                onFinish: (view) => finished.push(view.status),
            },
        );

        const started = maintenance.start("build-cache");
        expect(started.status).toBe("running");
        await waitFor(() => maintenance.last()?.status !== "running");

        expect(calls).toEqual([maintenanceArgv("build-cache")]);
        const view = maintenance.last()!;
        expect(view.status).toBe("succeeded");
        expect(view.exitCode).toBe(0);
        expect(view.reclaimedBytes).toBe(2_500_000);
        expect(view.output).toContain("Total reclaimed space");
        expect(finished).toEqual(["succeeded"]);
        expect(locks.hasActive()).toBe(false);
    });

    test("pins the build cache to the local default builder", async () => {
        let env: Record<string, string> | undefined;
        const { maintenance } = manager(async (_args, options) => {
            env = options?.env;
            return ok();
        });
        maintenance.start("build-cache");
        await waitFor(() => maintenance.last()?.status !== "running");
        expect(env?.BUILDX_BUILDER).toBe("default");
    });

    test("a failing command is reported as failed, without inventing a size", async () => {
        const { maintenance } = manager(async () => ({
            code: 1,
            stdout: "",
            stderr: "permission denied",
            timedOut: false,
            truncated: false,
        }));
        maintenance.start("build-cache");
        await waitFor(() => maintenance.last()?.status !== "running");
        expect(maintenance.last()!.status).toBe("failed");
        expect(maintenance.last()!.exitCode).toBe(1);
        expect(maintenance.last()!.reclaimedBytes).toBeNull();
        expect(maintenance.last()!.output).toContain("permission denied");
    });

    test("a timeout is unknown, never success or failure", async () => {
        const { maintenance, locks } = manager(async () => ({
            code: 0,
            stdout: "Total reclaimed space: 1MB",
            stderr: "",
            timedOut: true,
            truncated: false,
        }));
        maintenance.start("build-cache");
        await waitFor(() => maintenance.last()?.status !== "running");
        expect(maintenance.last()!.status).toBe("unknown");
        expect(locks.hasActive()).toBe(false);
    });

    test("an unconfirmed exit keeps the engine lock and reports unknown", async () => {
        const { maintenance, locks } = manager(async () => ({
            code: 0,
            stdout: "",
            stderr: "",
            timedOut: false,
            truncated: false,
            terminationUnconfirmed: true,
        }));
        maintenance.start("build-cache");
        await waitFor(() => maintenance.last()?.status !== "running");
        expect(maintenance.last()!.status).toBe("unknown");
        expect(locks.maintenanceActive()).toBe(true);
        expect(() => maintenance.start("build-cache")).toThrow(MaintenanceBusyError);
    });

    test("one maintenance run at a time", async () => {
        let release: (() => void) | null = null;
        const gate = new Promise<void>((resolve) => {
            release = resolve;
        });
        const { maintenance } = manager(async () => {
            await gate;
            return ok();
        });
        maintenance.start("build-cache");
        expect(() => maintenance.start("build-cache")).toThrow(MaintenanceBusyError);
        release!();
        await waitFor(() => maintenance.last()?.status !== "running");
    });

    test("a stack lock blocks maintenance, and maintenance blocks stack locks", async () => {
        const locks = new StackLocks();
        const { maintenance } = manager(async () => {
            await Bun.sleep(20);
            return ok();
        }, locks);

        const releaseStack = locks.tryAcquire("demo")!;
        expect(() => maintenance.start("build-cache")).toThrow(MaintenanceBusyError);
        releaseStack();

        maintenance.start("build-cache");
        expect(locks.tryAcquire("demo")).toBeNull();
        await expect(locks.run("demo", async () => undefined)).rejects.toBeInstanceOf(MaintenanceBusyError);
        expect(locks.hasActive()).toBe(true);
        await waitFor(() => maintenance.last()?.status !== "running");
        expect(locks.tryAcquire("demo")).not.toBeNull();
    });

    test("output is capped and marked truncated", async () => {
        const { maintenance } = manager(async () => ok("x".repeat(5000)), new StackLocks(), 128);
        maintenance.start("build-cache");
        await waitFor(() => maintenance.last()?.status !== "running");
        const view = maintenance.last()!;
        expect(view.truncated).toBe(true);
        expect(Buffer.byteLength(view.output, "utf8")).toBeLessThanOrEqual(128);
    });

    test("shutdown refuses new runs and waits for the current one", async () => {
        const { maintenance } = manager(async () => {
            await Bun.sleep(25);
            return ok();
        });
        maintenance.start("build-cache");
        await maintenance.shutdown(1000);
        expect(maintenance.last()!.status).toBe("succeeded");
        expect(() => maintenance.start("build-cache")).toThrow(MaintenanceDisabledError);
    });
});

const NOW = Date.parse("2026-12-11T12:00:00Z");
const OLD = Date.parse("2026-11-01T10:00:00Z");
const RECENT = Date.parse("2026-12-10T10:00:00Z");

function row(fields: Partial<ImageListingRow> = {}): ImageListingRow {
    return {
        id: `sha256:${"a".repeat(64)}`,
        repository: "app",
        tag: "v1",
        containers: 0,
        createdAt: OLD,
        uniqueBytes: 100_000_000,
        ...fields,
    };
}

function volumeRow(fields: Partial<VolumeListingRow> = {}): VolumeListingRow {
    return {
        name: "demo_data",
        driver: "local",
        scope: "local",
        links: 0,
        sizeBytes: 100_000,
        project: "demo",
        anonymous: false,
        ...fields,
    };
}

function storage(
    rows: ImageListingRow[],
    desiredIds: Set<string> | null = new Set(),
    volumes: VolumeListingRow[] = [],
): ImageStorageResult {
    return {
        buildCache: { count: 0, bytes: 0 },
        images: classifyImages(rows, { now: NOW, desiredIds }),
        volumes: classifyVolumes(volumes),
        failure: null,
    };
}

describe("host maintenance storage preview", () => {
    test("reads the listing once, reuses it, and drops it after a run", async () => {
        let loads = 0;
        let storageResult = storage([row()]);
        const { maintenance } = manager(
            async (args) => (args[0] === "system" ? ok("listing") : ok("Total reclaimed space: 100MB\n")),
            new StackLocks(),
            1024,
            async () => {
                loads += 1;
                return storageResult;
            },
        );

        const first = await maintenance.preview(NOW);
        expect(first.preview?.images.reclaimableIds).toHaveLength(1);
        await maintenance.preview(NOW + 1000);
        expect(loads).toBe(1);

        maintenance.start("build-cache");
        await waitFor(() => maintenance.last()?.status !== "running");
        storageResult = storage([]);
        await maintenance.preview(NOW + 2000);
        expect(loads).toBe(2);
    });

    test("discards a listing read across the end of a run", async () => {
        let resolveLoad: (result: ImageStorageResult) => void = () => {};
        let loads = 0;
        const { maintenance } = manager(
            async (args) => (args[0] === "system" ? ok("listing") : ok("Total reclaimed space: 100MB\n")),
            new StackLocks(),
            1024,
            () => {
                loads += 1;
                if (loads === 1) return new Promise<ImageStorageResult>((resolve) => (resolveLoad = resolve));
                return Promise.resolve(storage([]));
            },
        );

        const pending = maintenance.preview(NOW);
        maintenance.start("build-cache");
        await waitFor(() => maintenance.last()?.status !== "running");
        resolveLoad(storage([row()]));
        const stale = await pending;
        expect(stale.preview).toBeNull();
        expect(stale.note).toBe(PREVIEW_STALE);

        const fresh = await maintenance.preview(NOW);
        expect(loads).toBe(2);
        expect(fresh.preview?.images.reclaimableIds).toHaveLength(0);
    });

    test("a failed read is reported, not cached and never an empty inventory", async () => {
        for (const [failure, note] of [
            ["slow", PREVIEW_SLOW],
            ["invalid", PREVIEW_INVALID],
            ["unavailable", PREVIEW_UNAVAILABLE],
        ] as const) {
            let calls = 0;
            const { maintenance } = manager(
                async () => ok(),
                new StackLocks(),
                1024,
                async () => {
                    calls += 1;
                    return { ...emptyResult(), failure };
                },
            );
            const view = await maintenance.preview(NOW);
            expect(view.preview).toBeNull();
            expect(view.note).toBe(note);
            await maintenance.preview(NOW);
            expect(calls).toBe(2);
        }
    });

    test("freshStorage refuses an incomplete declared-image set", async () => {
        const { maintenance } = manager(
            async () => ok(),
            new StackLocks(),
            1024,
            async () => storage([row()], null),
        );
        expect(await maintenance.freshStorage(NOW)).toBeNull();
    });
});

describe("explicit image removal", () => {
    const ID_A = `sha256:${"1".repeat(64)}`;
    const ID_B = `sha256:${"2".repeat(64)}`;

    test("removes each selected ID after fresh revalidation, without --force", async () => {
        const calls: string[][] = [];
        const current = storage([row({ id: ID_A }), row({ id: ID_B, repository: "other" })]);
        const finished: ImageRemovalView[] = [];
        const { maintenance, locks } = manager(
            async (args) => {
                calls.push(args);
                return ok("Deleted: sha256:1");
            },
            new StackLocks(),
            1024,
            async () => current,
            (view) => finished.push(view),
        );
        const view = maintenance.startImageRemoval([ID_A, ID_B]);
        expect(view.selectedCount).toBe(2);
        await waitFor(() => maintenance.lastImageRemoval()?.status !== "running");
        expect(calls).toEqual([
            ["image", "rm", "--no-prune", ID_A],
            ["image", "rm", "--no-prune", ID_B],
        ]);
        expect(finished).toHaveLength(1);
        expect(finished[0]!.status).toBe("succeeded");
        expect(finished[0]!.items.map((item) => item.outcome)).toEqual(["removed", "removed"]);
        expect(locks.hasActive()).toBe(false);
    });

    test("skips any image that is no longer reclaimable and never calls Docker for it", async () => {
        const calls: string[][] = [];
        const { maintenance } = manager(
            async (args) => {
                calls.push(args);
                return ok();
            },
            new StackLocks(),
            1024,
            async () => storage([row({ id: ID_A, containers: 1 }), row({ id: ID_B, createdAt: RECENT })]),
        );
        maintenance.startImageRemoval([ID_A, ID_B]);
        await waitFor(() => maintenance.lastImageRemoval()?.status !== "running");
        expect(calls).toEqual([]);
        const view = maintenance.lastImageRemoval()!;
        expect(view.status).toBe("succeeded");
        expect(view.items.map((item) => item.outcome)).toEqual(["skipped", "skipped"]);
        expect(view.items[0]!.detail).toContain("container still references");
    });

    test("revalidates before each image and skips one that became recent", async () => {
        const calls: string[][] = [];
        let loads = 0;
        const { maintenance } = manager(
            async (args) => {
                calls.push(args);
                return ok();
            },
            new StackLocks(),
            1024,
            async () => {
                loads += 1;
                return loads === 1 ? storage([row({ id: ID_A }), row({ id: ID_B })]) : storage([row({ id: ID_B, createdAt: RECENT })]);
            },
        );
        maintenance.startImageRemoval([ID_A, ID_B]);
        await waitFor(() => maintenance.lastImageRemoval()?.status !== "running");
        const view = maintenance.lastImageRemoval()!;
        expect(calls.map((args) => args[3])).toEqual([ID_A]);
        expect(view.items[0]!.outcome).toBe("removed");
        // Second image is recent on the fresh read: skipped rather than rm'd,
        // which proves the revalidation is per image.
        expect(view.items[1]!.outcome).toBe("skipped");
    });

    test("a Docker refusal is reported per image and does not stop the others", async () => {
        const calls: string[][] = [];
        const { maintenance } = manager(
            async (args) => {
                calls.push(args);
                return args[3] === ID_A ? { ...ok(), code: 1 } : ok();
            },
            new StackLocks(),
            1024,
            async () => storage([row({ id: ID_A }), row({ id: ID_B })]),
        );
        maintenance.startImageRemoval([ID_A, ID_B]);
        await waitFor(() => maintenance.lastImageRemoval()?.status !== "running");
        const view = maintenance.lastImageRemoval()!;
        expect(view.status).toBe("succeeded");
        expect(view.items.map((item) => item.outcome)).toEqual(["refused", "removed"]);
        expect(calls).toHaveLength(2);
    });

    test("a timeout is unknown and stops the loop", async () => {
        const calls: string[][] = [];
        const { maintenance, locks } = manager(
            async (args) => {
                calls.push(args);
                return { ...ok(), timedOut: true };
            },
            new StackLocks(),
            1024,
            async () => storage([row({ id: ID_A }), row({ id: ID_B })]),
        );
        maintenance.startImageRemoval([ID_A, ID_B]);
        await waitFor(() => maintenance.lastImageRemoval()?.status !== "running");
        expect(calls).toHaveLength(1);
        const view = maintenance.lastImageRemoval()!;
        expect(view.status).toBe("unknown");
        expect(view.items.map((item) => item.outcome)).toEqual(["unknown", "skipped"]);
        expect(view.items[1]!.detail).toContain("Not processed");
        expect(locks.hasActive()).toBe(false);
    });

    test("an unconfirmed exit keeps the lock and stops the loop", async () => {
        const calls: string[][] = [];
        const { maintenance, locks } = manager(
            async (args) => {
                calls.push(args);
                return { ...ok(), terminationUnconfirmed: true };
            },
            new StackLocks(),
            1024,
            async () => storage([row({ id: ID_A }), row({ id: ID_B })]),
        );
        maintenance.startImageRemoval([ID_A, ID_B]);
        await waitFor(() => maintenance.lastImageRemoval()?.status !== "running");
        expect(calls).toHaveLength(1);
        const view = maintenance.lastImageRemoval()!;
        expect(view.status).toBe("unknown");
        expect(view.items.map((item) => item.outcome)).toEqual(["unknown", "skipped"]);
        expect(locks.maintenanceActive()).toBe(true);
        expect(() => maintenance.start("build-cache")).toThrow(MaintenanceBusyError);
    });

    test("an incomplete declared-image set removes nothing", async () => {
        const calls: string[][] = [];
        const { maintenance } = manager(
            async (args) => {
                calls.push(args);
                return ok();
            },
            new StackLocks(),
            1024,
            async () => storage([row({ id: ID_A })], null),
        );
        maintenance.startImageRemoval([ID_A]);
        await waitFor(() => maintenance.lastImageRemoval()?.status !== "running");
        expect(calls).toEqual([]);
        expect(maintenance.lastImageRemoval()!.items[0]!.outcome).toBe("skipped");
    });

    test("enforces one global time budget across the selected images and passes its deadline", async () => {
        const calls: string[][] = [];
        let seenDeadline: number | undefined;
        const maintenance = new HostMaintenance(
            new StackLocks(),
            async (args) => {
                calls.push(args);
                return ok();
            },
            {
                timeoutMs: 30,
                maxBytes: 1024,
                previewTimeoutMs: 1000,
                previewTtlMs: 60_000,
                loadImageStorage: async (_runner, _now, deadline) => {
                    seenDeadline = deadline;
                    await Bun.sleep(60);
                    return storage([row({ id: ID_A }), row({ id: ID_B })]);
                },
            },
        );
        maintenance.startImageRemoval([ID_A, ID_B]);
        await waitFor(() => maintenance.lastImageRemoval()?.status !== "running");
        const view = maintenance.lastImageRemoval()!;
        expect(seenDeadline).toBeGreaterThan(view.startedAt);
        expect(calls).toEqual([]);
        expect(view.status).toBe("unknown");
        expect(view.items.map((item) => item.outcome)).toEqual(["skipped", "skipped"]);
        expect(view.items[0]!.detail).toContain("time budget");
    });

    test("refuses an empty, oversized or malformed selection synchronously", () => {
        const { maintenance } = manager(async () => ok());
        expect(() => maintenance.startImageRemoval([])).toThrow(ImageRemovalSelectionError);
        expect(() => maintenance.startImageRemoval(["latest"])).toThrow(ImageRemovalSelectionError);
        expect(() => maintenance.startImageRemoval(["a".repeat(12)])).toThrow(ImageRemovalSelectionError);
        expect(() => maintenance.startImageRemoval(["a".repeat(64)])).toThrow(ImageRemovalSelectionError);
        const tooMany = Array.from({ length: IMAGE_REMOVAL_MAX + 1 }, (_, index) => `sha256:${index.toString(16).padStart(64, "0")}`);
        expect(() => maintenance.startImageRemoval(tooMany)).toThrow(ImageRemovalSelectionError);
    });

    test("one storage operation at a time and shutdown waits for an image removal", async () => {
        let release: (() => void) | null = null;
        const gate = new Promise<void>((resolve) => (release = resolve));
        const { maintenance } = manager(
            async () => {
                await gate;
                return ok();
            },
            new StackLocks(),
            1024,
            async () => storage([row({ id: ID_A })]),
        );
        maintenance.startImageRemoval([ID_A]);
        expect(() => maintenance.start("build-cache")).toThrow(MaintenanceBusyError);
        expect(() => maintenance.startImageRemoval([ID_A])).toThrow(MaintenanceBusyError);
        release!();
        await maintenance.shutdown(1000);
        expect(maintenance.lastImageRemoval()!.status).toBe("succeeded");
        expect(() => maintenance.startImageRemoval([ID_A])).toThrow(MaintenanceDisabledError);
    });
});

describe("explicit volume removal", () => {
    const VOLUME_CREATED = "2026-12-22T12:00:00Z";
    const volumeSelection = (name: string, createdAt = VOLUME_CREATED) => ({ name, createdAt });
    const inspectStdout = (args: string[], createdAt = VOLUME_CREATED) =>
        `${args
            .slice(4)
            .map((name) => `${name}#${createdAt}`)
            .join("\n")}\n`;
    const isInspect = (args: string[]) => args[0] === "volume" && args[1] === "inspect";

    test("removes each selected unused local volume after fresh revalidation, without force", async () => {
        const calls: string[][] = [];
        const current = storage([], new Set(), [
            volumeRow({ name: "demo_data" }),
            volumeRow({ name: "other_cache", project: null, anonymous: true }),
        ]);
        const finished: VolumeRemovalView[] = [];
        const maintenance = new HostMaintenance(
            new StackLocks(),
            async (args) => {
                calls.push(args);
                if (isInspect(args)) return ok(inspectStdout(args));
                return ok("demo_data");
            },
            {
                timeoutMs: 1000,
                maxBytes: 1024,
                previewTimeoutMs: 1000,
                previewTtlMs: 60_000,
                loadImageStorage: async () => current,
                onVolumeRemovalFinish: (view) => finished.push(view),
            },
        );
        maintenance.startVolumeRemoval([volumeSelection("demo_data"), volumeSelection("other_cache")]);
        await waitFor(() => maintenance.lastVolumeRemoval()?.status !== "running");
        expect(calls).toEqual([
            ["volume", "inspect", "--format", "{{.Name}}#{{.CreatedAt}}", "demo_data"],
            ["volume", "rm", "demo_data"],
            ["volume", "inspect", "--format", "{{.Name}}#{{.CreatedAt}}", "other_cache"],
            ["volume", "rm", "other_cache"],
        ]);
        expect(calls.some((args) => args.includes("--force") || args.includes("-f"))).toBe(false);
        expect(finished).toHaveLength(1);
        expect(finished[0]!.items.map((item) => item.outcome)).toEqual(["removed", "removed"]);
    });

    test("skips a volume that became used and never calls Docker for it", async () => {
        const calls: string[][] = [];
        const { maintenance } = manager(
            async (args) => {
                calls.push(args);
                return ok();
            },
            new StackLocks(),
            1024,
            async () => storage([], new Set(), [volumeRow({ name: "demo_data", links: 1 })]),
        );
        maintenance.startVolumeRemoval([volumeSelection("demo_data")]);
        await waitFor(() => maintenance.lastVolumeRemoval()?.status !== "running");
        expect(calls).toEqual([]);
        const view = maintenance.lastVolumeRemoval()!;
        expect(view.status).toBe("succeeded");
        expect(view.items[0]!.outcome).toBe("skipped");
        expect(view.items[0]!.detail).toContain("container still references");
    });

    test("skips a replacement volume whose creation time changed after review", async () => {
        const calls: string[][] = [];
        const { maintenance } = manager(
            async (args) => {
                calls.push(args);
                if (isInspect(args)) return ok(inspectStdout(args, "2026-12-22T12:00:01Z"));
                return ok();
            },
            new StackLocks(),
            1024,
            async () => storage([], new Set(), [volumeRow({ name: "demo_data" })]),
        );
        maintenance.startVolumeRemoval([volumeSelection("demo_data")]);
        await waitFor(() => maintenance.lastVolumeRemoval()?.status !== "running");
        expect(calls).toEqual([["volume", "inspect", "--format", "{{.Name}}#{{.CreatedAt}}", "demo_data"]]);
        const view = maintenance.lastVolumeRemoval()!;
        expect(view.status).toBe("succeeded");
        expect(view.items[0]!.outcome).toBe("skipped");
        expect(view.items[0]!.detail).toContain("identity changed");
    });

    test("uses the volume-only listing for revalidation when one is available", async () => {
        const calls: string[][] = [];
        let fullReads = 0;
        let volumeReads = 0;
        const maintenance = new HostMaintenance(
            new StackLocks(),
            async (args) => {
                calls.push(args);
                if (isInspect(args)) return ok(inspectStdout(args));
                return ok();
            },
            {
                timeoutMs: 1000,
                maxBytes: 1024,
                previewTimeoutMs: 1000,
                previewTtlMs: 60_000,
                loadImageStorage: async () => {
                    fullReads += 1;
                    return emptyResult();
                },
                loadVolumeStorage: async () => {
                    volumeReads += 1;
                    return { volumes: classifyVolumes([volumeRow({ name: "demo_data" })]), failure: null };
                },
            },
        );
        maintenance.startVolumeRemoval([volumeSelection("demo_data")]);
        await waitFor(() => maintenance.lastVolumeRemoval()?.status !== "running");
        expect(fullReads).toBe(0);
        expect(volumeReads).toBe(1);
        expect(calls).toEqual([
            ["volume", "inspect", "--format", "{{.Name}}#{{.CreatedAt}}", "demo_data"],
            ["volume", "rm", "demo_data"],
        ]);
    });

    test("volume removal does not depend on the declared-image set being complete", async () => {
        const calls: string[][] = [];
        const { maintenance } = manager(
            async (args) => {
                calls.push(args);
                if (isInspect(args)) return ok(inspectStdout(args));
                return ok();
            },
            new StackLocks(),
            1024,
            async () => storage([], null, [volumeRow({ name: "demo_data" })]),
        );
        maintenance.startVolumeRemoval([volumeSelection("demo_data")]);
        await waitFor(() => maintenance.lastVolumeRemoval()?.status !== "running");
        expect(calls).toEqual([
            ["volume", "inspect", "--format", "{{.Name}}#{{.CreatedAt}}", "demo_data"],
            ["volume", "rm", "demo_data"],
        ]);
        expect(maintenance.lastVolumeRemoval()!.items[0]!.outcome).toBe("removed");
    });

    for (const failure of ["slow", "unavailable"] as const) {
        test(`a ${failure} inventory read is unknown, stops the loop and removes nothing`, async () => {
            const calls: string[][] = [];
            let reads = 0;
            const maintenance = new HostMaintenance(
                new StackLocks(),
                async (args) => {
                    calls.push(args);
                    if (isInspect(args)) return ok(inspectStdout(args));
                    return ok();
                },
                {
                    timeoutMs: 1000,
                    maxBytes: 1024,
                    previewTimeoutMs: 1000,
                    previewTtlMs: 60_000,
                    loadImageStorage: async () => emptyResult(),
                    loadVolumeStorage: async () => {
                        reads += 1;
                        if (reads === 1) return { volumes: classifyVolumes([]), failure };
                        return {
                            volumes: classifyVolumes([volumeRow({ name: "demo_data" }), volumeRow({ name: "other_data" })]),
                            failure: null,
                        };
                    },
                },
            );
            maintenance.startVolumeRemoval([volumeSelection("demo_data"), volumeSelection("other_data")]);
            await waitFor(() => maintenance.lastVolumeRemoval()?.status !== "running");
            expect(reads).toBe(1);
            expect(calls).toEqual([]);
            const view = maintenance.lastVolumeRemoval()!;
            expect(view.status).toBe("unknown");
            expect(view.items.map((item) => item.outcome)).toEqual(["skipped", "skipped"]);
            expect(view.items[1]!.detail).toContain("Not processed");
        });
    }

    test("a timeout is unknown, stops the loop and marks the rest not processed", async () => {
        const calls: string[][] = [];
        const { maintenance, locks } = manager(
            async (args) => {
                calls.push(args);
                if (isInspect(args)) return ok(inspectStdout(args));
                return { ...ok(), timedOut: true };
            },
            new StackLocks(),
            1024,
            async () => storage([], new Set(), [volumeRow({ name: "demo_data" }), volumeRow({ name: "other_data" })]),
        );
        maintenance.startVolumeRemoval([volumeSelection("demo_data"), volumeSelection("other_data")]);
        await waitFor(() => maintenance.lastVolumeRemoval()?.status !== "running");
        expect(calls).toHaveLength(2);
        const view = maintenance.lastVolumeRemoval()!;
        expect(view.status).toBe("unknown");
        expect(view.items.map((item) => item.outcome)).toEqual(["unknown", "skipped"]);
        expect(view.items[1]!.detail).toContain("Not processed");
        expect(locks.hasActive()).toBe(false);
    });

    test("refuses an empty, oversized or malformed volume selection synchronously", () => {
        const { maintenance } = manager(async () => ok());
        expect(() => maintenance.startVolumeRemoval([])).toThrow(VolumeRemovalSelectionError);
        for (const name of ["x", "_data", "bad/name", "bad name", "-data"]) {
            expect(() => maintenance.startVolumeRemoval([volumeSelection(name)])).toThrow(VolumeRemovalSelectionError);
        }
        expect(() => maintenance.startVolumeRemoval([volumeSelection("demo_data", "not-a-date")])).toThrow(VolumeRemovalSelectionError);
        const tooMany = Array.from({ length: VOLUME_REMOVAL_MAX + 1 }, (_, index) => volumeSelection(`vol${index}`));
        expect(() => maintenance.startVolumeRemoval(tooMany)).toThrow(VolumeRemovalSelectionError);
    });

    test("one storage operation at a time and shutdown waits for a volume removal", async () => {
        let release: (() => void) | null = null;
        const gate = new Promise<void>((resolve) => (release = resolve));
        const { maintenance } = manager(
            async (args) => {
                await gate;
                if (isInspect(args)) return ok(inspectStdout(args));
                return ok();
            },
            new StackLocks(),
            1024,
            async () => storage([], new Set(), [volumeRow({ name: "demo_data" })]),
        );
        maintenance.startVolumeRemoval([volumeSelection("demo_data")]);
        expect(() => maintenance.start("build-cache")).toThrow(MaintenanceBusyError);
        expect(() => maintenance.startVolumeRemoval([volumeSelection("demo_data")])).toThrow(MaintenanceBusyError);
        release!();
        await maintenance.shutdown(1000);
        expect(maintenance.lastVolumeRemoval()!.status).toBe("succeeded");
        expect(() => maintenance.startVolumeRemoval([volumeSelection("demo_data")])).toThrow(MaintenanceDisabledError);
    });
});

describe("Docker time parsing", () => {
    test("reads both time formats Docker prints", () => {
        expect(parseDockerTime("2026-12-08 23:05:19 +0100 CET")).toBe(Date.parse("2026-12-08T22:05:19Z"));
        expect(parseDockerTime("2026-10-20 15:35:39.198698253 +0000 UTC")).toBe(Date.parse("2026-10-20T15:35:39.198Z"));
        expect(parseDockerTime("2 days ago")).toBeNull();
    });
});

describe("image listing parse", () => {
    test("the preview argv is the fixed detailed listing", () => {
        expect(MAINTENANCE_PREVIEW_ARGV).toEqual(["system", "df", "-v", "--format", "{{json .}}"]);
    });
});
