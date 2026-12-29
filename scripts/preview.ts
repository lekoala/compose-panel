/**
 * Local preview: the real panel with demo stacks and a simulated Docker.
 *
 *   bun run preview            # http://127.0.0.1:5081, sign in as admin / preview
 *   bun run preview --reset    # recreate the demo stacks
 *   PORT=5090 bun run preview
 *
 * Nothing real is touched: no Docker command runs, no daemon is contacted.
 * Docker answers come from the in-memory simulation below (`compose ls`, `ps`,
 * `config`, actions with streamed output, live logs), so every page, action
 * and stream can be tried on Windows or Linux without Docker. Demo stacks live
 * in `.preview/` (git-ignored); edits there persist until `--reset`.
 * This is a development tool: it is not shipped in the image.
 */
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { basename, dirname, join } from "node:path";
import { createApp } from "../src/app.ts";
import { createComposeProvider } from "../src/compose-provider.ts";
import { loadConfig } from "../src/config.ts";
import type { CommandResult, DockerRunner, RunOptions } from "../src/docker.ts";
import { resolveRoot } from "../src/stacks.ts";

const PASSWORD = "preview";
const root = join(import.meta.dir, "..", ".preview");
const stacksDir = join(root, "stacks");

const DEMO: Record<string, string> = {
    release: `# Simulated application deployment metadata (ADR 0023).
services:
  app:
    image: ghcr.io/example/demo-app:stable
    labels:
      stack.environment: staging
      stack.version: "2.4.0"
      stack.revision: a83f29c
      stack.branch: main
      stack.build: "428"
      stack.build.url: https://ci.example.com/builds/428
      stack.source: https://git.example.com/demo-app
      stack.url: https://staging.example.com
      stack.managed-by: Example CI
  edge:
    image: nginx:1.27-alpine
`,
    web: `# Public website: a web server, a cache and a one-shot migration job.
services:
  app:
    image: nginx:1.27-alpine
    ports:
      - "8080:80"
    healthcheck:
      test: ["CMD", "wget", "-q", "-O-", "http://localhost"]
  cache:
    image: redis:7
  migrate:
    image: alpine:3.20
    command: ["echo", "migrations done"]
`,
    db: `services:
  postgres:
    image: postgres:16
    environment:
      POSTGRES_PASSWORD: \${POSTGRES_PASSWORD}

x-compose-panel:
  database:
    label: LibreDB
    query:
      connection: seed:shop-staging
`,
    worker: `# Not deployed yet: try Up.
services:
  worker:
    image: busybox
    command: ["sh", "-c", "while true; do date; sleep 5; done"]
`,
    maintenance: `# Inventory edge cases: immutable references and local builds are listed as not tracked.
services:
  pinned:
    image: redis@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
  builder:
    build: .
`,
};

if (process.argv.includes("--reset")) await rm(root, { recursive: true, force: true });
for (const [name, compose] of Object.entries(DEMO)) {
    const dir = join(stacksDir, name);
    if (existsSync(join(dir, "compose.yaml"))) continue;
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "compose.yaml"), compose);
    if (name === "db") await writeFile(join(dir, ".env"), "POSTGRES_PASSWORD=change-me\n");
}
const stacksRoot = await resolveRoot(stacksDir);

// Existing remembered sequences demonstrate recall, copy, per-command outcomes
// and the failed/skipped distinction before the first preview execution.
const previewHistoryFile = join(stacksRoot, ".compose-panel", "commands", "history.json");
if (!existsSync(previewHistoryFile)) {
    await mkdir(dirname(previewHistoryFile), { recursive: true, mode: 0o700 });
    const stamp = "2026-10-12T08:30:00.000Z";
    await writeFile(
        previewHistoryFile,
        `${JSON.stringify(
            {
                version: 1,
                entries: [
                    {
                        id: "aaaaaaaaaaaaaaaaaa",
                        createdAt: stamp,
                        updatedAt: stamp,
                        stack: "web",
                        project: "web",
                        service: "app",
                        commands: [
                            ["echo", "first"],
                            ["fail", "stop-here"],
                            ["echo", "never-runs"],
                        ],
                        operationId: null,
                        steps: [
                            { state: "succeeded", exitCode: 0 },
                            { state: "failed", exitCode: 1 },
                            { state: "skipped", exitCode: null },
                        ],
                        overall: "failed",
                    },
                    {
                        id: "bbbbbbbbbbbbbbbbbb",
                        createdAt: "2026-10-11T08:30:00.000Z",
                        updatedAt: "2026-10-11T08:30:00.000Z",
                        stack: "web",
                        project: "web",
                        service: "app",
                        commands: [["echo", "hello from history"]],
                        operationId: null,
                        steps: [{ state: "succeeded", exitCode: 0 }],
                        overall: "succeeded",
                    },
                ],
            },
            null,
            2,
        )}\n`,
        { mode: 0o600 },
    );
}

