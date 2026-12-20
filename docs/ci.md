# CI — pipeline

The pipeline lives in `.github/workflows/ci.yml` (`ubuntu-24.04` runners, Bun 1.5.0
pinned): `bun install --frozen-lockfile`, `bun audit`, `bun run typecheck`, `bun fmt --check`, `bun run lint`, `bun run test`,
then a pinned image build, a socket-less smoke test (reads and auth
only, no Docker socket mounted) and Trivy scans that fail on CRITICAL/HIGH.
PR builds never publish images. The workflow also runs weekly on the default
branch, so new fixable CVEs and expired exceptions fail without a push.

The installer fixtures (`tests/install.test.ts`,
`tests/install-preflight.test.ts`) also run under Debian's userland: a separate
job starts the pinned `oven/bun` image from the `Dockerfile`, with no network,
no daemon, a read-only checkout and an unprivileged user (as on the Ubuntu
runner, so ownership and mode checks are not bypassed by root). It covers the
Debian release that image is built on, not every supported release. The installer supports Debian, and `find`, `grep`, `stat`,
`timeout` or `flock` behave differently there than on the Ubuntu runner. Bump
that image tag and digest together with the `Dockerfile` `FROM`.

`bun run lint` uses Bun 1.5's built-in linter with the default recommended
rules and fails on warnings (`--max-warnings 0` in the script). Type-aware rules
stay off because their findings are dominated by interface-required async stubs
in tests. See the quality gates in [AGENTS.md](../AGENTS.md).

Coverage is a local, read-only diagnostic, never a CI gate: `bun run
test:coverage` runs the suite with Bun's built-in coverage reporter and prints
the per-file text report (any coverage output directory is set to the
git-ignored `.temp/coverage`). There is no threshold; use the report to find
untested paths, not to enforce a percentage. It measures the server TypeScript
loaded by the tests; the browser bundle `public/app.js` is executed as text and
is not instrumented the same way.

All four scans explicitly pin Trivy v0.76.2 through the action's `version`
input; the pinned trivy-action v0.36.0 otherwise defaults to Trivy v0.70.0.
Update the scanner version in both workflows together. Updating the scanner
does not update dependencies embedded in the image it scans.

Scans: a filesystem scan covers dependencies and secrets
(`scanners: vuln,secret`, skipping `node_modules`/`private`/`.git`), and the
built image is scanned separately. Both gate on `CRITICAL,HIGH`. The image scans
(CI and release) skip CVEs that have no fix published (`ignore-unfixed`): most
come from Debian base packages and no update can remove them. Every fixable
finding still fails the build unless `.trivyignore.yaml` lists it with a
reason, the exact path and an `expired_at` date; past that date the entry stops
applying and the scan fails again. Remove an entry as soon as a pinned version
carries the fix. The image installs no `gnupg` (apt reads the `.asc` key
directly), to keep unused packages and their CVEs out. The build runs no
`apt-get upgrade`: Debian fixes arrive through deliberate base digest
refreshes or explicitly version-pinned, targeted package fixes (ADR 0038),
not a blanket upgrade as a side effect of the build date. The base image
is pinned by version and multi-arch digest in the `Dockerfile`, and every GitHub
Action is pinned to a full commit SHA (with the human tag in a comment). The
runner image is pinned too (`ubuntu-24.04`, not `ubuntu-latest`), so a new
Ubuntu release never changes the build silently. Bump them deliberately and
re-run the smoke checklist when you do; prefer action releases that run on a
supported Node.js (`runs.using` in their `action.yml`).

Update tracking: Dependabot (`.github/dependabot.yml`) proposes base image
digest refreshes for the pinned Bun tag and pinned GitHub Actions updates; the `FROM` reference is written
literally because Dependabot does not resolve `ARG` values in `FROM`. Bun
version bumps stay manual (Dockerfile `FROM` and `base.name` label, workflow
`bun-version`). Docker CLI, Compose and Buildx come from apt and their release
pages, which Dependabot cannot track: check for a new Compose or Buildx release
before the earliest `expired_at` in `.trivyignore.yaml`, and bump
`DOCKER_COMPOSE_VERSION` with the CI `COMPOSE_VERSION`/`COMPOSE_SHA256` or
`DOCKER_BUILDX_VERSION` on its own.

