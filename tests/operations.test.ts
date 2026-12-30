import { expect, test } from "bun:test";
import { OPERATION_TERMINAL_MAX_BYTES, OperationManager, OperationsDisabledError, isOperationAction } from "../src/operations.ts";
import { StackBusyError, StackLocks } from "../src/locks.ts";
import type { ComposeCapabilities, ComposeProvider, ComposeTarget } from "../src/compose-provider.ts";
import type { CommandResult } from "../src/docker.ts";

const ok: CommandResult = { code: 0, stdout: "done", stderr: "", timedOut: false, truncated: false };
const target: ComposeTarget = { composeFile: "/stacks/demo/compose.yaml", cwd: "/stacks/demo" };

function fakeProvider(
    handlers: Partial<
        Record<"pull" | "up" | "stop" | "start" | "restart" | "down", (target: ComposeTarget) => Promise<CommandResult>>
    > = {},
): ComposeProvider {
    const caps: ComposeCapabilities = {
        engine: "fake",
        available: true,
        operations: { ls: true, ps: true, config: true, logs: true },
        configHashes: false,
    };
    const run = (kind: "pull" | "up" | "stop" | "start" | "restart" | "down") => async (target: ComposeTarget) =>
        (handlers[kind] ?? (async () => ok))(target);
    return {
        engine: "fake",
        capabilities: () => caps,
        detect: async () => caps,
        listProjects: async () => ok,
        projectName: async () => "demo-proj",
        projectServices: async () => ok,
        projectImages: async () => ok,
        stackMetadata: async () => ({}),
        inspectImages: async () => ok,
        inspectContainers: async () => ok,
        serviceImageFacts: async () => null,
        serviceDeployFacts: async () => null,
        verifyDigestPromotion: async () => null,
        digestPromotionFingerprint: async () => null,
        pullImageExact: async () => ({ code: 0, stdout: "", stderr: "", timedOut: false, truncated: false }),
        managedSiteFacts: async () => null,
        inspectRemoteManifest: async () => ok,
        serviceConfigHashes: async () => null,
        validateConfig: async () => ok,
        listServices: async () => [],
        runningContainerIds: async () => [],
        serviceContainerIds: async () => [],
        serviceRolloutFacts: async () => null,
        readLogs: async () => ok,
        pull: run("pull"),
        pullService: run("pull"),
        scaleService: run("up"),
        up: run("up"),
        stop: run("stop"),
        start: run("start"),
        restart: run("restart"),
        down: run("down"),
        serviceImage: async () => null,
        serviceImageDetails: async () => null,
        recreateService: async () => ({ code: 0, stdout: "", stderr: "", timedOut: false, truncated: false }),
        stopService: async () => ({ code: 0, stdout: "", stderr: "", timedOut: false, truncated: false }),
        startService: async () => ({ code: 0, stdout: "", stderr: "", timedOut: false, truncated: false }),
        followLogs: async () => ({ code: 0, timedOut: false }),
    };
}

async function settle(manager: OperationManager): Promise<void> {
    for (let i = 0; i < 200 && manager.activeCount() > 0; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 1));
    }
}

test("isOperationAction accepts allow-listed actions only", () => {
    expect(isOperationAction("up")).toBe(true);
    expect(isOperationAction("start")).toBe(true);
    expect(isOperationAction("pull-up")).toBe(true);
    expect(isOperationAction("rm")).toBe(false);
    expect(isOperationAction("exec")).toBe(false);
});

test("runs an up operation to success and keeps the output", async () => {
    const manager = new OperationManager(new StackLocks(), fakeProvider(), { timeoutMs: 1000, maxBytes: 10_000 });
    const started = manager.start({ stack: "demo", action: "up", target });
    expect(started.status).toBe("running");
    await settle(manager);
    const operation = manager.forStack("demo")!;
    expect(operation.status).toBe("succeeded");
    expect(operation.exitCode).toBe(0);
    expect(operation.output).toContain("done");
});

test("reports a failure with the exact exit code", async () => {
    const provider = fakeProvider({ up: async () => ({ code: 1, stdout: "", stderr: "boom", timedOut: false, truncated: false }) });
    const manager = new OperationManager(new StackLocks(), provider, { timeoutMs: 1000, maxBytes: 10_000 });
    manager.start({ stack: "demo", action: "up", target });
    await settle(manager);
    const operation = manager.forStack("demo")!;
    expect(operation.status).toBe("failed");
    expect(operation.exitCode).toBe(1);
    expect(operation.output).toContain("boom");
});

