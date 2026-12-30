import { dirname, join } from "node:path";
import { listStacks, locateComposeFile, StackError, ENV_FILENAME } from "./stacks.ts";
import { readFileSafe } from "./fs-safe.ts";
import {
    ComposeProject,
    ComposeService,
    StackState,
    findProjectForStack,
    parseComposeLs,
    parseComposePs,
    summarizeProjectStatus,
    summarizeServices,
} from "./compose-state.ts";
import type { ComposeProvider } from "./compose-provider.ts";
import { loadImageUpdates, type ServiceUpdate } from "./updates.ts";
import { loadRecreatePending } from "./recreate-pending.ts";
import { parseRolloutDeclaration } from "./rollout.ts";
import { composeDeclaresEnvFile, composeDeclaresExternalComposition, resolveDigestDeployTarget } from "./digest-deploy.ts";
import type { DeclaredMetadata, DeployedImage } from "./deployment.ts";

export const DOCKER_UNAVAILABLE =
    "Docker is not reachable, so statuses are shown as unknown. Check that the Docker daemon is running and its socket is available to the panel.";
export const DOCKER_SLOW = "Docker did not respond in time, so statuses are shown as unknown. Reload the page to try again.";
export const DOCKER_TRUNCATED =
    "Docker returned more output than the panel reads, so this list may be incomplete. It is shown as unknown instead of partial. Reload the page to try again.";
const SEVERAL_PROJECTS =
    "Several Docker Compose projects point to this folder, so the panel cannot tell which one is this stack. Its status is unknown and actions are refused until only one remains.";
const MAX_ENV_BYTES = 1024 * 1024;

export interface StackStatus {
    name: string;
    composeFile: string;
    project: string | null;
    state: StackState;
    note: string | null;
}

export interface StackListStatus {
    stacks: StackStatus[];
    dockerNote: string | null;
}

export interface DigestDeployServiceSummary {
    valid: boolean;
    reason: string | null;
}

export interface StackDetailStatus {
    project: string | null;
    state: StackState;
    note: string | null;
    services: ComposeService[];
    /** Services whose tag points to a newer local image than the container runs. */
    updates?: Record<string, ServiceUpdate>;
    /** Services that `Up` would recreate from the current configuration (ADR 0032). */
    recreatePending?: string[];
    deployed?: DeployedImage[];
    declared?: DeclaredMetadata | null;
    /** Services that declare a valid `panel.rollout.*` opt-in (ADR 0035). */
    rolloutDeclared?: string[];
    /** Opted-in digest deployment declarations, including malformed ones for diagnostics (ADR 0065). */
    digestDeploy?: Record<string, DigestDeployServiceSummary>;
}

export interface ProjectDiscovery {
    projects: ComposeProject[];
    note: string | null;
}

export async function loadProjects(provider: ComposeProvider): Promise<ProjectDiscovery> {
    try {
        const result = await provider.listProjects();
        if (result.timedOut) return { projects: [], note: DOCKER_SLOW };
        // A truncated list may omit projects, so it is never parsed as if
        // complete: report it as unknown with a note instead.
        if (result.truncated) return { projects: [], note: DOCKER_TRUNCATED };
        if (result.code !== 0) return { projects: [], note: DOCKER_UNAVAILABLE };
        return { projects: parseComposeLs(result.stdout), note: null };
    } catch {
        return { projects: [], note: DOCKER_UNAVAILABLE };
    }
}

export async function loadStackStates(root: string, provider: ComposeProvider, discovery?: ProjectDiscovery): Promise<StackListStatus> {
    let stacks: Awaited<ReturnType<typeof listStacks>>;
    try {
        stacks = await listStacks(root);
    } catch (error) {
        // A deleted or replaced STACKS_DIR at runtime is not an empty panel and
        // not a Docker problem: fail closed instead of a 500 with log spam.
        const code = (error as NodeJS.ErrnoException | undefined)?.code;
        if (code === "ENOENT" || code === "ENOTDIR") throw new StackError("The stacks folder is missing or cannot be read.", 503);
        throw error;
    }
    const { projects, note } = discovery ?? (await loadProjects(provider));
    const result: StackStatus[] = [];

    for (const stack of stacks) {
        const base = { name: stack.name, composeFile: stack.composeFile };
        let location: { path: string; filename: string };
        try {
            location = await locateComposeFile(root, stack.name);
        } catch {
            result.push({ ...base, project: null, state: "unknown", note: "The Compose file could not be read." });
            continue;
        }
        if (note) {
            result.push({ ...base, project: null, state: "unknown", note });
            continue;
        }
        const match = findProjectForStack(projects, location.path);
        if (match.ambiguous) {
            result.push({ ...base, project: null, state: "unknown", note: SEVERAL_PROJECTS });
            continue;
        }
        if (!match.project) {
            result.push({ ...base, project: null, state: "not-created", note: null });
            continue;
        }
        result.push({ ...base, project: match.project.name, state: summarizeProjectStatus(match.project.status), note: null });
    }

    return { stacks: result, dockerNote: note };
}

