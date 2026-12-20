/**
 * Read-only access diagnostic route (ADR 0013). Reports only what the panel
 * can verify itself for the current request and configured access.
 */
import { buildAccessReport, type Access } from "../../access.ts";
import type { AppConfig } from "../../config.ts";
import { htmlResponse, type NavigationOptions } from "../../html.ts";
import { accessPage } from "./views.ts";

type AccessRouteConfig = Pick<AppConfig, "port" | "proxyOrigins" | "allowLoopback" | "cookieSecure" | "devMode" | "allowOpaqueOrigin">;

export interface AccessRoutesDependencies {
    config: AccessRouteConfig;
    access: string;
    instanceName?: string;
    timezone?: string;
    nav: () => Promise<NavigationOptions>;
    currentAccess: (request: Request) => Access | null;
}

export interface AccessRoutes {
    renderAccess(csrf: string, request: Request): Promise<Response>;
}

export function createAccessRoutes(deps: AccessRoutesDependencies): AccessRoutes {
    async function renderAccess(csrf: string, request: Request): Promise<Response> {
        const report = buildAccessReport({
            port: deps.config.port,
            proxyOrigins: deps.config.proxyOrigins,
            allowLoopback: deps.config.allowLoopback,
            cookieSecure: deps.config.cookieSecure,
            devMode: deps.config.devMode,
            allowOpaqueOrigin: deps.config.allowOpaqueOrigin,
            currentAccess: deps.currentAccess(request),
        });
        return htmlResponse(
            accessPage({
                csrf,
                access: deps.access,
                instanceName: deps.instanceName,
                timezone: deps.timezone,
                report,
                nav: await deps.nav(),
            }),
        );
    }

    return { renderAccess };
}
