#!/usr/bin/env bash
# Day-two host operations for an installer deployment (ADR 0031).
# sudo bash scripts/host-ops.sh <command>
#
# The commands are explicit: there is no arbitrary command, path or Docker
# argument. Passwords are read from the terminal, hashed exactly as the
# installer does, and never written to a log or passed as a command argument.
# Each edit keeps a timestamped backup next to the file it replaces.
#
#   panel-password             change the panel administrator password
#   https-password <domain>    change the Basic Auth password of one HTTPS site
#   managed-sites on|off       toggle the managed-site pilot flag
set +x
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ENV_FILE="$REPO/deploy/compose-panel.env"
COMPOSE_FILE="$REPO/deploy/compose.prod.yaml"
CADDYFILE=/etc/caddy/Caddyfile

die() { printf '  FAIL  %s\n' "$*" >&2; exit 1; }
ok() { printf '  ok    %s\n' "$*"; }

usage() {
    cat <<'TXT'
Usage: sudo bash scripts/host-ops.sh <command>

  panel-password             Change the panel administrator password.
  https-password <domain>    Change the Basic Auth password of one HTTPS site.
  managed-sites on|off       Toggle the managed-site pilot flag.

Passwords are prompted twice and never echoed. The panel is recreated only when
its settings change. The LibreDB administrator password is not an environment
value once seeded: change it in LibreDB under Admin > Accounts.
TXT
}

require_root() {
    [ "$(id -u)" = 0 ] || die "Run this script with sudo."
}

require_python() {
    command -v python3 >/dev/null 2>&1 || die "python3 is required for the in-place edits."
}

require_installer() {
    if [ ! -f "$ENV_FILE" ] || [ -L "$ENV_FILE" ]; then
        die "No installer settings at $ENV_FILE."
    fi
    [ "$(stat -c '%u %a' "$ENV_FILE")" = "0 600" ] || die "$ENV_FILE must be a root-owned 0600 file."
}

lock_host_settings() {
    local lock=/run/compose-panel-install.lock
    if [ -L "$lock" ] || { [ -e "$lock" ] && [ ! -f "$lock" ]; }; then
        die "Installer lock path is not a regular file."
    fi
    exec 9>>"$lock"
    flock -n 9 || die "Another installer or host operation holds the settings lock."
}

env_value() {
    local line value
    line="$(grep -E "^$2=" "$1" | tail -n 1)" || return 1
    value="${line#*=}"
    value="${value#\'}"
    value="${value%\'}"
    printf '%s\n' "$value"
}

backup_file() {
    local backup
    backup="$(mktemp "$1.bak-ops-$(date +%Y%m%dT%H%M%S)-XXXXXX")" || return 1
    if ! cp -p -- "$1" "$backup"; then
        rm -f -- "$backup"
        return 1
    fi
    if [ "$#" -gt 1 ]; then printf -v "$2" '%s' "$backup"; fi
    ok "backup $backup"
}

restore_file() {
    local temporary
    temporary="$(mktemp "$2.rollback-XXXXXX")" || return 1
    if cp -p -- "$1" "$temporary" && mv -fT -- "$temporary" "$2"; then return 0; fi
    rm -f -- "$temporary"
    return 1
}

# Replace or append one key. The rendered value follows the installer: a value
# containing "$" (Argon2id, bcrypt) is single-quoted, a plain value is not.
set_env_key() {
    NEW_KEY="$1" NEW_VALUE="$2" TARGET="$ENV_FILE" python3 - <<'PY'
import os, pathlib, stat, tempfile

path = pathlib.Path(os.environ["TARGET"])
key, value = os.environ["NEW_KEY"], os.environ["NEW_VALUE"]
rendered = f"{key}='{value}'" if "$" in value else f"{key}={value}"
lines = path.read_text().splitlines()
out, found = [], False
for line in lines:
    if line.startswith(key + "="):
        out.append(rendered)
        found = True
    else:
        out.append(line)
if not found:
    out.append(rendered)
metadata = path.stat()
fd, temporary = tempfile.mkstemp(dir=str(path.parent), prefix=f".{path.name}.")
with os.fdopen(fd, "w") as handle:
    handle.write("\n".join(out) + "\n")
os.chmod(temporary, stat.S_IMODE(metadata.st_mode))
os.chown(temporary, metadata.st_uid, metadata.st_gid)
os.replace(temporary, path)
PY
}

