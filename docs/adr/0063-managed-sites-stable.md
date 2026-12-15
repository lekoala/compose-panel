# ADR 0063 - Managed sites stable, global enable flag removed

Status: accepted (2026-12-15).

## Context

- [ADR 0056](0056-compose-first-web-hosting.md) kept the managed-site pilot off
  by default behind `COMPOSE_PANEL_MANAGED_SITES_ENABLED` until the real-host
  checklist was run.
- The checklist was run on 2026-11-27 and recorded in
  [validation/managed-site-pilot-2026-11-27.md](../validation/managed-site-pilot-2026-11-27.md):
  eleven of twelve lines pass. The remaining line, CI deploy through the
  installer's Basic Auth proxy, is an incompatibility between two HTTP
  authentication schemes, not a gap in the managed-site deploy mechanism.
- A valid `compose-panel-site.json` manifest already opts one stack in
  explicitly ([ADR 0042](0042-managed-site-ownership.md)). A global enable flag
  in front of a per-site opt-in adds a second switch without adding a security
  boundary, and its temporary maturity gate had become administrative debt.
- The installer's host operations script exposed a `managed-sites on|off`
  command for that flag only.

## Decision

- Managed sites are stable for their documented scope. Remove
  `COMPOSE_PANEL_MANAGED_SITES_ENABLED` and every gate that read it.
- A valid per-stack manifest is the only opt-in. Ordinary stacks keep their
  generic admission path: the panel checks for a manifest and skips the
  managed-site admissions when none is present.
- `/new-site`, `/new-site/preview`, the per-stack managed-site actions and the
  machine routes are registered on every panel. They keep every existing guard:
  authenticated session, Origin and CSRF on browser routes, a valid manifest,
  the digest-only machine credential, the nonce and time window, the per-stack
  lock and the audit log.
- The real-host validation report stays as history. CI deploy through the
  installer's Basic Auth proxy is a known technical limitation in
  [product.md](../product.md#known-technical-limitations) and is fixed
  separately.
- Remove the `managed-sites` command from `scripts/host-ops.sh`; it only toggled
  the removed flag.
- The pilot wording is removed from the roadmap and product documentation. The
  pilot gate in [ADR 0056](0056-compose-first-web-hosting.md) is superseded by
  this ADR.

## Consequences

- No runtime behavior changes for an existing managed site: the manifest and
  every guard it already needed are unchanged. No new persistence, protocol,
  privilege, credential or endpoint semantics is added.
- An existing ordinary stack behaves as before. The only extra read is a bounded
  presence check for the manifest file on its modifying operations, so the
  managed-site admission rules never apply to a stack that did not opt in.
- An operator who set `COMPOSE_PANEL_MANAGED_SITES_ENABLED=false` on a host
  that also has a valid manifest now gets managed-site routes enabled. The
  manifest is the declared opt-in; the removed flag is documented as no longer
  read.
- Hosts that never enabled the flag gain the **New site** entry and the
  managed-site routes. Nothing runs without a manifest, a browser mutation
  still requires the session and CSRF token, and machine routes still require
  their per-site digest.

## Alternatives rejected

- **Keep the flag as a permanent preference.** It is a second switch with no
  security effect; a manifest already states the operator's intent.
- **Default the flag to true and remove it later.** An intermediate release
  only for a default value adds churn without changing behavior for the hosts
  that already set it.
- **Use the flag as a kill switch for a broken manifest.** Removing a site from
  management is already done by removing or editing its manifest; the panel is
  not a runtime switch for an application.
