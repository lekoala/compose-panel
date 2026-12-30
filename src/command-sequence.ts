import type { ActionRunner } from "./action-runner.ts";
import type { CommandResult } from "./docker.ts";
import { formatCommandArgv } from "./command-parser.ts";

export type CommandStepState = "succeeded" | "failed" | "unknown" | "skipped";
export type CommandSequenceOverall = "succeeded" | "failed" | "unknown";

export interface CommandStepOutcome {
    /** One-based position in the administrator's original sequence. */
    index: number;
    argv: string[];
    state: CommandStepState;
    exitCode: number | null;
    detail: string | null;
}

export interface CommandSequenceOutcome {
    steps: CommandStepOutcome[];
    overall: CommandSequenceOverall;
    /**
     * The final command result when one command established it. Null when the
     * sequence itself became unknown before a command could establish one.
     */
    result: CommandResult | null;
    /** Infrastructure/deadline fact behind an unknown overall state. */
    unknown: string | null;
    /** Terminal user-visible summary of the whole sequence. */
    message: string;
}

export interface CommandSequenceRunOptions {
    containerId: string;
    commands: string[][];
    actionRunner: ActionRunner;
    /**
     * Null when the pinned container is still present and running. The
     * argument is the remaining sequence budget in milliseconds: validation
     * reads must use it rather than restarting several full Docker timeouts.
     */
    validateContainer: (remainingMs: number) => Promise<string | null>;
    perCommandTimeoutMs: number;
    totalTimeoutMs: number;
    maxBytes: number;
    onOutput: (chunk: string) => void;
    now?: () => number;
}

function line(text: string): string {
    return `${text}\n`;
}

function detailOf(result: CommandResult): string {
    if (result.terminationUnconfirmed) return "termination unconfirmed";
    if (result.timedOut) return "timeout";
    return `exit code ${result.code}`;
}

function utf8Bytes(text: string): number {
    return Buffer.byteLength(text, "utf8");
}

function sliceUtf8(text: string, maxBytes: number): string {
    const bytes = Buffer.from(text, "utf8");
    if (bytes.byteLength <= maxBytes) return text;
    let end = maxBytes;
    while (end > 0 && end < bytes.byteLength && (bytes[end]! & 0xc0) === 0x80) end -= 1;
    return new TextDecoder().decode(bytes.subarray(0, end));
}

function perCommandOutputBudget(maxBytes: number, commandCount: number): number {
    // Reserve one fifth of the operation retention cap for step state lines.
    // Raw output shares the rest equally, so one verbose command cannot crowd
    // out the outcome of later commands in the same retained operation view.
    return Math.max(0, Math.floor((maxBytes * 4) / 5 / Math.max(1, commandCount)));
}

/**
 * Execute one already validated argv sequence in order against one pinned
 * container. This module owns no routing, locking or history; the caller holds
 * the stack lock and decides how the aggregate outcome is published. It never
 * retries, never switches containers and always stops after the first failure
 * or unknown step.
 */
