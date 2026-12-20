/**
 * Read-only container routes: list, detail and one-shot log history. There is
 * no start, stop, restart, remove or exec handler and no follow stream.
 */
import type { AppConfig } from "../../config.ts";
import type { ComposeProvider } from "../../compose-provider.ts";
import { loadContainerDetail, loadContainers } from "../../container-status.ts";
import type { ContainerFilter } from "../../container-state.ts";
import { isContainerId, sanitizeTailLines, type ContainerInspector } from "../../containers.ts";
import { htmlResponse, type NavigationOptions } from "../../html.ts";
import { stripAnsi } from "../../logs.ts";
import { StackError } from "../../stacks.ts";
import { plain } from "../../web/http.ts";
import { containerDetailPage, containersPage } from "./views.ts";

type ContainerRouteConfig = Pick<
    AppConfig,
    "hostStacksPathAliases" | "instanceName" | "timeZone" | "logMaxBytes" | "dockerTimeoutMs" | "logTailLines"
>;

export interface ContainerRoutesDependencies {
    stacksRoot: string;
    provider: ComposeProvider;
    inspector: ContainerInspector;
    access: string;
    config: ContainerRouteConfig;
    nav: () => Promise<NavigationOptions>;
}

export interface ContainerRoutes {
    renderContainers(csrf: string, filter: ContainerFilter): Promise<Response>;
    renderContainerDetail(rawId: string, csrf: string): Promise<Response>;
    handleContainerLogs(rawId: string, tail: string | null): Promise<Response>;
}

export function createContainerRoutes(deps: ContainerRoutesDependencies): ContainerRoutes {
    async function renderContainers(csrf: string, filter: ContainerFilter): Promise<Response> {
        const { containers, note: containerNote } = await loadContainers(
            deps.stacksRoot,
            deps.provider,
            deps.inspector,
            deps.config.hostStacksPathAliases,
        );
        return htmlResponse(
            containersPage({
                csrf,
                access: deps.access,
                instanceName: deps.config.instanceName || undefined,
                timezone: deps.config.timeZone || undefined,
                filter,
                containers,
                note: containerNote,
                nav: await deps.nav(),
            }),
        );
    }

    async function renderContainerDetail(rawId: string, csrf: string): Promise<Response> {
        if (!isContainerId(rawId)) throw new StackError("This container reference is not valid.", 400);
        const outcome = await loadContainerDetail(deps.stacksRoot, rawId, deps.provider, deps.inspector, deps.config.hostStacksPathAliases);
        // An unreadable list is not a missing container: Docker may be down
        // while the container still exists, so answer 503, never 404.
        if (outcome.kind === "unavailable") throw new StackError(outcome.note, 503);
        if (outcome.kind === "not-found")
            throw new StackError("No container with this reference was found. It may have been removed.", 404);
        const detail = outcome.detail;
        return htmlResponse(
            containerDetailPage({
                csrf,
                access: deps.access,
                instanceName: deps.config.instanceName || undefined,
                timezone: deps.config.timeZone || undefined,
                container: detail.container,
                details: detail.details,
                note: detail.note,
                logTailLines: deps.config.logTailLines,
                nav: await deps.nav(),
            }),
        );
    }

    /**
     * Bounded one-shot log history for a single container. Read-only, `no-store`,
     * `tail` restricted to an allow-list; Docker stderr is never echoed (logs may
     * hold secrets), only a fixed failure message. Works without JavaScript.
     */
    async function handleContainerLogs(rawId: string, tail: string | null): Promise<Response> {
        if (!isContainerId(rawId)) return plain("This container reference is not valid.", 400);
        const requested = tail !== null && /^\d+$/.test(tail) ? Number(tail) : undefined;
        const tailLines = sanitizeTailLines(requested);
        let result: Awaited<ReturnType<ContainerInspector["logs"]>>;
        try {
            result = await deps.inspector.logs({
                id: rawId,
                tailLines,
                maxBytes: deps.config.logMaxBytes,
                timeoutMs: deps.config.dockerTimeoutMs,
            });
        } catch {
            return plain("Docker could not read these logs. Reload the page to try again.", 502);
        }
        if (result.timedOut) return plain("Docker did not respond in time. Reload the page to try again.", 504);
        if (result.code !== 0) return plain("Docker could not read these logs. The container may have been removed; reload the page.", 502);
        const text = stripAnsi(result.stdout).replace(/\s+$/, "");
        if (!text) return plain("No recent logs for this container.", 200);
        return plain(result.truncated ? `${text}\n\n[Output shortened: only the most recent part is kept.]` : text, 200);
    }

    return { renderContainers, renderContainerDetail, handleContainerLogs };
}
