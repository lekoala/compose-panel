import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runDigestDeploy, publishDigestEnvFile, type DigestDeployRunDependencies } from "../src/digest-deploy-run.ts";
import { readDigestDeployState, writeDigestDeployState } from "../src/digest-deploy-state.ts";
import type { CommandResult } from "../src/docker.ts";
import type { ProjectContext } from "../src/status.ts";

const DIGEST_A = `sha256:${"a".repeat(64)}`;
const DIGEST_B = `sha256:${"b".repeat(64)}`;
const IMAGE_A = `sha256:${"1".repeat(64)}`;
const IMAGE_B = `sha256:${"2".repeat(64)}`;
const DIGEST_C = `sha256:${"c".repeat(64)}`;
const IMAGE_C = `sha256:${"3".repeat(64)}`;
const CONTAINER = "c".repeat(64);
const REPO = "ghcr.io/acme/app";

function ok(stdout = ""): CommandResult {
    return { code: 0, stdout, stderr: "", timedOut: false, truncated: false };
}

function imageInspect(id: string, reference?: string): CommandResult {
    return ok(JSON.stringify([{ Id: id, RepoTags: [], RepoDigests: reference ? [reference] : [] }]));
}

function containerInspect(image: string, imageId: string, health: string | null = null): CommandResult {
    return ok(
        JSON.stringify([
            {
                Id: CONTAINER,
                Name: "/demo-app-1",
                Image: imageId,
                Config: { Image: image },
                State: { Status: "running", Running: true, ...(health ? { Health: { Status: health } } : {}) },
                HostConfig: {},
                NetworkSettings: {},
            },
        ]),
    );
}

interface Harness {
    deps: DigestDeployRunDependencies;
    dir: string;
    envPath: string;
    calls: {
        pull: string[];
        recreate: number;
        verifiedCandidate: string | null;
    };
    setTarget(digest: string, imageId: string): void;
    setPullFails(value: boolean): void;
    setSessionActive(value: boolean): void;
}

