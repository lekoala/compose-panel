import { join } from "node:path";
import {
    COMMAND_MAX_ARGUMENTS,
    COMMAND_MAX_ARGUMENT_LENGTH,
    COMMAND_SEQUENCE_MAX_COMMANDS,
    formatCommandSequence,
} from "./command-parser.ts";
import { ensureManagedDir, checkManagedDir, randomSuffix, readFileSafe, writeFileAtomic, FileSafetyError } from "./fs-safe.ts";
import { isComposeServiceName } from "./compose-provider.ts";
import { isStackName } from "./stacks.ts";

export const COMMAND_HISTORY_LIMIT = 100;
const HISTORY_FILE_BYTES = 1024 * 1024;
const HISTORY_DIR_MESSAGE = "The command history folder is a symbolic link or not a folder, so it cannot be used.";

export type CommandHistoryOverall = "running" | "succeeded" | "failed" | "unknown";

export interface CommandHistoryStep {
    state: "succeeded" | "failed" | "unknown" | "skipped";
    exitCode: number | null;
}

export interface CommandHistoryEntry {
    id: string;
    createdAt: string;
    updatedAt: string;
    stack: string;
    project: string | null;
    service: string;
    /** Structured argv arrays. Output, environment and interpolated config are never stored. */
    commands: string[][];
    operationId: string | null;
    steps: CommandHistoryStep[] | null;
    overall: CommandHistoryOverall;
}

export class CommandHistoryError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "CommandHistoryError";
    }
}

export interface CommandHistoryStore {
    list(): Promise<CommandHistoryEntry[]>;
    create(input: {
        stack: string;
        project: string | null;
        service: string;
        commands: string[][];
        operationId?: string | null;
    }): Promise<CommandHistoryEntry>;
    update(id: string, patch: Partial<Pick<CommandHistoryEntry, "operationId" | "steps" | "overall">>): Promise<CommandHistoryEntry | null>;
    remove(id: string): Promise<boolean>;
    clear(): Promise<void>;
}

function validTimestamp(value: unknown): value is string {
    return typeof value === "string" && value.length <= 40 && !Number.isNaN(Date.parse(value));
}

function hasControlCharacters(value: string): boolean {
    return [...value].some((character) => {
        const code = character.codePointAt(0) ?? 0;
        return code < 32 || code === 127;
    });
}

function validText(value: unknown, max = 128): value is string {
    return typeof value === "string" && value.length > 0 && value.length <= max && !hasControlCharacters(value);
}

function validProject(value: unknown): value is string {
    // Project identity comes from Compose discovery. Keep it bounded by the
    // serialized file cap rather than imposing a shorter history-only name limit.
    return typeof value === "string" && value.length > 0 && !hasControlCharacters(value);
}

function hasCommandControlCharacters(value: string): boolean {
    return [...value].some((character) => {
        const code = character.charCodeAt(0);
        return (character !== "\t" && code < 32) || code === 127;
    });
}

function validCommands(value: unknown): value is string[][] {
    if (!Array.isArray(value) || value.length === 0 || value.length > COMMAND_SEQUENCE_MAX_COMMANDS) return false;
    return value.every(
        (argv) =>
            Array.isArray(argv) &&
            argv.length > 0 &&
            argv.length <= COMMAND_MAX_ARGUMENTS &&
            argv.every(
                (part) =>
                    typeof part === "string" &&
                    part.length > 0 &&
                    part.length <= COMMAND_MAX_ARGUMENT_LENGTH &&
                    !hasCommandControlCharacters(part),
            ) &&
            !argv[0]!.startsWith("-"),
    );
}

function validSteps(value: unknown, count: number): value is CommandHistoryStep[] {
    return (
        Array.isArray(value) &&
        value.length === count &&
        value.every(
            (step) =>
                typeof step === "object" &&
                step !== null &&
                ["succeeded", "failed", "unknown", "skipped"].includes((step as CommandHistoryStep).state) &&
                ((step as CommandHistoryStep).exitCode === null ||
                    (Number.isInteger((step as CommandHistoryStep).exitCode) &&
                        ((step as CommandHistoryStep).exitCode as number) >= -1 &&
                        ((step as CommandHistoryStep).exitCode as number) <= 255)),
        )
    );
}

