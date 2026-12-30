/**
 * Characterization of the browser route guards (phase 0 of the web-layer
 * extraction study).
 *
 * This file pins what the dispatcher answers today when one guard fails, for
 * every route behind the session gate: Host allow-list, session, same-origin
 * check, CSRF token, body size and method. It records current behavior,
 * including inconsistencies, so a later refactor (shared guard helper, router)
 * can prove it preserves the guard order. It does not judge that behavior.
 *
 * Every refused request must also leave no trace: no Docker call and no change
 * under the stacks directory.
 *
 * To print the observed matrix instead of asserting it, after adding a route
 * or changing a guard on purpose:
 *
 *     CHARACTERIZE=print bun test tests/route-guards.test.ts
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readdir, readFile, readlink, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createApp, type App } from "../src/app.ts";
import type { AppConfig } from "../src/config.ts";
import type { CommandResult, DockerRunner } from "../src/docker.ts";
import { resolveRoot } from "../src/stacks.ts";
import { fakeDocker, fakeReleases, fakeSelfUpdater } from "./helpers/self-update.ts";

const PASSWORD = "correct horse battery staple";
const ORIGIN = "http://localhost";
const FOREIGN_ORIGIN = "https://attacker.invalid";
const FOREIGN_HOST_BASE = "http://attacker.invalid:5081";
const STACK = "demo";
const BODY_LIMIT = 16 * 1024;
const PRINT = process.env.CHARACTERIZE === "print";

/**
 * This matrix is observed on Linux. On win32, `/new-site` and
 * `/new-site/preview` throw their 501 "requires a Linux host" error before
 * reaching the guards, so those two rows are skipped there; every other row
 * stays enabled.
 */

/** Every POST route behind the browser session gate, as dispatched by `src/app.ts`. */
const POST_ROUTES = [
    "/logout",
    "/new-site/preview",
    "/new-site",
    "/new-stack",
    `/stacks/${STACK}/edit`,
    `/stacks/${STACK}/backups/purge`,
    `/stacks/${STACK}/regenerate`,
    `/stacks/${STACK}/baseline`,
    `/stacks/${STACK}/backup/acknowledge`,
    `/stacks/${STACK}/backup/check`,
    `/stacks/${STACK}/backup/retention`,
    `/stacks/${STACK}/backup`,
    `/stacks/${STACK}/restore`,
    `/stacks/${STACK}/deploy/acknowledge`,
    `/stacks/${STACK}/deploy`,
    `/stacks/${STACK}/operations`,
    `/stacks/${STACK}/image-check`,
    `/stacks/${STACK}/rollout`,
    `/stacks/${STACK}/actions`,
    `/stacks/${STACK}/domains/attach`,
    `/stacks/${STACK}/domains/detach`,
    "/about/check",
    "/about/update",
    "/server/maintenance",
    "/server/images/review",
    "/server/images/remove",
    "/server/volumes/review",
    "/server/volumes/remove",
    "/updates/check",
] as const;

/** GET routes behind the session gate. Event streams and the Live refresh answer 401 instead of redirecting. */
const GET_ROUTES = [
    "/",
    "/about",
    "/server",
    "/server/maintenance/status",
    "/audit",
    "/access",
    "/containers",
    "/updates",
    "/containers/abc123",
    "/containers/abc123/logs",
    "/new-site",
    "/new-stack",
    `/stacks/${STACK}`,
    `/stacks/${STACK}/edit`,
    `/stacks/${STACK}/logs`,
    `/stacks/${STACK}/actions`,
    `/stacks/${STACK}/rollout`,
    `/stacks/${STACK}/backup/snapshots`,
    "/does-not-exist",
] as const;

const UNAUTHORIZED_GET_ROUTES = ["/server/stats", `/stacks/${STACK}/operations/events`, `/stacks/${STACK}/logs/events`] as const;

type PostRoute = (typeof POST_ROUTES)[number];

