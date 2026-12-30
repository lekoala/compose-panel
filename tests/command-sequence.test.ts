import { describe, expect, test } from "bun:test";
import type { ActionRunner, ActionExecTarget } from "../src/action-runner.ts";
import type { CommandResult } from "../src/docker.ts";
import { runCommandSequence } from "../src/command-sequence.ts";

const ID = "abcdef123456";
const ok: CommandResult = { code: 0, stdout: "", stderr: "", timedOut: false, truncated: false };

function runner(results: CommandResult[] | ((target: ActionExecTarget, call: number) => Promise<CommandResult>)): {
    actionRunner: ActionRunner;
    calls: ActionExecTarget[];
} {
    const calls: ActionExecTarget[] = [];
    const actionRunner: ActionRunner = {
        engine: "fake",
        readFile: async () => ({ kind: "error" }),
        exec: async (target) => {
            calls.push(target);
            target.onOutput?.(`output-${calls.length}\n`);
            if (typeof results === "function") return results(target, calls.length);
            return results[calls.length - 1] ?? ok;
        },
    };
    return { actionRunner, calls };
}

async function run(options: {
    results: CommandResult[] | ((target: ActionExecTarget, call: number) => Promise<CommandResult>);
    commands?: string[][];
    validate?: (remainingMs: number) => Promise<string | null>;
    now?: () => number;
    perCommandTimeoutMs?: number;
    totalTimeoutMs?: number;
}) {
    const { actionRunner, calls } = runner(options.results);
    const output: string[] = [];
    const outcome = await runCommandSequence({
        containerId: ID,
        commands: options.commands ?? [
            ["echo", "one"],
            ["echo", "two"],
        ],
        actionRunner,
        validateContainer: options.validate ?? (async () => null),
        perCommandTimeoutMs: options.perCommandTimeoutMs ?? 1000,
        totalTimeoutMs: options.totalTimeoutMs ?? 5000,
        maxBytes: 4096,
        onOutput: (chunk) => output.push(chunk),
        now: options.now,
    });
    return { outcome, calls, output: output.join("") };
}

describe("command sequence", () => {
    test("runs commands in order against the pinned immutable container id", async () => {
        const { outcome, calls, output } = await run({ results: [ok, ok] });
        expect(outcome.overall).toBe("succeeded");
        expect(outcome.steps.map((step) => step.state)).toEqual(["succeeded", "succeeded"]);
        expect(calls.map((call) => call.argv)).toEqual([
            ["echo", "one"],
            ["echo", "two"],
        ]);
        expect(calls.every((call) => call.id === ID)).toBe(true);
        expect(calls.every((call) => call.user === undefined && call.workdir === undefined)).toBe(true);
        expect(output).toContain("pending");
        expect(output).toContain("running");
    });

    test("container validation receives the remaining sequence budget", async () => {
        const budgets: number[] = [];
        const { outcome } = await run({
            results: [ok, ok],
            validate: async (remainingMs) => {
                budgets.push(remainingMs);
                return null;
            },
            totalTimeoutMs: 5000,
        });
        expect(outcome.overall).toBe("succeeded");
        expect(budgets).toHaveLength(2);
        expect(budgets.every((budget) => budget > 0 && budget <= 5000)).toBe(true);
    });

    test("stops after a first-command failure and leaves the remainder skipped", async () => {
        const failed = { ...ok, code: 3 };
        const { outcome, calls } = await run({ results: [failed, ok] });
        expect(outcome.overall).toBe("failed");
        expect(outcome.result?.code).toBe(3);
        expect(outcome.steps.map((step) => step.state)).toEqual(["failed", "skipped"]);
        expect(calls).toHaveLength(1);
    });

    test("stops after a mid-sequence failure without reporting partial success as success", async () => {
        const failed = { ...ok, code: 1 };
        const { outcome, calls } = await run({
            results: [ok, failed, ok],
            commands: [["one"], ["two"], ["three"]],
        });
        expect(outcome.overall).toBe("failed");
        expect(outcome.steps.map((step) => step.state)).toEqual(["succeeded", "failed", "skipped"]);
        expect(calls).toHaveLength(2);
    });

    test("a timeout or unconfirmed termination makes the step and sequence unknown", async () => {
        const timeout = { ...ok, code: -1, timedOut: true };
        const { outcome, calls } = await run({ results: [timeout, ok] });
        expect(outcome.overall).toBe("unknown");
        expect(outcome.steps.map((step) => step.state)).toEqual(["unknown", "skipped"]);
        expect(outcome.steps[0]?.exitCode).toBeNull();
        expect(outcome.result?.timedOut).toBe(true);
        expect(calls).toHaveLength(1);
    });

    test("passes bounded per-command time and output limits without stdin or TTY options", async () => {
        const { calls } = await run({ results: [ok], commands: [["echo"]], perCommandTimeoutMs: 777, totalTimeoutMs: 5000 });
        expect(calls[0]?.timeoutMs).toBe(777);
        expect(calls[0]?.maxBytes).toBe(4096);
        expect(calls[0]?.argv).toEqual(["echo"]);
    });

    test("verbose output is truncated per command instead of crowding out outcomes", async () => {
        const large = "x".repeat(3000);
        const { outcome, output } = await run({
            results: async (target) => {
                target.onOutput?.(large);
                return ok;
            },
        });
        expect(outcome.overall).toBe("succeeded");
        expect(output).toContain("✓ Command 2/2 succeeded");
        expect(output).toContain("output truncated");
        expect(Buffer.byteLength(output, "utf8")).toBeLessThan(4096);
    });

    test("the total sequence deadline prevents later commands", async () => {
        let current = 0;
        let checks = 0;
        const { outcome, calls } = await run({
            results: async () => {
                current += 100;
                return ok;
            },
            validate: async () => {
                checks += 1;
                if (checks > 1) current += 950;
                return null;
            },
            now: () => current,
            perCommandTimeoutMs: 1000,
            totalTimeoutMs: 1000,
        });
        expect(outcome.overall).toBe("unknown");
        expect(outcome.result).toBeNull();
        expect(outcome.steps.map((step) => step.state)).toEqual(["succeeded", "skipped"]);
        expect(calls).toHaveLength(1);
    });

    test("lost container identity prevents the next command and stays unknown", async () => {
        let checks = 0;
        const { outcome, calls } = await run({
            results: [ok, ok],
            validate: async () => {
                checks += 1;
                return checks === 1 ? null : "container disappeared";
            },
        });
        expect(outcome.overall).toBe("unknown");
        expect(outcome.unknown).toBe("container disappeared");
        expect(outcome.result).toBeNull();
        expect(outcome.steps.map((step) => step.state)).toEqual(["succeeded", "skipped"]);
        expect(calls).toHaveLength(1);
    });

    test("a validation boundary error is unknown rather than escaping the sequence", async () => {
        const { outcome, calls } = await run({
            results: [ok, ok],
            validate: async () => {
                throw new Error("identity read failed");
            },
        });
        expect(outcome.overall).toBe("unknown");
        expect(outcome.unknown).toBe("identity read failed");
        expect(calls).toHaveLength(0);
    });

    test("an execution boundary error is unknown and stops the sequence", async () => {
        const { outcome, calls } = await run({
            results: async () => {
                throw new Error("exec refused");
            },
        });
        expect(outcome.overall).toBe("unknown");
        expect(outcome.steps[0]?.state).toBe("unknown");
        expect(calls).toHaveLength(1);
    });
});
