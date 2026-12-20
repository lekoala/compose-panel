import { expect, test } from "bun:test";
import { runInNewContext } from "node:vm";

class FakeElement {
    className = "";
    hidden = false;
    disabled = false;
    scrollTop = 0;
    scrollHeight = 0;
    events: Record<string, (event?: { data: string }) => void> = {};
    children: FakeElement[] = [];
    private text = "";
    get textContent(): string {
        return this.text + this.children.map((child) => child.textContent).join("");
    }
    set textContent(value: string) {
        this.text = value;
        this.children = [];
    }
    get firstChild(): FakeElement | null {
        return this.children[0] ?? null;
    }
    appendChild(child: FakeElement): void {
        this.children.push(child);
    }
    removeChild(child: FakeElement): void {
        this.children = this.children.filter((item) => item !== child);
    }
    addEventListener(name: string, handler: (event?: { data: string }) => void): void {
        this.events[name] = handler;
    }
}

function fakeElement(): FakeElement {
    return new FakeElement();
}

/** Load public/app.js in a fresh context with a minimal DOM. */
async function loadApp(
    timezone: string | null = null,
    options: { fetch?: unknown; operation?: boolean; logs?: boolean; containerLogs?: boolean } = {},
): Promise<{
    elements: Map<string, FakeElement>;
    streams: { events: Record<string, (event: { data: string }) => void> }[];
}> {
    const elements = new Map<string, FakeElement>();
    for (const id of [
        "op-status",
        "op-meta",
        "op-output",
        "op-live-note",
        "logs-follow",
        "logs-stop",
        "logs-status",
        "logs-output",
        "logs-refresh",
        "container-logs-output",
        "container-logs-status",
        "container-logs-refresh",
    ]) {
        elements.set(id, fakeElement());
    }
    const streams: { events: Record<string, (event: { data: string }) => void> }[] = [];
    class FakeEventSource {
        events: Record<string, (event: { data: string }) => void> = {};
        constructor() {
            streams.push(this);
        }
        addEventListener(name: string, handler: (event: { data: string }) => void) {
            this.events[name] = handler;
        }
        close() {}
    }
    const operation = { getAttribute: (name: string) => (name === "data-op-status" ? "running" : "/operations/events") };
    const logs = { getAttribute: (name: string) => (name === "data-logs-snapshot" ? "/logs" : "/logs/events") };
    const containerLogs = { getAttribute: () => "/container/logs" };
    let ready!: () => void;
    runInNewContext(await Bun.file(new URL("../public/app.js", import.meta.url)).text(), {
        EventSource: FakeEventSource,
        fetch: options.fetch,
        window: { matchMedia: () => ({ matches: false }), addEventListener() {} },
        document: {
            documentElement: { getAttribute: (name: string) => (name === "data-timezone" ? timezone : null) },
            getElementById: (id: string) => elements.get(id) ?? null,
            createElement: () => new FakeElement(),
            querySelector: (selector: string) => {
                if (selector === "[data-op-stream]") return options.operation === false ? null : operation;
                if (selector === "[data-logs-stream]") return options.logs === false ? null : logs;
                if (selector === "[data-container-logs]") return options.containerLogs ? containerLogs : null;
                return null;
            },
            addEventListener: (_name: string, handler: () => void) => {
                ready = handler;
            },
        },
    });
    ready();
    return { elements, streams };
}

test("browser preserves operation and log fragments exactly", async () => {
    const { elements, streams } = await loadApp();
    elements.get("logs-follow")!.events.click!();
    for (const text of ["hel", "lo\r", "\né🙂\n"]) {
        streams[0]!.events.output!({ data: JSON.stringify({ text }) });
        streams[1]!.events.chunk!({ data: JSON.stringify({ text }) });
    }
    expect(elements.get("op-output")!.textContent).toBe("hello\r\né🙂\n");
    expect(elements.get("logs-output")!.textContent).toBe("hello\r\né🙂\n");
});

test("log timestamps are rewritten in the configured zone", async () => {
    const { elements, streams } = await loadApp("Europe/Brussels");
    elements.get("logs-follow")!.events.click!();
    // The timestamp is deliberately split across two SSE frames.
    streams[1]!.events.chunk!({ data: JSON.stringify({ text: "web-1  | 2026-10-10T12:34:5" }) });
    streams[1]!.events.chunk!({ data: JSON.stringify({ text: "6.789Z hello\n" }) });
    expect(elements.get("logs-output")!.textContent).toBe("web-1  | 2026-10-10 14:34:56 hello\n");
});

test("the reader's own zone is used when no zone is configured", async () => {
    const { elements, streams } = await loadApp();
    elements.get("logs-follow")!.events.click!();
    const stamp = "2026-10-10T12:34:56.789Z";
    const expected = new Intl.DateTimeFormat("sv-SE", {
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        hour12: false,
    }).format(new Date(stamp));
    streams[1]!.events.chunk!({ data: JSON.stringify({ text: "svc  | " + stamp + " hi\n" }) });
    expect(elements.get("logs-output")!.textContent).toBe("svc  | " + expected + " hi\n");
});