function validateEntry(value: unknown): CommandHistoryEntry {
    if (typeof value !== "object" || value === null) throw new CommandHistoryError("The command history is malformed.");
    const entry = value as Record<string, unknown>;
    const overall = entry.overall;
    const commands = entry.commands;
    if (
        typeof entry.id !== "string" ||
        !/^[0-9a-f]{18}$/.test(entry.id) ||
        !validTimestamp(entry.createdAt) ||
        !validTimestamp(entry.updatedAt) ||
        typeof entry.stack !== "string" ||
        !isStackName(entry.stack) ||
        (entry.project !== null && !validProject(entry.project)) ||
        typeof entry.service !== "string" ||
        !isComposeServiceName(entry.service) ||
        !validCommands(commands) ||
        (entry.operationId !== null && !validText(entry.operationId, 64)) ||
        (entry.steps !== null && !validSteps(entry.steps, commands.length)) ||
        !["running", "succeeded", "failed", "unknown"].includes(String(overall))
    ) {
        throw new CommandHistoryError("The command history is malformed.");
    }
    return {
        id: entry.id,
        createdAt: entry.createdAt as string,
        updatedAt: entry.updatedAt as string,
        stack: entry.stack,
        project: entry.project as string | null,
        service: entry.service,
        commands: structuredClone(commands),
        operationId: entry.operationId as string | null,
        steps: entry.steps === null ? null : structuredClone(entry.steps as CommandHistoryStep[]),
        overall: overall as CommandHistoryOverall,
    };
}

function parseHistory(source: string): CommandHistoryEntry[] {
    let decoded: unknown;
    try {
        decoded = JSON.parse(source);
    } catch {
        throw new CommandHistoryError("The command history is malformed.");
    }
    if (typeof decoded !== "object" || decoded === null || (decoded as { version?: unknown }).version !== 1) {
        throw new CommandHistoryError("The command history is malformed.");
    }
    const entries = (decoded as { entries?: unknown }).entries;
    if (!Array.isArray(entries) || entries.length > COMMAND_HISTORY_LIMIT)
        throw new CommandHistoryError("The command history is malformed.");
    return entries.map(validateEntry);
}

function serializeHistory(entries: CommandHistoryEntry[]): string {
    return `${JSON.stringify({ version: 1, entries }, null, 2)}\n`;
}

function processIds(): { uid: number; gid: number } {
    return {
        uid: typeof process.getuid === "function" ? process.getuid() : 0,
        gid: typeof process.getgid === "function" ? process.getgid() : 0,
    };
}

/**
 * Small append/replace store for remembered command sequences. It is operator
 * convenience, not an audit log and not a durable queue: stdout/stderr are
 * never written, retention is fixed, and a crash leaves a running entry for
 * the UI to report as interrupted without any replay.
 */
