import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp, type App } from "../src/app.ts";
import type { AppConfig } from "../src/config.ts";
import { createActionRunner } from "../src/action-runner.ts";
import { createComposeProvider } from "../src/compose-provider.ts";
import { createDockerRunner, type CommandResult } from "../src/docker.ts";

// Opt-in end-to-end command-sequence test against a REAL but DISPOSABLE Docker
// Engine. It creates one Compose project, executes commands in its container,
// restarts the panel object and verifies recall without replay. It refuses any
// daemon without the lab engine label. Use scripts/docker-lab/run.sh.
const LAB_LABEL = "compose-panel-lab=1";
const enabled = process.env.COMPOSE_PANEL_TEST_DOCKER_LAB === "1";
const PROJECT = "cp-qa-commands";
const IMAGE = "alpine:3.20";
const PASSWORD = "temporary-lab-password";
const ORIGIN = "http://localhost";
const COMPOSE = `name: ${PROJECT}
services:
  app:
    image: ${IMAGE}
    command: ["sh", "-c", "trap 'exit 0' TERM; sleep 3600 & wait"]
`;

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

function setCookies(response: Response): string[] {
    const headers = response.headers as unknown as { getSetCookie?: () => string[] };
    if (typeof headers.getSetCookie === "function") return headers.getSetCookie();
    const single = response.headers.get("set-cookie");
    return single ? [single] : [];
}

function cookieValue(cookies: string[], name: string): string | null {
    for (const cookie of cookies) if (cookie.startsWith(`${name}=`)) return cookie.slice(name.length + 1).split(";")[0]!;
    return null;
}

async function login(app: App, passwordHash: string): Promise<string> {
    void passwordHash;
    const page = await app.fetch(new Request(`${ORIGIN}/login`));
    const csrfCookie = cookieValue(setCookies(page), "cp_csrf")!;
    const csrf = /name="csrf" value="([^"]+)"/.exec(await page.text())![1]!;
    const response = await app.fetch(
        new Request(`${ORIGIN}/login`, {
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded", origin: ORIGIN, cookie: `cp_csrf=${csrfCookie}` },
            body: new URLSearchParams({ csrf, user: "cplaboperator", password: PASSWORD }).toString(),
        }),
    );
    expect(response.status).toBe(303);
    return cookieValue(setCookies(response), "cp_session")!;
}

async function commandForm(app: App, session: string): Promise<{ csrf: string; container: string }> {
    const page = await app.fetch(new Request(`${ORIGIN}/stacks/demo/commands/app`, { headers: { cookie: `cp_session=${session}` } }));
    expect(page.status).toBe(200);
    const html = await page.text();
    return {
        csrf: /name="csrf" value="([^"]+)"/.exec(html)![1]!,
        container: /name="container" value="([0-9a-f]{64})"/.exec(html)![1]!,
    };
}

async function postCommands(
    app: App,
    session: string,
    form: { csrf: string; container: string },
    commands: string,
    remember: boolean,
): Promise<Response> {
    return app.fetch(
        new Request(`${ORIGIN}/stacks/demo/commands/app/execute`, {
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded", origin: ORIGIN, cookie: `cp_session=${session}` },
            body: new URLSearchParams({
                csrf: form.csrf,
                commands,
                container: form.container,
                ...(remember ? { remember: "1" } : {}),
            }).toString(),
        }),
    );
}

async function settle(app: App): Promise<void> {
    for (let index = 0; index < 200 && app.operations.activeCount() > 0; index += 1) await Bun.sleep(50);
    expect(app.operations.activeCount()).toBe(0);
}

function config(root: string, passwordHash: string): AppConfig {
    return {
        stacksDir: root,
        port: 5081,
        adminUser: "cplaboperator",
        adminPasswordHash: passwordHash,
        cookieSecure: false,
        proxyOrigins: [],
        allowLoopback: false,
        allowOpaqueOrigin: false,
        devMode: false,
        instanceName: "",
        sessionTtlMs: 3_600_000,
        sessionIdleMs: 3_600_000,
        loginRateLimit: { windowMs: 60_000, maxAttempts: 5, backoffMaxMs: 1 },
        audit: { enabled: false, dir: null, rotation: "day", retainFiles: 2, maxReadLines: 100, maxFileBytes: 100_000 },
        maxBodyBytes: 8192,
        maxEditBytes: 1024 * 1024,
        backupRetain: 2,
        dockerPath: "docker",
        composeEngine: "docker",
        databaseExplorerUrl: null,
        caddyEnabled: false,
        caddySocketPath: null,
        hostStacksPathAliases: [],
        timeZone: "",
        dockerTimeoutMs: 5000,
        dockerMaxBytes: 256 * 1024,
        insightsTimeoutMs: 10_000,
        diskUsageTimeoutMs: 30_000,
        diskUsageTtlMs: 300_000,
        operationTimeoutMs: 60_000,
        rolloutEnabled: false,
        rolloutTimeoutMs: 900_000,
        maintenanceTimeoutMs: 300_000,
        shutdownGraceMs: 5_000,
        sseHeartbeatMs: 15_000,
        sseTimeoutMs: 1_800_000,
        sseMaxSubscribers: 100,
        logTailLines: 20,
        logMaxBytes: 64 * 1024,
        logTimeoutMs: 60_000,
        toolboxMaxManifestBytes: 64 * 1024,
        toolboxMaxActions: 10,
        toolboxMaxTimeoutMs: 300_000,
        commandExecEnabled: true,
        commandHistoryEnabled: true,
        commandPerCommandTimeoutMs: 30_000,
        commandSequenceTimeoutMs: 120_000,
    };
}

