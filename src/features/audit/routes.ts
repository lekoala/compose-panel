/**
 * Read-only activity log route. Lists the available audit periods and returns
 * one bounded period as server-rendered HTML.
 */
import { AuditError, type AuditLog } from "../../audit.ts";
import { htmlResponse, type NavigationOptions } from "../../html.ts";
import { StackError } from "../../stacks.ts";
import { auditPage } from "./views.ts";

export interface AuditRoutesDependencies {
    audit: AuditLog;
    maxReadLines: number;
    access: string;
    instanceName?: string;
    timezone?: string;
    nav: () => Promise<NavigationOptions>;
}

export interface AuditRoutes {
    renderAudit(csrf: string, requested: string | null): Promise<Response>;
}

export function createAuditRoutes(deps: AuditRoutesDependencies): AuditRoutes {
    async function renderAudit(csrf: string, requested: string | null): Promise<Response> {
        const periods = await deps.audit.listPeriods();
        const selected = requested !== null && periods.includes(requested) ? requested : (periods[0] ?? null);
        let entries: Awaited<ReturnType<AuditLog["readPeriod"]>> = [];
        if (selected) {
            try {
                entries = await deps.audit.readPeriod(selected, deps.maxReadLines);
            } catch (error) {
                if (error instanceof AuditError) throw new StackError(error.message, 404);
                throw error;
            }
        }
        return htmlResponse(
            auditPage({
                csrf,
                access: deps.access,
                instanceName: deps.instanceName,
                timezone: deps.timezone,
                periods,
                selected,
                entries,
                nav: await deps.nav(),
            }),
        );
    }

    return { renderAudit };
}
