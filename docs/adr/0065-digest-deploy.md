# ADR 0065 - Digest-pinned deployment for ordinary Compose stacks

Status: accepted (2026-12-15). Manual single-service deployment implemented:
declaration parsing, complete candidate-scope proof, exact pull, recovery
protection, `.env` promotion, targeted recreation and image/health verification.
The CI route remains a separate future vertical change on the same contract.

## Context

- The managed-site CI trigger promotes an exact Git commit into an immutable
  release ([ADR 0050](0050-ci-triggered-deploy.md)). Ordinary Compose stacks
  need the equivalent artifact path in two steps: a manual verified digest
  deployment first, then a machine-triggered form of the same operation.
- Reproducible deployment and zero-downtime are separate concerns. A digest
  deployment can recreate a service with brief downtime first; the rollout
  ([ADR 0035](0035-optional-service-rollout.md)) and its proxy recipe come
  afterwards.
- The Compose file on disk and the Docker CLI remain the sources of truth. A
  new database or a second source of truth for the desired image would violate
  that.
- `docker compose` already reads `.env`; promoting the digest there keeps
  `docker compose up` reproducible and avoids a silent revert to an older image.
- `compose-panel:rollback` and digest-deployment recovery images must be
  protected from image reclamation ([ADR 0064](0064-explicit-image-reclamation.md)).

## Decision

### Declaration, on the service

A service opts in with labels; the repository is declared in the stack, never
chosen by the CI request:

```yaml
services:
  app:
    image: ghcr.io/acme/app@${APP_DIGEST}
    labels:
      panel.deploy.enabled: "true"
      panel.deploy.repository: "ghcr.io/acme/app"
      panel.deploy.digest-env: "APP_DIGEST"
```

- `panel.deploy.enabled` absent means disabled; present but not exactly `"true"`
  is an invalid declaration, never silently disabled.
- `panel.deploy.repository` is validated without tag or digest;
  `panel.deploy.digest-env` is an uppercase environment variable name. A
  build-based service is refused.
- The effective service image resolved by Compose must be exactly
  `${repository}@${currentDigest}` with one full lowercase sha256 digest.
- The browser request carries only the service selection and one full lowercase
  sha256 digest. A tag, short digest or another repository is refused before any
  lock or Docker work. Replay fields belong only to the future CI trigger.

### Desired state is `.env`

