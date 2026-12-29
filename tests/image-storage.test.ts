import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ComposeProvider } from "../src/compose-provider.ts";
import type { CommandResult } from "../src/docker.ts";
import {
    classifyImages,
    classifyVolumes,
    isVolumeCreatedAt,
    isVolumeName,
    loadImageStorage,
    loadVolumeStorage,
    MAX_VOLUME_INSPECT,
    parseStorageListing,
    readDesiredImageIds,
    readVolumeCreationTimes,
    StorageListingParseError,
    type ImageListingRow,
} from "../src/image-storage.ts";
import { MAINTENANCE_PREVIEW_ARGV } from "../src/maintenance.ts";
import { ROLLBACK_TAG } from "../src/self-update.ts";
import { writeDigestDeployState } from "../src/digest-deploy-state.ts";

const NOW = Date.parse("2026-12-11T12:00:00Z");
const OLD = "2026-11-01 10:00:00 +0100 CET";
const RECENT = "2026-12-10 10:00:00 +0100 CET";
const ID = (char: string) => `sha256:${char.repeat(64)}`;

function image(fields: Record<string, string>): Record<string, string> {
    return { ID: ID("a"), Containers: "0", CreatedAt: OLD, Repository: "app", Tag: "v1", UniqueSize: "100MB", ...fields };
}

function cache(fields: Record<string, string>): Record<string, string> {
    return {
        InUse: "false",
        Shared: "false",
        CreatedAt: "2026-10-20 15:35:39.198698253 +0000 UTC",
        LastUsedAt: "2026-10-20 15:35:39.217210378 +0000 UTC",
        Size: "10MB",
        ...fields,
    };
}

function volume(fields: Record<string, string>): Record<string, string> {
    return { Name: "demo_data", Driver: "local", Scope: "local", Links: "0", Size: "10MB", Labels: "", ...fields };
}

function listing(
    images: Record<string, string>[],
    buildCache: Record<string, string>[] = [],
    volumes: Record<string, string>[] = [],
): string {
    return JSON.stringify({ Images: images, Containers: [], Volumes: volumes, BuildCache: buildCache });
}

const OLD_MS = Date.parse("2026-11-01T10:00:00+01:00");
const RECENT_MS = Date.parse("2026-12-10T10:00:00+01:00");

function row(fields: Partial<ImageListingRow> = {}): ImageListingRow {
    return {
        id: ID("1"),
        repository: "app",
        tag: "v1",
        containers: 0,
        createdAt: OLD_MS,
        uniqueBytes: 100_000_000,
        ...fields,
    };
}

describe("storage listing parsing", () => {
    test("reads the image rows and the build-cache estimate with the one-week floor", () => {
        const parsed = parseStorageListing(
            listing(
                [image({}), image({ Repository: "<none>", Tag: "<none>", UniqueSize: "5MB" })],
                [cache({}), cache({ InUse: "true" }), cache({ Shared: "true" }), cache({ LastUsedAt: RECENT })],
            ),
            NOW,
        );
        expect(parsed.rows).toHaveLength(2);
        expect(parsed.rows[0]).toMatchObject({ id: ID("a"), repository: "app", tag: "v1", containers: 0, uniqueBytes: 100_000_000 });
        expect(parsed.buildCache).toEqual({ count: 1, bytes: 10_000_000 });
    });

    test("unreadable container count is treated as referenced, unreadable ID as absent", () => {
        const parsed = parseStorageListing(
            listing([image({ Containers: "many", ID: "not-an-id", UniqueSize: "a lot", CreatedAt: "2 days ago" })]),
            NOW,
        );
        expect(parsed.rows[0]).toMatchObject({ id: null, containers: 1, uniqueBytes: null, createdAt: null });
    });

    test("normalizes full IDs and rejects short IDs for classification", () => {
        const parsed = parseStorageListing(
            listing([image({ ID: "a".repeat(12) }), image({ ID: "b".repeat(64) }), image({ ID: `sha256:${"c".repeat(64)}` })]),
            NOW,
        );
        expect(parsed.rows.map((row) => row.id)).toEqual([null, `sha256:${"b".repeat(64)}`, `sha256:${"c".repeat(64)}`]);
        // A short ID is display-only: the row is Unknown, never Reclaimable.
        const report = classifyImages(parsed.rows, { now: NOW, desiredIds: new Set() });
        expect(report.images.find((entry) => entry.id === null)?.state).toBe("unknown");
        expect(report.reclaimableIds).toEqual([`sha256:${"b".repeat(64)}`, `sha256:${"c".repeat(64)}`]);
    });

    test("an unreadable build-cache size drops the total but keeps the count", () => {
        const parsed = parseStorageListing(listing([], [cache({ Size: "a lot" }), cache({})]), NOW);
        expect(parsed.buildCache).toEqual({ count: 2, bytes: null });
    });

    test("reads volume facts with labels and honest unreadable values", () => {
        const parsed = parseStorageListing(
            listing(
                [],
                [],
                [
                    volume({
                        Name: "demo_data",
                        Links: "2",
                        Labels: "com.docker.compose.project=demo,com.docker.compose.volume=data",
                    }),
                    volume({ Name: "aa".repeat(32), Labels: "com.docker.volume.anonymous=", Links: "many", Size: "a lot" }),
                ],
            ),
            NOW,
        );
        expect(parsed.volumes[0]).toMatchObject({ name: "demo_data", links: 2, project: "demo", anonymous: false, sizeBytes: 10_000_000 });
        expect(parsed.volumes[1]).toMatchObject({ links: null, project: null, anonymous: true, sizeBytes: null });
    });

    test("refuses a listing that is not Docker's", () => {
        expect(() => parseStorageListing("not-json", NOW)).toThrow(StorageListingParseError);
        expect(() => parseStorageListing(JSON.stringify({ Images: "x" }), NOW)).toThrow(StorageListingParseError);
    });
});