test("treats a timeout as unknown, never as success", async () => {
    const provider = fakeProvider({ up: async () => ({ code: 137, stdout: "", stderr: "", timedOut: true, truncated: false }) });
    const manager = new OperationManager(new StackLocks(), provider, { timeoutMs: 1000, maxBytes: 10_000 });
    manager.start({ stack: "demo", action: "up", target });
    await settle(manager);
    const operation = manager.forStack("demo")!;
    expect(operation.status).toBe("unknown");
    expect(operation.timedOut).toBe(true);
});

test("refuses a mutation under the lock when admission reports a pending deploy", async () => {
    let called = false;
    const provider = fakeProvider({
        up: async () => {
            called = true;
            return ok;
        },
    });
    const manager = new OperationManager(new StackLocks(), provider, {
        timeoutMs: 1000,
        maxBytes: 10_000,
        admit: async () => "A deploy attempt needs inspection.",
    });
    manager.start({ stack: "demo", action: "up", target });
    await settle(manager);
    const operation = manager.forStack("demo")!;
    expect(called).toBe(false);
    expect(operation.status).toBe("refused");
    expect(operation.output).toContain("inspection");
});

test("refuses an app action under the lock when admission cannot check the stack", async () => {
    let called = false;
    const manager = new OperationManager(new StackLocks(), fakeProvider(), {
        timeoutMs: 1000,
        maxBytes: 10_000,
        admit: async () => {
            throw new Error("unreadable");
        },
    });
    manager.startApp({
        stack: "demo",
        source: "toolbox",
        script: "run",
        label: "Run",
        run: async () => {
            called = true;
            return ok;
        },
    });
    await settle(manager);
    const operation = manager.forStack("demo")!;
    expect(called).toBe(false);
    expect(operation.status).toBe("refused");
    expect(operation.output).toContain("could not be checked");
});

test("rejects a second concurrent operation on the same stack", async () => {
    let release!: () => void;
    const gate = new Promise<CommandResult>((resolve) => {
        release = () => resolve(ok);
    });
    const manager = new OperationManager(new StackLocks(), fakeProvider({ up: () => gate }), { timeoutMs: 1000, maxBytes: 10_000 });
    manager.start({ stack: "demo", action: "up", target });
    expect(() => manager.start({ stack: "demo", action: "stop", target })).toThrow(StackBusyError);
    release();
    await settle(manager);
    // The lock is released, so a new operation is accepted.
    expect(() => manager.start({ stack: "demo", action: "down", target })).not.toThrow();
    await settle(manager);
});

test("pull-up pulls first and does not up when the pull fails", async () => {
    const calls: string[] = [];
    const provider = fakeProvider({
        pull: async () => {
            calls.push("pull");
            return { code: 1, stdout: "", stderr: "no network", timedOut: false, truncated: false };
        },
        up: async () => {
            calls.push("up");
            return ok;
        },
    });
    const manager = new OperationManager(new StackLocks(), provider, { timeoutMs: 1000, maxBytes: 10_000 });
    manager.start({ stack: "demo", action: "pull-up", target });
    await settle(manager);
    expect(calls).toEqual(["pull"]);
    expect(manager.forStack("demo")!.status).toBe("failed");
});

test("pull-up pulls then ups on success", async () => {
    const calls: string[] = [];
    const provider = fakeProvider({
        pull: async () => {
            calls.push("pull");
            return ok;
        },
        up: async () => {
            calls.push("up");
            return ok;
        },
    });
    const manager = new OperationManager(new StackLocks(), provider, { timeoutMs: 1000, maxBytes: 10_000 });
    manager.start({ stack: "demo", action: "pull-up", target });
    await settle(manager);
    expect(calls).toEqual(["pull", "up"]);
    expect(manager.forStack("demo")!.status).toBe("succeeded");
});

test("truncates oversized output", async () => {
    const provider = fakeProvider({
        up: async () => ({ code: 0, stdout: "x".repeat(1000), stderr: "", timedOut: false, truncated: false }),
    });
    const manager = new OperationManager(new StackLocks(), provider, { timeoutMs: 1000, maxBytes: 100 });
    manager.start({ stack: "demo", action: "up", target });
    await settle(manager);
    const operation = manager.forStack("demo")!;
    expect(operation.truncated).toBe(true);
    expect(operation.output.length).toBeLessThanOrEqual(100);
});

