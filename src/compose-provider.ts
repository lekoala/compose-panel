import { mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compactComposeProgress } from "./compose-progress.ts";
import { composeEnvironment, runCommand, type CommandResult, type DockerRunner } from "./docker.ts";
import { projectMetadata, type DeclaredMetadata } from "./deployment.ts";
import { projectRolloutLabels, type ServiceRolloutFacts } from "./rollout.ts";
import {
    isDigestPinnedReference,
    isDigestEnvKey,
    isImageDigest,
    isImageRepository,
    projectDigestDeployLabels,
    promotionConfigurationFingerprint,
    verifyEffectivePromotion,
    type ServiceDeployFact,
} from "./digest-deploy.ts";
import { parseManagedSiteComposeFacts, type ManagedSiteComposeFacts } from "./managed-site-profile.ts";

export class ComposeUnsupportedError extends Error {
    constructor(operation: string) {
        super(`The configured Compose provider does not support "${operation}".`);
        this.name = "ComposeUnsupportedError";
    }
}

export interface ComposeOperations {
    ls: boolean;
    ps: boolean;
    config: boolean;
    logs: boolean;
}

export interface ComposeCapabilities {
    engine: string;
    /** Whether the provider answered a version probe at startup. */
    available: boolean;
    operations: ComposeOperations;
    /**
     * Whether `config --hash` hashes services the way containers are created
     * (environment resolved, Compose 5.5.0+). Gates "Recreate pending" (ADR 0032).
     */
    configHashes: boolean;
}

export interface ComposeTarget {
    /** Known Compose project name; omitted for a stack that is not deployed yet. */
    project?: string;
    composeFile: string;
    cwd: string;
    /** Verified `.env` path; passed explicitly so Compose cannot read one implicitly. */
    envFile?: string;
    /** Single service to scope a read to. Validated against discovery, never free text. */
    service?: string;
    timeoutMs?: number;
    maxBytes?: number;
    /** Live pipe chunks while a mutation runs. Retention stays capped. */
    onOutput?: (chunk: string) => void;
}

/**
 * A deployed project addressed by the exact files Compose recorded in its
 * container labels: several `-f` files and `--env-file`s, in order. Used by the
 * self-update only (ADR 0018); stacks keep the single-file `ComposeTarget`.
 */
export interface ComposeProjectFiles {
    project: string;
    /** Absolute project directory. */
    cwd: string;
    /** Absolute Compose files, in their original order. */
    composeFiles: string[];
    /** Absolute interpolation files, in their original order. */
    envFiles: string[];
}

/**
 * Allow-listed projection of one service from `config --format json`: only the
 * image reference and whether the service is built. The interpolated
 * configuration never leaves the provider.
 */
export type DigestPromotionCheck = { ok: true; fingerprint: string } | { ok: false; reason: string };

export interface ServiceImageFact {
    image: string | null;
    build: boolean;
}

/**
 * Boundary around the Compose CLI. The rest of the application depends on these
 * business operations, never on the concrete executable or its argument layout,
 * so a second engine can be added later without scattering engine checks.
 *
 * V1 ships the Docker implementation only. See docs/adr/0005.
 */