# Print the site address, HTTPS port, and single Basic Auth credential.
https_site() {
    DOMAIN="$1" TARGET="$CADDYFILE" python3 - <<'PYTHON'
import os, pathlib, re

lines = pathlib.Path(os.environ["TARGET"]).read_text().splitlines()
domain = re.escape(os.environ["DOMAIN"])
address = re.compile(rf"^((?:https://)?{domain}(?::([0-9]{{1,5}}))?) \{{$")
matches = [(i, m) for i, line in enumerate(lines) if (m := address.fullmatch(line))]
if len(matches) != 1:
    raise SystemExit(1)
start, match = matches[0]
end = next((i for i in range(start + 1, len(lines)) if lines[i] == "}"), None)
port = int(match.group(2) or 443)
if end is None or not 1 <= port <= 65535:
    raise SystemExit(1)
pattern = re.compile(r"^\s+([A-Za-z0-9._-]+)\s+(\$2[aby]\$\d{2}\$[./A-Za-z0-9]{53})\s*$")
users = [m.groups() for line in lines[start + 1 : end] if (m := pattern.fullmatch(line))]
if len(users) != 1:
    raise SystemExit(1)
print(match.group(1), port, *users[0])
PYTHON
}

# Replace the credential line inside one site block; every other byte is kept.
replace_https_hash() {
    SITE_ADDRESS="$1" BASIC_USER="$2" OLD_HASH="$3" BASIC_HASH="$4" TARGET="$CADDYFILE" python3 - <<'PY'
import os, pathlib, re, stat, tempfile

path = pathlib.Path(os.environ["TARGET"])
address = os.environ["SITE_ADDRESS"]
user = os.environ["BASIC_USER"]
old_hash = os.environ["OLD_HASH"]
new_hash = os.environ["BASIC_HASH"]
lines = path.read_bytes().decode("utf-8").splitlines(keepends=True)
start = next(i for i, line in enumerate(lines) if line.rstrip("\r\n") == address + " {")
end = next((i for i in range(start + 1, len(lines)) if lines[i].rstrip("\r\n") == "}"), None)
if end is None:
    raise SystemExit("unterminated site block")
pattern = re.compile(r"^([ \t]+)" + re.escape(user) + r"([ \t]+)" + re.escape(old_hash) + r"([ \t]*\r?\n?)$")
for index in range(start + 1, end):
    match = pattern.fullmatch(lines[index])
    if match:
        lines[index] = f"{match.group(1)}{user}{match.group(2)}{new_hash}{match.group(3)}"
        break
else:
    raise SystemExit("no Basic Auth credential line in that block")
metadata = path.stat()
fd, temporary = tempfile.mkstemp(dir=str(path.parent), prefix=".Caddyfile.")
with os.fdopen(fd, "wb") as handle:
    handle.write("".join(lines).encode("utf-8"))
os.chmod(temporary, stat.S_IMODE(metadata.st_mode))
os.chown(temporary, metadata.st_uid, metadata.st_gid)
os.replace(temporary, path)
PY
}

# Characters are counted for the minimum, bytes for the maximum (bcrypt stops
# at 72 bytes). The value is assigned through printf -v, never through argv.
read_secret() {
    local value repeat bytes minimum="$3" maximum="$4"
    while :; do
        IFS= read -rsp "$2" value || die "Input closed; nothing changed."
        printf '\n'
        bytes="$(LC_ALL=C; printf '%s' "$value" | wc -c)"
        if [ "${#value}" -lt "$minimum" ] || [ "$bytes" -gt "$maximum" ]; then
            printf '  Use %s characters or more, %s bytes at most.\n' "$minimum" "$maximum"
            continue
        fi
        IFS= read -rsp '  Repeat it: ' repeat || die "Input closed; nothing changed."
        printf '\n'
        [ "$value" = "$repeat" ] || {
            printf '  The passwords differ.\n'
            continue
        }
        printf -v "$1" '%s' "$value"
        return 0
    done
}

hash_panel_password() {
    local image
    image="$(docker inspect compose-panel --format '{{.Config.Image}}' 2>/dev/null)" ||
        die "The panel container is not running."
    printf '%s' "$1" | timeout --kill-after=5 120 docker run --rm -i --network none --entrypoint bun "$image" -e \
        'const p = await Bun.stdin.text(); if (p.length < 12 || p.length > 1024) process.exit(1); console.log(await Bun.password.hash(p, {algorithm: "argon2id", memoryCost: 65536, timeCost: 3}));'
}

