# Compose Panel

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/logo-on-dark.svg">
  <img src="docs/assets/logo-on-light.svg" alt="Compose Panel" width="640">
</picture>

A small, self-hosted **Compose-first hosting panel** for **one Linux server**: it runs existing Compose applications and, optionally, a conventional website workflow for them ([ADR 0056](docs/adr/0056-compose-first-web-hosting.md)). Your Compose files on disk stay the source of truth and Docker stays in charge of the containers: everything the panel does, you can still do with the `docker compose` CLI.

> **For a single trusted administrator.** The panel only ever listens on `127.0.0.1`, so a port mapping cannot expose it by mistake. Reach it through an SSH tunnel (`ssh -L5081:127.0.0.1:5081 you@host`), over HTTPS with Caddy on the same host, or both at once: `COMPOSE_PANEL_PROXY_ORIGINS` lists the allowed origins and `COMPOSE_PANEL_ALLOW_LOOPBACK=true` keeps the tunnel, see [docs/deployment.md](docs/deployment.md#behind-caddy-https).

## What it does

### Compose applications

Every stack stays a normal Compose directory that `docker compose` can run on its own.

- **Lists your stacks**: each folder in the stacks directory that contains exactly one Compose file, with its real state as reported by Docker (`unknown` when Docker cannot tell, never a guess).
- **Creates a stack** from a name, raw Compose text and optional `.env`: validates in the new folder, refuses existing paths and deployed project collisions, and creates the files without pulling or starting anything ([ADR 0024](docs/adr/0024-controlled-stack-creation.md)).
- **Edits `compose.yaml` and `.env` as raw text**: comments and formatting are kept. Every change is checked with `docker compose config` before anything is written, each save keeps a backup, and a file changed elsewhere in the meantime is detected instead of overwritten.
- **Runs a fixed set of actions**: Up, Pull + up, Restart, Start, Stop and Down, one at a time per stack — Restart and Up can also target a single service from the Services table. An action keeps running if you close the page, and its output streams live.
- **Rolls out one declared service with a short overlap** (optional, off by default): start a second instance, wait for it to become healthy, optionally drain the old one and let a reverse proxy move traffic, then stop and remove only the old container. Cleanup of the candidate is conditional before drainage; after the first drain attempt the panel reports an intervention rather than rolling back ([ADR 0035](docs/adr/0035-optional-service-rollout.md)).
- **Deploys one exact immutable image digest** to one explicitly declared ordinary Compose service: the panel proves the candidate changes only that service image, pulls the exact `repository@sha256:…`, preserves the previously verified image as a protected recovery point, promotes only the digest value in `.env`, recreates only that service and verifies the running image ID plus Docker health when one exists. This is manual and not zero-downtime; CI-triggered digest deployment is not implemented yet ([ADR 0065](docs/adr/0065-digest-deploy.md), [operations](docs/operations.md#manual-digest-deployment)).
- **Follows logs** live (`docker compose logs --follow`), for the whole stack or one service, with a choice of line counts.
- **Shows deployed versions** per container from OCI image labels, with full repository digests and image IDs. Optional `stack.*` labels declare environment, branch, version, commit and build/application links and an informational deployment owner separately ([metadata convention](docs/operations.md#deployment-metadata)).
- **Runs application actions** from a dedicated **App actions** page: a stack declares, through an `x-compose-panel` Compose extension, the services whose Composer/npm/Bun scripts, or fixed commands for images without a package manager, are exposed from each project's own manifest. One action at a time under the per-stack lock, a fixed non-interactive command, live bounded output, one running container per service, and no free arguments ([ADR 0026](docs/adr/0026-application-toolbox.md), [ADR 0036](docs/adr/0036-exec-runner.md)).
- **Runs advanced service commands** only when explicitly enabled: one verified running container, one non-interactive argv per line, sequential execution that stops at the first failed or unknown command, live bounded output, optional bounded remembered commands, and no terminal, stdin/TTY, host shell or automatic replay ([ADR 0071](docs/adr/0071-service-command-sequences.md)).
- **Attaches domains through Caddy** (optional, off by default): from the stack page, route a public domain to a service port published on `127.0.0.1`, then detach it. A small host helper writes only its own per-domain files, never your main `Caddyfile`, refuses a domain already routed elsewhere, validates before reloading and rolls back a failed reload. DNS and HTTPS are left for you to check. Host setup is one command: `sudo bash scripts/setup-caddy.sh --check`, then `--install` ([ADR 0030](docs/adr/0030-optional-caddy-sites.md), [setup](docs/deployment.md#optional-caddy-site-management)).
- **Starts from a reviewed recipe when you need one**: **New stack** offers a curated, version-pinned prefill for a complementary hosting service - LibreDB Studio first, so a stack's database can be browsed from the browser. It fills the existing form only: no secret is generated, no port is allocated, and the stack is ordinary once created ([ADR 0058](docs/adr/0058-curated-compose-recipes.md)). The explorer link itself stays declarative and the panel never contacts the explorer or holds a credential ([ADR 0027](docs/adr/0027-external-database-explorer-links.md), [LibreDB example](docs/integrations/libredb.md)).

### Managed websites (opt-in per site)

An opinionated hosting workflow for conventional websites, one stack per site. A stack opts in with its own `compose-panel-site.json` manifest; ordinary stacks are unchanged and there is no global enable flag ([ADR 0063](docs/adr/0063-managed-sites-stable.md)). The real-host checklist run on 2026-11-27 is kept as history ([record](docs/validation/managed-site-pilot-2026-11-27.md)); known limitations are listed in [docs/product.md](docs/product.md#known-technical-limitations).

- **Creates a managed PHP site**: a bounded form previews and writes a trusted `compose-panel-site.json`, a deterministic Compose file, an Nginx gateway policy and a pinned OPcache policy, with one reserved loopback port. It starts nothing; **Publish baseline** fetches the first immutable release, and generated-file drift or raw saves are refused server-side ([ADR 0042](docs/adr/0042-managed-site-ownership.md), [ADR 0043](docs/adr/0043-bounded-git-release-lifecycle.md)).
- **Deploys one exact Git revision**: immutable releases, an atomic `current` switch, a forced runtime recreation and a verified serving revision over the actual loopback binding, with a probed code rollback and an attempt marker when the outcome is ambiguous ([ADR 0043](docs/adr/0043-bounded-git-release-lifecycle.md)). Private Git uses one read-only key and a pinned host key per site ([ADR 0047](docs/adr/0047-private-git-over-ssh.md)).
- **Attaches one existing database to a managed site**: a manifest v2 declaration names MariaDB, MySQL or PostgreSQL and one external network. Only the runtime service joins it; the gateway stays on the project network. A private `0600` env file is checked before Up, Start, Restart, Rollout or Deploy, and the panel never connects to the database, runs SQL or stores a credential ([ADR 0048](docs/adr/0048-existing-database-attachment.md)). A version 4 manifest may also declare the explorer link for the site card, without changing the generated files ([ADR 0059](docs/adr/0059-managed-site-database-explorer-link.md)).
- **Backs up a managed site offsite on demand**: a manifest v3 `backup` block names one Restic repository and, optionally, one MariaDB database. **Back up now** stages only the declared persistent roots, dumps only that database, uploads with a pinned Restic container and verifies the exact snapshot id. **Verify and restore** takes one exact snapshot into a private directory, checks every file against its recorded size and SHA-256, and imports SQL into a disposable internal-network database with no production credentials or published port; the live site is not modified. Credentials stay in fixed `0600` files the panel never reads, a possibly-completed upload stays marked until acknowledged, and the panel deletes no snapshot and runs no scheduler ([ADR 0049](docs/adr/0049-offsite-backup-and-restore.md)).
- **Lets a CI promote the commit it tested**: a manifest v3 `ci` block and a fixed digest-only verifier file enable `POST /api/managed-sites/<stack>/deploy`. One authenticated request names the exact SHA, the configured ref, a nonce and a UTC timestamp; the panel checks the digest, the 300-second window, the consumed nonce and the fetched branch tip, then runs the same manual deploy under the lock. The panel stores no usable token and adds no scheduler or webhook registry ([ADR 0050](docs/adr/0050-ci-triggered-deploy.md), [HTTPS proxy setup](docs/deployment.md#trigger-a-deploy-from-ci)).
- **Lets a host timer request the guarded backup**: a manifest v3 `backup.trigger` and a separate digest-only verifier enable `POST /api/managed-sites/<stack>/backup`. One authenticated request with a nonce and UTC timestamp runs the same manual backup under the lock; the panel records the last attempt, the last good snapshot, the last verified restore and reports overdue from the declared interval. It runs no timer, deletes no snapshot and stores no usable token ([ADR 0051](docs/adr/0051-timer-triggered-backups.md)).
- **Measures a declared retention policy without deleting anything**: a manifest v3 `backup.retention` block feeds one lock-held `restic forget --dry-run` through the pinned client. The panel shows the exact removal set and warns when the last good or last verified snapshot would go; the real prune stays an operator procedure with a separate deletion credential ([ADR 0052](docs/adr/0052-retention-preview.md)).
- **Lists a site's snapshots before restoring**: a read-only page asks the pinned client for this site's tagged snapshots and shows their ids and timestamps, newest first, then pre-fills the exact-id restore form. It runs no forget/prune, extracts and deletes nothing and adds no credential ([ADR 0053](docs/adr/0053-read-only-snapshot-inventory.md)).
- **Checks a site's backup repository**: **Check repository** runs one lock-held operation with the pinned Restic `check --no-lock --read-data-subset 32M` against this site's repository — the structure plus a random 32 MiB data sample — and reports only Restic's own answer. It never repairs, deletes, unlocks or stores a result, and neither stdout nor stderr reaches the page ([ADR 0054](docs/adr/0054-read-only-repository-check.md)).

### Shared maintenance

These act on the same facts for a hand-written stack and for a managed site.

- **Checks a registry without pulling**: **Check** on a deployed stack compares the top-level digest a tag resolves to with the digest Docker recorded for that tag, then shows whether **Pull** would bring something newer. Unknown stays unknown (no tag, authentication, rate limit, timeout, ambiguous local digest), `build:` services are not tracked, and no CVE or remote version is claimed ([ADR 0041](docs/adr/0041-targeted-pull-and-remote-image-check.md)). The read-only **Updates** page inventories those comparisons across eligible stacks, deduplicating equivalent image references and distinguishing upstream updates from updates already downloaded but not applied ([ADR 0070](docs/adr/0070-cross-stack-image-update-inventory.md)).
- **Shows Docker diagnostics** on a read-only **Server** page (`/server`): engine facts from `docker info`, per-container and per-stack CPU/memory from `docker stats`, a current-state "Needs attention" list, and Docker-managed disk usage read on demand. It uses only the Docker API: no host agent, no history, and the host view (load, memory, uptime, filesystems, system updates) is not covered ([ADR 0015](docs/adr/0015-readonly-engine-insights.md)).
- **Shows server resource facts**: non-loopback interface addresses with copyable fields, plus a host-maintained TOML catalog of local image build scripts (copy-only; the panel never executes them) ([ADR 0068](docs/adr/0068-server-resources-and-image-build-recipes.md)).
- **Maintains Docker storage on demand** from the Server page: a fixed build-cache prune with a one-week floor, local images classified as Used, Desired, Protected or Reclaimable, and volumes classified by current use — removal only of explicitly selected immutable image IDs or reviewed unused local volume identities, with a per-entry result and no `--force`. One run at a time, never containers or networks. Manual only; recurring cleanup stays a host timer ([ADR 0040](docs/adr/0040-docker-storage-maintenance.md), [ADR 0064](docs/adr/0064-explicit-image-reclamation.md), [ADR 0068](docs/adr/0068-server-resources-and-image-build-recipes.md)).
- **Updates itself** from the **About** page when it runs from the official image: it downloads its own image tag and installs it only once the release and its digest registration are 72 hours old and the image matches both the release and the versioned registry. A short-lived updater container then recreates only the panel container, checks that it comes back healthy and keeps the previous image for a rollback. A local-build deployment can be explicitly migrated to that official image, preserving its Compose configuration and rollback state without becoming a generic image switcher. Your stacks keep running, and the result stays visible after the restart ([docs/deployment.md](docs/deployment.md#updating-from-the-browser)).

**Works on a phone**, in light or dark mode, with server-rendered pages and a few lines of plain JavaScript.

It deliberately has no interactive terminal, no file browser, no generic arbitrary Docker command, no database engine or SQL client of its own and no multi-user support. The opt-in service command escape hatch is deliberately narrower than those: one verified in-container argv at a time, never a shell or terminal ([ADR 0071](docs/adr/0071-service-command-sequences.md)). It is not a general Docker-management or Linux-administration panel: Podman, host maintenance, CVE scanning and automatic update policies are explicitly not planned ([ADR 0056](docs/adr/0056-compose-first-web-hosting.md)). Stacks that use Compose override files are refused rather than half-managed.

## Security in short

One admin account (Argon2id password hash), in-memory sessions with idle and absolute timeouts, CSRF protection and strict origin checks on every change, rate-limited sign-in. Docker is always called with a fixed executable and explicit arguments, never through a shell. Symbolic links and path escapes are refused, and `.env` values never appear in logs or error messages. Details in [docs/security.md](docs/security.md).

Mounting the Docker socket gives the panel full control of the host's Docker: only run it for an administrator you would trust with `root`.

## Deploy

On a fresh **Debian 12/13 or Ubuntu Server 24.04/26.04** (amd64/arm64), the
interactive installer prepares Docker, Caddy, the panel and its domain helper:

```sh
git clone https://github.com/lekoala/compose-panel.git
cd compose-panel
sudo bash scripts/install.sh --check
sudo bash scripts/install.sh
```

It defaults to private SSH access, with optional HTTPS protected by a separate
Caddy password. See [installation and validation status](docs/installation.md)
for prerequisites, existing-host refusals and the pending real-VM checks.

For manual deployment or a local image build:

You need Docker Engine with Compose v2 and a stacks directory already managed by
`docker compose`. No Bun install is required on the host: the image provides it.

```sh
# 1. Clone and copy the env file
git clone https://github.com/lekoala/compose-panel.git
cd compose-panel
cp deploy/compose-panel.env.example deploy/compose-panel.env

# 2. Build (or pull) the image first, so step 3 can use it
docker compose -f deploy/compose.yaml build

# 3. Generate the admin password hash with the image itself (no Bun on the host)
read -rsp "Compose Panel password: " COMPOSE_PANEL_PASSWORD; echo
export COMPOSE_PANEL_PASSWORD
docker run --rm --entrypoint bun -e COMPOSE_PANEL_PASSWORD \
  compose-panel:local src/scripts/hash-password.ts
unset COMPOSE_PANEL_PASSWORD

# 4. Put the hash and a unique COMPOSE_PANEL_ADMIN_USER in
#    deploy/compose-panel.env. Keep the hash in single quotes: its "$" must
#    reach the panel literally (Compose interpolates unquoted env_file values).

# 5. Lock the file down and start
chmod 600 deploy/compose-panel.env
docker compose -f deploy/compose.yaml up -d
```

The stacks directory must be mounted at the same path inside and outside the
container. Backups, rollback and the release checklist are in
[docs/deployment.md](docs/deployment.md). Every setting is documented in
[docs/configuration.md](docs/configuration.md); [.env.example](.env.example) is
the minimal file for a manual or local run. If sign-in or a stack looks wrong,
see [docs/troubleshooting.md](docs/troubleshooting.md).

## Develop

To see the panel right away, without Docker or any setup:

```sh
bun install
bun run preview          # http://127.0.0.1:5081, sign in as admin / preview
```

The preview runs the real panel on demo stacks (in `.preview/`, git-ignored) with a **simulated** Docker: listing, stack creation, editing and validation, actions with live output, command sequences and history, logs and the activity log all work, and no Docker command ever runs. **New stack** writes only demo files; validation is simulated. `bun run preview --reset` recreates the demo stacks.

To run it against your own stacks and the real Docker CLI, you need Bun 1.5.0+, a stacks directory, and optionally the Docker CLI with Compose v2 (the **Check** button also needs the Buildx plugin). Without Docker, stacks are simply listed as `unknown`.

```sh
bun install
COMPOSE_PANEL_PASSWORD='change-me-please' bun run hash-password
# COMPOSE_PANEL_DEV=true allows the default "admin" username, for local development only.
STACKS_DIR=/opt/stacks COMPOSE_PANEL_ADMIN_PASSWORD_HASH='$argon2id$...' COMPOSE_PANEL_DEV=true bun run dev
```

On PowerShell:

```powershell
bun install
$env:COMPOSE_PANEL_PASSWORD = 'change-me-please'
bun run hash-password
$env:STACKS_DIR = 'D:\stacks'
$env:COMPOSE_PANEL_ADMIN_PASSWORD_HASH = '$argon2id$...'
$env:COMPOSE_PANEL_DEV = 'true'
bun run dev
```

Then open `http://127.0.0.1:5081`.

```sh
bun run test       # unit and integration tests
bun run test:coverage  # read-only text coverage report
bun run typecheck
bun run build:client  # rebuild public/app.js from src/client/main.ts
bun run check:client  # verify the committed public/app.js is up to date
bun run test:wsl   # on Windows: the same suite on Linux through WSL
bun run test:proxy:wsl  # on Windows: end-to-end check behind a real Caddy (TLS)
bun run test:caddy:wsl  # on Windows: Caddy helper against a real, disposable Caddy
bun run test:docker-lab:wsl  # on Windows: collisions and SIGTERM on a disposable Docker-in-Docker daemon
bun run test:managed-sites:wsl  # on Windows: the managed-site mount/switch lab, without the panel
bun run test:managed-sites-e2e:wsl  # on Windows: the real deploy, refusals, killed deploys and the MariaDB/isolation fixture
bun run test:git-ssh:wsl  # on Windows: real Git/OpenSSH authentication in a loopback-only container
```

`test:wsl` needs Bun in the default WSL distribution. It copies the working tree into the Linux file system so that the signal, symlink and file-mode tests actually run. Contributors and coding agents: read [AGENTS.md](AGENTS.md) first.

The committed `public/app.js` is built with the Bun version pinned in CI (`1.5.0`). `Bun.build` output is not guaranteed byte-identical across Bun versions, so run `bun run check:client` with that version (or expect a version-only diff).

## Documentation

The same pages are published as a static site at <https://lekoala.github.io/compose-panel/> (built with `bun run docs:build`, deployed by `.github/workflows/pages.yml`).

- [docs/product.md](docs/product.md): scope and non-goals
- [docs/architecture.md](docs/architecture.md) and [docs/adr/](docs/adr/): how it is built and why
- [docs/security.md](docs/security.md): threat model and invariants
- [docs/deployment.md](docs/deployment.md): deploying, backups, rollback, release checklist
- [docs/configuration.md](docs/configuration.md): operator settings, integrations, advanced tuning and internal seams
- [docs/installation.md](docs/installation.md): interactive Debian/Ubuntu installer, recovery and validation
- [docs/troubleshooting.md](docs/troubleshooting.md): sign-in, stacks, logs and other common issues
- [docs/migrating-from-dockge.md](docs/migrating-from-dockge.md): switching from Dockge, step by step
- [docs/operations.md](docs/operations.md): adding Compose commands safely, switching over from another panel
- [docs/integrations/libredb.md](docs/integrations/libredb.md): linking a stack to an external database explorer (LibreDB example)
- [docs/integrations/runtime-settings.md](docs/integrations/runtime-settings.md): managing PHP/Bun settings from `.env` and applying them with Up
- [docs/roadmap.md](docs/roadmap.md): what may come next
- [CHANGELOG.md](CHANGELOG.md): what changed

## License

Copyright 2026 LeKoala, licensed under the EUPL-1.2 (see [LICENSE](LICENSE)). No third-party panel code was copied into it.
