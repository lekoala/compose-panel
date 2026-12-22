import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createComposeProvider, type ComposeProvider } from "../src/compose-provider.ts";
import { createDockerRunner, type CommandResult } from "../src/docker.ts";
import { HostMaintenance } from "../src/host-maintenance.ts";
import { classifyImages, classifyVolumes, loadImageStorage } from "../src/image-storage.ts";
import { StackLocks } from "../src/locks.ts";

// Opt-in check of the real prune semantics (ADR 0040) on a DISPOSABLE Docker
// daemon. It deletes images, so it refuses to run unless the daemon proves it
// is the lab one started by scripts/docker-lab/run.sh:
//   COMPOSE_PANEL_TEST_DOCKER_LAB=1
//   DOCKER_HOST=unix:///<lab dir>/socket/docker.sock
// The age floor matters: fixtures are backdated by rewriting the image config
// `created` field, because a freshly built image is never eligible.
const LAB_LABEL = "compose-panel-lab=1";
const enabled = process.env.COMPOSE_PANEL_TEST_DOCKER_LAB === "1";
const PREFIX = `cp-maint-${process.pid}`;
const OLD = "2024-01-01T00:00:00Z";

interface Run {
    code: number;
    stdout: string;
    stderr: string;
}

async function run(file: string, args: string[], timeoutMs = 120_000): Promise<Run> {
    const proc = Bun.spawn([file, ...args], { stdout: "pipe", stderr: "pipe", stdin: "ignore", timeout: timeoutMs });
    const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    return { code, stdout, stderr };
}

async function docker(args: string[], timeoutMs?: number): Promise<Run> {
    return run("docker", args, timeoutMs);
}

async function dockerOk(args: string[], timeoutMs?: number): Promise<string> {
    const result = await docker(args, timeoutMs);
    if (result.code !== 0) throw new Error(`docker ${args.join(" ")} failed (${result.code}): ${result.stderr.trim()}`);
    return result.stdout;
}

async function assertLabDaemon(): Promise<void> {
    if (process.platform !== "linux") throw new Error("The Docker lab test runs on Linux only.");
    const host = process.env.DOCKER_HOST ?? "";
    if (!host.startsWith("unix://")) throw new Error("DOCKER_HOST must point to the lab Unix socket (unix://...).");
    const socket = host.slice("unix://".length);
    let real: string;
    try {
        real = realpathSync(socket);
    } catch {
        throw new Error(`Lab socket ${socket} does not exist.`);
    }
    if (["/var/run/docker.sock", "/run/docker.sock"].includes(real) || real.startsWith("/run/user/")) {
        throw new Error(`DOCKER_HOST resolves to a default daemon socket (${real}); refusing.`);
    }
    for (const name of ["DOCKER_CONTEXT", "COMPOSE_PROJECT_NAME", "COMPOSE_FILE", "COMPOSE_ENV_FILES", "COMPOSE_PROFILES"]) {
        if (process.env[name]) throw new Error(`Unset ${name} before running the lab test.`);
    }
    const labels = JSON.parse(await dockerOk(["info", "--format", "{{json .Labels}}"])) as string[] | null;
    if (!labels?.includes(LAB_LABEL)) throw new Error(`The daemon behind DOCKER_HOST lacks the engine label ${LAB_LABEL}; refusing.`);
}