// ---- Simulated Docker -------------------------------------------------------
// A tiny model of the engine: images (with OCI labels), local tags, newer tags
// "in the registry", and containers. Pull moves local tags to the registry's
// newer images; Up recreates containers whose tag changed. That is enough to
// show "Update ready: from → to" with a release notes link.

interface Image {
    id: string;
    created: string;
    labels: Record<string, string>;
    repository?: string;
}
interface Service {
    name: string;
    image: string;
    imageId: string;
    state: "running" | "exited";
    exitCode: number;
    health: string;
}

const images = new Map<string, Image>();
function image(fill: string, version: string | null, created: string, labels: Record<string, string> = {}): string {
    const id = `sha256:${fill.repeat(64)}`;
    images.set(id, { id, created, labels: version ? { ...labels, "org.opencontainers.image.version": version } : labels });
    return id;
}
const NGINX_SOURCE = { "org.opencontainers.image.source": "https://github.com/nginxinc/docker-nginx" };
const localTags = new Map<string, string>([
    [
        "ghcr.io/example/demo-app:stable",
        image("1", "2.4.0", "2026-09-20T09:00:00Z", {
            "org.opencontainers.image.revision": "a83f29c",
            "org.opencontainers.image.source": "https://git.example.com/demo-app",
        }),
    ],
    ["nginx:1.27-alpine", image("a", "1.27.1", "2026-08-14T09:00:00Z", NGINX_SOURCE)],
    ["redis:7", image("c", null, "2026-08-02T12:00:00Z")],
    ["alpine:3.20", image("e", "3.20.3", "2026-07-20T08:00:00Z")],
    ["postgres:16", image("f", "16.4", "2026-08-08T10:00:00Z")],
]);
const registry = new Map<string, string>([
    [
        "ghcr.io/example/demo-app:stable",
        image("2", "2.5.0", "2026-10-10T09:00:00Z", {
            "org.opencontainers.image.revision": "b94e30d",
            "org.opencontainers.image.source": "https://git.example.com/demo-app",
        }),
    ],
    ["nginx:1.27-alpine", image("b", "1.27.2", "2026-10-02T09:00:00Z", NGINX_SOURCE)],
    ["redis:7", image("d", null, "2026-09-28T12:00:00Z")],
    ["alpine:3.20", localTags.get("alpine:3.20")!],
    ["postgres:16", localTags.get("postgres:16")!],
    ["busybox", image("9", "1.37.0", "2026-09-01T00:00:00Z")],
    ["busybox:latest", image("9", "1.37.0", "2026-09-01T00:00:00Z")],
]);

// Preserve repository digests after Pull moves a tag away from its old image.
for (const [ref, id] of [...localTags, ...registry]) images.get(id)!.repository = ref.replace(/:[^/]*$/, "");

function container(ref: string, name: string, state: Service["state"] = "running", exitCode = 0, health = ""): Service {
    return { name, image: ref, imageId: localTags.get(ref)!, state, exitCode, health };
}
// The local postgres tag already points to the current image while the
// container still runs the previous one: the inventory can show update-ready
// without a Pull first.
const postgresPrevious = image("0", "16.3", "2026-06-08T10:00:00Z");
const postgresService = container("postgres:16", "postgres", "running", 0, "healthy");
postgresService.imageId = postgresPrevious;
const projects = new Map<string, Service[]>([
    [
        "release",
        [
            container("ghcr.io/example/demo-app:stable", "app", "running", 0, "healthy"),
            container("nginx:1.27-alpine", "edge", "running", 0, "healthy"),
        ],
    ],
    [
        "web",
        [
            container("nginx:1.27-alpine", "app", "running", 0, "healthy"),
            container("redis:7", "cache"),
            container("alpine:3.20", "migrate", "exited", 0),
        ],
    ],
    ["db", [postgresService]],
]);

