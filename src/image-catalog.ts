import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { anchorDir, checkManagedDir, FileSafetyError, readFileSafe } from "./fs-safe.ts";
import { containsControlCharacters } from "./text.ts";

/**
 * Local image build recipes. They are operator documentation in executable
 * form: the panel displays and copies the script, but intentionally does not
 * execute it. The administrator maintains one TOML file per recipe on the
 * host; there is no remote catalog or panel-executed build.
 */
export interface ImageBuildRecipe {
    id: string;
    label: string;
    summary: string;
    /** Local tag the script produces. */
    image: string;
    /** Project or upstream source the operator should review, when one exists. */
    sourceUrl: string | null;
    /** Complete shell script to paste in an SSH session on the host. */
    script: string;
    /** Quick read-only check after a successful build, when one exists. */
    verify: string | null;
    notes: string[];
}

export interface ImageCatalogProblem {
    file: string;
    reason: string;
}

export interface ImageBuildCatalog {
    directory: string;
    recipes: ImageBuildRecipe[];
    problems: ImageCatalogProblem[];
    unavailable: string | null;
}

const CATALOG_COMPONENTS = [".compose-panel", "image-catalog"];
const RECIPE_FILE = /^([a-z0-9][a-z0-9-]{0,62})\.toml$/;
const RECIPE_ID = /^[a-z0-9][a-z0-9-]{0,62}$/;
const MAX_RECIPE_FILES = 32;
const MAX_RECIPE_FILE_BYTES = 64 * 1024;
const MAX_LABEL_BYTES = 80;
const MAX_SUMMARY_BYTES = 240;
const MAX_IMAGE_BYTES = 255;
const MAX_SOURCE_BYTES = 2048;
const MAX_SCRIPT_BYTES = 32 * 1024;
const MAX_VERIFY_BYTES = 8 * 1024;
const MAX_NOTES = 8;
const MAX_NOTE_BYTES = 240;

export function imageCatalogDirectory(stacksRoot: string): string {
    return join(stacksRoot, ...CATALOG_COMPONENTS);
}

function scriptControlCharacters(value: string): boolean {
    for (let index = 0; index < value.length; index += 1) {
        const code = value.charCodeAt(index);
        if ((code <= 0x1f && code !== 0x09 && code !== 0x0a) || code === 0x7f) return true;
    }
    return false;
}

function text(value: unknown, maxBytes: number): string | null {
    if (typeof value !== "string") return null;
    const trimmed = value.trim();
    if (trimmed === "" || Buffer.byteLength(trimmed, "utf8") > maxBytes || containsControlCharacters(trimmed)) return null;
    return trimmed;
}

function multiline(value: unknown, maxBytes: number): string | null {
    if (typeof value !== "string") return null;
    if (value.trim() === "" || Buffer.byteLength(value, "utf8") > maxBytes || scriptControlCharacters(value)) return null;
    return value;
}

function httpsUrl(value: string): boolean {
    try {
        const url = new URL(value);
        return url.protocol === "https:" && url.username === "" && url.password === "";
    } catch {
        return false;
    }
}

export type ImageRecipeParseResult = { recipe: ImageBuildRecipe } | { error: string };

