import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hashPassword } from "../src/auth.ts";
import { createComposeProvider } from "../src/compose-provider.ts";
import { createDockerRunner } from "../src/docker.ts";
import { loadStackDetail } from "../src/status.ts";
import {
    ROLLBACK_TAG,
    UPDATER_EXIT,
    UPDATER_NAME,
    parseSelfInspect,
    parseUpdaterInspect,
    migrationRollbackCommands,
    rollbackCommands,
    updaterCommand,
    updaterRunArgs,
} from "../src/self-update.ts";
import { parseUpdaterArgs, runSelfUpdate, updaterEnvironment } from "../src/self-update-run.ts";

// Opt-in lifecycle check against a REAL but DISPOSABLE Docker Engine: project
// collisions by `name:` and `.env`, and SIGTERM during a deterministically
// delayed operation. It creates and removes containers, so it refuses to run
// unless every guard below proves the daemon is the lab one. Never run it on
// a host or production daemon, never in unattended CI. Use
// scripts/docker-lab/run.sh, which starts the lab daemon and sets:
//   COMPOSE_PANEL_TEST_DOCKER_LAB=1
//   DOCKER_HOST=unix:///<lab dir>/socket/docker.sock
// The lab dockerd carries the engine label `compose-panel-lab=1`; an empty
// daemon is required before the first mutation.
const LAB_LABEL = "compose-panel-lab=1";
const enabled = process.env.COMPOSE_PANEL_TEST_DOCKER_LAB === "1";
const IMAGE = "alpine:3.20";
const PASSWORD = "temporary-lab-password";
const USER = "cplaboperator";
const GRACE_MS = 15_000;
const DELAY_S = 6;
const PROJECTS = [
    "cp-qa-shared",
    "cp-qa-unique",
    "cp-qa-delayed",
    "cp-qa-self",
    "cp-qa-migrate",
    "cp-qa-scoped",
    "cp-qa-pull",
    "cp-qa-pullpolicy",
    "cp-qa-panel",
    "cp-qa-panel-migration",
    "cp-qa-metadata",
    "cp-qa-recreate",
    "cp-qa-check",
    "cp-qa-checkshared",
    "cp-qa-checkinv",
];
// A PID 1 that exits on SIGTERM, so `down` does not wait for the kill timeout.
const SERVICE = (name: string) => `  ${name}:\n    image: ${IMAGE}\n    command: ["sh", "-c", "trap 'exit 0' TERM; sleep 3600 & wait"]\n`;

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

/**
 * Refuse anything but the lab daemon. Runs before the first mutation and
 * throws (never skips) once the suite is opted in.
 */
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
    if ((await dockerOk(["ps", "-aq"])).trim() !== "") throw new Error("The lab daemon must start without containers; refusing.");
}

async function freePort(): Promise<number> {
    const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
    const port = probe.port!;
    await probe.stop(true);
    return port;
}

async function waitFor(check: () => boolean | Promise<boolean>, timeoutMs: number, what: string): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (await check()) return;
        await Bun.sleep(100);
    }
    throw new Error(`Timed out after ${timeoutMs} ms waiting for ${what}.`);
}

/** Names of the services that have a container in a project, sorted. */
async function projectServices(project: string): Promise<string[]> {
    const out = await dockerOk([
        "ps",
        "-a",
        "--filter",
        `label=com.docker.compose.project=${project}`,
        "--format",
        '{{.Label "com.docker.compose.service"}}',
    ]);
    return out
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean)
        .sort();
}

async function runningServices(project: string): Promise<string[]> {
    const out = await dockerOk([
        "ps",
        "--filter",
        `label=com.docker.compose.project=${project}`,
        "--filter",
        "status=running",
        "--format",
        '{{.Label "com.docker.compose.service"}}',
    ]);
    return out
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean)
        .sort();
}

/** The real panel process (`bun src/server.ts`) with captured output. */
class Panel {
    readonly origin: string;
    output = "";
    private cookies = new Map<string, string>();
    constructor(
        readonly proc: Bun.Subprocess<"ignore", "pipe", "pipe">,
        port: number,
    ) {
        this.origin = `http://127.0.0.1:${port}`;
        for (const stream of [proc.stdout, proc.stderr]) void this.collect(stream);
    }

    private async collect(stream: ReadableStream<Uint8Array>): Promise<void> {
        const decoder = new TextDecoder();
        for await (const chunk of stream) this.output += decoder.decode(chunk, { stream: true });
    }

    private cookieHeader(): string {
        return [...this.cookies].map(([key, value]) => `${key}=${value}`).join("; ");
    }

    private keepCookies(response: Response): void {
        for (const header of response.headers.getSetCookie()) {
            const [pair] = header.split(";");
            const index = pair!.indexOf("=");
            this.cookies.set(pair!.slice(0, index), pair!.slice(index + 1));
        }
    }

    async get(path: string): Promise<Response> {
        const response = await fetch(this.origin + path, { headers: { cookie: this.cookieHeader() }, redirect: "manual" });
        this.keepCookies(response);
        return response;
    }

    async post(path: string, fields: Record<string, string>): Promise<Response> {
        const response = await fetch(this.origin + path, {
            method: "POST",
            redirect: "manual",
            headers: { "content-type": "application/x-www-form-urlencoded", origin: this.origin, cookie: this.cookieHeader() },
            body: new URLSearchParams(fields).toString(),
        });
        this.keepCookies(response);
        return response;
    }

    private static csrf(html: string): string {
        const match = /name="csrf" value="([^"]+)"/.exec(html);
        if (!match) throw new Error("No CSRF token on the page.");
        return match[1]!;
    }

    async login(): Promise<void> {
        const page = await this.get("/login");
        const response = await this.post("/login", { csrf: Panel.csrf(await page.text()), user: USER, password: PASSWORD });
        expect(response.status).toBe(303);
    }

    /** POST an action the way the stack page form does, with its CSRF token. */
    async action(stack: string, action: string, extra: Record<string, string> = {}): Promise<Response> {
        const page = await this.get(`/stacks/${stack}`);
        expect(page.status).toBe(200);
        return this.post(`/stacks/${stack}/operations`, { csrf: Panel.csrf(await page.text()), action, ...extra });
    }

    /** Follow the operation stream until it reports a final status. */
    async operationResult(stack: string, timeoutMs: number): Promise<string> {
        const response = await fetch(`${this.origin}/stacks/${stack}/operations/events`, {
            headers: { cookie: this.cookieHeader() },
            signal: AbortSignal.timeout(timeoutMs),
        });
        expect(response.status).toBe(200);
        const decoder = new TextDecoder();
        let buffer = "";
        for await (const chunk of response.body!) {
            buffer += decoder.decode(chunk, { stream: true });
            let end: number;
            while ((end = buffer.indexOf("\n\n")) !== -1) {
                const frame = buffer.slice(0, end);
                buffer = buffer.slice(end + 2);
                const event = /^event: (.+)$/m.exec(frame)?.[1];
                const data = /^data: (.+)$/m.exec(frame)?.[1];
                if ((event === "done" || event === "snapshot") && data) {
                    const status = (JSON.parse(data) as { status?: string }).status;
                    // Leaving the for-await loop cancels the stream.
                    if (status && status !== "running" && status !== "none") return status;
                }
            }
        }
        throw new Error(`The operation stream of ${stack} ended without a final status.`);
    }
}

