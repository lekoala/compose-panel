# ADR 0069 - Migrate a local-build panel deployment to official releases

Status: accepted (2026-12-26). Amends [ADR 0018](0018-self-update.md): a
locally built panel image is no longer merely unsupported by self-update. It
can be migrated once, explicitly, to the official image. Ordinary self-update
keeps the ADR 0018 contract unchanged.

## Context

The documented development deployment builds `compose-panel:local` from the
checkout. Installations created that way cannot move to releases through the
panel: ADR 0018 deliberately refuses images without a registry digest because a
pull cannot update a local build. The operator is left with a manual sequence
that edits the Compose file, keeps the right image, recreates the service and
invents a rollback procedure under pressure.

The migration is different from a self-update even when both end in a new
container:

- self-update changes the image behind a reference that already comes from the
  official repository;
- migration changes the deployment's durable image source from a local build
  to the official repository and must remove the local `build:` instruction.

The second operation rewrites one operator-owned Compose file. That is
precisely why ADR 0018 excluded it. Excluding it forever does not remove the
need; it only makes the manual version less controlled.

## Decision

### Only one destination is allowed

The interface never becomes a generic Docker image switcher. The only target
is `ghcr.io/lekoala/compose-panel:latest`, verified by the same release and
registry policy as an ordinary update before the browser can start the
migration. The host installer may migrate to `latest` or to an explicit
`--version X.Y.Z`; in both cases it uses the mutable official tag in the
Compose file and checks the pulled image's digest against the trusted release
registry entry for its version. The host
is already the trusted manual-update boundary, so the installer does not impose
the browser's 72-hour waiting period.

A non-local image outside the official repository remains unsupported. An
image pinned by digest or ID also remains unsupported because there is no
mutable reference to migrate safely.

### The Compose rewrite is narrow and provable

Migration supports exactly one Compose file. Before writing, the updater
re-checks the effective Compose configuration: the service must still resolve
to the image reference Docker reported for the running panel and must still
contain a local `build` entry.

The rewrite is line-oriented, never a YAML parser round trip:

1. find the top-level `services:` mapping and the direct service key;
2. require a direct `image` scalar exactly equal to the current reference;
3. replace that scalar with the official target tag;
4. remove the direct `build` key, whether scalar or mapping, and only that
   block;
5. leave every other byte, including unrelated services, comments and key
   order, unchanged.

Interpolation in the image reference, anchors, tab indentation, mixed line
endings, repeated keys, a missing build key, several Compose files and other
shapes the migration cannot prove are refused. The file is read without following a final symlink,
bounded in size, written through a same-directory temporary file plus rename,
and keeps its owner, group and mode.

Before any Compose-file write, the updater tags the previous image as
`compose-panel:rollback` and inspects that tag back to the immutable previous
image ID. A missing, stale or unverifiable tag refuses the migration before the
active file or backup is written. Before the active file is replaced, its exact
pre-migration bytes are written to `<compose-file>.before-official-image` next
to it. A different existing backup is never overwritten; an identical backup
left by an attempt that was already restored may be reused. The active file's
hash is checked again before the backup and before replacement, so an external
edit during preparation is not silently overwritten. After writing,
`docker compose config` must prove that the same project and service now
resolve to the official target and no longer carry a build entry. If
verification fails before recreation, the updater restores the original file
only when its bytes are still exactly the bytes it wrote. Otherwise it refuses
further changes and prints the manual rollback.

### Replacement reuses the updater boundary

The same one-shot `compose-panel-updater` performs the migration. It uses no
network, fixed arguments, no shell, the mounted Docker socket, and the Compose
provider boundary. The deployment directory is read-write only for migration;
ordinary updates keep it read-only. The updater:

1. re-verifies that the official tag resolves to the approved target image ID
   and that the image carries the approved official digest;
2. validates the narrow rewrite without writing it;
3. tags the previous local image as `compose-panel:rollback` and verifies that
   the tag identifies that exact image ID;
4. performs the narrow rewrite and post-write Compose verification;
5. force-recreates only the panel service with
   `up -d --no-deps --no-build --pull never --force-recreate` (the image and
   reference can already match when a local build was tagged with the official reference);
6. waits for a replacement container on the target image to become healthy,
   or stable when no health check exists.

The updater labels record `operation=migrate`, the previous image reference
and the backup path, so the next panel can display migration rollback commands
rather than the ordinary image-only commands. Rollback restores the Compose
file first, retags the immutable previous image ID to the original local
reference, then recreates only the panel service without pulling or building.
The mutable rollback tag protects the image from pruning; it is not the source
of truth used by the generated rollback command.

A migration needs migration code that an old local image does not contain. The
migration updater therefore runs from the already verified target image,
unlike an ordinary update whose updater runs from the current image. This is
not a privilege increase: the target image is exactly the image the migration
is about to run as the panel, after the same local ID and release digest
verification. Ordinary updates keep the stronger current-image boundary.

### Host and browser entries share one mechanism