/**
 * Containers outside the demo stacks, so the Containers page, the home
 * "Other containers" section and Server's "Needs attention" have something to
 * show: two from a Compose project the panel does not manage, three standalone.
 */
interface OtherContainer {
    id: string;
    name: string;
    image: string;
    state: "running" | "exited" | "restarting";
    status: string;
    health: string;
    exitCode: number;
    ports: string;
    restart: string;
    project: string;
    service: string;
    configFiles: string;
    workingDir: string;
}
const others: OtherContainer[] = [
    {
        id: `e1${"0".repeat(62)}`,
        name: "monitoring-grafana-1",
        image: "grafana/grafana:11.2.0",
        state: "running",
        status: "Up 3 days (healthy)",
        health: "healthy",
        exitCode: 0,
        ports: "127.0.0.1:3000->3000/tcp",
        restart: "unless-stopped",
        project: "monitoring",
        service: "grafana",
        configFiles: "/srv/monitoring/compose.yaml",
        workingDir: "/srv/monitoring",
    },
    {
        id: `e2${"0".repeat(62)}`,
        name: "monitoring-prometheus-1",
        image: "prom/prometheus:v2.54.1",
        state: "running",
        status: "Up 3 days",
        health: "none",
        exitCode: 0,
        ports: "9090/tcp",
        restart: "unless-stopped",
        project: "monitoring",
        service: "prometheus",
        configFiles: "/srv/monitoring/compose.yaml",
        workingDir: "/srv/monitoring",
    },
    {
        id: `e3${"0".repeat(62)}`,
        name: "caddy",
        image: "caddy:2.8",
        state: "running",
        status: "Up 12 days",
        health: "none",
        exitCode: 0,
        ports: "0.0.0.0:80->80/tcp, 0.0.0.0:443->443/tcp",
        restart: "always",
        project: "",
        service: "",
        configFiles: "",
        workingDir: "",
    },
    {
        id: `e4${"0".repeat(62)}`,
        name: "nightly-backup",
        image: "restic/restic:0.17.0",
        state: "exited",
        status: "Exited (1) 6 hours ago",
        health: "none",
        exitCode: 1,
        ports: "",
        restart: "no",
        project: "",
        service: "",
        configFiles: "",
        workingDir: "",
    },
    {
        id: `e5${"0".repeat(62)}`,
        name: "flaky-worker",
        image: "busybox",
        state: "restarting",
        status: "Restarting (2) 10 seconds ago",
        health: "none",
        exitCode: 2,
        ports: "",
        restart: "on-failure",
        project: "",
        service: "",
        configFiles: "",
        workingDir: "",
    },
];

function otherListLine(other: OtherContainer): string {
    return [
        other.id,
        other.name,
        other.image,
        other.state,
        other.status,
        other.health,
        "2026-10-01T06:00:00Z",
        other.state === "exited" ? "6 hours ago" : "3 days ago",
        other.ports,
        other.project,
        other.service,
        other.configFiles,
        other.workingDir,
    ]
        .map((field) => JSON.stringify(field))
        .join("\t");
}

