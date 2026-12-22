import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { imageCatalogDirectory, parseImageBuildRecipe, readImageBuildCatalog } from "../src/image-catalog.ts";

async function withRoot(run: (root: string) => Promise<void>): Promise<void> {
    const root = await mkdtemp(join(tmpdir(), "compose-panel-image-catalog-"));
    try {
        await run(root);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
}

const MINIMAL_RECIPE = String.raw`label = "Test image"
image = "test:local"
script = '''
echo build
'''
`;

describe("local image build catalog", () => {
    test("the Frappe LMS example is complete, pinned to version 16 and host-local", async () => {
        const source = await readFile(new URL("../examples/image-catalog/frappe-lms-16.toml", import.meta.url), "utf8");
        const parsed = parseImageBuildRecipe("frappe-lms-16", source);
        expect("recipe" in parsed).toBe(true);
        if (!("recipe" in parsed)) return;
        const recipe = parsed.recipe;
        expect(recipe.image).toBe("frappe-lms:local");
        expect(recipe.script).toContain("https://github.com/frappe/frappe_docker.git");
        expect(recipe.script).toContain('"branch": "version-16"');
        expect(recipe.script).toContain('cd "$workdir/frappe_docker"');
        expect(recipe.script).toContain("--tag=frappe-lms:local");
        expect(recipe.script).toContain("--secret id=apps_json");
        expect(recipe.script.startsWith("(\nset -eu\n")).toBe(true);
        expect(recipe.script.trimEnd().endsWith(")")).toBe(true);
        expect(recipe.script).toContain("--pull");
        expect(recipe.script).toContain("--build-arg=CACHE_BUST=");
        expect(recipe.verify).toContain("frappe, lms and payments");
    });

    test("parses a minimal recipe without inventing optional metadata", () => {
        const parsed = parseImageBuildRecipe("test-image", MINIMAL_RECIPE);
        expect("recipe" in parsed).toBe(true);
        if (!("recipe" in parsed)) return;
        expect(parsed.recipe).toMatchObject({
            id: "test-image",
            label: "Test image",
            image: "test:local",
            summary: "",
            sourceUrl: null,
            verify: null,
            notes: [],
        });
        expect(parsed.recipe.script).toBe("echo build\n");
    });

    test("rejects malformed recipes instead of displaying partial shell text", () => {
        const cases = [
            "",
            'label = "x"\n',
            `${MINIMAL_RECIPE}unexpected = true\n`,
            `${MINIMAL_RECIPE}sourceUrl = "http://example.com"\n`,
            String.raw`label = "x"
image = "x:local"
script = "echo` +
                "\u0000" +
                String.raw`"
`,
        ];
        for (const source of cases) {
            const parsed = parseImageBuildRecipe("test-image", source);
            expect("error" in parsed).toBe(true);
        }
    });

    test("a missing catalog directory is empty", async () => {
        await withRoot(async (root) => {
            const catalog = await readImageBuildCatalog(root);
            expect(catalog.directory).toBe(imageCatalogDirectory(root));
            expect(catalog.recipes).toEqual([]);
            expect(catalog.problems).toEqual([]);
            expect(catalog.unavailable).toBeNull();
        });
    });

    test("reads valid local files and reports invalid entries without failing the catalog", async () => {
        await withRoot(async (root) => {
            const directory = imageCatalogDirectory(root);
            await mkdir(directory, { recursive: true });
            await writeFile(join(directory, "test-image.toml"), MINIMAL_RECIPE);
            await writeFile(join(directory, "broken.toml"), "not toml");
            await writeFile(join(directory, "Bad.toml"), MINIMAL_RECIPE);
            await writeFile(join(directory, "README.md"), "ignored");

            const catalog = await readImageBuildCatalog(root);
            expect(catalog.unavailable).toBeNull();
            expect(catalog.recipes.map((recipe) => recipe.id)).toEqual(["test-image"]);
            expect(catalog.problems.map((problem) => problem.file).sort()).toEqual(["Bad.toml", "broken.toml"]);
        });
    });

    test("a symlinked catalog directory is unavailable, never followed", async () => {
        await withRoot(async (root) => {
            const outside = await mkdtemp(join(tmpdir(), "compose-panel-catalog-outside-"));
            try {
                await mkdir(join(root, ".compose-panel"), { recursive: true });
                await symlink(outside, imageCatalogDirectory(root));
                const catalog = await readImageBuildCatalog(root);
                expect(catalog.recipes).toEqual([]);
                expect(catalog.unavailable).not.toBeNull();
            } finally {
                await rm(outside, { recursive: true, force: true });
            }
        });
    });
});