/** Build a minimal image, then rewrite its creation date so the filter applies. */
async function buildBackdatedImage(tag: string, from: string, dir: string, label: string): Promise<void> {
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "Dockerfile"), `FROM ${from}\nLABEL ${label}\n`);
    await dockerOk(["build", "-t", tag, dir]);

    const saved = join(dir, "saved.tar");
    await dockerOk(["save", "-o", saved, tag]);
    // Remove the fresh copy first: loading the patched config then recreates the
    // same tag with the old creation date, instead of leaving a recent image.
    await dockerOk(["rmi", "-f", tag]);

    const unpacked = join(dir, "unpacked");
    await mkdir(unpacked, { recursive: true });
    const untar = await run("tar", ["-xf", saved, "-C", unpacked]);
    if (untar.code !== 0) throw new Error(`tar extraction failed: ${untar.stderr}`);

    const manifest = JSON.parse(await Bun.file(join(unpacked, "manifest.json")).text()) as { Config: string }[];
    const configPath = join(unpacked, manifest[0]!.Config);
    const config = JSON.parse(await Bun.file(configPath).text()) as { created: string };
    config.created = OLD;
    // `docker save` writes blobs read-only; the patched config must be writable.
    await chmod(configPath, 0o644);
    await writeFile(configPath, JSON.stringify(config));

    const repacked = join(dir, "old.tar");
    // The archive also carries an OCI index whose descriptors are content
    // hashes; changing the config invalidates them. Drop the OCI metadata so
    // the daemon loads through the legacy manifest, which has no digest check.
    await rm(join(unpacked, "index.json"), { force: true });
    await rm(join(unpacked, "oci-layout"), { force: true });
    const retar = await run("tar", ["-cf", repacked, "-C", unpacked, "."]);
    if (retar.code !== 0) throw new Error(`tar creation failed: ${retar.stderr}`);
    await dockerOk(["load", "-i", repacked]);

    const raw = await dockerOk(["image", "inspect", tag]);
    const created = (JSON.parse(raw)[0] as { Created?: string }).Created ?? "";
    if (!created.startsWith("2024-01-01")) throw new Error(`Fixture ${tag} was not backdated (created ${created}): ${raw.slice(0, 400)}`);
}

async function imageExists(tag: string): Promise<boolean> {
    return (await docker(["image", "inspect", tag])).code === 0;
}

let work = "";

const emptyCommand: CommandResult = { code: 0, stdout: "[]", stderr: "", timedOut: false, truncated: false };
const emptyFactsProvider = {
    serviceImageFacts: async () => new Map(),
    inspectImages: async () => ({
        ...emptyCommand,
        code: 1,
        stdout: "",
        stderr: "Error response from daemon: No such image: compose-panel:rollback",
    }),
} as unknown as ComposeProvider;

function createMaintenance(provider: ComposeProvider = emptyFactsProvider, stacksRoot: string = work): HostMaintenance {
    const runner = createDockerRunner({ timeoutMs: 120_000 });
    return new HostMaintenance(new StackLocks(), runner, {
        timeoutMs: 300_000,
        maxBytes: 1024 * 1024,
        previewTimeoutMs: 60_000,
        previewTtlMs: 60_000,
        loadImageStorage: (r, now, deadline) =>
            loadImageStorage({ runner: r, provider, stacksRoot, timeoutMs: 60_000, maxBytes: 1024 * 1024, deadline }, now),
    });
}

async function prune(): Promise<string> {
    const maintenance = createMaintenance();
    maintenance.start("build-cache");
    const deadline = Date.now() + 240_000;
    while (maintenance.last()?.status === "running") {
        if (Date.now() > deadline) throw new Error("build-cache prune did not finish");
        await Bun.sleep(100);
    }
    const view = maintenance.last()!;
    if (view.status !== "succeeded") throw new Error(`build-cache prune ended ${view.status}: ${view.output}`);
    // Reclaimed bytes are best effort: Docker may omit the summary line, and an
    // unparsed value must not fail a removal that already succeeded.
    return view.output;
}

async function removeImages(ids: string[]): Promise<HostMaintenance> {
    const maintenance = createMaintenance();
    maintenance.startImageRemoval(ids);
    const deadline = Date.now() + 240_000;
    while (maintenance.lastImageRemoval()?.status === "running") {
        if (Date.now() > deadline) throw new Error("image removal did not finish");
        await Bun.sleep(100);
    }
    return maintenance;
}