function otherInspect(other: OtherContainer): object {
    const [, host, hostPort, port] = /^(?:([\d.]+):(\d+)->)?(\d+\/tcp)/.exec(other.ports) ?? [];
    const labels: Record<string, string> = other.project
        ? {
              "com.docker.compose.project": other.project,
              "com.docker.compose.service": other.service,
              "com.docker.compose.project.config_files": other.configFiles,
              "com.docker.compose.project.working_dir": other.workingDir,
          }
        : {};
    return {
        Id: other.id,
        Name: `/${other.name}`,
        Image: `sha256:${other.id.split("").reverse().join("")}`,
        Created: "2026-10-01T06:00:00Z",
        Config: { Image: other.image, Labels: labels, Env: ["SECRET=never shown"] },
        State: {
            Status: other.state,
            Running: other.state === "running",
            Paused: false,
            Restarting: other.state === "restarting",
            ExitCode: other.exitCode,
            StartedAt: "2026-10-09T06:00:00Z",
            FinishedAt: other.state === "exited" ? "2026-10-12T00:00:00Z" : "0001-01-01T00:00:00Z",
            ...(other.health !== "none" ? { Health: { Status: other.health } } : {}),
        },
        HostConfig: { RestartPolicy: { Name: other.restart } },
        NetworkSettings: { Ports: port ? { [port]: host ? [{ HostIp: host, HostPort: hostPort }] : null } : {} },
        Mounts: other.project ? [{ Type: "bind", Source: `${other.workingDir}/data`, Destination: "/data", RW: true }] : [],
    };
}

const ok = (stdout = ""): CommandResult => ({ code: 0, stdout, stderr: "", timedOut: false, truncated: false });
const fail = (stderr: string): CommandResult => ({ code: 1, stdout: "", stderr, timedOut: false, truncated: false });
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function arg(args: string[], flag: string): string | undefined {
    const index = args.indexOf(flag);
    return index >= 0 ? args[index + 1] : undefined;
}