describe("image classification", () => {
    test("applies Used, Desired, Protected, then Reclaimable or Recent; old unknown-set images are Unknown", () => {
        const rows = [
            row({ id: ID("1"), containers: 1 }),
            row({ id: ID("2"), repository: "postgres", tag: "18" }),
            row({ id: ID("3"), repository: "compose-panel", tag: "rollback" }),
            row({ id: ID("4") }),
            row({ id: ID("5"), createdAt: RECENT_MS }),
            row({ id: ID("6"), createdAt: null }),
            row({ id: null, repository: "<none>", tag: "<none>" }),
        ];
        const report = classifyImages(rows, { now: NOW, desiredIds: new Set([ID("2"), ID("1")]) });
        expect(report.desiredComplete).toBe(true);
        expect(report.images.map((entry) => entry.state)).toEqual([
            "used", // 1: used wins over desired
            "desired", // 2
            "protected", // 3
            "reclaimable", // 4
            "recent", // 5
            "unknown", // 6: unreadable date
            "unknown", // null ID
        ]);
        expect(report.reclaimableIds).toEqual([ID("4")]);
        expect(report.summary.used.count).toBe(1);
        expect(report.summary.desired.count).toBe(1);
        expect(report.summary.protected.count).toBe(1);
        expect(report.summary.reclaimable.count).toBe(1);
    });

    test("an incomplete declared-image set makes every otherwise-eligible image Unknown", () => {
        const report = classifyImages([row({ id: ID("1") }), row({ id: ID("2"), createdAt: RECENT_MS })], {
            now: NOW,
            desiredIds: null,
        });
        expect(report.desiredComplete).toBe(false);
        expect(report.images.map((entry) => entry.state)).toEqual(["recent", "unknown"]);
        expect(report.reclaimableIds).toEqual([]);
    });

    test("groups tags that share one immutable image ID and counts its size once", () => {
        const report = classifyImages(
            [row({ id: ID("1"), tag: "1.8.1" }), row({ id: ID("1"), tag: "latest" }), row({ id: ID("1"), containers: 1, tag: "running" })],
            { now: NOW, desiredIds: new Set() },
        );
        expect(report.images).toHaveLength(1);
        expect(report.images[0]!.references).toEqual(["app:1.8.1", "app:latest", "app:running"]);
        expect(report.images[0]!.state).toBe("used");
        expect(report.summary.used).toEqual({ count: 1, bytes: 100_000_000 });
    });

    test("an unreadable size keeps the count and yields a null total, never zero", () => {
        const report = classifyImages([row({ id: ID("1"), uniqueBytes: null }), row({ id: ID("2") })], {
            now: NOW,
            desiredIds: new Set(),
        });
        expect(report.summary.reclaimable).toEqual({ count: 2, bytes: null });
        expect(report.images[0]!.uniqueBytes).toBeNull();
    });

    test("the dangling reference is shown as <none>:<none>", () => {
        const report = classifyImages([row({ repository: "<none>", tag: "<none>" })], { now: NOW, desiredIds: new Set() });
        expect(report.images[0]!.references).toEqual(["<none>:<none>"]);
    });

    test("an inspected protected ID wins over a different first tag in the listing", () => {
        const report = classifyImages([row({ id: ID("1"), repository: "app", tag: "v1" })], {
            now: NOW,
            desiredIds: new Set(),
            protectedIds: new Set([ID("1")]),
        });
        expect(report.images[0]!.state).toBe("protected");
        expect(report.reclaimableIds).toEqual([]);
    });

    test("an incomplete protected set makes otherwise-eligible images Unknown", () => {
        const report = classifyImages([row({ id: ID("1") })], {
            now: NOW,
            desiredIds: new Set(),
            protectedIds: new Set(),
            protectedComplete: false,
        });
        expect(report.images[0]!.state).toBe("unknown");
        expect(report.reclaimableIds).toEqual([]);
    });
});

