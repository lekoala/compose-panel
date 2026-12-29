import { describe, expect, test } from "bun:test";
import { parseServiceDeployFacts } from "../src/compose-provider.ts";
import {
    composeDeclaresEnvFile,
    composeDeclaresExternalComposition,
    isDigestEnvKey,
    isImageDigest,
    isImageRepository,
    projectDigestDeployLabels,
    promoteEnvDigest,
    readEnvValue,
    resolveDigestDeployTarget,
    promotionConfigurationFingerprint,
    verifyEffectivePromotion,
    verifyPromotionScope,
    verifyResolvedDigestImage,
    type ServiceDeployFact,
} from "../src/digest-deploy.ts";

const DIGEST_A = `sha256:${"a".repeat(64)}`;
const DIGEST_B = `sha256:${"b".repeat(64)}`;

function fact(overrides: Partial<ServiceDeployFact> = {}): ServiceDeployFact {
    return {
        image: `ghcr.io/acme/app@${DIGEST_A}`,
        build: false,
        labels: { enabled: "true", repository: "ghcr.io/acme/app", digestEnv: "APP_DIGEST" },
        ...overrides,
    };
}

test("composeDeclaresEnvFile detects a declaration without matching comments", () => {
    expect(composeDeclaresEnvFile("services:\n  app:\n    env_file: .env\n")).toBe(true);
    expect(composeDeclaresEnvFile("services:\n  app: { env_file: .env, image: app }\n")).toBe(true);
    expect(composeDeclaresEnvFile("services:\n  app:\n    # env_file: .env\n    image: app\n")).toBe(false);
});

test("composeDeclaresExternalComposition detects include and extends without matching comments", () => {
    expect(composeDeclaresExternalComposition("include:\n  - base.yaml\nservices: {}\n")).toBe(true);
    expect(composeDeclaresExternalComposition("services:\n  app:\n    extends: base\n")).toBe(true);
    expect(composeDeclaresExternalComposition("services:\n  app:\n    # extends: base\n    image: app\n")).toBe(false);
});

