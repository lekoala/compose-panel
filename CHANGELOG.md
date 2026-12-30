# Changelog

## 0.10.0

This minor release makes native panel capabilities available by default, adds
bounded service command sequences with explicit remembered commands, inventories
image updates across stacks, supports manual immutable-digest deployment and
provides a controlled migration path to official panel images. It also improves
the presentation of long container and image identifiers.

### Upgrade notes

- No stack file or required configuration migration is needed. Existing Compose
  directories, containers, images, volumes and explicit feature-flag values are
  untouched by upgrading the panel.
- Service command execution, remembered-command availability and service
  rollout now default to enabled. An installation that never set these variables
  will show those manual capabilities after upgrade; nothing runs automatically.
  This is an explicit product decision, and an existing explicit `false` remains
  authoritative. Remembering command arguments still requires the unchecked
  per-execution **Remember commands** choice.
- With `COMPOSE_PANEL_CADDY_ENABLED` unset, a configured
  `COMPOSE_PANEL_CADDY_SOCKET_PATH` now enables Caddy site management. Explicit
  `true` keeps the previous preview behavior without a socket and explicit
  `false` remains a hard opt-out.
- Upgrading the panel does not migrate an existing local-build deployment by
  itself. Migration to the official image is explicit: use
  `sudo bash scripts/install.sh --migrate-to-official [--version X.Y.Z]` on
  the host, or the About migration flow when the running local-build panel
  already includes migration support. The migration keeps the Compose project,
  service, environment files and deployment layout, and leaves a documented rollback
  point.

### Native feature availability

- [ADR 0072](docs/adr/0072-native-feature-defaults.md) establishes the general
  availability policy: native panel features are on by default, externally
  configured integrations follow their configuration, and security relaxations
  stay off. No negative `COMPOSE_PANEL_DISABLE_*` family or feature-flag
  versioning is introduced.
- Command execution, remembered-command availability and rollout no longer
  require activation lines. A restrictive installation can still set the same
  three variables to `false`; audit remains on by default.
- History availability remains distinct from persistence: **Remember commands**
  is unchecked for each execution, so command arguments are not written to the
  plain-text history by accident.
- Caddy site management no longer needs a redundant enable flag once its helper
  socket is configured: `COMPOSE_PANEL_CADDY_SOCKET_PATH` enables the
  integration when `COMPOSE_PANEL_CADDY_ENABLED` is unset. Explicit `true`
  keeps the preview behavior without a socket, and explicit `false` is a hard
  opt-out. Installation scripts still generate explicit
  `COMPOSE_PANEL_CADDY_ENABLED=true` beside the socket path: redundant on this
  version, but compatible with pre-0.10.0 images and rollbacks.

### Advanced service commands and history

- Added a service command escape hatch: one command argv per line in a
  server-rendered textarea, parsed without host-shell semantics and executed
  with fixed `docker exec` arguments in one verified running container. There
  is no terminal, stdin/TTY, user or working-directory override, caller Docker
  flag, shell interpolation or arbitrary host executable
  ([ADR 0071](docs/adr/0071-service-command-sequences.md)).
- Multi-line input executes sequentially under the existing per-stack lock,
  always stopping at the first failed or unknown command. Each step is
  observable as pending, running, succeeded, failed, unknown or skipped;
  output remains live, escaped and bounded, and timeout or unconfirmed
  termination is never reported as stopped or successful.
- Added a remembered-command history under
  `<stacksRoot>/.compose-panel/commands/`: at most 100 entries, owner-only
  atomic writes, recall/edit/copy/delete/clear, interrupted entries shown as
  unknown after restart, and no queue, replay or persisted output. Audit still
  records only actor, target, command count and outcome, never arbitrary
  arguments.

### Cross-stack image update inventory

- Added a read-only **Updates** page listing eligible Compose service images
  across ordinary stacks and managed websites. Equivalent Docker Hub spellings
  share one normalized reference and one registry comparison, while every
  affected stack/service remains visible with its own deployment state
  ([ADR 0070](docs/adr/0070-cross-stack-image-update-inventory.md)).
- The page opens without contacting a registry: local image identity and
  update-ready state are shown first, and one explicit **Check all** action
  runs the bounded remote comparison. Inventory results distinguish update
  available, update ready, up to date, unknown, unchecked and not tracked;
  digest-pinned, locally built and image-ID services are never given a remote
  verdict.
- The global check shares the existing single-flight execution and 30-second
  deadline with stack checks, uses bounded registry concurrency, keeps results
  only in process memory and discards the whole result when configuration,
  project identity, local digests or the shared image store cannot be proven
  unchanged. It never pulls an image, recreates a service, takes a stack
  mutation lock or schedules work.

### Panel self-update and official-image migration

- Added a controlled one-way migration from a locally built
  `compose-panel:local` deployment to `ghcr.io/lekoala/compose-panel`, without
  turning self-update into a generic image switcher. The only browser target
  is the verified official `latest` image; host migration may select an
  explicit release version ([ADR 0069](docs/adr/0069-official-image-migration.md)).
- The migration rewrites exactly one supported Compose file in a narrow,
  line-oriented way: it replaces only the panel service's direct `image`
  scalar, removes only its direct `build` block, and preserves unrelated
  bytes, comments and key order. Interpolation, anchors, repeated keys,
  symlinked paths, multiple Compose files and other shapes it cannot prove
  are refused instead of guessed.
- The host installer verifies the pulled official image ID and digest against
  the trusted release registry before starting the same one-shot updater used
  by the browser flow. The updater runs with no network, no shell and fixed
  Docker arguments; ordinary updates keep the deployment mount read-only.
- Before any Compose write, the previous image is tagged as
  `compose-panel:rollback` and that tag is inspected back to the immutable
  previous image ID. The original file is kept as
  `<compose-file>.before-official-image`; external edits during preparation
  and stale rollback tags are refused, while stale updater state from another
  checkout is never applied to the wrong deployment.
- Generated rollback commands retag the immutable previous image ID rather
  than trusting the mutable rollback tag. Migration rollback restores the
  Compose backup first, then recreates only the panel service without pulling
  or building. Deployment identity and recovery commands remain visible on
  About even when a custom or partially migrated image is not eligible for an
  update.
- After migration, the installer points to the Caddy refresh command matching
  the deployment's actual Compose file: `--production` only for
  `deploy/compose.prod.yaml`, not merely because the image is official.

### Manual digest deployment for ordinary stacks

- Added an opt-in **Deploy image** operation for one ordinary Compose service:
  `panel.deploy.*` labels declare the repository and `.env` digest variable,
  the administrator enters one full immutable digest, and the panel proves the
  candidate effective configuration changes only that service image before any
  mutation ([ADR 0065](docs/adr/0065-digest-deploy.md)).
- The operation pulls the exact `repository@sha256:…`, inspects the resolved
  local image ID, preserves the previously verified recovery image in a bounded
  atomic state record, protects it from explicit image reclamation, publishes
  only the digest value in `.env` with concurrent-change detection, recreates
  only the selected service with `--no-deps --no-build --pull never`, and
  verifies the running image ID plus Docker health when present.
- Malformed declarations are diagnosed without exposing an executable form.
  Build-based services, mutable tags, several replicas, explicit Compose
  platforms, ambiguous projects and unrecoverable running images are refused.
  There is no automatic rollback, zero-downtime mode, deployment strategy
  selector or machine trigger; rollback is a later explicit deployment of the
  protected digest.

### Container tables and technical identifiers

- Container listings use fixed column proportions and wrapping so long image
  references or port lists no longer squeeze names and state out of the card.
  Docker's compact health detail is shown on a secondary line instead of
  widening the State column.
- Digest-pinned image references in listings show the readable repository or
  tag first, with a short digest underneath; bare immutable image IDs use
  Docker's short form. Full values remain available in tooltips, and detail
  pages continue to show complete technical identifiers.
- Detail and property tables use a consistent fixed layout: row labels keep a
  bounded share of the width and long values wrap instead of stretching the
  table or overflowing narrow screens.

## 0.9.0

This minor release adds bounded Server resource operations, a host-maintained
local image build catalog and reviewed unused-volume cleanup. It also moves the
toolchain to Bun 1.5, refreshes image security pins, and includes a client,
form and HTML hardening pass without adding a runtime dependency.

### Upgrade notes

- No configuration migration or stack file change is required. Existing Compose
  directories, containers, images and volumes are untouched by upgrading the
  panel.
- Building the image or running the development gates now requires Bun 1.5.0
  or newer. The published image already contains it.
- Local image build recipes are opt-in host files below
  `<stacks directory>/.compose-panel/image-catalog/`; the Frappe LMS file in
  `examples/image-catalog/` is a copyable example and is not installed or
  updated automatically.

### Server resources and Docker storage

- Server resources: the Server page shows non-loopback interface addresses in
  selectable fields with optional clipboard copy, classified only as public or
  private ranges; no outbound IP probe or reachability claim. The full IPv6
  link-local `fe80::/10` range is hidden ([ADR 0068](docs/adr/0068-server-resources-and-image-build-recipes.md)).
- Local image build catalog: the administrator can add one TOML file per
  recipe under the stacks directory; valid scripts are visible and copyable on
  the Server page, with malformed files reported as warnings. Frappe LMS 16 is
  only a documented example. The panel never executes scripts; they are run
  deliberately in an operator SSH session.
- Docker volumes: the detailed storage inspection now lists volume size,
  current container references and Compose project labels. Exact unused local
  volumes can be selected (never preselected), reviewed by name and creation
  timestamp, and removed one at a time after fresh identity revalidation, with
  per-volume results, no `--force`, no bulk prune and no scheduler ([ADR 0068](docs/adr/0068-server-resources-and-image-build-recipes.md)).
- A volume removal run whose inventory becomes unreadable stops as `unknown`
  and marks the rest unprocessed instead of continuing or reporting success.

### Interface hardening and architecture

- The browser script moved from a hand-maintained `public/app.js` to strict
  TypeScript modules under `src/client/`, bundled unminified by `Bun.build`;
  CI and `bun run verify` prove the committed bundle matches its sources.
  Copy buttons now restore their original distinct labels after repeated
  clicks.
- Server-rendered pages use the dependency-free safe HTML template framework:
  dynamic strings are escaped by construction, page assets are carried with
  fragments, and feature views live under `src/features/` instead of the shared
  chrome module.
