import { describe, expect, test } from "bun:test";
import { loadConfig } from "../src/config.ts";

const base = { STACKS_DIR: "/stacks", COMPOSE_PANEL_ADMIN_PASSWORD_HASH: "$argon2id$fake" };

describe("loadConfig admin username", () => {
    test("refuses the default 'admin' outside development", () => {
        expect(() => loadConfig({ ...base })).toThrow(/common name/i);
    });

    test("refuses a weak username case-insensitively", () => {
        expect(() => loadConfig({ ...base, COMPOSE_PANEL_ADMIN_USER: "root" })).toThrow();
        expect(() => loadConfig({ ...base, COMPOSE_PANEL_ADMIN_USER: "ADMIN" })).toThrow();
    });

    test("accepts a unique username", () => {
        const config = loadConfig({ ...base, COMPOSE_PANEL_ADMIN_USER: "lekoala" });
        expect(config.adminUser).toBe("lekoala");
        expect(config.devMode).toBe(false);
    });

    test("allows a weak username in development mode", () => {
        const config = loadConfig({ ...base, COMPOSE_PANEL_ADMIN_USER: "admin", COMPOSE_PANEL_DEV: "true" });
        expect(config.adminUser).toBe("admin");
        expect(config.devMode).toBe(true);
    });

    test("defaults the opaque-origin relaxation to false", () => {
        const config = loadConfig({ ...base, COMPOSE_PANEL_ADMIN_USER: "lekoala" });
        expect(config.allowOpaqueOrigin).toBe(false);
        expect(config.devMode).toBe(false);
    });
});

describe("loadConfig audit and login backoff", () => {
    test("defaults the audit log on, daily, with a derived directory", () => {
        const config = loadConfig({ ...base, COMPOSE_PANEL_ADMIN_USER: "lekoala" });
        expect(config.audit.enabled).toBe(true);
        expect(config.audit.dir).toBeNull();
        expect(config.audit.rotation).toBe("day");
        expect(config.audit.retainFiles).toBe(31);
        expect(config.loginRateLimit.backoffMaxMs).toBe(2000);
    });

    test("parses audit overrides", () => {
        const config = loadConfig({
            ...base,
            COMPOSE_PANEL_ADMIN_USER: "lekoala",
            COMPOSE_PANEL_AUDIT_ENABLED: "false",
            COMPOSE_PANEL_AUDIT_DIR: "/var/log/compose-panel",
            COMPOSE_PANEL_AUDIT_ROTATION: "month",
            COMPOSE_PANEL_AUDIT_RETAIN_FILES: "12",
            COMPOSE_PANEL_LOGIN_BACKOFF_MAX_MS: "5000",
        });
        expect(config.audit.enabled).toBe(false);
        expect(config.audit.dir).toBe("/var/log/compose-panel");
        expect(config.audit.rotation).toBe("month");
        expect(config.audit.retainFiles).toBe(12);
        expect(config.loginRateLimit.backoffMaxMs).toBe(5000);
    });

    test("rejects an unknown rotation", () => {
        expect(() => loadConfig({ ...base, COMPOSE_PANEL_ADMIN_USER: "lekoala", COMPOSE_PANEL_AUDIT_ROTATION: "hourly" })).toThrow(
            /ROTATION/,
        );
    });
});

describe("loadConfig timezone", () => {
    const user = { ...base, COMPOSE_PANEL_ADMIN_USER: "lekoala" };

    test("defaults to the reader's browser zone", () => {
        expect(loadConfig(user).timeZone).toBe("");
    });

    test("accepts a valid IANA time zone", () => {
        expect(loadConfig({ ...user, COMPOSE_PANEL_TIMEZONE: "Europe/Brussels" }).timeZone).toBe("Europe/Brussels");
    });

    test("rejects an invalid time zone", () => {
        expect(() => loadConfig({ ...user, COMPOSE_PANEL_TIMEZONE: "Mars/Olympus" })).toThrow(/TIMEZONE/);
    });
});

