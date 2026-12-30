# Product

## Problem
Administer a small number of Docker Compose stacks on **a single host**, from the browser, without heavy tooling and without locking data into a proprietary database.

## Personas
A trusted technical administrator. No multi-tenancy, no access for untrusted users. Mounting the Docker socket is equivalent to granting very high privileges on the host.

## V1 (acceptance criteria)
- Create a named stack directory from raw Compose and optional `.env`, validating before publication without deployment ([ADR 0024](adr/0024-controlled-stack-creation.md)).
- Read-only deployed image metadata per container and separately declared Compose labels ([ADR 0023](adr/0023-deployment-metadata.md)).
- Display valid Compose directories and the **real** state of projects/services.
- Read/edit the raw Compose file and `.env`, without automatic rewriting of comments.
- Validate a change against the effective directory, files and project identity.
- Save with concurrent-change detection and the ability to return to the previous state.
- Start, stop, restart, pull images on their own (for the whole stack or one service) or followed by an up (predefined, explicit actions), and see which services have an update ready, from which version to which, before applying it ([ADR 0011](adr/0011-pull-and-update-ready.md), [ADR 0041](adr/0041-targeted-pull-and-remote-image-check.md)). A manual **Check** reads each registry to tell whether a tag moved upstream before anything is downloaded; anything it cannot prove is shown as unknown with a reason, never as a verdict. A read-only **Updates** page inventories those facts across eligible stacks, deduplicating equivalent image references while keeping every affected service visible ([ADR 0070](adr/0070-cross-stack-image-update-inventory.md)).
- Follow progress via SSE and review the real state after an interruption.
- View Compose logs, without an interactive console.
- Show read-only Docker diagnostics: engine facts, per-container and per-stack CPU/memory, and Docker-managed disk usage, with no history and no host agent ([ADR 0015](adr/0015-readonly-engine-insights.md)).
- Run a stack's declared, non-interactive application actions (Composer, npm or Bun scripts, or fixed commands) from a dedicated page, one at a time under the per-stack lock, with live bounded output ([ADR 0026](adr/0026-application-toolbox.md)).
- When explicitly enabled, run ad-hoc non-interactive commands in one verified running service container, sequentially with per-step outcomes and an optional bounded remembered-command history; no terminal, interactive input, host shell or automatic replay ([ADR 0071](adr/0071-service-command-sequences.md)).
- Run an opt-in rollout of one explicitly declared service: start a second instance, wait for it to become healthy, optionally drain the old one, then stop and remove only the old container, with conditional cleanup before drainage and an intervention after it ([ADR 0035](adr/0035-optional-service-rollout.md)).
- Manually deploy one exact immutable image digest to one explicitly declared ordinary Compose service, with complete effective-configuration proof, a protected recovery image, byte-preserving `.env` promotion, single-service recreation and deployed/healthy verification; no zero-downtime or machine trigger is claimed ([ADR 0065](adr/0065-digest-deploy.md)).
- Show non-loopback server interface addresses with copyable fields, and list host-maintained local image build recipes as copyable operator scripts without executing them ([ADR 0068](adr/0068-server-resources-and-image-build-recipes.md)).
- Maintain Docker storage from the Server page, manual only: a fixed build-cache prune with a one-week floor, and local images classified as Used, Desired, Protected or Reclaimable — explicit removal of selected immutable IDs after review, revalidated per image, no `--force`, one run at a time under the global engine lock, authenticated and CSRF-protected, never containers or networks, and no scheduler ([ADR 0040](adr/0040-docker-storage-maintenance.md), [ADR 0064](adr/0064-explicit-image-reclamation.md)). Exact unused local volumes may also be selected, reviewed by name and creation timestamp, and removed one at a time after fresh identity revalidation, with no bulk prune and no `--force` ([ADR 0068](adr/0068-server-resources-and-image-build-recipes.md)).
- Link a stack to an external database explorer (LibreDB Studio, Adminer, pgAdmin…) through a declarative `x-compose-panel.database` extension, without the panel contacting the explorer, holding a credential or opening a database ([ADR 0027](adr/0027-external-database-explorer-links.md)).
- Start from a curated Compose recipe for a complementary hosting service: a reviewed, version-pinned prefill of the existing **New stack** form, editable and owned by the operator afterwards, with no catalogue, provisioning engine or dedicated lifecycle ([ADR 0058](adr/0058-curated-compose-recipes.md)).
- Attach a public domain to a stack service through an optional host Caddy helper: one managed file per domain, published only after validation, with reload and honest rollback, and only to a loopback-bound upstream port ([ADR 0030](adr/0030-optional-caddy-sites.md)).
- Single-administrator authentication, CSRF, correct sessions and minimal audit logging without secrets.
- Update the panel itself from the browser, for the documented Docker deployment of the official image: pull its own image tag, install it only when its release and digest registration are at least 72 hours old and match the published digest, then recreate its container through an independent one-shot updater that keeps the previous image for rollback, with the outcome read back from Docker ([ADR 0018](adr/0018-self-update.md), [ADR 0028](adr/0028-versioned-release-registry.md)). A local-build deployment can be explicitly migrated to that same official image, preserving its Compose configuration and rollback file/image without becoming a generic image switcher ([ADR 0069](adr/0069-official-image-migration.md)).