- Browser form POSTs behind the session gate share one tested guard prologue
  for Origin, bounded body size, CSRF and session liveness. Route-guard tests
  cover individual guard failures and two combined-failure cases, asserting the
  expected statuses, no Docker calls, and unchanged non-audit files under the
  stacks directory.
- The managed-site form uses the structural Standard Schema contract through
  the framework adapter, redisplaying raw values with a top summary and inline
  field errors. Log snapshot rendering was hardened at the same time.
- ADR 0067 records the builtin-first dependency policy: runtime dependencies
  stay at zero by default, Bun native APIs are preferred, and `src/framework`
  plus `src/client` stay dependency-free. A read-only `bun run test:coverage`
  diagnostic is available locally, without a CI threshold.

### Security

- The image moves the Docker CLI to 29.10.2, built with Go 1.27.5, which fixes
  the five fixable HIGH Go standard-library findings at `usr/bin/docker`
  (CVE-2026-97044, CVE-2026-97047, CVE-2026-97048, CVE-2026-97049,
  CVE-2026-97053) from the 2026-12-19 Trivy report.
- The image pins `login.defs` and `passwd` 1:4.17.5-0+deb13u1 over the Bun
  base for CVE-2026-150246, the fixable HIGH Debian finding in the same report,
  in the existing early apt step (ADR 0038). No Trivy exception is added.
- Compose 5.8.1 and Buildx 0.39.1 remain the newest releases on 2026-12-19 and
  still embed Go 1.27.4 and `golang.org/x/net` v0.60.0/v0.62.0. Temporary
  scoped exceptions cover the remaining CVE-2026-97044, CVE-2026-97047,
  CVE-2026-97048, CVE-2026-97049, CVE-2026-97050 and CVE-2026-97053 findings at
  both plugin paths until 2027-02-19 (ADR 0066); the existing CVE-2026-78661
  and CVE-2026-17106 exceptions stay as decided.

### Toolchain and validation

- Toolchain: Bun 1.5.0 (image `oven/bun:1.5.0-slim`, CI, release and Pages
  workflows, `engines.bun >=1.5.0`), `@types/bun` 1.5.0. The base image digest
  and every pinned `bun-version` move together. The Bun 1.5 breaking changes
  were reviewed: tests already await async matchers and use no module mocks;
  `bun check` and `bun fmt --check` pass unchanged.
- Quality gates: `bun lint` is a release command in Bun 1.5 and now runs in
  `bun run verify` and CI with the default rules, failing on warnings. The
  first run's findings (dead assignments, unused imports, an untyped container
  row, unnecessary escapes) were fixed; type-aware rules stay off because their
  findings are dominated by interface-required async stubs in tests.
- The disposable maintenance lab covers real image and volume inventory,
  explicit image removal, unused-volume removal and in-use protection. It
  remains opt-in and is not run against production Docker resources.

## 0.8.0

This minor release declares managed websites stable, replaces opaque image
pruning with explicit image reclamation, adds the declaration and `.env`
promotion foundation for digest-pinned deployment, and records the rollout
proxy exploration. It adds no runtime dependency.

### Upgrade notes

