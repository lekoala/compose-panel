import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createComposeProvider, type ComposeProvider } from "../src/compose-provider.ts";
import { createContainerInspector, type ContainerInspector } from "../src/containers.ts";
import { createDockerRunner, type DockerRunner } from "../src/docker.ts";
import { runDigestDeploy } from "../src/digest-deploy-run.ts";
import { readDigestDeployProtectedImageIds, readDigestDeployState } from "../src/digest-deploy-state.ts";
import { resolveProjectContext } from "../src/status.ts";

// Opt-in, DISPOSABLE-daemon integration check for manual digest deployment
// (ADR 0065). It pushes fixture images to a registry inside the lab daemon,
// creates real Compose containers and removes them afterwards. Never run it on
// a host or production daemon. Use scripts/docker-lab/run.sh, which sets
// COMPOSE_PANEL_TEST_DOCKER_LAB=1 and DOCKER_HOST=unix:///<lab>/docker.sock.
const LAB_LABEL = "compose-panel-lab=1";
const enabled = process.platform === "linux" && process.env.COMPOSE_PANEL_TEST_DOCKER_LAB === "1";
const REPO = "localhost:5030/cp-digest-app";
const REGISTRY = "cp-digest-lab-registry";

interface Run {
    code: number;
    stdout: string;
    stderr: string;
}

async function docker(args: string[], timeoutMs = 60_000): Promise<Run> {
    const proc = Bun.spawn(["docker", ...args], { stdout: "pipe", stderr: "pipe", stdin: "ignore", timeout: timeoutMs });
    const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    return { code, stdout, stderr };
}

async function dockerOk(args: string[], timeoutMs?: number): Promise<string> {
    const result = await docker(args, timeoutMs);
    if (result.code !== 0) throw new Error(`docker ${args.join(" ")} failed (${result.code}): ${result.stderr.trim()}`);
    return result.stdout;
}

async function assertLabDaemon(): Promise<void> {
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
    if ((await dockerOk(["ps", "-aq"])).trim() !== "") throw new Error("The lab daemon must start without containers; refusing.");
}

async function waitFor(check: () => boolean | Promise<boolean>, timeoutMs: number, what: string): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (await check()) return;
        await Bun.sleep(100);
    }
    throw new Error(`Timed out after ${timeoutMs} ms waiting for ${what}.`);
}

