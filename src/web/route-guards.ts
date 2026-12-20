/**
 * Shared guards and refusal pages for browser routes behind the session gate.
 *
 * `guardedForm` is the prologue of every browser form POST: same-origin check,
 * bounded body read, per-session CSRF token, then a session liveness re-check
 * after the body arrived. Its order is pinned by tests/route-guards.test.ts.
 * The refusal pages (`staleForm`, `tooLarge`, `sessionEnded`) and `routeError`
 * live here so handlers and the dispatcher answer the same way.
 */
import { safeEqual, type Session } from "../auth.ts";
import { htmlResponse, messagePage } from "../html.ts";
import { StackError } from "../stacks.ts";
import { readTextLimited } from "./http.ts";

const ERROR_TITLES: Record<number, string> = {
    400: "Request refused",
    404: "Not found",
    409: "Nothing was done",
    503: "Temporarily unavailable",
};

/** Page chrome shown on refusal pages (footer, instance name, sign-out token). */
export interface RouteGuardChrome {
    logoutCsrf?: string;
    access: string;
    instanceName?: string;
    timezone?: string;
}

export interface RouteGuardDependencies {
    /** Default body limit for browser form POSTs. */
    maxBodyBytes: number;
    /** Edit-size limit named on the 413 page. */
    contentLimitBytes: number;
    isAllowedOrigin(request: Request): boolean;
    isSessionActive(sessionId: string): boolean;
    pageChrome(csrf?: string): RouteGuardChrome;
}

/** Outcome of the shared browser form-POST guard: the parsed form, or the refusal to return as-is. */
export type GuardedForm = { ok: true; form: URLSearchParams } | { ok: false; response: Response };

export interface RouteGuards {
    readForm(request: Request, maxBytes?: number): Promise<URLSearchParams | null>;
    guardedForm(request: Request, session: Session, options: { back: string; maxBytes?: number }): Promise<GuardedForm>;
    routeError(error: unknown, csrf?: string, stack?: string): Response;
    staleForm(csrf: string, back?: string): Response;
    tooLarge(csrf: string, back: string): Response;
    sessionEnded(): Response;
}

export function createRouteGuards(deps: RouteGuardDependencies): RouteGuards {
    async function readForm(request: Request, maxBytes = deps.maxBodyBytes): Promise<URLSearchParams | null> {
        const text = await readTextLimited(request, maxBytes);
        if (text === null) return null;
        return new URLSearchParams(text);
    }

    function sessionEnded(): Response {
        return htmlResponse(
            messagePage(
                "Signed out",
                "Your session has ended (signed out, timed out, or the panel restarted), so nothing was done. Sign in again, then retry.",
                { href: "/login", label: "Sign in" },
                { bare: true, instanceName: deps.pageChrome().instanceName },
            ),
            401,
        );
    }

    /** A form post the panel refused before doing anything (stale page, foreign origin). */
    function staleForm(csrf: string, back = "/"): Response {
        return htmlResponse(
            messagePage(
                "Nothing was done",
                "This page is out of date, for example because you signed in again in another tab. Go back, reload the page and try again.",
                { href: back, label: "← Go back" },
                deps.pageChrome(csrf),
            ),
            403,
        );
    }

    function tooLarge(csrf: string, back: string): Response {
        return htmlResponse(
            messagePage(
                "Nothing was saved",
                `The submitted content is larger than the ${Math.floor(deps.contentLimitBytes / 1024)} KiB limit.`,
                { href: back, label: "← Go back" },
                deps.pageChrome(csrf),
            ),
            413,
        );
    }

    /**
     * Shared prologue of every browser form POST behind the session gate:
     * same-origin check, bounded body read, per-session CSRF token, then a
     * session liveness re-check after the body arrived. The order is pinned by
     * tests/route-guards.test.ts.
     */
    async function guardedForm(request: Request, session: Session, options: { back: string; maxBytes?: number }): Promise<GuardedForm> {
        const csrf = session.csrf;
        if (!deps.isAllowedOrigin(request)) return { ok: false, response: staleForm(csrf, options.back) };
        const form = await readForm(request, options.maxBytes);
        if (form === null) return { ok: false, response: tooLarge(csrf, options.back) };
        if (!safeEqual(form.get("csrf") ?? "", csrf)) return { ok: false, response: staleForm(csrf, options.back) };
        // The body may have arrived long after the session was checked.
        if (!deps.isSessionActive(session.id)) return { ok: false, response: sessionEnded() };
        return { ok: true, form };
    }

    function routeError(error: unknown, csrf?: string, stack?: string): Response {
        const status = error instanceof StackError ? error.status : 500;
        if (!(error instanceof StackError)) console.error("Internal error", error);
        const message =
            error instanceof StackError ? error.message : "An unexpected error occurred. Details were written to the server log.";
        const back =
            stack !== undefined && status !== 404
                ? { href: `/stacks/${encodeURIComponent(stack)}`, label: `← Back to ${stack}` }
                : { href: "/", label: "← Back to all stacks" };
        return htmlResponse(messagePage(ERROR_TITLES[status] ?? "Something went wrong", message, back, deps.pageChrome(csrf)), status);
    }

    return { readForm, guardedForm, routeError, staleForm, tooLarge, sessionEnded };
}