export interface ComposeProvider {
    readonly engine: string;
    capabilities(): ComposeCapabilities;
    /** Probe the provider at startup and record what it can do. */
    detect(): Promise<ComposeCapabilities>;
    listProjects(options?: { timeoutMs?: number }): Promise<CommandResult>;
    /** Resolve only the effective name; never return or publish interpolated config. */
    projectName(input: {
        composeFile: string;
        cwd: string;
        envFile?: string;
        timeoutMs?: number;
        /** Fail closed on remote OCI Compose resources instead of fetching them. */
        disableOciRemote?: boolean;
    }): Promise<string | null>;
    projectServices(input: {
        project: string;
        composeFile: string;
        cwd: string;
        envFile?: string;
        timeoutMs?: number;
        /** Fail closed on remote OCI Compose resources instead of fetching them. */
        disableOciRemote?: boolean;
        /** Omit `--all`: only active service containers, and Compose excludes one-off `run` jobs. */
        activeOnly?: boolean;
    }): Promise<CommandResult>;
    /**
     * Read-only: IDs of the currently running containers of one service, from
     * `compose ps --status running -q`. `null` when Compose fails, times out or
     * truncates, or the service name is invalid: callers must refuse, never
     * guess a container. Used to pin one container for the application toolbox
     * ([ADR 0026]).
     */
    runningContainerIds(input: {
        project: string;
        composeFile: string;
        cwd: string;
        service: string;
        envFile?: string;
        timeoutMs?: number;
    }): Promise<string[] | null>;
    /**
     * Read-only: every container of one service, in any state (`ps -a -q`).
     * `null` when Compose fails, times out, truncates or prints a surprising
     * ID: a rollout must refuse, never reduce a partial answer to "one".
     */
    serviceContainerIds(input: {
        project: string;
        composeFile: string;
        cwd: string;
        service: string;
        envFile?: string;
    }): Promise<string[] | null>;
    /**
     * Read-only allow-listed projection of `config --format json` for every
     * service: image, conflicting Compose fields and only `panel.rollout.*`
     * labels. No interpolated config leaves the provider. `null` on any
     * failure or unexpected shape.
     */
    serviceRolloutFacts(input: {
        project: string;
        composeFile: string;
        cwd: string;
        envFile?: string;
    }): Promise<Map<string, ServiceRolloutFacts> | null>;
    /** Pull only one service, still skipping locally built services (ADR 0022). */
    pullService(target: ComposeTarget & { service: string }): Promise<CommandResult>;
    /**
     * Start one extra replica of a service without recreating the existing one:
     * `up -d --no-deps --no-recreate --no-build --pull never --scale svc=N`.
     * Used only by the opt-in rollout (ADR 0035).
     */
    scaleService(target: ComposeTarget & { service: string; replicas: number }): Promise<CommandResult>;
    /** Read-only: which image ID each container of the project runs. */
    projectImages(input: {
        project: string;
        composeFile: string;
        cwd: string;
        envFile?: string;
        timeoutMs?: number;
        /** Fail closed on remote OCI Compose resources instead of fetching them. */
        disableOciRemote?: boolean;
    }): Promise<CommandResult>;
    /**
     * Read-only: local details (ID, digests, creation date, labels) of images
     * given by reference or ID. References that do not look like an image
     * reference or ID are dropped, never passed to the CLI.
     */
    inspectImages(refs: string[], options?: { timeoutMs?: number }): Promise<CommandResult>;
    /**
     * Read-only: what the effective configuration declares per service, as an
     * allow-listed projection (`image`, `build`), for the remote image check
     * (ADR 0041). Compose already leaves inactive `profiles:` services out of
     * its effective config; a service that is listed but still carries a
     * `profiles:` entry is active and is kept. `null` on any failure or
     * unexpected shape: the check refuses rather than guess.
     */
    serviceImageFacts(input: {
        project?: string;
        composeFile: string;
        cwd: string;
        envFile?: string;
        timeoutMs?: number;
        /** Fail closed on remote OCI Compose resources instead of fetching them. */
        disableOciRemote?: boolean;
    }): Promise<Map<string, ServiceImageFact> | null>;
    /**
     * Read-only allow-listed projection for digest deployment (ADR 0065):
     * each service's effective image, whether it builds, and only the three
     * `panel.deploy.*` labels. No interpolated config leaves the provider.
     * `null` on any failure or unexpected shape.
     */
    serviceDeployFacts(input: {
        project?: string;
        composeFile: string;
        cwd: string;
        envFile?: string;
    }): Promise<Map<string, ServiceDeployFact> | null>;
    /**
     * Compare the complete effective configuration before and after replacing
     * the verified `.env` by `candidateEnvFile`. Only a safe verdict leaves
     * the provider: no interpolated service, resource or secret value. `null`
     * means Compose could not prove the comparison; `ok: false` means it proved
     * a forbidden difference.
     */
    verifyDigestPromotion(input: {
        project?: string;
        composeFile: string;
        cwd: string;
        envFile?: string;
        candidateEnvFile: string;
        service: string;
        repository: string;
        digest: string;
        digestEnv: string;
        timeoutMs?: number;
    }): Promise<DigestPromotionCheck | null>;
    /**
     * Opaque fingerprint of the current effective configuration with only the
     * selected service image excluded. Used to re-prove external Compose
     * dependencies immediately before recreation; it is never logged.
     */
    digestPromotionFingerprint(input: {
        project?: string;
        composeFile: string;
        cwd: string;
        envFile?: string;
        service: string;
        timeoutMs?: number;
    }): Promise<string | null>;
    /**
     * Pull one exact immutable `repository@sha256:...` reference. This is not
     * the mutable-tag Compose pull path: the argument is validated as a digest
     * reference before reaching the fixed Docker command.
     */
    pullImageExact(input: { reference: string; timeoutMs?: number; onOutput?: (chunk: string) => void }): Promise<CommandResult>;
    /**
     * Read-only: the managed-site profile projection of `config --format json`
     * (ADR 0042, ADR 0043): effective project name, services, ports, mounts,
     * `tmpfs`, `volumes_from` and external networks. Only these facts leave the
     * provider; the interpolated configuration never does. When `project` is
     * omitted, `-p` is not injected, so `name` is the effective project the
     * files declare — the value the deploy compares before it injects `-p`.
     * `null` on any failure or unexpected shape.
     */
    managedSiteFacts(input: {
        project?: string;
        composeFile: string;
        cwd: string;
        envFile?: string;
    }): Promise<ManagedSiteComposeFacts | null>;
    /**
     * Read-only: the top-level digest a mutable tag resolves to in its
     * registry, through `docker buildx imagetools inspect --format
     * '{{json .Manifest}}'` (ADR 0041). No builder is needed for a registry
     * read. The reference is validated and passed after the fixed arguments,
     * so it can never be read as a flag; raw output stays with the caller.
     */
    inspectRemoteManifest(ref: string, options?: { timeoutMs?: number }): Promise<CommandResult>;
    /**
     * Read-only: `container inspect` of containers named by `compose ps`. Used
     * only when a running container's image can no longer be inspected (the
     * containerd image store drops an image once its tag moves), to read the
     * OCI labels the container inherited from it (ADR 0023). Names that do not
     * look like container names are dropped, never passed to the CLI.
     */
    inspectContainers(names: string[], options?: { timeoutMs?: number }): Promise<CommandResult>;
    /**
     * Read-only: the configuration hash of each service as `up` would compute
     * it now (`config --hash "*"`), in the same project context as a mutation
     * (ADR 0032). Only service names and hashes leave the provider. `null` when
     * the Compose version is not validated for it, or on any failure or
     * unexpected line: callers show nothing, never a guess.
     */
    serviceConfigHashes(input: {
        project: string;
        composeFile: string;
        cwd: string;
        envFile?: string;
    }): Promise<Map<string, string> | null>;
    /** Allow-listed resolved labels only; raw config and stderr remain private. */
    stackMetadata(target: ComposeTarget): Promise<DeclaredMetadata | null>;
    validateConfig(input: { directory: string; composeFile: string; envFile?: string; projectName?: string }): Promise<CommandResult>;
    /**
     * Read-only service names from the effective config (`config --services`),
     * in the same context as a mutation. `null` when Compose fails, times out,
     * truncates, or prints an unexpected name: callers must refuse, never use a
     * partial list. No `--profiles` flag is ever passed, so a service disabled
     * by its profile cannot be activated implicitly.
     */
    listServices(target: ComposeTarget): Promise<string[] | null>;
    pull(target: ComposeTarget): Promise<CommandResult>;
    up(target: ComposeTarget): Promise<CommandResult>;
    stop(target: ComposeTarget): Promise<CommandResult>;
    start(target: ComposeTarget): Promise<CommandResult>;
    restart(target: ComposeTarget): Promise<CommandResult>;
    down(target: ComposeTarget): Promise<CommandResult>;
    /**
     * The image reference one service resolves to in the effective config.
     * Only that string is returned: the interpolated config never leaves the
     * provider. `null` when Compose fails or the service is absent.
     */
    serviceImage(input: ComposeProjectFiles & { service: string }): Promise<string | null>;
    /**
     * Read-only: the image reference one service resolves to, plus whether the
     * effective configuration still builds it locally. Only those two facts
     * leave the provider. `null` when Compose fails or the service is absent.
     */
    serviceImageDetails(input: ComposeProjectFiles & { service: string }): Promise<{ image: string; build: boolean } | null>;
    /**
     * Recreate one service from the local image only:
     * `up -d --no-deps --no-build --pull never <service>`. Nothing is pulled or
     * built, and no other service is touched. `force: true` adds
     * `--force-recreate`: a release switch changes only a bind-mounted pointer,
     * which Compose cannot detect, so the container must be replaced
     * explicitly.
     */
    recreateService(
        input: ComposeProjectFiles & {
            service: string;
            force?: boolean;
            timeoutMs?: number;
            onOutput?: (chunk: string) => void;
        },
    ): Promise<CommandResult>;
    /**
     * Stop or start exactly one service of a project addressed by its exact
     * files: `stop -- <service>` / `start -- <service>`. Used only by the
     * managed-site deploy (ADR 0043), which stops the gateway before the
     * pointer switch and starts it after the runtime recreation. The service
     * name is validated against the Compose grammar and always passed after
     * `--`, so it can never be read as an option. Neither call touches another
     * service or another project.
     */
    stopService(
        input: ComposeProjectFiles & { service: string; timeoutMs?: number; onOutput?: (chunk: string) => void },
    ): Promise<CommandResult>;
    startService(
        input: ComposeProjectFiles & { service: string; timeoutMs?: number; onOutput?: (chunk: string) => void },
    ): Promise<CommandResult>;
    /**
     * One-shot history read: `compose logs --tail N --timestamps --no-color`,
     * bounded by the runner timeout and output cap and without following.
     * A short read, never a subscription (see `followLogs`).
     */
    readLogs(target: ComposeTarget & { tailLines?: number }): Promise<CommandResult>;
    /**
     * Follow `compose logs` until it exits or `signal` aborts. Chunks are
     * forwarded to `onChunk` as they arrive; the caller caps and broadcasts.
     * Aborting the signal kills the subprocess. Never uses a shell.
     */
    followLogs(
        target: ComposeTarget & { tailLines?: number },
        onChunk: (chunk: string) => void,
        signal: AbortSignal,
    ): Promise<{ code: number; timedOut: boolean; terminationUnconfirmed?: boolean }>;
}

