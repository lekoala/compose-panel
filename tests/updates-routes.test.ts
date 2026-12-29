import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp, type App } from "../src/app.ts";
import type { AppConfig } from "../src/config.ts";
import type { ComposeProvider } from "../src/compose-provider.ts";
import type { CommandResult } from "../src/docker.ts";
import { resolveRoot } from "../src/stacks.ts";

const PASSWORD = "correct horse battery staple";
const ORIGIN = "http://localhost";
const ok = (stdout = ""): CommandResult => ({ code: 0, stdout, stderr: "", timedOut: false, truncated: false });
const sha = (letter: string) => `sha256:${letter.repeat(64)}`;

let passwordHash: string;
const roots: string[] = [];

beforeAll(async () => {
    passwordHash = await Bun.password.hash(PASSWORD);
});

afterAll(async () => {
    await Promise.all(roots.map((dir) => rm(dir, { recursive: true, force: true })));
});

function config(root: string): AppConfig {
    return {
        stacksDir: root,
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
        audit: { enabled: false, dir: null, rotation: "day", retainFiles: 1, maxReadLines: 10, maxFileBytes: 10000 },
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
        dockerMaxBytes: 1024 * 1024,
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
        commandExecEnabled: false,
        commandHistoryEnabled: false,
        commandPerCommandTimeoutMs: 300_000,
        commandSequenceTimeoutMs: 900_000,
    };
}

function cookieValue(response: Response, name: string): string {
    const header = response.headers.get("set-cookie") ?? "";
    const match = new RegExp(`(?:^|, )${name}=([^;]+)`).exec(header);
    return match?.[1] ?? "";
}

async function login(app: App): Promise<string> {
    const page = await app.fetch(new Request(`${ORIGIN}/login`));
    const csrfCookie = cookieValue(page, "cp_csrf");
    const csrf = /name="csrf" value="([^"]+)"/.exec(await page.text())![1]!;
    const response = await app.fetch(
        new Request(`${ORIGIN}/login`, {
            method: "POST",
            headers: { origin: ORIGIN, cookie: `cp_csrf=${csrfCookie}`, "content-type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({ csrf, user: "admin", password: PASSWORD }).toString(),
        }),
    );
    return cookieValue(response, "cp_session");
}

function authed(app: App, path: string, session: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set("cookie", `cp_session=${session}`);
    return app.fetch(new Request(`${ORIGIN}${path}`, { ...init, headers }));
}

async function updatesFixture(options: { holdRemote?: boolean } = {}) {
    const root = await resolveRoot(await mkdtemp(join(tmpdir(), "cp-updates-route-")));
    roots.push(root);
    await mkdir(join(root, "demo"));
    await writeFile(join(root, "demo", "compose.yaml"), "services:\n  web:\n    image: nginx\n");
    const remoteCalls: string[] = [];
    const discovery = { facts: 0 };
    let releaseRemote: () => void = () => {};
    const remoteGate = options.holdRemote
        ? new Promise<void>((resolve) => {
              releaseRemote = resolve;
          })
        : null;
    const provider = {
        listProjects: async () =>
            ok(JSON.stringify([{ Name: "demo", Status: "running(1)", ConfigFiles: join(root, "demo", "compose.yaml") }])),
        serviceImageFacts: async () => {
            discovery.facts += 1;
            return new Map([["web", { image: "nginx", build: false }]]);
        },
        projectServices: async () => ok(JSON.stringify({ Service: "web", Name: "demo-web-1", Image: "nginx", State: "running" })),
        projectImages: async () => ok(JSON.stringify([{ ContainerName: "demo-web-1", ID: sha("a") }])),
        inspectImages: async () =>
            ok(
                JSON.stringify([
                    {
                        Id: sha("a"),
                        RepoTags: ["nginx:latest"],
                        RepoDigests: [],
                        Descriptor: { digest: sha("b"), mediaType: "application/vnd.oci.image.index.v1+json" },
                    },
                ]),
            ),
        inspectRemoteManifest: async (ref: string) => {
            remoteCalls.push(ref);
            if (remoteGate) await remoteGate;
            return ok(JSON.stringify({ digest: sha("b"), mediaType: "application/vnd.oci.image.index.v1+json" }));
        },
    } as unknown as ComposeProvider;
    const app = createApp({ config: config(root), stacksRoot: root, provider });
    return { app, root, remoteCalls, discovery, releaseRemote };
}

async function settledGlobal(app: App) {
    for (let index = 0; index < 500; index += 1) {
        const view = app.images.forGlobal();
        if (view?.status === "done") return view;
        await Bun.sleep(1);
    }
    throw new Error("the global check did not finish");
}

async function runningInventory(app: App) {
    for (let index = 0; index < 500; index += 1) {
        const view = app.images.forGlobal();
        if (view?.status === "running" && view.inventory) return view;
        await Bun.sleep(1);
    }
    throw new Error("the global discovery snapshot was not published");
}

describe("Updates routes", () => {
    test("GET renders local inventory without any registry lookup", async () => {
        const { app, remoteCalls } = await updatesFixture();
        try {
            const session = await login(app);
            const response = await authed(app, "/updates", session);
            expect(response.status).toBe(200);
            const html = await response.text();
            expect(html).toContain("nginx");
            expect(remoteCalls).toEqual([]);
        } finally {
            await app.beginShutdown(100);
        }
    });

    test("automatic refreshes reuse the running check discovery snapshot", async () => {
        const { app, discovery, releaseRemote } = await updatesFixture({ holdRemote: true });
        try {
            const session = await login(app);
            const page = await authed(app, "/updates", session);
            const csrf = /name="csrf" value="([^"]+)"/.exec(await page.text())![1]!;
            const started = await authed(app, "/updates/check", session, {
                method: "POST",
                headers: { origin: ORIGIN, "content-type": "application/x-www-form-urlencoded" },
                body: new URLSearchParams({ csrf }).toString(),
            });
            expect(started.status).toBe(303);
            await runningInventory(app);
            const reads = discovery.facts;
            expect((await authed(app, "/updates", session)).status).toBe(200);
            expect((await authed(app, "/updates", session)).status).toBe(200);
            expect(discovery.facts).toBe(reads);
        } finally {
            releaseRemote();
            await app.beginShutdown(100);
        }
    });

    test("POST starts one read-only check and GET shows its stored result", async () => {
        const { app, remoteCalls } = await updatesFixture();
        try {
            const session = await login(app);
            const page = await authed(app, "/updates", session);
            const csrf = /name="csrf" value="([^"]+)"/.exec(await page.text())![1]!;
            const started = await authed(app, "/updates/check?filter=ready", session, {
                method: "POST",
                headers: { origin: ORIGIN, "content-type": "application/x-www-form-urlencoded" },
                body: new URLSearchParams({ csrf }).toString(),
            });
            expect(started.status).toBe(303);
            expect(started.headers.get("location")).toBe("/updates?filter=ready");
            const view = await settledGlobal(app);
            expect(view.discarded).toBe(false);
            expect(remoteCalls).toEqual(["nginx:latest"]);
            expect(view.inventory?.groups[0]?.verdict?.kind).toBe("up-to-date");
            const rendered = await authed(app, "/updates", session);
            expect(rendered.status).toBe(200);
        } finally {
            await app.beginShutdown(100);
        }
    });
});