/** Services and their `image:` from the top-level `services:` block (two-space indent). */
async function servicesOf(
    composeFile: string,
): Promise<{ name: string; image: string | null; build: boolean; labels: Record<string, string> }[]> {
    const text = await readFile(composeFile, "utf8").catch(() => "");
    const tail = text.split(/^services:\s*$/m)[1] ?? "";
    const lines = tail.split(/\r?\n/);
    const end = lines.findIndex((line) => /^\S/.test(line));
    const block = (end === -1 ? lines : lines.slice(0, end)).join("\n");
    const result: { name: string; image: string | null; build: boolean; labels: Record<string, string> }[] = [];
    let inLabels = false;
    for (const line of block.split(/\r?\n/)) {
        const service = /^ {2}([A-Za-z0-9_.-]+):/.exec(line);
        if (service) result.push({ name: service[1]!, image: null, build: false, labels: {} });
        if (/^ {2,4}\S/.test(line)) inLabels = /^ {4}labels:\s*$/.test(line);
        const ref = /^ {4}image:\s*["']?([^"'\s]+)/.exec(line);
        if (ref && result.length > 0) result[result.length - 1]!.image = ref[1]!;
        if (/^ {4}build:\s*/.test(line) && result.length > 0) result[result.length - 1]!.build = true;
        const label = inLabels ? /^ {6}(stack\.[a-z.-]+):\s*(.*?)\s*$/.exec(line) : null;
        if (label && result.length > 0) result[result.length - 1]!.labels[label[1]!] = label[2]!.replace(/^["']|["']$/g, "");
    }
    return result;
}

function projectStatus(services: Service[]): string {
    const running = services.filter((service) => service.state === "running").length;
    const exited = services.length - running;
    return [running ? `running(${running})` : "", exited ? `exited(${exited})` : ""].filter(Boolean).join(", ");
}

function containerNameOf(project: string, service: string): string {
    return `${project}-${service}-1`;
}

function serviceContainerId(project: string, service: string): string {
    return createHash("sha256").update(`preview:${project}:${service}`).digest("hex");
}

/** Deterministic pseudo-value so the simulated stats are stable across reloads. */
function pseudo(text: string, salt: number): number {
    let hash = salt >>> 0;
    for (let index = 0; index < text.length; index++) hash = (Math.imul(hash, 31) + text.charCodeAt(index)) >>> 0;
    return hash;
}

function humanBytes(bytes: number): string {
    const units = ["B", "KiB", "MiB", "GiB", "TiB"];
    let value = bytes;
    let unit = 0;
    while (value >= 1024 && unit < units.length - 1) {
        value /= 1024;
        unit += 1;
    }
    return `${value >= 10 || unit === 0 ? Math.round(value) : value.toFixed(1)}${units[unit]}`;
}

function digestOf(id: string): string {
    return `sha256:${id.slice(7).split("").reverse().join("")}`;
}

function inspect(ref: string): object | null {
    const found = images.get(ref) ?? images.get(localTags.get(ref) ?? "");
    if (!found) return null;
    const tags = [...localTags].filter(([, id]) => id === found.id).map(([tag]) => tag);
    const repo = found.repository;
    return {
        Id: found.id,
        RepoTags: tags,
        RepoDigests: repo ? [`${repo}@${digestOf(found.id)}`] : [],
        Created: found.created,
        Config: { Labels: found.labels },
    };
}

async function stream(options: RunOptions | undefined, lines: string[]): Promise<void> {
    for (const line of lines) {
        options?.onChunk?.(`${line}\n`);
        await sleep(450);
    }
}

const runner: DockerRunner = async (args, options) => {
    if (args[0] === "exec") {
        const id = args[1] ?? "";
        const argv = args.slice(2);
        let found: Service | null = null;
        for (const [project, services] of projects) {
            found = services.find((service) => serviceContainerId(project, service.name) === id) ?? null;
            if (found) break;
        }
        if (!found || found.state !== "running") return fail(`Error response from daemon: container ${id} is not running (simulated)`);
        const label = argv.join(" ");
        await stream(options, [`simulated exec in ${found.name}: ${label}`]);
        if (argv[0] === "fail")
            return {
                code: 1,
                stdout: `simulated exec in ${found.name}: ${label}\n`,
                stderr: "simulated failure\n",
                timedOut: false,
                truncated: false,
            };
        return ok(`simulated exec in ${found.name}: ${label}\n`);
    }
    if (args[0] === "image" && args[1] === "inspect") {
        const refs = args.slice(args.indexOf("--") + 1);
        const found = refs.map(inspect).filter(Boolean);
        return { ...ok(JSON.stringify(found)), code: found.length === refs.length ? 0 : 1 };
    }
    if (args[0] === "buildx" && args[1] === "imagetools" && args[2] === "inspect") {
        const ref = args[args.length - 1]!;
        if (ref.startsWith("redis:")) return fail("ERROR: toomanyrequests: registry rate limit reached (simulated)");
        const id = registry.get(ref);
        if (!id) return fail(`ERROR: ${ref}: not found (simulated)`);
        return ok(JSON.stringify({ digest: digestOf(id), mediaType: "application/vnd.oci.image.index.v1+json" }));
    }
    if (args[0] === "info") {
        return ok(
            JSON.stringify({
                OperatingSystem: "Ubuntu 22.04.5 LTS",
                OSType: "linux",
                Architecture: "aarch64",
                KernelVersion: "5.15.0-107-generic",
                ServerVersion: "27.3.1",
                NCPU: 4,
                MemTotal: 24 * 1024 ** 3,
                Containers: [...projects.values()].reduce((total, services) => total + services.length, 0),
                ContainersRunning: [...projects.values()].reduce(
                    (total, services) => total + services.filter((service) => service.state === "running").length,
                    0,
                ),
                ContainersPaused: 0,
                ContainersStopped: [...projects.values()].reduce(
                    (total, services) => total + services.filter((service) => service.state !== "running").length,
                    0,
                ),
                Images: localTags.size,
                Driver: "overlay2",
            }),
        );
    }
    if (args[0] === "stats") {
        const lines: string[] = [];
        const limit = 24 * 1024 ** 3;
        for (const [project, services] of projects) {
            for (const service of services) {
                if (service.state !== "running") continue;
                const name = containerNameOf(project, service.name);
                const seed = pseudo(name, 7);
                const cpu = (seed % 900) / 10;
                const used = (20 + (seed % 880)) * 1024 ** 2;
                const containerId = serviceContainerId(project, service.name);
                lines.push(
                    JSON.stringify({
                        // Like `docker stats --no-trunc`: "Container" is the full ID.
                        Container: containerId,
                        Name: name,
                        ID: containerId,
                        CPUPerc: `${cpu.toFixed(2)}%`,
                        MemUsage: `${humanBytes(used)} / ${humanBytes(limit)}`,
                        MemPerc: `${((used / limit) * 100).toFixed(2)}%`,
                        NetIO: "1.2MB / 3.4MB",
                        BlockIO: "0B / 8.1MB",
                        PIDs: String(seed % 40),
                    }),
                );
            }
        }
        for (const other of others.filter((item) => item.state === "running")) {
            const seed = pseudo(other.name, 7);
            const used = (40 + (seed % 600)) * 1024 ** 2;
            lines.push(
                JSON.stringify({
                    Container: other.id,
                    Name: other.name,
                    ID: other.id,
                    CPUPerc: `${((seed % 300) / 10).toFixed(2)}%`,
                    MemUsage: `${humanBytes(used)} / ${humanBytes(limit)}`,
                    MemPerc: `${((used / limit) * 100).toFixed(2)}%`,
                    NetIO: "18MB / 6.2MB",
                    BlockIO: "4.1MB / 120MB",
                    PIDs: String(seed % 30),
                }),
            );
        }
        return ok(lines.length > 0 ? `${lines.join("\n")}\n` : "");
    }
    if (args[0] === "system" && args[1] === "df") {
        return ok(
            [
                { Type: "Images", TotalCount: "9", Active: "4", Size: "8.2GB", Reclaimable: "3.1GB (37%)" },
                { Type: "Containers", TotalCount: "6", Active: "4", Size: "512MB", Reclaimable: "128MB (25%)" },
                { Type: "Local Volumes", TotalCount: "3", Active: "2", Size: "4.1GB", Reclaimable: "1.2GB (29%)" },
                { Type: "Build Cache", TotalCount: "12", Active: "0", Size: "1.4GB", Reclaimable: "1.4GB (100%)" },
            ]
                .map((row) => JSON.stringify(row))
                .join("\n") + "\n",
        );
    }
    if (args[0] === "container" && args[1] === "ls") {
        const lines: string[] = [];
        for (const [project, services] of projects) {
            for (const service of services) {
                const running = service.state === "running";
                const fields = [
                    serviceContainerId(project, service.name),
                    containerNameOf(project, service.name),
                    service.image,
                    service.state,
                    running ? "Up 2 hours" : `Exited (${service.exitCode}) 5 minutes ago`,
                    service.health || "none",
                    "2026-10-05T08:31:11Z",
                    running ? "2 hours ago" : "5 minutes ago",
                    "",
                    project,
                    service.name,
                    join(stacksRoot, project, "compose.yaml"),
                    join(stacksRoot, project),
                ];
                lines.push(fields.map((field) => JSON.stringify(field)).join("\t"));
            }
        }
        lines.push(...others.map(otherListLine));
        return ok(lines.length > 0 ? `${lines.join("\n")}\n` : "");
    }
    if (args[0] === "container" && (args[1] === "inspect" || args[1] === "logs")) {
        const id = args[args.length - 1]!;
        const other = others.find((item) => item.id === id);
        if (args[1] === "logs") {
            const stamp = new Date().toISOString();
            const last = other && other.state !== "running" ? `error: exit ${other.exitCode}` : "ready";
            return ok(`${stamp} ${other?.name ?? "container"} started (simulated)\n${stamp} ${last} (simulated)\n`);
        }
        if (other) return ok(JSON.stringify([otherInspect(other)]));
        for (const [project, services] of projects) {
            const service = services.find((item) => serviceContainerId(project, item.name) === id);
            if (!service) continue;
            return ok(
                JSON.stringify([
                    {
                        Id: id,
                        Name: `/${containerNameOf(project, service.name)}`,
                        Image: service.imageId,
                        Created: "2026-10-05T08:31:11Z",
                        Config: { Image: service.image },
                        State: {
                            Status: service.state,
                            Running: service.state === "running",
                            Paused: false,
                            Restarting: false,
                            ExitCode: service.exitCode,
                            StartedAt: "2026-10-05T08:31:11Z",
                            FinishedAt: "0001-01-01T00:00:00Z",
                            ...(service.health ? { Health: { Status: service.health } } : {}),
                        },
                        HostConfig: { RestartPolicy: { Name: "unless-stopped" } },
                        NetworkSettings: { Ports: {} },
                        Mounts: [],
                    },
                ]),
            );
        }
        return { code: 1, stdout: "[]", stderr: `Error: No such container: ${id}`, timedOut: false, truncated: false };
    }
    const project = arg(args, "-p") ?? basename(arg(args, "--project-directory") ?? "");
    const composeFile = arg(args, "-f") ?? "";
    const containerName = (service: string) => `${project}-${service}-1`;
    if (args.includes("version")) return ok("Docker Compose version v5.6.0 (simulated)");
    if (args.includes("ls")) {
        return ok(
            JSON.stringify(
                [...projects].map(([name, services]) => ({
                    Name: name,
                    Status: projectStatus(services),
                    ConfigFiles: join(stacksRoot, name, "compose.yaml"),
                })),
            ),
        );
    }
    if (args.includes("ps")) {
        const services = projects.get(project) ?? [];
        if (args.includes("-q")) {
            const serviceFilter = args[args.length - 1];
            const running = services.filter((service) => service.state === "running" && (!serviceFilter || service.name === serviceFilter));
            return ok(running.map((service) => serviceContainerId(project, service.name)).join("\n"));
        }
        return ok(
            services
                .map((service) =>
                    JSON.stringify({
                        Service: service.name,
                        Name: containerName(service.name),
                        Image: service.image,
                        State: service.state,
                        Health: service.health,
                        ExitCode: service.exitCode,
                    }),
                )
                .join("\n"),
        );
    }
    if (args.includes("images")) {
        return ok(
            JSON.stringify(
                (projects.get(project) ?? []).map((service) => ({ ContainerName: containerName(service.name), ID: service.imageId })),
            ),
        );
    }
    if (args.includes("config")) {
        const services = await servicesOf(composeFile);
        if (services.length === 0) {
            return fail(
                `validating ${basename(dirname(composeFile))}: services must be a mapping with at least one service (simulated check)`,
            );
        }
        // Preview supports a literal top-level name; real Compose handles the
        // full interpolation and YAML syntax in production.
        const source = await readFile(composeFile, "utf8");
        const explicitName = /^name:\s*["']?([a-z0-9][a-z0-9_-]*)["']?\s*$/m.exec(source)?.[1];
        if (args.includes("--services")) return ok(`${services.map((service) => service.name).join("\n")}\n`);
        return args.includes("--quiet")
            ? ok()
            : ok(
                  JSON.stringify({
                      name: explicitName ?? (basename(dirname(composeFile)) || project),
                      services: Object.fromEntries(
                          services.map((service) => [
                              service.name,
                              { image: service.image, build: service.build ? "." : undefined, labels: service.labels },
                          ]),
                      ),
                  }),
              );
    }
    const wanted = (await servicesOf(composeFile)).map((service) => ({ name: service.name, image: service.image ?? "busybox" }));
    if (args.includes("pull")) {
        for (const service of wanted) {
            const newer = registry.get(service.image);
            if (!newer) {
                await stream(options, [` ${service.name} Error: pull access denied for ${service.image} (simulated: unknown image)`]);
            } else if (localTags.get(service.image) === newer) {
                await stream(options, [` ${service.name} Pulled: image is up to date`]);
            } else {
                localTags.set(service.image, newer);
                await stream(options, [` ${service.name} Pulling`, ` ${service.name} Pulled: downloaded newer image for ${service.image}`]);
            }
        }
        return ok();
    }
    if (args.includes("up")) {
        const before = new Map((projects.get(project) ?? []).map((service) => [service.name, service]));
        const next: Service[] = [];
        for (const service of wanted) {
            if (!localTags.has(service.image)) {
                const remote = registry.get(service.image);
                if (!remote) return fail(`pull access denied for ${service.image} (simulated: unknown image)`);
                localTags.set(service.image, remote);
                await stream(options, [` ${service.name} Pulled`]);
            }
            const id = localTags.get(service.image)!;
            const current = before.get(service.name);
            const unchanged =
                current !== undefined && current.imageId === id && current.image === service.image && current.state === "running";
            const name = containerName(service.name);
            await stream(
                options,
                unchanged
                    ? [` Container ${name}  Running`]
                    : [` Container ${name}  ${current ? "Recreated" : "Created"}`, ` Container ${name}  Started`],
            );
            next.push({
                name: service.name,
                image: service.image,
                imageId: id,
                state: "running",
                exitCode: 0,
                health: current?.health ?? "",
            });
        }
        projects.set(project, next);
        return ok();
    }
    if (args.includes("restart") || args.includes("stop")) {
        const stopping = args.includes("stop");
        const services = projects.get(project) ?? [];
        await stream(
            options,
            services.map((service) => ` Container ${containerName(service.name)}  ${stopping ? "Stopped" : "Restarted"}`),
        );
        for (const service of services)
            Object.assign(service, stopping ? { state: "exited", exitCode: 0 } : { state: "running", exitCode: 0 });
        return ok();
    }
    if (args.includes("down")) {
        await stream(options, [
            ...(projects.get(project) ?? []).map((service) => ` Container ${containerName(service.name)}  Removed`),
            ` Network ${project}_default  Removed`,
        ]);
        projects.delete(project);
        return ok();
    }
    return fail(`preview: unsupported docker call: ${args.join(" ")}`);
};

const provider = createComposeProvider({ runner });
// One-shot history reads also normally spawn `docker compose logs`; simulate them.
provider.readLogs = async (target) => {
    const services = projects.get(target.project ?? "") ?? [];
    if (services.length === 0) return ok("");
    const stamp = new Date().toISOString();
    const stdout = services.map((service) => `${service.name}-1  | ${stamp} started (simulated history)`).join("\n") + "\n";
    return ok(stdout);
};
// Log follows normally spawn `docker compose logs`; simulate them instead.
provider.followLogs = async (target, onChunk, signal) => {
    const services = projects.get(target.project ?? "") ?? [];
    const running = services.filter((service) => service.state === "running");
    const stamp = () => new Date().toISOString();
    for (const service of services) onChunk(`${service.name}-1  | ${stamp()} started (simulated history)\n`);
    let tick = 0;
    while (!signal.aborted && running.length > 0) {
        await sleep(1500);
        if (signal.aborted) break;
        const service = running[tick % running.length]!;
        onChunk(`${service.name}-1  | ${stamp()} GET /health 200, line ${++tick} (simulated) é\n`);
    }
    return { code: 0, timedOut: false };
};
await provider.detect();

// ---- Panel ------------------------------------------------------------------

const config = loadConfig({
    ...process.env,
    STACKS_DIR: stacksRoot,
    COMPOSE_PANEL_DEV: "true",
    COMPOSE_PANEL_ADMIN_USER: "admin",
    COMPOSE_PANEL_ADMIN_PASSWORD_HASH: await Bun.password.hash(PASSWORD, { algorithm: "argon2id" }),
    COMPOSE_PANEL_DATABASE_EXPLORER_URL: process.env.COMPOSE_PANEL_DATABASE_EXPLORER_URL || "https://db.example.com",
    COMPOSE_PANEL_COMMAND_EXEC_ENABLED: process.env.COMPOSE_PANEL_COMMAND_EXEC_ENABLED || "true",
    COMPOSE_PANEL_COMMAND_HISTORY_ENABLED: process.env.COMPOSE_PANEL_COMMAND_HISTORY_ENABLED || "true",
});
const app = createApp({ config, stacksRoot, provider, runner });
const server = Bun.serve({ hostname: "127.0.0.1", port: config.port, fetch: (request) => app.fetch(request) });

console.info(`
  Compose Panel preview: http://127.0.0.1:${server.port}
  Sign in as admin / ${PASSWORD}

  Docker is SIMULATED: no command runs, nothing real is touched.
  Demo stacks: ${stacksRoot}  (bun run preview --reset to recreate)
  Open release: deployed version + commit, declared staging/build/application links.
  Open db: the "Explore the database" card links to the configured explorer (simulated).
  Try Pull, then Up: the deployed version changes only after Up (all simulated).
  Try New stack: name scratch; paste services: / app: / image: busybox (YAML).
  Creation writes only demo files; deploying remains a separate Up action.
  Ctrl+C to stop.
`);

for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, async () => {
        await app.beginShutdown(1000);
        await server.stop(true);
        process.exit(0);
    });
}