describe("digest deployment declaration", () => {
    test("projects only the three panel.deploy labels", () => {
        expect(
            projectDigestDeployLabels({
                "panel.deploy.enabled": "true",
                "panel.deploy.repository": "ghcr.io/acme/app",
                "panel.deploy.digest-env": "APP_DIGEST",
                "panel.rollout.enabled": "true",
                other: "ignored",
            }),
        ).toEqual({ enabled: "true", repository: "ghcr.io/acme/app", digestEnv: "APP_DIGEST" });
        expect(projectDigestDeployLabels({ "panel.deploy.enabled": 1 })).toEqual({});
        expect(projectDigestDeployLabels(null)).toEqual({});
    });

    test("validates repositories without tag or digest and strict digests", () => {
        for (const repository of [
            "nginx",
            "acme/app",
            "ghcr.io/acme/app",
            "localhost:5000/acme/app",
            "registry:5000/app",
            "registry.example.com:8443/team/app",
        ]) {
            expect(isImageRepository(repository)).toBe(true);
        }
        for (const repository of [
            "",
            "ghcr.io/acme/app:latest",
            "ghcr.io/acme/app@sha256:" + "a".repeat(64),
            "Ghcr.io/acme/app",
            "ghcr.io/acme//app",
            "ghcr.io/acme/app/",
            "/acme/app",
            "ghcr.io:99999/acme/app",
            "ghcr.io:0/acme/app",
            "acme/app:tag",
            "with space",
            "app:123",
            "app:2026",
            "app:80",
            "registry:5000",
            "registry:5000/",
            "registry:5000//app",
            "registry:5000/app:tag",
            "registry..example/app",
            ".registry/app",
            "registry./app",
        ]) {
            expect(isImageRepository(repository)).toBe(false);
        }
        expect(isImageDigest(DIGEST_A)).toBe(true);
        expect(isImageDigest("sha256:" + "A".repeat(64))).toBe(false);
        expect(isImageDigest("sha256:" + "a".repeat(63))).toBe(false);
        expect(isImageDigest("latest")).toBe(false);
        expect(isImageDigest("ghcr.io/acme/app@" + DIGEST_A)).toBe(false);
        expect(isDigestEnvKey("APP_DIGEST")).toBe(true);
        expect(isDigestEnvKey("app_digest")).toBe(false);
        expect(isDigestEnvKey("1APP")).toBe(false);
        expect(isDigestEnvKey("APP-DIGEST")).toBe(false);
    });

    test("absent enabled means disabled; a typo is invalid rather than silently off", () => {
        expect(resolveDigestDeployTarget("app", fact({ labels: {} }))).toEqual({ kind: "disabled" });
        for (const enabled of ["false", "yes", "TRUE", ""]) {
            const result = resolveDigestDeployTarget("app", fact({ labels: { ...fact().labels, enabled } }));
            expect(result.kind).toBe("invalid");
        }
    });

    test("resolves a complete declaration and its current digest", () => {
        const result = resolveDigestDeployTarget("app", fact());
        expect(result).toEqual({
            kind: "ok",
            declaration: {
                service: "app",
                repository: "ghcr.io/acme/app",
                digestEnv: "APP_DIGEST",
                currentDigest: DIGEST_A,
            },
        });
    });

    test("refuses build services, missing labels, wrong repository and tagged or malformed images", () => {
        const invalid = [
            fact({ build: true }),
            fact({ labels: { enabled: "true", repository: "ghcr.io/acme/app" } }),
            fact({ labels: { enabled: "true", digestEnv: "APP_DIGEST" } }),
            fact({ labels: { enabled: "true", repository: "ghcr.io/acme/app:tag", digestEnv: "APP_DIGEST" } }),
            fact({ labels: { enabled: "true", repository: "ghcr.io/acme/app", digestEnv: "app_digest" } }),
            fact({ image: null }),
            fact({ image: `ghcr.io/other/app@${DIGEST_A}` }),
            fact({ image: "ghcr.io/acme/app:latest" }),
            fact({ image: `ghcr.io/acme/app@sha256:${"a".repeat(63)}` }),
        ];
        for (const entry of invalid) {
            expect(resolveDigestDeployTarget("app", entry).kind).toBe("invalid");
        }
    });

    test("verifies the effective image is exactly repository@digest", () => {
        expect(verifyResolvedDigestImage(`ghcr.io/acme/app@${DIGEST_B}`, "ghcr.io/acme/app", DIGEST_B)).toBe(true);
        expect(verifyResolvedDigestImage(`ghcr.io/acme/app@${DIGEST_A}`, "ghcr.io/acme/app", DIGEST_B)).toBe(false);
        expect(verifyResolvedDigestImage("ghcr.io/acme/app:latest", "ghcr.io/acme/app", DIGEST_B)).toBe(false);
        expect(verifyResolvedDigestImage(null, "ghcr.io/acme/app", DIGEST_B)).toBe(false);
    });

    test("a promotion changing another service's effective configuration is refused", () => {
        // app and worker share APP_DIGEST: promoting app changes worker too.
        const before = new Map([
            ["app", "hash-app-a"],
            ["worker", "hash-worker-a"],
            ["db", "hash-db"],
        ]);
        const shared = new Map([
            ["app", "hash-app-b"],
            ["worker", "hash-worker-b"],
            ["db", "hash-db"],
        ]);
        expect(verifyPromotionScope(before, shared, "app")).toEqual({
            ok: false,
            reason: "Changing this variable also changes the effective configuration of: worker. A single-service promotion must not affect another service.",
        });
        // Only the target changes.
        const targetOnly = new Map([
            ["app", "hash-app-b"],
            ["worker", "hash-worker-a"],
            ["db", "hash-db"],
        ]);
        expect(verifyPromotionScope(before, targetOnly, "app")).toEqual({ ok: true });
        // Added or removed services are changes outside the target too.
        expect(verifyPromotionScope(before, new Map([...targetOnly, ["sidecar", "new"]]), "app").ok).toBe(false);
        expect(
            verifyPromotionScope(
                before,
                new Map([
                    ["app", "hash-app-b"],
                    ["worker", "hash-worker-a"],
                ]),
                "app",
            ).ok,
        ).toBe(false);
        // The target must exist on both sides.
        expect(verifyPromotionScope(before, targetOnly, "missing").ok).toBe(false);
    });
});