- `COMPOSE_PANEL_MANAGED_SITES_ENABLED` is no longer read. A valid per-stack
  `compose-panel-site.json` manifest is the only managed-site opt-in; ordinary
  stacks ignore `site/` internals even when such a folder exists. Remove the
  obsolete variable and review manifests and machine verifier files under
  `site/private/` on a host where managed sites had been explicitly disabled
  ([ADR 0063](docs/adr/0063-managed-sites-stable.md),
  [upgrade note](docs/deployment.md#upgrade-and-rollback)).
- `scripts/host-ops.sh managed-sites on|off` is removed with the flag.
- The Server page no longer offers dangling or unused image prune buttons.
  Images are classified and removed only by explicit selection of canonical
  immutable IDs after review; the fixed build-cache prune remains
  ([ADR 0064](docs/adr/0064-explicit-image-reclamation.md)).
- `COMPOSE_PANEL_MAINTENANCE_TIMEOUT_MS` bounds either one build-cache prune or
  the global budget of one selected-image removal run.

### Managed websites

- Managed sites are stable. **New site** and the per-stack site card are always
  available, while a stack remains ordinary until a valid manifest exists; an
  invalid manifest is refused instead of being treated as absent. Ordinary
  stacks keep their generic admission rules even if they contain a
  `site/private` folder, and no managed-site card or acknowledgement route is
  derived from those files.
- Removed the global enable flag, its configuration entry, its startup
  warning path and the host-ops toggle command. Documentation now defines the
  manifest as the sole per-site opt-in.

### Explicit image reclamation

- One shared classifier in `src/image-storage.ts` categorizes local images as
  Used, Desired, Protected or Reclaimable, while keeping Recent and Unknown
  honest. Declared images are resolved from each stack's effective Compose
  configuration; `compose-panel:rollback` is resolved through Docker image
  inspection and protected alongside declared and used images. An incomplete
  classification blocks removal instead of risking an image a stopped stack
  still needs.
- The Server page lists images with state, size and short ID, pre-selects
  Reclaimable entries for review and shows each exact reference before removal.
  The confirmation submits canonical `sha256:<64 hex>` IDs; each ID is
  revalidated immediately before `docker image rm --no-prune <id>`, with no
  `--force`. `--no-prune` prevents implicit removal of untagged parent images.
- One removal run shares a global deadline across listing and revalidation,
  reports Removed, Skipped, Refused or Unknown per selected image, and keeps the
  engine lock only for an unconfirmed exit. Nothing is replayed after a crash.
- Added unit coverage for classification, protections, canonical identities,
  incomplete sets and per-image outcomes, plus opt-in disposable Linux lab
  scenarios for real Docker protections and parent preservation.

### Digest deployment foundation

- Implemented the first slice of [ADR 0065](docs/adr/0065-digest-deploy.md):
  strict service declaration validation (`panel.deploy.enabled`,
  `panel.deploy.repository`, `panel.deploy.digest-env`), exact `.env` value
  promotion that preserves every other byte, and the provider projection for
  effective image and hash facts. No route, UI, pull, container change or
  rollback point is advertised yet; the manual deployment operation, protected
  recovery point and stack-scoped CI trigger remain the next vertical changes.
- Added an opt-in differential test against the real `docker compose config`
  parser for the `.env` scanner and promoted output.

### Documentation and validation

- Updated product limits and roadmap: removed resolved Basic Auth/Bearer and
  image-prune limitations, reconciled mono-admin and host-visibility wording,
  and reduced the roadmap to remaining work only so it no longer duplicates the
  changelog, ADR and product contracts.
- Documented the rollout proxy exploration and its missing lab checks: both
  Caddy dynamic upstreams and Traefik require a Docker API socket consumer, and
  failed-candidate-behind-proxy and panel-process-kill scenarios remain to be
  tested ([exploration](docs/validation/rollout-proxy-exploration-2026-12-15.md)).
- Updated architecture and security documentation to describe the explicit
  image classifier, canonical IDs, revalidation, global budget and per-image
  outcomes.
- The project test suite, typecheck, formatting and documentation build pass.
  On 2026-12-15 the opt-in maintenance lab passed on a disposable Docker 29.9.0
  daemon (containerd image store), and the Compose `.env` differential test
  passed on Linux with the installed Compose plugin. These suites remain
  opt-in and are not run in unattended CI. The classic image-store untagged
  parent preservation scenario needs a classic-store daemon; on containerd no
  parent image record exists, and unit tests assert `--no-prune` on every
  removal command.

## 0.7.2

This patch refreshes the image's security pins and makes Docker maintenance
easier to follow; the browser tab now names the panel instance.

### Security

- The image pins openssl, libssl3t64 and openssl-provider-legacy
  3.5.10-1~deb13u1 over the Bun base. This fixes the two fixable HIGH findings
  in the 2026-12-07 Trivy report (CVE-2026-107494, CVE-2026-124709) without a
  blanket upgrade, following the targeted-pin policy in ADR 0038. No Trivy
  exception is added.
- The image pins libc6 and libc-bin 2.41-12+deb13u6 (CVE-2026-136270) and
  moves the Compose plugin to 5.8.1, which embeds github.com/klauspost/compress
  v1.20.5 (CVE-2026-116591). Both were fixable HIGH findings in the 2026-12-11
  Trivy report. Compose 5.8.1 still declares golang.org/x/net v0.60.0; the
  symbol check was repeated on the 5.8.1 binary and the existing
  CVE-2026-78661 exception stays as decided.

### Interface

- Show disk usage has its own deadline, `COMPOSE_PANEL_DISK_USAGE_TIMEOUT_MS` (30 s by default), instead of the 10-second diagnostics deadline it shared with `docker info` and `docker stats`. A host with a large build cache gets three times as long before the read is reported as "Docker did not answer in time"; a read slower than the deadline still ends with that note.
- Starting a Docker prune lands on the maintenance card, with a single running note instead of a second notice at the top of the page. The card shows how long the run has been going and reloads by itself when it ends, so the outcome appears without a manual refresh; without JavaScript, Refresh status still works.
- Docker maintenance estimates the item count and reclaimed space for each scope from one on-demand `docker system df -v` read. Docker rounds the reported sizes, and the actual prune can produce different results.
- The browser tab title shows the panel instance name, so several open panels can be told apart. It defaults to the machine host name (the Docker host's name with the supported host-network deployment); set `COMPOSE_PANEL_INSTANCE_NAME` to a shorter or friendlier name. The value is display-only and escaped before it reaches the title.

### Toolchain

- Test discovery prunes `private/**` (`bunfig.toml`), so a local checkout kept
  there no longer fails `bun test` with imports that do not exist in the
  project. Only `tests/` is discovered.

### Validation scope

- The project suite, typecheck and formatting checks pass. The installer and
  managed-site code are unchanged in this patch, and the gated fresh-host rows
  in the [installation guide](docs/installation.md#verification-before-release)
  were recorded on 2026-11-27; they were not rerun for this release.
- The [Kiri read-only trial](docs/validation/kiri-engine-2026-11-30.md) is kept
  as an observation, not as support: Docker remains the target, and no harness,
  script or product branch is added.

## 0.7.1

This patch release hardens managed-site machine routes and the HTTPS installer
workflow.

### Security

- Machine clients can send `X-Compose-Panel-Token` alongside Caddy Basic Auth.
  Deploy and backup retain separate site-scoped verifiers and the existing
  Bearer format. Keep the proxy's IP allow-list and Basic Auth on every route.
  New installer HTTPS configurations filter the token from Caddy's default
  logger, including upstream errors. Existing installations must review their
  proxy log filters before sending the dedicated header. See the
  [HTTPS CI setup](docs/deployment.md#trigger-a-deploy-from-ci).
- Repeated invalid tokens can no longer lock out valid machine credentials.
  The failure counter is bounded and tracks only enabled operations. Machine
  refusals have a separate audit budget that reserves room for sign-in
  failures and authenticated activity.
- The managed-site machine routes now live in one module. Browser and machine
  routes continue to share the same locked deploy and backup operations.

### Installer

- `scripts/host-ops.sh` adds three explicit day-two commands: rotate the panel
  administrator password through the running image, rotate the Basic Auth
  password of one HTTPS site (keeping the installer's stored hash in sync for
  the panel domain), and toggle the managed-site flag. Each command keeps a
  timestamped backup and refuses anything outside those actions.
- HTTPS password rotation streams the credential to a local TLS probe and
  restores the previous configuration if validation, reload or verification
  fails. An already-selected managed-site setting skips panel recreation.
- `install.sh --version X.Y.Z` uses the trusted checkout's release registry
  to pin the image digest in the production Compose file. The optional pin
  path requires Python 3. See the [installer guide](docs/installation.md).
- Debian 13 (trixie) amd64 is validated: a reset VPS ran the published 0.7.0
  image through a fresh installer install with HTTPS and Basic Auth, then
  `doctor.sh --production`, a reboot and a rerun that kept the same settings
  bytes and the same panel container.

### Interface

- The Docker maintenance buttons on the Server page are laid out as one spaced
  list, and the Stacks header buttons (**New site**, **New stack**) no longer
  touch: both groups were rendered without a gap.
- The empty Stacks card spans the page like the cards below it; only its text
  keeps the readable line length.

### Validation scope

- This patch uses the installer fixtures and the disposable Caddy TLS
  integration. The fresh Debian 13 and Ubuntu 26.04 host runs documented in
  the installation guide were performed for 0.7.0.
- The release gate is one fresh-host run on the newest Debian stable and the
  newest Ubuntu LTS on amd64 ([ADR 0060](docs/adr/0060-host-installation-validation-scope.md)).
  Debian 12 and arm64 stay supported as best effort: the installer still accepts
  them and the shared checks cover them, but they are no longer listed as
  pending release checks, and the checklist says what is proven for each row.

## 0.7.0

Released 2026-11-27. This release adds curated Compose recipes (LibreDB Studio
first), the database-explorer link on managed sites, and the managed-site pilot
hardening recorded on a real host. The test suite, typecheck, formatting and
documentation build are green; the image is published for `linux/amd64` and
`linux/arm64` from the tagged commit. The only partial checklist line is the CI
deploy through the installed TLS proxy: Basic Auth and the bearer token share
`Authorization`, so the proxy answers before the panel sees the request.

### Hosting recipes

- Curated Compose recipes (ADR 0058): **New stack** lists a reviewed starting
  point for a complementary hosting service, LibreDB Studio 1.3.0 first. Opening
  `/new-stack?recipe=libredb` only pre-fills the existing form - a digest-pinned
  image, a loopback port, SQLite storage and a strict auth bootstrap that
  requires `ADMIN_PASSWORD` and `JWT_SECRET` - and the submission then goes
  through the ordinary creation checks. No secret is generated, no port is
  allocated, no domain is attached and no lifecycle is added: the stack is
  ordinary once created, and there is no catalogue or remote registry.
- The LibreDB guide now matches 1.3.0: a pinned digest and its upgrade
  procedure, `stop_grace_period`, the documented `ALLOW_CUSTOM_CONNECTIONS`
  switch (and why it requires a seed file), a private Caddy route instead of the
  public Domains card, and the `/?connection=` and `/n=` link forms.

### Managed sites

#### Pilot status and hardening

- The managed-site real-host checklist is recorded in
  [the validation record](docs/validation/managed-site-pilot-2026-11-27.md):
  eleven of twelve lines pass and CI through the installed TLS proxy stays
  partial for the Basic Auth/Bearer conflict. The first run used a local build;
  the published 0.7.0 image was then installed by digest
  (`sha256:cc15ece0…`, revision `5a1da24e…`) through the installer, the panel
  reran and the host doctor passed. The pilot stays off by default.

- Tool images that read credentials or write a release are now pinned by digest
  as well as by tag: `restic/restic:0.18.0`, `composer:2.10.3` and `mariadb:11`
  (ADR 0057). A moved registry tag can no longer silently replace the code that
  receives the Restic password, the database credential or the Composer lock.
  The gateway and PHP runtime stay on their tags because **Pull + up** is their
  documented update path; the Composer install is now described as running as
  the staging-tree owner (uid 0 under the supported root deployment) inside a
  capability-dropped container, not as an unprivileged Unix user.

- Managed sites: a site whose `current` pointer and served revision disagree is
  reported on its card, with the exact recovery commands for that site; the
  card also explains that acknowledging an unconfirmed deploy resumes and
  repairs nothing. Both facts are read again on every render, so the operator
  can verify the state after the documented host repair. Found on the real host.

- The backup documentation now states that the repository must survive the loss
  of the site host: either an independent endpoint, or a provider snapshot that
  is replicated off that host and includes the repository. A separate DNS name
  or a TLS proxy on the same machine is not enough, a local repository does not
  protect against a compromised host, and the panel cannot verify either path.
  On the validation host the repository resolved to the site host itself.

#### Creation, release and deploy

- Managed sites (ADR 0042): the creation form. With
  `COMPOSE_PANEL_MANAGED_SITES_ENABLED=true`, **New site** renders a trusted
  `compose-panel-site.json`, a deterministic `compose.yaml`, an Nginx gateway
  policy and a pinned OPcache policy from bounded fields: folder, site ID,
  project, a port in 41000-41999, one pinned PHP channel, a Git URL/ref and
  optional paths below `shared/`. **Preview files** writes nothing; **Create
  site** builds the complete tree in a hidden draft, validates the generated
  Compose file there, refuses a known Docker project or a port declared by
  another managed site or published by a running container, and publishes the
  draft with one rename so an interrupted creation is never a stack the panel
  can operate. No image is pulled, no code is fetched and no container is
  started. **Publish baseline** is a separate retryable operation under the
  stack lock: it re-checks the effective project/profile, refuses while Docker
  reports a running (or unprovable) service, fetches the first immutable release
  and switches `current` without touching a container. Up, Start, Restart and
  Pull + up are refused for a managed site until a baseline is provable.
  Generated files are compared byte-for-byte in the operation admission hook
  (under the lock); drift refuses every Compose action, deploy, baseline,
  rollout and app action and names the file, and reads/writes anchor the
  `generated/` directory. Raw save is refused for a managed site and whenever a
  manifest exists but cannot be used; a valid opt-in stack keeps its editor.
  **Regenerate generated files** is the only explicit repair; a port change is
  refused while another site or container reserves it or a Caddy domain still
  routes to the site, and Down is refused while a domain is attached. Declared
  persistent paths resolve to `<stack>/site/shared/...` and stay operator-owned.
  The generated gateway resolves the runtime through Docker DNS at request time,
  so a runtime recreation with a new IP does not leave the kept gateway dialing
  the old address. The manifest gains the managed-only `gateway.port` field and
  only accepts the pinned channel images.

- Managed sites (ADR 0042, ADR 0043): the ownership model and the bounded Git
  release lifecycle are accepted as pilot contracts, with a disposable lab that
  proves the bind-mount release layout without the panel - two revisions, the
  atomic `current` switch, the forced runtime recreation that alone makes the
  running PHP process follow it, a probed rollback, the effective mounts, the
  probe format and a front controller answering the same SHA. The lab
  (`scripts/managed-sites-lab/run.sh`, `bun run test:managed-sites:wsl`) copies
  its fixtures into the site instead of mounting them from the checkout, so the
  runtime really loads the pinned OPcache policy, and it checks that an
  unprivileged UID can read a release while `private/` and `staging/` stay
  closed. `ComposeProvider.recreateService` gains an explicit `force` option,
  unused by the self-update path.

  The pilot now has the pieces of the manual deploy: a strict manifest parser,
  an effective-profile check over every service, a bounded Git adapter (fixed
  executable, neutralised environment, HTTPS only, full-SHA resolution,
  symlink/submodule refusal, immutable publication under
  `site/runtime/releases/<sha>`) and a `deploy` operation with a verified
  baseline, an atomic pointer switch, a forced runtime recreation, a fixed
  41-byte revision probe, a probed rollback, an attempt marker that blocks
  modifying operations until acknowledged, and a loopback-only route behind
  `COMPOSE_PANEL_MANAGED_SITES_ENABLED` (default off). The Git adapter caps the
  transfer while it runs (object-store polling and a process abort) and
  preflights free space before the fetch and the checkout. The marker is kept
  from the first stop until the gateway is confirmed serving the expected
  release; a failure before the switch restarts it and proves the baseline, and
  the rollback repeats stop/switch/recreate/start/probe with both the container
  ID and image ID checked. Admission and acknowledgement run under the stack
  lock, and the acknowledgement is bound to the displayed attempt ID. The
  disposable two-commit suite (`tests/managed-site-e2e-linux.test.ts`,
  `bun run test:managed-sites-e2e:wsl`) now drives that code against a real Git
  repository and a real Compose project on its own Docker-in-Docker daemon: two
  commits deploy, the SHA already proven active is a no-op, the previous release
  deploys again, a changed project and a parent bind are refused before any
  mutation, and two SIGKILLs (after the gateway stop and after the pointer
  switch) leave the attempt marker, pointer, containers and probe in the state
  the operator must inspect. A second Compose project stays untouched.

- Managed sites (ADR 0045): optional Composer preparation. A managed site may
  declare `build: { kind: "composer" }` (checkbox on **New site**), and every
  release - the baseline and each deploy - is prepared before publication. An
  offline, read-only `composer validate` refuses a stale lock, then one
  disposable digest-pinned `composer:2.10.3` container (the first 2.10 release
  fixing CVE-2026-59944) runs `composer install --no-scripts --no-plugins` with
  only the staging tree mounted. It runs as the staging-tree owner, read-only,
  capability-free and bounded in time, output, memory, CPU and PIDs; its home
  and cache live on a bounded tmpfs and it receives no secret, Docker socket or
  production mount. The repository must commit `composer.lock` and not
  `vendor/`; `composer.json` and the lock's `platform-overrides.php` must both
  match the channel, because that is the platform install actually verifies. A
  250 ms byte and file-count monitor aborts a runaway install. A failure removes
  only the attempt and leaves the active release untouched; an unprovable
  container removal keeps the attempt and reports an unknown outcome. SIGTERM
  aborts the build before the operation drain. Registry credentials and private
  packages remain out of scope.

#### Databases and backups

- Managed sites: attach one existing database (ADR 0048). A manifest v2 may
  declare `database: { kind: "existing", engine: "mariadb" | "mysql" |
  "postgresql", network: "<external network>" }`. Generated sites add a
  `required: false` env-file reference to the fixed private
  `site/private/database.env` and join only the runtime service to the declared
  external network; the gateway stays on the project network. The profile
  refuses any other external network, and Up, Pull + up, Start, Restart,
  Rollout and Deploy refuse until the operator-owned env file is a regular
  `0600` file owned by the panel account. The panel never connects to the
  database, runs SQL, stores a credential, reads the env-file values or adds a
  database client. Migrations and live restores remain out of scope; the
  optional dump belongs to the manual backup below. The disposable MariaDB
  fixture passed (a record survives deploy and rollback, and site A cannot read
  or write site B), and the real-host SQL backup used one attached MariaDB.

- Managed sites: a version 4 manifest may declare `databaseExplorer`
  (`label` and scalar `query`) and the site card shows the same **Explore the
  database** link as an ordinary stack (ADR 0059). The declaration is UI-only:
  the panel reads it from the manifest and never writes it into the generated
  Compose file, so no site needs regeneration and the drift check is unchanged.
  It uses the ADR 0027 validator and bounds, belongs to `owner: "managed"`, and
  a version 4 manifest keeps the optional `database`, `backup`, `ci` and `build`
  blocks.

- Managed sites: manual offsite backup (ADR 0049). A manifest v3 may declare
  `backup: { kind: "restic", repository, sql? }` with a `rest:https` repository
  (or `rest:http` on a loopback/single-label private host) and, optionally, one
  MariaDB database. **Back up now** copies only the declared persistent roots
  into a private staging tree with no-follow reads, quotas and SHA-256
  inventory, runs one bounded `mariadb-dump` container through the fixed
  `database.cnf` option file for that database and one digest-pinned Restic
  container, then accepts only the snapshot id that `restic snapshots` and
  `restic ls` read back. Credentials stay in fixed `0600` files under
  `site/private/backup/` that the panel checks by metadata and never reads. A
  proven failure clears its marker; a timeout or unverifiable upload keeps it
  until the operator acknowledges it. No scheduler, retention automation,
  snapshot deletion or live restore is added.

- A timed-out backup or restore now leaves a named Restic container instead of
  an anonymous one. The upload and restore containers use a fixed `--name`, and
  the failure path runs `docker rm -f` on that exact name, so an upload cannot
  keep running after the panel reports an unknown outcome. Regression tests
  assert the `--name`/`rm -f` pair.

- Managed sites: verified restore into isolation (ADR 0049). **Verify and
  restore** takes one exact snapshot id (never `latest`), checks that the
  repository returns it for this site and reads its bounded manifest, then
  extracts into a new private directory under
  `site/private/backup/restore/<attempt>/`. Every file must match its recorded
  size and SHA-256; links, special files, unexpected or missing entries refuse
  the restore. A SQL snapshot is imported into a fresh MariaDB container on a
  new internal network with an empty root password, no production credentials,
  no production network and no published port; one fixed table-count query
  verifies it and the container and network are removed. The live site is never
  overwritten. The disposable fixture dumps a MariaDB record, deletes it from
  the live database, restores it, and reads it back from the restored copy while
  the live database still reports the deletion.

- Managed sites: read-only retention preview (ADR 0052). A managed manifest v3
  may declare `backup.retention` with `keepLast`, `keepDaily`, `keepWeekly` and
  `keepMonthly`. **Preview retention** starts one lock-held
  `retention-preview` operation that runs the pinned Restic `snapshots` and
  `forget --dry-run` with exactly those counts, cross-checks that every site
  snapshot is accounted for, lists the removal ids and warns when the last good
  or last verified snapshot would be removed. It deletes nothing, stores no
  preview, adds no deletion credential and never passes `--prune`; the real
  prune stays an operator procedure with a separate maintenance credential. The
  real-host run found and fixed two defects before the preview worked: backups
  now pass a stable Restic `--host` (the site id), so every snapshot of one site
  shares a `host,paths` group, and the preview accepts the `null` keep or remove
  list that Restic 0.18 writes for an empty side (an absent or malformed list
  stays refused). A repository written before the fix keeps its old groups and
  needs one manual `--group-by paths` prune; the off-panel dry run, prune,
  `restic check --read-data` and restore then agreed with the panel and left the
  protected ids in place.

- Managed sites: read-only snapshot inventory (ADR 0053). A site card links to
  `GET /stacks/<stack>/backup/snapshots`, which runs the pinned Restic client's
  `snapshots --json --no-lock --tag site:<id>` once, reuses the retention
  inventory parser and shows only the ids and timestamps, newest first. The page
  runs no `forget`, `prune` or snapshot id, takes no lock, stores nothing and
  accepts no query value except one exact id, which pre-fills the existing
  restore form. Missing credentials, a missing backup block, a pending deploy or
  backup marker and a failed reply refuse before any container runs. The
  real-host run listed the same ids as `restic snapshots --tag site:<id>`, and a
  restore chosen from the page left the repository unchanged.

- Managed sites: read-only repository check (ADR 0054). **Check repository** on
  the site card starts one lock-held `repository-check` operation running the
  pinned Restic `check --no-lock --read-data-subset 32M`: the repository
  structure plus a random 32 MiB data sample. It accepts only exit code 0 with
  Restic's own clean line, maps codes 1, 10, 11 and 12 to fixed messages, and
  renders neither stdout nor stderr, which name pack files and print repair
  commands. It never passes `--read-data`, `forget`, `prune`, `unlock` or a
  repair command, and it stores no result and adds no credential; a full data
  check and the restore proof stay on the maintenance host. The real-host run
  matched a full `restic check --read-data` on the same repository and added no
  lock object or snapshot; a damaged repository remains untested.

#### Machine triggers

- Managed sites: CI-triggered deploy (ADR 0050). A managed manifest v3 may
  declare `ci: { kind: "token" }` and provision the fixed digest-only
  `site/private/ci/deploy-token.sha256` verifier. `POST
  /api/managed-sites/<stack>/deploy` accepts one bearer credential, a body bound
  to 8 KiB with exactly the tested 40-hex SHA, the configured ref, a nonce and
  an ISO timestamp within 300 seconds, and reuses the manual deploy under the
  stack lock. The nonce is consumed once and kept in a durable bounded record;
  a moved branch is refused after the fetch and before anything is stopped. A
  bounded `GET` reports the last attempt. The panel stores only the digest,
  never the token, and adds no scheduler or webhook registry. The real-host run
  accepted the tested SHA, refused a stale one after a new commit, refused a
  replayed nonce and answered `401` after the verifier was revoked, with the
  active release unchanged. The reviewed TLS proxy path stays partial because
  its Basic Auth and the bearer token share the `Authorization` header.

- Managed sites: timer-triggered backup (ADR 0051). A managed manifest v3 may
  declare `backup.trigger: { kind: "token", everyHours }` and provision the
  separate digest-only `site/private/backup/trigger-token.sha256` verifier.
  `POST /api/managed-sites/<stack>/backup` accepts one bearer credential and a
  body bound to 8 KiB with exactly a nonce and an ISO timestamp within 300
  seconds, then reuses the manual backup under the stack lock. A separate nonce
  is consumed once; the durable bounded `trigger-state.json` records the last
  attempt, the last good snapshot, the last verified restore and reports
  `overdue` from the last success and the declared interval. The panel runs no
  timer, deletes no snapshot, stores only the digest and adds no notification or
  retention automation. The real-host run drove it from a real systemd timer,
  reported overdue after the timer was stopped, and answered `401` after the
  verifier was revoked; rotating the verifier answered `200` and a replayed
  nonce answered `409`.

### Installer and host

- The installer waits up to 15 minutes for the dpkg lock instead of failing
  after one, because a fresh image can still be running `unattended-upgrades`.
  `COMPOSE_PANEL_APT_LOCK_TIMEOUT` (60-3600 seconds) overrides it; the first
  step prints the bound, and no APT timer or lock file is touched. It also
  compares its own settings key by key instead of byte by byte, so a documented
  flag added by hand (`COMPOSE_PANEL_MANAGED_SITES_ENABLED`) no longer makes
  every later run refuse; a managed value changed by hand is still refused and
  named.

- The installer compares the APT source files it found with the paths it owns in
  the shell instead of combining `grep -e` and `grep -f`, a combination that
  differs across GNU grep versions. Its error path and the foreign-file refusal
  are unchanged.

- Installer: Debian 13 (trixie) and Debian 12 (bookworm) are supported targets
  next to Ubuntu 24.04/26.04, on amd64 and arm64 (ADR 0033). The supported-host
  table validates distribution, release and codename together, and Docker's APT
  repository follows the detected family (`/linux/debian` or `/linux/ubuntu`).
  A read-only check verifies that `unattended-upgrades` allows this release's
  security origin, accepting both Ubuntu's `Allowed-Origins` and Debian's
  `Origins-Pattern`, and only warns without rewriting an administrator policy.
  Ubuntu 26.04 amd64 is recorded in the 2026-11-27 run; the Debian rows of the
  disposable VM checklist are still pending.

### Configuration

- The environment examples are split by audience. `deploy/compose-panel.env.example`
  is the minimal Compose operator file, `.env.example` is the minimal manual or
  local file, and `docs/configuration.md` is the full reference: operator
  settings, integrations, advanced tuning, security relaxations and internal
  seams. The examples link to it instead of repeating tuning, test seams and
  historical migration comments. `COMPOSE_PANEL_COMPOSE_ENGINE` and
  `COMPOSE_PANEL_DOCKER_PATH` stay supported but are documented as internal
  rather than presented as user settings. The managed-site flag stays a
  temporary deployment gate; no settings file, in-panel toggle or per-flag host
  script is added. Defaults are unchanged.

### Panel

- Sign-in: reuse the login CSRF token across tabs (ADR 0055). Two sign-in tabs,
  or a wrong password in one tab, no longer invalidate each other: the page
  reuses a well-formed `cp_csrf` value and mints one only when the cookie is
  missing or malformed. The cookie/form equality, constant-time compare, Origin
  check and cookie attributes are unchanged.

- Targeted pull (ADR 0041): `Pull` accepts one validated service from the
  Services table, so a corrected runtime image can be downloaded on its own and
  applied with **Up** on that service. Same lock, audit, SSE and `build:`
  exclusion as the stack-wide action; no container is touched. An explicit Pull
  now runs with `--policy always`: a versioned tag that is already present is
  refreshed even when the service declares `pull_policy: missing` (or `never`),
  which previously made the action succeed without downloading anything.

- Remote image check (ADR 0041, part B): the Services card has a **Check**
  button that asks each tracked registry whether its tag still resolves to the
  digest Docker recorded locally, through `docker buildx imagetools inspect`
  (pinned in the image, with a writable Buildx state directory so a read-only
  `DOCKER_CONFIG` credentials mount keeps working). Explicit, one check at a
  time for the whole panel, a 30-second budget and the last result in memory
  only. `build:`, digest-pinned and image-ID references are not checked; active
  profile services are included; every uncertainty keeps a reason (no local
  digest, ambiguous local digest, not found, unauthorized, rate limited,
  timeout, unsupported). On the classic store a single `RepoDigests` entry is
  only used when the reference is the image's only tag of that repository. A
  result is published only when the generations, references and local digests
  are unchanged; otherwise it is discarded, and any started mutation drops every
  stored result because a tag can be shared by several stacks. When the container
  still runs the previous image, the row keeps **Update ready** and never claims
  **Up to date**. No cache, no credential UI, no scheduler, no CVE claim.

- Docker maintenance (ADR 0040): the Server page can prune the build cache,
  dangling images or unused images older than a week, in three fixed scopes. No
  feature flag: the card is always available, but nothing runs without a
  confirmed POST. One run at a time, holding the engine against every stack
  mutation and refusing a self-update meanwhile; volumes, containers and
  networks are never removed and nothing is scheduled. A timeout or an
  unconfirmed exit stays unknown, and reclaimed size is best effort.

- HTTP: allow 60 seconds of socket inactivity so the Server page's sequential,
  bounded Docker reads (including on-demand disk usage) can return a result or
  an unavailable warning instead of a connection reset / proxy 502. Docker
  command deadlines and output limits are unchanged.

- Services: move the recreate-pending marker below the container state, leaving
  the Actions column for buttons. Information tips use native popovers in the
  browser's top layer, avoiding clipping by tables, with viewport-aware
  placement when JavaScript is available.

- Container inspection: show each attached network's name, IPv4 and DNS names
  (falling back to aliases on older Docker responses). Only these fields are
  projected from the existing inspect response; no new Docker call or mutation
  is exposed (ADR 0037).

- App actions: new `exec` runner (ADR 0036). An action declares its own fixed
  `command` (a bounded argv, no shell) in the manifest the source names with
  `manifest: composer.json` or `package.json`, so an image needs no Composer, npm
  or Bun to expose actions. Script runners refuse a `command`; `exec` refuses an
  action without one. The catalog revision covers the command and the manifest.

- Rollout (optional, off by default): a service that declares
  `panel.rollout.enabled: "true"` gets a **Rollout** action. The panel starts a
  second instance without recreating the old one, waits for it to become healthy,
  optionally drains the old one through a fixed marker, then stops and removes
  only the old container (ADR 0035). Cleanup of the candidate is conditional
  before the first drain attempt; after it, the panel reports an intervention
  and keeps the candidate. No persistence, no automatic rollback, no crash
  recovery. The existing Caddy site integration is not compatible with this
  rollout because it targets a published loopback port.

- Stack page: the Services table fits the card instead of scrolling
  sideways, so the per-service actions stay visible. The health check is a
  badge next to the run state (only for services that declare one) instead of
  its own column with *Not configured* cells; a bare `sha256:` image ID is
  shortened to 12 characters, with the full ID as a tooltip; long image
  references wrap.

- Logs: with JavaScript, stack and container logs are shown one row per line,
  with the service and time in a muted header above full-width messages,
  including on narrow screens. A prefix identical to the previous
  line's (a stack trace, a burst in the same second) is hidden but still
  copied. Without JavaScript, the plain-text snapshot is unchanged.

- Operations: Pull and Up no longer flood the live output with one line per
  layer progress update. Repeated `Downloading`/`Extracting` lines of a layer
  are shown at most every 5 seconds; layer state changes, warnings and errors
  are unchanged (ADR 0034). This also keeps the capped operation output for
  the end of the operation.

### Image, toolchain and CI

- Toolchain: Bun 1.4.5 (image `oven/bun:1.4.5-slim`, CI, release and Pages
  workflows, `engines.bun >=1.4.5`), which carries upstream security fixes;
  `@types/bun` 1.4.5. This supersedes the Bun 1.4.4 step; the base image digest
  and every pinned `bun-version` move together.

- Compose: pin 5.8.0 (apt `5.8.0-1~debian.13~trixie`, CI `COMPOSE_VERSION` and
  `COMPOSE_SHA256`) so the image and the CI `compose config` check stay on the
  same current release. It fixes CVE-2026-78669, so that Trivy exception is
  removed. This does not clear CVE-2026-78661: the module is still
  `golang.org/x/net` v0.60.0, but the advisory package `x/net/html` is not
  linked into the binary, which is now the documented basis of the exception.

- Image security: pin libzstd1 1.5.7+dfsg-1+deb13u1 over the Bun base for
  CVE-2026-124851, plus corrected apt/libapt-pkg7.0 and zlib1g packages
  (ADR 0038). This is the same targeted base-package fix: no blanket upgrade,
  no Trivy exception and no runtime updater.

- Image security: accept CVE-2026-17106 only at the Buildx plugin path until
  2027-02-19 (ADR 0046). Buildx 0.39.1 still declares
  `github.com/moby/go-archive` v0.2.0, but the binary carries only that
  module's build-info line: the root extraction package named by the advisory
  has no symbol matches. No fixed `docker-buildx-plugin` exists yet (0.39.1 is
  the newest trixie package and upstream release), so the pin cannot move; the
  exception is re-decided at expiry. It is not a claim that Buildx is patched.

- CI: explicitly pin Trivy v0.76.2 for repository and image scans in CI and
  releases, replacing the action's v0.70.0 default. Accept CVE-2026-78661 only
  at the Compose binary path until 2027-02-19 (ADR 0039, amended): the finding
  is module-level, the vulnerable package is absent from the binary, and the
  exception is re-decided after repeating the symbol check. No fix has shipped
  (Compose v5.8.0 still declares x/net v0.60.0); it is not a claim that Compose
  is patched.

- Image: dependencies are installed with `--production`, so devDependencies
  (`@types/bun` and its type packages) no longer ship in the image. There are
  no runtime dependencies today: `node_modules` is empty.

- Tooling: TS and JS code is formatted with the built-in `bun fmt`
  (`bunfig.toml`: 4-space indentation, 140 columns; Markdown, YAML, JSON,
  HTML and CSS are excluded in `.prettierignore`). CI and `bun run verify` run
  `bun fmt --check`. The one-off reformat commit is listed in
  `.git-blame-ignore-revs`.

### Testing and lab

- Lab: seed the disposable daemon from the outer Docker cache (`alpine:3.20`,
  `registry:2`) and pull that base image only when it is missing. The lifecycle
  suite no longer fails on a Docker Hub rate limit, and the pull scenarios use
  images built inside the lab and served from a lab-local registry. The
  multi-platform digest assertion refreshes the base tag explicitly, because a
  cached tag can predate the registry's current one.

## 0.6.0

The installer and `setup-caddy.sh` were exercised on a disposable Ubuntu 26.04
amd64 VPS on 2026-11-27: fresh install, HTTPS with Basic Auth, the Caddy helper
socket, `doctor.sh --production`, a reboot and several reruns. The Debian and
arm64 rows of the [disposable VM
checklist](docs/installation.md#verification-before-release) are still pending;
until a row is recorded, try the installer on a disposable machine and prefer
the [manual deployment](docs/deployment.md) for an existing server.

- Security: Docker CLI 29.9.2 and Compose plugin 5.6.1 in the image (and
  Compose 5.6.1 in CI), both built with Go 1.26.10, which fixes
  CVE-2026-111943 in the Go standard library. Two Trivy exceptions for
  Compose (CVE-2026-78667, CVE-2026-97031) are fixed by the newer Go and
  removed. CVE-2026-78669 stays excepted until 2026-11-10: Compose 5.6.1 still
  ships `golang.org/x/net` v0.58.0.
- "Recreate pending" (ADR 0032): the stack page marks services that **Up**
  would recreate with the current Compose file and `.env` (Restart would
  not). It compares each
  container's `com.docker.compose.config-hash` label, read through
  `container inspect`, with `compose config --hash` in the stack's explicit
  project context; only service names and hashes are kept. Enabled with
  Compose 5.5.0 or later (`compose version --short` is now probed at
  startup); services joined to another container's namespaces or volumes,
  and any failed, partial or malformed read, show no marker. Inline `configs.content`
  changes are not hashed by Compose and are not detected.
- CI runs again on branch pushes: a `tags-ignore`-only push filter had
  disabled them since the hardening pass; the filter now lists branches.
- Documentation: [runtime settings through `.env`](docs/integrations/runtime-settings.md),
  a Compose convention to manage common PHP/Bun settings (and apply security
  mitigations) from the existing `.env` editor and **Up**, without
  runtime-specific panel code. It starts with a table of which path applies,
  and includes an emergency path for stacks that were not prepared (a
  PHP-FPM `-d` launch flag set in `compose.yaml`), how to read the check
  result, and what to verify when a value did not change. Troubleshooting has
  a new entry: "A `.env` change has no effect".
- Interactive Ubuntu Server 24.04/26.04 installer (ADR 0031), targeting amd64
  and arm64: official Docker/Caddy packages, a separate production Compose
  file using the published image, private SSH access by default and optional
  HTTPS with Basic Auth. Includes read-only preflight, configuration ownership
  checks, secret-safe hashing, Caddy rollback and helper setup via
  `--production`, plus `scripts/doctor.sh` for read-only diagnostics.
  Reruns repair recognized Caddy/backup and repository file permissions,
  refuse repository-search errors, and recognize update policy by content.
  Doctor checks installer hash permissions, actual container ports and the
  HTTPS authentication challenge.
  An installation takes the installer lock before its checks, and existing
  Caddy must be started with exactly that Caddyfile path (`--config FILE` or
  `--config=FILE`, the last one counting); `setup-caddy.sh` applies the same
  check. Panel health waits have an overall deadline, and panel identity
  inspections are bounded. A rerun starts an existing panel only after a
  successful inspection reports it stopped. An existing installation log is
  made root-only (0600) before it is reused.
  Ubuntu 26.04 amd64 was validated after this release (2026-11-27); the Debian
  and arm64 rows remain pending. See
  [installation](docs/installation.md).
- Caddy site management setup in one command (ADR 0030 amendment):
  `sudo bash scripts/setup-caddy.sh --check` lists what is in place and what
  would change, without changing anything; `--install` applies it after an
  explicit confirmation (`--yes` for automation). It compiles the helper from
  the running panel image (offline, same version, host architecture: no Bun
  on the host), installs the systemd units, appends the `import` line to the
  `Caddyfile` (backup, validation as `caddy`, reload, restore on failure),
  adds the two settings to `compose-panel.env`, then recreates the panel and
  checks it reaches the helper. Idempotent; supports only a host Caddy
  systemd service with `/etc/caddy/Caddyfile` and refuses other layouts,
  including Caddy in a container. Re-run it after a panel update to rebuild
  the helper. Like the Ubuntu installer, it never overwrites an existing
  `caddy-helper.socket` or `caddy-helper@.service` that differs from the
  checkout's copy (or is a symlink or not a regular file): `--check` reports
  it and `--install` refuses, also when such a unit appears between the
  checks and the write. **Upgrade note:** if a later release changes these
  units, review the installed unit and move it away before re-running
  `--install`.
- `deploy/compose.yaml` now always mounts `/run/compose-panel` read-only (an
  empty directory until the helper is installed), so enabling Caddy site
  management never requires editing that versioned file.

## 0.5.0

- Optional Caddy site management (ADR 0030): a **Domains** card on the stack
  page attaches a public domain to a service port published on `127.0.0.1`
  (TCP), and detaches it after an explicit confirmation. Off by default
  (`COMPOSE_PANEL_CADDY_ENABLED`); without the helper socket
  (`COMPOSE_PANEL_CADDY_SOCKET_PATH`) the card only previews the generated
  file. The panel never edits the main `Caddyfile`: it owns one directory of
  per-domain files (`/etc/caddy/compose-panel.d/*.caddy`, imported once by
  hand), each with a strict ownership header, and refuses foreign or
  externally modified files.
  - Privileged work runs in a small host helper (`caddy` user, systemd socket
    activation, one process per request, `deploy/caddy/`) behind a closed
    protocol (`status`, `attach`, `detach`): fixed paths, fixed `caddy`
    argument arrays, no shell. The panel reaches it through a bounded
    Unix-socket client; the socket's directory is mounted read-only.
  - Attach checks, under the per-stack lock, the deployed project, service
    membership and the loopback port; the helper then refuses a domain
    already routed anywhere in the current Caddy configuration (exactly or by
    a `*.` wildcard), publishes without ever overwriting, validates the whole
    configuration, checks the route and reloads. A failed reload restores the
    previous file and reloads it; an unconfirmed rollback is reported as
    unknown, never as success. The helper's deadline leaves room for that
    rollback (135 s by default) and the panel waits at least 150 s.
  - One global lock serializes every Caddy change. Other host tools that
    reload Caddy (for example an external deployment pipeline) join it with
    `deploy/caddy/with-caddy-lock.sh`.
  - Stacks with a `stack.managed-by` label show their routing read-only. DNS
    and HTTPS reachability are not checked by the panel (no SSRF surface).
  - Tests: helper policy and socket client unit tests, the stdio entry point
    and the lock wrapper on Linux, and an opt-in end-to-end test against a
    real, disposable Caddy (`bun run test:caddy:wsl`, pinned Caddy 2.8.4).
    Manual verification on the target host, including the systemd sandbox,
    is listed in `docs/deployment.md`.

## 0.4.0

- Audit hardening: production HTTP errors are generic; GitHub release/registry
  responses are byte-bounded while streaming; release publication waits for CI
  and has a separate contents-write job. `releases.json` preserves digest
  replacements in Git and restarts their 72-hour wait (ADR 0028), while
  identical publication retries remain idempotent. Dependabot tracks Actions.
- Stack detail `ps`/`images` use verified explicit Compose/env context. Linux
  saves refuse ownership/permission loss and clean failed temporary writes.
  Toolbox manifests use a bounded tar stream without disk extraction (ADR 0029).

- External database explorer link (ADR 0027): a stack declares, in an
  `x-compose-panel.database` Compose extension, a label and scalar query
  parameters, and the panel shows an **Explore the database** card linking to a
  separately deployed explorer (LibreDB Studio, Adminer, pgAdmin…) behind the
  global `COMPOSE_PANEL_DATABASE_EXPLORER_URL`. Declarative only: the panel
  never contacts the explorer, reads no credential and opens no database; the
  link carries only public parameters and opens with `rel="noopener noreferrer"`.
  An invalid global URL is refused at startup; an invalid stack declaration is a
  warning. See `docs/integrations/libredb.md` for a deployment example. Available
  in simulated preview (the `db` stack).

- Deployed metadata on the containerd image store (ADR 0023 amendment): when a
  retag or pull removes the image a container still runs, its OCI version and
  revision are read from the labels the container inherited, instead of
  disappearing. The Docker lab now pins `docker:29.9.0-dind`.

- Application actions toolbox (ADR 0026): a stack declares, in an
  `x-compose-panel` Compose extension, the services whose Composer/npm/Bun
  scripts are exposed from each project's own manifest (`extra["compose-panel"]`
  or `"compose-panel"`). A dedicated **App actions** page runs one action at a
  time under the per-stack lock, with a fixed `docker exec` argument array (no
  shell, no TTY, no free arguments), a bounded manifest read, a catalog revision
  that refuses a stale page, and the existing operations/SSE output. No terminal,
  no arbitrary command, no host toolbox; the runner must exist in the image.

- Declared deployment owner (ADR 0025): a `stack.managed-by` label shared by
  the stack's services shows a "Managed by" badge on the detail page and warns
  in Actions that an external deployment may overwrite panel changes.
  Informational only: no action is blocked and the label grants no trust.

- Controlled stack creation (ADR 0024): New stack accepts a name, raw Compose
  and optional `.env`, validates the exact directory and project context, and
  creates private files inheriting the stacks root's uid/gid on Linux without
  starting containers. Validation diagnostics are redacted. Existing paths and
  deployed project collisions are refused. Auth, Origin, CSRF, stack locking,
  safe rollback, audit and shutdown drain apply. Available in simulated preview.
  Without a supplied `.env`, validation and the project collision check use the
  same interpolation sources as later operations (no substitute `--env-file`).

- Stack deployment metadata (ADR 0023): OCI version, revision and source from
  each container's actual image, full repository digests and a separate image
  ID. Resolved `stack.*` labels show declared environment, branch, version,
  commit and build/application links. No registry or CI request. Preview adds
  a simulated `release` stack to try Pull then Up.

- Server page readability (presentation only, same Docker calls):
  - Containers show their real name (from the container list, then `docker
    stats`, then a 12-character ID), never the full 64-character ID that
    `docker stats --no-trunc` prints as "Container". Live refresh uses the same
    name, computed on the server.
  - Memory shows what is used; the limit moves to a hover detail (Mem % keeps
    the proportion). Numeric columns are right-aligned with fixed-width digits,
    and I/O and PIDs columns fold away on narrow screens.
  - "Needs attention" counts only what is wrong now (unhealthy, restarting).
    Containers that stopped with a non-zero exit code are listed apart, folded
    under it ("Stopped with an error"), and kept up to date by Live (ADR 0015
    amended).
  - Thin usage bars under the numbers where proportions matter: container
    memory (share of its limit), stack memory (share of the engine's memory)
    and reclaimable disk (share of each type's size). Inline SVG with the width
    as an attribute (no inline style, CSP unchanged), decorative next to the
    number, drawn the same way by Live; amber from 90 %.

## 0.3.1

- Fix: the production entry point (`src/server.ts`) gave the container
  inspector and self-update no Docker runner, so they used the unavailable
  fallback while Compose calls worked. Other containers, Containers and Server
  reported Docker as unreachable, and About could not check for updates. The
  wiring now lives in `src/bootstrap.ts`, shared by the server and a test
  that proves every Docker boundary reaches the same runner; the Linux lab
  also checks that the real server lists a container outside any stack.
  Upgrade from 0.3.0 on the host (`pull panel`, then
  `up -d --no-deps panel`): 0.3.0 cannot check for updates itself.
- Release workflow: a release that already exists (created in the GitHub
  interface, or a re-run) keeps its notes and gets the image digest line,
  instead of failing.
- CI: Docker and Pages actions moved to releases running on Node.js 24, and
  runners are pinned to `ubuntu-24.04` instead of `ubuntu-latest`.
- Tab icon: a plate that follows the color scheme (dark by default, light when
  the scheme says light), legible on any tab bar.

## 0.3.0

- Self-update (ADR 0018): a new **About** page (`/about`, in the sidebar) shows
  the panel version and updates the panel itself when it runs from the
  official image (`ghcr.io/lekoala/compose-panel`). **Check & download
  update** (`POST /about/check`) pulls the panel's own tag, touches no
  container, then asks GitHub for the release of that exact version: the image
  is installable only if the release is published (no draft or prerelease), at
  least 72 hours old, and records the image index digest found in the image's
  `RepoDigests`. **Install update…** (`POST /about/update`, confirmed)
  re-checks the release, then starts a one-shot `compose-panel-updater`
  container from the current image, with no network, the Docker socket and the
  deployment directory read-only. The updater checks that the tag still
  resolves to the approved image with that digest and that the Compose file
  still matches, keeps the previous image as `compose-panel:rollback`, runs
  `compose up -d --no-deps --no-build --pull never` on the panel service only,
  and waits for the new container to be healthy. The result, previous and
  target images, output and rollback commands are read back from the finished
  updater container after the restart. The deployment is read from Docker (own
  container labels), with no new setting. Refused while a stack action or save
  runs; actions, saves and purges are refused while an update runs. Activity log
  events `self-update-check` and `self-update`. New provider calls
  `serviceImage` and `recreateService`; new image entry point
  `src/scripts/self-update.ts`.
- Fix: the image health check probes the configured `PORT` instead of a
  fixed 5081, so a panel on another port is no longer reported unhealthy.
- Release workflow: after the multi-platform push, creates the GitHub Release
  for the tag with the pushed index digest (`compose-panel-image-digest:`
  line), which self-update requires.
- Docs: the upgrade procedure covers the published image as well as local
  builds, and is the recovery path for a failed self-update.
- Stack actions need an honest state (ADR follow-up): `unknown` offers no
  action at all. The server refuses every mutation whose project identity is
  uncertain (unreadable `.env`, ambiguous or unreachable project list); when
  only the container readout fails, the verified `-p` identity still holds,
  so the block is UI-only until the state is re-read. The Actions card takes
  the full state instead of a `deployed` boolean.
- New `Start` action (ADR 0019): `docker compose start` on deployed stacks,
  for stopped containers, without recreating anything. `Up` stays the only
  action that creates containers or applies file changes.
- Logs filtered by service (ADR 0020): the Logs card offers a service
  selector and line counts (`100/200/500/1000`, configured
  `COMPOSE_PANEL_LOG_TAIL_LINES` stays the default). `?service=` is validated
  against `config --services` discovery on every request and `?tail=` against
  the offered counts; follows share a subprocess only between identical
  (stack, service, tail) selections, two live selections per stack at most.
- Restart and Up scoped to one service (ADR 0021): the Services table offers
  per-service Restart (`restart --no-deps`) and Up (`up -d --no-deps`, normal
  `Up` semantics — Compose may pull or build) as plain forms. The service is
  validated against `config --services` on every request; scoped `up` never
  creates a stack, and a service field on any other action is refused. The
  service stays visible in the operation panel and the activity log.
- `Pull` downloads non-buildable services only (ADR 0022): `compose pull
  --ignore-buildable`, so stacks mixing registry images and local builds pull
  cleanly in one step (also for `Pull + up`). Services with a `build:`
  section — including ones that also declare `image:` — are skipped and left
  to `Up`.

## 0.2.0

- Backup retention and purge (ADR 0017): after each save the panel keeps the
  `COMPOSE_PANEL_BACKUP_RETAIN` (default 10) most recent backups of each file of
  the stack and deletes older ones. The edit page shows the backup count and
  size, with a confirmed "Delete all backups" action
  (`POST /stacks/<name>/backups/purge`: CSRF, per-stack lock, activity log
  event `backup-purge`). Only files the panel created are counted or deleted.

- Fix: saving a stack keeps the owner and group of `compose.yaml` and `.env`.
  The atomic write (temp file + rename) used to leave both files owned by the
  panel process, so in the root image a user's `.env` became `root:root 0600`
  after an edit and unreadable outside the panel. A new `.env` is now owned
  like the Compose file. Best effort when the panel does not run as root.

- Navigation sidebar (ADR 0016): primary navigation (Stacks, Containers, Server,
  Activity log, Access) moves from the footer into a persistent sidebar shown on
  every authenticated page, together with the list of stacks and the current
  stack highlighted. The stack list comes from the stacks folder alone
  (`listStacks`): no Docker call, status, counter or badge is added to the
  navigation. A local search box filters the sidebar and the stacks table
  (vanilla JS; without JavaScript every entry stays visible) and the sidebar
  collapses into a native `<details>` disclosure on small screens. Presentation
  only: no route, backend or Docker behaviour changes, and each page adds at most
  one cheap directory read.

- Read-only Server page (ADR 0015): `GET /server` (linked in the navigation) shows
  Docker's own diagnostics. Engine facts come from `docker info`, projected onto
  a fixed field whitelist so registry, proxy and environment configuration never
  reach the page. Per-container and per-stack CPU/memory come from
  `docker stats --no-stream` (a top-consumers table, plus a stack total whose CPU
  is cumulative and may exceed 100 %); a "Needs attention" list reports the
  current state (`unhealthy`, `restarting`, non-zero exit) with no history.
  Docker-managed storage (`docker system df`) is read **on demand only** (a link,
  served through a short in-memory cache, `COMPOSE_PANEL_DISK_USAGE_TTL_MS`)
  because it can be expensive on a large host. The three calls extend the
  read-only `ContainerInspector` boundary; a collection that fails shows a note
  and stays unavailable rather than reporting zero. An opt-in **Live** toggle
  refreshes only the dynamic zones (running count, per-stack usage, top
  containers, attention) every 15 s from a bounded JSON endpoint
  (`GET /server/stats`), with sequential requests, paused while the tab is
  hidden and stopped after a `401`; the static engine facts and the disk-usage
  snapshot are never part of it and no history is kept. No host agent is
  involved: host load, memory, uptime, filesystems and package updates stay out
  of scope.

- Docker container inspection (ADR 0014): a read-only view of the containers the
  panel does not manage. The home page gains an **Other containers** section and
  a **Containers** page (`/containers`, linked in the navigation) lists every
  container Docker reports, grouped by `Managed`, `External Compose` and
  `Standalone`, with `Running` / `Stopped` / `All` filters (plain links, no
  JavaScript). A container whose membership is not certain stays *External*; a
  managed container is matched by its Compose file path (with an optional
  `COMPOSE_PANEL_STACKS_PATH_ALIASES=hostPrefix=panelPrefix` remap for migrations
  where the Docker-side path differs) or, when no file is recorded, by a project
  name that matches exactly one deployed stack. Each container has a read-only
  detail page (`/containers/<id>`) with the status, health, restart policy,
  created/started times, published ports (with an honest "All interfaces" mark, no
  claim of reachability), mounts collapsed behind a disclosure, and a bounded log
  snapshot (`/containers/<id>/logs`, plain text, `no-store`, `--tail` allow-listed
  and ANSI stripped). It is observation only: no start, stop, restart, remove or
  exec, and no raw `docker inspect` — the environment (`Config.Env`) and arguments
  are never shown. Lower-level Docker calls live in a separate `ContainerInspector`
  boundary, not in the Compose provider.

- Multiple access origins (ADR 0012): HTTPS and the SSH tunnel can be used at
  the same time, and several reverse-proxy origins (a public domain next to a
  private overlay name) can be allowed without the panel knowing Caddy,
  Tailscale or SSH. `COMPOSE_PANEL_PROXY_ORIGINS=https://a,https://b` lists the
  allowed origins; each request is resolved to an access point from its Host and
  its Origin/Host, cookie `Secure` attribute and X-Forwarded-* trust follow that
  point.   `COMPOSE_PANEL_ALLOW_LOOPBACK=true` keeps the loopback path alongside
  the origins (implicit when none are configured). Entries are validated at
  startup: https only (outside `COMPOSE_PANEL_DEV`), no credentials, path,
  query, fragment, empty entry or duplicate. The documented trust boundary is
  pinned by tests: Host does not authenticate the proxy, only the last
  `X-Forwarded-For` entry is read (vendor headers such as `CF-Connecting-IP` are
  ignored), and the panel never delegates its authentication to an identity
  proxy. A Cloudflare Access + Tunnel case is documented (not code). **Breaking
  config change:**
  `COMPOSE_PANEL_PUBLIC_ORIGIN` and `COMPOSE_PANEL_TRUST_PROXY` are refused at
  startup with a migration message (never silently reinterpreted). The
  `scripts/proxy-e2e/run.sh` check now covers two origins plus the coexisting
  loopback path.

  ```sh
  # Before
  COMPOSE_PANEL_PUBLIC_ORIGIN=https://panel.example.com
  COMPOSE_PANEL_TRUST_PROXY=true
  # After — proxy only
  COMPOSE_PANEL_PROXY_ORIGINS=https://panel.example.com
  # After — HTTPS and the SSH tunnel together, with a second private origin
  COMPOSE_PANEL_PROXY_ORIGINS=https://panel.example.com,https://oracle-ampere.example.ts.net
  COMPOSE_PANEL_ALLOW_LOOPBACK=true
  ```

- Access diagnostics (ADR 0013): a read-only **Access & security** page
  (`/access`, linked in the navigation) shows the access point the current request
  arrived on and a table of the configured paths with an honest status —
  *verified by the panel* (loopback bind, authentication, CSRF/Origin checks,
  the https scheme), *configured but unverified* (a proxy origin's network
  restriction), or *verify externally* (whether a tunnel is open, whether a
  firewall/VPN/allow-list really restricts access). It never marks an access
  secure from its configuration alone, and it adds no privilege, host command
  or Tailscale/systemd socket. Richer host diagnostics are deferred to the
  roadmap.
- Documentation from a real migration: the deployment guide generates the
  admin password hash with the image itself (no Bun on the host) and warns that
  the Argon2id hash must be single-quoted in `env_file`, where Docker Compose
  would otherwise interpolate its `$`; the Dockge guide adds a
  `docker inspect` check for existing projects, a post-switch checklist and how
  to find the active Caddy configuration; a new `docs/troubleshooting.md`
  covers refused sign-ins (origin vs CSRF), missing/`unknown` stacks, empty
  logs, the health column, host-vs-container Compose, Caddy configs and zombie
  processes (`init: true`).
- Logs on open: the stack page now shows the last
  `COMPOSE_PANEL_LOG_TAIL_LINES` (200) lines as soon as it loads, instead of an
  empty box until *Follow logs* is clicked. A new bounded, read-only
  `readLogs` operation on the `ComposeProvider` backs a `GET /stacks/<name>/logs`
  snapshot (plain text, `no-store`); *Refresh* re-reads it and *Follow live*
  keeps the existing SSE follow, whose replay replaces the shown history so
  nothing is duplicated. No permanent process runs for a snapshot, Docker stderr
  is never echoed, and the read is bounded by the Docker timeout and output cap.
  Logs Docker has already rotated away cannot be recovered. A browser without
  JavaScript can open the *Latest lines* link to read the same snapshot.
- Service health: the *Health check* column is hidden entirely when no service
  declares a health check, and otherwise shows `Healthy`, `Unhealthy`,
  `Starting` or `Not configured`. An unhealthy service is also surfaced as a
  separate `Health: N unhealthy` badge beside the run-state badge, so a running
  container with a failing health check is never confused with a stopped one.

## 0.1.0 — 10-10-2026

First minimal release. Single Linux host, single trusted administrator,
always bound to `127.0.0.1`; remote access through an SSH tunnel or HTTPS with
Caddy on the same host.

- Lifecycle test on a disposable daemon: `scripts/docker-lab/run.sh`
  (`bun run test:docker-lab:wsl`) starts a labelled Docker-in-Docker daemon on
  a private Unix socket and runs `tests/docker-lifecycle-linux.test.ts` against
  the real server: project collisions by `name:` and `.env` are refused with
  no container created, and `SIGTERM` during a delayed `up` refuses new actions,
  drains within the grace period and leaves containers running. Opt-in only;
  the test refuses any daemon without the lab label or with containers.
- Security review 2026-10-10 fixes:
  saves and operations re-check the session after reading the body, after
  project discovery and before writing, so a request left pending across logout
  or expiry does nothing (SEC-01); the default audit layout is lstat-checked
  from the stacks root down for writes, reads and pruning (SEC-02); validation
  errors redact the longest values first and multiline quoted values, and a
  diagnostic cut by the runner is replaced by a fixed message (SEC-03); audit
  retention only lists and deletes regular `<period>.log` files (SEC-04); login
  tracking is capped at 10,000 client keys with amortized expiry (SEC-05).
- Image maintenance: the base image reference is literal so Dependabot can
  propose Bun digest refreshes; CI also runs weekly so new fixable CVEs and
  expired Trivy exceptions surface without a push. Documentation no longer
  claims byte-for-byte reproducible builds (apt resolves some packages at
  build time).

- Display time zone: container logs (`compose logs --timestamps`), the activity
  log and action start times are shown in one zone. `COMPOSE_PANEL_TIMEZONE`
  (an IANA name such as `Europe/Brussels`) fixes it for every reader; unset uses
  each reader's browser zone. Stored and emitted timestamps stay UTC; an invalid
  zone is refused at startup.
- Reverse proxy mode (ADR 0010): `COMPOSE_PANEL_PUBLIC_ORIGIN=https://…` alone
  turns on Secure cookies and the forwarded client address for a TLS proxy on
  the same host; the bind stays hard-coded to loopback, so a port mapping cannot
  expose the panel. Inconsistent settings are refused at startup (plain-http
  public origin, Secure cookies or forwarded address switched off, forwarded
  address trusted without a proxy). Caddy setup, caddy-docker-proxy labels and
  a recommended second barrier are documented; `scripts/proxy-e2e/run.sh`
  (`bun run test:proxy:wsl`) checks the contract against a real Caddy with TLS.
- Pull on its own and "Update ready" (ADR 0011): `Pull` downloads newer images
  without touching containers; each service whose container runs an older image
  than its tag now points to shows "Update ready" with from → to (OCI version
  label, else build date, else digest) and a link to the release notes, source
  or Docker Hub page. Derived locally from `compose images` and `image inspect`,
  read-only; label URLs are validated and escaped.
- Migration guide from Dockge (`docs/migrating-from-dockge.md`): compatibility
  check script, `global.env`, backup, switch-over without stopping stacks,
  closing Dockge's exposed port, rollback.
- `bun run preview`: the real panel on demo stacks with a simulated Docker
  (no command runs), to try every page, action and stream without any setup.
- Activity audit and login backoff (P7, ADR 0009): an append-only NDJSON
  activity log (daily files under `.compose-panel/audit/`, retention, bounded
  reads, per-file size cap, per-minute cap on sign-in noise) records sign-ins,
  saves and operation starts and outcomes without passwords, hashes, `.env`
  values or typed usernames, exposed through a read-only `/audit` page behind
  auth. Per-client login lockout is replaced by a bounded progressive delay with
  one attempt in progress per client, so a single source cannot lock the
  administrator out; the global verification cap is taken after the delay and
  only answers a transient `429` under distributed load. Behind a trusted proxy
  the client is the last `X-Forwarded-For` entry.
- Verify effective names and collisions before creating Compose projects, pin
  creation identity, reserve project names during panel operations, and end log
  follows for undeployed stacks without a subprocess.
- Drain accepted saves during shutdown and pin Linux stack directories open
  during validation to prevent inode reuse from hiding replacements.
- Bound subprocess termination with signal escalation; keep mutation locks and
  log ownership when child exit cannot be confirmed.
- Preserve streamed text fragments, CRLF and split UTF-8 through the runner,
  SSE frames and browser. Add isolated Linux process and browser regressions.
- Security audit follow-up:
  reserve a login attempt synchronously before password verification with a
  global in-flight cap (a burst can no longer exceed the limit); bind SSE
  streams to their session so logout closes them and expiry stops them at the
  next heartbeat; apply the editor's `.env` safety rules to mutations and log
  follows and pass a verified `.env` explicitly with `--env-file`; follow the
  `.env` value syntax when collecting redaction secrets and redact before
  truncating; validate the `Host` header against loopback and the configured
  public origin before routing; strip the `COMPOSE_PANEL_*` namespace from
  Compose subprocesses per ADR 0008.
- Review follow-up on that remediation: draft validation now uses the same
  environment context as a mutation (live `.env` passed explicitly) so the two
  cannot diverge via implicit `COMPOSE_ENV_FILES`; the SSE session is re-checked
  just before subscribing so a logout during discovery cannot register a stream;
  escaped quotes inside single-quoted `.env` values are handled by the secret
  collector; the CI production-boot step fails explicitly if the server never
  becomes ready.
- Login UX: a blocked Origin (mismatch or the opaque `null` of an embedded
  context) now answers a `303` back to `/login` with an explanation instead of a
  bare `403`. The check stays strict by default; the opt-in
  `COMPOSE_PANEL_ALLOW_OPAQUE_ORIGIN` (local testing only) accepts an absent or
  opaque Origin when Fetch Metadata says same-origin/none, never a cross-site
  frame.
- Common/guessable admin usernames (`admin`, `administrator`, `root`, `user`,
  `test`, `guest`) are refused at startup unless `COMPOSE_PANEL_DEV=true`
  (development only). First-party examples, the deployment env sample and the CI
  smoke test now use a unique username.
- Interface: every label and message rewritten to say what happened and what
  to do next ("Nothing was run", "Saving does not restart anything: use Up");
  one-line help per action; actions locked while one runs and, on an undeployed
  stack, the ones that need a deployment; a reload link when an action ends;
  service badges (an init job that exited 0 shows as done); stack list as a
  table with a summary and an explanatory empty state; readable pages instead
  of bare `401`/`403`/`413` text; a standalone centered sign-in page. Local
  times, scroll-aware live output, double-submit guard, unsaved-changes warning
  and Ctrl/Cmd+S in the editor. Down asks for an explicit second click (works
  without JS); `.env` values are hidden until "Show values" is clicked; Tab
  indents in the editor (Esc, then Tab, leaves the field). Self-contained stylesheet with light/dark color
  tokens, laid out for phones (44 px touch targets, 16 px fields, no
  horizontal scroll).
- A draft kept after a failed save keeps the file versions it was based on, so
  a change made on disk in the meantime is still detected as a conflict instead
  of being overwritten by the next save.
- Supply-chain hardening: base image pinned by version and multi-arch digest,
  every GitHub Action pinned to a commit SHA, and Trivy failing on
  `CRITICAL,HIGH` for both the repository (dependencies + secrets) and the
  built image. OCI `org.opencontainers.image.*` labels (title, description,
  source, licenses, version, revision) are embedded; the icon itself remains a
  registry-side setting.
- Toolchain: Bun 1.4.3 with the built-in `bun check` type checker (`typescript`
  removed), `bun audit` and a production-only boot check in CI, and trapped-name
  and missing-STACKS_DIR regression tests.
- Single-admin auth: Argon2id password hash, in-memory sessions (idle +
  absolute timeouts, rotation on login), per-session CSRF + strict
  Origin/Referer checks, login rate limiting, bounded bodies, `no-store`.
- Real Docker state: bounded `compose ls`/`ps` behind the `ComposeProvider`
  boundary; project identity resolved from Docker, never assumed from the
  folder name; honest `active/stopped/unknown` statuses.
- Safe raw editing of `compose.yaml` and `.env` (no YAML round-trip):
  optimistic concurrency via content hashes, validation with
  `docker compose config --quiet` in the real project context, atomic writes
  preserving file modes, per-save backups with rollback plan, one operation
  per stack.
- Predefined operations (`up`, `stop`, `restart`, `down`, `pull + up`) with a
  fixed allow-list and explicit argument arrays (no shell); one per stack;
  in-memory, browser-independent; success only on exit 0; bounded drain on
  shutdown; no persistence, no replay — outcome unknown after a crash.
- Live streams over authenticated SSE: operation output (observe-only) and
  `compose logs --follow` (one subprocess per stack, killed when the last
  reader leaves); heartbeat, explicit timeouts, subscriber cap, slow-reader
  drops, ANSI stripped, `textContent`-only rendering.
- Linux packaging: multi-stage Dockerfile (Bun + pinned Docker CLI 29.9.0 +
  Compose plugin 5.6.0, verified in build), `deploy/compose.yaml` (host networking,
  `stop_grace_period` past the drain window), backup/rollback and manual
  verification in `docs/deployment.md`; Linux CI (tests, image build,
  socket-less smoke test, Trivy scan) that never publishes.
- Pre-release security audit (2026-10-10, report in `private/`): fail-closed
  project context for mutations and follows (no blind `-p`-less control),
  post-validation re-check with backups-first saves and explicit partial
  failures, symlink-confined owner-only backups, instance-owned log streams,
  bounded shutdown refusing new work, and live operation progress with
  drain-instead-of-cancel pipe handling.

Known limitations: bound to loopback only (SSH tunnel, or Caddy on the same
host with host networking; only Caddy is tested); no guaranteed operation outcome after a crash; multi-file
Compose (override files) rejected; Docker Compose only, no Podman yet;
sessions lost on restart (re-login required).

Licensed under the EUPL-1.2, copyright 2026 LeKoala.