/** One request that differs from a valid form post by exactly the named defect (or, for the last two, by two defects). */
const CASES = [
    "foreign-host",
    "no-session",
    "foreign-origin",
    "foreign-referer",
    "missing-origin",
    "missing-csrf",
    "wrong-csrf",
    "oversized",
    "foreign-origin+oversized",
    "no-session+foreign-origin",
    "method-put",
] as const;

type Case = (typeof CASES)[number];
type Observed = Record<Case, number> & { "allow-on-put": string | null; control: number };

/**
 * Observed on the dispatcher as of this commit. `control` is a well-formed post
 * (session, origin, CSRF, small body) without any business field: it shows
 * the request got past the guards, not that the action succeeded.
 */
const DEFAULT_EXPECTED: Omit<Observed, "control"> = {
    "foreign-host": 400,
    "no-session": 401,
    "foreign-origin": 403,
    "foreign-referer": 403,
    "missing-origin": 403,
    "missing-csrf": 403,
    "wrong-csrf": 403,
    oversized: 413,
    "foreign-origin+oversized": 403,
    "no-session+foreign-origin": 401,
    "method-put": 405,
    "allow-on-put": "POST",
};

/** With its feature flag off, a route answers 404 to everything that reaches its handler, before origin, body or CSRF. */
const FEATURE_DISABLED: Partial<Observed> = {
    "foreign-origin": 404,
    "foreign-referer": 404,
    "missing-origin": 404,
    "missing-csrf": 404,
    "wrong-csrf": 404,
    oversized: 404,
    "foreign-origin+oversized": 404,
};

/**
 * Per-route deviations from DEFAULT_EXPECTED: the control status, the routes
 * that serve both GET and POST and therefore advertise `Allow: GET, POST`,
 * and the feature-gated routes that answer 404 before any guard (see
 * FEATURE_DISABLED).
 */
const EXPECTED: Record<PostRoute, Partial<Observed> & { control: number }> = {
    "/logout": { control: 303 },
    "/new-site/preview": { control: 400 },
    "/new-site": { control: 400, "allow-on-put": "GET, POST" },
    "/new-stack": { control: 400, "allow-on-put": "GET, POST" },
    "/stacks/demo/edit": { control: 409, "allow-on-put": "GET, POST" },
    "/stacks/demo/backups/purge": { control: 303 },
    "/stacks/demo/regenerate": { control: 409 },
    "/stacks/demo/baseline": { control: 409 },
    "/stacks/demo/backup/acknowledge": { control: 409 },
    "/stacks/demo/backup/check": { control: 409 },
    "/stacks/demo/backup/retention": { control: 409 },
    "/stacks/demo/backup": { control: 409 },
    "/stacks/demo/restore": { control: 409 },
    "/stacks/demo/deploy/acknowledge": { control: 409 },
    "/stacks/demo/deploy": { control: 409 },
    "/stacks/demo/operations": { control: 400 },
    "/stacks/demo/image-check": { control: 503 },
    "/stacks/demo/rollout": { ...FEATURE_DISABLED, control: 404, "allow-on-put": "GET, POST" },
    "/stacks/demo/actions": { control: 404, "allow-on-put": "GET, POST" },
    "/stacks/demo/domains/attach": { ...FEATURE_DISABLED, control: 404 },
    "/stacks/demo/domains/detach": { ...FEATURE_DISABLED, control: 404 },
    "/about/check": { control: 409 },
    "/about/update": { control: 400 },
    "/server/maintenance": { control: 400 },
    "/server/images/review": { control: 400 },
    "/server/images/remove": { control: 400 },
    "/server/volumes/review": { control: 400 },
    "/server/volumes/remove": { control: 400 },
    "/updates/check": { control: 303 },
};

let passwordHash: string;
const roots: string[] = [];

beforeAll(async () => {
    passwordHash = await Bun.password.hash(PASSWORD);
});

afterAll(async () => {
    await Promise.all(roots.map((dir) => rm(dir, { recursive: true, force: true })));
});