async function removeVolumes(names: string[]): Promise<HostMaintenance> {
    const maintenance = createMaintenance();
    const identities = await maintenance.inspectVolumeCreationTimes(names);
    if (!identities) throw new Error("volume identities could not be inspected");
    maintenance.startVolumeRemoval(names.map((name) => ({ name, createdAt: identities.get(name)! })));
    const deadline = Date.now() + 240_000;
    while (maintenance.lastVolumeRemoval()?.status === "running") {
        if (Date.now() > deadline) throw new Error("volume removal did not finish");
        await Bun.sleep(100);
    }
    return maintenance;
}

/** Force one image through a reclaimable classification; the Docker rm stays real. */
function createStubRemovalMaintenance(imageId: string): HostMaintenance {
    const runner = createDockerRunner({ timeoutMs: 120_000 });
    const report = classifyImages(
        [
            {
                id: imageId,
                repository: "cp-child",
                tag: "1",
                containers: 0,
                createdAt: Date.parse("2020-01-01T00:00:00Z"),
                uniqueBytes: 1,
            },
        ],
        { now: Date.now(), desiredIds: new Set() },
    );
    return new HostMaintenance(new StackLocks(), runner, {
        timeoutMs: 300_000,
        maxBytes: 1024 * 1024,
        previewTimeoutMs: 60_000,
        previewTtlMs: 60_000,
        loadImageStorage: async () => ({ buildCache: { count: 0, bytes: 0 }, images: report, volumes: classifyVolumes([]), failure: null }),
    });
}

const suite = enabled ? describe : describe.skip;

