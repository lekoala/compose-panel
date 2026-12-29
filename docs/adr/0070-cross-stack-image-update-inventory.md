# ADR 0070 — Cross-stack image update inventory

Status: accepted (2026-12-29).

## Context

The remote image check of [ADR 0041](0041-targeted-pull-and-remote-image-check.md)
answers the registry question for one stack at a time. On a host running several
applications, the administrator has to repeat that check on every stack even
when several services share one mutable image reference. The roadmap admits a
read-only cross-stack inventory, but not grouped updates or automation.

The image store is shared by every stack, so widening the scope must not weaken
the publication guard: a verdict may be shown only when the effective Compose
configuration, project identities, running image identities and local tag
digests are still the ones the check observed.

## Decision

### Scope and discovery

- A dedicated authenticated `/updates` page covers the Compose stacks managed
  by this panel, whether they are ordinary hand-written stacks or stacks opted
  into the managed-site layer. Unmanaged containers and arbitrary local Docker
  images are outside the inventory.
- Discovery uses the existing safe stack discovery and `resolveProjectContext`,
  then reads only the allow-listed service image projection through
  `ComposeProvider.serviceImageFacts`. One project-list snapshot is shared by a
  discovery pass; undeployed-stack creation identity still performs the existing
  fresh project-list recheck after resolving its Compose name. Raw Compose YAML
  is never parsed by the inventory and interpolated configuration never leaves
  the provider.
- A stack that cannot be located, validated or given an unambiguous project
  identity is reported as skipped with a fixed safe reason. That failure does
  not prevent other stacks from being inventoried.
- The inventory is bounded to 100 stacks, 200 services and 100 distinct image
  references per run. Overflow is reported as partial coverage, never silently
  omitted. During an explicit check, discovery, local reads and registry reads
  share the existing 30-second check deadline; the remaining budget is passed
  to every Compose/Docker read instead of multiplying one independent timeout
  by the number of stacks. Rendering the page without a check uses a separate
  15-second local-discovery budget. A stack reached after that budget is
  exhausted is reported as skipped and the inventory is explicitly partial.

### Reference identity and deduplication

- Eligible services are grouped by the existing mutable-reference
  normalization of `src/updates.ts`: Docker Hub spelling variants of one tag
  form one group, while distinct registries, repositories and tags stay
  distinct. Grouping never uses a local image ID, because two tags sharing one
  local image can resolve to different remote manifests.
- One normalized reference receives at most one local digest resolution and at
  most one remote registry lookup per explicit global check. Every affected
  stack/service pair remains listed individually under that reference.
- Digest-pinned references, bare image IDs, services with `build:` and services
  without an effective image remain outside the check and are reported as
  **Not tracked**. A digest-pinned service stays on the reproducible path of
  [ADR 0065](0065-digest-deploy.md); the inventory never suggests replacing it
  with a mutable tag.

### Three facts and per-service deployment state

The three facts of ADR 0041 stay distinct: running image identity, local tag
resolution and remote manifest digest. The remote verdict is a property of the
normalized reference; update readiness is a property of one service's running
container. A shared reference can therefore be **Update available** while only
some of its services are already **Update ready**, and a failed registry lookup
does not erase an independently proven local update-ready state.

A reference group exposes independent facts rather than one ambiguous merged
verdict:

- **Update available** when the verified remote digest differs from the local
  tag digest;
- **Update ready** when at least one affected service runs an older local
  image than the current local tag, independently of the remote outcome;
- **Up to date** when remote and local match and no affected service is proven
  to run an older image or to have an unknown deployment state;
- **Unknown** when the comparison or a required deployment fact cannot be
  established, with one classified reason;
- **Not checked** when no registry comparison has been made or the reference is
  outside the bounded run.

The summary counts distinct normalized references and may count one reference
in both update categories. Update readiness is claimed only when every active
container of the service can be traced to the same normalized reference, either
directly from Compose or from the container creation reference recovered for
the containerd bare-image-ID case, and at least one runs an older image ID.
Mixed replicas therefore remain individually meaningful: one outdated replica
makes the service update-ready, while any replica whose reference cannot be
proven makes the service unknown. Inventory reads active service containers
without `--all`, so a one-off `compose run` job is never mistaken for a
deployed replica. A pending edit to a different image is never falsely reported
as a downloaded update.

No semantic version, security impact or application compatibility is inferred
from a digest change.

### Shared execution and result lifecycle

- `ImageCheckManager` remains the single execution boundary and the single
  panel-wide flight. A stack-scoped check and a global check exclude each
  other. Registry fan-out stays bounded to four concurrent lookups.
- `POST /updates/check` reserves that flight synchronously, then discovery runs
  in the background. Before the first registry query, the manager re-checks
  shutdown, panel self-update state and session liveness. Navigation away does
  not cancel the check; logout or expiry before execution does.
- The page's GET path performs no registry access. Before the first check it
  renders the locally discoverable inventory as **Not checked**. While a check
  runs, automatic refreshes reuse that check's discovery snapshot and progress
  once available instead of repeating full Compose discovery. Compose remote
  OCI resources are disabled for inventory configuration reads: a stack using
  one is skipped rather than letting `compose config` fetch it.
- Results stay in process memory only. Every explicit check queries registries
  again; there is no TTL cache and no persistence.
- The result records one inventory signature covering the skipped/visible
  stack scope, project identities, effective service-to-image mapping, local
  tag digests, local image IDs and running image IDs. Before publication the
  inventory is rediscovered and compared exactly; because that rediscovery
  already re-reads the local digests in its signature, no separate digest
  inspection is needed. Shutdown state, the shared deadline and then per-stack
  and engine-wide generations are checked after that final asynchronous read.
  Any mismatch discards the whole global result instead of publishing a
  partially stale verdict.
- A save invalidates the global result for its stack dependency, and any
  mutation invalidates it engine-wide, exactly as ADR 0041 requires for shared
  tags. The check never takes a stack mutation lock, so urgent stop, restart or
  deployment operations are not blocked.
- This is an observation at a documented point in time, not a transaction
  against external Docker CLI writers.

## Audit

A global check uses the existing `image-check` audit event with the fixed
action/detail scope identifying it as global. The log records start, completion,
refusal or discard and aggregate counts only. It never records credentials,
raw registry output, interpolated configuration or full compose files.

## Non-goals

This inventory does not pull images, recreate services, group mutations, queue
cross-stack operations, schedule checks, notify, scan CVEs, discover versions
through registry-specific APIs, persist history or manage several hosts. Those
remain separate decisions; grouped updates in particular need their own ADR
because they would change the one-mutator-per-stack execution model.

## Consequences

- The administrator gets one honest read-only answer across all eligible
  stacks, with duplicate shared tags queried once.
- The global check widens the amount of Compose configuration read in one
  background operation, but keeps it behind the existing provider projection
  and fixed bounds.
- Conservative whole-result invalidation can discard more work than a partial
  invalidation scheme would. That is deliberate: a smaller, provable guarantee
  is preferred over complex per-reference freshness logic.
- Stack-scoped checks keep their existing behavior. The only intentional
  shared improvement is that duplicate references inside one stack now share
  the same authoritative local/remote comparison instead of being queried
  independently.