describe("digest promotion in .env", () => {
    test("reads unquoted, quoted, exported and commented values", () => {
        expect(readEnvValue("", "APP_DIGEST")).toEqual({ ok: true, value: null });
        expect(readEnvValue(`APP_DIGEST=${DIGEST_A}\n`, "APP_DIGEST")).toEqual({ ok: true, value: DIGEST_A });
        expect(readEnvValue(`APP_DIGEST="${DIGEST_A}"\n`, "APP_DIGEST")).toEqual({ ok: true, value: DIGEST_A });
        expect(readEnvValue(`APP_DIGEST='${DIGEST_A}'\n`, "APP_DIGEST")).toEqual({ ok: true, value: DIGEST_A });
        expect(readEnvValue(`export APP_DIGEST = ${DIGEST_A} # deployed\n`, "APP_DIGEST")).toEqual({ ok: true, value: DIGEST_A });
        expect(readEnvValue(`# APP_DIGEST=${DIGEST_A}\nOTHER=1\n`, "APP_DIGEST")).toEqual({ ok: true, value: null });
    });

    test("refuses a duplicate definition instead of guessing which one Compose uses", () => {
        const source = `APP_DIGEST=${DIGEST_A}\nAPP_DIGEST=${DIGEST_B}\n`;
        expect(readEnvValue(source, "APP_DIGEST").ok).toBe(false);
        expect(promoteEnvDigest(source, "APP_DIGEST", DIGEST_B).ok).toBe(false);
    });

    test("replaces a value while keeping comments, export, quotes and line endings", () => {
        const source = `# app settings\r\nOTHER=keep\r\nexport APP_DIGEST="${DIGEST_A}" # pinned\r\nLAST=yes\r\n`;
        const promoted = promoteEnvDigest(source, "APP_DIGEST", DIGEST_B);
        expect(promoted).toEqual({
            ok: true,
            source: `# app settings\r\nOTHER=keep\r\nexport APP_DIGEST="${DIGEST_B}" # pinned\r\nLAST=yes\r\n`,
            previous: DIGEST_A,
            changed: true,
        });
        const unquoted = promoteEnvDigest(`APP_DIGEST=${DIGEST_A} # note\n`, "APP_DIGEST", DIGEST_B);
        expect(unquoted.ok && unquoted.source).toBe(`APP_DIGEST=${DIGEST_B} # note\n`);
        const single = promoteEnvDigest(`APP_DIGEST='${DIGEST_A}'\n`, "APP_DIGEST", DIGEST_B);
        expect(single.ok && single.source).toBe(`APP_DIGEST='${DIGEST_B}'\n`);
    });

    test("an unchanged digest is a no-op and a missing variable is appended", () => {
        const same = promoteEnvDigest(`APP_DIGEST=${DIGEST_A}\n`, "APP_DIGEST", DIGEST_A);
        expect(same).toEqual({ ok: true, source: `APP_DIGEST=${DIGEST_A}\n`, previous: DIGEST_A, changed: false });
        expect(promoteEnvDigest("OTHER=1\n", "APP_DIGEST", DIGEST_B)).toEqual({
            ok: true,
            source: `OTHER=1\nAPP_DIGEST=${DIGEST_B}\n`,
            previous: null,
            changed: true,
        });
        expect(promoteEnvDigest("OTHER=1", "APP_DIGEST", DIGEST_B)).toEqual({
            ok: true,
            source: `OTHER=1\nAPP_DIGEST=${DIGEST_B}\n`,
            previous: null,
            changed: true,
        });
        expect(promoteEnvDigest("", "APP_DIGEST", DIGEST_B)).toEqual({
            ok: true,
            source: `APP_DIGEST=${DIGEST_B}\n`,
            previous: null,
            changed: true,
        });
    });

    test("refuses a malformed digest, key or unterminated existing quote", () => {
        expect(promoteEnvDigest("", "APP_DIGEST", "latest").ok).toBe(false);
        expect(promoteEnvDigest("", "app_digest", DIGEST_B).ok).toBe(false);
        expect(promoteEnvDigest(`APP_DIGEST="${DIGEST_A}\n`, "APP_DIGEST", DIGEST_B).ok).toBe(false);
        expect(promoteEnvDigest("TEXT='unterminated\n", "APP_DIGEST", DIGEST_B).ok).toBe(false);
        expect(promoteEnvDigest("TEXT='unterminated\n", "APP_DIGEST", DIGEST_B)).toEqual({
            ok: false,
            reason: "The .env file has an unterminated quoted value.",
        });
    });

    test("never treats a line inside a multiline quoted value as a real variable", () => {
        const source = `TEXT='a\nAPP_DIGEST=inside\nb'\n`;
        expect(readEnvValue(source, "APP_DIGEST")).toEqual({ ok: true, value: null });
        expect(promoteEnvDigest(source, "APP_DIGEST", DIGEST_B)).toEqual({
            ok: true,
            source: `${source}APP_DIGEST=${DIGEST_B}\n`,
            previous: null,
            changed: true,
        });
        const withReal = `${source}APP_DIGEST=${DIGEST_A}\n`;
        const promoted = promoteEnvDigest(withReal, "APP_DIGEST", DIGEST_B);
        expect(promoted).toEqual({
            ok: true,
            source: `${source}APP_DIGEST=${DIGEST_B}\n`,
            previous: DIGEST_A,
            changed: true,
        });
        expect(readEnvValue(withReal, "APP_DIGEST")).toEqual({ ok: true, value: DIGEST_A });
    });

    test("refuses to rewrite a multiline existing value but reads an unrelated one", () => {
        const source = `APP_DIGEST='a\nb'\n`;
        expect(readEnvValue(source, "APP_DIGEST")).toEqual({ ok: true, value: "a\nb" });
        expect(promoteEnvDigest(source, "APP_DIGEST", DIGEST_B).ok).toBe(false);
        const unrelated = `TEXT="line one\nline two"\nAPP_DIGEST=${DIGEST_A}\n`;
        const promoted = promoteEnvDigest(unrelated, "APP_DIGEST", DIGEST_B);
        expect(promoted.ok && promoted.source).toBe(`TEXT="line one\nline two"\nAPP_DIGEST=${DIGEST_B}\n`);
    });

    test("handles escaped apostrophes, colon separators and bracket keys without corrupting quoted blocks", () => {
        for (const source of [
            `TEXT='it\\'s\nAPP_DIGEST=inside\nend'\n`,
            `TEXT: 'start\nAPP_DIGEST=inside\nend'\n`,
            `FOO.BAR[1]="a\nAPP_DIGEST=inside\nb"\n`,
        ]) {
            expect(readEnvValue(source, "APP_DIGEST")).toEqual({ ok: true, value: null });
            expect(promoteEnvDigest(source, "APP_DIGEST", DIGEST_B)).toEqual({
                ok: true,
                source: `${source}APP_DIGEST=${DIGEST_B}\n`,
                previous: null,
                changed: true,
            });
        }
    });

    test("replaces a colon-separated declaration and refuses a bare inherited one", () => {
        expect(readEnvValue("APP_DIGEST: old\n", "APP_DIGEST")).toEqual({ ok: true, value: "old" });
        expect(promoteEnvDigest(`APP_DIGEST: ${DIGEST_A}\n`, "APP_DIGEST", DIGEST_B)).toEqual({
            ok: true,
            source: `APP_DIGEST: ${DIGEST_B}\n`,
            previous: DIGEST_A,
            changed: true,
        });
        expect(readEnvValue("APP_DIGEST\n", "APP_DIGEST").ok).toBe(false);
        expect(promoteEnvDigest("APP_DIGEST\n", "APP_DIGEST", DIGEST_B).ok).toBe(false);
    });

    test("refuses content after a quoted value that Compose could parse as another statement", () => {
        expect(promoteEnvDigest(`TEXT='x' APP_DIGEST=${DIGEST_A}\n`, "APP_DIGEST", DIGEST_B).ok).toBe(false);
        expect(promoteEnvDigest(`TEXT='x' # comment\n`, "APP_DIGEST", DIGEST_B)).toEqual({
            ok: true,
            source: `TEXT='x' # comment\nAPP_DIGEST=${DIGEST_B}\n`,
            previous: null,
            changed: true,
        });
    });

    test("preserves mixed line endings and trailing spaces byte for byte outside the value", () => {
        const source = `A=1\r\nAPP_DIGEST=${DIGEST_A}   \r\nB=2\nC=3`;
        const promoted = promoteEnvDigest(source, "APP_DIGEST", DIGEST_B);
        expect(promoted).toEqual({
            ok: true,
            source: `A=1\r\nAPP_DIGEST=${DIGEST_B}   \r\nB=2\nC=3`,
            previous: DIGEST_A,
            changed: true,
        });
        const commented = promoteEnvDigest(`APP_DIGEST=${DIGEST_A} \t # keep  \n`, "APP_DIGEST", DIGEST_B);
        expect(commented.ok && commented.source).toBe(`APP_DIGEST=${DIGEST_B} \t # keep  \n`);
    });
    test("an explicit platform is refused by the first deployment slice", () => {
        expect(resolveDigestDeployTarget("app", fact({ platform: "linux/arm64" }))).toEqual({
            kind: "invalid",
            reason: "A service with an explicit platform is not supported by digest deployment yet.",
        });
    });

    test("several declared replicas are refused by the first deployment slice", () => {
        expect(resolveDigestDeployTarget("app", fact({ replicas: [2] }))).toEqual({
            kind: "invalid",
            reason: "A service with several replicas is not supported by digest deployment yet.",
        });
        expect(resolveDigestDeployTarget("app", fact({ replicas: [Number.NaN] })).kind).toBe("invalid");
        expect(resolveDigestDeployTarget("app", fact({ replicas: [1] })).kind).toBe("ok");
    });
});