export type ProjectContextKind = "resolved" | "absent" | "ambiguous" | "unavailable" | "invalid";

export interface ProjectContext {
    kind: ProjectContextKind;
    /** Deployed identity, or verified creation identity for an absent stack. */
    project: string | null;
    /** Absolute Compose file path, filename and directory for target building. */
    composeFile: string;
    filename: string;
    cwd: string;
    /**
     * Verified `.env` path when a safe regular file exists, else null. Passed
     * explicitly to Compose so an unsafe `.env` (symlink, non-regular, oversized)
     * cannot be read implicitly by a mutation or follow.
     */
    envFile: string | null;
}

export interface ProjectListCache {
    /** Successful project discovery shared by one bounded inventory pass. */
    projects?: ComposeProject[];
    /** A failed discovery is shared too: repeating it per stack would multiply cost. */
    failed?: boolean;
}

export interface ProjectContextTiming {
    /** Epoch millisecond deadline shared by every Docker read of this resolution. */
    deadlineMs?: number;
    /** Maximum time for each individual Docker read inside this resolution. */
    readTimeoutMs?: number;
    now?: () => number;
    /** Fail closed on remote OCI Compose resources instead of fetching them. */
    disableOciRemote?: boolean;
    /** Optional first project-list snapshot cache; creation resolution still refreshes it. */
    projectListCache?: ProjectListCache;
}

/**
 * Resolve the verified project context for a mutation or follow. Unlike the
 * old nullable lookup, ambiguous and unavailable discovery are distinct from
 * "no project yet", so callers can refuse to act instead of running blind.
 */
export async function resolveProjectContext(
    root: string,
    name: string,
    provider: ComposeProvider,
    verifyCreation = false,
    timing: ProjectContextTiming = {},
): Promise<ProjectContext> {
    const location = await locateComposeFile(root, name);
    const base = { composeFile: location.path, filename: location.filename, cwd: dirname(location.path) };
    // Apply the editor's `.env` safety rules here too: mutation, follow and
    // project-name resolution must not read an `.env` the editor would reject.
    // When a safe file exists it is passed explicitly with --env-file.
    let envFile: string | null = null;
    try {
        const env = await readFileSafe(join(base.cwd, ENV_FILENAME), MAX_ENV_BYTES);
        if (env) envFile = env.path;
    } catch {
        return { kind: "invalid", project: null, ...base, envFile: null };
    }
    const now = timing.now ?? Date.now;
    const remaining = (): number | undefined => (timing.deadlineMs === undefined ? undefined : timing.deadlineMs - now());
    const budget = (): { timeoutMs: number } | undefined => {
        const left = remaining();
        const configured = timing.readTimeoutMs === undefined ? undefined : Math.max(1, Math.floor(timing.readTimeoutMs));
        if (left === undefined) return configured === undefined ? undefined : { timeoutMs: configured };
        return { timeoutMs: Math.max(1, Math.floor(Math.min(left, configured ?? left))) };
    };
    const expired = (): boolean => remaining() !== undefined && remaining()! <= 0;
    const readProjectList = async (): Promise<ComposeProject[] | null> => {
        const cache = timing.projectListCache;
        if (cache?.failed) return null;
        if (cache?.projects) return cache.projects;
        try {
            if (expired()) return null;
            const result = await provider.listProjects(budget());
            if (result.timedOut || result.truncated || result.code !== 0) {
                if (cache) cache.failed = true;
                return null;
            }
            const parsed = parseComposeLs(result.stdout);
            if (cache) cache.projects = parsed;
            return parsed;
        } catch {
            if (cache) cache.failed = true;
            return null;
        }
    };
    const projects = await readProjectList();
    if (!projects) return { kind: "unavailable", project: null, ...base, envFile };
    const match = findProjectForStack(projects, location.path);
    if (match.ambiguous) return { kind: "ambiguous", project: null, ...base, envFile };
    if (!match.project) {
        if (!verifyCreation) return { kind: "absent", project: null, ...base, envFile };
        try {
            if (expired()) return { kind: "unavailable", project: null, ...base, envFile };
            const project = await provider.projectName({
                composeFile: base.composeFile,
                cwd: base.cwd,
                envFile: envFile ?? undefined,
                disableOciRemote: timing.disableOciRemote,
                ...budget(),
            });
            if (!project) return { kind: "unavailable", project: null, ...base, envFile };
            // Refresh after config resolution; another CLI may have created a
            // project while the effective name was being evaluated.
            if (expired()) return { kind: "unavailable", project: null, ...base, envFile };
            const refreshed = await provider.listProjects(budget());
            if (refreshed.code !== 0 || refreshed.timedOut || refreshed.truncated)
                return { kind: "unavailable", project: null, ...base, envFile };
            if (parseComposeLs(refreshed.stdout).some((entry) => entry.name === project)) {
                return { kind: "ambiguous", project: null, ...base, envFile };
            }
            return { kind: "absent", project, ...base, envFile };
        } catch {
            return { kind: "unavailable", project: null, ...base, envFile };
        }
    }
    return { kind: "resolved", project: match.project.name, ...base, envFile };
}