describe.skipIf(!enabled)("manual digest deployment on a disposable lab daemon", () => {
    let base: string;
    let provider: ComposeProvider;
    let inspector: ContainerInspector;
    const runner: DockerRunner = createDockerRunner();
    const versions = new Map<string, { reference: string; digest: string; imageId: string }>();

    async function pushVersion(tag: string, marker: string): Promise<{ reference: string; digest: string; imageId: string }> {
        const imageDir = join(base, `image-${tag}`);
        await mkdir(imageDir, { recursive: true });
        await writeFile(join(imageDir, "marker"), marker, "utf8");
        const command = tag === "v3" ? `rm -f /marker; trap 'exit 0' TERM; sleep 3600 & wait` : `trap 'exit 0' TERM; sleep 3600 & wait`;
        await writeFile(join(imageDir, "Dockerfile"), `FROM alpine:3.20\nCOPY marker /marker\nCMD ["sh", "-c", "${command}"]\n`, "utf8");
        const tagged = `${REPO}:${tag}`;
        await dockerOk(["build", "-q", "-t", tagged, imageDir], 180_000);
        await waitFor(async () => (await docker(["push", "-q", tagged])).code === 0, 60_000, `the lab registry to accept ${tag}`);
        const digests = JSON.parse(await dockerOk(["image", "inspect", "--format", "{{json .RepoDigests}}", tagged])) as string[];
        const reference = digests.find((entry) => entry.startsWith(`${REPO}@`));
        if (!reference) throw new Error(`No registry digest recorded for ${tag}.`);
        const digest = reference.split("@")[1]!;
        const imageId = (await dockerOk(["image", "inspect", "--format", "{{.Id}}", tagged])).trim();
        const value = { reference, digest, imageId };
        versions.set(tag, value);
        return value;
    }

    async function removeLocalImage(tag: string): Promise<void> {
        const version = versions.get(tag);
        if (!version) return;
        await docker(["rmi", "-f", version.imageId], 60_000);
    }

    async function writeStack(name: string, project: string, digest: string, sideUsesDigest = false) {
        const root = join(base, "stacks");
        const dir = join(root, name);
        await mkdir(dir, { recursive: true });
        const compose = join(dir, "compose.yaml");
        const env = join(dir, ".env");
        await writeFile(env, `# operator comment\nAPP_DIGEST=${digest} # current\n`, "utf8");
        const side = sideUsesDigest
            ? `  side:\n    image: alpine:3.20\n    command: ["sh", "-c", "sleep 3600"]\n    environment:\n      COPY_OF_DIGEST: "\${APP_DIGEST}"\n`
            : `  side:\n    image: alpine:3.20\n    command: ["sh", "-c", "sleep 3600"]\n`;
        await writeFile(
            compose,
            `services:\n  app:\n    image: ${REPO}@\${APP_DIGEST}\n    healthcheck:\n      test: ["CMD-SHELL", "test -f /marker"]\n      interval: 1s\n      timeout: 1s\n      retries: 2\n      start_period: 0s\n    labels:\n      panel.deploy.enabled: "true"\n      panel.deploy.repository: "${REPO}"\n      panel.deploy.digest-env: "APP_DIGEST"\n${side}`,
            "utf8",
        );
        return { root, dir, compose, env, project };
    }

    function composeArgs(stack: { dir: string; compose: string; env: string; project: string }, args: string[]): string[] {
        return ["compose", "-p", stack.project, "--project-directory", stack.dir, "--env-file", stack.env, "-f", stack.compose, ...args];
    }

    async function composeOk(stack: { dir: string; compose: string; env: string; project: string }, args: string[]): Promise<string> {
        const result = await docker(composeArgs(stack, args), 180_000);
        if (result.code !== 0) throw new Error(`compose ${args.join(" ")} failed: ${result.stderr.trim()}`);
        return result.stdout;
    }

    async function down(stack: { dir: string; compose: string; env: string; project: string }): Promise<void> {
        await docker(composeArgs(stack, ["down", "-v", "--remove-orphans"]), 120_000);
    }

    beforeAll(async () => {
        await assertLabDaemon();
        base = await mkdtemp(join(tmpdir(), "cp-digest-deploy-lab-"));
        provider = createComposeProvider({ runner });
        inspector = createContainerInspector({ runner });
        await dockerOk(["run", "-d", "--name", REGISTRY, "-p", "5030:5000", "registry:2"], 180_000);
        await pushVersion("v1", "one");
        await pushVersion("v2", "two");
        await pushVersion("v3", "three");
        await removeLocalImage("v2");
        await removeLocalImage("v3");
    }, 420_000);

    afterAll(async () => {
        for (const project of ["digest-demo", "digest-refused"]) {
            const dir = join(base, "stacks", project === "digest-demo" ? "demo" : "refused");
            await docker(
                ["compose", "-p", project, "--project-directory", dir, "-f", join(dir, "compose.yaml"), "down", "-v", "--remove-orphans"],
                120_000,
            );
        }
        await docker(["rm", "-f", REGISTRY], 60_000);
        for (const version of versions.values()) await docker(["rmi", "-f", version.imageId], 60_000);
        await rm(base, { recursive: true, force: true });
    }, 180_000);

    test("deploys the exact digest, updates only .env, recreates one service and protects recovery", async () => {
        const v1 = versions.get("v1")!;
        const v2 = versions.get("v2")!;
        const stack = await writeStack("demo", "digest-demo", v1.digest);
        try {
            await composeOk(stack, ["up", "-d"]);
            const sideBefore = (await composeOk(stack, ["ps", "-q", "side"])).trim();
            expect(sideBefore).not.toBe("");
            const outcome = await runDigestDeploy({
                root: stack.root,
                stack: "demo",
                service: "app",
                digest: v2.digest,
                maxBytes: 1024 * 1024,
                commandTimeoutMs: 120_000,
                resolveContext: () => resolveProjectContext(stack.root, "demo", provider),
                provider,
                inspector,
                onOutput: () => {},
            });
            expect("code" in outcome && outcome.code).toBe(0);
            expect(await readFile(stack.env, "utf8")).toBe(`# operator comment\nAPP_DIGEST=${v2.digest} # current\n`);

            const ids = (await composeOk(stack, ["ps", "-q", "app"])).trim().split(/\s+/).filter(Boolean);
            expect(ids.length).toBe(1);
            const runningImage = (await dockerOk(["inspect", "--format", "{{.Image}}", ids[0]!])).trim();
            expect(runningImage).toBe(v2.imageId);
            const resolved = JSON.parse(await composeOk(stack, ["config", "--format", "json"])) as { services: { app: { image: string } } };
            expect(resolved.services.app.image).toBe(v2.reference);
            expect((await composeOk(stack, ["ps", "-q", "side"])).trim()).toBe(sideBefore);

            const state = await readDigestDeployState(stack.root, "demo", "app");
            expect(state.kind).toBe("ok");
            if (state.kind === "ok") {
                expect(state.state.outcome).toBe("healthy");
                expect(state.state.recoveryDigest).toBe(v1.digest);
                expect(state.state.recoveryImageId).toBe(v1.imageId);
                expect(state.state.targetImageId).toBe(v2.imageId);
                expect(state.state.previousDesiredDigest).toBe(v1.digest);
            }
            const protection = await readDigestDeployProtectedImageIds(stack.root);
            expect(protection.complete).toBe(true);
            expect(protection.ids.has(v1.imageId)).toBe(true);

            // Deploy artifact C, whose real container fails its Docker healthcheck.
            // Desired state may advance, but the verified recovery point must not.
            const v3 = versions.get("v3")!;
            const failed = await runDigestDeploy({
                root: stack.root,
                stack: "demo",
                service: "app",
                digest: v3.digest,
                maxBytes: 1024 * 1024,
                commandTimeoutMs: 120_000,
                resolveContext: () => resolveProjectContext(stack.root, "demo", provider),
                provider,
                inspector,
                onOutput: () => {},
            });
            expect("code" in failed && failed.code !== 0).toBe(true);
            expect(await readFile(stack.env, "utf8")).toBe(`# operator comment\nAPP_DIGEST=${v3.digest} # current\n`);
            expect((await composeOk(stack, ["ps", "-q", "side"])).trim()).toBe(sideBefore);
            const failedState = await readDigestDeployState(stack.root, "demo", "app");
            expect(failedState.kind).toBe("ok");
            if (failedState.kind === "ok") {
                expect(failedState.state.outcome).toBe("unhealthy");
                expect(failedState.state.requestedDigest).toBe(v3.digest);
                expect(failedState.state.recoveryDigest).toBe(v2.digest);
                expect(failedState.state.recoveryImageId).toBe(v2.imageId);
                expect(failedState.state.targetImageId).toBe(v3.imageId);
            }

            // Rollback is the same explicit operation with the protected digest.
            // Stop the registry first: the exact artifact already resolved
            // locally must be enough, with no mutable-tag substitute.
            await dockerOk(["stop", REGISTRY], 60_000);
            const rollbackOutput: string[] = [];
            const rollback = await runDigestDeploy({
                root: stack.root,
                stack: "demo",
                service: "app",
                digest: v2.digest,
                maxBytes: 1024 * 1024,
                commandTimeoutMs: 120_000,
                resolveContext: () => resolveProjectContext(stack.root, "demo", provider),
                provider,
                inspector,
                onOutput: (chunk) => rollbackOutput.push(chunk),
            });
            expect("code" in rollback && rollback.code).toBe(0);
            expect(rollbackOutput.join("")).toContain("Using locally available exact artifact");
            expect(await readFile(stack.env, "utf8")).toBe(`# operator comment\nAPP_DIGEST=${v2.digest} # current\n`);
            const rollbackIds = (await composeOk(stack, ["ps", "-q", "app"])).trim().split(/\s+/).filter(Boolean);
            expect(rollbackIds.length).toBe(1);
            expect((await dockerOk(["inspect", "--format", "{{.Image}}", rollbackIds[0]!])).trim()).toBe(v2.imageId);
            expect((await composeOk(stack, ["ps", "-q", "side"])).trim()).toBe(sideBefore);
            const rollbackState = await readDigestDeployState(stack.root, "demo", "app");
            expect(rollbackState.kind).toBe("ok");
            if (rollbackState.kind === "ok") {
                expect(rollbackState.state.outcome).toBe("healthy");
                expect(rollbackState.state.recoveryDigest).toBe(v2.digest);
                expect(rollbackState.state.recoveryImageId).toBe(v2.imageId);
            }
        } finally {
            await down(stack);
        }
    }, 240_000);

    test("refuses a promotion that changes another service before any pull", async () => {
        const v1 = versions.get("v1")!;
        const v3 = versions.get("v3")!;
        const stack = await writeStack("refused", "digest-refused", v1.digest, true);
        try {
            await composeOk(stack, ["up", "-d", "app"]);
            let pulls = 0;
            const countingProvider = new Proxy(provider, {
                get(target, property, receiver) {
                    if (property === "pullImageExact") {
                        return (input: Parameters<ComposeProvider["pullImageExact"]>[0]) => {
                            pulls += 1;
                            return target.pullImageExact(input);
                        };
                    }
                    return Reflect.get(target, property, receiver);
                },
            });
            const outcome = await runDigestDeploy({
                root: stack.root,
                stack: "refused",
                service: "app",
                digest: v3.digest,
                maxBytes: 1024 * 1024,
                commandTimeoutMs: 120_000,
                resolveContext: () => resolveProjectContext(stack.root, "refused", countingProvider),
                provider: countingProvider,
                inspector,
                onOutput: () => {},
            });
            expect("refused" in outcome).toBe(true);
            expect(await readFile(stack.env, "utf8")).toContain(`APP_DIGEST=${v1.digest}`);
            expect(pulls).toBe(0);
        } finally {
            await down(stack);
        }
    }, 180_000);
});
