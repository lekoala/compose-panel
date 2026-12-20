import { describe, expect, test } from "bun:test";
import type { Session } from "../src/auth.ts";
import { createRouteGuards, type RouteGuardDependencies } from "../src/web/route-guards.ts";

const session: Session = { id: "session-1", csrf: "csrf-token", user: "admin", createdAt: 0, lastSeenAt: 0 };

function guards(overrides: Partial<RouteGuardDependencies> = {}) {
    return createRouteGuards({
        maxBodyBytes: 1024,
        contentLimitBytes: 16 * 1024,
        isAllowedOrigin: () => true,
        isSessionActive: () => true,
        pageChrome: () => ({ access: "test" }),
        ...overrides,
    });
}

function formRequest(body: string): Request {
    return new Request("http://localhost/form", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body,
    });
}

describe("guardedForm", () => {
    test("returns the parsed form when origin, size, token and session are valid", async () => {
        const guard = await guards().guardedForm(formRequest("csrf=csrf-token&name=acme"), session, { back: "/" });
        expect(guard.ok).toBe(true);
        if (!guard.ok) return;
        expect(guard.form.get("name")).toBe("acme");
    });

    test("refuses a foreign origin before reading the body", async () => {
        let reads = 0;
        const body = new ReadableStream<Uint8Array>(
            {
                pull(controller) {
                    reads += 1;
                    controller.enqueue(new TextEncoder().encode("csrf=csrf-token"));
                    controller.close();
                },
            },
            { highWaterMark: 0 },
        );
        const request = { headers: new Headers(), body } as unknown as Request;
        const guard = await guards({ isAllowedOrigin: () => false }).guardedForm(request, session, { back: "/" });
        expect(guard.ok).toBe(false);
        if (guard.ok) return;
        expect(guard.response.status).toBe(403);
        expect(reads).toBe(0);
    });

    test("refuses an oversized body with 413 without checking the token", async () => {
        const guard = await guards({ maxBodyBytes: 32 }).guardedForm(formRequest(`csrf=csrf-token&padding=${"x".repeat(100)}`), session, {
            back: "/",
        });
        expect(guard.ok).toBe(false);
        if (guard.ok) return;
        expect(guard.response.status).toBe(413);
    });

    test("refuses a wrong CSRF token with 403", async () => {
        const guard = await guards().guardedForm(formRequest("csrf=wrong"), session, { back: "/" });
        expect(guard.ok).toBe(false);
        if (guard.ok) return;
        expect(guard.response.status).toBe(403);
    });

    test("rechecks session liveness after the body was read", async () => {
        const order: string[] = [];
        const body = new ReadableStream<Uint8Array>(
            {
                pull(controller) {
                    order.push("body");
                    controller.enqueue(new TextEncoder().encode("csrf=csrf-token"));
                    controller.close();
                },
            },
            { highWaterMark: 0 },
        );
        const request = { headers: new Headers(), body } as unknown as Request;
        const guard = await guards({
            isSessionActive: () => {
                order.push("session");
                return false;
            },
        }).guardedForm(request, session, { back: "/" });
        expect(guard.ok).toBe(false);
        if (guard.ok) return;
        expect(guard.response.status).toBe(401);
        expect(order).toEqual(["body", "session"]);
    });
});
