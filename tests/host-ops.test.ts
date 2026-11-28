import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../scripts/host-ops.sh", import.meta.url));

describe.skipIf(process.platform === "win32")("HTTPS password rotation with isolated host tools", () => {
    for (const [mode, expectedReloads, expectedCode] of [
        ["success", 1, 0],
        ["validate", 0, 1],
        ["reload", 2, 1],
        ["challenge", 2, 1],
        ["password", 2, 1],
        ["interrupt", 2, 129],
    ] as const) {
        test(mode, async () => {
            const dir = await mkdtemp(join(tmpdir(), "cp-host-ops-"));
            try {
                const caddy = join(dir, "Caddyfile");
                const settings = join(dir, "compose-panel.env");
                const lockDir = join(dir, "compose-panel.d");
                const reloads = join(dir, "reloads");
                const oldHash = `$2a$14$${"a".repeat(53)}`;
                const newHash = `$2a$14$${"b".repeat(53)}`;
                const password = ' careful "quotes" and \\ space ';
                const expectedCurl = `user = "operator:${password.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
                const config = `# Keep this byte for byte\r\npanel.example.org:8443 {\r\n    basic_auth {\r\n        operator ${oldHash}  \r\n    }\r\n}\r\n`;
                const env = `COMPOSE_PANEL_PROXY_ORIGINS='https://elsewhere.example.org, https://panel.example.org:8443'\nCOMPOSE_PANEL_INSTALLER_PROXY_HASH='${oldHash}'\n`;
                await mkdir(lockDir);
                await writeFile(caddy, config, { mode: 0o640 });
                await writeFile(settings, env, { mode: 0o600 });
                await writeFile(reloads, "");
                const proc = Bun.spawn(
                    [
                        "bash",
                        "-c",
                        `source "$1"
CADDYFILE="$2" ENV_FILE="$3"
require_root() { :; }
require_installer() { :; }
lock_host_settings() { rotation_pid="$BASHPID"; }
timeout() { shift 2; "$@"; }
caddy() {
    case "$1" in
        hash-password) IFS= read -r input; [ "$input" = "$PASSWORD" ]; printf '%s\\n' "$NEW_HASH" ;;
        validate) [ "$MODE" != validate ] ;;
        *) return 97 ;;
    esac
}
systemctl() {
    [ "$*" = 'reload caddy' ] || return 97
    local previous
    previous="$(cat "$RELOADS")"
    printf 'reload\\n' >> "$RELOADS"
    if [ "$MODE" = interrupt ] && [ -z "$previous" ]; then kill -HUP "$rotation_pid"; fi
    [ "$MODE" != reload ] || [ -n "$previous" ]
}
curl() {
    [[ "$*" == *'--resolve panel.example.org:8443:127.0.0.1'* ]] || return 97
    if [[ "$*" != *"$PASSWORD"* ]] && [ "$1" = -q ]; then
        if [ "$2" = --config ] && [ "$3" = - ]; then
            [ "$(cat)" = "$EXPECTED_CURL" ] || return 97
            if [ "$MODE" = password ]; then printf 401; else printf 302; fi
        else
            if [ "$MODE" = challenge ]; then printf 200; else printf 401; fi
        fi
    else
        return 97
    fi
}
https_password panel.example.org`,
                        "fixture",
                        script,
                        caddy,
                        settings,
                    ],
                    {
                        env: {
                            PATH: process.env.PATH ?? "/usr/bin:/bin",
                            COMPOSE_PANEL_HOST_OPS_LIB: "1",
                            MODE: mode,
                            RELOADS: reloads,
                            PASSWORD: password,
                            NEW_HASH: newHash,
                            EXPECTED_CURL: expectedCurl,
                        },
                        stdin: new Blob([`${password}\n${password}\n`]),
                        stdout: "pipe",
                        stderr: "pipe",
                    },
                );
                const [code, stdout, stderr] = await Promise.all([
                    proc.exited,
                    new Response(proc.stdout).text(),
                    new Response(proc.stderr).text(),
                ]);
                expect({ code, stderr: code === expectedCode ? "" : stderr }).toEqual({ code: expectedCode, stderr: "" });
                expect(`${stdout}${stderr}`).not.toContain(password);
                expect(await readFile(reloads, "utf8")).toBe("reload\n".repeat(expectedReloads));
                expect(await readFile(caddy, "utf8")).toBe(mode === "success" ? config.replace(oldHash, newHash) : config);
                expect(await readFile(settings, "utf8")).toBe(mode === "success" ? env.replace(oldHash, newHash) : env);
                expect(await readdir(lockDir)).toEqual([]);
            } finally {
                await rm(dir, { recursive: true, force: true });
            }
        });
    }
});