describe("loadConfig Docker read deadlines", () => {
    const user = { ...base, COMPOSE_PANEL_ADMIN_USER: "lekoala" };

    test("gives the on-demand disk read a longer deadline than the diagnostics", () => {
        const config = loadConfig(user);
        expect(config.diskUsageTimeoutMs).toBeGreaterThan(config.insightsTimeoutMs);
    });

    test("parses a disk read deadline override", () => {
        expect(loadConfig({ ...user, COMPOSE_PANEL_DISK_USAGE_TIMEOUT_MS: "45000" }).diskUsageTimeoutMs).toBe(45_000);
    });
});

describe("loadConfig proxy origins", () => {
    const user = { ...base, COMPOSE_PANEL_ADMIN_USER: "lekoala" };

    test("direct loopback by default: no origins, plain cookies", () => {
        const config = loadConfig(user);
        expect(config.proxyOrigins).toEqual([]);
        expect(config.allowLoopback).toBe(false);
        expect(config.cookieSecure).toBe(false);
    });

    test("parses a comma-separated origin list, normalized", () => {
        const config = loadConfig({
            ...user,
            COMPOSE_PANEL_PROXY_ORIGINS: "https://panel.example.com, https://oracle.example.ts.net:8443/",
        });
        expect(config.proxyOrigins).toEqual(["https://panel.example.com", "https://oracle.example.ts.net:8443"]);
    });

    test("refuses a plain-http origin outside development", () => {
        expect(() => loadConfig({ ...user, COMPOSE_PANEL_PROXY_ORIGINS: "http://panel.example.com" })).toThrow(/https/);
        const dev = loadConfig({ ...user, COMPOSE_PANEL_PROXY_ORIGINS: "http://panel.localhost:8080", COMPOSE_PANEL_DEV: "true" });
        expect(dev.proxyOrigins).toEqual(["http://panel.localhost:8080"]);
        expect(dev.cookieSecure).toBe(false);
    });

    test("refuses credentials, empty entries and duplicates", () => {
        expect(() => loadConfig({ ...user, COMPOSE_PANEL_PROXY_ORIGINS: "https://user:pass@panel.example.com" })).toThrow(/credentials/);
        expect(() => loadConfig({ ...user, COMPOSE_PANEL_PROXY_ORIGINS: "https://panel.example.com," })).toThrow(/empty/);
        expect(() => loadConfig({ ...user, COMPOSE_PANEL_PROXY_ORIGINS: "https://panel.example.com,https://panel.example.com" })).toThrow(
            /twice/,
        );
    });

    test("parses allowLoopback, off by default", () => {
        expect(loadConfig(user).allowLoopback).toBe(false);
        expect(loadConfig({ ...user, COMPOSE_PANEL_ALLOW_LOOPBACK: "true" }).allowLoopback).toBe(true);
    });

    test("COMPOSE_PANEL_COOKIE_SECURE still controls the direct path", () => {
        expect(loadConfig({ ...user, COMPOSE_PANEL_COOKIE_SECURE: "true" }).cookieSecure).toBe(true);
    });

    test("refuses the legacy COMPOSE_PANEL_PUBLIC_ORIGIN at startup", () => {
        expect(() => loadConfig({ ...user, COMPOSE_PANEL_PUBLIC_ORIGIN: "https://panel.example.com" })).toThrow(/no longer supported/);
    });

    test("refuses the legacy COMPOSE_PANEL_TRUST_PROXY at startup", () => {
        expect(() => loadConfig({ ...user, COMPOSE_PANEL_TRUST_PROXY: "true" })).toThrow(/no longer supported/);
    });
});

