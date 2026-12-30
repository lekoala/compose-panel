import type { Session } from "../../auth.ts";
import type { AuditLog } from "../../audit.ts";
import type { ActionRunner } from "../../action-runner.ts";
import type { ComposeProvider } from "../../compose-provider.ts";
import { isComposeServiceName } from "../../compose-provider.ts";
import type { ContainerInspector } from "../../containers.ts";
import type { OperationManager } from "../../operations.ts";
import { MaintenanceBusyError, StackBusyError } from "../../locks.ts";
import { OperationsDisabledError } from "../../operations.ts";
import { resolveProjectContext, type ProjectContext } from "../../status.ts";
import { StackError } from "../../stacks.ts";
import { htmlResponse } from "../../html.ts";
import type { GuardedForm } from "../../web/route-guards.ts";
import { parseCommandSequence, COMMAND_SEQUENCE_MAX_COMMANDS } from "../../command-parser.ts";
import {
    historyEntryText,
    normalizeCommandHistoryEntry,
    type CommandHistoryEntry,
    type CommandHistoryStore,
} from "../../command-history.ts";
import { runCommandSequence } from "../../command-sequence.ts";
import { commandPage, type CommandTargetView } from "./views.ts";

interface ContainerRuntime {
    running: boolean;
    imageId: string | null;
}

interface ResolvedCommandTarget {
    context: ProjectContext;
    containerId: string;
    imageId: string | null;
}

type ResolveResult = { ok: true; target: ResolvedCommandTarget } | { ok: false; message: string; status: number };

export interface CommandRoutesDependencies {
    stacksRoot: string;
    provider: ComposeProvider;
    inspector: ContainerInspector;
    actionRunner: ActionRunner;
    operations: OperationManager;
    history: CommandHistoryStore;
    commandExecEnabled: boolean;
    commandHistoryEnabled: boolean;
    commandPerCommandTimeoutMs: number;
    commandSequenceTimeoutMs: number;
    dockerTimeoutMs: number;
    dockerMaxBytes: number;
    maxCommands?: number;
    access: string;
    instanceName?: string;
    timezone?: string;
    nav: (stack: string) => Promise<Parameters<typeof commandPage>[0]["nav"]>;
    guardedForm: (request: Request, session: Session, options: { back: string; maxBytes?: number }) => Promise<GuardedForm>;
    sessionEnded: () => Response;
    isSessionActive: (sessionId: string) => boolean;
    isShuttingDown: () => boolean;
    isSelfUpdatePending: () => boolean;
    refusePendingDeploy: (request: Request, name: string, csrf: string, action: string) => Promise<Response | null>;
    actor: (request: Request) => string;
    audit: (event: Parameters<AuditLog["record"]>[0]) => Promise<void>;
}

export interface CommandRoutes {
    render(session: Session, stack: string, service: string, params: URLSearchParams): Promise<Response>;
    execute(request: Request, session: Session, stack: string, service: string): Promise<Response>;
    deleteEntry(request: Request, session: Session, stack: string, service: string): Promise<Response>;
    clear(request: Request, session: Session, stack: string, service: string): Promise<Response>;
}

function parseRuntime(stdout: string): ContainerRuntime | null {
    try {
        const rows = JSON.parse(stdout) as unknown;
        const row = Array.isArray(rows) ? (rows[0] as Record<string, unknown>) : null;
        if (!row) return null;
        const state = typeof row["State"] === "object" && row["State"] !== null ? (row["State"] as Record<string, unknown>) : null;
        return {
            running: state?.["Running"] === true,
            imageId: typeof row["Image"] === "string" ? (row["Image"] as string) : null,
        };
    } catch {
        return null;
    }
}

function targetView(target: ResolvedCommandTarget): CommandTargetView {
    return { containerId: target.containerId, imageId: target.imageId };
}

function commandPath(stack: string, service: string): string {
    return `/stacks/${encodeURIComponent(stack)}/commands/${encodeURIComponent(service)}`;
}

function redirectTo(path: string): Response {
    return new Response(null, { status: 303, headers: { Location: path } });
}