class DockerComposeProvider implements ComposeProvider {
    readonly engine = "docker";
    private caps: ComposeCapabilities = {
        engine: "docker",
        available: false,
        operations: { ls: true, ps: true, config: true, logs: true },
        configHashes: false,
    };

    constructor(
        private readonly runner: DockerRunner,
        private readonly dockerPath: string = "docker",
    ) {}

    capabilities(): ComposeCapabilities {
        return this.caps;
    }

    async detect(): Promise<ComposeCapabilities> {
        const result = await this.runner(["compose", "version", "--short"]);
        const available = result.code === 0 && !result.timedOut;
        this.caps = {
            engine: this.engine,
            available,
            operations: { ls: true, ps: true, config: true, logs: true },
            configHashes: available && !result.truncated && hashesResolveEnvironment(result.stdout),
        };
        return this.caps;
    }

    listProjects(options: { timeoutMs?: number } = {}): Promise<CommandResult> {
        if (!this.caps.operations.ls) return Promise.reject(new ComposeUnsupportedError("ls"));
        return this.runner(
            ["compose", "ls", "--all", "--format", "json"],
            options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : undefined,
        );
    }

    async projectName(input: {
        composeFile: string;
        cwd: string;
        envFile?: string;
        timeoutMs?: number;
        disableOciRemote?: boolean;
    }): Promise<string | null> {
        const args = ["compose"];
        if (input.envFile) args.push("--env-file", input.envFile);
        args.push("--project-directory", input.cwd, "-f", input.composeFile, "config", "--format", "json");
        const env = input.disableOciRemote ? { ...composeEnvironment(), COMPOSE_EXPERIMENTAL_OCI_REMOTE: "false" } : undefined;
        const result = await this.runner(args, {
            cwd: input.cwd,
            ...(env ? { env } : {}),
            ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
        });
        if (result.code !== 0 || result.timedOut || result.truncated) return null;
        try {
            const value: unknown = JSON.parse(result.stdout);
            const name = (value as { name?: unknown } | null)?.name;
            return typeof name === "string" && /^[a-z0-9][a-z0-9_-]*$/.test(name) ? name : null;
        } catch {
            // Config and stderr may contain secrets; expose neither.
            return null;
        }
    }

    projectServices(input: {
        project: string;
        composeFile: string;
        cwd: string;
        envFile?: string;
        timeoutMs?: number;
        activeOnly?: boolean;
    }): Promise<CommandResult> {
        if (!this.caps.operations.ps) return Promise.reject(new ComposeUnsupportedError("ps"));
        const command = input.activeOnly ? ["ps", "--format", "json"] : ["ps", "--all", "--format", "json"];
        return this.readProject(input, command, input.timeoutMs);
    }

    projectImages(input: {
        project: string;
        composeFile: string;
        cwd: string;
        envFile?: string;
        timeoutMs?: number;
    }): Promise<CommandResult> {
        if (!this.caps.operations.ps) return Promise.reject(new ComposeUnsupportedError("images"));
        return this.readProject(input, ["images", "--format", "json"], input.timeoutMs);
    }

    private readProject(
        input: { project?: string; composeFile: string; cwd: string; envFile?: string; disableOciRemote?: boolean },
        command: string[],
        timeoutMs?: number,
    ): Promise<CommandResult> {
        const args = ["compose"];
        if (input.project) args.push("-p", input.project);
        if (input.envFile) args.push("--env-file", input.envFile);
        args.push("--project-directory", input.cwd, "-f", input.composeFile, ...command);
        const env = input.envFile ? composeEnvironment() : { ...composeEnvironment(), COMPOSE_DISABLE_ENV_FILE: "true" };
        if (input.disableOciRemote) env.COMPOSE_EXPERIMENTAL_OCI_REMOTE = "false";
        const options: { cwd: string; env?: Record<string, string>; timeoutMs?: number } = {
            cwd: input.cwd,
            // An absent verified file must not become an implicit .env read.
            // Explicit operator COMPOSE_ENV_FILES remains supported (ADR 0008).
            env,
        };
        if (timeoutMs !== undefined) options.timeoutMs = timeoutMs;
        return this.runner(args, options);
    }