describe("volume classification", () => {
    function volumeRow(fields: Partial<Parameters<typeof classifyVolumes>[0][number]> = {}) {
        return {
            name: "demo_data",
            driver: "local",
            scope: "local",
            links: 0,
            sizeBytes: 10_000_000,
            project: "demo",
            anonymous: false,
            ...fields,
        };
    }

    test("only an unused local volume with a valid exact name is removable", () => {
        const report = classifyVolumes([
            volumeRow({ name: "used_data", links: 1 }),
            volumeRow({ name: "free_data", links: 0 }),
            volumeRow({ name: "bad/name", links: 0 }),
            volumeRow({ name: "plugin_data", links: 0, driver: "plugin" }),
            volumeRow({ name: "unknown_data", links: null }),
        ]);
        expect(report.volumes.map((entry) => entry.state)).toEqual(["used", "unused", "unused", "unused", "unknown"]);
        expect(report.volumes.find((entry) => entry.name === "free_data")?.removable).toBe(true);
        expect(report.volumes.filter((entry) => entry.removable).map((entry) => entry.name)).toEqual(["free_data"]);
        expect(report.removableNames).toEqual(["free_data"]);
        expect(report.summary.used.count).toBe(1);
        expect(report.summary.unused.count).toBe(3);
    });

    test("volume names follow Docker's conservative local-name grammar", () => {
        for (const name of ["ab", "1x", "app-data", "app.data", "app_data", "a".repeat(64)]) expect(isVolumeName(name)).toBe(true);
        for (const name of ["", "x", "_x", ".x", "-x", "a/b", "a b", "a:x"]) expect(isVolumeName(name)).toBe(false);
    });
});

