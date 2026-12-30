# Configuration

Compose Panel reads environment variables from its process. Two examples exist:

- [`deploy/compose-panel.env.example`](../deploy/compose-panel.env.example) is
  the **minimal operator file** for the Compose deployment.
- [`.env.example`](../.env.example) is the **minimal file** for a manual or
  local Bun run.

Neither example is exhaustive on purpose. This page is the full reference:
operator settings, integration settings, advanced tuning, and the variables
that exist only for development or tests. Defaults live in
[`src/config.ts`](../src/config.ts); the panel validates every value at startup
and refuses a malformed, unsafe or unsupported value instead of reinterpreting
it.

Do not copy the advanced table into an operator `.env`. Most deployments never
need it.

## Feature availability policy

Native panel features are available by default; an administrator can explicitly
disable one with its existing `COMPOSE_PANEL_*_ENABLED=false` variable.
Integrations that depend on external configuration become available when that
configuration is present. Security relaxations and development conveniences stay
off by default. There are no negative `COMPOSE_PANEL_DISABLE_*` variables and no
feature-flag versioning: an explicit existing value always wins over a changed
default. [ADR 0072](adr/0072-native-feature-defaults.md) records the policy.

Feature availability is not automatic execution. A new page or manual action may
appear after upgrade, but backup work, sensitive persistence, network exposure
or a new system privilege still requires their own deliberate configuration or
action.

## Operator settings

### Required

| Variable | Default | Purpose |
| --- | --- | --- |
| `STACKS_DIR` | none, required | Absolute path to the existing stacks directory. It must be the same path inside and outside the panel container. |
| `COMPOSE_PANEL_ADMIN_USER` | `admin` | Single administrator account. Common names (`admin`, `root`, `user`, `test`, `guest`, …) are refused unless `COMPOSE_PANEL_DEV=true`. |
| `COMPOSE_PANEL_ADMIN_PASSWORD_HASH` | none, required | Argon2id hash, never the password. Generate it with `bun run hash-password` or the image. Single-quote it in a Compose `env_file`: Compose expands `$` in unquoted values. |
| `PORT` | `5081` | HTTP listener. The bind address stays hard-coded to `127.0.0.1`; this only changes the port. |

### Access

| Variable | Default | Purpose |
| --- | --- | --- |
| `COMPOSE_PANEL_PROXY_ORIGINS` | empty | Comma-separated exact origins of TLS reverse proxies on this host, for example `https://panel.example.com`. Each request is resolved to one access point; Origin/Host checks, Secure cookies and forwarded-address trust follow it. Entries must be `https` outside development mode, with no credentials, path, query or fragment, no empty entry and no duplicate. |
| `COMPOSE_PANEL_ALLOW_LOOPBACK` | `false` | Also accept the loopback/SSH-tunnel path when proxy origins are configured. Leave it off to expose one path at a time; with no proxy origin, loopback is the only path. |
| `COMPOSE_PANEL_COOKIE_SECURE` | unset | Force `Secure` cookies on the loopback path. The proxy path always follows the matched origin (https means Secure). Use this when the SSH tunnel is itself wrapped in TLS. |

### Optional features