    async runningContainerIds(input: {
        project: string;
        composeFile: string;
        cwd: string;
        service: string;
        envFile?: string;
        timeoutMs?: number;
    }): Promise<string[] | null> {
        if (!this.caps.operations.ps) return null;
        if (!isComposeServiceName(input.service)) return null;
        const args = ["compose", "-p", input.project];
        // The verified `.env` is passed explicitly, exactly like a mutation, so
        // Compose cannot read one implicitly (COMPOSE_ENV_FILES or a local file).
        if (input.envFile) args.push("--env-file", input.envFile);
        args.push("-f", input.composeFile, "ps", "--status", "running", "-q", input.service);
        const options: { cwd: string; timeoutMs?: number } = { cwd: input.cwd };
        if (input.timeoutMs !== undefined) options.timeoutMs = input.timeoutMs;
        const result = await this.runner(args, options);
        if (result.code !== 0 || result.timedOut || result.truncated) return null;
        const ids = result.stdout
            .split("\n")
            .map((line) => line.trim())
            .filter(Boolean);
        // A partial or surprising answer must never be used to pick a container.
        if (!ids.every((id) => /^[0-9a-f]{12,64}$/.test(id))) return null;
        return [...new Set(ids)];
    }

    async serviceContainerIds(input: {
        project: string;
        composeFile: string;
        cwd: string;
        service: string;
        envFile?: string;
    }): Promise<string[] | null> {
        if (!this.caps.operations.ps) return null;
        if (!isComposeServiceName(input.service)) return null;
        const args = ["compose", "-p", input.project];
        if (input.envFile) args.push("--env-file", input.envFile);
        // `-a` includes stopped and created containers: a rollout must know that
        // an old instance is still around, not only the running ones.
        args.push("-f", input.composeFile, "ps", "-a", "-q", input.service);
        const result = await this.runner(args, { cwd: input.cwd });
        if (result.code !== 0 || result.timedOut || result.truncated) return null;
        const ids = result.stdout
            .split("\n")
            .map((line) => line.trim())
            .filter(Boolean);
        if (!ids.every((id) => /^[0-9a-f]{12,64}$/.test(id))) return null;
        return [...new Set(ids)];
    }

    async serviceRolloutFacts(input: {
        project: string;
        composeFile: string;
        cwd: string;
        envFile?: string;
    }): Promise<Map<string, ServiceRolloutFacts> | null> {
        if (!this.caps.operations.config) return null;
        const result = await this.readProject(input, ["config", "--format", "json"]);
        // stderr may echo interpolated values: it is never read.
        if (result.code !== 0 || result.timedOut || result.truncated) return null;
        return parseServiceRolloutFacts(result.stdout);
    }

    inspectImages(refs: string[], options: { timeoutMs?: number } = {}): Promise<CommandResult> {
        const safe = [...new Set(refs)].filter((ref) => isImageReference(ref) || isDigestPinnedReference(ref));
        if (safe.length === 0) return Promise.resolve({ code: 0, stdout: "[]", stderr: "", timedOut: false, truncated: false });
        // `--` ends option parsing: a reference can never be read as a flag.
        return this.runner(
            ["image", "inspect", "--", ...safe],
            options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : undefined,
        );
    }

    inspectContainers(names: string[], options: { timeoutMs?: number } = {}): Promise<CommandResult> {
        const safe = [...new Set(names)].filter(isContainerName);
        if (safe.length === 0) return Promise.resolve({ code: 0, stdout: "[]", stderr: "", timedOut: false, truncated: false });
        return this.runner(
            ["container", "inspect", "--", ...safe],
            options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : undefined,
        );
    }

    async inspectRemoteManifest(ref: string, options: { timeoutMs?: number } = {}): Promise<CommandResult> {
        // A mutable tag only: a digest-pinned reference is never checked.
        if (!isImageReference(ref) || ref.includes("@")) {
            return { code: -1, stdout: "", stderr: "", timedOut: false, truncated: false };
        }
        // Buildx initialises its own state (and takes a lock) under
        // BUILDX_CONFIG or $DOCKER_CONFIG/buildx. The documented private
        // registry setup mounts DOCKER_CONFIG read-only so Pull can
        // authenticate; without a writable BUILDX_CONFIG the check would then
        // fail before reading any credential. Fall back to a panel-owned
        // ephemeral directory, and leave an operator-provided value untouched.
        const env = composeEnvironment();
        if (!env.BUILDX_CONFIG) {
            const dir = join(tmpdir(), "compose-panel", "buildx");
            try {
                await mkdir(dir, { recursive: true, mode: 0o700 });
                env.BUILDX_CONFIG = dir;
            } catch {
                // Let buildx report the failure as a normal unknown result.
            }
        }
        // Fixed arguments; the validated reference comes last, so it can never
        // be parsed as a flag (`isImageReference` requires a leading letter or
        // digit). The manifest object is small: the cap is just a guard.
        return this.runner(["buildx", "imagetools", "inspect", "--format", "{{json .Manifest}}", ref], {
            timeoutMs: options.timeoutMs,
            maxBytes: 64 * 1024,
            env,
        });
    }

    async serviceImageFacts(input: {
        project?: string;
        composeFile: string;
        cwd: string;
        envFile?: string;
        timeoutMs?: number;
        disableOciRemote?: boolean;
    }): Promise<Map<string, ServiceImageFact> | null> {
        if (!this.caps.operations.config) return null;
        const result = await this.readProject(input, ["config", "--format", "json"], input.timeoutMs);
        // stderr may echo interpolated values: it is never read.
        if (result.code !== 0 || result.timedOut || result.truncated) return null;
        return parseServiceImageFacts(result.stdout);
    }

    async serviceDeployFacts(input: {
        project?: string;
        composeFile: string;
        cwd: string;
        envFile?: string;
    }): Promise<Map<string, ServiceDeployFact> | null> {
        if (!this.caps.operations.config) return null;
        const result = await this.readProject(input, ["config", "--format", "json"]);
        // stderr may echo interpolated values: it is never read.
        if (result.code !== 0 || result.timedOut || result.truncated) return null;
        return parseServiceDeployFacts(result.stdout);
    }

