import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createApp, type App } from "../src/app.ts";
import { OPERATION_TERMINAL_MAX_BYTES } from "../src/operations.ts";
import type { AppConfig } from "../src/config.ts";
import type { CommandResult, DockerRunner } from "../src/docker.ts";
import type { ComposeCapabilities, ComposeProvider, ComposeTarget } from "../src/compose-provider.ts";
import type { ContainerInspector } from "../src/containers.ts";
import type { ActionRunner } from "../src/action-runner.ts";
import { resolveRoot } from "../src/stacks.ts";

const PASSWORD = "correct horse battery staple";
const ORIGIN = "http://localhost";
const ID = "df48a7b63a0a611b2a1b7050ac56f05338b4eaf24ee1ef83c456fa56beecc10d";
const OTHER_ID = "ef48a7b63a0a611b2a1b7050ac56f05338b4eaf24ee1ef83c456fa56beecc10e";
const IMAGE = "sha256:" + "a".repeat(64);
const COMPOSE = `services:
  app:
    image: my-app:latest
`;

let root: string;
let passwordHash: string;
let harnessCount = 0;

beforeAll(async () => {
    root = await resolveRoot(await mkdtemp(join(tmpdir(), "compose-panel-commands-")));
    await mkdir(join(root, "demo"), { recursive: true });
    await writeFile(join(root, "demo", "compose.yaml"), COMPOSE);
    passwordHash = await Bun.password.hash(PASSWORD);
});

afterAll(async () => {
    await rm(root, { recursive: true, force: true });
});

const ok: CommandResult = { code: 0, stdout: "", stderr: "", timedOut: false, truncated: false };
const caps: ComposeCapabilities = {
    engine: "fake",
    available: true,
    operations: { ls: true, ps: true, config: true, logs: true },
    configHashes: false,
};

interface Harness {
    app: App;
    execCalls: { id: string; argv: string[] }[];
    setRunning(ids: string[] | null): void;
    replaceOnThirdResolution(): void;
    armOnFirstResolution(fn: () => Promise<void>): void;
    setResults(results: CommandResult[]): void;
    holdNextExec(): () => void;
    armOnExec(fn: () => Promise<void>): void;
    historyFile(): string;
    rootDir(): string;
    readTimeouts: number[];
    inspectTimeouts: number[];
}

