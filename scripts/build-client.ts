/**
 * Build the browser script from `src/client/main.ts` into the committed
 * `public/app.js`. Unminified so the shipped file stays auditable.
 *
 * The committed bundle is produced with the Bun version pinned in CI and the
 * Dockerfile (1.5.0). Bun.build output is not guaranteed byte-identical across
 * Bun versions; `--check` compares exact bytes, so a newer local Bun may report
 * a version-only difference until the pinned version is used.
 *
 *   bun run build:client           write public/app.js
 *   bun run build:client -- --check verify that public/app.js is up to date
 */
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const ENTRY = join(ROOT, "src", "client", "main.ts");
const OUTPUT = join(ROOT, "public", "app.js");
const CHECK = process.argv.includes("--check");

const result = await Bun.build({
    entrypoints: [ENTRY],
    target: "browser",
    format: "iife",
    banner: '"use strict";\n/* Compose Panel browser script. Generated from src/client/main.ts by `bun run build:client`; do not edit directly. */',
    minify: false,
    sourcemap: "none",
});

if (!result.success) {
    for (const log of result.logs) console.error(log);
    process.exit(1);
}

const artifact = result.outputs.find((output) => output.path.endsWith(".js"));
if (!artifact) {
    console.error("The client build produced no JavaScript artifact.");
    process.exit(1);
}

const built = await artifact.text();
if (CHECK) {
    const current = await Bun.file(OUTPUT)
        .text()
        .catch(() => null);
    if (current !== built) {
        console.error(
            `public/app.js is out of date for Bun ${Bun.version}. The committed bundle is built with the CI Bun version; run \`bun run build:client\` with that version and commit the result.`,
        );
        process.exit(1);
    }
    console.log("public/app.js is up to date.");
} else {
    await Bun.write(OUTPUT, built);
    console.log("Built public/app.js from src/client/main.ts.");
}
