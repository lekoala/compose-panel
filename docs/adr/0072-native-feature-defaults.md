# ADR 0072 — Native feature availability by default

Status: accepted

## Context

Compose Panel is built for one trusted administrator, but several native capabilities accumulated two activation steps: a global environment flag in addition to the service, manifest or execution-time declaration that already makes use deliberate. Examples are service rollout (`COMPOSE_PANEL_ROLLOUT_ENABLED` plus `panel.rollout.*` labels) and service commands (`COMPOSE_PANEL_COMMAND_EXEC_ENABLED` plus an explicit form submission). Remembered commands added another global flag even though remembering is already an unchecked per-execution choice.

This makes ordinary product capabilities hard to discover and pushes installation-specific feature bookkeeping into `.env`. The intended direction is the opposite: a minimal operator file should mostly contain installation, authentication and access settings.

At the same time, availability is not the same as automatic action. A page or manual action can appear after an upgrade without starting backup work, recording sensitive input, exposing a new network path or requesting a new system privilege by itself.

## Decision

Feature availability follows three categories:

| Category | Default policy |
| --- | --- |
| Native panel feature | Available by default; the administrator may explicitly disable it |
| Integration requiring external configuration | Available when that configuration is present, or when its existing flag explicitly asks for a preview |
| Security relaxation or development convenience | Disabled by default |

No `COMPOSE_PANEL_DISABLE_*` variables are introduced, and there is no feature-flag versioning mechanism for old versus new installations. Existing explicit values remain authoritative: an installation that set a feature flag to `false` keeps it disabled after upgrade.

### Current flags

- `COMPOSE_PANEL_COMMAND_EXEC_ENABLED` defaults to `true`. This is an explicit product decision: ad-hoc in-container command execution is powerful, but it remains a manual authenticated action with the boundaries in [ADR 0071](0071-service-command-sequences.md). A future host terminal or global Docker CLI would need a separate decision.
- `COMPOSE_PANEL_COMMAND_HISTORY_ENABLED` defaults to `true`. This makes the history feature available; it does not persist a command by itself. **Remember commands** remains unchecked for each execution, so storing arguments is still a per-execution choice.
- `COMPOSE_PANEL_ROLLOUT_ENABLED` defaults to `true`. The per-service `panel.rollout.enabled: "true"` label remains the declaration that makes a service eligible.
- `COMPOSE_PANEL_AUDIT_ENABLED` remains `true` by default.
- `COMPOSE_PANEL_DEV`, `COMPOSE_PANEL_ALLOW_OPAQUE_ORIGIN` and `COMPOSE_PANEL_ALLOW_LOOPBACK` remain `false` by default because they relax security or are development conveniences.

### Caddy integration availability

Caddy site management is an external integration, not a purely native feature:

- with `COMPOSE_PANEL_CADDY_ENABLED` unset, a configured absolute `COMPOSE_PANEL_CADDY_SOCKET_PATH` enables the integration;
- `COMPOSE_PANEL_CADDY_ENABLED=true` without a socket still enables the read-only Domains preview;
- `COMPOSE_PANEL_CADDY_ENABLED=false` is an explicit opt-out even when a socket path is present;
- with neither value set, the Domains section stays absent.

Installing the privileged helper, importing the managed directory into the host `Caddyfile` and mounting the socket remain deliberate host operations. This decision only removes the redundant second activation when an administrator writes configuration by hand. Installation scripts deliberately keep writing explicit `COMPOSE_PANEL_CADDY_ENABLED=true` beside the socket path: the line is redundant for current panels but preserves compatibility with pre-0.10.0 images and rollbacks without version detection.

## Consequences

- Existing installations that never set these variables gain visible manual features when they upgrade. Release notes must call out the command-execution default explicitly.
- Existing installations that explicitly set any flag keep that value; restrictive configurations need no migration.
- The operator `.env` can stay small: normal features do not need activation lines, and restrictive installations use the same variables with `false`.
- New features should be designed with this availability policy from the start. A feature that would act automatically, persist sensitive input, expose a network path or require a new system privilege is not covered merely by being visible.
- The global flags still provide a hard opt-out. They are not a substitute for the narrower service labels, manifest validation, per-execution choices, session/CSRF checks, locks and fixed Docker boundaries.

## Alternatives considered

- **Keep native features opt-in.** Rejected: it hides normal product capabilities and duplicates declarations already present at the service or execution level.
- **Add negative `COMPOSE_PANEL_DISABLE_*` variables.** Rejected: two parallel naming families would make configuration harder to reason about; changing defaults while preserving explicit values is sufficient.
- **Version feature flags by installation generation.** Rejected as disproportionate: it would add persistent installation state and migration complexity to solve a documentation and release-note problem.
- **Enable Caddy whenever the host has Caddy.** Rejected: host Caddy alone does not prove the operator installed the panel helper or mounted its socket. The configured socket path is the relevant panel-visible signal.

## Verification

Configuration tests cover the new defaults, explicit `false` opt-outs, socket-derived Caddy availability, explicit Caddy preview enablement and explicit Caddy disablement with a socket present. Documentation and examples state the restrictive values rather than requiring activation values.