    async verifyDigestPromotion(input: {
        project?: string;
        composeFile: string;
        cwd: string;
        envFile?: string;
        candidateEnvFile: string;
        service: string;
        repository: string;
        digest: string;
        digestEnv: string;
        timeoutMs?: number;
    }): Promise<DigestPromotionCheck | null> {
        if (!this.caps.operations.config) return null;
        if (
            !isComposeServiceName(input.service) ||
            !isImageRepository(input.repository) ||
            !isImageDigest(input.digest) ||
            !isDigestEnvKey(input.digestEnv)
        ) {
            return { ok: false, reason: "The digest deployment target is not valid." };
        }
        const read = async (envFile: string | undefined, project: string | undefined) => {
            const result = await this.readProject({ ...input, project, envFile }, ["config", "--format", "json"], input.timeoutMs);
            // stderr may echo interpolated values: it is never read.
            if (result.code !== 0 || result.timedOut || result.truncated) return null;
            try {
                return JSON.parse(result.stdout) as unknown;
            } catch {
                return null;
            }
        };
        const [before, after] = [await read(input.envFile, input.project), await read(input.candidateEnvFile, input.project)];
        if (before === null || after === null) return null;
        const scoped = verifyEffectivePromotion(before, after, input.service, input.repository, input.digest, input.digestEnv);
        if (!scoped.ok) return scoped;
        const beforePinnedName = (before as { name?: unknown }).name;
        const afterPinnedName = (after as { name?: unknown }).name;
        if (input.project !== undefined && (beforePinnedName !== input.project || afterPinnedName !== input.project)) {
            return { ok: false, reason: "Docker Compose did not preserve the verified project identity." };
        }

        // `-p` intentionally pins the execution identity. Compare the identity
        // the files would resolve without it too: a digest variable interpolated
        // into `name:` must not make the standalone Compose CLI point at another
        // project after publication.
        const [beforeOpen, afterOpen] = [await read(input.envFile, undefined), await read(input.candidateEnvFile, undefined)];
        if (beforeOpen === null || afterOpen === null) return null;
        const beforeName = (beforeOpen as { name?: unknown }).name;
        const afterName = (afterOpen as { name?: unknown }).name;
        if (typeof beforeName !== "string" || typeof afterName !== "string" || beforeName !== afterName) {
            return { ok: false, reason: "Changing this variable changes the Compose project identity." };
        }
        const fingerprint = promotionConfigurationFingerprint(before, input.service);
        return fingerprint ? { ok: true, fingerprint } : null;
    }

    async digestPromotionFingerprint(input: {
        project?: string;
        composeFile: string;
        cwd: string;
        envFile?: string;
        service: string;
        timeoutMs?: number;
    }): Promise<string | null> {
        if (!this.caps.operations.config || !isComposeServiceName(input.service)) return null;
        const result = await this.readProject(input, ["config", "--format", "json"], input.timeoutMs);
        // stderr may echo interpolated values: it is never read.
        if (result.code !== 0 || result.timedOut || result.truncated) return null;
        try {
            return promotionConfigurationFingerprint(JSON.parse(result.stdout), input.service);
        } catch {
            return null;
        }
    }

    pullImageExact(input: { reference: string; timeoutMs?: number; onOutput?: (chunk: string) => void }): Promise<CommandResult> {
        if (!isDigestPinnedReference(input.reference)) return Promise.reject(new Error("Invalid immutable image reference."));
        return this.runner(["image", "pull", "--quiet", input.reference], {
            timeoutMs: input.timeoutMs,
            onChunk: input.onOutput,
        });
    }

    async managedSiteFacts(input: {
        project?: string;
        composeFile: string;
        cwd: string;
        envFile?: string;
    }): Promise<ManagedSiteComposeFacts | null> {
        if (!this.caps.operations.config) return null;
        const result = await this.readProject(input, ["config", "--format", "json"]);
        // stderr may echo interpolated values: it is never read.
        if (result.code !== 0 || result.timedOut || result.truncated) return null;
        return parseManagedSiteComposeFacts(result.stdout);
    }

    async serviceConfigHashes(input: {
        project: string;
        composeFile: string;
        cwd: string;
        envFile?: string;
    }): Promise<Map<string, string> | null> {
        if (!this.caps.configHashes || !this.caps.operations.config) return null;
        const result = await this.readProject(input, ["config", "--hash", "*"]);
        // stderr may echo interpolated values: it is never read.
        if (result.code !== 0 || result.timedOut || result.truncated) return null;
        return parseConfigHashes(result.stdout);
    }

    validateConfig(input: { directory: string; composeFile: string; envFile?: string; projectName?: string }): Promise<CommandResult> {
        if (!this.caps.operations.config) return Promise.reject(new ComposeUnsupportedError("config"));
        const args = ["compose"];
        if (input.projectName) args.push("-p", input.projectName);
        if (input.envFile) args.push("--env-file", input.envFile);
        args.push("--project-directory", input.directory, "-f", input.composeFile, "config", "--quiet");
        return this.runner(args, { cwd: input.directory });
    }

    async stackMetadata(target: ComposeTarget): Promise<DeclaredMetadata | null> {
        if (!this.caps.operations.config) throw new ComposeUnsupportedError("config");
        const result = await this.runTarget(target, ["config", "--format", "json"]);
        if (result.code !== 0 || result.timedOut || result.truncated) return null;
        try {
            return projectMetadata(JSON.parse(result.stdout));
        } catch {
            return null;
        }
    }

    private runTarget(target: ComposeTarget, command: string[]): Promise<CommandResult> {
        const args = ["compose"];
        if (target.project) args.push("-p", target.project);
        if (target.envFile) args.push("--env-file", target.envFile);
        args.push("--project-directory", target.cwd, "-f", target.composeFile, ...command);
        return this.runner(args, { cwd: target.cwd, timeoutMs: target.timeoutMs, maxBytes: target.maxBytes, onChunk: target.onOutput });
    }

    /** Pull and Up may download images: their live progress is compacted (ADR 0034). */
    private async runPulling(target: ComposeTarget, command: string[]): Promise<CommandResult> {
        if (!target.onOutput) return this.runTarget(target, command);
        const progress = compactComposeProgress(target.onOutput);
        try {
            return await this.runTarget({ ...target, onOutput: (chunk) => progress.write(chunk) }, command);
        } finally {
            progress.flush();
        }
    }

    pull(target: ComposeTarget): Promise<CommandResult> {
        // ADR 0022: services with a `build:` section are skipped, including
        // ones that also declare `image:`. Those are built by Up, not pulled.
        // ADR 0041: an explicit Pull means "refresh now". Without `--policy
        // always`, a versioned tag already present is skipped under
        // `pull_policy: missing` (and always under `never`), so the action
        // would succeed without downloading anything. `up` keeps honouring
        // the declared policy; `--ignore-buildable` still exempts builds.
        const command = ["pull", "--ignore-buildable", "--policy", "always"];
        // Scoped (ADR 0041): one service, without touching the others.
        if (target.service !== undefined) {
            if (!isComposeServiceName(target.service)) return Promise.reject(new Error("Invalid service name."));
            return this.runPulling(target, [...command, "--", target.service]);
        }
        return this.runPulling(target, command);
    }