interface Fixture {
    app: App;
    root: string;
    /** Calls that reached any Docker boundary, the self-updater's included. */
    dockerCalls: () => number;
    session: string;
    csrf: string;
}

async function fixture(overrides: (root: string) => Partial<AppConfig> = () => ({})): Promise<Fixture> {
    const root = await resolveRoot(await mkdtemp(join(tmpdir(), "cp-route-guards-")));
    roots.push(root);
    await mkdir(join(root, STACK));
    await writeFile(join(root, STACK, "compose.yaml"), "services:\n  app:\n    image: nginx:alpine\n");

    const dockerCalls: string[][] = [];
    // Every Docker boundary records the call and fails: nothing can reach a real daemon.
    const runner: DockerRunner = async (args): Promise<CommandResult> => {
        dockerCalls.push(args);
        return { code: 1, stdout: "", stderr: "docker unavailable in route-guard tests", timedOut: false, truncated: false };
    };
    const updaterDocker = fakeDocker();
    const config: AppConfig = {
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
        audit: { enabled: true, dir: null, rotation: "day", retainFiles: 31, maxReadLines: 2000, maxFileBytes: 10 * 1024 * 1024 },
        maxBodyBytes: 8192,
        maxEditBytes: BODY_LIMIT,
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
        ...overrides(root),
    };
    const app = createApp({
        config,
        stacksRoot: root,
        runner,
        backupDocker: runner,
        restoreDocker: runner,
        // No release lookup over the network, no mount table: the update path refuses early.
        selfUpdater: fakeSelfUpdater(updaterDocker, null, fakeReleases({ kind: "unavailable" })),
    });
    const { session, csrf } = await signIn(app);
    return { app, root, dockerCalls: () => dockerCalls.length + updaterDocker.calls.length, session, csrf };
}

async function signIn(app: App): Promise<{ session: string; csrf: string }> {
    const page = await app.fetch(new Request(`${ORIGIN}/login`));
    const loginCookie = /cp_csrf=([^;]+)/.exec(page.headers.get("set-cookie") ?? "")![1]!;
    const loginCsrf = /name="csrf" value="([^"]+)"/.exec(await page.text())![1]!;
    const response = await app.fetch(
        new Request(`${ORIGIN}/login`, {
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded", origin: ORIGIN, cookie: `cp_csrf=${loginCookie}` },
            body: new URLSearchParams({ csrf: loginCsrf, user: "admin", password: PASSWORD }).toString(),
        }),
    );
    const session = /cp_session=([^;]+)/.exec(response.headers.getSetCookie().join("\n"))![1]!;
    // The session's form token, as any authenticated page renders it.
    const home = await app.fetch(new Request(`${ORIGIN}/new-stack`, { headers: { cookie: `cp_session=${session}` } }));
    const csrf = /name="csrf" value="([^"]+)"/.exec(await home.text())![1]!;
    return { session, csrf };
}

interface PostShape {
    base?: string;
    method?: string;
    session?: string | null;
    origin?: string | null;
    referer?: string;
    csrf?: string | null;
    padding?: number;
}

function post(f: Fixture, path: string, shape: PostShape = {}): Promise<Response> {
    const headers = new Headers({ "content-type": "application/x-www-form-urlencoded" });
    const session = shape.session === undefined ? f.session : shape.session;
    if (session !== null) headers.set("cookie", `cp_session=${session}`);
    const origin = shape.origin === undefined ? ORIGIN : shape.origin;
    if (origin !== null) headers.set("origin", origin);
    if (shape.referer) headers.set("referer", shape.referer);
    const fields = new URLSearchParams();
    const csrf = shape.csrf === undefined ? f.csrf : shape.csrf;
    if (csrf !== null) fields.set("csrf", csrf);
    if (shape.padding) fields.set("padding", "x".repeat(shape.padding));
    return f.app.fetch(new Request(`${shape.base ?? ORIGIN}${path}`, { method: shape.method ?? "POST", headers, body: fields.toString() }));
}

const OVERSIZED = BODY_LIMIT * 4;