recreate_panel() {
    timeout --kill-after=10 600 env -u COMPOSE_FILE -u COMPOSE_ENV_FILES -u COMPOSE_PROFILES COMPOSE_DISABLE_ENV_FILE=true \
        docker compose -p compose-panel --project-directory "$REPO/deploy" -f "$COMPOSE_FILE" \
        up -d --no-build --pull never --force-recreate --wait --wait-timeout 120 panel || return
    curl -fsS --max-time 10 http://127.0.0.1:5081/health/live >/dev/null ||
        return 1
    ok "panel healthy on 127.0.0.1:5081"
}

panel_password() {
    local password hash user
    require_root
    require_installer
    require_python
    [ "$#" -eq 0 ] || die "panel-password takes no argument."
    lock_host_settings
    user="$(env_value "$ENV_FILE" COMPOSE_PANEL_ADMIN_USER)" || die "COMPOSE_PANEL_ADMIN_USER is missing."
    printf 'Changing the panel password for %s.\n' "$user"
    read_secret password '  New panel password: ' 12 1024
    hash="$(hash_panel_password "$password")" || die "The password hasher failed."
    unset password
    [[ "$hash" =~ ^\$argon2id\$[a-zA-Z0-9/+=,\$]+$ ]] ||
        die "The password hasher returned an invalid result."
    backup_file "$ENV_FILE"
    set_env_key COMPOSE_PANEL_ADMIN_PASSWORD_HASH "$hash"
    ok "$ENV_FILE updated"
    recreate_panel || die "The panel did not recover after the password change."
    printf '  done  sign in with the new password; every session ended.\n'
}

https_password_cleanup() {
    local result="$?"
    if [ "$rotation_complete" = 0 ]; then
        if [ -n "$rotation_env_backup" ] && ! restore_file "$rotation_env_backup" "$ENV_FILE"; then
            printf '  FAIL  Could not restore %s from %s.\n' "$ENV_FILE" "$rotation_env_backup" >&2
            result=2
        fi
        if [ -n "$caddy_backup" ]; then
            if ! restore_file "$caddy_backup" "$CADDYFILE"; then
                printf '  FAIL  Could not restore %s from %s.\n' "$CADDYFILE" "$caddy_backup" >&2
                result=2
            elif [ "$reload_attempted" = 1 ] && ! timeout --kill-after=5 30 systemctl reload caddy; then
                printf '  FAIL  Restored the Caddyfile but could not reload it.\n' >&2
                result=2
            else
                ok "previous Caddyfile restored"
            fi
        fi
    fi
    release_caddy_lock || result=2
    exit "$result"
}