    pullService(target: ComposeTarget & { service: string }): Promise<CommandResult> {
        // Same code path as a scoped `pull`, so both can never diverge.
        return this.pull(target);
    }

    scaleService(target: ComposeTarget & { service: string; replicas: number }): Promise<CommandResult> {
        if (!isComposeServiceName(target.service)) return Promise.reject(new Error("Invalid service name."));
        if (!Number.isInteger(target.replicas) || target.replicas < 1 || target.replicas > 10) {
            return Promise.reject(new Error("Invalid replica count."));
        }
        // `--no-recreate` keeps the existing instance untouched; `--no-build`
        // and `--pull never` make the separate pull step the only download.
        return this.runTarget(target, [
            "up",
            "-d",
            "--no-deps",
            "--no-recreate",
            "--no-build",
            "--pull",
            "never",
            "--scale",
            `${target.service}=${target.replicas}`,
            "--",
            target.service,
        ]);
    }

    up(target: ComposeTarget): Promise<CommandResult> {
        // Scoped (ADR 0021): normal Up semantics for one service, without
        // starting its dependencies. Compose may still pull or build.
        if (target.service !== undefined && !isComposeServiceName(target.service)) {
            return Promise.reject(new Error("Invalid service name."));
        }
        const command = target.service === undefined ? ["up", "-d"] : ["up", "-d", "--no-deps", "--", target.service];
        return this.runPulling(target, command);
    }

    stop(target: ComposeTarget): Promise<CommandResult> {
        return this.runTarget(target, ["stop"]);
    }

    start(target: ComposeTarget): Promise<CommandResult> {
        return this.runTarget(target, ["start"]);
    }

    restart(target: ComposeTarget): Promise<CommandResult> {
        // Scoped (ADR 0021): `--no-deps` so dependents are not restarted.
        if (target.service !== undefined && !isComposeServiceName(target.service)) {
            return Promise.reject(new Error("Invalid service name."));
        }
        const command = target.service === undefined ? ["restart"] : ["restart", "--no-deps", "--", target.service];
        return this.runTarget(target, command);
    }

    down(target: ComposeTarget): Promise<CommandResult> {
        return this.runTarget(target, ["down"]);
    }

    private projectArgs(input: ComposeProjectFiles): string[] {
        const args = ["compose", "-p", input.project];
        for (const envFile of input.envFiles) args.push("--env-file", envFile);
        args.push("--project-directory", input.cwd);
        for (const file of input.composeFiles) args.push("-f", file);
        return args;
    }

    async serviceImageDetails(input: ComposeProjectFiles & { service: string }): Promise<{ image: string; build: boolean } | null> {
        if (!this.caps.operations.config) throw new ComposeUnsupportedError("config");
        const result = await this.runner([...this.projectArgs(input), "config", "--format", "json"], { cwd: input.cwd });
        if (result.code !== 0 || result.timedOut || result.truncated) return null;
        try {
            const value = JSON.parse(result.stdout) as {
                services?: Record<string, { image?: unknown; build?: unknown }>;
            } | null;
            const service = value?.services?.[input.service];
            if (!service || typeof service.image !== "string") return null;
            return { image: service.image, build: service.build !== undefined && service.build !== null && service.build !== false };
        } catch {
            // Config and stderr may contain secrets; expose neither.
            return null;
        }
    }

    async serviceImage(input: ComposeProjectFiles & { service: string }): Promise<string | null> {
        return (await this.serviceImageDetails(input))?.image ?? null;
    }

    recreateService(
        input: ComposeProjectFiles & {
            service: string;
            force?: boolean;
            timeoutMs?: number;
            onOutput?: (chunk: string) => void;
        },
    ): Promise<CommandResult> {
        // `--` ends option parsing: the service name can never be read as a flag.
        const args = [...this.projectArgs(input), "up", "-d", "--no-deps", "--no-build", "--pull", "never"];
        if (input.force === true) args.push("--force-recreate");
        args.push("--", input.service);
        // The bounded recreation contract never removes orphans. Compose also
        // reads COMPOSE_REMOVE_ORPHANS from the inherited operator environment,
        // so this scoped command explicitly neutralizes that external switch.
        const env = composeEnvironment();
        delete env.COMPOSE_REMOVE_ORPHANS;
        return this.runner(args, { cwd: input.cwd, timeoutMs: input.timeoutMs, onChunk: input.onOutput, env });
    }

    stopService(
        input: ComposeProjectFiles & { service: string; timeoutMs?: number; onOutput?: (chunk: string) => void },
    ): Promise<CommandResult> {
        return this.runServiceScoped(input, "stop");
    }

    startService(
        input: ComposeProjectFiles & { service: string; timeoutMs?: number; onOutput?: (chunk: string) => void },
    ): Promise<CommandResult> {
        return this.runServiceScoped(input, "start");
    }

    /** `stop`/`start` of one validated service, always after `--`. */
    private runServiceScoped(
        input: ComposeProjectFiles & { service: string; timeoutMs?: number; onOutput?: (chunk: string) => void },
        command: "stop" | "start",
    ): Promise<CommandResult> {
        if (!isComposeServiceName(input.service)) return Promise.reject(new Error("Invalid service name."));
        return this.runner([...this.projectArgs(input), command, "--", input.service], {
            cwd: input.cwd,
            timeoutMs: input.timeoutMs,
            onChunk: input.onOutput,
        });
    }

    readLogs(target: ComposeTarget & { tailLines?: number }): Promise<CommandResult> {
        if (!this.caps.operations.logs) return Promise.reject(new ComposeUnsupportedError("logs"));
        if (target.service !== undefined && !isComposeServiceName(target.service)) {
            return Promise.reject(new Error("Invalid service name."));
        }
        const tail = sanitizeComposeTailLines(target.tailLines);
        const args = ["compose"];
        if (target.project) args.push("-p", target.project);
        if (target.envFile) args.push("--env-file", target.envFile);
        args.push(
            "--project-directory",
            target.cwd,
            "-f",
            target.composeFile,
            "logs",
            "--tail",
            String(tail),
            "--timestamps",
            "--no-color",
        );
        // `--` ends option parsing: a validated service name can never be read
        // as a flag. Verified against the embedded Compose in the lab suite.
        if (target.service !== undefined) args.push("--", target.service);
        // A bounded short read: the runner's timeout and output cap apply.
        return this.runner(args, { cwd: target.cwd, timeoutMs: target.timeoutMs, maxBytes: target.maxBytes });
    }