const SHAPES: Record<Case, PostShape> = {
    "foreign-host": { base: FOREIGN_HOST_BASE },
    "no-session": { session: null },
    "foreign-origin": { origin: FOREIGN_ORIGIN },
    "foreign-referer": { origin: null, referer: `${FOREIGN_ORIGIN}/page` },
    "missing-origin": { origin: null },
    "missing-csrf": { csrf: null },
    "wrong-csrf": { csrf: "not-the-session-token" },
    oversized: { padding: OVERSIZED },
    "foreign-origin+oversized": { origin: FOREIGN_ORIGIN, padding: OVERSIZED },
    "no-session+foreign-origin": { session: null, origin: FOREIGN_ORIGIN },
    "method-put": { method: "PUT" },
};

async function snapshot(root: string): Promise<Map<string, string>> {
    const entries = new Map<string, string>();
    for (const relative of await readdir(root, { recursive: true })) {
        // The activity log is an expected observer of refused requests, not a mutation of stack state.
        if (relative.startsWith(join(".compose-panel", "audit"))) continue;
        const path = join(root, relative);
        const info = await lstat(path);
        if (info.isSymbolicLink()) entries.set(relative, `link:${await readlink(path)}`);
        else if (info.isFile())
            entries.set(
                relative,
                `file:${createHash("sha256")
                    .update(await readFile(path))
                    .digest("hex")}`,
            );
        else entries.set(relative, info.isDirectory() ? "dir" : "other");
    }
    return entries;
}

function expectedFor(route: PostRoute, table: Partial<Record<PostRoute, Partial<Observed>>> = EXPECTED): Observed {
    return { ...DEFAULT_EXPECTED, ...table[route] } as Observed;
}

type Overrides = (root: string) => Partial<AppConfig>;

async function observe(route: PostRoute, overrides?: Overrides): Promise<{ observed: Observed; traces: Partial<Record<Case, string>> }> {
    // One fixture for every refused case: a refusal must not change state, which is asserted below.
    const f = await fixture(overrides);
    const before = await snapshot(f.root);
    const observed = {} as Observed;
    const traces: Partial<Record<Case, string>> = {};
    for (const name of CASES) {
        const callsBefore = f.dockerCalls();
        const response = await post(f, route, SHAPES[name]);
        await response.arrayBuffer();
        observed[name] = response.status;
        if (name === "method-put") observed["allow-on-put"] = response.headers.get("allow");
        const after = await snapshot(f.root);
        const changed = [...new Set([...before.keys(), ...after.keys()])].filter((key) => before.get(key) !== after.get(key));
        if (f.dockerCalls() !== callsBefore || changed.length > 0) {
            traces[name] = `docker calls: ${f.dockerCalls() - callsBefore}, changed paths: ${changed.join(", ") || "none"}`;
        }
    }
    // The control may legitimately act (logout ends the session), so it runs on its own fixture.
    const control = await fixture(overrides);
    const response = await post(control, route);
    await response.arrayBuffer();
    observed.control = response.status;
    return { observed, traces };
}

describe("browser POST route guards", () => {
    if (PRINT) {
        test("print the observed matrix", async () => {
            const rows: Record<string, unknown>[] = [];
            for (const route of POST_ROUTES) {
                const { observed, traces } = await observe(route);
                rows.push({ route, ...observed, traces: Object.keys(traces).length ? traces : undefined });
            }
            console.log(JSON.stringify(rows, null, 1));
        }, 120_000);
        return;
    }

    for (const route of POST_ROUTES) {
        const refusedBeforeGuardsOnWindows = process.platform === "win32" && (route === "/new-site/preview" || route === "/new-site");
        test.skipIf(refusedBeforeGuardsOnWindows)(`${route} refuses each defective post without side effects`, async () => {
            const { observed, traces } = await observe(route);
            expect(traces).toEqual({});
            expect(observed).toEqual(expectedFor(route));
        });
    }
});

/**
 * Rollout and domain management check their feature flag before any guard, so
 * with the defaults above they answer 404 to everything. Enabled, the guards
 * are reached. The Caddy socket path does not exist: nothing is contacted.
 */