async function harness(
    options: { execEnabled?: boolean; historyEnabled?: boolean; audit?: boolean; dockerMaxBytes?: number } = {},
): Promise<Harness> {
    harnessCount += 1;
    const instanceRoot = join(root, `case-${harnessCount}`);
    await mkdir(join(instanceRoot, "demo"), { recursive: true });
    await writeFile(join(instanceRoot, "demo", "compose.yaml"), COMPOSE);
    let running: string[] | null = [ID];
    let results: CommandResult[] = [ok];
    let resolutions = 0;
    let replaceThird = false;
    let onFirstResolution: (() => Promise<void>) | null = null;
    let execGate: Promise<void> | null = null;
    let onExec: (() => Promise<void>) | null = null;
    const execCalls: { id: string; argv: string[] }[] = [];
    const readTimeouts: number[] = [];
    const inspectTimeouts: number[] = [];

    const provider = {
        engine: "fake",
        capabilities: () => caps,
        detect: async () => caps,
        listProjects: async () => ({
            ...ok,
            stdout: JSON.stringify([{ Name: "demo-proj", Status: "running(1)", ConfigFiles: join(instanceRoot, "demo", "compose.yaml") }]),
        }),
        projectName: async () => "demo-proj",
        projectServices: async () => ok,
        projectImages: async () => ok,
        stackMetadata: async () => ({}),
        inspectImages: async () => ok,
        inspectContainers: async () => ok,
        serviceImageFacts: async () => null,
        serviceDeployFacts: async () => null,
        verifyDigestPromotion: async () => null,
        digestPromotionFingerprint: async () => null,
        pullImageExact: async () => ok,
        managedSiteFacts: async () => null,
        inspectRemoteManifest: async () => ok,
        serviceConfigHashes: async () => null,
        validateConfig: async () => ok,
        listServices: async (input: ComposeTarget) => {
            if (input.timeoutMs !== undefined) readTimeouts.push(input.timeoutMs);
            return ["app"];
        },
        runningContainerIds: async (input: Parameters<ComposeProvider["runningContainerIds"]>[0]) => {
            if (input.timeoutMs !== undefined) readTimeouts.push(input.timeoutMs);
            if (onFirstResolution) {
                const fn = onFirstResolution;
                onFirstResolution = null;
                await fn();
            }
            resolutions += 1;
            if (replaceThird && resolutions === 3) return [OTHER_ID];
            return running;
        },
        serviceContainerIds: async () => running,
        serviceRolloutFacts: async () => null,
        readLogs: async () => ok,
        pull: async () => ok,
        pullService: async () => ok,
        scaleService: async () => ok,
        up: async () => ok,
        stop: async () => ok,
        start: async () => ok,
        restart: async () => ok,
        down: async () => ok,
        serviceImage: async () => null,
        serviceImageDetails: async () => null,
        recreateService: async () => ok,
        stopService: async () => ok,
        startService: async () => ok,
        followLogs: async (_target: ComposeTarget & { tailLines?: number }) => ({ code: 0, timedOut: false }),
    } as ComposeProvider;

    const inspector: ContainerInspector = {
        engine: "fake",
        list: async () => ok,
        inspect: async (id, options) => {
            if (options?.timeoutMs !== undefined) inspectTimeouts.push(options.timeoutMs);
            return {
                ...ok,
                stdout: JSON.stringify([{ Id: id, Image: IMAGE, State: { Running: true }, Config: { WorkingDir: "/app" } }]),
            };
        },
        logs: async () => ok,
        info: async () => ok,
        stats: async () => ok,
        diskUsage: async () => ok,
    };

    const actionRunner: ActionRunner = {
        engine: "fake",
        readFile: async () => ({ kind: "error" }),
        exec: async (target) => {
            if (onExec) {
                const fn = onExec;
                onExec = null;
                await fn();
            }
            if (execGate) {
                const gate = execGate;
                execGate = null;
                await gate;
            }
            execCalls.push({ id: target.id, argv: target.argv });
            target.onOutput?.(`done ${execCalls.length}\n`);
            const result = results[execCalls.length - 1] ?? ok;
            return result;
        },
    };

    const config: AppConfig = {
        stacksDir: instanceRoot,
        port: 5081,
        adminUser: "admin",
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
        audit: {
            enabled: options.audit === true,
            dir: null,
            rotation: "day",
            retainFiles: 31,
            maxReadLines: 2000,
            maxFileBytes: 10 * 1024 * 1024,
        },
        maxBodyBytes: 8192,
        maxEditBytes: 1024 * 1024,
        backupRetain: 10,
        dockerPath: "docker",
        composeEngine: "docker",
        databaseExplorerUrl: null,
        caddyEnabled: false,
        caddySocketPath: null,
        hostStacksPathAliases: [],
        timeZone: "",
        dockerTimeoutMs: 5000,
        dockerMaxBytes: options.dockerMaxBytes ?? 1024 * 1024,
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
        logTailLines: 200,
        logMaxBytes: 262_144,
        logTimeoutMs: 1_800_000,
        toolboxMaxManifestBytes: 262_144,
        toolboxMaxActions: 50,
        toolboxMaxTimeoutMs: 900_000,
        commandExecEnabled: options.execEnabled === true,
        commandHistoryEnabled: options.historyEnabled === true,
        commandPerCommandTimeoutMs: 300_000,
        commandSequenceTimeoutMs: 900_000,
    };
    const runner: DockerRunner = async () => ok;
    const app = createApp({ config, stacksRoot: instanceRoot, runner, provider, inspector, actionRunner });
    return {
        app,
        execCalls,
        setRunning: (ids) => {
            running = ids;
        },
        replaceOnThirdResolution: () => {
            replaceThird = true;
        },
        armOnFirstResolution: (fn) => {
            onFirstResolution = fn;
        },
        setResults: (next) => {
            results = next;
        },
        holdNextExec: () => {
            let release!: () => void;
            execGate = new Promise<void>((resolve) => {
                release = resolve;
            });
            return release;
        },
        armOnExec: (fn) => {
            onExec = fn;
        },
        historyFile: () => join(instanceRoot, ".compose-panel", "commands", "history.json"),
        rootDir: () => instanceRoot,
        readTimeouts,
        inspectTimeouts,
    };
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

async function login(app: App): Promise<string> {
    const page = await app.fetch(new Request(`${ORIGIN}/login`));
    const csrfCookie = cookieValue(setCookies(page), "cp_csrf")!;
    const csrf = /name="csrf" value="([^"]+)"/.exec(await page.text())![1]!;
    const response = await app.fetch(
        new Request(`${ORIGIN}/login`, {
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded", origin: ORIGIN, cookie: `cp_csrf=${csrfCookie}` },
            body: new URLSearchParams({ csrf, user: "admin", password: PASSWORD }).toString(),
        }),
    );
    return cookieValue(setCookies(response), "cp_session")!;
}