/** Read the exact inspect facts used by the command boundary. */
async function inspectRuntime(inspector: ContainerInspector, id: string, timeoutMs?: number): Promise<ContainerRuntime | null> {
    try {
        const result = await inspector.inspect(id, timeoutMs === undefined ? undefined : { timeoutMs });
        if (result.code !== 0 || result.timedOut || result.truncated) return null;
        return parseRuntime(result.stdout);
    } catch {
        return null;
    }
}

export function createCommandRoutes(deps: CommandRoutesDependencies): CommandRoutes {
    const maxCommands = deps.maxCommands ?? COMMAND_SEQUENCE_MAX_COMMANDS;

    async function resolveTarget(
        stack: string,
        service: string,
        expectedContainerId?: string,
        deadlineMs?: number,
    ): Promise<ResolveResult> {
        if (!isComposeServiceName(service)) return { ok: false, message: "This service name is not valid.", status: 400 };
        const remainingMs = (): number | undefined => (deadlineMs === undefined ? undefined : Math.floor(deadlineMs - Date.now()));
        const expired = (): boolean => remainingMs() !== undefined && remainingMs()! <= 0;
        const deadlineFailure = (): ResolveResult => ({
            ok: false,
            message: "The command sequence reached its total time limit while verifying the container.",
            status: 409,
        });
        if (expired()) return deadlineFailure();
        const context = await resolveProjectContext(deps.stacksRoot, stack, deps.provider, false, {
            readTimeoutMs: deps.dockerTimeoutMs,
            ...(deadlineMs === undefined ? {} : { deadlineMs }),
        });
        if (context.kind !== "resolved" || !context.project) {
            const messages: Record<ProjectContext["kind"], string> = {
                resolved: "",
                absent: "This stack is not deployed, so the service has no running container.",
                ambiguous: "Several Compose projects point to this folder, so commands are refused.",
                unavailable: "Docker did not provide a reliable project identity, so commands are refused.",
                invalid: "The Compose file or its .env cannot be used safely, so commands are refused.",
            };
            return { ok: false, message: messages[context.kind], status: context.kind === "invalid" ? 400 : 409 };
        }
        if (expired()) return deadlineFailure();
        const readTimeout = (remaining: number | undefined): number =>
            remaining === undefined ? deps.dockerTimeoutMs : Math.max(1, Math.min(deps.dockerTimeoutMs, Math.floor(remaining)));
        const timeout = remainingMs();
        const input = {
            project: context.project,
            composeFile: context.composeFile,
            cwd: context.cwd,
            service,
            envFile: context.envFile ?? undefined,
            timeoutMs: readTimeout(timeout),
        };
        const services = await deps.provider.listServices(input);
        if (!services)
            return { ok: false, message: "The effective Compose service list could not be verified, so nothing was run.", status: 409 };
        if (!services.includes(service))
            return { ok: false, message: "This service is not part of the effective Compose configuration.", status: 404 };
        if (expired()) return deadlineFailure();
        const runningTimeout = remainingMs();
        const ids = await deps.provider.runningContainerIds({
            ...input,
            timeoutMs: readTimeout(runningTimeout),
        });
        if (!ids)
            return { ok: false, message: "Docker did not provide a reliable container identity, so commands are refused.", status: 409 };
        if (ids.length === 0) return { ok: false, message: "This service is not running.", status: 409 };
        if (ids.length !== 1)
            return { ok: false, message: "This service has several running containers, so the target is ambiguous.", status: 409 };
        const containerId = ids[0]!;
        if (!/^[0-9a-f]{64}$/.test(containerId)) {
            return { ok: false, message: "Docker did not provide a full immutable container ID, so commands are refused.", status: 409 };
        }
        if (expectedContainerId && containerId !== expectedContainerId) {
            return {
                ok: false,
                message: "The service container changed before the command could start. Reload the page and try again.",
                status: 409,
            };
        }
        if (expired()) return deadlineFailure();
        const inspectTimeout = remainingMs();
        const runtime = await inspectRuntime(deps.inspector, containerId, readTimeout(inspectTimeout));
        if (!runtime)
            return { ok: false, message: "Docker could not verify the selected container, so commands are refused.", status: 409 };
        if (!runtime.running) return { ok: false, message: "The selected container is no longer running.", status: 409 };
        return { ok: true, target: { context, containerId, imageId: runtime.imageId } };
    }

    async function readHistory(stack: string, service: string): Promise<{ entries: CommandHistoryEntry[]; error: string | null }> {
        if (!deps.commandHistoryEnabled) return { entries: [], error: null };
        try {
            const active = deps.operations.activeOperationIds();
            const entries = (await deps.history.list())
                .filter((entry) => entry.stack === stack && entry.service === service)
                .map((entry) => normalizeCommandHistoryEntry(entry, active));
            return { entries, error: null };
        } catch {
            return {
                entries: [],
                error: "The command history could not be read. Execution remains available, but remembered commands are not shown.",
            };
        }
    }

    async function renderPage(options: {
        session: Session;
        stack: string;
        service: string;
        params?: URLSearchParams;
        draft?: string;
        remember?: boolean;
        error?: { title: string; message: string };
        status?: number;
    }): Promise<Response> {
        const resolved = await resolveTarget(options.stack, options.service);
        const history = await readHistory(options.stack, options.service);
        let draft = options.draft;
        let notice: { kind: "info" | "success"; text: string } | undefined;
        const params = options.params;
        if (params) {
            const recall = params.get("recall");
            if (recall && recall.length <= 64) {
                const entry = history.entries.find((item) => item.id === recall);
                if (entry) {
                    draft = historyEntryText(entry);
                    notice = { kind: "info", text: "Commands recalled for editing. Nothing was executed." };
                }
            }
            const historyNotice = params.get("history");
            if (historyNotice === "deleted")
                notice = { kind: "success", text: "The history entry was deleted. The audit record was not changed." };
            if (historyNotice === "cleared")
                notice = { kind: "success", text: "The command history was cleared. The audit record was not changed." };
            if (historyNotice === "missing") notice = { kind: "info", text: "That history entry was already absent." };
        }
        const page = commandPage({
            csrf: options.session.csrf,
            access: deps.access,
            instanceName: deps.instanceName,
            timezone: deps.timezone,
            nav: await deps.nav(options.stack),
            stack: options.stack,
            project: resolved.ok ? resolved.target.context.project : null,
            service: options.service,
            target: resolved.ok ? targetView(resolved.target) : null,
            unavailable: resolved.ok ? null : resolved.message,
            operation: deps.operations.forStack(options.stack),
            notice,
            error: options.error,
            draft,
            remember: options.remember,
            history: { enabled: deps.commandHistoryEnabled, entries: history.entries, error: history.error },
            maxCommands,
        });
        return htmlResponse(page, options.status ?? 200);
    }

    async function validatePostTarget(
        request: Request,
        session: Session,
        stack: string,
        service: string,
        draft: string,
        remember: boolean,
        containerId: string,
    ): Promise<{ ok: true; target: ResolvedCommandTarget } | { ok: false; response: Response }> {
        const resolved = await resolveTarget(stack, service, containerId);
        if (!resolved.ok) {
            return {
                ok: false,
                response: await renderPage({
                    session,
                    stack,
                    service,
                    draft,
                    remember,
                    error: { title: "Nothing was run", message: resolved.message },
                    status: resolved.status,
                }),
            };
        }
        const pending = await deps.refusePendingDeploy(request, stack, session.csrf, "command");
        if (pending) return { ok: false, response: pending };
        // These synchronous checks are deliberately last: after them the caller
        // starts the operation without another await, so a shutdown or a
        // self-update cannot slip in during the asynchronous admission checks.
        if (!deps.isSessionActive(session.id)) return { ok: false, response: deps.sessionEnded() };
        if (deps.isShuttingDown()) {
            return {
                ok: false,
                response: await renderPage({
                    session,
                    stack,
                    service,
                    draft,
                    remember,
                    error: { title: "Nothing was run", message: "The panel is shutting down." },
                    status: 503,
                }),
            };
        }
        if (deps.isSelfUpdatePending()) {
            return {
                ok: false,
                response: await renderPage({
                    session,
                    stack,
                    service,
                    draft,
                    remember,
                    error: {
                        title: "Nothing was run",
                        message: "Compose Panel is updating itself. Wait for it to restart, then try again.",
                    },
                    status: 409,
                }),
            };
        }
        return { ok: true, target: resolved.target };
    }

    async function persistFinal(
        entry: CommandHistoryEntry,
        steps: CommandHistoryEntry["steps"],
        overall: CommandHistoryEntry["overall"],
    ): Promise<void> {
        const updated = await deps.history.update(entry.id, { steps, overall });
        if (!updated) throw new Error("The command history entry is no longer present.");
    }

    return {
        render(session, stack, service, params) {
            if (!deps.commandExecEnabled) throw new StackError("This page does not exist.", 404);
            if (!isComposeServiceName(service)) throw new StackError("This service name is not valid.", 400);
            return renderPage({ session, stack, service, params });
        },

        async execute(request, session, stack, service) {
            if (!deps.commandExecEnabled) throw new StackError("This page does not exist.", 404);
            const base = commandPath(stack, service);
            const guard = await deps.guardedForm(request, session, { back: base });
            if (!guard.ok) return guard.response;
            const source = guard.form.get("commands") ?? "";
            const remember = deps.commandHistoryEnabled && guard.form.get("remember") === "1";
            const reviewedContainer = guard.form.get("container") ?? "";
            if (!/^[0-9a-f]{64}$/.test(reviewedContainer)) {
                return await renderPage({
                    session,
                    stack,
                    service,
                    draft: source,
                    remember,
                    error: {
                        title: "Nothing was run",
                        message:
                            "This page did not identify the reviewed container. Reload the page, review the current target and try again.",
                    },
                    status: 409,
                });
            }
            const parsed = parseCommandSequence(source, { maxCommands });
            if (!parsed.ok) {
                return await renderPage({
                    session,
                    stack,
                    service,
                    draft: source,
                    remember,
                    error: { title: "Commands rejected", message: parsed.error },
                    status: 400,
                });
            }
            const validated = await validatePostTarget(request, session, stack, service, source, remember, reviewedContainer);
            if (!validated.ok) return validated.response;

            const actor = deps.actor(request);

            try {
                deps.operations.startCommand({
                    stack,
                    service,
                    actor,
                    commandCount: parsed.commands.length,
                    project: validated.target.context.project ?? undefined,
                    run: async ({ onOutput, record, operationId }) => {
                        let entry: CommandHistoryEntry | null = null;
                        if (remember) {
                            try {
                                entry = await deps.history.create({
                                    stack,
                                    project: validated.target.context.project,
                                    service,
                                    commands: parsed.commands,
                                    operationId,
                                });
                            } catch {
                                return { refused: "The command history could not be written. Nothing was executed." };
                            }
                        }

                        const finishHistory = async (
                            steps: NonNullable<CommandHistoryEntry["steps"]>,
                            overall: Exclude<CommandHistoryEntry["overall"], "running">,
                        ) => {
                            if (!entry) return;
                            try {
                                await persistFinal(entry, steps, overall);
                            } catch {
                                onOutput("\nThe command history could not be updated. The execution outcome above is unaffected.\n");
                                await deps.audit({
                                    event: "command",
                                    result: "history-error",
                                    actor,
                                    stack,
                                    service,
                                    action: "execute",
                                    detail: "command history persistence failed after operation start",
                                });
                            }
                        };
                        const skipped = parsed.commands.map(() => ({ state: "skipped" as const, exitCode: null }));
                        try {
                            const locked = await resolveTarget(stack, service, validated.target.containerId);
                            if (!locked.ok) {
                                await finishHistory(skipped, "unknown");
                                return { refused: locked.message };
                            }
                            record({ containerId: locked.target.containerId, imageId: locked.target.imageId ?? undefined });
                            const outcome = await runCommandSequence({
                                containerId: locked.target.containerId,
                                commands: parsed.commands,
                                actionRunner: deps.actionRunner,
                                validateContainer: async (remainingMs) => {
                                    const current = await resolveTarget(
                                        stack,
                                        service,
                                        locked.target.containerId,
                                        Date.now() + remainingMs,
                                    );
                                    return current.ok ? null : current.message;
                                },
                                perCommandTimeoutMs: deps.commandPerCommandTimeoutMs,
                                totalTimeoutMs: deps.commandSequenceTimeoutMs,
                                maxBytes: deps.dockerMaxBytes,
                                onOutput,
                            });
                            await finishHistory(
                                outcome.steps.map((step) => ({ state: step.state, exitCode: step.exitCode })),
                                outcome.overall,
                            );
                            return {
                                status: outcome.overall,
                                message: outcome.message,
                                exitCode:
                                    outcome.result && !outcome.result.timedOut && !outcome.result.terminationUnconfirmed
                                        ? outcome.result.code
                                        : null,
                                timedOut: outcome.result?.timedOut === true,
                                terminationUnconfirmed: outcome.result?.terminationUnconfirmed === true,
                            };
                        } catch (error) {
                            await finishHistory(skipped, "unknown");
                            throw error;
                        }
                    },
                });
            } catch (error) {
                const message =
                    error instanceof OperationsDisabledError
                        ? "The panel is shutting down."
                        : error instanceof MaintenanceBusyError || error instanceof StackBusyError
                          ? error.message
                          : "The command sequence could not be started.";
                const status = error instanceof OperationsDisabledError ? 503 : 409;
                await deps.audit({ event: "command", result: "refused", actor, stack, service, action: "execute", detail: message });
                return await renderPage({
                    session,
                    stack,
                    service,
                    draft: source,
                    remember,
                    error: { title: "Nothing was run", message: `${message} Nothing was executed.` },
                    status,
                });
            }
            await deps.audit({
                event: "command",
                result: "started",
                actor,
                stack,
                service,
                action: "execute",
                detail: `${parsed.commands.length} command${parsed.commands.length === 1 ? "" : "s"}`,
            });
            return redirectTo(base);
        },

        async deleteEntry(request, session, stack, service) {
            if (!deps.commandExecEnabled || !deps.commandHistoryEnabled) throw new StackError("This page does not exist.", 404);
            const base = commandPath(stack, service);
            const guard = await deps.guardedForm(request, session, { back: base });
            if (!guard.ok) return guard.response;
            const id = guard.form.get("entry") ?? "";
            if (!/^[0-9a-f]{18}$/.test(id)) throw new StackError("This history entry is not valid.", 400);
            let removed: boolean;
            try {
                removed = await deps.history.remove(id);
            } catch {
                return await renderPage({
                    session,
                    stack,
                    service,
                    error: { title: "History unchanged", message: "The command history could not be written. The entry was not deleted." },
                    status: 503,
                });
            }
            await deps.audit({
                event: "command-history",
                result: removed ? "deleted" : "missing",
                actor: deps.actor(request),
                stack,
                service,
                action: "delete",
            });
            return redirectTo(`${base}?history=${removed ? "deleted" : "missing"}`);
        },

        async clear(request, session, stack, service) {
            if (!deps.commandExecEnabled || !deps.commandHistoryEnabled) throw new StackError("This page does not exist.", 404);
            const base = commandPath(stack, service);
            const guard = await deps.guardedForm(request, session, { back: base });
            if (!guard.ok) return guard.response;
            if (guard.form.get("confirm") !== "1") {
                return await renderPage({
                    session,
                    stack,
                    service,
                    error: {
                        title: "History unchanged",
                        message: "Clearing every remembered command in every stack requires the explicit confirmation.",
                    },
                    status: 400,
                });
            }
            try {
                await deps.history.clear();
            } catch {
                return await renderPage({
                    session,
                    stack,
                    service,
                    error: {
                        title: "History unchanged",
                        message: "The command history could not be cleared safely. No entry was intentionally removed.",
                    },
                    status: 503,
                });
            }
            await deps.audit({
                event: "command-history",
                result: "cleared",
                actor: deps.actor(request),
                stack,
                service,
                action: "clear",
            });
            return redirectTo(`${base}?history=cleared`);
        },
    };
}
