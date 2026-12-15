# Roadmap

0.1 covers the V1 scope in [product.md](product.md). The milestones P0–P6 that got there are recorded in [CHANGELOG.md](../CHANGELOG.md).

Compose Panel is **Compose-first web hosting**: one server, one trusted administrator, Compose files and the Docker CLI as sources of truth ([ADR 0056](adr/0056-compose-first-web-hosting.md)). The three product layers and the refused items live in [product.md](product.md).

**Pilot gate.** The real-host checklist in [deployment.md](deployment.md#remaining-real-host-validation) was run on a disposable Ubuntu 26.04 VPS on 2026-11-27; the result is recorded in [validation/managed-site-pilot-2026-11-27.md](validation/managed-site-pilot-2026-11-27.md). Eleven lines pass and the CI-through-TLS line stays partial for the Basic Auth/Bearer conflict. The pilot remains off by default and enabling it is an explicit operator decision; installing from the published image by digest is still to be rerun before that path is called validated.

Nothing below is scheduled or promised. Each item changes a documented guarantee and needs its own ADR before any code.

## Access
- **Host installation (Debian, Ubuntu).** Implemented ([ADR 0031](adr/0031-ubuntu-installer.md),
  host scope extended by [ADR 0033](adr/0033-debian-host-installation.md)):
  interactive bootstrap for Debian 12/13 and Ubuntu Server 24.04/26.04, official
  image, host Caddy/helper, private SSH by default and optional HTTPS with Basic
  Auth, plus read-only diagnostics (`scripts/doctor.sh`).
  [Disposable VM validation](installation.md#verification-before-release)
  remains required for the gated rows ([ADR 0060](adr/0060-host-installation-validation-scope.md)).
- **Use HTTPS and the SSH tunnel at the same time.** Done in 0.2.0 ([ADR 0012](adr/0012-multiple-access-origins.md)): `COMPOSE_PANEL_PROXY_ORIGINS` (a list) plus `COMPOSE_PANEL_ALLOW_LOOPBACK`. Host and Origin are validated per access point, and the cookie attribute is chosen per path.
- **Login CSRF across tabs and access modes.** Done
  ([ADR 0055](adr/0055-login-csrf-across-tabs.md)): the sign-in page reuses a
  well-formed token already in the `cp_csrf` cookie, so several tabs share one
  form token and a wrong password in one tab no longer invalidates another.
  Only a missing or malformed cookie is replaced, and the cookie/form equality,
  constant-time compare, Origin check and cookie attributes are unchanged.
- **Access diagnostics (0.2.0).** A read-only `/access` page done in 0.2.0 ([ADR 0013](adr/0013-access-diagnostics.md)): it lists the configured paths with an honest status (verified by the panel / configured but unverifiable / verify externally) and never shows an access as secure from its configuration alone. No extra privileges.

## Usability
- **Controlled stack creation.** Done ([ADR 0024](adr/0024-controlled-stack-creation.md)): name, raw Compose and optional `.env`, validated in the final directory and published without overwrite or deployment. No templates or catalogue.
- **Move between stacks without returning to the list.** Done in 0.2.0 ([ADR 0016](adr/0016-navigation-sidebar.md)): a persistent sidebar carries the section links, the stack list with the current stack highlighted, a local search filter, and a native mobile disclosure. Names only: no status, counter, badge or Docker call in the navigation.
- **Application actions.** Done ([ADR 0026](adr/0026-application-toolbox.md)): a stack points, through an `x-compose-panel` Compose extension, at the services whose Composer/npm/Bun scripts are exposed from each project's own manifest, and the panel runs them non-interactively through the existing operations machinery. No terminal, no free arguments, one running container per service. The `exec` runner ([ADR 0036](adr/0036-exec-runner.md)) runs a fixed command declared per action, for images that ship no package manager.
- **External database explorer link.** Done ([ADR 0027](adr/0027-external-database-explorer-links.md)): a stack declares a label and scalar query parameters in an `x-compose-panel.database` extension, and the panel shows a link to a separately deployed explorer (LibreDB Studio, Adminer…) behind a global base URL. Declarative only: the panel never contacts the explorer, holds no credential and opens no database. See the [LibreDB deployment example](integrations/libredb.md).
- **Optional Caddy site management.** Done ([ADR 0030](adr/0030-optional-caddy-sites.md)): the stack page previews the managed Caddy file for a domain → loopback upstream mapping, and — with the opt-in host helper behind a systemd socket — attaches and detaches it with validation, reload and honest rollback. One domain per file, only panel-owned files, externally deployed stacks read-only, no DNS/HTTPS checks.

## Updates (shared maintenance)
- **Cross-stack update inventory.** One read-only page lists the distinct image
  references that resolve to a newer digest upstream, the services affected, and
  the reason each unprovable case stays unknown. Each reference is checked once,
  one check at a time, results in process memory only, no pull and no new
  privilege. Needs its own ADR (0057).
- **Bounded grouped update.** Select stack + service targets, pull each distinct
  reference once, then recreate only the selected services one stack at a time
  under the existing stack lock. One batch at a time, a per-target result,
  partial failure reported as a normal outcome, no cross-stack rollback, no
  scheduler and no machine trigger. It turns the "one modifying operation per
  stack" guarantee into a sequential multi-stack batch, so it needs ADR 0057.
- **Verified recreation for managed sites.** A recreated managed runtime is
  probed for the serving revision and its running image identity through the
  existing deploy probe.

## Insights (read-only)
- **Deployment metadata.** Done ([ADR 0023](adr/0023-deployment-metadata.md)): per-container OCI version, revision, source and local repository digests; separately declared `stack.*` labels for environment, branch, build and application links. No CI API or registry query. A declared `stack.managed-by` owner shows an informational badge and warning ([ADR 0025](adr/0025-declared-deployment-owner.md)).
- **Docker container inspection.** Done ([ADR 0014](adr/0014-docker-container-inspection.md)): a read-only view of the containers running on the host that are not part of a managed stack: status, image, published ports, restart policy, health, mounts (collapsed) and on-demand logs, via a dedicated `ContainerInspector` boundary. Categories (`Managed`, `External Compose`, `Standalone`) are derived from Compose labels, never from the name.
- **Per-stack and per-container CPU/RAM**, a top-consumers view and Docker disk usage (`docker system df`). Done ([ADR 0015](adr/0015-readonly-engine-insights.md)): the read-only `/server` page reads `info`/`stats` on load and `system df` on demand behind a short TTL cache, with no daemon, database or retained history. Podman output parity is not needed while the provider stays unplanned ([ADR 0056](adr/0056-compose-first-web-hosting.md)).
- **Simplified service health**: `unhealthy`, restart loops, abnormal exits, surfaced with the stack they belong to. A current-state version (`unhealthy`/`restarting`, with non-zero exits listed apart) ships with `/server` (ADR 0015); restart-loop detection needs history and stays future.
- **Recreate pending.** Done ([ADR 0032](adr/0032-recreate-pending.md)): compare each container's `com.docker.compose.config-hash` label with `compose config --hash`, so a service still running a previous `.env`/Compose configuration shows that **Up** (not Restart) is needed. Read-only, hashes only, no new action; Compose 5.5.0+ only, and services sharing another container's namespaces or volumes are left unmarked.
- **Check a registry without pulling.** Done ([ADR 0041](adr/0041-targeted-pull-and-remote-image-check.md)):
  the Services card compares the top-level digest a tag resolves to with the
  digest Docker recorded for that tag, by capability (`.Descriptor.digest`, else
  a single unambiguous `RepoDigests` entry, else unknown), through
  `docker buildx imagetools inspect`, as an explicit background check. Unknown
  stays unknown (no tag, auth, rate limit, timeout, ambiguous local digest),
  `build:` services are not tracked, and no CVE or remote version is claimed.
  Private registries rely on an operator-provided `DOCKER_CONFIG`, not a
  credential UI. One global check, a 30-second budget, last result in memory,
  and a stale result is discarded rather than published.
- **Read-only Settings/Integrations page.** Not scheduled and not a 0.7
  prerequisite: one page that shows the effective capability flags and
  integrations (managed sites, Caddy, database explorer, stacks directory,
  Compose version), distinguishing *configured* from *verified*, without
  secrets and without a second configuration mechanism. It would read the
  existing env-derived configuration, not introduce `settings.json`, a writable
  form or a per-flag host script.

## Docker storage
- **Docker storage maintenance.** Done ([ADR 0040](adr/0040-docker-storage-maintenance.md),
  amended by [ADR 0064](adr/0064-explicit-image-reclamation.md)): the Server
  page prunes the build cache with a one-week floor, and classifies local images
  as Used, Desired, Protected or Reclaimable — removal only of explicitly
  selected immutable IDs after review, revalidated per image with a per-image
  result and no `--force`. One run at a time and never volumes or containers.
  Manual only: recurring cleanup stays a host timer and the panel never
  schedules it. Host-level visibility and maintenance are not planned; see
  *Explicitly not planned*.

## Self-update
- **Update Compose Panel from the browser.** Done in 0.3.0 ([ADR 0018](adr/0018-self-update.md)): About pulls the panel's own tag, then a one-shot updater container recreates only the panel service and waits for it to be healthy; the outcome is read back from Docker. Remaining: choosing a specific version (it would mean rewriting the image reference in the Compose file). A newer image is noticed without pulling it by *Check* on a deployed stack (ADR 0041).

## Compose
- **Curated Compose recipes.** Done in 0.7.0 ([ADR 0058](adr/0058-curated-compose-recipes.md)):
  **New stack** offers a reviewed, version-pinned prefill for a complementary
  hosting service (LibreDB Studio first). It is not an installer: it fills the
  existing form, generates no secret, allocates no port and attaches no domain,
  and the stack is ordinary after creation. A catalogue, a remote registry and a
  recipe-specific lifecycle stay out of scope.
- **Targeted pull.** Done ([ADR 0041](adr/0041-targeted-pull-and-remote-image-check.md)):
  `pull` accepts one validated service, so a corrected PHP or Nginx image can be
  downloaded and applied with **Pull** then **Up** on that service alone, without
  touching the others or rebuilding the application image.
- **Opt-in service rollout.** Done ([ADR 0035](adr/0035-optional-service-rollout.md)): a service that declares `panel.rollout.enabled` gets a Rollout action. The panel starts a second instance, waits for it to become healthy, optionally drains the old one through a fixed marker and a real proxy, then stops and removes only the old container. Cleanup of the candidate is conditional before drainage; after the first drain attempt the panel reports an intervention instead of rolling back. One service, one stack lock, no persistence and no automatic crash recovery.
- **Rollout-compatible proxy recipe (exploring).** The loopback-port Caddy
  integration is incompatible with rollout, which refuses published ports. An
  official single-proxy recipe that discovers both instances, honours the drain
  marker and uses no published host port is being explored; the alternatives
  and the lab checks still to run are recorded in
  [validation/rollout-proxy-exploration-2026-12-15.md](validation/rollout-proxy-exploration-2026-12-15.md).
  No product code changes before that result.
- **Compose override files.** Stacks with `compose.override.yaml`, or several primary files, are refused today. Supporting them means editing and validating several files as one project (see ADR 0004).
- **Digest-pinned deployment for ordinary stacks (in progress).** The accepted
  contract in [ADR 0065](adr/0065-digest-deploy.md) declares the repository and
  digest variable per service, promotes the exact digest in `.env` and recreates
  only that service; the first slice (declaration parsing and `.env` promotion)
  is implemented. The deployment operation, rollback point, panel-owned state
  and stack-scoped CI trigger follow on the same contract. A lost response or
  client timeout must not trigger a second deployment; a crash leaves a
  documented intermediate state reconciled through **recreate pending**, with
  no durable queue or automatic recovery.
- **Trigger rollout from CI (later, not accepted).** A narrowly scoped machine
  trigger could reuse the existing rollout implementation, stack lock and audit
  log once digest deployment exists. It remains separate from reproducible
  digest deployment and still needs its own ADR for stack/service permissions,
  credential revocation, duplicate-trigger handling and bounded status
  observation.

## Managed sites and Git deployment
Opt-in and default-off (`COMPOSE_PANEL_MANAGED_SITES_ENABLED`). The pilot
contracts are accepted ([ADR 0042](adr/0042-managed-site-ownership.md),
[ADR 0043](adr/0043-bounded-git-release-lifecycle.md)). Manual deploy is
implemented for an opted-in stack. This is a **temporary maturity gate**, not a
long-term user preference: once the pilot is declared stable, the intended
direction is default-on and then removal of the flag. No settings file, in-panel
toggle or per-flag host script is planned; deployment configuration stays in the
host env file.
- **Explorer link on a managed site.** Done in 0.7.0
  ([ADR 0059](adr/0059-managed-site-database-explorer-link.md)): the version 4
  manifest accepts the same bounded `label`/`query` declaration as the Compose
  extension, and the panel reads it directly. The generated Compose file and its
  generation are unchanged, so no site needs regeneration.

- **Managed site ownership.** A versioned `compose-panel-site.json` next to the
  Compose file, either opting a hand-written stack into one bind-mount release
  layout (`owner: opt-in`) or generating one fixed PHP profile
  (`owner: managed`). Deterministic generated files, server-side drift refusal,
  validated paths and no second orchestration engine. The directory stays a
  Compose project the CLI can run. The manifest parser, the effective-profile
  check, the layout, the creation form with preview and the explicit
  regeneration exist. Two pinned PHP channels are offered; the gateway image is
  fixed.
- **Managed-site baseline.** The creation form writes the layout and generated
  files but starts nothing and fetches nothing. **Publish baseline** fetches the
  configured branch into the first immutable release and points `current`; it is
  retryable and never touches a container. A deployment still requires that
  provable baseline.
- **Manual Git deploy.** Implemented behind the flag: one configured Git ref
  fetched into an immutable release, an atomic `current` switch, a forced
  runtime recreation, a verified serving SHA on the actual loopback binding and
  a probed code rollback, with an attempt marker when the outcome is ambiguous.
  Image-only stacks keep their CI path; there is no scheduler, webhook, image
  build or migration. Proven by unit tests, the mount lab and a disposable
  two-commit suite that drives the real code, refuses profile drift and kills
  the deploy before and after the switch.
- **Private Git.** Implemented under the same flag ([ADR 0047](adr/0047-private-git-over-ssh.md)).
  One dedicated read-only key and one independently pinned host key per site.
- **Composer preparation.** Implemented under the same flag
  ([ADR 0045](adr/0045-disposable-composer-preparation.md)): a managed site may
  declare `build: { kind: "composer" }`, and each release is prepared by an
  offline lock check and one disposable `composer:2.10.3` container with only
  the staging tree mounted, a required `composer.lock` (no committed `vendor/`)
  and a matching `platform-overrides.php` for the channel, and no scripts,
  plugins, secrets or Docker socket.
- **Existing database attachment.** Implemented under the same flag
  ([ADR 0048](adr/0048-existing-database-attachment.md)): one
  operator-provisioned database per site (MariaDB, MySQL or PostgreSQL), joined
  through one declared external network by the runtime service only, with
  credentials in an operator-owned `0600` env file checked before start and no
  SQL client in the panel. Unit, app-admission, real-Compose-config and the
  disposable MariaDB fixture are proven: a record survives a deploy and a
  rollback, and site A cannot read or write site B. The real-host checklist
  remains. Dumps, restores, migrations and backup credentials stay in a
  separate ADR, with one SQL adapter per engine.
- **Offsite backup and verified restore (manual).** Implemented under the same
  flag ([ADR 0049](adr/0049-offsite-backup-and-restore.md)): a manifest v3
  `backup` block names one Restic REST repository, and an optional `sql` block
  dumps exactly one MariaDB database through a fixed `database.cnf` option file.
  **Back up now** copies the declared persistent roots into private staging,
  checks the fixed `0600` credential files by metadata only, uploads with a
  pinned Restic container and accepts only the snapshot id that
  `restic snapshots` and `restic ls` read back. **Verify and restore** takes one
  exact snapshot, validates every extracted file against its size and SHA-256,
  and imports SQL into a disposable internal-network MariaDB container with no
  production credentials or published port; the live site is untouched. A
  failed upload that may have completed keeps a marker until acknowledged. Unit,
  app-route, fake-runner and disposable REST fixtures cover the backup, the
  file restore and a dumped MariaDB record read back from the restored copy.
  Panel-owned scheduling and retention automation remain out; an
  administrator-installed timer can request the same backup through the ADR 0051
  machine path, and a declared retention policy is measured read-only through
  ADR 0052. The panel deletes no snapshot and stores no credential value.
- **CI-triggered deploy.** Implemented under the same flag
  ([ADR 0050](adr/0050-ci-triggered-deploy.md)): a v3 `ci: { kind: "token" }`
  block plus the fixed `site/private/ci/deploy-token.sha256` verifier enable
  `POST /api/managed-sites/<stack>/deploy`. One bearer request names the exact
  tested commit, the configured ref, a nonce and a UTC timestamp; the panel
  checks the digest, the 300-second window, the consumed nonce and the fetched
  branch tip, then runs the existing manual deploy under the lock. The panel
  stores only the digest, never the token, and still runs no scheduler or
  webhook registry. Unit and app tests cover the refusals; a real CI host, the
  proxy path and one revocation remain in the real-host checklist.
- **Timer-triggered backup.** Implemented under the same flag
  ([ADR 0051](adr/0051-timer-triggered-backups.md)): a v3 `backup.trigger`
  block plus the fixed `site/private/backup/trigger-token.sha256` verifier enable
  `POST /api/managed-sites/<stack>/backup`, which reuses the manual backup under
  the lock with a separate site-scoped token, a nonce and a bounded timestamp.
  The durable `trigger-state.json` keeps the last attempt, the last good
  snapshot, the last verified restore and the consumed nonces, and the card and
  a bounded `GET` report `overdue` from the last success and the declared
  interval. The panel runs no timer and deletes no snapshot; the administrator
  installs the systemd timer. Unit and app tests cover the refusals and the
  facts; a real timer, host and revocation remain in the real-host checklist.
- **Read-only retention preview.** Implemented under the same flag
  ([ADR 0052](adr/0052-retention-preview.md)): a v3 `backup.retention` block
  declares `keepLast`, `keepDaily`, `keepWeekly` and `keepMonthly`, and
  **Preview retention** runs the pinned Restic `snapshots` and
  `forget --dry-run` with exactly those counts under the stack lock. The panel
  cross-checks that every site snapshot is accounted for, lists the removal ids
  and warns when the last good or last verified snapshot would go. It deletes
  nothing, stores no preview and holds no deletion credential; the real prune
  stays an operator procedure. Unit, app and disposable REST fixtures cover the
  preview; one real off-panel prune compared with a preview remains in the
  real-host checklist.
- **Read-only snapshot inventory.** Implemented under the same flag
  ([ADR 0053](adr/0053-read-only-snapshot-inventory.md)): the site card lists
  this site's tagged snapshots through the same pinned Restic inventory call as
  the preview and pre-fills the exact-id restore field. The page shows ids and
  timestamps only, runs no `forget` or `prune`, stores nothing and adds no
  credential; unit, app and disposable REST fixtures cover it. A real endpoint
  remains in the real-host checklist.
- **Read-only repository check.** Implemented under the same flag
  ([ADR 0054](adr/0054-read-only-repository-check.md)): **Check repository**
  runs one lock-held pinned Restic `check --no-lock --read-data-subset 32M`,
  accepts only Restic's own clean answer and maps the documented exit codes to
  fixed messages. It never passes `--read-data`, `forget`, `prune`, `unlock` or
  a repair command, renders no stdout or stderr and stores no result; a full
  data check and the restore proof stay operator procedures. Unit, app and
  disposable REST fixtures cover it; a real endpoint and a damaged repository
  remain in the real-host checklist.
- **Next increments, each with its own ADR or vertical PR, and only after the
  pilot gate above is recorded:** retention
  automation with a deletion credential and a protected recovery point;
  production cutover and cloning. The creation form, stable loopback
  binding and the existing Caddy
  attach are implemented. The opt-in disposable suites do not replace the
  real-host checklist in
  [deployment.md](deployment.md#remaining-real-host-validation); until that is
  recorded, the pilot stays off by default and enabling it on a production host
  is an explicit operator decision.

## Explicitly not planned

Each item is refused for a stated reason and can be reopened by a new ADR that
names a concrete need ([ADR 0056](adr/0056-compose-first-web-hosting.md)). This
is a decision about the current product, not a permanent prohibition.

- **Podman provider.** It doubles the engine integration surface for a need that
  is not recorded.
- **Per-stack network options.** Parity with another panel's edit screen, not a
  hosting need.
- **General Docker management**: image, volume and network management UI,
  registry UI, CVE scanning, automatic update policies, multi-host agents.
- **Host-level visibility and server health** (packages, security updates,
  reboot required, filesystems, swap, zombies, systemd services, exposed ports).
  If a concrete hosting need appears, the only admissible form is a bounded
  read-only collector; no host agent, no free `sudo`.
- **Targeted host maintenance** through the distribution's own mechanism:
  package transactions, `unattended-upgrades`, controlled reboot. Administering
  the operating system is outside the product.
- **Host toolbox**: a host-side runner, socket, sudoers entries or systemd units
  for administrator scripts.
- **Multi-user, roles, public API, notifications, alerts, retained monitoring
  history.**
- **Panel-managed scheduling** for backups, retention, updates or prune. The
  prompt stays the panel; recurring work stays a host timer the administrator
  installs.
- **A second panel or agent reconciling the same stacks.** One mutator per stack;
  another panel may coexist only on a separate set of directories.