describe.skipIf(!enabled)("Docker lifecycle on a disposable lab daemon", () => {
    let lab = "";
    let stacks = "";
    let marker = "";
    let panel: Panel | undefined;
    let guardPassed = false;

    beforeAll(async () => {
        await assertLabDaemon();
        guardPassed = true;
        lab = await mkdtemp(join(tmpdir(), "compose-panel-lab-test-"));
        stacks = join(lab, "stacks");
        marker = join(lab, "delayed-up-started");
        const files: Record<string, string> = {
            "owner/compose.yaml": `name: cp-qa-shared\nservices:\n${SERVICE("witness")}`,
            "duplicate/compose.yaml": `name: cp-qa-shared\nservices:\n${SERVICE("intruder")}`,
            "duplicate-env/compose.yaml": `services:\n${SERVICE("intruder")}`,
            "duplicate-env/.env": "COMPOSE_PROJECT_NAME=cp-qa-shared\n",
            "unique/compose.yaml": `name: cp-qa-unique\nservices:\n${SERVICE("app")}`,
            "delayed/compose.yaml": `name: cp-qa-delayed\nservices:\n${SERVICE("app")}`,
            "pullable/compose.yaml": [
                "name: cp-qa-pull",
                "services:",
                `  remote:\n    image: ${IMAGE}\n    command: ["sh", "-c", "trap 'exit 0' TERM; sleep 3600 & wait"]`,
                `  extra:\n    image: localhost:5030/extra:1\n    command: ["sh", "-c", "trap 'exit 0' TERM; sleep 3600 & wait"]`,
                `  extra2:\n    image: localhost:5030/extra2:1\n    command: ["sh", "-c", "trap 'exit 0' TERM; sleep 3600 & wait"]`,
                "  local:\n    build: .",
                "  both:\n    image: cp-qa-pull-both:local\n    build: .",
                "",
            ].join("\n"),
            "pullable/Dockerfile": `FROM ${IMAGE}\nCMD ["sh", "-c", "trap 'exit 0' TERM; sleep 3600 & wait"]\n`,
            "pullpolicy/compose.yaml": [
                "name: cp-qa-pullpolicy",
                "services:",
                "  pinned:",
                "    image: localhost:5030/pinned:1",
                "    pull_policy: missing",
                `    command: ["sh", "-c", "trap 'exit 0' TERM; sleep 3600 & wait"]`,
                "  nevered:",
                "    image: localhost:5030/never:1",
                "    pull_policy: never",
                `    command: ["sh", "-c", "trap 'exit 0' TERM; sleep 3600 & wait"]`,
                "",
            ].join("\n"),
            "scoped/compose.yaml": [
                "name: cp-qa-scoped",
                "services:",
                `  db:\n    image: ${IMAGE}\n    command: ["sh", "-c", "trap 'exit 0' TERM; sleep 3600 & wait"]`,
                `  worker:\n    image: ${IMAGE}\n    depends_on: [db]\n    command: ["sh", "-c", "trap 'exit 0' TERM; sleep 3600 & wait"]`,
                `  web:\n    image: ${IMAGE}\n    depends_on: [db]\n    command: ["sh", "-c", "trap 'exit 0' TERM; sleep 3600 & wait"]`,
                "",
            ].join("\n"),
            "check/compose.yaml": [
                "name: cp-qa-check",
                "services:",
                `  stable:\n    image: localhost:5030/check-stable:1\n    command: ["sh", "-c", "trap 'exit 0' TERM; sleep 3600 & wait"]`,
                `  moved:\n    image: localhost:5030/check-moved:1\n    command: ["sh", "-c", "trap 'exit 0' TERM; sleep 3600 & wait"]`,
                `  gone:\n    image: localhost:5030/check-gone:1\n    command: ["sh", "-c", "trap 'exit 0' TERM; sleep 3600 & wait"]`,
                "  built:",
                "    image: cp-qa-check-built:local",
                "    build: .",
                "",
            ].join("\n"),
            "checkshared/compose.yaml": [
                "name: cp-qa-checkshared",
                "services:",
                `  edge:\n    image: localhost:5030/check-stable:1\n    command: ["sh", "-c", "trap 'exit 0' TERM; sleep 3600 & wait"]`,
                `  sidecar:\n    image: localhost:5030/check-stable:1\n    command: ["sh", "-c", "trap 'exit 0' TERM; sleep 3600 & wait"]`,
                "",
            ].join("\n"),
            "checkinv/compose.yaml": [
                "name: cp-qa-checkinv",
                "services:",
                `  moved:\n    image: localhost:5030/check-inv-moved:1\n    command: ["sh", "-c", "trap 'exit 0' TERM; sleep 3600 & wait"]`,
                "",
            ].join("\n"),
            "check/Dockerfile": `FROM ${IMAGE}\nCMD ["sh", "-c", "trap 'exit 0' TERM; sleep 3600 & wait"]\n`,
        };
        for (const [path, content] of Object.entries(files)) {
            await mkdir(join(stacks, path, ".."), { recursive: true });
            await writeFile(join(stacks, path), content);
        }

        // Clearly marked fixture: delegates every call to the real Docker CLI,
        // but holds `up` of cp-qa-delayed for a fixed time after writing a
        // marker, so SIGTERM lands during a real operation, deterministically.
        const realDocker = Bun.which("docker");
        if (!realDocker) throw new Error("docker CLI not found in PATH.");
        const wrapper = join(lab, "docker-slow");
        await writeFile(
            wrapper,
            [
                "#!/bin/sh",
                "# Lab fixture: delays `compose ... -p cp-qa-delayed ... up` only.",
                'case " $* " in',
                `  *" -p cp-qa-delayed "*" up -d "*) : > '${marker}'; sleep ${DELAY_S} ;;`,
                "esac",
                `exec '${realDocker}' "$@"`,
                "",
            ].join("\n"),
        );
        await chmod(wrapper, 0o700);

        // Only when missing: `docker pull` revalidates against the registry even
        // when the image is present, so an unconditional pull turns a Docker Hub
        // rate limit into a suite failure for an image the lab already preloads
        // (scripts/docker-lab/run.sh).
        if ((await docker(["image", "inspect", IMAGE])).code !== 0) await dockerOk(["pull", IMAGE], 180_000);

        // One lab registry for the suite, seeded with images built here. The
        // pull tests below then need neither Docker Hub nor a public tag, so a
        // registry rate limit cannot fail them. `registry:2` is preloaded by
        // scripts/docker-lab/run.sh. It binds all interfaces *inside* the lab so
        // the outer loopback mapping added by that script can reach it: the
        // remote image check runs the buildx client in this process.
        await dockerOk(
            ["run", "-d", "--name", "cp-qa-lab-registry", "-p", "5030:5000", "-e", "REGISTRY_STORAGE_DELETE_ENABLED=true", "registry:2"],
            180_000,
        );
        for (const name of ["extra", "extra2"]) {
            const dir = join(lab, "registry-seed", name);
            await mkdir(dir, { recursive: true });
            await writeFile(join(dir, "marker"), `${name}\n`);
            // alpine, not scratch: these services are started by Up later, so
            // they need a shell. The base is the preloaded local image.
            await writeFile(join(dir, "Dockerfile"), `FROM ${IMAGE}\nRUN echo ${name} > /marker\n`);
            await dockerOk(["build", "-q", "-t", `localhost:5030/${name}:1`, dir], 180_000);
            const ref = `localhost:5030/${name}:1`;
            await waitFor(async () => (await docker(["push", "-q", ref])).code === 0, 60_000, "the lab registry to accept a push");
            // Leave the image only in the registry, so a scoped pull has something
            // real to download.
            await docker(["rmi", ref]);
        }
        // Images for the remote image check: one that stays put, one whose tag
        // is republished, one whose tag is deleted, and one built locally.
        // Publishing then pulling from the registry makes the recorded local
        // digest real, which is what the check compares against.
        const seedCheckImage = async (name: string, marker: string): Promise<string> => {
            const dir = join(lab, "check-seed", name, marker);
            await mkdir(dir, { recursive: true });
            await writeFile(join(dir, "marker"), `${marker}\n`);
            await writeFile(join(dir, "Dockerfile"), `FROM ${IMAGE}\nCOPY marker /built-marker\n`);
            const ref = `localhost:5030/${name}:1`;
            await dockerOk(["build", "-q", "-t", ref, dir], 180_000);
            await waitFor(async () => (await docker(["push", "-q", ref])).code === 0, 60_000, "the lab registry to accept a push");
            await docker(["rmi", ref]);
            await dockerOk(["pull", "-q", ref], 120_000);
            return ref;
        };
        await seedCheckImage("check-stable", "stable");
        await seedCheckImage("check-gone", "gone");
        const moved = await seedCheckImage("check-moved", "old");
        const oldMovedId = (await dockerOk(["image", "inspect", moved, "--format", "{{.Id}}"])).trim();
        // Republish the same tag with different content. The new build carries
        // another local repository tag, so the local `check-moved:1` tag can be
        // put back on the old image afterwards: the registry moves, the local
        // tag does not, which is exactly the state the check must detect.
        const movedNext = "localhost:5030/check-moved-v2:1";
        const movedDir = join(lab, "check-seed", "check-moved", "new");
        await mkdir(movedDir, { recursive: true });
        await writeFile(join(movedDir, "marker"), "new\n");
        await writeFile(join(movedDir, "Dockerfile"), `FROM ${IMAGE}\nCOPY marker /built-marker\n`);
        await dockerOk(["build", "-q", "-t", movedNext, movedDir], 180_000);
        await waitFor(async () => (await docker(["push", "-q", movedNext])).code === 0, 60_000, "the lab registry to accept the new image");
        await dockerOk(["tag", movedNext, moved]);
        await waitFor(
            async () => (await docker(["push", "-q", moved])).code === 0,
            60_000,
            "the lab registry to accept the republished tag",
        );
        await dockerOk(["tag", oldMovedId, moved]);
        await docker(["rmi", movedNext]);
        // A second moved tag belongs only to the cross-stack inventory test, so
        // the stack-scoped check above cannot consume its initial state first.
        const invMoved = await seedCheckImage("check-inv-moved", "old");
        const oldInvMovedId = (await dockerOk(["image", "inspect", invMoved, "--format", "{{.Id}}"])).trim();
        const invMovedNext = "localhost:5030/check-inv-moved-v2:1";
        const invMovedDir = join(lab, "check-seed", "check-inv-moved", "new");
        await mkdir(invMovedDir, { recursive: true });
        await writeFile(join(invMovedDir, "marker"), "new\n");
        await writeFile(join(invMovedDir, "Dockerfile"), `FROM ${IMAGE}\nCOPY marker /built-marker\n`);
        await dockerOk(["build", "-q", "-t", invMovedNext, invMovedDir], 180_000);
        await waitFor(
            async () => (await docker(["push", "-q", invMovedNext])).code === 0,
            60_000,
            "the lab registry to accept the inventory image",
        );
        await dockerOk(["tag", invMovedNext, invMoved]);
        await waitFor(
            async () => (await docker(["push", "-q", invMoved])).code === 0,
            60_000,
            "the lab registry to accept the republished inventory tag",
        );
        await dockerOk(["tag", oldInvMovedId, invMoved]);
        await docker(["rmi", invMovedNext]);
        // Delete the registry tag of `check-gone`, keeping the local image: the
        // check must report `unknown` (not found), not an invented verdict.
        const goneDigest = JSON.parse(
            (await dockerOk(["image", "inspect", "--format", "{{json .RepoDigests}}", "localhost:5030/check-gone:1"])).trim(),
        ) as string[];
        const goneManifest = goneDigest.find((entry) => entry.startsWith("localhost:5030/check-gone@"))?.split("@")[1];
        if (!goneManifest) throw new Error("The lab registry did not record a digest for check-gone.");
        await waitFor(
            async () =>
                (
                    await fetch(`http://127.0.0.1:5030/v2/check-gone/manifests/${goneManifest}`, {
                        method: "DELETE",
                        headers: {
                            Accept: "application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.v2+json",
                        },
                    })
                ).ok,
            30_000,
            "the lab registry to delete the check-gone tag",
        );
        // The owner project exists before the panel starts, created by the CLI.
        await dockerOk(["compose", "-f", join(stacks, "owner/compose.yaml"), "up", "-d"]);
        await dockerOk(["compose", "-p", "cp-qa-check", "-f", join(stacks, "check/compose.yaml"), "up", "-d", "--build"], 180_000);
        await dockerOk(["compose", "-p", "cp-qa-checkshared", "-f", join(stacks, "checkshared/compose.yaml"), "up", "-d"], 180_000);
        await dockerOk(["compose", "-p", "cp-qa-checkinv", "-f", join(stacks, "checkinv/compose.yaml"), "up", "-d"], 180_000);

        const port = await freePort();
        const proc = Bun.spawn([process.execPath, "src/server.ts"], {
            cwd: join(import.meta.dir, ".."),
            stdin: "ignore",
            stdout: "pipe",
            stderr: "pipe",
            env: {
                ...process.env,
                STACKS_DIR: stacks,
                PORT: String(port),
                COMPOSE_PANEL_ADMIN_USER: USER,
                COMPOSE_PANEL_ADMIN_PASSWORD_HASH: await hashPassword(PASSWORD),
                COMPOSE_PANEL_DOCKER_PATH: wrapper,
                COMPOSE_PANEL_AUDIT_DIR: join(lab, "audit"),
                COMPOSE_PANEL_SHUTDOWN_GRACE_MS: String(GRACE_MS),
            },
        });
        panel = new Panel(proc, port);
        await waitFor(
            async () => {
                if (proc.exitCode !== null) throw new Error(`The panel exited during startup:\n${panel!.output}`);
                try {
                    return (await fetch(`${panel!.origin}/health/live`)).ok;
                } catch {
                    return false;
                }
            },
            20_000,
            "the panel to listen",
        );
        await panel.login();
    }, 240_000);

    afterAll(async () => {
        if (panel && panel.proc.exitCode === null) panel.proc.kill("SIGKILL");
        // Only remove what this suite created, and only on the verified lab daemon.
        if (guardPassed) {
            await docker(["rm", "-f", "cp-qa-lab-registry"]);
            for (const project of PROJECTS) await docker(["compose", "-p", project, "down", "--remove-orphans", "--timeout", "2"]);
        }
        if (lab) await rm(lab, { recursive: true, force: true });
    }, 60_000);

    test("refuses to take over an existing project by name: or .env, and creates a unique one", async () => {
        const p = panel!;
        expect(await projectServices("cp-qa-shared")).toEqual(["witness"]);

        const byName = await p.action("duplicate", "up");
        expect(byName.status).toBe(409);
        expect(await byName.text()).toContain("already used by another stack");
        const byEnv = await p.action("duplicate-env", "up");
        expect(byEnv.status).toBe(409);
        // Destructive actions on a collision stay refused too.
        expect((await p.action("duplicate", "down")).status).toBe(409);
        expect(await projectServices("cp-qa-shared")).toEqual(["witness"]);
        expect(await runningServices("cp-qa-shared")).toEqual(["witness"]);

        const unique = await p.action("unique", "up");
        expect(unique.status).toBe(303);
        expect(await p.operationResult("unique", 60_000)).toBe("succeeded");
        expect(await runningServices("cp-qa-unique")).toEqual(["app"]);
        // Still manageable by the plain CLI, without the panel or its -p.
        const cli = await dockerOk(["compose", "-f", join(stacks, "unique/compose.yaml"), "ps", "-q"]);
        expect(cli.trim()).not.toBe("");
        expect(await projectServices("cp-qa-shared")).toEqual(["witness"]);
    }, 90_000);

    test("the real server lists a container outside any stack (production wiring)", async () => {
        // Regression: src/server.ts once gave the container inspector no runner,
        // so Other containers reported Docker as unreachable.
        await dockerOk(["run", "-d", "--name", "cp-qa-standalone", IMAGE, "sleep", "3600"]);
        try {
            const page = await panel!.get("/containers?state=all");
            expect(page.status).toBe(200);
            expect(await page.text()).toContain("cp-qa-standalone");
        } finally {
            await docker(["rm", "-f", "cp-qa-standalone"]);
        }
    }, 60_000);

    test("network membership and DNS aliases appear on the real container detail page", async () => {
        const network = (await dockerOk(["network", "create", "cp-qa-inspection"])).trim();
        let id = "";
        try {
            id = (await dockerOk(["run", "-d", "--network", network, "--network-alias", "demo-db", IMAGE, "sleep", "3600"])).trim();
            const raw = JSON.parse(await dockerOk(["container", "inspect", "--", id]));
            const ipv4 = raw[0].NetworkSettings.Networks["cp-qa-inspection"].IPAddress;
            expect(ipv4).toMatch(/^\d+\.\d+\.\d+\.\d+$/);
            const response = await panel!.get(`/containers/${id}`);
            expect(response.status).toBe(200);
            const html = await response.text();
            for (const value of ["cp-qa-inspection", ipv4, "demo-db"]) {
                expect(html).toContain(`<code>${value}</code>`);
            }
            // Re-read after detachment: stale membership and IPv4 must disappear.
            await dockerOk(["network", "disconnect", network, id]);
            const detached = await panel!.get(`/containers/${id}`);
            expect(detached.status).toBe(200);
            const detachedHtml = await detached.text();
            expect(detachedHtml).not.toContain("<code>cp-qa-inspection</code>");
            expect(detachedHtml).not.toContain(`<code>${ipv4}</code>`);
        } finally {
            if (id) await docker(["rm", "-f", id]);
            await docker(["network", "rm", network]);
        }
    }, 60_000);

    test("pulling by tag records the multi-platform index digest in RepoDigests (ADR 0018)", async () => {
        // The release publishes the index digest; the panel compares it with
        // RepoDigests, never with the local image ID. IMAGE is multi-platform.
        // `scripts/docker-lab/run.sh` may seed this tag from the outer cache, and
        // a cached tag can predate the registry's current one, so pull it again:
        // the recorded digest must describe the registry state it was read from.
        await dockerOk(["pull", "-q", IMAGE], 180_000);
        const index = JSON.parse(
            (await dockerOk(["buildx", "imagetools", "inspect", IMAGE, "--format", "{{json .Manifest.Digest}}"], 60_000)).trim(),
        ) as string;
        expect(index).toMatch(/^sha256:[0-9a-f]{64}$/);
        const repoDigests = JSON.parse(
            (await dockerOk(["image", "inspect", "--format", "{{json .RepoDigests}}", IMAGE])).trim(),
        ) as string[];
        expect(repoDigests).toContain(`alpine@${index}`);
    }, 90_000);

    test("self-update installs only the approved image, keeps the previous one for rollback, and touches nothing else (ADR 0018)", async () => {
        // Clearly marked fixture: a registry inside the lab daemon gives real
        // RepoDigests; a stand-in "panel" service with a health check and the
        // lab socket mounted like the real deployment, next to another service
        // that must not be touched. The updater logic runs in this process
        // (not in its container) against the lab daemon.
        await dockerOk(["run", "-d", "--name", "cp-qa-registry", "-p", "127.0.0.1:5000:5000", "registry:2"], 180_000);
        const repo = "localhost:5000/cp-qa-self";
        const ref = `${repo}:current`;
        const digestOf = async (image: string) => {
            const digests = JSON.parse(
                (await dockerOk(["image", "inspect", "--format", "{{json .RepoDigests}}", image])).trim(),
            ) as string[];
            const found = digests.find((value) => value.startsWith(`${repo}@`));
            if (!found) throw new Error(`No ${repo} digest for ${image}.`);
            return found;
        };
        const imageIdOf = async (image: string) =>
            JSON.parse((await dockerOk(["image", "inspect", "--format", "{{json .Id}}", image])).trim()) as string;
        await dockerOk(["tag", IMAGE, ref]);
        await waitFor(async () => (await docker(["push", ref])).code === 0, 30_000, "the lab registry to accept a push");

        const dir = join(lab, "self");
        await mkdir(dir, { recursive: true });
        const command = `["sh", "-c", "trap 'exit 0' TERM; sleep 3600 & wait"]`;
        await writeFile(
            join(dir, "compose.yaml"),
            [
                "name: cp-qa-self",
                "services:",
                "  panel:",
                `    image: ${ref}`,
                `    command: ${command}`,
                '    environment: ["MARKER=${CP_QA_MARKER}"]',
                '    volumes: ["/lab/docker.sock:/var/run/docker.sock"]',
                '    healthcheck: { test: ["CMD", "true"], interval: 1s, timeout: 1s, retries: 3 }',
                "  other:",
                `    image: ${IMAGE}`,
                `    command: ${command}`,
                "",
            ].join("\n"),
        );
        // Interpolation comes from an explicit env file, recorded by Compose.
        await writeFile(join(dir, "deploy.env"), "CP_QA_MARKER=from-env-file\n");
        await dockerOk(["compose", "--env-file", join(dir, "deploy.env"), "-f", join(dir, "compose.yaml"), "up", "-d"]);
        const idOf = async (service: string) =>
            (
                await dockerOk([
                    "ps",
                    "-q",
                    "--no-trunc",
                    "--filter",
                    "label=com.docker.compose.project=cp-qa-self",
                    "--filter",
                    `label=com.docker.compose.service=${service}`,
                ])
            ).trim();
        const oldPanel = await idOf("panel");
        const other = await idOf("other");
        const previous = await imageIdOf(ref);

        // A new release behind the same tag, pushed then present locally with its digest.
        await dockerOk(["container", "create", "--name", "cp-qa-self-src", IMAGE]);
        await dockerOk(["commit", "--change", "LABEL org.opencontainers.image.version=9.9.9", "cp-qa-self-src", ref]);
        await dockerOk(["container", "rm", "cp-qa-self-src"]);
        await dockerOk(["push", ref]);
        const target = await imageIdOf(ref);
        const digest = await digestOf(ref);
        expect(target).not.toBe(previous);

        const support = parseSelfInspect(await dockerOk(["container", "inspect", oldPanel]), oldPanel);
        if (support.kind !== "ready") throw new Error(support.reason);
        expect(support.identity.workingDir).toBe(dir);
        expect(support.identity.imageId).toBe(previous);

        expect(support.identity.envFiles).toEqual([join(dir, "deploy.env")]);
        // The updater image's ENV (simulated here) must not win over --env-file.
        const runner = createDockerRunner({
            timeoutMs: 60_000,
            env: updaterEnvironment({ ...process.env, CP_QA_MARKER: "from-image-env" }),
        });
        const deps = {
            runner,
            provider: createComposeProvider({ runner }),
            log: () => {},
            write: () => {},
            fileExists: (path: string) => Bun.file(path).exists(),
            sleep: (ms: number) => Bun.sleep(ms),
            now: () => Date.now(),
            pollMs: 500,
            readyTimeoutMs: 60_000,
        };
        const argsFor = (targetImageId: string, expectedDigest: string) =>
            parseUpdaterArgs(updaterCommand(support.identity, { targetImageId, expectedDigest }));
        // Refused before anything changes: a target the tag no longer points
        // to, and a digest the image does not carry.
        expect(await runSelfUpdate(argsFor(previous, digest), deps)).toBe(UPDATER_EXIT.refused);
        expect(await runSelfUpdate(argsFor(target, `${repo}@sha256:${"0".repeat(64)}`), deps)).toBe(UPDATER_EXIT.refused);
        expect(await idOf("panel")).toBe(oldPanel);

        expect(await runSelfUpdate(argsFor(target, digest), deps)).toBe(UPDATER_EXIT.updated);
        const newPanel = await idOf("panel");
        expect(newPanel).not.toBe(oldPanel);
        expect(JSON.parse((await dockerOk(["container", "inspect", "--format", "{{json .Image}}", newPanel])).trim())).toBe(target);
        expect(await idOf("other")).toBe(other);
        const env = JSON.parse((await dockerOk(["container", "inspect", "--format", "{{json .Config.Env}}", newPanel])).trim()) as string[];
        expect(env).toContain("MARKER=from-env-file");
        expect(await imageIdOf(ROLLBACK_TAG)).toBe(previous);

        // The documented rollback, without download or file edit, brings the
        // previous image back.
        const [retag, , up] = rollbackCommands(support.identity, previous);
        expect(retag).toBe(`docker image tag ${previous} ${ref}`);
        expect(up).toContain("up -d --no-deps --no-build --pull never panel");
        await dockerOk(["image", "tag", ROLLBACK_TAG, ref]);
        await dockerOk([
            "compose",
            "-p",
            "cp-qa-self",
            "--project-directory",
            dir,
            "--env-file",
            join(dir, "deploy.env"),
            "-f",
            join(dir, "compose.yaml"),
            "up",
            "-d",
            "--no-deps",
            "--no-build",
            "--pull",
            "never",
            "panel",
        ]);
        expect(JSON.parse((await dockerOk(["container", "inspect", "--format", "{{json .Image}}", await idOf("panel")])).trim())).toBe(
            previous,
        );
        await docker(["rm", "-f", "cp-qa-registry"]);
    }, 240_000);

    test("migration switches a local-build deployment to the official image and preserves rollback state (ADR 0069)", async () => {
        // Clearly marked fixture: ghcr.io resolves to a registry inside the
        // disposable daemon (scripts/docker-lab/run.sh), so the digest shape
        // and Compose replacement are real without contacting the public registry.
        await dockerOk(["run", "-d", "--name", "cp-qa-ghcr", "-p", "80:5000", "registry:2"], 180_000);
        const official = "ghcr.io/lekoala/compose-panel:latest";
        await dockerOk(["tag", IMAGE, official]);
        await waitFor(async () => (await docker(["push", official])).code === 0, 60_000, "the lab ghcr.io stand-in to accept a push");
        const target = JSON.parse((await dockerOk(["image", "inspect", "--format", "{{json .Id}}", official])).trim()) as string;
        const digests = JSON.parse(
            (await dockerOk(["image", "inspect", "--format", "{{json .RepoDigests}}", official])).trim(),
        ) as string[];
        const digest = digests.find((value) => value.startsWith("ghcr.io/lekoala/compose-panel@"));
        if (!digest) throw new Error("The ghcr.io stand-in did not record an official-image digest.");

        const dir = join(lab, "migrate");
        await mkdir(dir, { recursive: true });
        const command = `["sh", "-c", "trap 'exit 0' TERM; sleep 3600 & wait"]`;
        const original = [
            "name: cp-qa-migrate",
            "services:",
            "  panel:",
            "    build:",
            "      context: .",
            "      dockerfile: Dockerfile",
            "    image: compose-panel:local",
            `    command: ${command}`,
            '    volumes: ["/lab/docker.sock:/var/run/docker.sock"]',
            '    healthcheck: { test: ["CMD", "true"], interval: 1s, timeout: 1s, retries: 3 }',
            "",
        ].join("\n");
        await writeFile(join(dir, "Dockerfile"), `FROM ${IMAGE}\nLABEL cp-qa-local=1\n`);
        await writeFile(join(dir, "compose.yaml"), original);
        await dockerOk(["compose", "-f", join(dir, "compose.yaml"), "up", "-d", "--build"], 180_000);
        const idOf = async () =>
            (
                await dockerOk([
                    "ps",
                    "-q",
                    "--no-trunc",
                    "--filter",
                    "label=com.docker.compose.project=cp-qa-migrate",
                    "--filter",
                    "label=com.docker.compose.service=panel",
                ])
            ).trim();
        const oldPanel = await idOf();
        const previous = JSON.parse((await dockerOk(["container", "inspect", "--format", "{{json .Image}}", oldPanel])).trim()) as string;
        expect(previous).not.toBe(target);

        const support = parseSelfInspect(await dockerOk(["container", "inspect", oldPanel]), oldPanel);
        if (support.kind !== "ready") throw new Error(support.reason);
        const runner = createDockerRunner({ timeoutMs: 60_000, env: updaterEnvironment(process.env) });
        const args = parseUpdaterArgs(
            updaterCommand(support.identity, {
                targetImageId: target,
                expectedDigest: digest,
                migrateToOfficial: true,
                targetReference: official,
            }),
        );
        const code = await runSelfUpdate(args, {
            runner,
            provider: createComposeProvider({ runner }),
            log: () => {},
            write: () => {},
            fileExists: (path: string) => Bun.file(path).exists(),
            sleep: (ms: number) => Bun.sleep(ms),
            now: () => Date.now(),
            pollMs: 500,
            readyTimeoutMs: 60_000,
        });
        expect(code).toBe(UPDATER_EXIT.updated);

        const migrated = await Bun.file(join(dir, "compose.yaml")).text();
        expect(migrated).toContain(`image: ${official}`);
        expect(migrated).not.toContain("build:");
        expect(await Bun.file(`${join(dir, "compose.yaml")}.before-official-image`).text()).toBe(original);
        const newPanel = await idOf();
        expect(newPanel).not.toBe(oldPanel);
        expect(JSON.parse((await dockerOk(["container", "inspect", "--format", "{{json .Image}}", newPanel])).trim())).toBe(target);
        expect(JSON.parse((await dockerOk(["image", "inspect", "--format", "{{json .Id}}", ROLLBACK_TAG])).trim())).toBe(previous);

        // The documented migration rollback restores the compose file before re-tagging the local image.
        const rollback = migrationRollbackCommands(support.identity, `${join(dir, "compose.yaml")}.before-official-image`, previous);
        expect(rollback[0]).toContain("compose.yaml.before-official-image");
        await writeFile(join(dir, "compose.yaml"), original);
        await dockerOk(["image", "tag", ROLLBACK_TAG, "compose-panel:local"]);
        await dockerOk([
            "compose",
            "-p",
            "cp-qa-migrate",
            "--project-directory",
            dir,
            "-f",
            join(dir, "compose.yaml"),
            "up",
            "-d",
            "--no-deps",
            "--no-build",
            "--pull",
            "never",
            "panel",
        ]);
        expect(JSON.parse((await dockerOk(["container", "inspect", "--format", "{{json .Image}}", await idOf()])).trim())).toBe(previous);
        await docker(["rm", "-f", "cp-qa-ghcr"]);
    }, 300_000);

    test("scoped restart/up, start and filtered logs against real Compose (ADR 0019-0021)", async () => {
        const p = panel!;
        const compose = (args: string[]) => dockerOk(["compose", "-p", "cp-qa-scoped", ...args]);
        expect((await p.action("scoped", "up")).status).toBe(303);
        expect(await p.operationResult("scoped", 60_000)).toBe("succeeded");
        expect(await runningServices("cp-qa-scoped")).toEqual(["db", "web", "worker"]);

        // Start (ADR 0019): stopped containers come back without recreation.
        expect((await p.action("scoped", "stop")).status).toBe(303);
        expect(await p.operationResult("scoped", 60_000)).toBe("succeeded");
        expect(await runningServices("cp-qa-scoped")).toEqual([]);
        expect((await p.action("scoped", "start")).status).toBe(303);
        expect(await p.operationResult("scoped", 60_000)).toBe("succeeded");
        expect(await runningServices("cp-qa-scoped")).toEqual(["db", "web", "worker"]);

        // Scoped restart (ADR 0021): `--no-deps` leaves the dependent stopped.
        await compose(["stop", "worker"]);
        expect(await runningServices("cp-qa-scoped")).toEqual(["db", "web"]);
        expect((await p.action("scoped", "restart", { service: "db" })).status).toBe(303);
        expect(await p.operationResult("scoped", 60_000)).toBe("succeeded");
        expect(await runningServices("cp-qa-scoped")).toEqual(["db", "web"]);

        // Scoped up (ADR 0021): the dependency is not started implicitly.
        await compose(["stop", "web", "db"]);
        expect(await runningServices("cp-qa-scoped")).toEqual([]);
        expect((await p.action("scoped", "up", { service: "web" })).status).toBe(303);
        expect(await p.operationResult("scoped", 60_000)).toBe("succeeded");
        expect(await runningServices("cp-qa-scoped")).toEqual(["web"]);

        // Filtered one-shot logs (ADR 0020): the `--` separator works here.
        const logs = await p.get("/stacks/scoped/logs?service=web&tail=100");
        expect(logs.status).toBe(200);
        expect(logs.headers.get("content-type")).toContain("text/plain");

        // Discovery and refusals through the real CLI. Order is Compose's own;
        // the panel only needs exact membership.
        const runner = createDockerRunner({ timeoutMs: 60_000 });
        const provider = createComposeProvider({ runner });
        const dir = join(stacks, "scoped");
        const discovered = await provider.listServices({ project: "cp-qa-scoped", composeFile: join(dir, "compose.yaml"), cwd: dir });
        expect([...(discovered ?? [])].sort()).toEqual(["db", "web", "worker"]);
        expect((await p.action("scoped", "restart", { service: "missing" })).status).toBe(409);
        expect((await p.action("scoped", "down", { service: "web" })).status).toBe(400);
        expect(await runningServices("cp-qa-scoped")).toEqual(["web"]);
    }, 180_000);

    test("deployed OCI metadata stays on the running image after a local tag changes (ADR 0023)", async () => {
        const dir = join(stacks, "metadata");
        await mkdir(dir);
        const composeFile = join(dir, "compose.yaml");
        await writeFile(join(dir, ".env"), "APP_VERSION=declared-version\n");
        await writeFile(
            composeFile,
            "name: cp-qa-metadata\nservices:\n  app:\n    image: cp-qa-metadata:local\n    labels:\n      stack.version: ${APP_VERSION}\n",
        );
        const build = async (version: string) => {
            await writeFile(
                join(dir, "Dockerfile"),
                `FROM ${IMAGE}\nLABEL org.opencontainers.image.version="${version}" org.opencontainers.image.revision="commit-${version}"\nCMD ["sleep", "3600"]\n`,
            );
            await dockerOk(["build", "-t", "cp-qa-metadata:local", dir], 120_000);
        };
        await build("1");
        await dockerOk(["compose", "-f", composeFile, "up", "-d"]);
        await build("2");
        const detail = await loadStackDetail(stacks, "metadata", createComposeProvider({ runner: createDockerRunner() }));
        expect(detail.declared).toEqual({ app: { "stack.version": "declared-version" } });
        expect(detail.deployed).toHaveLength(1);
        expect(detail.deployed![0]!.version).toBe("1");
        expect(detail.deployed![0]!.revision).toBe("commit-1");
        expect(detail.deployed![0]!.digests).toEqual([]);
        expect(detail.updates?.app?.to.version).toBe("2");
        const provider = createComposeProvider({ runner: createDockerRunner() });
        const verified = join(dir, "verified.env");
        await writeFile(verified, "APP_VERSION=verified\n");
        // Invalid implicit interpolation must not affect ps/images when a
        // different verified source, or an absent default file, is selected.
        await writeFile(join(dir, ".env"), "BROKEN=${\n");
        for (const envFile of [verified, undefined]) {
            const target = { project: "cp-qa-metadata", composeFile, cwd: dir, envFile };
            expect((await provider.projectServices(target)).code).toBe(0);
            expect((await provider.projectImages(target)).code).toBe(0);
        }
    }, 240_000);

    test("recreate pending follows .env and env_file changes, survives Restart and clears on Up (ADR 0032)", async () => {
        const p = panel!;
        const dir = join(stacks, "recreate");
        await mkdir(dir);
        await writeFile(join(dir, "app.env"), "FROM_FILE=one\n");
        await writeFile(
            join(dir, "compose.yaml"),
            [
                "name: cp-qa-recreate",
                "services:",
                SERVICE("app").trimEnd(),
                "    environment:",
                "      MODE: ${MODE:-a}",
                SERVICE("envfile").trimEnd(),
                "    env_file: app.env",
                SERVICE("parent").trimEnd(),
                SERVICE("joined").trimEnd(),
                "    network_mode: service:parent",
                SERVICE("shared").trimEnd(),
                "    volumes_from: [parent]",
                SERVICE("inline").trimEnd(),
                "    configs:",
                "      - source: inline",
                "        target: /inline.txt",
                "configs:",
                "  inline:",
                "    content: ${INLINE:-x}",
                "",
            ].join("\n"),
        );
        await dockerOk(["compose", "-f", join(dir, "compose.yaml"), "up", "-d"]);
        const provider = createComposeProvider({ runner: createDockerRunner() });
        expect((await provider.detect()).configHashes).toBe(true); // the lab Compose must be 5.5.0+
        const pending = async () => [...((await loadStackDetail(stacks, "recreate", provider)).recreatePending ?? [])].sort();

        // Freshly created, including services joined to another container's
        // namespaces or volumes, whose hashes Compose resolves differently.
        expect(await pending()).toEqual([]);
        expect(await (await p.get("/stacks/recreate")).text()).not.toContain("data-recreate-pending");

        await writeFile(join(dir, ".env"), "MODE=b\nINLINE=y\n");
        await writeFile(join(dir, "app.env"), "FROM_FILE=two\n");
        // The inline config change is the documented gap: not hashed, not marked.
        expect(await pending()).toEqual(["app", "envfile"]);
        expect(await (await p.get("/stacks/recreate")).text()).toContain("data-recreate-pending");

        expect((await p.action("recreate", "restart", { service: "app" })).status).toBe(303);
        expect(await p.operationResult("recreate", 60_000)).toBe("succeeded");
        expect(await pending()).toEqual(["app", "envfile"]);

        expect((await p.action("recreate", "up")).status).toBe(303);
        expect(await p.operationResult("recreate", 120_000)).toBe("succeeded");
        expect(await pending()).toEqual([]);
    }, 240_000);

    test("a scoped pull selects one service and downloads only its images (ADR 0041)", async () => {
        const p = panel!;
        const present = async (image: string) => (await docker(["image", "inspect", image])).code === 0;
        // Both tags were pushed to the lab registry and removed locally in
        // setup, so a scoped pull is the only way they appear. The fixture has
        // one image per service and no lifecycle hooks: Compose may also pull a
        // selected service's own hook images, which the panel cannot narrow
        // further.
        expect(await present("localhost:5030/extra:1")).toBe(false);
        expect(await present("localhost:5030/extra2:1")).toBe(false);
        expect((await p.action("pullable", "pull", { service: "extra" })).status).toBe(303);
        expect(await p.operationResult("pullable", 120_000)).toBe("succeeded");
        expect(await present("localhost:5030/extra:1")).toBe(true);
        // Another service of the same stack is untouched.
        expect(await present("localhost:5030/extra2:1")).toBe(false);
        // The operation is recorded against the service, and no container is created.
        expect(await runningServices("cp-qa-pull")).toEqual([]);
        const all = await dockerOk(["ps", "-a", "--filter", "label=com.docker.compose.project=cp-qa-pull", "--format", "{{.Names}}"]);
        expect(all.trim()).toBe("");
    }, 240_000);

    test("Pull refreshes an already present versioned tag despite pull_policy: missing or never (ADR 0041)", async () => {
        const p = panel!;
        const imageId = async (ref: string) => (await dockerOk(["image", "inspect", ref, "--format", "{{.Id}}"])).trim();
        // No Hub image and no registry tag API: build two scratch images,
        // publish v2 under the service reference, then retag the daemon locally
        // to v1. That is exactly what a republished tag looks like from the
        // daemon's side — a present tag whose registry content moved on.
        const build = async (dir: string, marker: string, tag: string) => {
            await mkdir(dir, { recursive: true });
            await writeFile(join(dir, "marker"), marker);
            await writeFile(join(dir, "Dockerfile"), "FROM scratch\nCOPY marker /marker\n");
            await dockerOk(["build", "-q", "-t", tag, dir], 180_000);
        };
        for (const { service, ref } of [
            { service: "pinned", ref: "localhost:5030/pinned:1" },
            { service: "nevered", ref: "localhost:5030/never:1" },
        ]) {
            const root = join(lab, "policy", service);
            await build(join(root, "v2"), "new", ref);
            await dockerOk(["push", "-q", ref], 180_000);
            await build(join(root, "v1"), "old", `localhost:5030/stale-${service}:1`);
            await dockerOk(["tag", `localhost:5030/stale-${service}:1`, ref]);
            const first = await imageId(ref);
            // Without --policy always, Compose skips a present versioned tag
            // under `missing`, and always under `never`: the pull succeeds
            // and downloads nothing.
            const skipped = await docker(
                ["compose", "-p", "cp-qa-pullpolicy", "-f", join(stacks, "pullpolicy", "compose.yaml"), "pull", service],
                120_000,
            );
            expect(skipped.code).toBe(0);
            expect(await imageId(ref)).toBe(first);
            // The panel's explicit Pull means "refresh now", even when the
            // service declares pull_policy: never.
            expect((await p.action("pullpolicy", "pull", { service })).status).toBe(303);
            expect(await p.operationResult("pullpolicy", 120_000)).toBe("succeeded");
            expect(await imageId(ref)).not.toBe(first);
        }
    }, 300_000);

    test("Check compares the registry digest with the recorded local one, without pulling (ADR 0041)", async () => {
        const p = panel!;
        const check = async (): Promise<Response> => {
            const page = await p.get("/stacks/check");
            expect(page.status).toBe(200);
            const csrf = /name="csrf" value="([^"]+)"/.exec(await page.text())![1]!;
            return p.post("/stacks/check/image-check", { csrf });
        };
        const html = async (): Promise<string> => (await p.get("/stacks/check")).text();
        const count = (text: string, kind: string): number => (text.match(new RegExp(`data-remote="${kind}"`, "g")) ?? []).length;
        const imageId = async (ref: string) => (await dockerOk(["image", "inspect", ref, "--format", "{{.Id}}"])).trim();

        const before = await imageId("localhost:5030/check-moved:1");
        expect((await check()).status).toBe(303);
        // The check runs in the background; the page reloads until the verdict
        // is stored.
        await waitFor(async () => count(await html(), "update-available") === 1, 90_000, "the stored check result");
        const first = await html();
        expect(count(first, "up-to-date")).toBe(1);
        expect(count(first, "update-available")).toBe(1);
        expect(count(first, "not-tracked")).toBe(1);
        expect(count(first, "unknown")).toBe(1);
        // Nothing was downloaded: the moved tag still runs its old image.
        expect(await imageId("localhost:5030/check-moved:1")).toBe(before);

        // Pull the moved tag outside the panel, then check again: the recorded
        // local digest changed, so the same registry state is now up to date.
        // The containerd store drops the old tag when it moves, so the row would
        // show a bare image ID; a scoped Up recreates the container from the
        // current image and the tag is displayed again for the association check.
        await dockerOk(["pull", "-q", "localhost:5030/check-moved:1"], 120_000);
        expect(await imageId("localhost:5030/check-moved:1")).not.toBe(before);
        expect((await p.action("check", "up", { service: "moved" })).status).toBe(303);
        expect(await p.operationResult("check", 120_000)).toBe("succeeded");
        expect((await check()).status).toBe(303);
        await waitFor(
            async () => {
                const text = await html();
                return count(text, "up-to-date") === 2 && count(text, "update-available") === 0;
            },
            90_000,
            "the second check result",
        );

        // A started mutation drops the stored verdict: the next page render
        // shows no remote result at all.
        expect((await p.action("check", "restart")).status).toBe(303);
        expect(await p.operationResult("check", 120_000)).toBe("succeeded");
        const afterMutation = await html();
        expect(count(afterMutation, "up-to-date")).toBe(0);
        expect(count(afterMutation, "update-available")).toBe(0);
        expect(count(afterMutation, "unknown")).toBe(0);
        // The services were only restarted, never recreated by a check.
        expect(
            (await dockerOk(["ps", "--filter", "label=com.docker.compose.project=cp-qa-check", "--format", "{{.Names}}"]))
                .trim()
                .split("\n")
                .sort(),
        ).toEqual(["cp-qa-check-built-1", "cp-qa-check-gone-1", "cp-qa-check-moved-1", "cp-qa-check-stable-1"]);
    }, 300_000);

    test("Updates inventories shared references across stacks and keeps update ready distinct (ADR 0070)", async () => {
        const p = panel!;
        const html = async (): Promise<string> => (await p.get("/updates")).text();
        const rowsFor = (text: string, reference: string): string[] =>
            text.match(/<tr\b[^>]*>.*?<\/tr>/gs)?.filter((row) => row.includes(reference)) ?? [];
        const rowFor = (text: string, reference: string): string => {
            const rows = rowsFor(text, reference);
            expect(rows).toHaveLength(1);
            return rows[0]!;
        };
        const check = async (): Promise<void> => {
            const page = await p.get("/updates");
            expect(page.status).toBe(200);
            const csrf = /name="csrf" value="([^"]+)"/.exec(await page.text())![1]!;
            expect((await p.post("/updates/check", { csrf })).status).toBe(303);
        };
        const waitForStatus = async (reference: string, status: string): Promise<void> => {
            await waitFor(
                async () => {
                    const text = await html();
                    const rows = rowsFor(text, reference);
                    return rows.length === 1 && rows[0]!.includes(`data-inventory-status="${status}"`);
                },
                120_000,
                `the global inventory row for ${reference}`,
            );
        };

        // Before the explicit action the locally discovered rows exist, but no
        // remote verdict is presented as current.
        const initial = await html();
        expect(rowFor(initial, "localhost:5030/check-stable:1")).toContain('data-inventory-status="unchecked"');
        expect(rowFor(initial, "localhost:5030/check-inv-moved:1")).toContain('data-inventory-status="unchecked"');
        await check();
        await waitForStatus("localhost:5030/check-stable:1", "up-to-date");
        const first = await html();
        const stable = rowFor(first, "localhost:5030/check-stable:1");
        expect(stable).toContain(">check</a>");
        expect(stable).toContain(">checkshared</a>");
        expect(rowFor(first, "localhost:5030/check-inv-moved:1")).toContain('data-inventory-status="update-available"');
        expect(rowFor(first, "localhost:5030/check-gone:1")).toContain('data-inventory-status="unknown"');

        // A detached one-off job starts from the old local tag before the pull.
        // It is operational output, not a deployed replica of the service.
        const invCompose = join(stacks, "checkinv/compose.yaml");
        await dockerOk(["compose", "-p", "cp-qa-checkinv", "-f", invCompose, "run", "-d", "moved"], 120_000);
        const composePs = async (all: boolean): Promise<string> =>
            await dockerOk(["compose", "-p", "cp-qa-checkinv", "-f", invCompose, "ps", ...(all ? ["--all"] : [])]);
        expect(await composePs(true)).toContain("-run-");
        expect(await composePs(false)).not.toContain("-run-");

        // Pull only outside the panel: local now matches remote while the old
        // container still runs, which is update-ready rather than up-to-date.
        await dockerOk(["pull", "-q", "localhost:5030/check-inv-moved:1"], 120_000);
        await check();
        await waitForStatus("localhost:5030/check-inv-moved:1", "update-ready");

        // Recreate only the service. The one-off job keeps the old image, but
        // must not make this current deployment look update-ready forever.
        expect((await p.action("checkinv", "up", { service: "moved" })).status).toBe(303);
        expect(await p.operationResult("checkinv", 120_000)).toBe("succeeded");
        await check();
        await waitForStatus("localhost:5030/check-inv-moved:1", "up-to-date");
    }, 300_000);

    test("pull skips locally built services, including image + build (ADR 0022)", async () => {
        const p = panel!;
        expect((await p.action("pullable", "pull")).status).toBe(303);
        expect(await p.operationResult("pullable", 120_000)).toBe("succeeded");
        // The image+build service was skipped, not downloaded: its tag is
        // still absent (a plain pull would fail on it).
        expect((await docker(["image", "inspect", "cp-qa-pull-both:local"])).code).not.toBe(0);
        // Scoped pull still skips it, never standing in for a rebuild.
        expect((await p.action("pullable", "pull", { service: "both" })).status).toBe(303);
        expect(await p.operationResult("pullable", 120_000)).toBe("succeeded");
        expect((await docker(["image", "inspect", "cp-qa-pull-both:local"])).code).not.toBe(0);
        // Up then builds the local images and starts everything.
        expect((await p.action("pullable", "up")).status).toBe(303);
        expect(await p.operationResult("pullable", 180_000)).toBe("succeeded");
        expect(await runningServices("cp-qa-pull")).toEqual(["both", "extra", "extra2", "local", "remote"]);
    }, 300_000);

    test("the real updater container updates a panel on a custom PORT and host migration uses the installer path (ADR 0018, ADR 0069)", async () => {
        // End to end with the panel image itself: built here, deployed by
        // Compose on PORT 5199 (the image health check must follow PORT), a
        // newer release pushed to a lab registry, then the updater container
        // started with exactly the arguments the panel builds.
        const shared = process.env.COMPOSE_PANEL_LAB_SHARED;
        if (!shared) throw new Error("COMPOSE_PANEL_LAB_SHARED is not set; run scripts/docker-lab/run.sh.");
        await dockerOk(["run", "-d", "--name", "cp-qa-registry-e2e", "-p", "127.0.0.1:5001:5000", "registry:2"], 180_000);
        const repo = "localhost:5001/cp-qa-panel";
        const ref = `${repo}:latest`;
        await dockerOk(["build", "--build-arg", "VERSION=0.0.1", "-t", ref, join(import.meta.dir, "..")], 900_000);
        await waitFor(async () => (await docker(["push", ref])).code === 0, 30_000, "the lab registry to accept a push");
        const imageIdOf = async (image: string) =>
            JSON.parse((await dockerOk(["image", "inspect", "--format", "{{json .Id}}", image])).trim()) as string;
        const previous = await imageIdOf(ref);
        await dockerOk(["tag", ref, "cp-qa-panel-base:0.0.1"]);

        const dir = join(shared, "panel-deploy");
        await mkdir(dir, { recursive: true });
        await writeFile(
            join(dir, "panel.env"),
            [
                `COMPOSE_PANEL_ADMIN_USER=${USER}`,
                `COMPOSE_PANEL_ADMIN_PASSWORD_HASH='${await hashPassword(PASSWORD)}'`,
                "STACKS_DIR=/tmp",
                "PORT=5199",
                "",
            ].join("\n"),
        );
        await writeFile(
            join(dir, "compose.yaml"),
            [
                "name: cp-qa-panel",
                "services:",
                "  panel:",
                `    image: ${ref}`,
                "    env_file: [panel.env]",
                '    volumes: ["/lab/docker.sock:/var/run/docker.sock"]',
                "    healthcheck: { interval: 1s, start_period: 1s, timeout: 2s, retries: 30 }",
                "",
            ].join("\n"),
        );
        await dockerOk(["compose", "-f", join(dir, "compose.yaml"), "up", "-d", "--wait"], 120_000);
        const panelId = (await dockerOk(["ps", "-q", "--no-trunc", "--filter", "label=com.docker.compose.project=cp-qa-panel"])).trim();
        const healthOf = async (id: string) =>
            JSON.parse((await dockerOk(["container", "inspect", "--format", "{{json .State.Health.Status}}", id])).trim()) as string;
        expect(await healthOf(panelId)).toBe("healthy");

        // A newer release behind the same tag.
        await dockerOk(["container", "create", "--name", "cp-qa-panel-src", ref]);
        await dockerOk(["commit", "--change", "LABEL org.opencontainers.image.version=0.0.2", "cp-qa-panel-src", ref]);
        await dockerOk(["container", "rm", "cp-qa-panel-src"]);
        await dockerOk(["push", ref]);
        const target = await imageIdOf(ref);
        const digests = JSON.parse((await dockerOk(["image", "inspect", "--format", "{{json .RepoDigests}}", ref])).trim()) as string[];
        const digest = digests.find((value) => value.startsWith(`${repo}@`))!;

        const support = parseSelfInspect(await dockerOk(["container", "inspect", panelId]), panelId);
        if (support.kind !== "ready") throw new Error(support.reason);
        expect(support.identity.workingDir).toBe(dir);
        await dockerOk(
            updaterRunArgs(support.identity, {
                targetImageId: target,
                expectedDigest: digest,
                targetVersion: "0.0.2",
                previousVersion: "0.0.1",
            }),
        );
        const exit = Number((await dockerOk(["container", "wait", UPDATER_NAME], 300_000)).trim());
        if (exit !== UPDATER_EXIT.updated) throw new Error(`The updater exited ${exit}:\n${(await docker(["logs", UPDATER_NAME])).stdout}`);

        const newId = (await dockerOk(["ps", "-q", "--no-trunc", "--filter", "label=com.docker.compose.project=cp-qa-panel"])).trim();
        expect(newId).not.toBe(panelId);
        expect(JSON.parse((await dockerOk(["container", "inspect", "--format", "{{json .Image}}", newId])).trim())).toBe(target);
        expect(await healthOf(newId)).toBe("healthy");
        expect(await imageIdOf(ROLLBACK_TAG)).toBe(previous);
        // The updater's labels carry the identities the next panel shows.
        const lookup = parseUpdaterInspect(await dockerOk(["container", "inspect", UPDATER_NAME]));
        expect(lookup.kind === "run" && lookup.run).toMatchObject({
            outcome: "updated",
            previousImage: previous,
            targetImage: target,
            targetVersion: "0.0.2",
        });
        // Host migration path (ADR 0069): the installer functions run against
        // the same disposable daemon, discover a standard compose-panel
        // container and execute the updater from the verified target image.
        await dockerOk(["run", "-d", "--name", "cp-qa-ghcr-e2e", "-p", "80:5000", "registry:2"], 180_000);
        const official = "ghcr.io/lekoala/compose-panel:latest";
        await dockerOk(["tag", ref, official]);
        await waitFor(async () => (await docker(["push", official])).code === 0, 60_000, "the lab ghcr.io stand-in to accept a push");
        const officialDigests = JSON.parse(
            (await dockerOk(["image", "inspect", "--format", "{{json .RepoDigests}}", official])).trim(),
        ) as string[];
        const officialDigest = officialDigests.find((value) => value.startsWith("ghcr.io/lekoala/compose-panel@"));
        if (!officialDigest) throw new Error("The ghcr.io stand-in did not record an official-image digest.");

        const migrationDir = join(shared, "panel-migration");
        const releaseDir = join(shared, "migration-release-registry");
        await mkdir(migrationDir, { recursive: true });
        await mkdir(releaseDir, { recursive: true });
        await writeFile(
            join(releaseDir, "releases.json"),
            JSON.stringify({ schema: 1, releases: [{ version: "0.0.2", digest: officialDigest.split("@")[1] }] }),
        );
        await writeFile(join(migrationDir, "Dockerfile"), "FROM cp-qa-panel-base:0.0.1\nLABEL cp-qa-local-migration=1\n");
        await writeFile(join(migrationDir, "panel.env"), await readFile(join(dir, "panel.env"), "utf8"));
        const migrationCompose = [
            "name: cp-qa-panel-migration",
            "services:",
            "  panel:",
            "    container_name: compose-panel",
            "    build:",
            "      context: .",
            "      dockerfile: Dockerfile",
            "    image: compose-panel:local",
            "    env_file: [panel.env]",
            '    volumes: ["/lab/docker.sock:/var/run/docker.sock"]',
            "    healthcheck: { interval: 1s, start_period: 1s, timeout: 2s, retries: 30 }",
            "",
        ].join("\n");
        await writeFile(join(migrationDir, "compose.yaml"), migrationCompose);
        await dockerOk(["compose", "-f", join(migrationDir, "compose.yaml"), "up", "-d", "--build", "--wait"], 180_000);
        const localPanel = (await dockerOk(["container", "inspect", "--format", "{{.Id}}", "compose-panel"])).trim();
        const localImage = JSON.parse(
            (await dockerOk(["container", "inspect", "--format", "{{json .Image}}", localPanel])).trim(),
        ) as string;
        expect(localImage).not.toBe(target);
        const localDigests = JSON.parse((await dockerOk(["image", "inspect", "--format", "{{json .RepoDigests}}", localImage])).trim()) as
            string[] | null;
        // Containerd-backed Docker may record a repository digest even for a
        // never-pushed local build; Compose's build entry is authoritative.
        expect((localDigests ?? []).some((value) => value.startsWith("ghcr.io/lekoala/compose-panel@"))).toBe(false);

        const installerLog = join(shared, "installer-migration.log");
        const migration = Bun.spawn(
            [
                "bash",
                "-c",
                'export COMPOSE_PANEL_INSTALL_LIB=1 SUDO_UID="$(id -u)" SUDO_GID="$(id -g)"; source "$0"; LOG="$1"; REPO="$2"; select_migration_target ""; migration_preflight; run_official_migration',
                join(import.meta.dir, "..", "scripts", "install.sh"),
                installerLog,
                releaseDir,
            ],
            { stdout: "pipe", stderr: "pipe" },
        );
        const [migrationOut, migrationErr, migrationExit] = await Promise.all([
            new Response(migration.stdout).text(),
            new Response(migration.stderr).text(),
            migration.exited,
        ]);
        if (migrationExit !== 0) {
            throw new Error(
                `The host migration exited ${migrationExit}:\n${migrationOut}\n${migrationErr}\n${(await docker(["logs", UPDATER_NAME])).stdout}`,
            );
        }

        const migratedPanel = (await dockerOk(["container", "inspect", "--format", "{{.Id}}", "compose-panel"])).trim();
        expect(migratedPanel).not.toBe(localPanel);
        expect(JSON.parse((await dockerOk(["container", "inspect", "--format", "{{json .Image}}", migratedPanel])).trim())).toBe(target);
        expect(await healthOf(migratedPanel)).toBe("healthy");
        const migratedCompose = await readFile(join(migrationDir, "compose.yaml"), "utf8");
        expect(migratedCompose).toContain(`image: ${official}`);
        expect(migratedCompose).not.toContain("build:");
        expect(await readFile(`${join(migrationDir, "compose.yaml")}.before-official-image`, "utf8")).toBe(migrationCompose);
        expect(await imageIdOf(ROLLBACK_TAG)).toBe(localImage);
        const migrationLookup = parseUpdaterInspect(await dockerOk(["container", "inspect", UPDATER_NAME]));
        expect(migrationLookup.kind === "run" && migrationLookup.run).toMatchObject({
            outcome: "updated",
            operation: "migrate",
            previousImage: localImage,
            previousReference: "compose-panel:local",
            targetImage: target,
            migrationBackup: `${join(migrationDir, "compose.yaml")}.before-official-image`,
        });

        // The point of the migration is the ordinary self-update path afterwards:
        // publish a newer official image and update the migrated panel with it.
        await dockerOk(["container", "create", "--name", "cp-qa-panel-next", official]);
        await dockerOk(["commit", "--change", "LABEL org.opencontainers.image.version=0.0.3", "cp-qa-panel-next", official]);
        await dockerOk(["container", "rm", "cp-qa-panel-next"]);
        await dockerOk(["push", official]);
        const next = await imageIdOf(official);
        expect(next).not.toBe(target);
        const nextDigests = JSON.parse(
            (await dockerOk(["image", "inspect", "--format", "{{json .RepoDigests}}", official])).trim(),
        ) as string[];
        const nextDigest = nextDigests.find((value) => value.startsWith("ghcr.io/lekoala/compose-panel@"));
        if (!nextDigest) throw new Error("The newer ghcr.io stand-in did not record an official-image digest.");
        const migratedSupport = parseSelfInspect(await dockerOk(["container", "inspect", migratedPanel]), migratedPanel);
        if (migratedSupport.kind !== "ready") throw new Error(migratedSupport.reason);
        await dockerOk(["rm", "-f", UPDATER_NAME]);
        await dockerOk(
            updaterRunArgs(migratedSupport.identity, {
                targetImageId: next,
                expectedDigest: nextDigest,
                targetVersion: "0.0.3",
                previousVersion: "0.0.2",
            }),
        );
        const postMigrationExit = Number((await dockerOk(["container", "wait", UPDATER_NAME], 300_000)).trim());
        if (postMigrationExit !== UPDATER_EXIT.updated) {
            throw new Error(`The post-migration updater exited ${postMigrationExit}:\n${(await docker(["logs", UPDATER_NAME])).stdout}`);
        }
        const repanelled = (await dockerOk(["container", "inspect", "--format", "{{.Id}}", "compose-panel"])).trim();
        expect(repanelled).not.toBe(migratedPanel);
        expect(JSON.parse((await dockerOk(["container", "inspect", "--format", "{{json .Image}}", repanelled])).trim())).toBe(next);
        expect(await healthOf(repanelled)).toBe("healthy");
        expect(await imageIdOf(ROLLBACK_TAG)).toBe(target);
        const postMigrationLookup = parseUpdaterInspect(await dockerOk(["container", "inspect", UPDATER_NAME]));
        expect(postMigrationLookup.kind === "run" && postMigrationLookup.run).toMatchObject({
            outcome: "updated",
            operation: "update",
            previousImage: target,
            targetImage: next,
            targetVersion: "0.0.3",
        });

        await docker(["rm", "-f", UPDATER_NAME, "cp-qa-registry-e2e", "cp-qa-ghcr-e2e"]);
    }, 1_200_000);

    test("SIGTERM refuses new actions, drains the running one within the grace period and keeps containers", async () => {
        const p = panel!;
        const accepted = await p.action("delayed", "up");
        expect(accepted.status).toBe(303);
        await waitFor(async () => (await stat(marker).catch(() => null)) !== null, 30_000, "the delayed up to start");

        const signalled = Date.now();
        p.proc.kill("SIGTERM");
        await waitFor(() => p.output.includes("SIGTERM received"), 5_000, "the panel to log the signal");
        // A new mutation during the drain is refused before anything runs.
        const refused = await p.action("unique", "restart");
        expect(refused.status).toBe(409);
        expect(await refused.text()).toContain("shutting down");

        const code = await p.proc.exited;
        const elapsed = Date.now() - signalled;
        expect(code).toBe(0);
        // The accepted operation finished inside the grace period, not at its end.
        expect(elapsed).toBeLessThan(GRACE_MS);
        expect(elapsed).toBeGreaterThan(1_000);
        expect(await runningServices("cp-qa-delayed")).toEqual(["app"]);
        // The panel stopped; the containers it started did not.
        expect(await runningServices("cp-qa-unique")).toEqual(["app"]);
        expect(await runningServices("cp-qa-shared")).toEqual(["witness"]);
    }, 60_000);
});