async function harness(
    options: {
        mutateEnvDuringPull?: boolean;
        mutateComposeDuringPull?: boolean;
        pullFails?: boolean;
        health?: string | null;
        postPublishEdit?: boolean;
        mutateConfigDuringPull?: boolean;
        preloadTarget?: boolean;
    } = {},
): Promise<Harness> {
    const dir = await mkdtemp(join(tmpdir(), "cp-digest-run-"));
    const composePath = join(dir, "compose.yaml");
    const envPath = join(dir, ".env");
    await writeFile(composePath, "services:\n  app:\n    image: ghcr.io/acme/app@${APP_DIGEST}\n", "utf8");
    await writeFile(envPath, `# keep me\nAPP_DIGEST=${DIGEST_A} # current\nUNRELATED='do not touch'\n`, "utf8");
    const context: ProjectContext = {
        kind: "resolved",
        project: "demo",
        composeFile: composePath,
        filename: "compose.yaml",
        cwd: dir,
        envFile: envPath,
    };
    const calls = { pull: [] as string[], recreate: 0, verifiedCandidate: null as string | null };
    let targetDigest = DIGEST_B;
    let targetImageId = IMAGE_B;
    let desiredDigest = DIGEST_A;
    let pullFails = options.pullFails === true;
    let sessionActive = true;
    let configChanged = false;
    let runningImage = `${REPO}@${DIGEST_A}`;
    let runningImageId = IMAGE_A;
    const localImages = new Map([[DIGEST_A, IMAGE_A]]);
    if (options.preloadTarget) localImages.set(DIGEST_B, IMAGE_B);
    const deps: DigestDeployRunDependencies = {
        root: dir,
        stack: "demo",
        service: "app",
        digest: DIGEST_B,
        maxBytes: 1024 * 1024,
        commandTimeoutMs: 1000,
        resolveContext: async () => context,
        provider: {
            serviceDeployFacts: async () =>
                new Map([
                    [
                        "app",
                        {
                            image: `${REPO}@${desiredDigest}`,
                            build: false,
                            labels: { enabled: "true", repository: REPO, digestEnv: "APP_DIGEST" },
                        },
                    ],
                ]),
            verifyDigestPromotion: async (input) => {
                calls.verifiedCandidate = await readFile(input.candidateEnvFile, "utf8");
                return { ok: true, fingerprint: "proof" };
            },
            digestPromotionFingerprint: async () => (configChanged ? "changed" : "proof"),
            pullImageExact: async (input) => {
                calls.pull.push(input.reference);
                if (options.mutateEnvDuringPull) await writeFile(envPath, "APP_DIGEST=sha256:external\n", "utf8");
                if (options.mutateComposeDuringPull) await writeFile(composePath, "# external operator edit\n", "utf8");
                if (options.mutateConfigDuringPull) configChanged = true;
                if (pullFails) return { ...ok(), code: 1, stderr: "pull failed" };
                localImages.set(targetDigest, targetImageId);
                return ok();
            },
            inspectImages: async (refs) => {
                const requested = `${REPO}@${targetDigest}`;
                const localId = refs[0] === requested ? localImages.get(targetDigest) : undefined;
                if (localId) return imageInspect(localId, requested);
                if (refs[0] === runningImageId) return imageInspect(runningImageId);
                if (refs[0] === IMAGE_A) return imageInspect(IMAGE_A);
                return { code: 1, stdout: "", stderr: "no such image", timedOut: false, truncated: false };
            },
            runningContainerIds: async () => [CONTAINER],
            recreateService: async () => {
                calls.recreate += 1;
                desiredDigest = targetDigest;
                localImages.set(targetDigest, targetImageId);
                runningImage = `${REPO}@${targetDigest}`;
                runningImageId = targetImageId;
                return ok();
            },
        },
        inspector: {
            inspect: async () => containerInspect(runningImage, runningImageId, options.health ?? null),
        },
        onOutput: () => {},
        isSessionActive: () => sessionActive,
    };
    if (options.postPublishEdit) {
        deps.publishEnv = async (input) => {
            const result = await publishDigestEnvFile(input);
            await writeFile(envPath, "APP_DIGEST=sha256:external\n", "utf8");
            return result;
        };
    }
    return {
        deps,
        dir,
        envPath,
        calls,
        setTarget: (digest, imageId) => {
            targetDigest = digest;
            targetImageId = imageId;
        },
        setPullFails: (value) => {
            pullFails = value;
        },
        setSessionActive: (value) => {
            sessionActive = value;
        },
    };
}