describe("loadConfig stacks path aliases", () => {
    const user = { ...base, COMPOSE_PANEL_ADMIN_USER: "lekoala" };

    test("defaults to no aliases", () => {
        expect(loadConfig(user).hostStacksPathAliases).toEqual([]);
    });

    test("parses hostPrefix=panelPrefix entries", () => {
        const config = loadConfig({ ...user, COMPOSE_PANEL_STACKS_PATH_ALIASES: "/opt/stacks=/app/stacks, /srv=/data" });
        expect(config.hostStacksPathAliases).toEqual([
            { from: "/opt/stacks", to: "/app/stacks" },
            { from: "/srv", to: "/data" },
        ]);
    });

    test("refuses malformed entries", () => {
        expect(() => loadConfig({ ...user, COMPOSE_PANEL_STACKS_PATH_ALIASES: "/opt/stacks" })).toThrow(/hostPrefix=panelPrefix/);
        expect(() => loadConfig({ ...user, COMPOSE_PANEL_STACKS_PATH_ALIASES: "=/app" })).toThrow(/hostPrefix=panelPrefix/);
        expect(() => loadConfig({ ...user, COMPOSE_PANEL_STACKS_PATH_ALIASES: "/opt/stacks=" })).toThrow(/hostPrefix=panelPrefix/);
        expect(() => loadConfig({ ...user, COMPOSE_PANEL_STACKS_PATH_ALIASES: "/a=/b," })).toThrow(/empty entry/);
    });

    test("refuses relative prefixes and dot-dot segments", () => {
        expect(() => loadConfig({ ...user, COMPOSE_PANEL_STACKS_PATH_ALIASES: "opt/stacks=/app/stacks" })).toThrow(/absolute prefixes/);
        expect(() => loadConfig({ ...user, COMPOSE_PANEL_STACKS_PATH_ALIASES: "/opt/stacks=app/stacks" })).toThrow(/absolute prefixes/);
        expect(() => loadConfig({ ...user, COMPOSE_PANEL_STACKS_PATH_ALIASES: "/opt/../stacks=/app/stacks" })).toThrow(/\.\./);
        expect(() => loadConfig({ ...user, COMPOSE_PANEL_STACKS_PATH_ALIASES: "/opt/stacks=/app/../stacks" })).toThrow(/\.\./);
    });
});

describe("loadConfig compose engine", () => {
    const user = { ...base, COMPOSE_PANEL_ADMIN_USER: "lekoala" };

    test("defaults to docker", () => {
        expect(loadConfig(user).composeEngine).toBe("docker");
    });

    test("refuses podman and unknown engines at startup", () => {
        expect(() => loadConfig({ ...user, COMPOSE_PANEL_COMPOSE_ENGINE: "podman" })).toThrow(/not implemented yet/);
        expect(() => loadConfig({ ...user, COMPOSE_PANEL_COMPOSE_ENGINE: "containerd" })).toThrow(/not supported/);
    });
});

describe("loadConfig external database explorer", () => {
    const user = { ...base, COMPOSE_PANEL_ADMIN_USER: "lekoala" };

    test("defaults to no explorer URL", () => {
        expect(loadConfig(user).databaseExplorerUrl).toBeNull();
    });

    test("normalizes a valid https URL to its origin", () => {
        expect(loadConfig({ ...user, COMPOSE_PANEL_DATABASE_EXPLORER_URL: "https://db.example.com/" }).databaseExplorerUrl).toBe(
            "https://db.example.com",
        );
    });

    test("refuses an invalid explorer URL at startup", () => {
        expect(() => loadConfig({ ...user, COMPOSE_PANEL_DATABASE_EXPLORER_URL: "http://db.example.com" })).toThrow(/https/i);
        expect(() => loadConfig({ ...user, COMPOSE_PANEL_DATABASE_EXPLORER_URL: "https://db.example.com/app" })).toThrow(
            /path, query or fragment/i,
        );
        expect(() => loadConfig({ ...user, COMPOSE_PANEL_DATABASE_EXPLORER_URL: "https://user:pass@db.example.com" })).toThrow(
            /credentials/i,
        );
    });
});