describe("effective promotion verification", () => {
    const before = {
        name: "demo",
        services: {
            app: { image: `ghcr.io/acme/app@${DIGEST_A}`, environment: { A: "1" } },
            db: { image: "postgres:16", environment: { B: "2" } },
        },
        networks: { default: { name: "demo_default" } },
    };
    const promote = (value: unknown) => verifyEffectivePromotion(before, value, "app", "ghcr.io/acme/app", DIGEST_B, "APP_DIGEST");

    test("accepts a candidate that changes only the selected image", () => {
        const after = JSON.parse(JSON.stringify(before));
        after.services.app.image = `ghcr.io/acme/app@${DIGEST_B}`;
        expect(promote(after)).toEqual({ ok: true });
    });

    test("refuses added services, other-service changes, target non-image changes and top-level changes", () => {
        const added = JSON.parse(JSON.stringify(before));
        added.services.app.image = `ghcr.io/acme/app@${DIGEST_B}`;
        added.services.extra = { image: "alpine" };
        expect(promote(added).ok).toBe(false);

        const other = JSON.parse(JSON.stringify(before));
        other.services.app.image = `ghcr.io/acme/app@${DIGEST_B}`;
        other.services.db.environment.B = DIGEST_B;
        expect(promote(other).ok).toBe(false);

        const target = JSON.parse(JSON.stringify(before));
        target.services.app.image = `ghcr.io/acme/app@${DIGEST_B}`;
        target.services.app.environment.A = "changed";
        expect(promote(target).ok).toBe(false);

        const top = JSON.parse(JSON.stringify(before));
        top.services.app.image = `ghcr.io/acme/app@${DIGEST_B}`;
        top.networks.default.name = "changed";
        expect(promote(top).ok).toBe(false);
    });

    test("refuses an environment-backed config or secret using the digest variable", () => {
        for (const section of ["configs", "secrets"] as const) {
            const fixture = JSON.parse(JSON.stringify(before));
            fixture[section] = { mounted: { environment: "APP_DIGEST" } };
            const after = JSON.parse(JSON.stringify(fixture));
            after.services.app.image = `ghcr.io/acme/app@${DIGEST_B}`;
            expect(promote(after).ok).toBe(false);
        }
    });

    test("refuses file-backed or external configs and secrets whose contents escape the effective fingerprint", () => {
        for (const section of ["configs", "secrets"] as const) {
            for (const resource of [{ file: "./mounted.txt" }, { external: true }]) {
                const fixture = JSON.parse(JSON.stringify(before));
                fixture[section] = { mounted: resource };
                const after = JSON.parse(JSON.stringify(fixture));
                after.services.app.image = `ghcr.io/acme/app@${DIGEST_B}`;
                expect(promote(after).ok).toBe(false);
            }
        }
    });

    test("refuses when the variable does not resolve the target image exactly", () => {
        const after = JSON.parse(JSON.stringify(before));
        after.services.app.image = `ghcr.io/acme/other@${DIGEST_B}`;
        expect(promote(after).ok).toBe(false);
    });
});