| Variable | Default | Purpose |
| --- | --- | --- |
| `COMPOSE_PANEL_DATABASE_EXPLORER_URL` | empty | Optional external explorer (LibreDB Studio, Adminer, pgAdmin…) used by the `x-compose-panel.database` link. The panel only builds the link; it never contacts the explorer or reads a credential. Must be `https` outside development mode, with no credentials, path, query or fragment. See [libredb.md](integrations/libredb.md). |
| `COMPOSE_PANEL_TIMEZONE` | empty | IANA display zone for rendered times, for example `Europe/Brussels`. Empty uses each reader's browser zone. Stored timestamps stay UTC. |
| `COMPOSE_PANEL_INSTANCE_NAME` | host name | Optional display name for this panel, shown in the browser tab title (`Stacks · <name> · Compose Panel`) so several open panels can be told apart. It defaults to the machine host name (the Docker host's name with the supported host-network deployment); set it to a shorter or friendlier name. At most 60 characters, no control characters. Presentation only: it never affects routing, access checks or Docker calls. |
| `COMPOSE_PANEL_AUDIT_ENABLED` | `true` | Append-only NDJSON activity log. On by default; the panel does not need this variable unless the log must be disabled. |
| `COMPOSE_PANEL_COMMAND_EXEC_ENABLED` | `true` | Ad-hoc non-interactive command sequences in verified running service containers. Powerful by design; set `false` to refuse the feature. See [ADR 0071](adr/0071-service-command-sequences.md). |
| `COMPOSE_PANEL_COMMAND_HISTORY_ENABLED` | `true` | Make remembered command sequences available. Remembering is still an unchecked per-execution choice; entries store arguments in plain text, never output, so do not use command arguments for secrets. |
| `COMPOSE_PANEL_ROLLOUT_ENABLED` | `true` | Per-service rollout availability. The per-service `panel.rollout.*` labels remain the eligibility gate; set `false` to refuse the feature panel-wide ([ADR 0035](adr/0035-optional-service-rollout.md)). |

## Integration settings

These are usually written by the installer or a host setup step, not by hand.

| Variable | Default | Purpose |
| --- | --- | --- |
| `COMPOSE_PANEL_CADDY_ENABLED` | socket-derived | Explicit override for Caddy site management. Unset: a configured socket below enables it and no socket leaves it off. `true` without a socket shows the read-only Domains preview; `false` is a hard opt-out even with a socket. |
| `COMPOSE_PANEL_CADDY_SOCKET_PATH` | empty | Absolute Unix socket of the privileged Caddy helper, mounted into the panel. With no explicit flag above, setting this path enables real attach/detach. `scripts/setup-caddy.sh --install` writes it together with explicit `COMPOSE_PANEL_CADDY_ENABLED=true` so generated configuration also works on pre-0.10.0 releases. See [deployment.md](deployment.md#optional-caddy-site-management) and [ADR 0030](adr/0030-optional-caddy-sites.md). |
| `COMPOSE_PANEL_STACKS_PATH_ALIASES` | empty | Comma-separated `hostPrefix=panelPrefix` remaps used after a migration where the Docker-side Compose path differs from the panel's mount. Both sides must be absolute and free of `..`. |
| `COMPOSE_PANEL_AUDIT_DIR` | `<STACKS_DIR>/.compose-panel/audit` | Absolute audit directory. Change only when the default location is not writable or must live on another mount. |

## Advanced tuning

Set these only with a measured reason. They change timeouts, caps or resource
budgets; they are not feature switches, and no operator file needs them.

| Variable | Default | Purpose |
| --- | --- | --- |
| `COMPOSE_PANEL_SESSION_TTL_MS` | 12 h | Absolute session lifetime. |
| `COMPOSE_PANEL_SESSION_IDLE_MS` | 1 h | Idle session lifetime. |
| `COMPOSE_PANEL_LOGIN_WINDOW_MS` | 15 min | Login attempt window. |
| `COMPOSE_PANEL_LOGIN_MAX_ATTEMPTS` | `5` | Attempts per window before the delay starts. There is no hard lockout. |
| `COMPOSE_PANEL_LOGIN_BACKOFF_MAX_MS` | `2000` | Cap of the doubling delay after the limit. |
| `COMPOSE_PANEL_AUDIT_ROTATION` | `day` | `day` or `month`; period files are pruned to the retained count. |
| `COMPOSE_PANEL_AUDIT_RETAIN_FILES` | `31` | Period files kept. |
| `COMPOSE_PANEL_AUDIT_MAX_FILE_BYTES` | 10 MiB | Size cap of one audit file. |
| `COMPOSE_PANEL_AUDIT_MAX_READ_LINES` | `2000` | Lines rendered for one period. |
| `COMPOSE_PANEL_MAX_BODY_BYTES` | 8 KiB | Default browser form body limit; editing and bounded batch routes use their own documented caps. |
| `COMPOSE_PANEL_MAX_EDIT_BYTES` | 1 MiB | Maximum Compose or `.env` draft. |
| `COMPOSE_PANEL_BACKUP_RETAIN` | `10` | Previous `compose.yaml`/`.env` copies kept per stack. |
| `COMPOSE_PANEL_DOCKER_TIMEOUT_MS` | 5 s | General Docker command deadline. |
| `COMPOSE_PANEL_DOCKER_MAX_BYTES` | 1 MiB | Captured Docker output cap. |
| `COMPOSE_PANEL_INSIGHTS_TIMEOUT_MS` | 10 s | Server-page `docker info` and `stats` deadline. |
| `COMPOSE_PANEL_DISK_USAGE_TIMEOUT_MS` | 30 s | On-demand `docker system df` deadline, also used by the prune estimate. The Server page runs project discovery and the container list (each up to `COMPOSE_PANEL_DOCKER_TIMEOUT_MS`), then the diagnostics, then this read: keep 2 × Docker + insights + disk usage below the 60-second HTTP idle timeout, with headroom (50 s with the defaults). |
| `COMPOSE_PANEL_DISK_USAGE_TTL_MS` | 5 min | In-memory cache for the on-demand disk-usage read. |
| `COMPOSE_PANEL_OPERATION_TIMEOUT_MS` | 5 min | Maximum duration of one mutating Compose operation. |
| `COMPOSE_PANEL_SHUTDOWN_GRACE_MS` | 30 s | Drain window for running operations on shutdown. Keep `stop_grace_period` above it. |
| `COMPOSE_PANEL_ROLLOUT_TIMEOUT_MS` | 15 min | Overall rollout budget: pull, health wait, drain, stop and cleanup. |
| `COMPOSE_PANEL_MAINTENANCE_TIMEOUT_MS` | 5 min | Maximum duration of one build-cache prune or the global budget of one selected-image or selected-volume removal run. There is no enable flag. |
| `COMPOSE_PANEL_SSE_HEARTBEAT_MS` | 15 s | Live-stream heartbeat. |
| `COMPOSE_PANEL_SSE_TIMEOUT_MS` | 30 min | Maximum lifetime of one SSE subscription. |
| `COMPOSE_PANEL_SSE_MAX_SUBSCRIBERS` | `100` | Process-wide concurrent SSE cap. |
| `COMPOSE_PANEL_LOG_TAIL_LINES` | `200` | History tailed when a log follow starts. |
| `COMPOSE_PANEL_LOG_MAX_BYTES` | 256 KiB | Retained log buffer per stack. |
| `COMPOSE_PANEL_LOG_TIMEOUT_MS` | 30 min | Maximum follow lifetime. |
| `COMPOSE_PANEL_TOOLBOX_MAX_MANIFEST_BYTES` | 256 KiB | Maximum application-action manifest. |
| `COMPOSE_PANEL_TOOLBOX_MAX_ACTIONS` | `50` | Actions accepted from one manifest. |
| `COMPOSE_PANEL_TOOLBOX_MAX_TIMEOUT_MS` | 15 min | Maximum declared action timeout. |
| `COMPOSE_PANEL_COMMAND_TIMEOUT_MS` | 5 min | Maximum duration of one ad-hoc service command. |
| `COMPOSE_PANEL_COMMAND_SEQUENCE_TIMEOUT_MS` | 15 min | Maximum duration of a whole ad-hoc command sequence. |

## Security relaxations

These weaken a protection. Never set them on a shared or exposed host.

| Variable | Default | Effect |
| --- | --- | --- |
| `COMPOSE_PANEL_DEV` | `false` | Allows local conveniences such as the `admin` username and `http` proxy origins. |
| `COMPOSE_PANEL_ALLOW_OPAQUE_ORIGIN` | `false` | Accepts an absent or opaque (`null`) Origin when Fetch Metadata says same-origin/none. It lets an embedded or sandboxed context drive the panel; leave it off. |

## Internal and test seams

These are not operator settings. They remain readable so the tests and the
development previews can use a fixed local setup.

| Variable | Default | Why it is internal |
| --- | --- | --- |
| `COMPOSE_PANEL_COMPOSE_ENGINE` | `docker` | V1 supports Docker Compose only. `podman` and every other value are refused at startup; the variable exists to make that refusal explicit ([ADR 0005](adr/0005-compose-provider-boundary.md)). |
| `COMPOSE_PANEL_DOCKER_PATH` | `docker` | The fixed Docker executable. The panel still never uses a shell or user-supplied arguments, but a normal deployment must keep the default; tests and proxy fixtures point it at a wrapper. |