https_password() (
    local domain="${1:-}" password hash site address port user old_hash origins origin code
    local -a origin_list probe
    require_root
    require_installer
    require_python
    [ "$#" -eq 1 ] || die "Usage: host-ops.sh https-password <domain>."
    [[ "$domain" =~ ^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$ ]] ||
        die "Not a lowercase DNS name: $domain"
    if [ ! -f "$CADDYFILE" ] || [ -L "$CADDYFILE" ]; then
        die "No regular $CADDYFILE."
    fi
    site="$(https_site "$domain")" || die "No unambiguous Basic Auth site for $domain."
    read -r address port user old_hash <<< "$site"
    printf 'Changing the HTTPS password for %s (user %s).\n' "$domain" "$user"
    read_secret password '  New HTTPS password: ' 12 72
    hash="$(printf '%s\n' "$password" | timeout --kill-after=5 60 caddy hash-password)" ||
        die "The Caddy password hasher failed."
    [[ "$hash" =~ ^\$2[aby]\$[0-9]{2}\$[a-zA-Z0-9./]{53}$ ]] ||
        die "Caddy returned an invalid hash."

    lock_host_settings
    COMPOSE_PANEL_CADDY_LOCK_LIB=1 CADDY_MANAGED_DIR="$(dirname "$CADDYFILE")/compose-panel.d" \
        source "$REPO/deploy/caddy/with-caddy-lock.sh"
    caddy_backup="" rotation_env_backup="" reload_attempted=0 rotation_complete=0
    trap https_password_cleanup EXIT
    trap 'exit 129' HUP
    trap 'exit 130' INT
    trap 'exit 143' TERM
    acquire_caddy_lock || die "Could not acquire the Caddy configuration lock."
    if [ -L "$CADDYFILE" ] || [ "$(https_site "$domain")" != "$site" ]; then
        die "The site's Basic Auth configuration changed while you entered the password."
    fi

    backup_file "$CADDYFILE" caddy_backup
    replace_https_hash "$address" "$user" "$old_hash" "$hash" || die "Could not update the $domain block."
    timeout --kill-after=5 30 caddy validate --config "$CADDYFILE" >/dev/null 2>&1 ||
        die "Caddy refused the modified configuration."
    reload_attempted=1
    timeout --kill-after=5 30 systemctl reload caddy || die "Caddy reload failed."

    # Connect to the local Caddy listener with the real TLS name. Disable
    # curlrc, proxies and redirects before sending the password on stdin.
    probe=(--noproxy '*' --silent --output /dev/null --write-out '%{http_code}' --max-time 15
        --resolve "$domain:$port:127.0.0.1" "https://$domain:$port/")
    code="$(curl -q "${probe[@]}")" || die "Could not verify unauthenticated HTTPS access."
    [ "$code" = 401 ] || die "Expected HTTP 401 without credentials (received $code)."
    password="${password//\\/\\\\}"
    password="${password//\"/\\\"}"
    code="$(printf 'user = "%s:%s"\n' "$user" "$password" | curl -q --config - "${probe[@]}")" ||
        die "Could not verify the new password."
    unset password
    case "$code" in
        2* | 3*) ;;
        *) die "The new password was refused (HTTP $code)." ;;
    esac

    origins="$(env_value "$ENV_FILE" COMPOSE_PANEL_PROXY_ORIGINS || true)"
    IFS=, read -ra origin_list <<< "$origins"
    for origin in "${origin_list[@]}"; do
        origin="${origin//[[:space:]]/}"
        if { [ "$origin" = "https://$domain" ] || [[ "$origin" =~ ^https://([^:]+):[0-9]+$ && "${BASH_REMATCH[1]}" = "$domain" ]]; } &&
            [ "$(env_value "$ENV_FILE" COMPOSE_PANEL_INSTALLER_PROXY_HASH || true)" = "$old_hash" ]; then
            backup_file "$ENV_FILE" rotation_env_backup
            set_env_key COMPOSE_PANEL_INSTALLER_PROXY_HASH "$hash"
            ok "installer proxy hash updated"
            break
        fi
    done
    rotation_complete=1
    ok "https://$domain answers with the new password"
)

managed_sites() {
    local state="${1:-}" flag current env_backup
    require_root
    require_installer
    require_python
    [ "$#" -eq 1 ] || die "Usage: host-ops.sh managed-sites on|off."
    case "$state" in
        on) flag=true ;;
        off) flag=false ;;
        *) die "Use on or off." ;;
    esac
    lock_host_settings
    current="$(env_value "$ENV_FILE" COMPOSE_PANEL_MANAGED_SITES_ENABLED || true)"
    if [ "${current:-false}" = "$flag" ]; then
        ok "managed sites are already $state"
        return
    fi
    backup_file "$ENV_FILE" env_backup
    set_env_key COMPOSE_PANEL_MANAGED_SITES_ENABLED "$flag"
    ok "COMPOSE_PANEL_MANAGED_SITES_ENABLED=$flag"
    if ! recreate_panel; then
        restore_file "$env_backup" "$ENV_FILE" || die "Could not restore the settings from $env_backup."
        die "The settings were restored. Inspect the panel container before retrying."
    fi
    printf '  done  managed sites are %s.\n' "$state"
}

if [[ "${BASH_SOURCE[0]}" != "$0" && "${COMPOSE_PANEL_HOST_OPS_LIB:-}" = 1 ]]; then
    return 0
fi

case "${1:-}" in
    panel-password)
        shift
        panel_password "$@"
        ;;
    https-password)
        shift
        https_password "$@"
        ;;
    managed-sites)
        shift
        managed_sites "$@"
        ;;
    -h | --help | help | "")
        usage
        ;;
    *)
        die "Unknown command: ${1}. Run with --help."
        ;;
esac