test("refuses new operations once shutdown started", async () => {
    const manager = new OperationManager(new StackLocks(), fakeProvider(), { timeoutMs: 1000, maxBytes: 10_000 });
    await manager.shutdown(10);
    expect(() => manager.start({ stack: "demo", action: "up", target })).toThrow(OperationsDisabledError);
});

test("refuses new operations immediately on refuseNew", () => {
    const manager = new OperationManager(new StackLocks(), fakeProvider(), { timeoutMs: 1000, maxBytes: 10_000 });
    manager.refuseNew();
    expect(() => manager.start({ stack: "demo", action: "up", target })).toThrow(OperationsDisabledError);
});

test("subscribers receive live updates and unsubscribe without cancelling", async () => {
    let release!: () => void;
    const gate = new Promise<CommandResult>((resolve) => {
        release = () => resolve(ok);
    });
    const manager = new OperationManager(new StackLocks(), fakeProvider({ up: () => gate }), { timeoutMs: 1000, maxBytes: 10_000 });
    const seen: string[] = [];
    const sub = manager.subscribe("demo", (operation) => seen.push(operation.status));
    expect(sub.snapshot).toBeNull();
    expect(manager.subscriberCount("demo")).toBe(1);
    manager.start({ stack: "demo", action: "up", target });
    release();
    await settle(manager);
    expect(seen).toContain("running");
    expect(seen).toContain("succeeded");
    // The operation finished on its own; unsubscribing only drops the observer.
    sub.unsubscribe();
    expect(manager.subscriberCount("demo")).toBe(0);
    expect(manager.forStack("demo")!.status).toBe("succeeded");
});

test("subscribe returns the current snapshot for late observers", async () => {
    const manager = new OperationManager(new StackLocks(), fakeProvider(), { timeoutMs: 1000, maxBytes: 10_000 });
    manager.start({ stack: "demo", action: "up", target });
    await settle(manager);
    const sub = manager.subscribe("demo", () => {});
    expect(sub.snapshot?.status).toBe("succeeded");
    expect(sub.snapshot?.output).toContain("done");
    sub.unsubscribe();
});

test("forwards live chunks before completion without duplicating the result", async () => {
    let resolveUp!: (result: CommandResult) => void;
    const gate = new Promise<CommandResult>((resolve) => {
        resolveUp = resolve;
    });
    const provider = fakeProvider({
        up: (target) => {
            target.onOutput?.("pulling layer 1\n");
            target.onOutput?.("pulling layer 2\n");
            return gate;
        },
    });
    const manager = new OperationManager(new StackLocks(), provider, { timeoutMs: 1000, maxBytes: 10_000 });
    const updates: string[] = [];
    manager.subscribe("demo", (operation) => updates.push(operation.output));
    const started = manager.start({ stack: "demo", action: "up", target });
    // Progress is visible while the command still runs.
    expect(started.output).toContain("pulling layer 1");
    expect(updates.join("\n")).toContain("pulling layer 2");
    resolveUp(ok);
    await settle(manager);
    const final = manager.forStack("demo")!;
    expect(final.status).toBe("succeeded");
    // Streamed content supersedes the buffered result: each layer exactly once.
    expect(final.output.match(/pulling layer 1/g)!.length).toBe(1);
    expect(final.output.match(/pulling layer 2/g)!.length).toBe(1);
});

test("pull-up keeps buffered pull output alongside streamed up output", async () => {
    const pulled: CommandResult = { code: 0, stdout: "pulled", stderr: "", timedOut: false, truncated: false };
    const provider = fakeProvider({
        pull: async () => pulled,
        up: async (target) => {
            target.onOutput?.("starting\n");
            return ok;
        },
    });
    const manager = new OperationManager(new StackLocks(), provider, { timeoutMs: 1000, maxBytes: 10_000 });
    manager.start({ stack: "demo", action: "pull-up", target });
    await settle(manager);
    const final = manager.forStack("demo")!;
    expect(final.status).toBe("succeeded");
    expect(final.output).toContain("pulled");
    expect(final.output).toContain("starting");
    expect(final.output).toBe("pulled\nstarting\n");
});

test("preserves fragmented text and CRLF exactly", async () => {
    const provider = fakeProvider({
        up: async (target) => {
            for (const chunk of ["hel", "lo\r", "\n", "é🙂\n"]) target.onOutput?.(chunk);
            return ok;
        },
    });
    const manager = new OperationManager(new StackLocks(), provider, { timeoutMs: 1000, maxBytes: 1000 });
    manager.start({ stack: "demo", action: "up", target });
    await settle(manager);
    expect(manager.forStack("demo")!.output).toBe("hello\r\né🙂\n");
});

