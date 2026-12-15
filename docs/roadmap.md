# Roadmap

[product.md](product.md) defines the product layers, protected invariants,
current scope limits, known limitations and assumed non-goals.
[CHANGELOG.md](../CHANGELOG.md) records what shipped and the
[ADRs](adr/) record why. This page lists only work that is not implemented yet.

Nothing below is scheduled or promised. Each item that changes a documented
guarantee or widens the scope needs its own ADR before any code. Refused items
stay in [product.md](product.md#current-scope-limits-revisitable-on-a-concrete-need)
and [product.md](product.md#assumed-non-goals).

## Updates (shared maintenance)

- **Cross-stack update inventory.** One read-only page lists distinct image
  references that resolve to a newer digest upstream, the services affected,
  and why each unprovable case stays Unknown. Each reference is checked once,
  one check at a time, results in process memory only, no pull and no new
  privilege. Update identity is the digest, not a version label. Needs its own
  ADR.
- **Bounded grouped update.** Select stack and service targets, pull each
  distinct reference once, then recreate only the selected services one stack
  at a time under the existing stack lock. One batch at a time, a per-target
  result, partial failure reported as a normal outcome, no cross-stack
  rollback, no scheduler and no machine trigger. It changes the "one modifying
  operation per stack" guarantee into a sequential multi-stack batch, so it
  needs its own ADR. Digest-pinned application images stay on the digest
  deployment path; a mutable-tag pull must not silently replace that contract.
- **Verified recreation for managed sites.** A recreated managed runtime is
  probed for the serving revision and its running image identity through the
  existing deploy probe.

## Insights (read-only)

- **Host health and volume sizes.** Show the bounded facts admitted in
  [product.md](product.md): available filesystem space, RAM and swap, load
  average and uptime, reboot required, and declared volume sizes. No history,
  alerts or operating-system administration. First establish what the panel can
  read safely in its current environment before introducing a privileged
  collector or a host service.
- **Restart-loop detection.** Current-state unhealthy and restarting containers
  are shown; distinguishing a restart loop needs retained history and stays
  future.
- **Read-only Settings/Integrations page.** Not scheduled: one page that shows
  the effective capability flags and integrations (managed sites, Caddy,
  database explorer, stacks directory, Compose version), distinguishing
  *configured* from *verified*, without secrets and without a second
  configuration mechanism. It would read the existing env-derived
  configuration, not introduce `settings.json`, a writable form or a per-flag
  host script.

## Compose

- **Rollout-compatible proxy recipe.** The loopback-port Caddy integration is
  incompatible with rollout, which refuses published ports. Standard Caddy
  dynamic upstreams are unlikely to satisfy the drain contract because active
  health checks do not apply and passive checks cannot see the drain marker;
  Traefik is the fallback candidate. The missing lab checks - a failed
  candidate behind the proxy and a panel process killed mid-rollout - decide
  the recipe. See
  [validation/rollout-proxy-exploration-2026-12-15.md](validation/rollout-proxy-exploration-2026-12-15.md).
  No runtime change before that result.
- **Digest-pinned deployment for ordinary stacks.** [ADR 0065](adr/0065-digest-deploy.md)
  is accepted and its first slice (declaration parsing, `.env` promotion and
  provider projection) is implemented. Remaining vertical changes:
  1. **Manual deploy:** pull the exact digest, prove that promotion changes only
     the target service's effective image - including inline configs and
     secrets, not only Compose service hashes - promote `.env`, recreate that
     service and verify the deployed image identity and health when declared.
  2. **Recovery point and explicit rollback:** keep a minimal disposable panel
     record and protect the previous image before activation. Distinguish the
     previous desired digest from the last known good deployment so successive
     failed deployments cannot lose the recovery point. Rollback is an explicit
     deployment of that digest, not an automatic reverse.
  3. **Stack-scoped CI trigger:** authenticated digest-only trigger with nonce
     replay protection, bounded status and no duplicate deployment after a lost
     response or timeout. A crash leaves a documented intermediate state
     reconciled through **recreate pending**, with no durable queue or automatic
     recovery.
- **Compose override files.** Stacks with `compose.override.yaml`, or several
  primary files, are refused today. Supporting them means editing and
  validating several files as one project (see ADR 0004).
- **Trigger rollout from CI (later, not accepted).** A narrowly scoped machine
  trigger could reuse the existing rollout implementation, stack lock and audit
  log once digest deployment exists. It remains separate from reproducible
  digest deployment and still needs its own ADR for stack and service
  permissions, credential revocation, duplicate-trigger handling and bounded
  status observation.

## Self-update

- **Choose a specific panel version.** About installs the tag the panel
  currently runs; choosing another version would rewrite the image reference in
  the deployment's Compose file and needs its own checks.

## Managed sites (deferred)

No new managed-site feature is scheduled for now. The remaining increments stay
deferred to their own ADR:

- Retention automation with a deletion credential and a protected recovery
  point.
- Production cutover and cloning.