export async function loadStackDetail(
    root: string,
    name: string,
    provider: ComposeProvider,
    options: { rollout?: boolean; digestDeploy?: boolean } = {},
): Promise<StackDetailStatus> {
    const location = await locateComposeFile(root, name);
    const { projects, note } = await loadProjects(provider);
    if (note) return { project: null, state: "unknown", note, services: [] };

    const match = findProjectForStack(projects, location.path);
    if (match.ambiguous) {
        return { project: null, state: "unknown", note: SEVERAL_PROJECTS, services: [] };
    }
    const cwd = dirname(location.path);
    let envFile: string | undefined;
    try {
        envFile = (await readFileSafe(join(cwd, ENV_FILENAME), MAX_ENV_BYTES))?.path;
    } catch {
        // None of the config-consuming reads may fall back to an unsafe .env.
        return {
            project: match.project?.name ?? null,
            state: match.project ? summarizeProjectStatus(match.project.status) : "not-created",
            note: "The stack environment file cannot be read safely.",
            services: [],
            declared: null,
        };
    }
    // Config errors do not change the state reported by Docker services.
    const declaredTask = (async (): Promise<DeclaredMetadata | null> => {
        try {
            return await provider.stackMetadata({ project: match.project?.name, composeFile: location.path, cwd, envFile });
        } catch {
            // Never expose config errors or secrets.
            return null;
        }
    })();
    if (!match.project)
        return { project: null, state: "not-created", note: null, services: [], declared: await declaredTask, rolloutDeclared: [] };

    const project = match.project;
    const servicesTask = (async (): Promise<StackDetailStatus> => {
        try {
            const result = await provider.projectServices({
                project: project.name,
                composeFile: location.path,
                cwd,
                envFile,
            });
            if (result.timedOut) return { project: project.name, state: "unknown", note: DOCKER_SLOW, services: [] };
            // Same fail-closed rule as the project list: a truncated `ps` may omit
            // services, so it is never parsed as if complete.
            if (result.truncated) return { project: project.name, state: "unknown", note: DOCKER_TRUNCATED, services: [] };
            if (result.code !== 0) return { project: project.name, state: "unknown", note: DOCKER_UNAVAILABLE, services: [] };
            const services = parseComposePs(result.stdout);
            const deployed: DeployedImage[] = [];
            const target = { project: project.name, composeFile: location.path, cwd, envFile };
            const [updates, recreatePending, facts, deployFacts] = await Promise.all([
                loadImageUpdates(provider, target, services, deployed),
                loadRecreatePending(provider, target, services),
                options.rollout ? provider.serviceRolloutFacts(target).catch(() => null) : Promise.resolve(null),
                options.digestDeploy ? provider.serviceDeployFacts(target).catch(() => null) : Promise.resolve(null),
            ]);
            const rolloutDeclared = facts
                ? [...facts]
                      .filter(([, serviceFacts]) => parseRolloutDeclaration(serviceFacts.labels)?.ok === true)
                      .map(([service]) => service)
                      .sort()
                : [];
            const compose = await readFileSafe(location.path, MAX_ENV_BYTES).catch(() => null);
            const envFileUnsupported = !compose || composeDeclaresEnvFile(compose.source);
            const externalCompositionUnsupported = compose !== null && composeDeclaresExternalComposition(compose.source);
            const digestDeploy: Record<string, DigestDeployServiceSummary> = {};
            if (deployFacts) {
                for (const [service, serviceFacts] of deployFacts) {
                    const targetDeclaration = resolveDigestDeployTarget(service, serviceFacts);
                    if (targetDeclaration.kind === "disabled") continue;
                    digestDeploy[service] =
                        targetDeclaration.kind === "ok"
                            ? envFileUnsupported || externalCompositionUnsupported
                                ? {
                                      valid: false,
                                      reason: !compose
                                          ? "The Compose file cannot be read safely for digest deployment validation."
                                          : envFileUnsupported
                                            ? "Compose env_file declarations cannot be proven safely by digest deployment."
                                            : "Compose include or extends declarations cannot be proven safely by digest deployment.",
                                  }
                                : { valid: true, reason: null }
                            : { valid: false, reason: targetDeclaration.reason };
                }
            }
            return {
                project: project.name,
                state: summarizeServices(services),
                note: null,
                services,
                updates,
                recreatePending,
                deployed,
                rolloutDeclared,
                digestDeploy,
            };
        } catch {
            return { project: project.name, state: "unknown", note: DOCKER_UNAVAILABLE, services: [] };
        }
    })();
    const [declared, detail] = await Promise.all([declaredTask, servicesTask]);
    return { ...detail, declared };
}