test("retains the stack lock after unconfirmed process termination", async () => {
    const locks = new StackLocks();
    const provider = fakeProvider({ up: async () => ({ ...ok, code: -1, timedOut: true, terminationUnconfirmed: true }) });
    const manager = new OperationManager(locks, provider, { timeoutMs: 1000, maxBytes: 1000 });
    manager.start({ stack: "demo", action: "up", target });
    await settle(manager);
    expect(manager.forStack("demo")!.status).toBe("unknown");
    expect(locks.isLocked("demo")).toBe(true);
    expect(() => manager.start({ stack: "demo", action: "up", target })).toThrow(StackBusyError);
});

test("different stacks cannot mutate the same project concurrently", async () => {
    let finish!: (result: CommandResult) => void;
    const provider = fakeProvider({
        up: () =>
            new Promise((resolve) => {
                finish = resolve;
            }),
    });
    const manager = new OperationManager(new StackLocks(), provider, { timeoutMs: 1000, maxBytes: 1000 });
    const shared = { ...target, project: "shared" };
    manager.start({ stack: "one", action: "up", target: shared });
    expect(() => manager.start({ stack: "two", action: "up", target: shared })).toThrow(StackBusyError);
    finish(ok);
    await settle(manager);
    expect(() => manager.start({ stack: "two", action: "stop", target: shared })).not.toThrow();
    await settle(manager);
});

test("startApp runs an application action under the same stack lock", async () => {
    let finish!: (result: CommandResult) => void;
    const manager = new OperationManager(new StackLocks(), fakeProvider(), { timeoutMs: 1000, maxBytes: 10_000 });
    const seen: string[] = [];
    manager.subscribe("demo", (operation) => seen.push(operation.status));
    const run = (context: { onOutput: (chunk: string) => void }) => {
        context.onOutput("working\n");
        return new Promise<CommandResult>((resolve) => {
            finish = resolve;
        });
    };
    const started = manager.startApp({ stack: "demo", source: "backend", script: "db:migrate", label: "Apply migrations", run });
    expect(started.status).toBe("running");
    expect(started.label).toBe("Apply migrations");
    expect(started.script).toBe("db:migrate");
    // The app action holds the per-stack lock: a Compose action is refused.
    expect(() => manager.start({ stack: "demo", action: "up", target })).toThrow(StackBusyError);
    expect(started.output).toContain("working");
    finish(ok);
    await settle(manager);
    expect(manager.forStack("demo")!.status).toBe("succeeded");
    expect(seen).toContain("running");
    expect(seen).toContain("succeeded");
});

test("startApp reports a timeout as unknown and keeps the lock when unconfirmed", async () => {
    const locks = new StackLocks();
    const manager = new OperationManager(locks, fakeProvider(), { timeoutMs: 1000, maxBytes: 10_000 });
    const run = async (): Promise<CommandResult> => ({ ...ok, code: -1, timedOut: true, terminationUnconfirmed: true });
    manager.startApp({ stack: "demo", source: "backend", script: "db:migrate", label: "Apply migrations", run });
    await settle(manager);
    expect(manager.forStack("demo")!.status).toBe("unknown");
    expect(manager.forStack("demo")!.timedOut).toBe(true);
    expect(locks.isLocked("demo")).toBe(true);
});

test("startApp releases the lock on a timeout whose termination is confirmed", async () => {
    // Same rule as a Compose mutation: a confirmed CLI exit releases the lock.
    // The operation is still unknown, because the container work may continue.
    const locks = new StackLocks();
    const manager = new OperationManager(locks, fakeProvider(), { timeoutMs: 1000, maxBytes: 10_000 });
    const run = async (): Promise<CommandResult> => ({ ...ok, code: 137, timedOut: true, terminationUnconfirmed: false });
    manager.startApp({ stack: "demo", source: "backend", script: "db:migrate", label: "Apply migrations", run });
    await settle(manager);
    expect(manager.forStack("demo")!.status).toBe("unknown");
    expect(locks.isLocked("demo")).toBe(false);
    expect(() => manager.startApp({ stack: "demo", source: "backend", script: "db:migrate", label: "again", run })).not.toThrow();
    await settle(manager);
});

