import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCommandHistoryStore, historyEntryText, normalizeCommandHistoryEntry } from "../src/command-history.ts";

let root: string;

beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "compose-panel-command-history-"));
});

afterAll(async () => {
    await rm(root, { recursive: true, force: true });
});

async function freshDir(name: string): Promise<string> {
    const dir = join(root, name);
    await rm(dir, { recursive: true, force: true });
    await mkdir(dir, { recursive: true });
    return dir;
}

const commands = [
    ["php", "bin/console", "cache:clear"],
    ["php", "bin/console", "app:message", "Hello world"],
];

describe("command history", () => {
    test("is empty when disabled storage was never created", async () => {
        const dir = await freshDir("empty");
        const store = createCommandHistoryStore({ root: dir });
        expect(await store.list()).toEqual([]);
    });

    test("creates, persists and recalls entries without output", async () => {
        const dir = await freshDir("persist");
        const first = createCommandHistoryStore({ root: dir });
        const entry = await first.create({ stack: "demo", project: "demo", service: "app", commands });
        expect(entry.overall).toBe("running");
        await first.update(entry.id, {
            operationId: "operation-1",
            steps: [
                { state: "succeeded", exitCode: 0 },
                { state: "skipped", exitCode: null },
            ],
            overall: "failed",
        });
        const reopened = createCommandHistoryStore({ root: dir });
        const entries = await reopened.list();
        expect(entries).toHaveLength(1);
        expect(entries[0]?.commands).toEqual(commands);
        expect(entries[0]?.overall).toBe("failed");
        expect(historyEntryText(entries[0]!)).toBe("php bin/console cache:clear\nphp bin/console app:message 'Hello world'");
        const raw = await readFile(join(dir, ".compose-panel", "commands", "history.json"), "utf8");
        expect(raw).not.toContain("stdout");
        expect(raw).not.toContain("stderr");
    });

    test("persists a tab inside a command argument while rejecting other controls", async () => {
        const dir = await freshDir("quoted-tab");
        const store = createCommandHistoryStore({ root: dir });
        const entry = await store.create({ stack: "demo", project: "demo", service: "app", commands: [["printf", "a\tb"]] });
        expect(entry.commands).toEqual([["printf", "a\tb"]]);
        expect(historyEntryText(entry)).toBe("printf 'a\tb'");
        await expect(store.create({ stack: "demo", project: "demo", service: "app", commands: [["printf", "a\nb"]] })).rejects.toThrow();
    });

    test("accepts project names beyond the generic metadata shorthand limit", async () => {
        const dir = await freshDir("long-project");
        const store = createCommandHistoryStore({ root: dir });
        const project = `p${"a".repeat(140)}`;
        const entry = await store.create({ stack: "demo", project, service: "app", commands: [["echo", "one"]] });
        expect(entry.project).toBe(project);
        const reopened = createCommandHistoryStore({ root: dir });
        expect((await reopened.list())[0]?.project).toBe(project);
    });

    test("keeps only the fixed newest retention window", async () => {
        const dir = await freshDir("retention");
        const store = createCommandHistoryStore({ root: dir, limit: 3 });
        const ids: string[] = [];
        for (let index = 0; index < 5; index += 1) {
            const entry = await store.create({ stack: "demo", project: "demo", service: "app", commands: [["echo", String(index)]] });
            ids.push(entry.id);
        }
        const entries = await store.list();
        expect(entries.map((entry) => entry.id)).toEqual(ids.slice(2).reverse());
    });

    test("serialized retention stays inside the file bound instead of becoming unreadable", async () => {
        const dir = await mkdtemp(join(tmpdir(), "compose-panel-command-history-"));
        const store = createCommandHistoryStore({ root: dir, maxBytes: 900 });
        for (let index = 0; index < 10; index += 1) {
            await store.create({ stack: "demo", project: "demo", service: "app", commands: [["echo", `entry-${index}`]] });
        }
        const entries = await store.list();
        expect(entries.length).toBeGreaterThan(0);
        expect(entries.length).toBeLessThan(10);
        const file = join(dir, ".compose-panel", "commands", "history.json");
        expect((await readFile(file)).byteLength).toBeLessThanOrEqual(900);
        await rm(dir, { recursive: true, force: true });
    });

    test("reports an update as unpersisted when byte retention drops that row", async () => {
        const dir = await freshDir("update-trimmed");
        const store = createCommandHistoryStore({ root: dir, maxBytes: 800 });
        for (let index = 0; index < 5; index += 1) {
            await store.create({ stack: "demo", project: "demo", service: "app", commands: [["echo", `entry-${index}`]] });
        }
        const entries = await store.list();
        expect(entries).toHaveLength(2);
        const oldest = entries.at(-1)!;
        const updated = await store.update(oldest.id, { steps: [{ state: "succeeded", exitCode: 0 }], overall: "succeeded" });
        expect(updated).toBeNull();
        expect((await store.list()).some((entry) => entry.id === oldest.id)).toBe(false);
    });

    test("deletes one entry and clears all entries explicitly", async () => {
        const dir = await freshDir("delete");
        const store = createCommandHistoryStore({ root: dir });
        const one = await store.create({ stack: "demo", project: "demo", service: "app", commands: [["echo", "one"]] });
        await store.create({ stack: "demo", project: "demo", service: "app", commands: [["echo", "two"]] });
        expect(await store.remove(one.id)).toBe(true);
        expect((await store.list()).map((entry) => entry.commands[0]?.[1])).toEqual(["two"]);
        await store.clear();
        expect(await store.list()).toEqual([]);
    });

    test("normalizes a running row as interrupted after restart and never replays it", async () => {
        const dir = await freshDir("interrupted");
        const first = createCommandHistoryStore({ root: dir });
        const entry = await first.create({ stack: "demo", project: "demo", service: "app", commands: [["echo", "one"]] });
        await first.update(entry.id, { operationId: "op-live" });
        const reopened = createCommandHistoryStore({ root: dir });
        const stored = (await reopened.list())[0]!;
        expect(stored.overall).toBe("running");
        expect(normalizeCommandHistoryEntry(stored, new Set()).overall).toBe("unknown");
        expect(normalizeCommandHistoryEntry(stored, new Set(["op-live"])).overall).toBe("running");
    });

    test("uses owner-only file permissions", async () => {
        if (process.platform !== "linux") return;
        const dir = await freshDir("permissions");
        const store = createCommandHistoryStore({ root: dir });
        await store.create({ stack: "demo", project: "demo", service: "app", commands: [["echo", "one"]] });
        const info = await stat(join(dir, ".compose-panel", "commands", "history.json"));
        expect(info.mode & 0o777).toBe(0o600);
    });

    test("refuses malformed history instead of silently replacing it", async () => {
        const dir = await freshDir("malformed");
        const store = createCommandHistoryStore({ root: dir });
        await store.create({ stack: "demo", project: "demo", service: "app", commands: [["echo", "one"]] });
        const file = join(dir, ".compose-panel", "commands", "history.json");
        await writeFile(file, "not json", { mode: 0o600 });
        await expect(store.list()).rejects.toThrow("malformed");
        await expect(store.create({ stack: "demo", project: "demo", service: "app", commands: [["echo", "two"]] })).rejects.toThrow();
    });

    test("refuses a symlinked history path", async () => {
        if (process.platform !== "linux") return;
        const dir = await freshDir("symlink");
        const commandsDir = join(dir, ".compose-panel", "commands");
        await mkdir(commandsDir, { recursive: true, mode: 0o700 });
        const outside = join(root, "outside-history.json");
        await writeFile(outside, "{}\n");
        await symlink(outside, join(commandsDir, "history.json"));
        const store = createCommandHistoryStore({ root: dir });
        await expect(store.list()).rejects.toThrow("symbolic link");
    });

    test("rejects invalid stored or submitted command structures", async () => {
        const dir = await freshDir("invalid");
        const store = createCommandHistoryStore({ root: dir });
        await expect(store.create({ stack: "Demo", project: "demo", service: "app", commands: [["echo"]] })).rejects.toThrow();
        await expect(store.create({ stack: "demo", project: "demo", service: "app", commands: [] })).rejects.toThrow();
    });

    test("created directories remain private enough for remembered commands", async () => {
        if (process.platform !== "linux") return;
        const dir = await freshDir("dir-permissions");
        const store = createCommandHistoryStore({ root: dir });
        await store.create({ stack: "demo", project: "demo", service: "app", commands: [["echo"]] });
        const info = await stat(join(dir, ".compose-panel", "commands"));
        expect(info.mode & 0o777).toBe(0o700);
        await chmod(join(dir, ".compose-panel", "commands", "history.json"), 0o600);
    });
});
