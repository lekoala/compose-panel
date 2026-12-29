import type { Session } from "../../auth.ts";
import type { AuditLog } from "../../audit.ts";
import type { ComposeProvider } from "../../compose-provider.ts";
import { htmlResponse, type NavigationOptions } from "../../html.ts";
import { ImageCheckBusyError, ImageCheckDisabledError, type ImageCheckManager } from "../../image-check.ts";
import type { GuardedForm } from "../../web/route-guards.ts";
import { discoverUpdatesInventory } from "./inventory.ts";
import { parseUpdatesFilter, updatesPage, type UpdatesFilter } from "./views.ts";

export interface UpdatesRouteDependencies {
    stacksRoot: string;
    provider: ComposeProvider;
    imageCheck: ImageCheckManager;
    access?: string;
    instanceName?: string;
    timezone?: string;
    nav(): Promise<NavigationOptions>;
    guardedForm(request: Request, session: Session, options: { back: string; maxBytes?: number }): Promise<GuardedForm>;
    sessionEnded(): Response;
    isSessionActive(sessionId: string): boolean;
    isShuttingDown(): boolean;
    isSelfUpdatePending(): boolean;
    actor(request: Request): string;
    audit(event: Parameters<AuditLog["record"]>[0]): Promise<void>;
}

export interface UpdatesRoutes {
    render(session: Session, filterValue: string | null): Promise<Response>;
    check(request: Request, session: Session): Promise<Response>;
}

/**
 * HTTP boundary of the cross-stack inventory. GET only reads local/Compose
 * state; POST reserves the shared single-flight synchronously, while the
 * background manager revalidates the gate before its first registry query.
 */
export function createUpdatesRoutes(deps: UpdatesRouteDependencies): UpdatesRoutes {
    async function discover(deadlineMs?: number) {
        return await discoverUpdatesInventory(deps.stacksRoot, deps.provider, deadlineMs === undefined ? {} : { deadlineMs });
    }

    async function renderWith(
        session: Session,
        filter: UpdatesFilter,
        options: { notice?: { kind: "info" | "success" | "warn" | "error"; text: string }; status?: number } = {},
    ): Promise<Response> {
        const checkView = deps.imageCheck.forGlobal();
        // While a check is running, its initial discovery is already the
        // point-in-time inventory being verified. Automatic refreshes reuse it
        // instead of repeating one Compose discovery per page load.
        const inventory = checkView?.status === "running" && checkView.inventory ? checkView.inventory : await discover();
        return htmlResponse(
            updatesPage({
                csrf: session.csrf,
                access: deps.access,
                instanceName: deps.instanceName,
                timezone: deps.timezone,
                nav: await deps.nav(),
                inventory,
                check: checkView,
                filter,
                notice: options.notice,
            }),
            options.status ?? 200,
        );
    }

    async function render(session: Session, filterValue: string | null): Promise<Response> {
        return await renderWith(session, parseUpdatesFilter(filterValue));
    }

    async function check(request: Request, session: Session): Promise<Response> {
        const filter = parseUpdatesFilter(new URL(request.url).searchParams.get("filter"));
        const guard = await deps.guardedForm(request, session, { back: "/updates" });
        if (!guard.ok) return guard.response;
        const actor = deps.actor(request);
        const refuse = async (message: string, status = 409): Promise<Response> => {
            await deps.audit({ event: "image-check", result: "refused", actor, action: "global-inventory", detail: message });
            return await renderWith(session, filter, { notice: { kind: "error", text: `${message} Nothing was checked.` }, status });
        };
        if (deps.isShuttingDown()) return await refuse("The panel is shutting down.", 503);
        if (deps.isSelfUpdatePending()) return await refuse("A panel update is already running.");
        try {
            await deps.imageCheck.startGlobal({
                discover,
                beforeExecute: () => !deps.isShuttingDown() && !deps.isSelfUpdatePending() && deps.isSessionActive(session.id),
            });
        } catch (error) {
            if (error instanceof ImageCheckBusyError) return await refuse(error.message);
            if (error instanceof ImageCheckDisabledError) return await refuse("The panel is shutting down.", 503);
            throw error;
        }
        if (!deps.isSessionActive(session.id)) {
            await deps.audit({ event: "image-check", result: "refused", actor, action: "global-inventory", detail: "session ended" });
            return deps.sessionEnded();
        }
        await deps.audit({ event: "image-check", result: "started", actor, action: "global-inventory" });
        const location = filter === "all" ? "/updates" : `/updates?filter=${filter}`;
        return new Response(null, { status: 303, headers: { Location: location } });
    }

    return { render, check };
}