test("startApp marks a locked revalidation refusal as refused and frees the lock", async () => {
    const locks = new StackLocks();
    const manager = new OperationManager(locks, fakeProvider(), { timeoutMs: 1000, maxBytes: 10_000 });
    const run = async () => ({ refused: "The action definition changed. Nothing was run." });
    manager.startApp({ stack: "demo", source: "backend", script: "db:migrate", label: "Apply migrations", run });
    await settle(manager);
    const operation = manager.forStack("demo")!;
    expect(operation.status).toBe("refused");
    expect(operation.output).toContain("Nothing was run");
    expect(locks.isLocked("demo")).toBe(false);
});

test("startApp notifies the finish callback exactly once for a refusal", async () => {
    // The refusal text is appended while still running, then the terminal status
    // is emitted once: a double emit would write two audit lines for one refusal.
    const finished: string[] = [];
    const manager = new OperationManager(new StackLocks(), fakeProvider(), {
        timeoutMs: 1000,
        maxBytes: 10_000,
        onFinish: (operation) => {
            finished.push(operation.status);
        },
    });
    const run = async () => ({ refused: "changed" });
    manager.startApp({ stack: "demo", source: "backend", script: "db:migrate", label: "x", run });
    await settle(manager);
    expect(finished).toEqual(["refused"]);
});

test("startApp uses a classified action outcome without reinterpreting a command result", async () => {
    const manager = new OperationManager(new StackLocks(), fakeProvider(), { timeoutMs: 1000, maxBytes: 10_000 });
    const run = async () => ({ status: "failed" as const, message: "sequence failed", exitCode: 7 });
    manager.startApp({ stack: "demo", source: "backend", script: "db:migrate", label: "x", run });
    await settle(manager);
    const operation = manager.forStack("demo")!;
    expect(operation.status).toBe("failed");
    expect(operation.exitCode).toBe(7);
    expect(operation.output).toContain("sequence failed");
});

test("startApp does not duplicate a streamed terminal intervention or unknown summary", async () => {
    const manager = new OperationManager(new StackLocks(), fakeProvider(), { timeoutMs: 1000, maxBytes: 10_000 });
    const interventionRun = async ({ onOutput }: { onOutput: (chunk: string) => void }) => {
        onOutput("Intervention required: inspect the container\n");
        return { intervention: "inspect the container" };
    };
    manager.startApp({ stack: "demo", source: "backend", script: "db:migrate", label: "x", run: interventionRun });
    await settle(manager);
    expect(manager.forStack("demo")!.output.match(/inspect the container/g)).toHaveLength(1);

    const unknownRun = async ({ onOutput }: { onOutput: (chunk: string) => void }) => {
        onOutput("deployment outcome is unknown\n");
        return { unknown: "deployment outcome is unknown" };
    };
    manager.startApp({ stack: "two", source: "backend", script: "db:migrate", label: "x", run: unknownRun });
    await settle(manager);
    expect(manager.forStack("two")!.output.match(/deployment outcome is unknown/g)).toHaveLength(1);
});

test("startApp reserves terminal summaries when verbose output was already truncated", async () => {
    const manager = new OperationManager(new StackLocks(), fakeProvider(), { timeoutMs: 1000, maxBytes: 20 });
    const run = async ({ onOutput }: { onOutput: (chunk: string) => void }) => {
        onOutput("x".repeat(200));
        return { unknown: "terminal outcome unknown" };
    };
    manager.startApp({ stack: "demo", source: "backend", script: "db:migrate", label: "x", run });
    await settle(manager);
    const operation = manager.forStack("demo")!;
    expect(operation.status).toBe("unknown");
    expect(operation.truncated).toBe(true);
    expect(operation.output).toContain("terminal outcome unknown");
    const terminalBytes = Buffer.byteLength("\nterminal outcome unknown", "utf8");
    expect(Buffer.byteLength(operation.output, "utf8")).toBeLessThanOrEqual(20 + terminalBytes);
    expect(Buffer.byteLength(operation.output, "utf8")).toBeLessThanOrEqual(20 + OPERATION_TERMINAL_MAX_BYTES);
});

test("startApp still appends a terminal summary that was not streamed", async () => {
    const manager = new OperationManager(new StackLocks(), fakeProvider(), { timeoutMs: 1000, maxBytes: 10_000 });
    const run = async () => ({ unknown: "not streamed" });
    manager.startApp({ stack: "demo", source: "backend", script: "db:migrate", label: "x", run });
    await settle(manager);
    expect(manager.forStack("demo")!.output).toContain("not streamed");
});