Reproducibility: the base image and Docker tooling versions are pinned and
builds are security-scanned, but exact byte-for-byte reproducibility is not
guaranteed (apt resolves `ca-certificates` and `curl` at build time).

The 2026-11-09 image report requires apt/libapt-pkg7.0 3.0.4 and zlib1g
1:1.3.dfsg+really1.3.1-1+deb13u1, the 2026-11-25 report requires libzstd1
1.5.7+dfsg-1+deb13u1 (CVE-2026-124851), the 2026-12-07 report requires
openssl, libssl3t64 and openssl-provider-legacy 3.5.10-1~deb13u1
(CVE-2026-107494, CVE-2026-124709), the 2026-12-11 report requires libc6 and
libc-bin 2.41-12+deb13u6 (CVE-2026-136270), and the 2026-12-19 report requires
login.defs and passwd 1:4.17.5-0+deb13u1 (CVE-2026-150246); the Dockerfile
installs these exact fixes. A base digest refresh that already carries them
should replace the matching pins.

Docker CLI 29.10.2 is built with Go 1.27.5, which fixes the five Go 1.26.10
standard-library findings (CVE-2026-97044, CVE-2026-97047, CVE-2026-97048,
CVE-2026-97049, CVE-2026-97053) reported at `usr/bin/docker` in the
2026-12-19 scan; no exception is needed for that binary.

Compose 5.8.1 still declares `golang.org/x/net` v0.60.0, so the module-level
CVE-2026-78661 finding (advisory package fixed in v0.62.0) keeps appearing.
The advisory package `golang.org/x/net/html` is not linked into the binary:
a symbol-table search finds other x/net packages but not that one, so Trivy is
reporting a build-list module rather than compiled code. A maintainer-approved
exception still covers only this CVE at the Compose binary path, now until
2027-02-19, and is re-decided after repeating the symbol check
([ADR 0039](adr/0039-temporary-compose-html-cve-exception.md)); it does not
claim the binary is fixed or non-exploitable.

Buildx 0.39.1 (the newest trixie package and upstream release on 2026-11-25)
still declares `github.com/moby/go-archive` v0.2.0, so CVE-2026-17106 appears
at the Buildx plugin path. The advisory's extraction package is the module
root, while the binary carries only the build-info module line and no
`github.com/moby/go-archive.` symbol; a scoped exception covers only this
CVE/path until 2027-02-19
([ADR 0046](adr/0046-buildx-archive-cve-exception.md)). Both exceptions are
re-decided at expiry after repeating the symbol check, and are removed as soon
as a pinned release carries the fix.

Compose 5.8.1 and Buildx 0.39.1 are still the newest trixie packages and
upstream releases on 2026-12-19, but both embed Go 1.27.4 and declare
`golang.org/x/net` v0.60.0 (Compose) and v0.62.0 (Buildx). Scoped exceptions
cover CVE-2026-97044, CVE-2026-97047, CVE-2026-97048, CVE-2026-97049,
CVE-2026-97050 and CVE-2026-97053 at both plugin paths until 2027-02-19
([ADR 0066](adr/0066-compose-buildx-go-cve-exceptions.md)). These standard
library packages are compiled into the plugins; the exceptions are temporary
risk acceptance pending upstream rebuilds, not a non-exploitability claim.
Remove them when the pinned packages report Go 1.27.5+ (or 1.26.12+) and
`golang.org/x/net` v0.64.0+ as applicable.

Image metadata: the runtime stage carries OCI `org.opencontainers.image.*`
labels (title, description, url, source, licenses, vendor, version, revision).
`VERSION`/`REVISION` are passed as build args from CI (`package.json` version and
`GITHUB_SHA`) and default to `dev`/`unknown` for a local build; no timestamp
is added. There is **no OCI icon
field** — a registry logo (e.g. the GHCR package or Docker Hub repository
avatar) is configured on the registry side, not from the image. The panel's own
favicon/logo ship in `public/` and are served by the app.