export async function runCommandSequence(options: CommandSequenceRunOptions): Promise<CommandSequenceOutcome> {
    const now = options.now ?? Date.now;
    const deadline = now() + options.totalTimeoutMs;
    const steps: CommandStepOutcome[] = options.commands.map((argv, index) => ({
        index: index + 1,
        argv,
        state: "skipped",
        exitCode: null,
        detail: "not executed",
    }));
    const total = options.commands.length;
    options.onOutput(line(`Command sequence: ${total} command${total === 1 ? "" : "s"}, sequential execution, stop at the first failure.`));
    for (const step of steps) options.onOutput(line(`– Command ${step.index}/${total} pending: ${formatCommandArgv(step.argv)}`));

    let finalResult: CommandResult | null = null;
    let lastSuccess: CommandResult | null = null;
    let overall: CommandSequenceOverall = "succeeded";
    let unknown: string | null = null;
    let stop = false;

    for (const step of steps) {
        let remaining = Math.floor(deadline - now());
        if (remaining <= 0) {
            overall = "unknown";
            unknown = "The sequence reached its total time limit before the next command could start.";
            break;
        }
        let identityProblem: string | null;
        try {
            identityProblem = await options.validateContainer(remaining);
        } catch (error) {
            identityProblem = error instanceof Error ? error.message : "The pinned container could not be verified.";
        }
        if (identityProblem) {
            overall = "unknown";
            unknown = identityProblem;
            break;
        }
        remaining = Math.floor(deadline - now());
        if (remaining <= 0) {
            overall = "unknown";
            unknown = "The sequence reached its total time limit before the next command could start.";
            break;
        }

        options.onOutput(line(`→ Command ${step.index}/${total} running`));
        const outputBudget = perCommandOutputBudget(options.maxBytes, total);
        let outputBytes = 0;
        let outputTruncated = false;
        let streamed = false;
        const stepOutput = (chunk: string) => {
            streamed = true;
            if (!chunk) return;
            const remaining = Math.max(0, outputBudget - outputBytes);
            const chunkBytes = utf8Bytes(chunk);
            if (remaining > 0) {
                const part = sliceUtf8(chunk, remaining);
                if (part) {
                    options.onOutput(part);
                    outputBytes += utf8Bytes(part);
                }
            }
            if (chunkBytes > remaining && !outputTruncated) {
                outputTruncated = true;
                options.onOutput(line(`\n… Command ${step.index}/${total} output truncated after ${outputBudget} bytes.`));
            }
        };
        let result: CommandResult;
        try {
            result = await options.actionRunner.exec({
                id: options.containerId,
                argv: step.argv,
                timeoutMs: Math.min(options.perCommandTimeoutMs, remaining),
                maxBytes: options.maxBytes,
                onOutput: stepOutput,
            });
        } catch (error) {
            step.state = "unknown";
            step.detail = error instanceof Error ? error.message : "execution failed before Docker returned a result";
            options.onOutput(line(`? Command ${step.index}/${total} outcome unknown (${step.detail})`));
            overall = "unknown";
            unknown = step.detail;
            stop = true;
            break;
        }

        if (!streamed) {
            const captured = [result.stdout, result.stderr].filter((text) => text.length > 0).join("\n");
            if (captured) stepOutput(captured.endsWith("\n") ? captured : `${captured}\n`);
        }
        step.exitCode = result.timedOut || result.terminationUnconfirmed ? null : result.code;
        if (result.timedOut || result.terminationUnconfirmed) {
            step.state = "unknown";
            step.detail = detailOf(result);
            options.onOutput(line(`? Command ${step.index}/${total} outcome unknown (${step.detail})`));
            finalResult = result;
            overall = "unknown";
            stop = true;
            break;
        }
        if (result.code !== 0) {
            step.state = "failed";
            step.detail = `exit code ${result.code}`;
            options.onOutput(line(`✕ Command ${step.index}/${total} failed (exit code ${result.code})`));
            finalResult = result;
            overall = "failed";
            stop = true;
            break;
        }
        step.state = "succeeded";
        step.detail = "exit code 0";
        lastSuccess = result;
        options.onOutput(line(`✓ Command ${step.index}/${total} succeeded (exit code 0)`));
    }

    if (!stop && overall === "succeeded") {
        for (const step of steps) {
            if (step.state === "skipped") {
                overall = "unknown";
                unknown = "The sequence ended before every command could be evaluated.";
                break;
            }
        }
    }
    if (overall === "succeeded") finalResult = lastSuccess;
    const terminal: string[] = [];
    if (overall !== "succeeded") {
        for (const step of steps) {
            if (step.state === "skipped") terminal.push(`– Command ${step.index}/${total} skipped`);
        }
        const succeeded = steps.filter((step) => step.state === "succeeded").length;
        if (succeeded > 0) terminal.push(`${succeeded} command${succeeded === 1 ? "" : "s"} succeeded before the sequence stopped.`);
    }
    terminal.push(
        overall === "succeeded"
            ? "The command sequence completed successfully."
            : overall === "failed"
              ? "The sequence stopped at the first failed command."
              : (unknown ?? "The sequence outcome is unknown."),
    );
    const message = terminal.join("\n");
    options.onOutput(line(message));
    return { steps, overall, result: finalResult, unknown, message };
}
