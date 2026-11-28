# ADR 0062 — Digest-pinned host installation

## Status

Accepted, 2026-11-28. Extends ADR 0031 and uses ADR 0028's registry.

## Decision

The installer accepts `--version X.Y.Z`. It resolves the last registration
for that version from the trusted checkout's copy of `releases.json`, then
pulls the official repository by digest. This optional path requires Python 3
for JSON parsing. A checkout can reproduce an installation as long as it
contains the same registry record.

Persist the official digest in the existing production Compose file so the
stack identity and CLI invocation stay the same. The Caddy helper verifies
the digest resolves to the running image before recreating the panel. A
read-only preflight reports the selected image. A reinstall keeps an existing
matching reference and refuses to switch an existing deployment to another
image. Fresh installs without a version still use the checkout's default
image. Browser self-update is unavailable for digest-pinned installations
under the existing self-update policy.