/** Parse one catalog TOML file. The returned recipe is display data only; nothing in it is executable input for the panel. */
export function parseImageBuildRecipe(id: string, source: string): ImageRecipeParseResult {
    if (!RECIPE_ID.test(id)) return { error: "The recipe id is invalid." };
    let parsed: unknown;
    try {
        parsed = Bun.TOML.parse(source);
    } catch {
        return { error: "The TOML is invalid." };
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return { error: "The recipe must be a TOML table." };
    const record = parsed as Record<string, unknown>;
    const allowed = new Set(["label", "summary", "image", "sourceUrl", "script", "verify", "notes"]);
    if (Object.keys(record).some((key) => !allowed.has(key))) return { error: "The recipe has an unknown field." };

    const label = text(record.label, MAX_LABEL_BYTES);
    const image = text(record.image, MAX_IMAGE_BYTES);
    const script = multiline(record.script, MAX_SCRIPT_BYTES);
    if (!label) return { error: "The recipe label is missing or invalid." };
    if (!image || /[\s]/.test(image)) return { error: "The target image is missing or invalid." };
    if (!script) return { error: "The build script is missing or invalid." };

    let summary = "";
    if (record.summary !== undefined) {
        const value = text(record.summary, MAX_SUMMARY_BYTES);
        if (!value) return { error: "The summary is invalid." };
        summary = value;
    }

    let sourceUrl: string | null = null;
    if (record.sourceUrl !== undefined) {
        const value = text(record.sourceUrl, MAX_SOURCE_BYTES);
        if (!value || !httpsUrl(value)) return { error: "The source URL is invalid." };
        sourceUrl = value;
    }

    let verify: string | null = null;
    if (record.verify !== undefined) {
        const value = multiline(record.verify, MAX_VERIFY_BYTES);
        if (!value) return { error: "The verification command is invalid." };
        verify = value;
    }

    let notes: string[] = [];
    if (record.notes !== undefined) {
        if (!Array.isArray(record.notes) || record.notes.length > MAX_NOTES) return { error: "The notes are invalid." };
        const values = record.notes.map((entry) => text(entry, MAX_NOTE_BYTES));
        if (values.some((entry) => entry === null)) return { error: "The notes are invalid." };
        notes = values as string[];
    }

    return { recipe: { id, label, summary, image, sourceUrl, script, verify, notes } };
}

function emptyCatalog(directory: string): ImageBuildCatalog {
    return { directory, recipes: [], problems: [], unavailable: null };
}

function unavailableCatalog(directory: string): ImageBuildCatalog {
    return { directory, recipes: [], problems: [], unavailable: "The image catalog directory could not be read safely." };
}

/**
 * Read the host-maintained catalog below the stacks root. A missing directory
 * is an empty catalog; a symlinked or unreadable one never redirects the panel
 * elsewhere and is reported without failing the Server page.
 */
export async function readImageBuildCatalog(stacksRoot: string): Promise<ImageBuildCatalog> {
    const directory = imageCatalogDirectory(stacksRoot);
    let anchor: Awaited<ReturnType<typeof anchorDir>> | null = null;
    try {
        const checked = await checkManagedDir(
            stacksRoot,
            CATALOG_COMPONENTS,
            "The image catalog folder is a symbolic link or not a folder, so the panel will not use it.",
        );
        if (checked === null) return emptyCatalog(directory);
        anchor = await anchorDir(checked, "The image catalog folder is a symbolic link or not a folder, so the panel will not use it.");
        const entries = (await readdir(anchor.path, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name));
        const result = emptyCatalog(directory);
        const candidates: { id: string; file: string }[] = [];
        for (const entry of entries) {
            if (entry.name.startsWith(".")) continue;
            const match = RECIPE_FILE.exec(entry.name);
            if (!match) {
                if (entry.name.endsWith(".toml")) {
                    result.problems.push({ file: entry.name, reason: "The filename is not a valid recipe id." });
                }
                continue;
            }
            candidates.push({ id: match[1]!, file: entry.name });
        }
        for (const [index, candidate] of candidates.entries()) {
            if (index >= MAX_RECIPE_FILES) {
                result.problems.push({ file: candidate.file, reason: "The catalog entry limit was reached." });
                continue;
            }
            let file;
            try {
                file = await readFileSafe(join(anchor.path, candidate.file), MAX_RECIPE_FILE_BYTES);
            } catch (error) {
                result.problems.push({
                    file: candidate.file,
                    reason: error instanceof FileSafetyError ? error.message : "The recipe could not be read.",
                });
                continue;
            }
            if (file === null) continue;
            const parsed = parseImageBuildRecipe(candidate.id, file.source);
            if ("error" in parsed) {
                result.problems.push({ file: candidate.file, reason: parsed.error });
            } else {
                result.recipes.push(parsed.recipe);
            }
        }
        return result;
    } catch {
        return unavailableCatalog(directory);
    } finally {
        if (anchor) await anchor.close().catch(() => {});
    }
}
