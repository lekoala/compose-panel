import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
    parseDigestDeployState,
    readDigestDeployProtectedImageIds,
    readDigestDeployState,
    writeDigestDeployState,
    type DigestDeployState,
} from "../src/digest-deploy-state.ts";

const DIGEST_A = `sha256:${"a".repeat(64)}`;
const DIGEST_B = `sha256:${"b".repeat(64)}`;
const IMAGE_A = `sha256:${"1".repeat(64)}`;

function state(overrides: Partial<DigestDeployState> = {}): DigestDeployState {
    return {
        version: 1,
        stack: "demo",
        service: "app",
        project: "demo-proj",
        repository: "ghcr.io/acme/app",
        requestedDigest: DIGEST_B,
        previousDesiredDigest: DIGEST_A,
        recoveryDigest: DIGEST_A,
        recoveryImageId: IMAGE_A,
        targetImageId: null,
        phase: "verify",
        outcome: "deployed",
        updatedAt: "2026-01-01T00:00:00.000Z",
        ...overrides,
    };
}

describe("digest deployment state records", () => {
    test("round-trips one bounded record and protects its recovery image ID", async () => {
        const root = await mkdtemp(join(tmpdir(), "cp-digest-state-"));
        try {
            await writeDigestDeployState(root, state());
            const read = await readDigestDeployState(root, "demo", "app");
            expect(read.kind).toBe("ok");
            if (read.kind === "ok") expect(read.state).toEqual(state());
            const protection = await readDigestDeployProtectedImageIds(root);
            expect(protection.complete).toBe(true);
            expect([...protection.ids]).toEqual([IMAGE_A]);
            const file = await readFile(join(root, ".compose-panel", "digest-deploy", "demo", "app.json"), "utf8");
            expect(file.length).toBeLessThan(4096);
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });

    test("a malformed record blocks deployment reads and makes protection incomplete", async () => {
        const root = await mkdtemp(join(tmpdir(), "cp-digest-state-"));
        try {
            const dir = join(root, ".compose-panel", "digest-deploy", "demo");
            await mkdir(dir, { recursive: true });
            await writeFile(join(dir, "app.json"), '{"version":1,"broken":true}\n', "utf8");
            expect((await readDigestDeployState(root, "demo", "app")).kind).toBe("unreadable");
            expect((await readDigestDeployProtectedImageIds(root)).complete).toBe(false);
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });

    test("strict parsing refuses unknown fields and mismatched recovery halves", () => {
        expect(parseDigestDeployState(JSON.stringify({ ...state(), extra: true }))).toBeNull();
        expect(parseDigestDeployState(JSON.stringify({ ...state(), recoveryDigest: null }))).toBeNull();
        expect(parseDigestDeployState(JSON.stringify({ ...state(), outcome: "intervention" }))).not.toBeNull();
    });
});