Dependency audit: `bun audit` runs on every build (baseline 2026-10-10: no
vulnerabilities, 4 packages). Fix advisories with deliberate version bumps,
regenerate the lockfile and re-run `bun run verify`; never rewrite ranges
blindly (`bun audit fix -L` needs the same review as a dependency change).
`@types/bun` is type-only and may lag the runtime by a patch release
(`@types/bun@1.5.0` with Bun 1.5.0); bump it when the matching version is
published. The production-only boot step proves the
server starts with devDependencies stripped (`bun install --production`,
`node_modules/@types` asserted absent, `/health/live` reachable).

`tests/process-linux.test.ts` runs automatically on Linux: disposable Bun
children exercise a real provider subprocess, split UTF-8, abort and timeout
escalation against a child ignoring `SIGTERM`, including a plugin-like child
inheriting the CLI parent's pipes and process group. The provider executable is a
clearly marked fixture; these tests never invoke Docker or access a daemon.
Browser fixtures verify that operation/log text fragments survive SSE insertion.

The test job also runs `tests/compose-config-linux.test.ts` with
`COMPOSE_PANEL_TEST_COMPOSE_CONFIG=1`: real `compose config` resolves project
names from the directory, YAML, `.env` and process environment. Project discovery
is stubbed and every real command is restricted to `config`; no daemon access or
resource mutation occurs. CI first installs the same Compose plugin version as
the image (checksum pinned in the workflow), so the test exercises the version
that ships; bump it together with `DOCKER_COMPOSE_VERSION` in the `Dockerfile`.
A preflight `config` call reports the exit code, timeout and stderr of a failing
Compose (fixture data only) instead of a bare test timeout. Run the same command
manually on Linux with the installed Compose CLI. The ordinary test suite skips this opt-in check.

## Disposable-daemon integration (opt-in)

The read-only Docker integration test (`tests/docker-integration.test.ts`)
runs only with `COMPOSE_PANEL_TEST_DOCKER=1`, on a disposable isolated daemon
with secret-free fixtures — never on a production socket, never in
unattended CI.

The lifecycle test (`tests/docker-lifecycle-linux.test.ts`) creates and removes
containers, so it runs only on a lab daemon started by
`scripts/docker-lab/run.sh` (`bun run test:docker-lab:wsl` from Windows). The
script starts a privileged `docker:dind` container whose daemon listens on a
Unix socket in a private temporary directory (no TCP port) and carries the
engine label `compose-panel-lab=1`, then removes it with its storage on exit.
Privileged DinD isolates Docker resources, not the host: run it on a
development machine or a throwaway VM, never on a server with real stacks.
Before the first mutation the test refuses to continue unless `DOCKER_HOST` is
a `unix://` socket that is not a default daemon socket, `DOCKER_CONTEXT` and
`COMPOSE_*` overrides are unset, the daemon has the lab label and it has no
container. It starts the real server (`bun src/server.ts`) and checks:

- an existing project cannot be taken over by another folder declaring the same
  `name:` or `COMPOSE_PROJECT_NAME` in `.env` (`409`, no container created);
- a unique project is created and stays manageable with the plain CLI;
- on `SIGTERM` during an accepted `up`, a new action is refused (`409`), the
  running one finishes within `COMPOSE_PANEL_SHUTDOWN_GRACE_MS`, the process
  exits 0 and the containers keep running.

The delay is deterministic: `COMPOSE_PANEL_DOCKER_PATH` points to a marked
fixture wrapper that holds only `up` of the delayed project before handing
every call to the real Docker CLI. Not covered: `SIGKILL` (no state survives
a restart by design) and save validation timing, which unit tests
cover.

The rollout test (`tests/rollout-linux.test.ts`) is also opt-in on the same lab
daemon. It builds a small HTTP image, starts Traefik on a project network and
sends continuous fast and slow requests through the proxy while a rollout runs;
a second scenario makes the candidate exit before becoming healthy and checks
that the old instance is kept. Run it with
`bash scripts/docker-lab/run.sh tests/rollout-linux.test.ts`. It refuses a
non-lab daemon exactly like the lifecycle test and never runs in unattended CI.