export function createCommandHistoryStore(options: {
    root: string;
    limit?: number;
    maxBytes?: number;
    now?: () => Date;
}): CommandHistoryStore {
    const limit = options.limit ?? COMMAND_HISTORY_LIMIT;
    const maxBytes = options.maxBytes ?? HISTORY_FILE_BYTES;
    const now = options.now ?? (() => new Date());
    let queue: Promise<void> = Promise.resolve();

    function enqueue<T>(work: () => Promise<T>): Promise<T> {
        const next = queue.then(work, work);
        queue = next.then(
            () => undefined,
            () => undefined,
        );
        return next;
    }

    async function paths(createDirectories: boolean): Promise<{ directory: string | null; file: string }> {
        const directory = createDirectories
            ? await ensureManagedDir(options.root, [".compose-panel", "commands"], HISTORY_DIR_MESSAGE)
            : await checkManagedDir(options.root, [".compose-panel", "commands"], HISTORY_DIR_MESSAGE);
        return {
            directory,
            file: directory ? join(directory, "history.json") : join(options.root, ".compose-panel", "commands", "history.json"),
        };
    }

    async function readEntries(
        createDirectories: boolean,
    ): Promise<{ entries: CommandHistoryEntry[]; file: string; directory: string | null }> {
        const { directory, file } = await paths(createDirectories);
        if (!directory) return { entries: [], file, directory };
        let existing;
        try {
            existing = await readFileSafe(file, HISTORY_FILE_BYTES);
        } catch (error) {
            if (error instanceof FileSafetyError) throw error;
            throw new CommandHistoryError("The command history could not be read.");
        }
        if (!existing) return { entries: [], file, directory };
        return { entries: parseHistory(existing.source), file, directory };
    }

    function serializeBounded(entries: CommandHistoryEntry[]): { source: string; retainedIds: Set<string> } {
        const retained = entries.slice(0, limit);
        const hadEntries = retained.length > 0;
        while (retained.length > 0) {
            const source = serializeHistory(retained);
            if (Buffer.byteLength(source, "utf8") <= maxBytes) {
                return { source, retainedIds: new Set(retained.map((entry) => entry.id)) };
            }
            retained.pop();
        }
        if (hadEntries) throw new CommandHistoryError("The command history entry is too large to store safely.");
        return { source: serializeHistory([]), retainedIds: new Set() };
    }

    async function writeEntries(file: string, entries: CommandHistoryEntry[]): Promise<Set<string>> {
        const existing = await readFileSafe(file, HISTORY_FILE_BYTES);
        const ids = processIds();
        const serialized = serializeBounded(entries);
        await writeFileAtomic(file, serialized.source, {
            mode: 0o600,
            uid: existing?.uid ?? ids.uid,
            gid: existing?.gid ?? ids.gid,
        });
        return serialized.retainedIds;
    }

    return {
        list() {
            return enqueue(async () => structuredClone((await readEntries(false)).entries));
        },
        create(input) {
            return enqueue(async () => {
                if (
                    !isStackName(input.stack) ||
                    !isComposeServiceName(input.service) ||
                    !validCommands(input.commands) ||
                    (input.project !== null && !validProject(input.project)) ||
                    (input.operationId !== undefined && input.operationId !== null && !validText(input.operationId, 64))
                ) {
                    throw new CommandHistoryError("The command history entry is invalid.");
                }
                const { entries, file } = await readEntries(true);
                const stamp = now().toISOString();
                const entry: CommandHistoryEntry = {
                    id: randomSuffix(),
                    createdAt: stamp,
                    updatedAt: stamp,
                    stack: input.stack,
                    project: input.project,
                    service: input.service,
                    commands: structuredClone(input.commands),
                    operationId: input.operationId ?? null,
                    steps: null,
                    overall: "running",
                };
                const next = [entry, ...entries].slice(0, limit);
                const retainedIds = await writeEntries(file, next);
                if (!retainedIds.has(entry.id)) throw new CommandHistoryError("The command history entry is too large to store safely.");
                return structuredClone(entry);
            });
        },
        update(id, patch) {
            return enqueue(async () => {
                const { entries, file } = await readEntries(true);
                const index = entries.findIndex((entry) => entry.id === id);
                if (index < 0) return null;
                const entry = structuredClone(entries[index]!);
                if (patch.operationId !== undefined) entry.operationId = patch.operationId;
                if (patch.steps !== undefined) entry.steps = patch.steps ? structuredClone(patch.steps) : null;
                if (patch.overall !== undefined) entry.overall = patch.overall;
                entry.updatedAt = now().toISOString();
                validateEntry(entry);
                entries[index] = entry;
                const retainedIds = await writeEntries(file, entries);
                if (!retainedIds.has(entry.id)) return null;
                return structuredClone(entry);
            });
        },
        remove(id) {
            return enqueue(async () => {
                const { entries, file } = await readEntries(true);
                const next = entries.filter((entry) => entry.id !== id);
                if (next.length === entries.length) return false;
                await writeEntries(file, next);
                return true;
            });
        },
        clear() {
            return enqueue(async () => {
                const { file } = await paths(true);
                await writeEntries(file, []);
            });
        },
    };
}

/** Editable textarea contents of a stored sequence. Recall never executes. */
export function historyEntryText(entry: CommandHistoryEntry): string {
    return formatCommandSequence(entry.commands);
}

/**
 * A row still marked running can only be live while its operation is live in
 * this panel process. After a restart there is no queue and no replay.
 */
export function normalizeCommandHistoryEntry(entry: CommandHistoryEntry, activeOperationIds: ReadonlySet<string>): CommandHistoryEntry {
    if (entry.overall !== "running") return entry;
    if (entry.operationId && activeOperationIds.has(entry.operationId)) return entry;
    return { ...entry, overall: "unknown" };
}
