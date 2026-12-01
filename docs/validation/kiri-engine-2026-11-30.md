# Kiri engine trial - read-only observation (2026-11-30)

Status: **observation only, not a validation**. Only the read-only path was
exercised, and only on WSL 2. No disposable VM was provisioned, no lifecycle,
toolbox, rollout, maintenance or prune test ran against Kiri, and nothing here
adds a supported engine, a harness, a script or a product branch. Docker Engine
remains the target ([ADR 0005](../adr/0005-compose-provider-boundary.md),
[ADR 0040](../adr/0040-docker-storage-maintenance.md)). Kiri is an alternative
whose read path was partially exercised once.

## Question

Compose Panel treats the Compose CLI as its engine contract
([ADR 0005](../adr/0005-compose-provider-boundary.md)). If a Docker-compatible
engine implements that contract, the panel should work unchanged. Kiri claims
Docker API compatibility without `dockerd`, `containerd` or `runc`. The trial
checked how far that claim survives the panel's real calls, without committing
to any engine abstraction.

## Environment

- Windows host, dedicated WSL 2 distribution `cp-kiri-lab` (Ubuntu 24.04.5 LTS,
  kernel `5.15.146.1-microsoft-standard-WSL2`, systemd, 16 vCPU).
- Kiri Linux package `0.3.0`, pinned for the trial:
  `kiri_0.3.0_amd64.deb`,
  SHA-256 `0faaa0ed2f8af21c4bf37684061978403c97385bfd23a1515239caa210197afc`.
- Engine identity: `docker version` reports `platform=Kiri`, server `27.5.1`;
  `docker info` reports `OperatingSystem=Kiri`, `ID=kiri`, `Driver=overlayfs`,
  and a `KernelVersion` equal to the distribution kernel.
- Clients in the distribution: Docker `29.9.2`, Compose `v5.8.0`, Buildx
  `0.38.1`. The panel image pins Docker `29.9.2`, Compose `5.8.0` and Buildx
  `0.39.1`.
- Windows Kiri Desktop 0.3.0 was also probed read-only through its `kiri`
  Docker context (`platform=Kiri`, server `27.5.1`, client `29.9.3`, Buildx
  `0.38.1`).

The distribution was created from the Ubuntu 24.04 cloud rootfs and isolated
with `[interop] appendWindowsPath=false`, so a Windows `docker.exe` could not be
picked up from `PATH`. Every call pinned `DOCKER_HOST` to the Kiri socket.

## Read-only path that worked

```bash
export DOCKER_HOST=unix:///run/kiri/docker.sock

docker version --format '{{.Server.Platform.Name}}'   # Kiri
docker info --format '{{json .}}'
docker compose ls --all --format json
docker stats --no-stream --format '{{json .}}'
docker system df --format '{{json .}}'
docker container ls --format '{{json .}}'
docker container logs --timestamps <name>
docker container inspect <name>
docker buildx imagetools inspect alpine:3.20

COMPOSE_PANEL_TEST_DOCKER=1 bun test tests/docker-integration.test.ts
```

| Check | Result | Evidence |
| --- | --- | --- |
| Engine identification | **PASS** | `platform=Kiri`, `OperatingSystem=Kiri`, local kernel |
| Read-only panel test on Linux | **PASS** | `docker-integration.test.ts` on the Kiri socket |
| `docker compose ls --all --format json` | **PASS**, 2.7 s | parsed by `parseComposeLs` |
| `docker info --format '{{json .}}'` | **PASS** (shape) | fields read by `parseDockerInfo` are present |
| `docker stats --no-stream --format '{{json .}}'` | **PASS** | one JSON object per container |
| `docker system df --format '{{json .}}'` | **PASS** | four rows (Images, Containers, Local Volumes, Build Cache) |
| `docker container ls` with the panel's format | **PASS** | JSON fields including Compose labels |
| `docker container logs --timestamps` | **PASS** | timestamps and streamed lines |
| `docker container inspect` | **PASS** | `State.Health`, `Config.Labels`, `Image` present |
| `docker buildx imagetools inspect` | **PASS** | registry-only manifest read |
| Container creation on WSL 2 | **BLOCKED** | `docker run` refused: another Kiri engine owns the network namespace |
| Lifecycle, toolbox, rollout, maintenance, prune suites | **NOT RUN** | no disposable VM was provisioned |

## Observations that may matter later