describe("provider deploy facts projection", () => {
    test("keeps image, build and panel.deploy labels only", () => {
        const stdout = JSON.stringify({
            services: {
                app: {
                    image: `ghcr.io/acme/app@${DIGEST_A}`,
                    build: { context: "." },
                    labels: {
                        "panel.deploy.enabled": "true",
                        "panel.deploy.repository": "ghcr.io/acme/app",
                        "panel.deploy.digest-env": "APP_DIGEST",
                        "panel.rollout.enabled": "true",
                        secret: "never",
                    },
                    environment: { SECRET: "never" },
                },
            },
        });
        expect(parseServiceDeployFacts(stdout)).toEqual(
            new Map([
                [
                    "app",
                    {
                        image: `ghcr.io/acme/app@${DIGEST_A}`,
                        build: true,
                        labels: { enabled: "true", repository: "ghcr.io/acme/app", digestEnv: "APP_DIGEST" },
                        platform: null,
                        healthcheck: false,
                        replicas: [],
                    },
                ],
            ]),
        );
    });

    test("projects an explicit platform and only an enabled healthcheck test", () => {
        const stdout = JSON.stringify({
            services: {
                app: {
                    image: `ghcr.io/acme/app@${DIGEST_A}`,
                    platform: "linux/amd64",
                    healthcheck: { test: ["CMD-SHELL", "true"] },
                },
                none: { image: "alpine", healthcheck: { test: ["NONE"] } },
            },
        });
        const facts = parseServiceDeployFacts(stdout);
        expect(facts?.get("app")?.platform).toBe("linux/amd64");
        expect(facts?.get("app")?.healthcheck).toBe(true);
        expect(facts?.get("none")?.healthcheck).toBe(false);
    });

    test("refuses a malformed effective configuration", () => {
        for (const stdout of [
            "not-json",
            "{}",
            JSON.stringify({ services: [] }),
            JSON.stringify({ services: { "bad name": {} } }),
            JSON.stringify({ services: { app: { image: 12 } } }),
        ]) {
            expect(parseServiceDeployFacts(stdout)).toBeNull();
        }
    });
});

describe("promotion configuration fingerprint", () => {
    const config = {
        name: "demo",
        services: {
            app: { image: `ghcr.io/acme/app@${DIGEST_A}`, environment: { PUBLIC: "one" } },
            sidecar: { image: "redis:7" },
        },
        volumes: { data: {} },
    };

    test("is stable across object key order and ignores only the selected image", () => {
        const reordered = {
            volumes: { data: {} },
            services: {
                sidecar: { image: "redis:7" },
                app: { environment: { PUBLIC: "one" }, image: `ghcr.io/acme/app@${DIGEST_B}` },
            },
            name: "demo",
        };
        expect(promotionConfigurationFingerprint(config, "app")).toMatch(/^[0-9a-f]{64}$/);
        expect(promotionConfigurationFingerprint(reordered, "app")).toBe(promotionConfigurationFingerprint(config, "app"));
    });

    test("changes when any other effective configuration value changes", () => {
        const changed = JSON.parse(JSON.stringify(config));
        changed.services.sidecar.image = "redis:8";
        expect(promotionConfigurationFingerprint(changed, "app")).not.toBe(promotionConfigurationFingerprint(config, "app"));
        expect(promotionConfigurationFingerprint(config, "missing")).toBeNull();
    });
});
