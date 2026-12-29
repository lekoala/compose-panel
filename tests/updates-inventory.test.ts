import { describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { CommandResult } from "../src/docker.ts";
import type { ComposeProvider, ServiceImageFact } from "../src/compose-provider.ts";
import { discoverUpdatesInventory, inventoryGroupFacts, inventoryGroupStatus } from "../src/features/updates/inventory.ts";

const ok = (stdout = ""): CommandResult => ({ code: 0, stdout, stderr: "", timedOut: false, truncated: false });
const sha = (letter: string) => `sha256:${letter.repeat(64)}`;

interface FixtureService {
    stack: string;
    service: string;
    image: string | null;
    build?: boolean;
    runningImageId?: string | null;
    /** What `compose ps` reports; defaults to the effective image. */
    runningImage?: string | null;
    /** What container inspect proves the container was created with. */
    createdImage?: string | null;
    state?: string;
}

async function withStacks(stacks: string[], run: (root: string) => Promise<void>): Promise<void> {
    const root = await mkdtemp(join(tmpdir(), "compose-panel-inventory-"));
    try {
        for (const stack of stacks) {
            const dir = join(root, stack);
            await mkdir(dir, { recursive: true });
            await writeFile(join(dir, "compose.yaml"), "services: {}\n");
        }
        await run(root);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
}

function providerFor(root: string, services: FixtureService[], options: { invalid?: string[] } = {}): ComposeProvider {
    const byStack = new Map<string, FixtureService[]>();
    for (const service of services) {
        const list = byStack.get(service.stack) ?? [];
        list.push(service);
        byStack.set(service.stack, list);
    }
    const stacks = [...byStack.keys()];
    return {
        listProjects: async () =>
            ok(
                JSON.stringify(
                    stacks.map((stack) => ({
                        Name: stack,
                        Status: "running(1)",
                        ConfigFiles: join(root, stack, "compose.yaml"),
                    })),
                ),
            ),
        projectName: async (input: { cwd: string }) => basename(input.cwd),
        serviceImageFacts: async (input: { cwd: string }) => {
            const stack = input.cwd.slice(root.length + 1);
            if (options.invalid?.includes(stack)) return null;
            return new Map(
                (byStack.get(stack) ?? []).map((service): [string, ServiceImageFact] => [
                    service.service,
                    { image: service.image, build: service.build === true },
                ]),
            );
        },
        projectServices: async (input: { project: string }) =>
            ok(
                (byStack.get(input.project) ?? [])
                    .filter((service) => service.runningImageId !== null)
                    .map((service) =>
                        JSON.stringify({
                            Service: service.service,
                            Name: `${input.project}-${service.service}-1`,
                            Image: service.runningImage === undefined ? service.image : service.runningImage,
                            State: service.state ?? "running",
                        }),
                    )
                    .join("\n"),
            ),
        projectImages: async (input: { project: string }) =>
            ok(
                JSON.stringify(
                    (byStack.get(input.project) ?? [])
                        .filter((service) => service.runningImageId)
                        .map((service) => ({ ContainerName: `${input.project}-${service.service}-1`, ID: service.runningImageId })),
                ),
            ),
        inspectContainers: async (names: string[]) =>
            ok(
                JSON.stringify(
                    services
                        .filter((service) => service.createdImage && names.includes(`${service.stack}-${service.service}-1`))
                        .map((service) => ({
                            Name: `${service.stack}-${service.service}-1`,
                            Image: service.runningImageId,
                            Config: { Image: service.createdImage },
                        })),
                ),
            ),
        inspectImages: async () =>
            ok(
                JSON.stringify([
                    {
                        Id: sha("a"),
                        RepoTags: ["nginx:latest", "app:1", "registry.example/app:1"],
                        RepoDigests: [],
                        Descriptor: { digest: sha("b"), mediaType: "application/vnd.oci.image.index.v1+json" },
                    },
                ]),
            ),
    } as unknown as ComposeProvider;
}

describe("cross-stack update inventory discovery", () => {
    test("deduplicates equivalent Docker Hub spellings across stacks without merging deployment facts", async () => {
        await withStacks(["alpha", "beta"], async (root) => {
            const provider = providerFor(root, [
                { stack: "alpha", service: "web", image: "nginx", runningImageId: sha("a") },
                { stack: "beta", service: "web", image: "docker.io/library/nginx:latest", runningImageId: sha("0") },
            ]);
            const inventory = await discoverUpdatesInventory(root, provider);
            expect(inventory.groups).toHaveLength(1);
            const group = inventory.groups[0]!;
            expect(group.reference).toBe("nginx:latest");
            expect(group.uses).toHaveLength(2);
            expect(group.uses.map((use) => `${use.stack}/${use.service}`).sort()).toEqual(["alpha/web", "beta/web"]);
            expect(group.uses.find((use) => use.stack === "alpha")?.deployment).toBe("up-to-date");
            expect(group.uses.find((use) => use.stack === "beta")?.deployment).toBe("update-ready");
            expect(inventoryGroupStatus(group)).toBe("unchecked");
        });
    });

    test("keeps distinct tags and registries separate", async () => {
        await withStacks(["alpha"], async (root) => {
            const provider = providerFor(root, [
                { stack: "alpha", service: "one", image: "nginx:1", runningImageId: sha("a") },
                { stack: "alpha", service: "two", image: "nginx:2", runningImageId: sha("a") },
                { stack: "alpha", service: "three", image: "registry.example/nginx:1", runningImageId: sha("a") },
            ]);
            const inventory = await discoverUpdatesInventory(root, provider);
            expect(inventory.groups.map((group) => group.reference)).toEqual(["nginx:1", "nginx:2", "registry.example/nginx:1"]);
        });
    });

    test("compose reads fail closed on remote OCI includes instead of fetching them", async () => {
        await withStacks(["alpha"], async (root) => {
            const base = providerFor(root, [{ stack: "alpha", service: "web", image: "app:1", runningImageId: sha("a") }]);
            const disabled: string[] = [];
            const provider = {
                ...base,
                serviceImageFacts: async (input: Parameters<ComposeProvider["serviceImageFacts"]>[0]) => {
                    if (input.disableOciRemote) disabled.push("config");
                    return base.serviceImageFacts(input);
                },
                projectServices: async (input: Parameters<ComposeProvider["projectServices"]>[0]) => {
                    expect(input.activeOnly).toBe(true);
                    if (input.disableOciRemote) disabled.push("ps");
                    return base.projectServices(input);
                },
                projectImages: async (input: Parameters<ComposeProvider["projectImages"]>[0]) => {
                    if (input.disableOciRemote) disabled.push("images");
                    return base.projectImages(input);
                },
            } as ComposeProvider;
            await discoverUpdatesInventory(root, provider);
            expect(disabled).toEqual(["config", "ps", "images"]);
        });
    });

    test("reports digest-pinned, built and image-less services as not tracked without remote eligibility", async () => {
        await withStacks(["alpha"], async (root) => {
            const provider = providerFor(root, [
                { stack: "alpha", service: "pinned", image: `app@${sha("9")}`, runningImageId: sha("a") },
                { stack: "alpha", service: "built", image: "local/built:latest", build: true, runningImageId: sha("a") },
                { stack: "alpha", service: "missing", image: null, runningImageId: sha("a") },
                { stack: "alpha", service: "byid", image: sha("f"), runningImageId: sha("a") },
                { stack: "alpha", service: "bareid", image: "f".repeat(64), runningImageId: sha("a") },
            ]);
            const inventory = await discoverUpdatesInventory(root, provider);
            expect(inventory.groups).toEqual([]);
            expect(inventory.excluded.map((entry) => [entry.service, entry.reason])).toEqual([
                ["bareid", "image-id"],
                ["built", "build"],
                ["byid", "image-id"],
                ["missing", "no-image"],
                ["pinned", "digest-pinned"],
            ]);
        });
    });

    test("mixed replicas are compared individually instead of keeping only the last row", async () => {
        await withStacks(["alpha"], async (root) => {
            const base = providerFor(root, [{ stack: "alpha", service: "web", image: "app:1", runningImageId: sha("a") }]);
            const rows = (references: [string, string]) =>
                references
                    .map((reference, index) =>
                        JSON.stringify({ Service: "web", Name: `alpha-web-${index + 1}`, Image: reference, State: "running" }),
                    )
                    .join("\n");
            const images = [
                { ContainerName: "alpha-web-1", ID: sha("0") },
                { ContainerName: "alpha-web-2", ID: sha("a") },
            ];
            const providerWith = (references: [string, string]) =>
                ({
                    ...base,
                    projectServices: async () => ok(rows(references)),
                    projectImages: async () => ok(JSON.stringify(images)),
                }) as ComposeProvider;

            const mixed = await discoverUpdatesInventory(root, providerWith(["app:1", "app:1"]));
            expect(mixed.groups[0]!.uses[0]).toMatchObject({ deployment: "update-ready", runningImageIds: [sha("0"), sha("a")] });

            const unproven = await discoverUpdatesInventory(root, providerWith(["app:1", "app:2"]));
            expect(unproven.groups[0]!.uses[0]).toMatchObject({ deployment: "unknown", runningImageIds: [sha("0"), sha("a")] });
        });
    });

    test("a stopped container is not treated as the currently running image", async () => {
        await withStacks(["alpha"], async (root) => {
            const provider = providerFor(root, [
                { stack: "alpha", service: "web", image: "nginx", runningImageId: sha("0"), state: "exited" },
            ]);
            const inventory = await discoverUpdatesInventory(root, provider);
            expect(inventory.groups[0]?.uses[0]?.deployment).toBe("not-running");
        });
    });

    test("a container running another reference is unknown rather than falsely update-ready", async () => {
        await withStacks(["alpha"], async (root) => {
            const provider = providerFor(root, [
                {
                    stack: "alpha",
                    service: "web",
                    image: "app:1",
                    runningImage: "nginx:latest",
                    runningImageId: sha("0"),
                },
            ]);
            const inventory = await discoverUpdatesInventory(root, provider);
            expect(inventory.groups[0]?.reference).toBe("app:1");
            expect(inventory.groups[0]?.uses[0]?.deployment).toBe("unknown");
        });
    });

    test("a bare running image ID recovers its creation reference before comparing image IDs", async () => {
        await withStacks(["alpha"], async (root) => {
            const provider = providerFor(root, [
                {
                    stack: "alpha",
                    service: "web",
                    image: "app:1",
                    runningImage: sha("0"),
                    createdImage: "app:1",
                    runningImageId: sha("0"),
                },
            ]);
            const inventory = await discoverUpdatesInventory(root, provider);
            expect(inventory.groups[0]?.uses[0]?.deployment).toBe("update-ready");
        });
    });

    test("a failed remote comparison does not erase an independently proven update-ready fact", () => {
        const facts = inventoryGroupFacts({
            key: "app:1",
            reference: "app:1",
            uses: [
                {
                    stack: "alpha",
                    service: "web",
                    reference: "app:1",
                    project: "alpha",
                    runningImageIds: [sha("0")],
                    deployment: "update-ready",
                },
            ],
            localImageId: sha("a"),
            localDigest: { kind: "digest", reference: "app:1", digest: sha("b") },
            withinCheckLimit: true,
            verdict: { kind: "unknown", reason: "rate-limited" },
        });
        expect(facts.updateReady).toBe(true);
        expect(facts.unknown).toBe(true);
        expect(facts.upToDate).toBe(false);
    });

    test("references beyond the documented limit stay inventory entries but deliberately unchecked", async () => {
        await withStacks(["alpha"], async (root) => {
            const provider = providerFor(root, [
                { stack: "alpha", service: "one", image: "app:1", runningImageId: sha("a") },
                { stack: "alpha", service: "two", image: "app:2", runningImageId: sha("a") },
            ]);
            const inventory = await discoverUpdatesInventory(root, provider, { maxReferences: 1 });
            expect(inventory.totalReferences).toBe(2);
            expect(inventory.omittedReferences).toBe(1);
            expect(inventory.groups.map((group) => group.withinCheckLimit)).toEqual([true, false]);
            expect(inventory.groups[1]?.localDigest).toBeNull();
            expect(inventory.groups[1]?.verdict).toBeNull();
        });
    });

    test("an empty inventory is honest and a managed-site manifest does not exclude the stack", async () => {
        await withStacks(["empty", "site"], async (root) => {
            await writeFile(
                join(root, "site", "compose-panel-site.json"),
                JSON.stringify({
                    version: 1,
                    siteId: "site",
                    owner: "opt-in",
                    project: "site",
                    services: { gateway: "web", runtime: "php" },
                    publicRoot: "public",
                    runtime: { profile: "php-front-controller" },
                    deploy: { kind: "bind-mount", git: { url: "https://github.com/acme/shop.git", ref: "refs/heads/main" } },
                }),
            );
            const provider = providerFor(root, [{ stack: "site", service: "web", image: "app:1", runningImageId: sha("a") }]);
            const inventory = await discoverUpdatesInventory(root, provider);
            expect(inventory.groups.map((group) => group.uses[0]?.stack)).toEqual(["site"]);
            expect(inventory.totalServices).toBe(1);
        });
    });

    test("ambiguous project identity and unavailable Docker are skipped with safe distinct reasons", async () => {
        await withStacks(["ambiguous", "down"], async (root) => {
            const base = providerFor(root, [{ stack: "ambiguous", service: "web", image: "app:1", runningImageId: sha("a") }]);
            const ambiguousProvider = {
                ...base,
                listProjects: async () =>
                    ok(
                        JSON.stringify([
                            { Name: "one", Status: "running(1)", ConfigFiles: join(root, "ambiguous", "compose.yaml") },
                            { Name: "two", Status: "running(1)", ConfigFiles: join(root, "ambiguous", "compose.yaml") },
                        ]),
                    ),
            } as ComposeProvider;
            const ambiguous = await discoverUpdatesInventory(root, ambiguousProvider);
            expect(ambiguous.skipped).toContainEqual({ stack: "ambiguous", reason: "ambiguous-project" });

            const unavailableProvider = {
                ...base,
                listProjects: async () => ({ ...ok(""), code: 1 }),
            } as ComposeProvider;
            const unavailable = await discoverUpdatesInventory(root, unavailableProvider);
            expect(unavailable.skipped).toContainEqual({ stack: "ambiguous", reason: "docker-unavailable" });
        });
    });

    test("one project-list snapshot bounds representative multi-stack discovery cost", async () => {
        const names = Array.from({ length: 25 }, (_, index) => `stack-${index + 1}`);
        await withStacks(names, async (root) => {
            const fixtures = names.flatMap((stack): FixtureService[] => [
                { stack, service: "web", image: "app:1", runningImageId: sha("a") },
                { stack, service: "worker", image: "app:2", runningImageId: sha("a") },
            ]);
            const base = providerFor(root, fixtures);
            const counts = { projects: 0, facts: 0, ps: 0, images: 0, inspect: 0 };
            const provider = {
                ...base,
                listProjects: async (options?: { timeoutMs?: number }) => {
                    counts.projects += 1;
                    return base.listProjects(options);
                },
                serviceImageFacts: async (input: Parameters<ComposeProvider["serviceImageFacts"]>[0]) => {
                    counts.facts += 1;
                    return base.serviceImageFacts(input);
                },
                projectServices: async (input: Parameters<ComposeProvider["projectServices"]>[0]) => {
                    counts.ps += 1;
                    return base.projectServices(input);
                },
                projectImages: async (input: Parameters<ComposeProvider["projectImages"]>[0]) => {
                    counts.images += 1;
                    return base.projectImages(input);
                },
                inspectImages: async (refs: string[], options?: { timeoutMs?: number }) => {
                    counts.inspect += 1;
                    return base.inspectImages(refs, options);
                },
            } as ComposeProvider;
            const started = performance.now();
            const inventory = await discoverUpdatesInventory(root, provider);
            const elapsed = performance.now() - started;
            expect(inventory.totalStacks).toBe(25);
            expect(inventory.totalServices).toBe(50);
            expect(counts).toEqual({ projects: 1, facts: 25, ps: 25, images: 25, inspect: 1 });
            expect(elapsed).toBeLessThan(1_000);
        });
    });

    test("creation identity resolution still refreshes the shared project snapshot", async () => {
        await withStacks(["alpha", "beta"], async (root) => {
            const base = providerFor(root, [
                { stack: "alpha", service: "web", image: "app:1", runningImageId: null },
                { stack: "beta", service: "web", image: "app:1", runningImageId: null },
            ]);
            let projectLists = 0;
            const provider = {
                ...base,
                listProjects: async () => {
                    projectLists += 1;
                    return ok("[]");
                },
            } as ComposeProvider;
            const inventory = await discoverUpdatesInventory(root, provider);
            expect(inventory.skipped).toEqual([]);
            expect(inventory.groups[0]?.uses.map((use) => use.deployment)).toEqual(["not-deployed", "not-deployed"]);
            expect(projectLists).toBe(3);
        });
    });

    test("one deadline bounds discovery instead of multiplying timeouts by stack count", async () => {
        await withStacks(["one", "two"], async (root) => {
            const base = providerFor(root, [
                { stack: "one", service: "web", image: "app:1", runningImageId: sha("a") },
                { stack: "two", service: "web", image: "app:1", runningImageId: sha("a") },
            ]);
            let time = 0;
            const timeouts: (number | undefined)[] = [];
            const provider = {
                ...base,
                listProjects: async (options?: { timeoutMs?: number }) => {
                    timeouts.push(options?.timeoutMs);
                    time = 101;
                    return await base.listProjects(options);
                },
            } as ComposeProvider;
            const inventory = await discoverUpdatesInventory(root, provider, { deadlineMs: 100, now: () => time });
            expect(timeouts[0]).toBe(100);
            expect(inventory.skipped).toEqual([
                { stack: "one", reason: "discovery-timeout" },
                { stack: "two", reason: "discovery-timeout" },
            ]);
            expect(inventory.omittedStacks).toBe(2);
        });
    });

    test("one invalid stack is skipped and does not block another stack", async () => {
        await withStacks(["bad", "good"], async (root) => {
            const provider = providerFor(
                root,
                [
                    { stack: "bad", service: "web", image: "app:1", runningImageId: sha("a") },
                    { stack: "good", service: "web", image: "app:1", runningImageId: sha("a") },
                ],
                { invalid: ["bad"] },
            );
            const inventory = await discoverUpdatesInventory(root, provider);
            expect(inventory.skipped).toEqual([{ stack: "bad", reason: "invalid-compose" }]);
            expect(inventory.groups).toHaveLength(1);
            expect(inventory.groups[0]?.uses).toHaveLength(1);
            expect(inventory.groups[0]?.uses[0]?.stack).toBe("good");
        });
    });
});