`scripts/install.sh --migrate-to-official [--version X.Y.Z]` is the host
entry point. It requires the standard `compose-panel` container, verifies from
the effective Compose configuration that the panel service still builds the
running local image, pulls the selected official tag, checks its digest
against the trusted release registry entry for its version, then runs the
target image as the same fixed updater with
`--discover-panel compose-panel`. Discovery reads the Compose project,
service, files, user and image identity from Docker labels, never from
operator input.
The host path is mounted at the same path it has inside the panel, as in the
documented deployment. `RepoDigests` is not used to prove that the current
image is local: containerd-backed Docker can record a digest for a never-pushed
local build. Both the installer preflight and the updater use the effective
Compose `build` entry as the authoritative local-build fact.

The browser flow on a panel version that already contains this feature uses
the same updater and the release verification required by ADR 0018. The panel
itself does not mount its deployment directory: only the updater does. When
Compose is therefore unreadable in the panel, the documented `compose-panel`
image repository is treated as a migration candidate. It remains a candidate
even when a partially migrated file no longer builds, so the failed migration
keeps the Docker-derived identity needed by its recovery and rollback
commands. The updater remains the authority that proves the effective local
`build` entry or refuses. A non-official repository without a proven local
`build` entry stays ineligible rather than receiving a false migration offer.
Eligibility is nevertheless kept separate from deployment identity: when the
panel can validate the Compose identity from Docker, an ineligible image keeps
that identity visible so failed-update recovery and rollback commands remain
available. An official image reference keeps the ordinary update path unless
Compose positively proves a local `build` entry. Older local builds cannot
offer the button because they do not contain the migration implementation; the
installer is therefore the first migration path.

## Consequences

- A local-build deployment can move durably to releases without hand-editing
  the image source, while remaining a normal Compose deployment afterwards.
- The migration is deliberately one-way through the interface: there is no
  browser action that re-enables a local `build:` block. Rollback is a host
  operation using the preserved file and image.
- Compose-file rewriting is now part of the trust boundary, but only for one
  validated service shape and one fixed official destination. Arbitrary image
  selection, generic YAML editing, multi-file migration and variable-based
  image sources remain refused.
- A failed recreation can leave the deployment file pointing at the official
  image while the old container still runs. That state is coherent (a manual
  `compose up` finishes the migration), and the printed rollback restores file
  and image together rather than reversing only one side.
- The preserved `<compose-file>.before-official-image` can contain the same
  non-secret Compose configuration as the active file. It must be protected
  and removed by the operator with the same care as that file. Secret values
  belong in env files, which migration never copies or rewrites.
- An explicit target release older than this feature cannot perform the
  migration. Its updater argument parser refuses before the file is rewritten;
  use `latest` or a release containing this implementation.
- Running the migration updater from the target image means a malicious image
  could execute before becoming the panel. The release verification is
  therefore not merely cosmetic; it is the boundary that makes this acceptable.
  Host migration verifies the same trusted release registry before running
  without the browser waiting period; it remains equivalent to the already
  documented host manual-update privilege.

## Alternatives considered

- **Document manual editing only**: rejected. The operation is repetitive,
  easy to get wrong, and needs exactly the validation and rollback discipline
  already present in the updater.
- **A generic image-reference editor**: rejected. It would turn the panel into
  a general Docker deployment editor and dramatically widen validation,
  rollback and security scope.
- **Rewriting rendered YAML through a parser**: rejected. It would reorder or
  drop comments and formatting in an operator-owned file, contrary to the
  repository's file-preservation rule.
- **Commenting out `build:` instead of removing it**: rejected. The durable
  configuration would keep contradictory local-build instructions and stale
  comments; the exact pre-migration file is already preserved for rollback.
- **Running migration code from the old image**: impossible for installations
  whose local image predates the feature. Copying code out of the target image
  or mounting a checkout into the updater would add a second code-trust path
  without improving the boundary.
- **No installer mode**: rejected. Only new versions can expose the browser
  flow, so the first migration from an older local build would otherwise be a
  circular dependency.

## Verification

Unit tests cover the line-oriented rewrite, refusal of indirect or missing
build configuration, migration argument validation, updater image/mount/label
selection, backup creation, post-write restoration after a verification
failure, rollback command generation and the local installation's use of the
official `latest` reference. Installer tests cover the mutable target tag and
versioned digest constraint without mutating a host.

The isolated disposable-daemon integration tests build a local panel service,
push a stand-in official image to a lab registry mapped as `ghcr.io`, run the
migration against real Docker Compose, verify the rewritten file,
byte-identical backup, replacement image and rollback tag, then restore the
local deployment with the documented rollback shape. A second end-to-end test
builds the real panel image, invokes the installer migration functions against
the disposable daemon, lets `--discover-panel` expand Docker's identity labels,
runs the updater container from the verified target image and validates the
registered-digest constraint for the mutable target, migration labels, backup,
replacement image and health. No host Docker resources are used.