async function getPage(app: App, session: string, path = "/stacks/demo/commands/app"): Promise<Response> {
    return app.fetch(new Request(`${ORIGIN}${path}`, { headers: { cookie: `cp_session=${session}` } }));
}

async function csrfOf(page: Response): Promise<string> {
    return /name="csrf" value="([^"]+)"/.exec(await page.text())![1]!;
}

async function postCommand(
    app: App,
    session: string,
    csrf: string,
    commands: string,
    extras: Record<string, string> = {},
    init: { origin?: string | null; path?: string; csrfOverride?: string } = {},
): Promise<Response> {
    const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded", cookie: `cp_session=${session}` };
    if (init.origin !== null) headers["origin"] = init.origin ?? ORIGIN;
    return app.fetch(
        new Request(`${ORIGIN}${init.path ?? "/stacks/demo/commands/app/execute"}`, {
            method: "POST",
            headers,
            body: new URLSearchParams({ csrf: init.csrfOverride ?? csrf, commands, container: ID, ...extras }).toString(),
        }),
    );
}

async function settle(app: App): Promise<void> {
    for (let index = 0; index < 100 && app.operations.activeCount() > 0; index += 1) await Bun.sleep(5);
    expect(app.operations.activeCount()).toBe(0);
}

describe("service command routes", () => {
    test("disabled feature hides controls and refuses direct routes", async () => {
        const { app } = await harness();
        const session = await login(app);
        const detail = await app.fetch(new Request(`${ORIGIN}/stacks/demo`, { headers: { cookie: `cp_session=${session}` } }));
        expect(await detail.text()).not.toContain("Execute command…");
        const page = await getPage(app, session);
        expect(page.status).toBe(404);
    });

    test("enabled page shows the verified target, textarea and explicit history opt-in", async () => {
        const { app } = await harness({ execEnabled: true, historyEnabled: true });
        const session = await login(app);
        const response = await getPage(app, session);
        expect(response.status).toBe(200);
        const html = await response.text();
        expect(html).toContain(ID);
        expect(html).toContain('name="commands"');
        expect(html).toContain("data-op-input");
        expect(html).toContain('name="remember"');
        expect(/name="remember"[^>]*checked/.test(html)).toBe(false);
        expect(html).toContain("plain text");
    });

    test("POST requires CSRF and Origin and rejects shell operators without executing", async () => {
        const { app, execCalls } = await harness({ execEnabled: true });
        const session = await login(app);
        const csrf = await csrfOf(await getPage(app, session));
        const badCsrf = await postCommand(app, session, csrf, "echo one", {}, { csrfOverride: "wrong" });
        expect(badCsrf.status).toBe(403);
        const badOrigin = await postCommand(app, session, csrf, "echo one", {}, { origin: "http://evil.test" });
        expect(badOrigin.status).toBe(403);
        const invalid = await postCommand(app, session, csrf, "echo one && echo two");
        expect(invalid.status).toBe(400);
        expect(execCalls).toEqual([]);
    });

    test("a validation error preserves the draft and the per-execution remember choice", async () => {
        const { app } = await harness({ execEnabled: true, historyEnabled: true });
        const session = await login(app);
        const csrf = await csrfOf(await getPage(app, session));
        const response = await postCommand(app, session, csrf, "echo one && echo two");
        expect(response.status).toBe(400);
        const html = await response.text();
        expect(html).toContain("echo one &amp;&amp; echo two");
        expect(/name="remember"[^>]*checked/.test(html)).toBe(false);
        const remembered = await postCommand(app, session, csrf, "echo one && echo two", { remember: "1" });
        expect(/name="remember"[^>]*checked/.test(await remembered.text())).toBe(true);
    });

    test("executes a sequence in order against the verified immutable container and keeps it after redirect", async () => {
        const { app, execCalls, readTimeouts, inspectTimeouts } = await harness({ execEnabled: true });
        const session = await login(app);
        const csrf = await csrfOf(await getPage(app, session));
        const response = await postCommand(app, session, csrf, "echo one\nphp bin/console cache:clear");
        expect(response.status).toBe(303);
        await settle(app);
        expect(readTimeouts.length).toBeGreaterThan(0);
        expect(readTimeouts.every((timeout) => timeout > 0 && timeout <= 5000)).toBe(true);
        expect(inspectTimeouts.length).toBeGreaterThan(0);
        expect(inspectTimeouts.every((timeout) => timeout > 0 && timeout <= 5000)).toBe(true);
        expect(execCalls).toEqual([
            { id: ID, argv: ["echo", "one"] },
            { id: ID, argv: ["php", "bin/console", "cache:clear"] },
        ]);
        const operation = app.operations.forStack("demo")!;
        expect(operation.status).toBe("succeeded");
        expect(operation.output).toContain("Command 1/2");
        expect(operation.output).toContain("Command 2/2");
    });

    test("a remembered command may contain a tab inside a quoted argument", async () => {
        const { app, execCalls, historyFile } = await harness({ execEnabled: true, historyEnabled: true });
        const session = await login(app);
        const csrf = await csrfOf(await getPage(app, session));
        const response = await postCommand(app, session, csrf, 'printf "a\tb"', { remember: "1" });
        expect(response.status).toBe(303);
        await settle(app);
        expect(execCalls).toEqual([{ id: ID, argv: ["printf", "a\tb"] }]);
        expect(JSON.parse(await readFile(historyFile(), "utf8")).entries[0].commands).toEqual([["printf", "a\tb"]]);
    });

    test("stops at the first failure and skips the remaining command", async () => {
        const { app, execCalls, setResults } = await harness({ execEnabled: true });
        setResults([ok, { ...ok, code: 7 }, ok]);
        const session = await login(app);
        const csrf = await csrfOf(await getPage(app, session));
        await postCommand(app, session, csrf, "echo one\necho two\necho three");
        await settle(app);
        expect(execCalls.map((call) => call.argv)).toEqual([
            ["echo", "one"],
            ["echo", "two"],
        ]);
        const operation = app.operations.forStack("demo")!;
        expect(operation.status).toBe("failed");
        expect(operation.output).toContain("skipped");
    });

    test("keeps the failed sequence outcome and skipped step visible within a small output cap", async () => {
        const { app, setResults } = await harness({ execEnabled: true, dockerMaxBytes: 64 });
        setResults([{ code: 1, stdout: "", stderr: "", timedOut: false, truncated: false }]);
        const session = await login(app);
        const csrf = await csrfOf(await getPage(app, session));
        await postCommand(app, session, csrf, "echo one\necho two");
        await settle(app);
        const operation = app.operations.forStack("demo")!;
        expect(operation.status).toBe("failed");
        expect(operation.output).toContain("Command 2/2 skipped");
        expect(operation.output).toContain("The sequence stopped at the first failed command.");
        expect(Buffer.byteLength(operation.output, "utf8")).toBeLessThanOrEqual(64 + OPERATION_TERMINAL_MAX_BYTES);
    });

    test("rejects several running replicas as ambiguous", async () => {
        const { app, execCalls, setRunning } = await harness({ execEnabled: true });
        setRunning([ID, OTHER_ID]);
        const session = await login(app);
        const csrf = await csrfOf(await getPage(app, session));
        const response = await postCommand(app, session, csrf, "echo one");
        expect(response.status).toBe(409);
        expect(execCalls).toEqual([]);
    });

    test("a container recreated after the page was rendered is refused before admission", async () => {
        const { app, execCalls, setRunning } = await harness({ execEnabled: true });
        const session = await login(app);
        const csrf = await csrfOf(await getPage(app, session));
        setRunning([OTHER_ID]);
        const response = await postCommand(app, session, csrf, "echo one");
        expect(response.status).toBe(409);
        await settle(app);
        expect(execCalls).toEqual([]);
        expect(app.operations.forStack("demo")).toBeNull();
    });

    test("a submission without the reviewed container is refused", async () => {
        const { app, execCalls } = await harness({ execEnabled: true });
        const session = await login(app);
        const csrf = await csrfOf(await getPage(app, session));
        const response = await postCommand(app, session, csrf, "echo one", { container: "" });
        expect(response.status).toBe(409);
        expect(execCalls).toEqual([]);
    });

    test("refuses to start on a replacement container instead of switching targets", async () => {
        const { app, execCalls, replaceOnThirdResolution } = await harness({ execEnabled: true });
        replaceOnThirdResolution();
        const session = await login(app);
        const csrf = await csrfOf(await getPage(app, session));
        const response = await postCommand(app, session, csrf, "echo one");
        expect(response.status).toBe(303);
        await settle(app);
        expect(execCalls).toEqual([]);
        expect(app.operations.forStack("demo")?.status).toBe("refused");
    });

    test("a replica appearing after the first command stops the sequence as unknown", async () => {
        const { app, execCalls, setRunning, armOnExec } = await harness({ execEnabled: true });
        armOnExec(async () => {
            setRunning([ID, OTHER_ID]);
        });
        const session = await login(app);
        const csrf = await csrfOf(await getPage(app, session));
        await postCommand(app, session, csrf, "echo one\necho two");
        await settle(app);
        expect(execCalls).toHaveLength(1);
        expect(app.operations.forStack("demo")?.status).toBe("unknown");
    });

    test("one running operation excludes a conflicting command sequence", async () => {
        const { app } = await harness({ execEnabled: true });
        let release!: () => void;
        const gate = new Promise<void>((resolve) => {
            release = resolve;
        });
        app.operations.startCommand({
            stack: "demo",
            service: "app",
            actor: "test",
            commandCount: 1,
            project: "demo-proj",
            run: async () => {
                await gate;
                return ok;
            },
        });
        const session = await login(app);
        const csrf = await csrfOf(await getPage(app, session));
        const response = await postCommand(app, session, csrf, "echo one");
        expect(response.status).toBe(409);
        release();
        await settle(app);
    });

    test("history persists only when requested, recalls without executing, escapes markup and deletes entries", async () => {
        const { app, execCalls, historyFile } = await harness({ execEnabled: true, historyEnabled: true });
        const session = await login(app);
        const csrf = await csrfOf(await getPage(app, session));
        await postCommand(app, session, csrf, "echo plain");
        await settle(app);
        await expect(readFile(historyFile(), "utf8")).rejects.toThrow();

        await postCommand(app, session, csrf, 'echo "<img src=x>"', { remember: "1" });
        await settle(app);
        expect(execCalls).toHaveLength(2);
        const raw = await readFile(historyFile(), "utf8");
        expect(raw).toContain("<img src=x>");
        expect(raw).not.toContain("done 2");
        const entry = JSON.parse(raw).entries[0];
        expect(entry.overall).toBe("succeeded");
        expect(entry.operationId).toBe(app.operations.forStack("demo")?.id);

        const recalled = await getPage(app, session, `/stacks/demo/commands/app?recall=${entry.id}`);
        const html = await recalled.text();
        expect(html).toContain("&lt;img src=x&gt;");
        expect(execCalls).toHaveLength(2);

        const deleted = await postCommand(
            app,
            session,
            csrf,
            "",
            { entry: entry.id },
            { path: "/stacks/demo/commands/app/history/delete" },
        );
        expect(deleted.status).toBe(303);
        expect(JSON.parse(await readFile(historyFile(), "utf8")).entries).toEqual([]);
    });

    test("a locked target refusal finishes remembered steps as skipped and unknown", async () => {
        const { app, execCalls, historyFile, replaceOnThirdResolution } = await harness({ execEnabled: true, historyEnabled: true });
        replaceOnThirdResolution();
        const session = await login(app);
        const csrf = await csrfOf(await getPage(app, session));
        await postCommand(app, session, csrf, "echo one\necho two", { remember: "1" });
        await settle(app);
        expect(execCalls).toEqual([]);
        const entry = JSON.parse(await readFile(historyFile(), "utf8")).entries[0];
        expect(entry.overall).toBe("unknown");
        expect(entry.steps).toEqual([
            { state: "skipped", exitCode: null },
            { state: "skipped", exitCode: null },
        ]);
    });

    test("history persistence failure before execution is reported and nothing runs", async () => {
        const { app, execCalls, historyFile, rootDir } = await harness({ execEnabled: true, historyEnabled: true });
        await mkdir(join(rootDir(), ".compose-panel", "commands", "history.json"), { recursive: true });
        const session = await login(app);
        const csrf = await csrfOf(await getPage(app, session));
        const response = await postCommand(app, session, csrf, "echo one", { remember: "1" });
        expect(response.status).toBe(303);
        await settle(app);
        expect(execCalls).toEqual([]);
        const operation = app.operations.forStack("demo")!;
        expect(operation.status).toBe("refused");
        expect(operation.output).toContain("history");
        expect((await Bun.file(historyFile()).exists()) === false || (await readFile(historyFile(), "utf8").catch(() => "")) === "").toBe(
            true,
        );
    });

    test("history persistence failure after execution preserves the operation outcome separately", async () => {
        const { app, execCalls, historyFile, armOnExec } = await harness({ execEnabled: true, historyEnabled: true });
        armOnExec(async () => {
            await rm(historyFile(), { force: true });
            await mkdir(historyFile());
        });
        const session = await login(app);
        const csrf = await csrfOf(await getPage(app, session));
        await postCommand(app, session, csrf, "echo finished", { remember: "1" });
        await settle(app);
        expect(execCalls).toHaveLength(1);
        const operation = app.operations.forStack("demo")!;
        expect(operation.status).toBe("succeeded");
        expect(operation.output).toContain("history could not be updated");
    });

    test("clear history is CSRF-protected and audit does not contain arbitrary arguments", async () => {
        const { app, historyFile, rootDir } = await harness({ execEnabled: true, historyEnabled: true, audit: true });
        const session = await login(app);
        const csrf = await csrfOf(await getPage(app, session));
        const secretish = "arguments-must-not-enter-audit";
        await postCommand(app, session, csrf, `echo ${secretish}`, { remember: "1" });
        await settle(app);
        const unconfirmed = await postCommand(app, session, csrf, "", {}, { path: "/stacks/demo/commands/app/history/clear" });
        expect(unconfirmed.status).toBe(400);
        expect(JSON.parse(await readFile(historyFile(), "utf8")).entries).toHaveLength(1);
        const cleared = await postCommand(app, session, csrf, "", { confirm: "1" }, { path: "/stacks/demo/commands/app/history/clear" });
        expect(cleared.status).toBe(303);
        expect(JSON.parse(await readFile(historyFile(), "utf8")).entries).toEqual([]);
        const auditDir = join(rootDir(), ".compose-panel", "audit");
        const file = Bun.file(auditDir);
        expect(await file.exists()).toBe(false);
        const auditFiles = await Array.fromAsync(new Bun.Glob("*.log").scan({ cwd: auditDir, onlyFiles: true })).catch(() => []);
        expect(auditFiles.length).toBeGreaterThan(0);
        const auditText = (await Promise.all(auditFiles.map((name) => readFile(join(auditDir, name), "utf8")))).join("\n");
        expect(auditText).toContain('"event":"command"');
        expect(auditText).toContain("1 command");
        expect(auditText).not.toContain(secretish);
        expect(auditText).not.toContain("done 1");
    });

    test("browser navigation does not cancel the running sequence", async () => {
        const { app, holdNextExec } = await harness({ execEnabled: true });
        const release = holdNextExec();
        const session = await login(app);
        const csrf = await csrfOf(await getPage(app, session));
        const response = await postCommand(app, session, csrf, "echo slow");
        expect(response.status).toBe(303);
        const elsewhere = await app.fetch(new Request(`${ORIGIN}/stacks/demo`, { headers: { cookie: `cp_session=${session}` } }));
        expect(elsewhere.status).toBe(200);
        expect(app.operations.activeCount()).toBe(1);
        release();
        await settle(app);
        expect(app.operations.forStack("demo")?.status).toBe("succeeded");
    });

    test("history remains visible without execution when the target is missing", async () => {
        const { app, execCalls, setRunning } = await harness({ execEnabled: true, historyEnabled: true });
        const session = await login(app);
        const csrf = await csrfOf(await getPage(app, session));
        await postCommand(app, session, csrf, "echo historical", { remember: "1" });
        await settle(app);

        setRunning([]);
        const missing = await getPage(app, session);
        const missingHtml = await missing.text();
        expect(missingHtml).toContain("echo historical");
        expect(missingHtml).toContain('name="commands"');
        expect(missingHtml).toContain("disabled");
        expect(execCalls).toHaveLength(1);
    });

    test("a short container ID is not enough for execution", async () => {
        const { app, execCalls, setRunning } = await harness({ execEnabled: true });
        setRunning(["abc123abc123"]);
        const session = await login(app);
        const csrf = await csrfOf(await getPage(app, session));
        const response = await postCommand(app, session, csrf, "echo another");
        expect(response.status).toBe(409);
        expect(execCalls).toEqual([]);
    });

    test("a session ending during asynchronous target resolution refuses execution", async () => {
        const { app, execCalls, armOnFirstResolution } = await harness({ execEnabled: true });
        const session = await login(app);
        const csrf = await csrfOf(await getPage(app, session));
        armOnFirstResolution(async () => {
            await app.fetch(
                new Request(`${ORIGIN}/logout`, {
                    method: "POST",
                    headers: { "content-type": "application/x-www-form-urlencoded", origin: ORIGIN, cookie: `cp_session=${session}` },
                    body: new URLSearchParams({ csrf }).toString(),
                }),
            );
        });
        const response = await postCommand(app, session, csrf, "echo one");
        expect(response.status).toBe(401);
        expect(execCalls).toEqual([]);
    });

    test("shutdown admission refuses new command execution", async () => {
        const { app, execCalls } = await harness({ execEnabled: true });
        const session = await login(app);
        const csrf = await csrfOf(await getPage(app, session));
        await app.beginShutdown(10);
        const response = await postCommand(app, session, csrf, "echo one");
        expect(response.status).toBe(503);
        expect(execCalls).toEqual([]);
    });
});