    async listServices(target: ComposeTarget): Promise<string[] | null> {
        if (!this.caps.operations.config) throw new ComposeUnsupportedError("config");
        const args = ["compose"];
        if (target.project) args.push("-p", target.project);
        if (target.envFile) args.push("--env-file", target.envFile);
        args.push("--project-directory", target.cwd, "-f", target.composeFile, "config", "--services");
        const result = await this.runner(args, { cwd: target.cwd, timeoutMs: target.timeoutMs, maxBytes: target.maxBytes });
        if (result.code !== 0 || result.timedOut || result.truncated) return null;
        const names = result.stdout
            .split("\n")
            .map((line) => line.trim())
            .filter(Boolean);
        // Refuse a partial or surprising list instead of validating against it.
        if (!names.every(isComposeServiceName)) return null;
        return [...new Set(names)];
    }

    async followLogs(
        target: ComposeTarget & { tailLines?: number },
        onChunk: (chunk: string) => void,
        signal: AbortSignal,
    ): Promise<{ code: number; timedOut: boolean; terminationUnconfirmed?: boolean }> {
        if (!this.caps.operations.logs) throw new ComposeUnsupportedError("logs");
        if (target.service !== undefined && !isComposeServiceName(target.service)) {
            throw new Error("Invalid service name.");
        }
        const tail = sanitizeComposeTailLines(target.tailLines);
        const args = ["compose"];
        if (target.project) args.push("-p", target.project);
        if (target.envFile) args.push("--env-file", target.envFile);
        args.push("--project-directory", target.cwd, "-f", target.composeFile, "logs", "--follow", "--tail", String(tail), "--timestamps");
        if (target.service !== undefined) args.push("--", target.service);
        // LogManager owns the follow timeout; the runner owns bounded abort,
        // signal escalation, pipe cleanup and stateful UTF-8 decoding.
        const result = await runCommand(this.dockerPath, args, {
            cwd: target.cwd,
            timeoutMs: 0,
            maxBytes: 0,
            signal,
            onChunk,
        });
        return { code: result.code, timedOut: result.timedOut, terminationUnconfirmed: result.terminationUnconfirmed };
    }
}

const IMAGE_ID = /^sha256:[0-9a-f]{64}$/;
const IMAGE_REFERENCE = /^[a-z0-9][a-z0-9._/:@-]{0,254}$/i;
const CONTAINER_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,254}$/;

/** Choices offered for stack log history. Anything else falls back to configuration. */
export const COMPOSE_LOG_TAIL_OPTIONS = [100, 200, 500, 1000] as const;

/** A Compose service name: never empty, never an option flag, no path characters. */
export function isComposeServiceName(value: string): boolean {
    return /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,128}$/.test(value);
}

const COMPOSE_LOG_TAIL_DEFAULT = 200;
/**
 * Upper bound for `compose logs --tail`. The value comes from operator
 * configuration, but the provider never passes an absurd line count to Docker:
 * history reads stay bounded even with a misconfigured value.
 */
const COMPOSE_LOG_TAIL_MAX = 5000;

function sanitizeComposeTailLines(value: number | undefined): number {
    if (typeof value !== "number" || !Number.isFinite(value)) return COMPOSE_LOG_TAIL_DEFAULT;
    return Math.min(Math.max(Math.floor(value), 1), COMPOSE_LOG_TAIL_MAX);
}

/** Docker's own container name grammar (`[a-zA-Z0-9][a-zA-Z0-9_.-]+`), bounded. */
export function isContainerName(value: string): boolean {
    return CONTAINER_NAME.test(value);
}

/** An image ID, or a reference like `registry:5000/ns/name:tag@sha256:…`. */
export function isImageReference(value: string): boolean {
    return IMAGE_ID.test(value) || (IMAGE_REFERENCE.test(value) && !value.includes(".."));
}

/**
 * `compose version --short` (e.g. "5.6.0", "v2.39.4", "2.40.3-desktop.1") is
 * at least 5.5.0, the first release whose `config --hash` merges `env_file:`
 * into the environment before hashing, like container creation does.
 * Unparsable output counts as unsupported.
 */
export function hashesResolveEnvironment(version: string): boolean {
    const match = /^v?(\d+)\.(\d+)\.(\d+)(?:[-+][0-9A-Za-z.-]*)?$/.exec(version.trim());
    if (!match) return false;
    const [major, minor] = [Number(match[1]), Number(match[2])];
    return major > 5 || (major === 5 && minor >= 5);
}

/**
 * `<service> <sha256 hex>` lines from `config --hash`. Any other non-empty
 * line makes the whole answer unusable: nothing else is ever kept or shown.
 */
export function parseConfigHashes(stdout: string): Map<string, string> | null {
    const hashes = new Map<string, string>();
    for (const line of stdout.split("\n")) {
        if (!line.trim()) continue;
        const match = /^(\S+) ([0-9a-f]{64})$/.exec(line.trim());
        if (!match || !isComposeServiceName(match[1]!) || hashes.has(match[1]!)) return null;
        hashes.set(match[1]!, match[2]!);
    }
    return hashes;
}

/**
 * Project `config --format json` onto the two facts the remote image check
 * needs. Only service names, image references and the presence of `build:`
 * leave this function; the interpolated config is never retained. Compose
 * already omits inactive `profiles:` services; an entry that is listed with a
 * `profiles:` value is active and must stay tracked. Any unexpected shape makes
 * the whole answer unusable.
 */
export function parseServiceImageFacts(stdout: string): Map<string, ServiceImageFact> | null {
    let parsed: unknown;
    try {
        parsed = JSON.parse(stdout);
    } catch {
        return null;
    }
    const root = record(parsed);
    const services = record(root?.services);
    if (!services) return null;
    const facts = new Map<string, ServiceImageFact>();
    for (const [name, rawService] of Object.entries(services)) {
        if (!isComposeServiceName(name)) return null;
        const service = record(rawService);
        if (!service) return null;
        const image = service.image;
        if (image !== undefined && image !== null && typeof image !== "string") return null;
        facts.set(name, {
            image: typeof image === "string" && image.length > 0 ? image : null,
            build: service.build !== undefined && service.build !== null,
        });
    }
    return facts;
}