- `docker info` on Kiri Linux reported `MemTotal=0` while `NCPU=16`; the Windows
  Kiri engine reported about 15.5 GiB. The panel's engine summary would show 0 B
  of memory on that Linux build. This is engine metadata, not a Compose contract
  failure, and it is not demonstrated on a VM.
- `compose ls` took 2.7 s on a cold Kiri engine. The panel's default Docker
  timeout is 5 s (`COMPOSE_PANEL_DOCKER_TIMEOUT_MS`). That is a margin to
  measure on a VM, not a proven incompatibility.
- Kiri's buildx builder runs as a regular container (`buildx_buildkit_*`, label
  `dev.kiri.builder=1`). Any "empty engine" check would have to treat that
  engine-owned container as not foreign workload.

## Why WSL 2 could not host the mutations

All WSL 2 distributions share one network namespace. The Windows Kiri Desktop
engine already runs in its own `kiri` distribution, so a second Kiri engine in
`cp-kiri-lab` refuses to start:

```
kiri-init: another Kiri engine is already running in this network namespace
(for example in another WSL 2 distribution): stop it first
```

This is a lab-vehicle limitation, not a product or engine-contract finding:
Compose Panel is deployed with one engine per host. The distribution also used
cgroup v1, which was not investigated further by decision. Docker Desktop's WSL
integration was visible in the distribution (`/mnt/wsl/docker-desktop` guest
sockets), but the trial never used it because every call pinned `DOCKER_HOST`.
Kiri Desktop itself did not inject anything into the distribution: its
`setup.json` only declares its own `kiri` distribution.

## Assumptions surfaced

Classification: **panel** = an assumption in product code, **lab** = an
assumption a disposable-engine harness would make, **engine** = a behaviour of a
specific engine. Nothing below was changed.

| # | Assumption | Where | Class | Consequence |
| --- | --- | --- | --- | --- |
| 1 | Engine labels exist and can mark a disposable daemon (`docker info .Labels`) | lab design | lab | Kiri reports `ID=kiri`, which is not a VM identity; a lab marker must be tied to the machine, not the engine id |
| 2 | `Driver === "overlayfs"` identifies the image store | `tests/maintenance-linux.test.ts` | lab | `Driver` says nothing about which timestamp an age-filtered prune uses. Docker 29 dates images by import in its containerd store, so a backdated fixture can survive for a reason the test did not mean. The week floor has to be proven by running the real prune with recent and referenced images as witnesses, on Docker too |
| 3 | A disposable daemon can be a Docker-in-Docker container | Docker lab | lab | Kiri cannot be nested: it needs a disposable host |
| 4 | `/var/run/docker.sock` is the engine endpoint | deployment, tests | lab | Tests would need an explicit `DOCKER_HOST`; the panel inherits the default |
| 5 | Host paths equal engine-visible paths (project `ConfigFiles` matching) | product | panel | Holds on a native Linux host; fails through Windows/WSL path translation |
| 6 | The engine's kernel is local | lab design | lab | A usable safety proof, never a product requirement |
| 7 | `compose build`/BuildKit is available for buildable services | lifecycle test | engine | Kiri runs BuildKit in a container; untested |
| 8 | Containers, volumes and networks belong to this lab | lab design | lab | Any empty-engine check must allow Kiri's builder container |
| 9 | Age-filtered prune never removes recent or referenced images | product (ADR 0040) | engine | Untested on Kiri; the invariant is worth asserting directly on Docker |
| 10 | Engine metadata (`MemTotal`, `NCPU`, `Driver`) is meaningful | product display | engine | Kiri Linux reports `MemTotal=0`; recorded, not changed |

The only panel-facing risks found are path identity (#5), a deployment
constraint the panel already documents, and engine metadata (#10), display only.

## Notes for a future attempt

Kept here so the lessons survive without shipping a harness:

- A prune witness has to exist before the prune is run. Assert its presence
  before and after each scope, and never build an untagged image by removing the
  only tag of a freshly committed image: `docker image rm` deletes the image
  with its last tag, so the witness is gone before the prune under test.
- If a disposable-engine guard is ever shared between suites, the emptiness
  check belongs to each suite's own call, not to a verdict cached once per
  process.
- A Kiri lab needs a disposable VM and a marker written when the VM is
  provisioned; re-writing that marker inside the runner that then trusts it
  proves nothing about the target.
- Still unproven on Kiri: container lifecycle, application actions, rollout,
  prune semantics and restart/volume persistence.

## Decision

Docker remains Compose Panel's target, and Kiri is an alternative whose
read-only operations worked during this trial; the mutation path stays
unproven and out of scope.