const FEATURE_GATED_ROUTES = [`/stacks/${STACK}/rollout`, `/stacks/${STACK}/domains/attach`, `/stacks/${STACK}/domains/detach`] as const;

const FEATURES_ENABLED: Overrides = (root) => ({
    rolloutEnabled: true,
    caddyEnabled: true,
    caddySocketPath: join(root, "no-such-caddy.sock"),
});

const EXPECTED_FEATURES_ENABLED: Partial<Record<PostRoute, Partial<Observed>>> = {
    "/stacks/demo/rollout": { control: 503, "allow-on-put": "GET, POST" },
    "/stacks/demo/domains/attach": { control: 400 },
    "/stacks/demo/domains/detach": { control: 400 },
};

describe("feature-gated POST route guards, features enabled", () => {
    if (PRINT) {
        test("print the observed matrix", async () => {
            const rows: Record<string, unknown>[] = [];
            for (const route of FEATURE_GATED_ROUTES) {
                const { observed, traces } = await observe(route, FEATURES_ENABLED);
                rows.push({ route, ...observed, traces: Object.keys(traces).length ? traces : undefined });
            }
            console.log(JSON.stringify(rows, null, 1));
        }, 120_000);
        return;
    }

    for (const route of FEATURE_GATED_ROUTES) {
        test(`${route} refuses each defective post without side effects`, async () => {
            const { observed, traces } = await observe(route, FEATURES_ENABLED);
            expect(traces).toEqual({});
            expect(observed).toEqual(expectedFor(route, EXPECTED_FEATURES_ENABLED));
        });
    }
});

describe("browser GET route session gate", () => {
    test("redirects to sign-in without a session and refuses a foreign Host", async () => {
        const f = await fixture();
        for (const path of GET_ROUTES) {
            const anonymous = await f.app.fetch(new Request(`${ORIGIN}${path}`));
            expect({ path, status: anonymous.status, location: anonymous.headers.get("location") }).toEqual({
                path,
                status: 302,
                location: "/login",
            });
            const foreign = await f.app.fetch(
                new Request(`${FOREIGN_HOST_BASE}${path}`, { headers: { cookie: `cp_session=${f.session}` } }),
            );
            expect({ path, status: foreign.status }).toEqual({ path, status: 400 });
        }
        for (const path of UNAUTHORIZED_GET_ROUTES) {
            const anonymous = await f.app.fetch(new Request(`${ORIGIN}${path}`));
            expect({ path, status: anonymous.status, location: anonymous.headers.get("location") }).toEqual({
                path,
                status: 401,
                location: null,
            });
        }
        expect(f.dockerCalls()).toBe(0);
    });
});

/**
 * Rendering smoke test: every authenticated GET page must render without
 * coercing a SafeHtml view to a string. The SafeHtml toString trap throws on
 * accidental coercion, and this catches any "[object Object]" that could still
 * reach a page through a JSON or fragment boundary.
 */
describe("authenticated GET pages render", () => {
    for (const [label, overrides] of [
        ["default features", undefined],
        ["rollout and Caddy enabled", FEATURES_ENABLED],
    ] as const) {
        test(`every browser GET page renders without [object Object] (${label})`, async () => {
            const f = await fixture(overrides);
            // Event streams stay open; /server/stats is the one 401-gated GET
            // route that answers a complete JSON payload.
            for (const path of [...GET_ROUTES, "/server/stats"]) {
                const response = await f.app.fetch(new Request(`${ORIGIN}${path}`, { headers: { cookie: `cp_session=${f.session}` } }));
                const text = await response.text();
                // A thrown toString trap surfaces as the dispatcher's 500 error
                // page; a route whose Docker call is unavailable may answer 503.
                expect({ path, internal: response.status === 500, object: text.includes("[object Object]") }).toEqual({
                    path,
                    internal: false,
                    object: false,
                });
            }
        }, 30_000);
    }
});