/**
 * Project `config --format json` onto the allow-listed digest-deployment
 * facts (ADR 0065): image, build presence and only `panel.deploy.*` labels.
 * Any unexpected shape makes the whole answer unusable.
 */
export function parseServiceDeployFacts(stdout: string): Map<string, ServiceDeployFact> | null {
    let parsed: unknown;
    try {
        parsed = JSON.parse(stdout);
    } catch {
        return null;
    }
    const root = record(parsed);
    const services = record(root?.services);
    if (!services) return null;
    const facts = new Map<string, ServiceDeployFact>();
    for (const [name, rawService] of Object.entries(services)) {
        if (!isComposeServiceName(name)) return null;
        const service = record(rawService);
        if (!service) return null;
        const image = service.image;
        if (image !== undefined && image !== null && typeof image !== "string") return null;
        const platform = service.platform;
        if (platform !== undefined && platform !== null && typeof platform !== "string") return null;
        const healthcheck = record(service.healthcheck);
        const healthTest = healthcheck?.test;
        const deploy = record(service.deploy);
        const replicas: number[] = [];
        for (const candidate of [deploy?.replicas, service.scale]) {
            if (candidate === undefined || candidate === null) continue;
            replicas.push(typeof candidate === "number" && Number.isInteger(candidate) ? candidate : Number.NaN);
        }
        facts.set(name, {
            image: typeof image === "string" && image.length > 0 ? image : null,
            build: service.build !== undefined && service.build !== null,
            labels: projectDigestDeployLabels(service.labels),
            platform: typeof platform === "string" && platform.length > 0 ? platform : null,
            healthcheck:
                healthcheck !== null &&
                healthcheck.disable !== true &&
                Array.isArray(healthTest) &&
                healthTest.length > 0 &&
                healthTest[0] !== "NONE",
            replicas,
        });
    }
    return facts;
}

/**
 * Project `config --format json` onto the allow-listed rollout facts. Only
 * booleans, numbers, network names and `panel.rollout.*` labels leave this
 * function; the interpolated config is never retained. Any unexpected shape
 * makes the whole answer unusable.
 */
export function parseServiceRolloutFacts(stdout: string): Map<string, ServiceRolloutFacts> | null {
    let parsed: unknown;
    try {
        parsed = JSON.parse(stdout);
    } catch {
        return null;
    }
    const root = record(parsed);
    const services = record(root?.services);
    if (!services) return null;
    const facts = new Map<string, ServiceRolloutFacts>();
    for (const [name, rawService] of Object.entries(services)) {
        if (!isComposeServiceName(name)) return null;
        const service = record(rawService);
        if (!service) return null;
        const deploy = record(service.deploy);
        const replicas: number[] = [];
        for (const candidate of [deploy?.replicas, service.scale]) {
            if (candidate === undefined || candidate === null) continue;
            replicas.push(typeof candidate === "number" && Number.isInteger(candidate) ? candidate : Number.NaN);
        }
        const fixedAddresses = fixedNetworkAddresses(service.networks);
        facts.set(name, {
            image: typeof service.image === "string" && service.image.length > 0 ? service.image : null,
            build: service.build !== undefined && service.build !== null,
            containerName: service.container_name !== undefined && service.container_name !== null,
            publishedPorts: Array.isArray(service.ports) ? service.ports.length > 0 : service.ports !== undefined && service.ports !== null,
            replicas,
            networkMode: modeText(service.network_mode),
            ipc: modeText(service.ipc),
            pid: modeText(service.pid),
            volumesFrom: Array.isArray(service.volumes_from)
                ? service.volumes_from.map((entry) => (typeof entry === "string" ? entry : "__invalid__"))
                : service.volumes_from === undefined || service.volumes_from === null
                  ? []
                  : ["__invalid__"],
            fixedAddresses,
            labels: projectRolloutLabels(service.labels),
            namespaceDependents: [],
        });
    }
    // A second instance of a service whose namespaces or volumes are shared by
    // another service would conflict with that dependent.
    for (const [name, fact] of facts) {
        const dependents: string[] = [];
        for (const [otherName, other] of facts) {
            if (otherName === name) continue;
            if (
                referencesService(other.networkMode, name) ||
                referencesService(other.ipc, name) ||
                referencesService(other.pid, name) ||
                other.volumesFrom.some((entry) => referencesService(entry, name))
            ) {
                dependents.push(otherName);
            }
        }
        fact.namespaceDependents = dependents.sort();
    }
    return facts;
}

function record(value: unknown): Record<string, unknown> | null {
    return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function modeText(value: unknown): string | null {
    if (value === undefined || value === null) return null;
    return typeof value === "string" ? value : "__invalid__";
}

function fixedNetworkAddresses(value: unknown): string[] {
    if (value === undefined || value === null) return [];
    const networks = record(value);
    if (!networks) return ["__invalid__"];
    const fixed: string[] = [];
    for (const [name, rawNetwork] of Object.entries(networks)) {
        // Compose emits `networks: { name: null }` for a service attached
        // without per-network options. That is the normal case, not a fixed
        // address and not malformed.
        if (rawNetwork === null || rawNetwork === undefined) continue;
        const network = record(rawNetwork);
        if (!network) {
            fixed.push("__invalid__");
            continue;
        }
        if (typeof network.ipv4_address === "string" || typeof network.ipv6_address === "string") fixed.push(name);
    }
    return fixed;
}

function referencesService(value: string | null, service: string): boolean {
    if (!value) return false;
    return value === service || value === `service:${service}` || value === `container:${service}`;
}

export interface ComposeProviderOptions {
    runner: DockerRunner;
    engine?: string;
    /** Fixed Docker executable for streaming spawns. Must match the runner's. */
    dockerPath?: string;
}

export function createComposeProvider({ runner, engine = "docker", dockerPath = "docker" }: ComposeProviderOptions): ComposeProvider {
    if (engine === "docker") return new DockerComposeProvider(runner, dockerPath);
    if (engine === "podman") throw new Error("Podman support is not implemented yet; the V1 provider targets Docker Compose.");
    throw new Error(`Unknown Compose engine "${engine}".`);
}