suite("Docker storage maintenance on a disposable daemon (ADR 0040, ADR 0064, ADR 0068)", () => {
    /**
     * Docker 29 uses the containerd image store by default. Its Driver is
     * `overlayfs` and it keeps no untagged parent-image record after a tag is
     * removed, unlike the classic `overlay2` image store. The parent/child
     * fixture therefore only exists on the classic store; every other scenario
     * runs on both, and the unit suite asserts `--no-prune` on every command.
     */
    let containerdStore = false;
    /** Set only once the daemon is proven to be the disposable lab one. */
    let verified = false;
    const images: string[] = [];
    const containers: string[] = [];
    const volumes: string[] = [];
    const danglingImages: string[] = [];
    const extraImageIds: string[] = [];
    const parentTag = `${PREFIX}-parent:1`;
    const childTag = `${PREFIX}-child:1`;
    let parentId = "";
    const desiredTag = `${PREFIX}-desired:1`;
    const protectedTag = `${PREFIX}-protected:1`;
    let stacksRoot = "";

    beforeAll(async () => {
        await assertLabDaemon();
        verified = true;
        containerdStore = (await dockerOk(["info", "--format", "{{.Driver}}"])).trim() === "overlayfs";
        work = await mkdtemp(join(tmpdir(), "cp-maint-"));

        // Old unreferenced tagged image: eligible for explicit removal.
        await buildBackdatedImage(`${PREFIX}-old:1`, "alpine:3.20", join(work, "old"), "fixture=old");
        images.push(`${PREFIX}-old:1`);

        // Untagged parent with one child image: removing the child must not
        // prune the parent as an extra implicit deletion (--no-prune). The
        // containerd image store keeps no equivalent parent-image record once
        // its tag is removed, so this fixture only exists on the classic store;
        // the unit suite asserts that every removal command carries --no-prune.
        if (!containerdStore) {
            await buildBackdatedImage(parentTag, "alpine:3.20", join(work, "parent"), "fixture=parent");
            const rawParentId = (await dockerOk(["image", "inspect", "-f", "{{.Id}}", parentTag])).trim();
            await buildBackdatedImage(childTag, parentTag, join(work, "child"), "fixture=child");
            await docker(["rmi", parentTag]);
            if (!/^sha256:[0-9a-f]{64}$/.test(rawParentId) || (await docker(["image", "inspect", rawParentId])).code !== 0) {
                throw new Error("The parent/child fixture did not keep a distinct parent image on the classic image store.");
            }
            const parentTags = (await dockerOk(["image", "inspect", "-f", "{{json .RepoTags}}", rawParentId])).trim();
            if (parentTags !== "null" && parentTags !== "[]" && parentTags !== "") {
                throw new Error(`The parent/child fixture parent still has tags: ${parentTags}`);
            }
            parentId = rawParentId;
            extraImageIds.push(parentId);
            images.push(childTag);
        }

        // Digests declared by a stopped stack and a rollback-tagged image with
        // another reference: both must be protected through the real provider.
        stacksRoot = join(work, "stacks");
        await mkdir(join(stacksRoot, "declared"), { recursive: true });
        await buildBackdatedImage(desiredTag, "alpine:3.20", join(work, "desired"), "fixture=desired");
        images.push(desiredTag);
        await writeFile(join(stacksRoot, "declared", "compose.yaml"), `services:\n  app:\n    image: ${desiredTag}\n`);
        await buildBackdatedImage(protectedTag, "alpine:3.20", join(work, "protected"), "fixture=protected");
        await dockerOk(["tag", protectedTag, `${PREFIX}-protected-alt:1`]);
        await dockerOk(["tag", protectedTag, "compose-panel:rollback"]);
        extraImageIds.push((await dockerOk(["image", "inspect", "-f", "{{.Id}}", protectedTag])).trim());

        // Recent unreferenced image: never eligible, whatever the scope.
        // A commit gets its own creation timestamp; a `FROM <base>` build can
        // inherit the base's date with BuildKit, which would make it "old".
        const seed = (await dockerOk(["create", "alpine:3.20", "true"])).trim();
        containers.push(seed);
        await dockerOk(["commit", "--change", "LABEL fixture=new", seed, `${PREFIX}-new:1`]);
        await dockerOk(["rm", "-f", seed]);
        images.push(`${PREFIX}-new:1`);

        // Old image still referenced by a STOPPED container: must survive `-a`.
        await buildBackdatedImage(`${PREFIX}-ref:1`, "alpine:3.20", join(work, "ref"), "fixture=ref");
        images.push(`${PREFIX}-ref:1`);
        await dockerOk(["run", "--name", `${PREFIX}-stopped`, `${PREFIX}-ref:1`, "true"]);
        containers.push(`${PREFIX}-stopped`);

        // A running container and a volume: never touched by any scope.
        await dockerOk(["run", "-d", "--name", `${PREFIX}-running`, "alpine:3.20", "sleep", "120"]);
        containers.push(`${PREFIX}-running`);
        await dockerOk(["volume", "create", `${PREFIX}-vol`]);
        volumes.push(`${PREFIX}-vol`);
        await dockerOk(["run", "--rm", "-v", `${PREFIX}-vol:/v`, "alpine:3.20", "sh", "-c", "echo keep > /v/file"]);

        // An old dangling image: built, backdated, then replaced by a recent
        // commit, which moves the tag and leaves the old image untagged.
        await buildBackdatedImage(`${PREFIX}-dangl:1`, "alpine:3.20", join(work, "dangl"), "fixture=dangling-1");
        const replaceSeed = (await dockerOk(["create", "alpine:3.20", "true"])).trim();
        containers.push(replaceSeed);
        await dockerOk(["commit", "--change", "LABEL fixture=dangling-2", replaceSeed, `${PREFIX}-dangl:1`]);
        await dockerOk(["rm", "-f", replaceSeed]);
        images.push(`${PREFIX}-dangl:1`);
        const dangling = await dockerOk(["image", "ls", "-q", "--filter", "dangling=true", "--filter", "label=fixture=dangling-1"]);
        danglingImages.push(
            ...dangling
                .split("\n")
                .map((line) => line.trim())
                .filter(Boolean),
        );
    }, 300_000);

    afterAll(async () => {
        // Bun runs afterAll even when beforeAll threw. Until the daemon is
        // proven to be the disposable lab one, issue no Docker call at all:
        // DOCKER_HOST may be missing while a default daemon is reachable.
        if (!verified) {
            if (work) await rm(work, { recursive: true, force: true });
            return;
        }
        for (const name of containers) {
            await docker(["rm", "-f", name]);
        }
        for (const tag of images) {
            await docker(["rmi", "-f", tag]);
        }
        for (const id of danglingImages) {
            await docker(["rmi", "-f", id]);
        }
        for (const id of extraImageIds) {
            await docker(["rmi", "-f", id]);
        }
        for (const volume of volumes) {
            await docker(["volume", "rm", "-f", volume]);
        }
        if (work) await rm(work, { recursive: true, force: true });
    }, 120_000);

    test("preview classifies local images without changing the inventory", async () => {
        const args = ["image", "ls", "--all", "--quiet", "--no-trunc"];
        const before = (await dockerOk(args)).trim().split("\n").sort();
        const view = await createMaintenance().preview();
        expect(view.note).toBeNull();
        const images = view.preview!.images;
        const old = images.images.find((entry) => entry.references.includes(`${PREFIX}-old:1`));
        // The image config date is backdated, so Docker's listing reports it as
        // old and the classifier makes it Reclaimable on either image store.
        expect(old?.state).toBe("reclaimable");
        const used = images.images.find((entry) => entry.references.includes(`${PREFIX}-ref:1`));
        expect(used?.state).toBe("used");
        expect((await dockerOk(args)).trim().split("\n").sort()).toEqual(before);
    });

    test("build cache pruning leaves images and containers alone", async () => {
        await prune();
        expect(await imageExists(`${PREFIX}-old:1`)).toBe(true);
        expect(await imageExists(`${PREFIX}-ref:1`)).toBe(true);
        expect((await docker(["ps", "-a", "--filter", `name=${PREFIX}-stopped`, "--format", "{{.Names}}"])).stdout).toContain(
            `${PREFIX}-stopped`,
        );
    });

    test("explicit removal removes only the selected old unreferenced image", async () => {
        const id = (await dockerOk(["image", "inspect", "-f", "{{.Id}}", `${PREFIX}-old:1`])).trim();
        const maintenance = await removeImages([id]);
        const item = maintenance.lastImageRemoval()!.items[0]!;
        expect(item.outcome).toBe("removed");
        expect(await imageExists(`${PREFIX}-old:1`)).toBe(false);
        // The tagged image rebuilt above and the fresh image are never selected.
        expect(await imageExists(`${PREFIX}-dangl:1`)).toBe(true);
        expect(await imageExists(`${PREFIX}-new:1`)).toBe(true);
    });

    test("declared and rollback-tagged images stay protected through the real Docker provider", async () => {
        const runner = createDockerRunner({ timeoutMs: 120_000 });
        const provider = createComposeProvider({ runner });
        const maintenance = createMaintenance(provider, stacksRoot);
        const preview = await maintenance.preview();
        expect(preview.note).toBeNull();
        const desiredId = (await dockerOk(["image", "inspect", "-f", "{{.Id}}", desiredTag])).trim();
        const protectedId = (await dockerOk(["image", "inspect", "-f", "{{.Id}}", protectedTag])).trim();
        const desiredEntry = preview.preview!.images.images.find((entry) => entry.id === desiredId);
        const protectedEntry = preview.preview!.images.images.find((entry) => entry.id === protectedId);
        expect(desiredEntry?.state).toBe("desired");
        expect(protectedEntry?.state).toBe("protected");

        maintenance.startImageRemoval([desiredId, protectedId]);
        const deadline = Date.now() + 240_000;
        while (maintenance.lastImageRemoval()?.status === "running") {
            if (Date.now() > deadline) throw new Error("image removal did not finish");
            await Bun.sleep(100);
        }
        const view = maintenance.lastImageRemoval()!;
        expect(view.status).toBe("succeeded");
        expect(view.items.map((item) => item.outcome)).toEqual(["skipped", "skipped"]);
        expect((await docker(["image", "inspect", desiredId])).code).toBe(0);
        expect((await docker(["image", "inspect", protectedId])).code).toBe(0);
    });

    test("removing a child leaves its untagged parent image in place (classic image store)", async () => {
        // The containerd store has no untagged parent-image record to preserve;
        // the unit suite asserts that every removal passes --no-prune.
        if (containerdStore) return;
        expect(parentId).toMatch(/^sha256:[0-9a-f]{64}$/);
        const childId = (await dockerOk(["image", "inspect", "-f", "{{.Id}}", childTag])).trim();
        const tags = JSON.parse((await dockerOk(["image", "inspect", "-f", "{{json .RepoTags}}", parentId])).trim()) as string[] | null;
        expect(tags === null || tags.length === 0).toBe(true);

        const maintenance = createStubRemovalMaintenance(childId);
        maintenance.startImageRemoval([childId]);
        const deadline = Date.now() + 240_000;
        while (maintenance.lastImageRemoval()?.status === "running") {
            if (Date.now() > deadline) throw new Error("image removal did not finish");
            await Bun.sleep(100);
        }
        const view = maintenance.lastImageRemoval()!;
        expect(view.status).toBe("succeeded");
        expect(view.items[0]!.outcome).toBe("removed");
        expect((await docker(["image", "inspect", childId])).code).not.toBe(0);
        expect((await docker(["image", "inspect", parentId])).code).toBe(0);
    });

    test("volume preview and removal use the real inventory and leave in-use volumes intact", async () => {
        const free = `${PREFIX}-free-vol`;
        const used = `${PREFIX}-used-vol`;
        const user = `${PREFIX}-volume-user`;
        await dockerOk(["volume", "create", free]);
        await dockerOk(["volume", "create", used]);
        volumes.push(free, used);
        await dockerOk(["run", "-d", "--name", user, "-v", `${used}:/v`, "alpine:3.20", "sleep", "120"]);
        containers.push(user);

        const preview = await createMaintenance().preview();
        expect(preview.note).toBeNull();
        const entries = preview.preview!.volumes.volumes;
        expect(entries.find((entry) => entry.name === free)).toMatchObject({ state: "unused", removable: true });
        expect(entries.find((entry) => entry.name === used)).toMatchObject({ state: "used", removable: false });

        const skipped = await removeVolumes([used]);
        expect(skipped.lastVolumeRemoval()!.items[0]!.outcome).toBe("skipped");
        expect((await docker(["volume", "inspect", used])).code).toBe(0);

        const removed = await removeVolumes([free]);
        expect(removed.lastVolumeRemoval()!.items[0]!.outcome).toBe("removed");
        expect((await docker(["volume", "inspect", free])).code).not.toBe(0);
        expect((await docker(["volume", "inspect", used])).code).toBe(0);
    });

    test("a referenced image is skipped, and containers, volumes and remaining images stay intact", async () => {
        const refId = (await dockerOk(["image", "inspect", "-f", "{{.Id}}", `${PREFIX}-ref:1`])).trim();
        const maintenance = await removeImages([refId]);
        expect(maintenance.lastImageRemoval()!.items[0]!.outcome).toBe("skipped");
        expect(await imageExists(`${PREFIX}-ref:1`)).toBe(true);

        const stopped = (await dockerOk(["inspect", "-f", "{{.State.Status}}", `${PREFIX}-stopped`])).trim();
        expect(stopped).toBe("exited");
        const running = (await dockerOk(["inspect", "-f", "{{.State.Status}}", `${PREFIX}-running`])).trim();
        expect(running).toBe("running");
        const volume = (await dockerOk(["volume", "inspect", "-f", "{{.Name}}", `${PREFIX}-vol`])).trim();
        expect(volume).toBe(`${PREFIX}-vol`);
        const kept = (await dockerOk(["run", "--rm", "-v", `${PREFIX}-vol:/v`, "alpine:3.20", "cat", "/v/file"])).trim();
        expect(kept).toBe("keep");
    });
});