- Promotion sets one variable in the raw `.env` by replacing only its value
  range, preserving every other byte: other lines, comments, quote style,
  `export` prefix, trailing spaces and comment, and mixed line endings. The
  scanner follows the Compose statement syntax that affects boundaries: `=` or
  `:` separators, keys with dots, dashes, digits or brackets, and quoted values
  spanning lines with `\` escaping the next character for both quote styles
  (including an apostrophe inside single quotes). A quoted block is consumed as
  one statement so its internal lines are never mistaken for variables. A bare
  target key, a duplicate definition, an unterminated quote, non-comment content
  after a closing quote on the same line, or a multiline value on the target
  variable is refused rather than guessed at.
- Before the write becomes durable, the promoted value must be validated with
  `docker compose config` and the effective service image must be verified as
  exactly `${repository}@${digest}`. Declaring `digest-env` in a label while
  `image:` uses another variable is therefore refused. The write uses the existing
  backup, concurrent-change detection and atomic write rules of the editor.

### Promotion scope

**A single-service digest promotion must not silently change the effective
configuration of another service.**

A digest variable is not necessarily used by one image line. Two services can
share `${APP_DIGEST}` (for example `app` and `worker`), or the variable can be
interpolated into a label, an environment entry or a command. Promoting it for
`app` would then change the desired state of `worker` without it being
selected.

- Candidate validation compares the complete effective `docker compose config
  --format json` tree before and after the `.env` change. No service may be
  added or removed, every unselected service must be structurally unchanged,
  every top-level resource (including inline configs and secrets) must be
  unchanged, and the selected service may differ only in its effective image.
  That image must resolve exactly to `${repository}@${digest}`; otherwise the
  promotion is refused rather than assumed safe.
- A future increment may accept an explicit selection of several services
  sharing the same artifact (for example an application and its workers); it
  must name them explicitly and verify every unselected service is unchanged.
  There is no implicit multi-service promotion.
- After the write, the desired digest is in `.env`. A later `docker compose up`
  therefore uses the same digest and cannot silently return to the old image.
  The activated digest remains desired even when the subsequent recreation
  fails or the panel dies.

### Deployment sequence and crash windows

1. Resolve the declaration, project, effective image, exactly one running
   inspectable container and the protected recovery point. The first slice
   refuses an initial deployment, several replicas, an explicit Compose
   `platform`, any `env_file` declaration (whose future contents are not proven
   by the candidate `.env` comparison), external service composition through
   `include`/`extends`, and file-backed or external configs/secrets whose
   contents do not appear in the effective-configuration fingerprint.
2. Build the candidate `.env` in memory and prove the complete
   effective-configuration scope before any mutation.
3. Inspect the exact immutable reference locally first. Only the protected
   recovery image may skip the pull, after reference and local image-ID
   correspondence is proven; otherwise pull with a fixed digest-only command
   because inspection does not apply Docker's default platform. Inspect the
   local image ID Docker resolved for the artifact either way. Manifest digest,
   platform manifest digest and local image ID are not treated as
   interchangeable. The effective-configuration fingerprint captured by the
   proof is revalidated after artifact resolution, immediately before `.env`
   publication and again before recreation. When
   a prior record exists, the currently running artifact becomes the new
   recovery point only if the record proves its verification and Docker still
   runs that exact image; otherwise the older recovery point is preserved.
4. Re-read the files and context after the slow pull, confirm the recovery
   image still exists, and record the bounded attempt (target identity,
   requested and previous desired digests, recovery identity, target image ID,
   phase and outcome) under `<stacksRoot>/.compose-panel/digest-deploy/`.
5. Promote the digest in `.env` with backup, ownership/mode preservation,
   concurrent-change detection and atomic publication. The Compose file is
   never written.
6. Recreate only the declared service from the local image
   (`--no-deps --no-build --pull never`), then verify the single running
   container's image ID is the resolved ID.

A crash between step 5 and step 6 is a legitimate intermediate state, not an
error to reconcile by a new mechanism: `.env` carries the desired digest, the
container still runs the old one, and the existing **recreate pending** signal
([ADR 0032](0032-recreate-pending.md)) shows that an **Up** is needed. A crash
before step 5 leaves the desired state untouched. Nothing is resumed or replayed
automatically; the operator reconciles with Docker.

### Verification levels

- **Deployed**: the container runs the local image ID resolved from the exact
  digest reference. Container inspection proves this level only. The OCI manifest
  digest is not interchangeable with a local image ID, especially for
  multi-architecture images.
- **Healthy**: when the running container has a Docker healthcheck (declared in
  Compose or inherited from the image), Docker reports healthy within the
  operation budget.
- **Serving**: an application endpoint actually receives the new traffic. It
  is not imposed on every stack (some services are not web servers); a stack
  may declare it later, and the rollout proxy recipe covers it for HTTP.

### Rollback

A rollback is a new explicit deployment of the previous verified digest through
the same browser path. It is not an automatic reverse and is not exposed as a
checkbox. That digest remains available because the previous verified image is
protected before activation; when the registry has retired it, the exact local
recovery image may be used after its identity is proven, never another artifact.
Failed or unverified attempts do not replace that recovery point. No automatic
rollback on a failed healthcheck is added.

### CI trigger

- A stack-scoped token is stored as a SHA-256 digest, never as a usable token,
  in a fixed panel-owned directory under `<stacksRoot>/.compose-panel/`; the
  application's Compose directory gets no panel-owned file.
- The request reuses the nonce, bounded timestamp window, constant-time digest
  check, per-stack lock and audit rules of [ADR 0050](0050-ci-triggered-deploy.md).
  It carries the digest, nonce and timestamp only.
- A timeout or lost response does not start a second deployment: the operation
  continues under the lock, a replayed nonce is refused, and a bounded `GET`
  with the same token reports the last attempt. A crash leaves the outcome
  unknown with no automatic replay.

### Storage and scope

- No new database, queue or scheduler. The panel-owned state is bounded to the
  current attempt and the verified recovery point; CI replay nonces arrive only
  with the future machine route. Hosted applications keep running and are
  recoverable without the panel-owned record.
- Volumes, networks, other services and the Compose file itself are never
  modified. Only `.env` and the declared service's container are touched.

## Consequences

- The manual browser slice is implemented end to end with unit, HTTP and
  isolated Docker lab coverage. It remains deliberately narrow: one already
  running container, no replicas, explicit platform, `env_file`,
  `include`/`extends` or file-backed/external configs and secrets, no machine
  route, no automatic rollback and no zero-downtime claim.
- The rollout remains independent: digest deployment first recreates the
  service with brief downtime; zero-downtime is claimed only with a compatible
  proxy recipe.
- The image classifier ([ADR 0064](0064-explicit-image-reclamation.md)) reads
  the verified recovery image IDs from the strict bounded state scan as an
  additional Protected source. Malformed records make protection incomplete
  rather than silently exposing the image.

## Alternatives rejected

- **Store the desired digest in a panel database or state file.** It would
  diverge from `docker compose up` and the Compose file would stop being the
  source of truth.
- **Accept a tag or let CI choose the repository.** Mutable tags defeat
  reproducibility and a CI credential must not widen its blast radius beyond
  the declared service.
- **Write the digest into the Compose file.** Rewriting YAML risks comments and
  formatting; `.env` already carries interpolation and is what Compose reads.
- **Automatic rollback on an unhealthy container.** With two versions and a
  shared database it is not a general truth; the operator gets a verified
  outcome and an explicit previous digest to redeploy.