## Shape

Compose Panel is a Compose-first hosting panel: one server, one trusted
administrator, Compose files on disk and the Docker CLI as the sources of truth
([ADR 0056](adr/0056-compose-first-web-hosting.md)). Three layers share that
ground.

| Layer | Content | Status |
| --- | --- | --- |
| Compose applications | Stacks and services, raw configuration, logs and diagnostics, declared application actions, explicitly enabled service command sequences, bounded rollout, optional Caddy domain attach | Core |
| Managed websites | PHP provisioning, Git releases, Composer preparation, deploy and rollback, existing database attachment, offsite backup and verified restore | Optional, opt-in per site (manifest) |
| Shared maintenance | Image checks and the cross-stack update inventory; bounded grouped updates stay future work; read-only Docker diagnostics | Crosses both layers |

An item belongs to *shared maintenance* when it acts on the same facts for a
hand-written stack and for a managed site. The cross-stack image inventory is
the first example: it concerns any eligible service on any stack, not only a
managed site. Grouped updates remain a separate future change.

## Accepted scope extensions

Each extension below is in scope, bounded by its own ADR, and none of them
widens the access model: one administrator, loopback binding, no database, no
scheduler.

- A bounded, opt-in rollout of one declared service, which is not a general
  orchestrator ([ADR 0035](adr/0035-optional-service-rollout.md)).
- Manual digest-pinned deployment of one declared ordinary Compose service,
  with `.env` remaining the durable desired state and rollback remaining an
  explicit later deployment ([ADR 0065](adr/0065-digest-deploy.md)).
- A declared, non-interactive application action toolbox built from each
  project's own Composer/npm/Bun scripts or fixed manifest commands
  ([ADR 0026](adr/0026-application-toolbox.md)).
- A separate, explicitly enabled ad-hoc service command escape hatch: one
  verified container, bounded non-interactive sequences, first-failure stop,
  optional remembered commands and no terminal or replay
  ([ADR 0071](adr/0071-service-command-sequences.md)).
- A declarative external link to a database explorer: a URL built from trusted
  configuration, never a SQL client or a credential store
  ([ADR 0027](adr/0027-external-database-explorer-links.md)).
- Managed websites: one versioned manifest opts a hand-written stack into
  one bind-mount release layout, or generates the one fixed PHP profile
  ([ADR 0042](adr/0042-managed-site-ownership.md)). The creation form, preview,
  deterministic generated files, reserved loopback port, drift refusal and
  explicit regeneration are part of it; the first release is an explicit
  baseline action, not a deployment.
- Manual Git deployment for those bind-mount stacks only: immutable releases, an
  atomic pointer switch, a verified serving revision and a probed code rollback,
  with no scheduler, webhook, image build or migration
  ([ADR 0043](adr/0043-bounded-git-release-lifecycle.md)).
- The fixed disposable Composer preparation; npm, asset pipelines and arbitrary
  scripts stay out ([ADR 0045](adr/0045-disposable-composer-preparation.md)).
- An existing database attachment: one operator-provisioned database per site,
  one declared external network joined only by the runtime service, and an
  operator-owned env file; the panel never connects, runs SQL or stores a
  credential ([ADR 0048](adr/0048-existing-database-attachment.md)). The site
  manifest may also declare the same explorer link as an ordinary stack, with no
  generated-file change ([ADR 0059](adr/0059-managed-site-database-explorer-link.md)).
- A manual offsite backup and a verified restore into isolation: declared
  persistent roots and one optional dump, fixed private credentials, pinned
  one-shot tooling and an accepted snapshot id; no deletion, no scheduler and no
  stored credential value ([ADR 0049](adr/0049-offsite-backup-and-restore.md)).
- Site-scoped machine triggers for deploy and backup: a digest-only verifier, a
  bounded request window and a consumed nonce; the panel runs no timer
  ([ADR 0050](adr/0050-ci-triggered-deploy.md),
  [ADR 0051](adr/0051-timer-triggered-backups.md)).
- Read-only retention preview, snapshot inventory and repository check: they
  measure and report, and never delete, repair or unlock
  ([ADR 0052](adr/0052-retention-preview.md),
  [ADR 0053](adr/0053-read-only-snapshot-inventory.md),
  [ADR 0054](adr/0054-read-only-repository-check.md)).

Managed-site Git sources can use public HTTPS or private SSH with a
repository-scoped read-only key and an independently pinned host key
([ADR 0047](adr/0047-private-git-over-ssh.md)).

## Explicit operational intent

Destructive and bulk operations expose their concrete targets before execution.
The operator selects or approves those targets, and the panel revalidates them
at execution time. Prefer bounded operations over opaque global commands: remove
selected images, update selected services, deploy this digest, deploy this
previous digest, remove these snapshots, restart selected services.