describe.skipIf(!enabled)("service command execution on a disposable lab daemon", () => {
    let root = "";
    let composeFile = "";
    let passwordHash = "";
    let execCalls: string[][] = [];
    let app: App;

    beforeAll(async () => {
        await assertLabDaemon();
        root = await mkdtemp(join(tmpdir(), "compose-panel-commands-lab-"));
        await mkdir(join(root, "demo"), { recursive: true });
        composeFile = join(root, "demo", "compose.yaml");
        await writeFile(composeFile, COMPOSE);
        await docker(["compose", "-p", PROJECT, "-f", composeFile, "down", "-v"], 60_000);
        await dockerOk(["compose", "-p", PROJECT, "-f", composeFile, "up", "-d"], 180_000);
        passwordHash = await Bun.password.hash(PASSWORD);
    }, 240_000);

    afterAll(async () => {
        if (composeFile) await docker(["compose", "-p", PROJECT, "-f", composeFile, "down", "-v"], 60_000);
        if (root) await rm(root, { recursive: true, force: true });
    });

    async function panel(): Promise<App> {
        const base = createDockerRunner();
        execCalls = [];
        const runner = async (args: string[], options?: Parameters<typeof base>[1]): Promise<CommandResult> => {
            if (args[0] === "exec") execCalls.push(args);
            return base(args, options);
        };
        const provider = createComposeProvider({ runner });
        await provider.detect();
        return createApp({
            config: config(root, passwordHash),
            stacksRoot: root,
            runner,
            provider,
            actionRunner: createActionRunner({ runner }),
        });
    }

    test("runs one command and a successful sequence in the verified Compose container", async () => {
        app = await panel();
        const session = await login(app, passwordHash);
        const form = await commandForm(app, session);
        const single = await postCommands(app, session, form, "echo single", true);
        expect(single.status).toBe(303);
        await settle(app);
        expect(app.operations.forStack("demo")?.status).toBe("succeeded");

        const response = await postCommands(app, session, form, "echo first\necho second", true);
        expect(response.status).toBe(303);
        await settle(app);
        const operation = app.operations.forStack("demo")!;
        expect(operation.status).toBe("succeeded");
        const outputLines = operation.output.split("\n");
        expect(outputLines.indexOf("first")).toBeGreaterThanOrEqual(0);
        expect(outputLines.indexOf("first")).toBeLessThan(outputLines.indexOf("second"));
        const expectedId = (await dockerOk(["compose", "-p", PROJECT, "-f", composeFile, "ps", "--status", "running", "-q", "app"])).trim();
        const calls = execCalls.filter((args) => args[0] === "exec");
        expect(calls.every((args) => args[1] === expectedId)).toBe(true);
        const commands = calls.map((args) => args.slice(2));
        expect(commands).toEqual([
            ["echo", "single"],
            ["echo", "first"],
            ["echo", "second"],
        ]);
        const history = JSON.parse(await readFile(join(root, ".compose-panel", "commands", "history.json"), "utf8"));
        const entry = history.entries[0];
        expect(entry.overall).toBe("succeeded");
        expect(Object.keys(entry).sort()).toEqual([
            "commands",
            "createdAt",
            "id",
            "operationId",
            "overall",
            "project",
            "service",
            "stack",
            "steps",
            "updatedAt",
        ]);
        expect(entry.steps.every((step: object) => Object.keys(step).sort().join(",") === "exitCode,state")).toBe(true);
    }, 180_000);

    test("stops a real sequence at the first failing command", async () => {
        app = await panel();
        const session = await login(app, passwordHash);
        const form = await commandForm(app, session);
        await postCommands(app, session, form, "echo before-failure\nfalse\necho after-failure", true);
        await settle(app);
        const operation = app.operations.forStack("demo")!;
        expect(operation.status).toBe("failed");
        expect(operation.output).toContain("skipped");
        const commands = execCalls.filter((args) => args[0] === "exec").map((args) => args.slice(2));
        expect(commands).toEqual([["echo", "before-failure"], ["false"]]);
    }, 180_000);

    test("recalls persisted history after a panel restart without replaying it", async () => {
        app = await panel();
        const firstSession = await login(app, passwordHash);
        const form = await commandForm(app, firstSession);
        await postCommands(app, firstSession, form, "echo restart-proof", true);
        await settle(app);
        const beforeRestart = execCalls.length;

        const restarted = await panel();
        execCalls = [];
        const session = await login(restarted, passwordHash);
        const raw = JSON.parse(await readFile(join(root, ".compose-panel", "commands", "history.json"), "utf8"));
        const entry = raw.entries.find((item: { commands: string[][] }) => item.commands[0]?.includes("restart-proof"));
        expect(entry).toBeTruthy();
        const recall = await restarted.fetch(
            new Request(`${ORIGIN}/stacks/demo/commands/app?recall=${entry.id}`, { headers: { cookie: `cp_session=${session}` } }),
        );
        expect(recall.status).toBe(200);
        const html = await recall.text();
        expect(html).toContain("echo restart-proof");
        await Bun.sleep(100);
        expect(execCalls).toEqual([]);
        expect(beforeRestart).toBeGreaterThan(0);
    }, 180_000);
});