describe("manual digest deployment phase machine", () => {
    test("publishes only the digest line, recreates one service and records the new recovery point", async () => {
        const h = await harness();
        try {
            const outcome = await runDigestDeploy(h.deps);
            expect("code" in outcome && outcome.code).toBe(0);
            expect(h.calls.pull).toEqual([`${REPO}@${DIGEST_B}`]);
            expect(h.calls.recreate).toBe(1);
            expect(h.calls.verifiedCandidate).toContain(`APP_DIGEST=${DIGEST_B} # current`);
            expect(await readFile(h.envPath, "utf8")).toBe(`# keep me\nAPP_DIGEST=${DIGEST_B} # current\nUNRELATED='do not touch'\n`);
            const state = await readDigestDeployState(h.dir, "demo", "app");
            expect(state.kind).toBe("ok");
            if (state.kind === "ok") {
                expect(state.state.outcome).toBe("deployed");
                expect(state.state.recoveryDigest).toBe(DIGEST_A);
                expect(state.state.recoveryImageId).toBe(IMAGE_A);
                expect(state.state.targetImageId).toBe(IMAGE_B);
                expect(state.state.previousDesiredDigest).toBe(DIGEST_A);
            }
        } finally {
            await rm(h.dir, { recursive: true, force: true });
        }
    });

    test("a later verified runtime becomes recovery while a first success preserves its predecessor", async () => {
        const h = await harness();
        try {
            const first = await runDigestDeploy(h.deps);
            expect("code" in first && first.code).toBe(0);
            let state = await readDigestDeployState(h.dir, "demo", "app");
            expect(state.kind).toBe("ok");
            if (state.kind === "ok") {
                expect(state.state.recoveryDigest).toBe(DIGEST_A);
                expect(state.state.recoveryImageId).toBe(IMAGE_A);
            }

            h.setTarget(DIGEST_C, IMAGE_C);
            h.deps.digest = DIGEST_C;
            const second = await runDigestDeploy(h.deps);
            expect("code" in second && second.code).toBe(0);
            state = await readDigestDeployState(h.dir, "demo", "app");
            expect(state.kind).toBe("ok");
            if (state.kind === "ok") {
                expect(state.state.requestedDigest).toBe(DIGEST_C);
                expect(state.state.previousDesiredDigest).toBe(DIGEST_B);
                expect(state.state.recoveryDigest).toBe(DIGEST_B);
                expect(state.state.recoveryImageId).toBe(IMAGE_B);
            }
        } finally {
            await rm(h.dir, { recursive: true, force: true });
        }
    });

    test("a locally cached non-recovery artifact still requires the exact pull", async () => {
        const h = await harness({ preloadTarget: true });
        try {
            const outcome = await runDigestDeploy(h.deps);
            expect("code" in outcome && outcome.code).toBe(0);
            expect(h.calls.pull).toEqual([`${REPO}@${DIGEST_B}`]);
        } finally {
            await rm(h.dir, { recursive: true, force: true });
        }
    });

    test("a rollback can use the exact protected local image when the registry no longer serves it", async () => {
        const h = await harness();
        try {
            const first = await runDigestDeploy(h.deps);
            expect("code" in first && first.code).toBe(0);
            h.setTarget(DIGEST_A, IMAGE_A);
            h.deps.digest = DIGEST_A;
            h.setPullFails(true);
            const pullsBefore = h.calls.pull.length;
            const rollback = await runDigestDeploy(h.deps);
            expect("code" in rollback && rollback.code).toBe(0);
            expect(h.calls.pull).toHaveLength(pullsBefore);
            expect(h.calls.recreate).toBe(2);
            const state = await readDigestDeployState(h.dir, "demo", "app");
            expect(state.kind).toBe("ok");
            if (state.kind === "ok") {
                expect(state.state.requestedDigest).toBe(DIGEST_A);
                expect(state.state.recoveryDigest).toBe(DIGEST_B);
                expect(state.state.recoveryImageId).toBe(IMAGE_B);
            }
        } finally {
            await rm(h.dir, { recursive: true, force: true });
        }
    });

    test("redeploying the same verified digest keeps the previous recovery point", async () => {
        const h = await harness();
        try {
            const first = await runDigestDeploy(h.deps);
            expect("code" in first && first.code).toBe(0);
            const second = await runDigestDeploy(h.deps);
            expect("code" in second && second.code).toBe(0);
            const state = await readDigestDeployState(h.dir, "demo", "app");
            expect(state.kind).toBe("ok");
            if (state.kind === "ok") {
                expect(state.state.requestedDigest).toBe(DIGEST_B);
                expect(state.state.recoveryDigest).toBe(DIGEST_A);
                expect(state.state.recoveryImageId).toBe(IMAGE_A);
            }
        } finally {
            await rm(h.dir, { recursive: true, force: true });
        }
    });

    test("a successful publication applies the configured backup retention", async () => {
        const h = await harness();
        try {
            h.deps.backupRetain = 2;
            const backups = join(h.dir, ".compose-panel", "backups", "demo");
            await mkdir(backups, { recursive: true });
            for (const stamp of ["2020-01-01T00-00-00-000Z", "2020-01-02T00-00-00-000Z", "2020-01-03T00-00-00-000Z"]) {
                await writeFile(join(backups, `.env.${stamp}.0123456789abcdef01`), "old", "utf8");
            }
            const outcome = await runDigestDeploy(h.deps);
            expect("code" in outcome && outcome.code).toBe(0);
            expect((await readdir(backups)).filter((name) => name.startsWith(".env."))).toHaveLength(2);
        } finally {
            await rm(h.dir, { recursive: true, force: true });
        }
    });

    test("a session ending during final preparation stops before publishing .env", async () => {
        const h = await harness();
        try {
            const resolveContext = h.deps.resolveContext;
            let resolutions = 0;
            h.deps.resolveContext = async () => {
                const context = await resolveContext();
                resolutions += 1;
                if (resolutions === 2) h.setSessionActive(false);
                return context;
            };
            const outcome = await runDigestDeploy(h.deps);
            expect("code" in outcome && outcome.code).not.toBe(0);
            expect(await readFile(h.envPath, "utf8")).toContain(`APP_DIGEST=${DIGEST_A}`);
            expect(h.calls.recreate).toBe(0);
        } finally {
            await rm(h.dir, { recursive: true, force: true });
        }
    });

    test("an env_file declaration is refused before any pull because its future content is unverifiable", async () => {
        const h = await harness();
        try {
            await writeFile(
                join(h.dir, "compose.yaml"),
                "services:\n  app:\n    image: ghcr.io/acme/app@${APP_DIGEST}\n    env_file: .env\n",
                "utf8",
            );
            const outcome = await runDigestDeploy(h.deps);
            expect("refused" in outcome).toBe(true);
            expect(h.calls.pull).toEqual([]);
            expect(h.calls.recreate).toBe(0);
        } finally {
            await rm(h.dir, { recursive: true, force: true });
        }
    });

    test("an include or extends declaration is refused before any pull", async () => {
        const h = await harness();
        try {
            await writeFile(
                join(h.dir, "compose.yaml"),
                "services:\n  app:\n    image: ghcr.io/acme/app@${APP_DIGEST}\n    extends: base\n",
                "utf8",
            );
            const outcome = await runDigestDeploy(h.deps);
            expect("refused" in outcome).toBe(true);
            expect(h.calls.pull).toEqual([]);
            expect(h.calls.recreate).toBe(0);
        } finally {
            await rm(h.dir, { recursive: true, force: true });
        }
    });

    test("a pull failure leaves desired state unchanged and starts no activation record", async () => {
        const h = await harness({ pullFails: true });
        try {
            const outcome = await runDigestDeploy(h.deps);
            expect("code" in outcome && outcome.code).not.toBe(0);
            expect(h.calls.recreate).toBe(0);
            expect(await readFile(h.envPath, "utf8")).toContain(`APP_DIGEST=${DIGEST_A}`);
            expect((await readDigestDeployState(h.dir, "demo", "app")).kind).toBe("none");
        } finally {
            await rm(h.dir, { recursive: true, force: true });
        }
    });

    test("an external Compose edit during the pull is never overwritten", async () => {
        const h = await harness({ mutateComposeDuringPull: true });
        try {
            const outcome = await runDigestDeploy(h.deps);
            expect("code" in outcome && outcome.code).not.toBe(0);
            expect(h.calls.recreate).toBe(0);
            expect(await readFile(join(h.dir, "compose.yaml"), "utf8")).toBe("# external operator edit\n");
            expect(await readFile(h.envPath, "utf8")).toContain(`APP_DIGEST=${DIGEST_A}`);
        } finally {
            await rm(h.dir, { recursive: true, force: true });
        }
    });

    test("failed recovery protection leaves .env unchanged and recreates nothing", async () => {
        const h = await harness();
        h.deps.writeState = async () => {
            throw new Error("state write failed");
        };
        try {
            const outcome = await runDigestDeploy(h.deps);
            expect("code" in outcome && outcome.code).not.toBe(0);
            expect(h.calls.recreate).toBe(0);
            expect(await readFile(h.envPath, "utf8")).toContain(`APP_DIGEST=${DIGEST_A}`);
        } finally {
            await rm(h.dir, { recursive: true, force: true });
        }
    });

    test("an external .env edit during the pull is never overwritten", async () => {
        const h = await harness({ mutateEnvDuringPull: true });
        try {
            const outcome = await runDigestDeploy(h.deps);
            expect("code" in outcome && outcome.code).not.toBe(0);
            expect(h.calls.recreate).toBe(0);
            expect(await readFile(h.envPath, "utf8")).toBe("APP_DIGEST=sha256:external\n");
            const state = await readDigestDeployState(h.dir, "demo", "app");
            expect(state.kind).toBe("ok");
            if (state.kind === "ok") {
                expect(state.state.outcome).toBe("failed");
                expect(state.state.recoveryDigest).toBe(DIGEST_A);
                expect(state.state.recoveryImageId).toBe(IMAGE_A);
            }
        } finally {
            await rm(h.dir, { recursive: true, force: true });
        }
    });

    test("an external edit after publication stops before recreation as intervention", async () => {
        const h = await harness({ postPublishEdit: true });
        try {
            const outcome = await runDigestDeploy(h.deps);
            expect("intervention" in outcome).toBe(true);
            expect(h.calls.recreate).toBe(0);
            const state = await readDigestDeployState(h.dir, "demo", "app");
            expect(state.kind).toBe("ok");
            if (state.kind === "ok") {
                expect(state.state.outcome).toBe("intervention");
                expect(state.state.recoveryDigest).toBe(DIGEST_A);
            }
        } finally {
            await rm(h.dir, { recursive: true, force: true });
        }
    });

    test("a failed post-activation state write is surfaced in the operation output", async () => {
        const h = await harness({ postPublishEdit: true });
        try {
            let writes = 0;
            h.deps.writeState = async (root, state) => {
                writes += 1;
                if (writes === 1) await writeDigestDeployState(root, state);
                else throw new Error("disk full");
            };
            const output: string[] = [];
            h.deps.onOutput = (chunk) => output.push(chunk);
            const outcome = await runDigestDeploy(h.deps);
            expect("intervention" in outcome).toBe(true);
            expect(output.join("")).toContain("could not record the publish/pending outcome");
            expect(output.join("")).toContain("could not record the recreate/intervention outcome");
        } finally {
            await rm(h.dir, { recursive: true, force: true });
        }
    });

    test("an indirect Compose input change during the pull stops before publication", async () => {
        const h = await harness({ mutateConfigDuringPull: true });
        try {
            const outcome = await runDigestDeploy(h.deps);
            expect("code" in outcome && outcome.code).not.toBe(0);
            expect(h.calls.recreate).toBe(0);
            expect(await readFile(h.envPath, "utf8")).toContain(`APP_DIGEST=${DIGEST_A}`);
            expect((await readDigestDeployState(h.dir, "demo", "app")).kind).toBe("none");
        } finally {
            await rm(h.dir, { recursive: true, force: true });
        }
    });

    test("a healthcheck still starting at the verification deadline is unknown, not unhealthy", async () => {
        const h = await harness({ health: "starting" });
        try {
            let clock = 0;
            h.deps.now = () => clock;
            h.deps.sleep = async (ms) => {
                clock += ms;
            };
            const outcome = await runDigestDeploy(h.deps);
            expect("unknown" in outcome).toBe(true);
            const state = await readDigestDeployState(h.dir, "demo", "app");
            expect(state.kind).toBe("ok");
            if (state.kind === "ok") expect(state.state.outcome).toBe("unknown");
        } finally {
            await rm(h.dir, { recursive: true, force: true });
        }
    });

    test("a passed Docker healthcheck records the healthy outcome", async () => {
        const h = await harness({ health: "healthy" });
        try {
            const outcome = await runDigestDeploy(h.deps);
            expect("code" in outcome && outcome.code).toBe(0);
            const state = await readDigestDeployState(h.dir, "demo", "app");
            expect(state.kind).toBe("ok");
            if (state.kind === "ok") expect(state.state.outcome).toBe("healthy");
        } finally {
            await rm(h.dir, { recursive: true, force: true });
        }
    });
});