## Architectural invariants (protected)

These are the contracts that every change must preserve.

- Compose files on disk and the Docker CLI remain the sources of truth; every
  panel action is reproducible with `docker compose` alone.
- **No panel-owned state is required to run or recover the hosted
  applications.** The panel keeps no database, durable queue or scheduler today;
  a future local store, if any, must stay disposable.
- **One mutator per stack.** A second panel or agent may coexist only on a
  separate set of Compose directories.
- **An unknown outcome is never presented as success.** The panel reports what
  it can prove and the operator reconciles with Docker.
- Docker is called with a fixed executable and explicit argument vectors; no
  shell interpolation of request or operator input.
- One trusted administrator; mounting the Docker socket is equivalent to
  granting very high privileges on the host.
- A managed or generated file is validated and published deliberately, not
  rewritten as a side effect of a read.

## Current scope limits (revisitable on a concrete need)

Each item is a decision about the current product, not a permanent prohibition.
Reopening one needs a concrete need and its own ADR
([ADR 0056](adr/0056-compose-first-web-hosting.md)).

- Podman provider, per-stack network options, full volume/network/image or
  registry management UI, CVE scanning, automatic update policies, and
  panel-managed scheduling. Exact-identity removal of unused local volumes is
  admitted only in the bounded form of [ADR 0068](adr/0068-server-resources-and-image-build-recipes.md).
- Public API, a notification engine, alerts, and monitoring with retained
  history.
- A host agent or host toolbox, and operating-system administration: package
  transactions, reboot orchestration, firewall, users, package repositories,
  distribution upgrades.
- Terminal / PTY, general-purpose file manager, graphical Compose editor, an
  application catalogue or app store, remote recipe registry, encrypted secrets
  editor, plugins, Kubernetes. Curated Compose recipes are admitted in one
  narrow form only: a reviewed prefill of the existing creation form, with no
  provisioning engine or lifecycle
  ([ADR 0058](adr/0058-curated-compose-recipes.md)). Host-maintained local image build
  recipes are documentation in executable form: displayed and copied, never
  executed by the panel, and never fetched remotely ([ADR 0068](adr/0068-server-resources-and-image-build-recipes.md)).
- Multi-host orchestration: one panel per server. A central aggregate view is
  not planned today.

Read-only operational visibility is admitted in bounded form: a local image
inventory with storage classification, volume sizes, server interface addresses,
current host health (load, memory, disk, reboot required), and exporting the
existing audit log. It uses no host agent and no historical store;
administering the operating system stays outside the product.

Deferred to their own ADR, and therefore not refused: live promotion of a
restored snapshot, retention automation with a separate deletion credential,
production cutover and cloning, a second runtime profile, support for Compose
override files, and a machine trigger for the rollout of an ordinary stack.

## Known technical limitations

These are current gaps in implemented features, not product refusals.

- The managed-site CI trigger through a real installed TLS proxy remains to be
  rerun on a disposable host after [ADR 0061](adr/0061-machine-credentials-behind-basic-auth.md)
  added the dedicated `X-Compose-Panel-Token` header and proxy log filter. The
  Linux TLS fixture covers both credentials and log redaction; the 2026-11-27
  pilot record stays the historical partial result.
- Service rollout refuses published ports; the Caddy loopback-port integration is
  therefore incompatible. There is no official discovery-proxy recipe yet.
- Digest deployment for ordinary Compose stacks is manual and single-instance:
  it does not create an initial deployment, support several replicas or an
  explicit Compose `platform`, provide zero-downtime, roll back automatically,
  or accept a CI/machine trigger yet. Rollback is a later explicit deployment
  of the protected verified digest ([ADR 0065](adr/0065-digest-deploy.md)).
- Service command sequences do not support interactive input, multiline shell
  scripts, replicas, a user or working-directory override, or automatic
  continuation after an interruption ([ADR 0071](adr/0071-service-command-sequences.md)).
- Docker image reclamation protects `compose-panel:rollback` and declared images
  and removes only explicitly selected Reclaimable IDs. The build-cache prune
  keeps Docker's one-week age floor, and there is no automatic retention or
  cleanup schedule.
- Managed-site SQL backup covers MariaDB only, and ordinary Compose stacks have
  no declared backup/restore contract.
- Host health (load, memory, swap, filesystem, reboot required) is admitted as
  read-only visibility but is not shown yet; `/server` reads Docker facts and
  network interface addresses only.

## Assumed non-goals
- Multi-user access, roles or delegated per-stack permissions: one trusted
  administrator is an invariant.
- No orchestrator: container restart policies belong to Docker. A bounded,
  opt-in rollout of one declared service is the explicit exception
  ([ADR 0035](adr/0035-optional-service-rollout.md)); it is not a general
  deployment engine.
- No automatic resumption of interrupted `pull`/`up` commands. Reconciliation
  with Docker stays manual.
- No API or protocol compatibility with other panels.