describe("declared image resolution", () => {
    const ok = (stdout = ""): CommandResult => ({ code: 0, stdout, stderr: "", timedOut: false, truncated: false });

    function fakeProvider(overrides: Partial<ComposeProvider>): ComposeProvider {
        return {
            serviceImageFacts: async () => new Map(),
            inspectImages: async () => ok("[]"),
            ...overrides,
        } as unknown as ComposeProvider;
    }

    async function withStack(run: (root: string) => Promise<void>): Promise<void> {
        const root = await mkdtemp(join(tmpdir(), "compose-panel-images-"));
        await mkdir(join(root, "app"));
        await writeFile(
            join(root, "app", "compose.yaml"),
            "services:\n  web:\n    image: ghcr.io/acme/app@sha256:" + "1".repeat(64) + "\n",
        );
        try {
            await run(root);
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    }

    test("resolves declared references to local image IDs", async () => {
        const created = ID("1");
        const provider = fakeProvider({
            serviceImageFacts: async () => new Map([["web", { image: "ghcr.io/acme/app@sha256:" + "1".repeat(64), build: false }]]),
            inspectImages: async (refs) => {
                expect(refs).toEqual(["ghcr.io/acme/app@sha256:" + "1".repeat(64)]);
                return ok(JSON.stringify([{ Id: created }]));
            },
        });
        await withStack(async (root) => {
            const desired = await readDesiredImageIds(root, provider);
            expect(desired.complete).toBe(true);
            expect([...desired.ids]).toEqual([created]);
        });
    });

    test("a declared image not pulled locally protects nothing and stays complete", async () => {
        const provider = fakeProvider({
            serviceImageFacts: async () => new Map([["web", { image: "ghcr.io/acme/app:latest", build: false }]]),
            inspectImages: async () => ({ ...ok(), code: 1, stderr: "Error response from daemon: No such image: ghcr.io/acme/app:latest" }),
        });
        await withStack(async (root) => {
            const desired = await readDesiredImageIds(root, provider);
            expect(desired).toEqual({ ids: new Set(), complete: true });
        });
    });

    test("an unreadable configuration or unexpected inspect failure marks the set incomplete", async () => {
        const nullFacts = fakeProvider({ serviceImageFacts: async () => null });
        await withStack(async (root) => {
            expect((await readDesiredImageIds(root, nullFacts)).complete).toBe(false);
        });
        const failingInspect = fakeProvider({
            serviceImageFacts: async () => new Map([["web", { image: "app:latest", build: false }]]),
            inspectImages: async () => ({ ...ok(), code: 1, stderr: "permission denied" }),
        });
        await withStack(async (root) => {
            expect((await readDesiredImageIds(root, failingInspect)).complete).toBe(false);
        });
    });

    test("an inspect that returns no entry for a declared reference is incomplete, not success", async () => {
        const provider = fakeProvider({
            serviceImageFacts: async () => new Map([["web", { image: "app:latest", build: false }]]),
            inspectImages: async () => ok("[]"),
        });
        await withStack(async (root) => {
            expect(await readDesiredImageIds(root, provider)).toEqual({ ids: new Set(), complete: false });
        });
    });

    test("a short inspected ID is refused while a bare full ID is normalized", async () => {
        const shortProvider = fakeProvider({
            serviceImageFacts: async () => new Map([["web", { image: "app:latest", build: false }]]),
            inspectImages: async () => ok(JSON.stringify([{ Id: "a".repeat(12) }])),
        });
        await withStack(async (root) => {
            expect(await readDesiredImageIds(root, shortProvider)).toEqual({ ids: new Set(), complete: false });
        });
        const fullProvider = fakeProvider({
            serviceImageFacts: async () => new Map([["web", { image: "app:latest", build: false }]]),
            inspectImages: async () => ok(JSON.stringify([{ Id: "d".repeat(64) }])),
        });
        await withStack(async (root) => {
            expect(await readDesiredImageIds(root, fullProvider)).toEqual({
                ids: new Set([`sha256:${"d".repeat(64)}`]),
                complete: true,
            });
        });
    });

    test("a stack the panel cannot analyze makes the declared set incomplete instead of being skipped", async () => {
        const root = await mkdtemp(join(tmpdir(), "compose-panel-ambiguous-"));
        await mkdir(join(root, "app"));
        await writeFile(join(root, "app", "compose.yaml"), "services:\n  web:\n    image: app:latest\n");
        await writeFile(join(root, "app", "compose.override.yaml"), "services:\n  web:\n    environment:\n      A: b\n");
        try {
            const provider = fakeProvider({ serviceImageFacts: async () => new Map() });
            expect(await readDesiredImageIds(root, provider)).toEqual({ ids: new Set(), complete: false });
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });

    test("loads rollback protection from image inspect rather than relying on the first tag", async () => {
        const root = await mkdtemp(join(tmpdir(), "compose-panel-storage-"));
        const rollbackId = ID("1");
        const runner = async (): Promise<CommandResult> => ok(listing([image({ ID: rollbackId, Repository: "app", Tag: "v1" })]));
        const provider = fakeProvider({
            serviceImageFacts: async () => new Map(),
            inspectImages: async (refs) => {
                expect(refs).toEqual([ROLLBACK_TAG]);
                return ok(JSON.stringify([{ Id: rollbackId }]));
            },
        });
        try {
            const result = await loadImageStorage({ runner, provider, stacksRoot: root, timeoutMs: 1000, maxBytes: 1024 }, NOW);
            expect(result.failure).toBeNull();
            expect(result.images.images[0]!.state).toBe("protected");
            expect(result.images.reclaimableIds).toEqual([]);
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });

    test("loads digest deployment recovery protection without requiring a rollback tag", async () => {
        const root = await mkdtemp(join(tmpdir(), "compose-panel-storage-"));
        const recoveryId = ID("2");
        await writeDigestDeployState(root, {
            version: 1,
            stack: "demo",
            service: "app",
            project: "demo-proj",
            repository: "example.invalid/app",
            requestedDigest: `sha256:${"b".repeat(64)}`,
            previousDesiredDigest: `sha256:${"a".repeat(64)}`,
            recoveryDigest: `sha256:${"a".repeat(64)}`,
            recoveryImageId: recoveryId,
            targetImageId: null,
            phase: "verify",
            outcome: "deployed",
            updatedAt: "2026-01-01T00:00:00.000Z",
        });
        const runner = async (): Promise<CommandResult> => ok(listing([image({ ID: recoveryId, Repository: "app", Tag: "v1" })]));
        const provider = fakeProvider({
            serviceImageFacts: async () => new Map(),
            inspectImages: async (refs) =>
                refs.length === 1 && refs[0] === ROLLBACK_TAG
                    ? { code: 1, stdout: "", stderr: "Error: No such image", timedOut: false, truncated: false }
                    : ok("[]"),
        });
        try {
            const result = await loadImageStorage({ runner, provider, stacksRoot: root, timeoutMs: 1000, maxBytes: 1024 }, NOW);
            expect(result.failure).toBeNull();
            expect(result.images.images[0]!.state).toBe("protected");
            expect(result.images.reclaimableIds).toEqual([]);
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });

    test("an unresolved rollback tag blocks reclamation instead of guessing", async () => {
        const root = await mkdtemp(join(tmpdir(), "compose-panel-storage-"));
        const runner = async (): Promise<CommandResult> => ok(listing([image({ ID: ID("1"), Repository: "app", Tag: "v1" })]));
        const provider = fakeProvider({
            serviceImageFacts: async () => new Map(),
            inspectImages: async () => ok("[]"),
        });
        try {
            const result = await loadImageStorage({ runner, provider, stacksRoot: root, timeoutMs: 1000, maxBytes: 1024 }, NOW);
            expect(result.failure).toBeNull();
            expect(result.images.images[0]!.state).toBe("unknown");
            expect(result.images.reclaimableIds).toEqual([]);
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });

    test("an expired shared deadline stops before any Docker-backed command", async () => {
        let runnerCalled = 0;
        let factsCalled = 0;
        const runner = async (): Promise<CommandResult> => {
            runnerCalled += 1;
            return ok(listing([]));
        };
        const provider = fakeProvider({
            serviceImageFacts: async () => {
                factsCalled += 1;
                return new Map();
            },
            inspectImages: async () => {
                factsCalled += 1;
                return ok("[]");
            },
        });
        await withStack(async (root) => {
            const result = await loadImageStorage(
                {
                    runner,
                    provider,
                    stacksRoot: root,
                    timeoutMs: 1000,
                    maxBytes: 1024,
                    deadline: Date.now() - 1,
                },
                NOW,
            );
            expect(result.failure).toBe("slow");
            expect(runnerCalled).toBe(0);
            expect(factsCalled).toBe(0);
            expect((await readDesiredImageIds(root, provider, { deadline: Date.now() - 1 })).complete).toBe(false);
            expect(factsCalled).toBe(0);
        });
    });

    test("forwards the remaining shared budget to the listing and declared-image commands", async () => {
        const root = await mkdtemp(join(tmpdir(), "compose-panel-deadline-"));
        await mkdir(join(root, "app"));
        await writeFile(join(root, "app", "compose.yaml"), "services:\n  web:\n    image: app:latest\n");
        const seen: { runner?: number; facts?: number; inspect?: number } = {};
        const runner = async (_args: string[], options?: { timeoutMs?: number }): Promise<CommandResult> => {
            seen.runner = options?.timeoutMs;
            return ok(listing([image({ ID: ID("1"), Repository: "app", Tag: "v1" })]));
        };
        const provider = fakeProvider({
            serviceImageFacts: async (input) => {
                seen.facts = input.timeoutMs;
                return new Map([["web", { image: "app:latest", build: false }]]);
            },
            inspectImages: async (refs, options) => {
                seen.inspect = options?.timeoutMs;
                if (refs[0] === ROLLBACK_TAG) {
                    return { ...ok(), code: 1, stderr: "Error response from daemon: No such image: compose-panel:rollback" };
                }
                return ok(JSON.stringify([{ Id: ID("1") }]));
            },
        });
        try {
            const result = await loadImageStorage(
                {
                    runner,
                    provider,
                    stacksRoot: root,
                    timeoutMs: 5000,
                    maxBytes: 1024,
                    deadline: Date.now() + 60_000,
                },
                NOW,
            );
            expect(result.failure).toBeNull();
            for (const value of [seen.runner, seen.facts, seen.inspect]) {
                expect(value).toBeGreaterThan(0);
                expect(value).toBeLessThanOrEqual(5000);
            }
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });
});

describe("lightweight volume listing", () => {
    const ok = (stdout = ""): CommandResult => ({ code: 0, stdout, stderr: "", timedOut: false, truncated: false });

    test("reads and classifies volumes without resolving stack image declarations", async () => {
        const runner = async (args: string[], options?: { timeoutMs?: number }): Promise<CommandResult> => {
            expect(args).toEqual(MAINTENANCE_PREVIEW_ARGV);
            expect(options?.timeoutMs).toBeGreaterThan(0);
            return ok(listing([], [], [volume({ Name: "free_data" }), volume({ Name: "used_data", Links: "1" })]));
        };
        const result = await loadVolumeStorage({ runner, timeoutMs: 1000, maxBytes: 1024 }, NOW);
        expect(result.failure).toBeNull();
        expect(result.volumes.removableNames).toEqual(["free_data"]);
        expect(result.volumes.volumes.find((entry) => entry.name === "used_data")?.state).toBe("used");
    });

    test("honours an expired deadline before calling Docker", async () => {
        let called = 0;
        const runner = async (): Promise<CommandResult> => {
            called += 1;
            return ok(listing([]));
        };
        const result = await loadVolumeStorage({ runner, timeoutMs: 1000, maxBytes: 1024, deadline: Date.now() - 1 }, NOW);
        expect(result.failure).toBe("slow");
        expect(called).toBe(0);
    });
});

describe("volume creation identities", () => {
    const ok = (stdout = ""): CommandResult => ({ code: 0, stdout, stderr: "", timedOut: false, truncated: false });
    const stamp = "2026-12-22T12:00:00Z";

    test("reads exact creation timestamps with one fixed inspect command", async () => {
        const calls: string[][] = [];
        const runner = async (args: string[]): Promise<CommandResult> => {
            calls.push(args);
            return ok(`demo_data#${stamp}\nother_data#${stamp}\n`);
        };
        const result = await readVolumeCreationTimes(runner, ["demo_data", "other_data"], { timeoutMs: 1000 });
        expect(calls).toEqual([["volume", "inspect", "--format", "{{.Name}}#{{.CreatedAt}}", "demo_data", "other_data"]]);
        expect(result?.get("demo_data")).toBe(stamp);
        expect(result?.get("other_data")).toBe(stamp);
    });

    test("a maximum-size selection answer fits the capture bound", async () => {
        const createdAt = `2026-12-22T12:00:00.${"1".repeat(38)}+01:00`;
        const names = Array.from({ length: MAX_VOLUME_INSPECT }, (_, index) => `v${String(index).padStart(255, "0")}`);
        const stdout = `${names.map((name) => `${name}#${createdAt}`).join("\n")}\n`;
        let captureLimit = 0;
        const result = await readVolumeCreationTimes(
            async (_args, options) => {
                captureLimit = options?.maxBytes ?? 0;
                return ok(stdout);
            },
            names,
            { timeoutMs: 1000 },
        );
        expect(result?.size).toBe(MAX_VOLUME_INSPECT);
        expect(Buffer.byteLength(stdout)).toBeLessThan(captureLimit);
    });

    test("refuses malformed, incomplete or unexpected identities", async () => {
        for (const stdout of [
            `demo_data#${stamp}\n`,
            `demo_data#not-a-date\nother_data#${stamp}\n`,
            `demo_data#${stamp}\nforeign_data#${stamp}\n`,
            `demo_data#${stamp}#extra\nother_data#${stamp}\n`,
        ]) {
            const result = await readVolumeCreationTimes(async () => ok(stdout), ["demo_data", "other_data"], { timeoutMs: 1000 });
            expect(result).toBeNull();
        }
        expect(isVolumeCreatedAt(stamp)).toBe(true);
        expect(isVolumeCreatedAt("2026-12-22 12:00:00 +0000")).toBe(false);
    });

    test("honours an expired deadline before calling Docker", async () => {
        let called = 0;
        const result = await readVolumeCreationTimes(
            async (): Promise<CommandResult> => {
                called += 1;
                return ok();
            },
            ["demo_data"],
            { deadline: Date.now() - 1 },
        );
        expect(result).toBeNull();
        expect(called).toBe(0);
    });
});