test("log lines become rows with the prefix apart and repeated prefixes muted", async () => {
    const { elements, streams } = await loadApp("UTC");
    elements.get("logs-follow")!.events.click!();
    const text = [
        "onedev  | 2026-11-03T15:48:53.1Z Exception in thread",
        "onedev  | 2026-11-03T15:48:53.2Z   at org.example.Main.run(Main.java:1)",
        "db-1    | 2026-11-03T15:48:53.3Z ready",
        "no prefix at all",
        "",
    ].join("\n");
    streams[1]!.events.chunk!({ data: JSON.stringify({ text }) });
    const rows = elements.get("logs-output")!.children;
    expect(rows.map((row) => row.children.map((part) => part.className))).toEqual([
        ["log-prefix", "log-message", "log-eol"],
        ["log-prefix log-same", "log-message", "log-eol"],
        ["log-prefix", "log-message", "log-eol"],
        ["log-message", "log-eol"],
    ]);
    expect(rows[1]!.children[1]!.textContent).toBe("  at org.example.Main.run(Main.java:1)");
});

test("trimming old log rows keeps the first visible prefix shown", async () => {
    const { elements, streams } = await loadApp("UTC");
    elements.get("logs-follow")!.events.click!();
    const line = `web-1  | 2026-11-03T15:48:53Z ${"x".repeat(1024)}\n`;
    streams[1]!.events.chunk!({ data: JSON.stringify({ text: line.repeat(300) }) });
    const output = elements.get("logs-output")!;
    expect(output.textContent.length).toBeLessThanOrEqual(256 * 1024);
    expect(output.children.length).toBeLessThan(300);
    expect(output.children[0]!.children[0]!.className).toBe("log-prefix");
    expect(output.children[1]!.children[0]!.className).toBe("log-prefix log-same");
});

function plainResponse(text: string, options: { ok?: boolean; status?: number; redirected?: boolean; contentType?: string } = {}) {
    return {
        ok: options.ok ?? true,
        status: options.status ?? 200,
        redirected: options.redirected ?? false,
        headers: {
            get: (name: string) => (name.toLowerCase() === "content-type" ? (options.contentType ?? "text/plain; charset=utf-8") : null),
        },
        text: async () => text,
    };
}

function waitForBrowserTurn(): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, 0));
}

test("stack log snapshots keep the last good text after a redirect or failure", async () => {
    const responses = [
        plainResponse("first log\n"),
        plainResponse("<html>sign in</html>", { redirected: true, contentType: "text/html" }),
        plainResponse("Docker failed", { ok: false, status: 502 }),
    ];
    const { elements } = await loadApp(null, {
        operation: false,
        fetch: () => Promise.resolve(responses.shift()),
    });
    await waitForBrowserTurn();
    expect(elements.get("logs-output")!.textContent).toBe("first log\n");

    elements.get("logs-refresh")!.events.click!();
    await waitForBrowserTurn();
    expect(elements.get("logs-output")!.textContent).toBe("first log\n");
    expect(elements.get("logs-status")!.textContent).toBe("Could not read the logs. Reload the page to try again.");

    elements.get("logs-refresh")!.events.click!();
    await waitForBrowserTurn();
    expect(elements.get("logs-output")!.textContent).toBe("first log\n");
});

test("a newer stack log snapshot supersedes an older read", async () => {
    let resolveFirst!: (response: ReturnType<typeof plainResponse>) => void;
    let resolveSecond!: (response: ReturnType<typeof plainResponse>) => void;
    const first = new Promise<ReturnType<typeof plainResponse>>((resolve) => {
        resolveFirst = resolve;
    });
    const second = new Promise<ReturnType<typeof plainResponse>>((resolve) => {
        resolveSecond = resolve;
    });
    const responses = [first, second];
    const { elements } = await loadApp(null, {
        operation: false,
        fetch: () => responses.shift()!,
    });

    elements.get("logs-refresh")!.events.click!();
    resolveSecond(plainResponse("newer log\n"));
    await waitForBrowserTurn();
    expect(elements.get("logs-output")!.textContent).toBe("newer log\n");

    resolveFirst(plainResponse("older log\n"));
    await waitForBrowserTurn();
    expect(elements.get("logs-output")!.textContent).toBe("newer log\n");
});

test("container log snapshots reject redirected HTML responses", async () => {
    const responses = [
        plainResponse("container log\n"),
        plainResponse("<html>sign in</html>", { redirected: true, contentType: "text/html" }),
    ];
    const { elements } = await loadApp(null, {
        operation: false,
        logs: false,
        containerLogs: true,
        fetch: () => Promise.resolve(responses.shift()),
    });
    await waitForBrowserTurn();
    expect(elements.get("container-logs-output")!.textContent).toBe("container log\n");

    elements.get("container-logs-refresh")!.events.click!();
    await waitForBrowserTurn();
    expect(elements.get("container-logs-output")!.textContent).toBe("container log\n");
    expect(elements.get("container-logs-status")!.textContent).toBe("Could not read the logs. Reload the page to try again.");
});
