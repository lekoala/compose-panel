/**
 * The framework folder must stay copyable to another project as-is: its files
 * may import each other and nothing outside `src/framework/`.
 */
import { expect, test } from "bun:test";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

const FRAMEWORK_DIR = join(import.meta.dir, "..", "src", "framework");
const IMPORT_PATTERN = /(?:^|\n)\s*(?:import|export)\s[^;]*?from\s*["']([^"']+)["']|(?:^|\n)\s*import\s*["']([^"']+)["']/g;

test("src/framework imports only its own files", async () => {
    const files = (await readdir(FRAMEWORK_DIR, { recursive: true })).filter((entry) => entry.endsWith(".ts"));
    expect(files.length).toBeGreaterThan(0);
    const offenders: string[] = [];
    for (const file of files) {
        const source = await readFile(join(FRAMEWORK_DIR, file), "utf8");
        for (const match of source.matchAll(IMPORT_PATTERN)) {
            const specifier = match[1] ?? match[2] ?? "";
            const own = specifier.startsWith("./") && !specifier.split("/").includes("..");
            if (!own) offenders.push(`${file}: ${specifier}`);
        }
    }
    expect(offenders).toEqual([]);
});
