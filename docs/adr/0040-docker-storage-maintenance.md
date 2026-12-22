# ADR 0040 — Targeted Docker storage maintenance

Status: accepted. Image scopes are amended by
[ADR 0064](0064-explicit-image-reclamation.md): images are selected and removed
by immutable ID after classification and review; the build-cache prune is
unchanged. (2026-11-20). Unused local volumes may be removed only by the
explicit exact-name flow in [ADR 0068](0068-server-resources-and-image-build-recipes.md);
there is still no bulk volume prune.

## Context

Docker-managed storage grows without bound on a host that republishes images:
old images and build cache accumulate with no owner. The panel is
stack-scoped, and a scheduler is out of scope, but the administrator still
needs a deliberate way to reclaim that space — not a generic command runner.

## Decision

Offer manual storage maintenance on the Server page, always available to the
authenticated administrator.

It exposes three fixed scopes — build cache, dangling images, unused images —
each limited to data older than a week and built entirely on the server: the
browser only names one scope. Runs require an active session, an allowed Origin,
CSRF and an explicit confirmation.

Only one run happens at a time, and it excludes every stack mutation (saves,
operations, app actions, rollouts) as well as a panel self-update. The command
runs server-side, survives a closed tab, is bounded by a timeout and an output
cap, and is never replayed; its outcome is shown on the next page load. A
timeout or an exit Docker did not confirm is unknown, never success.

Containers and networks are never removed, volumes are never pruned in bulk
(exact unused local volume removal is amended by ADR 0068), and `docker system prune`
is not offered. The panel only acts on the daemon its socket reaches, never on
a separate runner or a Docker-in-Docker daemon.

The interface states what is not preserved: unused images include tagged
ones, so a future deployment, recreation or rollback may need a download or a
rebuild — including the panel's own rollback image. Stopped containers keep
their images. Reclaimed size is best effort, never a claim of zero.

Nothing is scheduled: recurring cleanup stays a host timer, outside the panel
and outside its guarantees.

### Amendment (Unreleased): estimate before pruning

Each confirmation was blind: the only figure was the reclaimed size, after the
run. The card now offers an on-demand estimate of what each scope would remove,
read with one fixed command, `docker system df -v --format {{json .}}`, and
`BUILDX_BUILDER=default` like the build-cache prune.

- It is a read, never a dry run: nothing is removed, locked or simulated. It
  follows ADR 0015's rule for `system df`: read only when the administrator
  asks, never on page load or live refresh, with the disk-usage deadline and
  reuse window. It is dropped when a run finishes, and a failure is shown,
  not cached and never reported as zero.
- The panel applies each prune's own rules to Docker's listing: images no
  container references, created more than a week ago (dangling: untagged too);
  build cache neither in use nor shared, last used more than a week ago.
- The figures are approximate. Image space uses only each image's unique size.
  Docker already rounds the listed sizes, and the engine or BuildKit can use
  age and retention information absent from the listing. An unreadable size
  makes the total unknown, and an unreadable date excludes the record.

### Amendment (Unreleased): follow a run on the card

Starting a run redirects to the maintenance card, which carries the only
running note. While the run is going, the card polls `GET
/server/maintenance/status` (session required; status and start time only)
every few seconds, shows the elapsed time and reloads once the status is no
longer `running`, so the outcome replaces the note. This is a read of the
in-memory record, not a stream: no SSE channel and no output is sent. Without
JavaScript, the Refresh status button does the same by hand.

## Consequences

- The panel gains its first engine-wide mutation; it is fixed and bounded by a
  one-week age floor, so recent images are kept as a rollback window.
- A long prune is unaffected by a browser or proxy disconnect: only the panel
  process matters.
- Docker applies its own notion of image age, so a recently pulled older image
  can be kept longer than expected — slower reclaim, but never overreach.
- Different filters, bulk volume cleanup and `system prune` remain host work; exact
unused local volume removal is bounded by ADR 0068.

## Verification and rollback

Unit and route tests cover the fixed scopes, refusals, single-flight and the
lock rules; the destructive path is checked on an isolated disposable daemon,
never on a working host. On a disposable daemon with images and build cache,
open **Server** and request the estimate. Check that the card shows estimated
counts and sizes, and that requesting the estimate leaves the Docker inventory
intact. Rollback removes the route, card and module; there is
no data migration and no Docker resource is changed by reverting.
