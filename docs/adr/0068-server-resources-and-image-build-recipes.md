# ADR 0068 - Server resources and local image build recipes

Status: accepted (2026-12-22). Amends
[ADR 0040](0040-docker-storage-maintenance.md) and
[ADR 0064](0064-explicit-image-reclamation.md): unused local volumes may be
removed by explicit selection and review. Volumes are still never pruned in
bulk.

## Context

The operator repeatedly needs three small pieces of server information while
composing a stack by hand:

- the host address to use in SSH commands and DNS or firewall decisions;
- a remembered, operator-maintained way to rebuild a local image whose
  upstream published image is unusable (the concrete example is Frappe LMS 16);
- the volumes Docker reports, including their size and whether a container
  currently uses them, because a failed trial can leave data behind.

The existing product boundaries are deliberate: no host agent, no arbitrary
command runner, no application catalogue, no opaque volume prune and no
operating-system administration. Those boundaries solve real risks, but they
also make the operator copy long build procedures through chat or notes and
inspect volumes by hand.

## Decision

### Server addresses are display-only facts

The Server page reads `os.networkInterfaces()` in the panel process. With the
documented host-network deployment this is the host network namespace; outside
that deployment it is honestly only the panel namespace. Loopback, IPv6
link-local and virtual Docker bridge interfaces are hidden. Public/private is a
range classification, never a claim that the address is reachable from the
internet.

Each address is rendered in a selectable read-only field. JavaScript adds a
clipboard button as a convenience; without JavaScript the operator can select
the field. There is no outbound IP lookup, host command, DNS lookup, firewall
probe or reachability verdict.

### Build recipes are host-maintained TOML data, not executable catalog entries

`<stacksRoot>/.compose-panel/image-catalog/` may contain one lowercase
`<recipe-id>.toml` file per local-image build recipe. The filename is the id.
Required fields are `label`, `image` and `script`; optional fields are
`summary`, `sourceUrl`, `verify` and `notes`. Multiline TOML literal strings
keep shell backslashes unchanged. The operator maintains these files directly
on the host; the panel has no editor, upload, remote fetch or application
catalogue.

The Server page reads that fixed directory when rendering. It accepts at most
32 regular files, bounded file and field sizes, exact filename grammar and a
strict field set. Symlinked directories or files are refused, malformed entries
are reported as warnings beside the valid entries, and every value is escaped
as display text. File order is filename order so maintenance stays predictable.

The panel never executes the script. The operator copies it into an SSH session
on the Docker host, reviews the upstream repository and runs it there. A recipe
therefore adds no process, secret, build, pull or queue capability to the
panel. There is no provisioning flow and no lifecycle after the image exists.
Once built, the image is referenced by an ordinary Compose file the operator
owns.

`examples/image-catalog/frappe-lms-16.toml` is a documented example the
operator can copy and edit, not supported built-in knowledge. It builds
`frappe-lms:local` with Frappe LMS and payments on the `version-16` branches,
using the layered Frappe Docker build. Branch names are part of that example
and are never operator input to the panel.

### Volumes are visible, then removable only one reviewed identity at a time

The existing `docker system df -v --format '{{json .}}'` read also projects
volume rows: exact name, driver, scope, size, container reference count,
anonymous marker and Compose project label when Docker prints one. This is a
point-in-time inventory, not a backup or importance judgement.

A volume is:

| State | Meaning |
| --- | --- |
| **In use** | Docker reports at least one container reference. |
| **Not in use** | Docker reports zero container references right now. |
| **Unknown** | Docker's reference count is unreadable. |

"Not in use" never means unimportant: the volume can hold the only copy of
data for a removed or temporarily recreated container. Only a volume that is
not in use, has driver `local`, scope `local` and an exact name accepted by
Docker's conservative local-name grammar can be selected. Entries are not
preselected.

Removal follows the image-reclamation shape:

1. the operator selects exact names and reviews them with cumulative size and
   Docker's creation timestamp for each volume;
2. the confirmation carries that name plus creation timestamp and starts one
   bounded run under the global engine lock;
3. immediately before each command, the panel reads the volume inventory and
   inspects the creation timestamp again. It skips the entry when it is
   missing, in use, non-local, invalid, unreadable or no longer the reviewed
   volume;
4. the command is exactly `docker volume rm <name>`, one name at a time, with
   no `--force`, no shell and no bulk prune;
5. every selected identity receives a Removed, Skipped, Refused or Unknown
   result; a timeout or unconfirmed exit stops the loop and is never success.

The global maintenance timeout is the budget of the whole volume-removal run,
as it already is for selected image removal. One run selects at most 64
volumes. Because confirmation carries every identity, the review and removal
forms use their own bounded 24 KiB allowance and the identity inspection read
is capped at 24 KiB, both sized for a maximum batch rather than left unlimited.
The run is in memory, audited as counts, never scheduled and never replayed.
The panel does not create volumes, inspect their contents, back them up, rename
them, remove bind mounts or offer `docker volume prune`.

## Consequences

- The operator can copy the server address or a locally maintained build
  procedure from the panel without turning either into a host command executed
  by the panel.
- A local image build recipe is host data controlled by the same administrator
  who already owns the Compose files. Adding or changing one needs no panel
  release, while remaining visible, bounded and copy-only. The example can rot
  like any documentation; it is not a promise of upstream support.
- Volume data loss remains possible because that is the operator's explicit
  purpose when selecting removal. The two-step review, non-preselection,
  point-in-time warning and immediate identity revalidation narrow accidental
  removal, but they do not replace a backup. Docker exposes no atomic
  compare-and-delete for volumes, and its creation timestamp is only a
  best-effort identity rather than a unique object id; a replacement racing
  the final command can never be excluded completely.
- Full volume management, volume creation, content inspection, bulk cleanup,
  network/registry management and operating-system administration stay out of
  scope.
- The same detailed storage read now powers images and volumes. Revalidating
  each entry repeats that read; this is intentionally conservative and bounded
  by the existing global deadline.

## Alternatives considered

- **Run catalog build scripts from the panel**: rejected. Even local scripts
  would add a long-running build executor, secret-file handling, resource
  control and failure recovery to the panel. Copying the script keeps the
  operator's SSH shell as the execution boundary.
- **A remote image catalog**: rejected. It becomes a script distribution
  mechanism outside the administrator's host and review.
- **A panel-side recipe editor**: rejected for this need. Fixed host files are
  easy to copy and maintain with the same access used to run the build, without
  adding another mutation and validation surface to the panel.
- **An outbound "what is my IP" probe**: rejected. It adds a network dependency
  and reports only one egress address, not the interface facts the operator
  needs.
- **`docker volume prune`**: rejected. It is opaque bulk deletion of data and
  gives no per-volume review or result.
- **Read-only volume inventory only**: rejected for the recorded need. The
  operator explicitly needs to clean failed-trial volumes; exact-selection
  removal is bounded without becoming general volume management.

## Verification

Unit tests cover interface filtering and ordering, recipe TOML parsing and
bounds, catalog directory safety, the Frappe example's integrity, storage
listing volume parsing, volume classification and exact-name validation.
Maintenance tests cover per-identity revalidation, replacement detection,
no-force argument arrays, skips, timeouts, single-flight behavior and shutdown.
Route tests cover the review and removal guard matrix, and application tests
cover the HTML flow without contacting a real daemon. `bun run verify` is the
quality gate.

The isolated disposable-daemon integration test
`tests/maintenance-linux.test.ts` covers the real inventory, a skipped in-use
volume and exact removal of an unused volume. It passed on 2026-12-22 with
Docker 29.10.0 (7 tests, 0 failures); the daemon and its resources were
removed by the lab harness.
