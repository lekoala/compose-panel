import { describe, expect, test } from "bun:test";
import { IMAGE_BUILD_RECIPES } from "../src/image-catalog.ts";

describe("local image build catalog", () => {
    test("recipe ids are unique", () => {
        expect(new Set(IMAGE_BUILD_RECIPES.map((recipe) => recipe.id)).size).toBe(IMAGE_BUILD_RECIPES.length);
        for (const recipe of IMAGE_BUILD_RECIPES) expect(recipe.id).toMatch(/^[a-z0-9][a-z0-9-]*$/);
    });

    test("the Frappe LMS recipe is complete, pinned to version 16 and host-local", () => {
        const recipe = IMAGE_BUILD_RECIPES.find((entry) => entry.id === "frappe-lms-16");
        expect(recipe).not.toBeNull();
        expect(recipe!.image).toBe("frappe-lms:local");
        expect(recipe!.script).toContain("https://github.com/frappe/frappe_docker.git");
        expect(recipe!.script).toContain('"branch": "version-16"');
        expect(recipe!.script).toContain('cd "$workdir/frappe_docker"');
        expect(recipe!.script).toContain("--tag=frappe-lms:local");
        expect(recipe!.script).toContain("--secret id=apps_json");
        expect(recipe!.script.startsWith("(\nset -eu\n")).toBe(true);
        expect(recipe!.script.trimEnd().endsWith(")")).toBe(true);
        expect(recipe!.script).toContain("--pull");
        expect(recipe!.script).toContain("--build-arg=CACHE_BUST=");
        expect(recipe!.verify).toContain("frappe, lms and payments");
    });

    test("recipes use reviewed HTTPS sources and do not embed credentials", () => {
        for (const recipe of IMAGE_BUILD_RECIPES) {
            expect(recipe.sourceUrl).toMatch(/^https:\/\//);
            expect(recipe.script).not.toMatch(/password|token|secret\s*=\s*[^\s]+/i);
        }
    });
});