describe("loadConfig Caddy domains preview", () => {
    const user = { ...base, COMPOSE_PANEL_ADMIN_USER: "lekoala" };

    test("defaults to disabled", () => {
        const config = loadConfig(user);
        expect(config.caddyEnabled).toBe(false);
        expect(config.caddySocketPath).toBeNull();
    });

    test("parses the explicit enable flag", () => {
        expect(loadConfig({ ...user, COMPOSE_PANEL_CADDY_ENABLED: "true" }).caddyEnabled).toBe(true);
        expect(loadConfig({ ...user, COMPOSE_PANEL_CADDY_ENABLED: "yes" }).caddyEnabled).toBe(true);
    });

    test("parses the helper socket path when enabled", () => {
        const config = loadConfig({
            ...user,
            COMPOSE_PANEL_CADDY_ENABLED: "true",
            COMPOSE_PANEL_CADDY_SOCKET_PATH: "/run/compose-panel/caddy-helper.sock",
        });
        expect(config.caddySocketPath).toBe("/run/compose-panel/caddy-helper.sock");
    });

    test("a socket path enables the integration unless explicitly disabled", () => {
        const configured = loadConfig({ ...user, COMPOSE_PANEL_CADDY_SOCKET_PATH: "/run/caddy.sock" });
        expect(configured.caddyEnabled).toBe(true);
        expect(configured.caddySocketPath).toBe("/run/caddy.sock");
        const disabled = loadConfig({ ...user, COMPOSE_PANEL_CADDY_ENABLED: "false", COMPOSE_PANEL_CADDY_SOCKET_PATH: "/run/caddy.sock" });
        expect(disabled.caddyEnabled).toBe(false);
        expect(disabled.caddySocketPath).toBe("/run/caddy.sock");
    });

    test("refuses a badly shaped socket path", () => {
        expect(() =>
            loadConfig({ ...user, COMPOSE_PANEL_CADDY_ENABLED: "true", COMPOSE_PANEL_CADDY_SOCKET_PATH: "run/caddy.sock" }),
        ).toThrow(/absolute/);
    });

    test("rejects whitespace as a malformed explicit Caddy flag", () => {
        expect(() => loadConfig({ ...user, COMPOSE_PANEL_CADDY_ENABLED: " ", COMPOSE_PANEL_CADDY_SOCKET_PATH: "/run/caddy.sock" })).toThrow(
            /COMPOSE_PANEL_CADDY_ENABLED/,
        );
    });
});

describe("loadConfig instance name", () => {
    const user = { ...base, COMPOSE_PANEL_ADMIN_USER: "lekoala" };

    test("defaults to empty and trims an operator value", () => {
        expect(loadConfig(user).instanceName).toBe("");
        expect(loadConfig({ ...user, COMPOSE_PANEL_INSTANCE_NAME: "  oracle-ampere  " }).instanceName).toBe("oracle-ampere");
    });

    test("refuses control characters and an overlong name", () => {
        expect(() => loadConfig({ ...user, COMPOSE_PANEL_INSTANCE_NAME: "oracle\nampere" })).toThrow(/control characters/);
        expect(() => loadConfig({ ...user, COMPOSE_PANEL_INSTANCE_NAME: "x".repeat(61) })).toThrow(/60 characters/);
    });
});

describe("loadConfig service command execution", () => {
    const user = { ...base, COMPOSE_PANEL_ADMIN_USER: "lekoala" };

    test("is available by default with bounded default deadlines", () => {
        const config = loadConfig(user);
        expect(config.commandExecEnabled).toBe(true);
        expect(config.commandHistoryEnabled).toBe(true);
        expect(config.rolloutEnabled).toBe(true);
        expect(config.commandPerCommandTimeoutMs).toBe(300_000);
        expect(config.commandSequenceTimeoutMs).toBe(900_000);
    });

    test("parses explicit feature opt-outs and positive deadlines", () => {
        const config = loadConfig({
            ...user,
            COMPOSE_PANEL_COMMAND_EXEC_ENABLED: "false",
            COMPOSE_PANEL_COMMAND_HISTORY_ENABLED: "false",
            COMPOSE_PANEL_ROLLOUT_ENABLED: "false",
            COMPOSE_PANEL_COMMAND_TIMEOUT_MS: "1000",
            COMPOSE_PANEL_COMMAND_SEQUENCE_TIMEOUT_MS: "5000",
        });
        expect(config.commandExecEnabled).toBe(false);
        expect(config.commandHistoryEnabled).toBe(false);
        expect(config.rolloutEnabled).toBe(false);
        expect(config.commandPerCommandTimeoutMs).toBe(1000);
        expect(config.commandSequenceTimeoutMs).toBe(5000);
    });

    test("rejects non-positive command deadlines", () => {
        expect(() => loadConfig({ ...user, COMPOSE_PANEL_COMMAND_TIMEOUT_MS: "0" })).toThrow();
        expect(() => loadConfig({ ...user, COMPOSE_PANEL_COMMAND_SEQUENCE_TIMEOUT_MS: "-1" })).toThrow();
    });
});
