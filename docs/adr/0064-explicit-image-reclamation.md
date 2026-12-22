# ADR 0064 - Explicit image reclamation

Status: accepted (2026-12-15). Amends
[ADR 0040](0040-docker-storage-maintenance.md): image scopes are no longer
pruned with `docker image prune`; the build-cache scope is unchanged.

## Context

- ADR 0040 exposed three fixed prune commands, two of which removed images by
  Docker's own rules. That is an opaque bulk operation: the operator chooses a
  scope, not the concrete images, and Docker decides the removal set.
- The one-week filter is image **creation** age, not the time since the image
  stopped being used, so it is not a retention guarantee after a deployment.
- The panel already keeps its previous image as `compose-panel:rollback`
  ([ADR 0018](0018-self-update.md)). `docker image prune -a` removes it while no
  container uses it, which contradicts that rollback responsibility.
- A future digest deployment keeps a previous digest for rollback; protecting
  those images needs one classification shared by the preview, the removal and
  the future image inventory.
- `docker image rm <id>` without `--force` refuses an image referenced by a
  container or carrying multiple tags. Removing a little less than requested is
  acceptable; a reference-rewriting algorithm is not.

## Decision

### Four states, one classifier

`src/image-storage.ts` owns the only classification, used by the preview, the
review step, the removal revalidation and the future image inventory:

| State | Meaning |
| --- | --- |
| **Used** | Referenced by a container, running or stopped. |
| **Desired** | Declared by the effective Compose configuration of a stack. |
| **Protected** | Kept for an identified rollback (`compose-panel:rollback` today). |
| **Reclaimable** | None of the above, with a readable creation date at least one week old. |

Precedence is Used, Desired, Protected, then Reclaimable or Recent. Two extra
ineligible states stay honest: **Recent** (younger than a week) and **Unknown**
(unreadable ID, creation date, or incomplete declared-image set). An image whose
declared set cannot be fully resolved from every stack is never Reclaimable.

Rows sharing one immutable image ID are grouped, so multiple tags never
double-count the image size. Docker's `UniqueSize` is shown as a cumulative
image size, never as reclaimed space.

Every decision (`Used`, `Desired`, `Protected`, `Reclaimable`, the revalidation
and the destructive command) uses one canonical identity: a full 64-hex ID with
the `sha256:` prefix. A full ID printed without the prefix is normalized; a
short ID is display-only and never accepted for classification, equality or a
Docker command. Requests carry canonical IDs only.

### Read-only inspection

`docker system df -v --format '{{json .}}'` is the single read. Declared images
are resolved from each stack's effective configuration (`compose config`) then
to local IDs with `docker image inspect`; a missing local image is not an error,
an unreadable configuration or unexpected inspect failure marks the whole set
incomplete. A folder the panel cannot analyze (Compose override file, several
primary files, linked Compose file or symlinked stack folder) is detected and
makes the set incomplete instead of being skipped like `listStacks()` does; an
inspect that returns no entry for a declared reference is incomplete too, not a
successful empty answer.

The listing shows only the first tag of an image, so the rollback protection is
not inferred from it: the panel resolves `compose-panel:rollback` with
`docker image inspect` and protects that immutable ID. An unresolved rollback
tag makes the protected set incomplete, and an incomplete protected set makes
every otherwise-eligible image Unknown. The read is on demand, cached for the
disk-usage TTL and dropped when a storage operation finishes.

### Review, then remove exact IDs

- The Server page lists local images with their state, size and short immutable
  ID (two untagged images are never collapsed to one `<none>:<none>` entry).
  Reclaimable images are preselected; **Review removal** submits their ids to a
  confirmation step that reclassifies them and shows each exact reference, its
  short ID and the cumulative size. Nothing is removed by the preview or the
  review.
- The confirmation posts the selected IDs to a removal run under the existing
  engine lock. One run has a single global time budget (`maintenanceTimeoutMs`).
  That deadline is passed to the listing and to every declared/protected
  resolution; each Docker command receives the remaining time capped by its
  own timeout, and no further command starts once the deadline is reached.
  Reaching it stops the loop, marks the remaining selected images **Skipped**
  (not processed) and the overall run **Unknown**.
  Immediately before each `docker image rm --no-prune <id>`, the panel reads and
  classifies again; a requested ID that is no longer Reclaimable, missing or
  from an incomplete classification is skipped without a Docker call. The ID
  passed to Docker comes from the fresh listing, not from the request.
- `--no-prune` is mandatory: without it Docker also removes untagged parent
  images that were neither selected nor classified.
- No `--force`, no shell, no arbitrary image reference. A Docker refusal (for
  example an image carrying multiple tags) is a per-image **Refused** result and
  the run continues. A timeout or unconfirmed exit is **Unknown** for that
  image and stops the loop; the remaining selected images are recorded as
  **Skipped** (not processed) so every selected ID always has a result. The
  engine lock is kept only on an unconfirmed exit as before.
- Results are in memory per image (Removed, Skipped, Refused, Unknown) and
  recorded in the audit log as counts. Nothing is replayed after a crash.

The build-cache prune keeps its fixed command, one-week floor, confirmation
step and audit behavior. Containers and networks are never removed. Volumes
are outside this image classifier; [ADR 0068](0068-server-resources-and-image-build-recipes.md)
separately admits exact-name removal of unused local volumes, never a bulk prune.

## Consequences

- The page no longer offers "dangling images" or "unused images" prune buttons.
  Removing an image is an explicit selection of immutable IDs after review.
- Protected images (`compose-panel:rollback` and the previous digests that a
  future digest deployment records) are not classified Reclaimable. The
  classifier is the single place those protections live.
- An incomplete read of the declared images blocks every removal instead of
  risking an image that a stopped stack still needs.
- Existing tests and the disposable Linux lab assert the new states and the
  per-image outcomes, including real-Docker protection of an image declared by
  a stopped stack and of an image carrying the rollback tag alongside another
  reference. No database, scheduler or queue is introduced.
- Revalidation repeats the full listing and declared/protected resolution
  before each image; that is the safe default and is bounded by the shared time
  budget. Its cost is measured on a real host before any optimization; a later
  change may cache facts that cannot change under the engine lock and re-read
  only the relevant ones, while still accounting for external modifications.
