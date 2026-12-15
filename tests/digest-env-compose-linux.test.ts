import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promoteEnvDigest, readEnvValue } from "../src/digest-deploy.ts";

// Differential check against the real Compose `.env` parser. Compose is the
// final authority on interpolation; this proves our scanner does not misread
// a statement boundary or drift from Compose's value interpretation.
// Opt in explicitly, like tests/compose-config-linux.test.ts.
const enabled = process.platform === "linux" && process.env.COMPOSE_PANEL_TEST_COMPOSE_CONFIG === "1";
const TEST_TIMEOUT_MS = 120_000;
const DIGEST_A = `sha256:${"a".repeat(64)}`;
const DIGEST_B = `sha256:${"b".repeat(64)}`;
const UNSET = "__COMPOSE_PANEL_UNSET__";

const COMPOSE = [
    "services:",
    "  app:",
    "    image: busybox:latest",
    "    environment:",
    `      APP_DIGEST: "\${APP_DIGEST:-${UNSET}}"`,
    `      TEXT: "\${TEXT:-${UNSET}}"`,
    "",
].join("\n");

async function composeEnvironment(source: string): Promise<{ appDigest: string; text: string }> {
    const dir = await mkdtemp(join(tmpdir(), "cp-digest-env-"));
    try {
        const envFile = join(dir, ".env");
        const composeFile = join(dir, "compose.yaml");
        await writeFile(envFile, source);
        await writeFile(composeFile, COMPOSE);
        const proc = Bun.spawn(
            ["docker", "compose", "--project-directory", dir, "--env-file", envFile, "-f", composeFile, "config", "--format", "json"],
            {
                env: {
                    PATH: process.env.PATH,
                    HOME: process.env.HOME,
                    DOCKER_HOST: "unix:///nonexistent-cp-test.sock",
                },
                stdout: "pipe",
                stderr: "pipe",
            },
        );
        const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
        if (code !== 0) throw new Error(`docker compose config failed (${code}): ${stderr.trim()}`);
        const config = JSON.parse(stdout) as { services: { app: { environment: Record<string, string> } } };
        const environment = config.services.app.environment;
        return { appDigest: environment.APP_DIGEST ?? UNSET, text: environment.TEXT ?? UNSET };
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
}

test.skipIf(!enabled)(
    "the .env scanner agrees with Compose and a promoted digest resolves to the requested value",
    async () => {
        const cases: { name: string; source: string }[] = [
            { name: "apostrophe escaped in a multiline single-quoted value", source: `TEXT='it\\'s\nAPP_DIGEST=inside\nend'\n` },
            { name: "colon separator", source: "APP_DIGEST: old\n" },
            { name: "colon multiline block", source: `TEXT: 'start\nAPP_DIGEST=inside\nend'\n` },
            { name: "double-quoted value", source: `APP_DIGEST="${DIGEST_A}"\n` },
            { name: "single-quoted value", source: `APP_DIGEST='${DIGEST_A}'\n` },
            { name: "unquoted with inline comment", source: `APP_DIGEST=${DIGEST_A} # keep\n` },
            { name: "unquoted with trailing spaces", source: `APP_DIGEST=${DIGEST_A}   \n` },
            { name: "export prefix", source: `export APP_DIGEST=${DIGEST_A}\n` },
            { name: "escaped apostrophe on a single line", source: `TEXT='a\\'b'\nAPP_DIGEST=${DIGEST_A}\n` },
        ];
        for (const entry of cases) {
            const before = await composeEnvironment(entry.source);
            const parsed = readEnvValue(entry.source, "APP_DIGEST");
            expect(parsed.ok, entry.name).toBe(true);
            expect(parsed.ok ? (parsed.value ?? UNSET) : null, entry.name).toBe(before.appDigest);

            const promoted = promoteEnvDigest(entry.source, "APP_DIGEST", DIGEST_B);
            expect(promoted.ok, entry.name).toBe(true);
            if (!promoted.ok) continue;
            const after = await composeEnvironment(promoted.source);
            expect(after.appDigest, entry.name).toBe(DIGEST_B);
            // Promotion must not alter any other interpolated value.
            expect(after.text, entry.name).toBe(before.text);
        }
    },
    TEST_TIMEOUT_MS,
);