The maintenance test (`tests/maintenance-linux.test.ts`) is opt-in on the same
lab daemon. It builds backdated and recent fixtures, keeps one image referenced
by a stopped container and a volume with data, then runs each fixed prune scope
through `HostMaintenance` and checks that only the expected artifacts
disappear. It covers both storage stores: the containerd store of Docker 29
keeps its own import timestamp, so a backdated image config is not eligible
there and the test asserts the week-old floor keeps it instead of overreaching.
Never runs in unattended CI.

The managed-site deploy suite (`tests/managed-site-e2e-linux.test.ts`) starts
its own lab daemon through `scripts/managed-sites-e2e/run.sh`
(`bun run test:managed-sites-e2e:wsl`). It creates a real two-commit Git
repository and a real gateway/PHP Compose project inside the lab, publishes the
first commit as the baseline, then drives the real deploy code: a full deploy,
a no-op for the SHA already served, a return to the previous release, a changed
project and a parent bind refused before any mutation, and a second Compose
project left untouched. It then kills the deploy process with `SIGKILL` after
the gateway stop and after the pointer switch and inspects the attempt marker,
the pointer, the containers and the revision probe.

The same suite covers the database attachment (ADR 0048): it builds a PHP 8.3
image with `pdo_mysql`, starts MariaDB 11 in a separate project on an external
network, writes a record through the site, deploys the next commit, rolls back
and reads the record again, and checks that site A's account cannot read or
write site B's table. It also covers the manual backup and verified restore
(ADR 0049): an append-only `restic/rest-server` on the lab host,
`restic/restic` as the client, one managed stack and one declared root. The real
backup runner uploads, the file is deleted, a separate `restic restore <id>`
reads it back, and `restic forget --prune` leaves the snapshot listed. A second
fixture runs a real `mariadb-dump` through `database.cnf`, removes the record
from the live database, executes the restore runner (private extraction and a
disposable internal-network import), and imports the restored dump elsewhere to
read the deleted record back; the live database still reports the deletion. The
Git URL is mapped to a local bare repository by an
injected runner, which re-allows the `file` transport for the fixture; URL
validation and the `https`-only environment stay in the unit tests. The gateway
binds `127.0.0.1` inside the lab daemon's network namespace, so the probe runs
there through `docker exec`. Never runs in unattended CI. Passing it is not host
validation: the real Debian/Ubuntu checklist in
[deployment.md](deployment.md#remaining-real-host-validation) remains required
before the pilot is enabled on a production host.

## Publication (tags only)

Releases are published by `.github/workflows/release.yml`, triggered only by
a maintainer tag (bare semver matching `package.json`, e.g. `0.1.0`, no `v`
prefix). It calls the reusable CI workflow on that tagged commit and refuses
to publish if its checks fail. All CI jobs have `contents: read`; the build job
adds `packages: write`, and only a separate publication job has `contents: write`.
After the smoke test and review: build the Linux image for
`linux/amd64` and `linux/arm64` (arm64 under QEMU) with Bun + Docker CLI +
Compose plugin (pinned, verified with `bun --version`, `docker --version`,
`docker compose version`), scan each platform, then push a multi-platform
version tag plus `latest` to GHCR. Failed publication can be retried, including
a corrected digest. The publication job appends version/digest/revision/date
to `releases.json` on `master` through the Contents API using the current file
SHA, then creates or edits the release digest line. Runs are serialized.
An unchanged digest preserves its registration date; a changed digest remains
in history and restarts the panel's 72-hour wait (ADR 0028). No production
deployment is triggered. Branch protections must allow the reviewed registry
write mechanism; a refused commit stops publication safely.

The lab script accepts optional Bun test paths/options to isolate a regression,
for example `bun run test:docker-lab:wsl tests/toolbox-linux.test.ts`. It keeps
the same disposable daemon and cleanup guards.

## Deployment
Keep the build and deployment steps separate. Publishing an image must **never** automatically update production stacks.
