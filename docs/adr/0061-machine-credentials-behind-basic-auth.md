# ADR 0061 — Machine credentials behind Basic Auth

## Status

Accepted, 2026-11-28. Updates ADRs 0050 and 0051.

## Decision

The two site-scoped machine endpoints accept a single
`X-Compose-Panel-Token` header in addition to the existing Bearer format.
The proxy may forward its Basic `Authorization` header or remove it.
Ambiguous input, including both token formats or duplicate token headers, is
refused. A proxy must apply its IP allow-list and Basic Auth to every panel
route. The panel checks the machine credential itself, with the same per-site
verifier, operation lock and nonce checks. Browser routes retain their session
and CSRF checks.

Proxies and CI tooling must omit the new credential header from logs and
traces. Caddy's built-in credential redaction covers Authorization. Both access
and error logs can include the custom header unless their encoders filter it.
New installer HTTPS configurations filter the default logger, including HTTP
proxy errors. Existing configurations need the same global filter before CI
sends the header. Separately configured loggers need their own filter.

The panel rejects missing or malformed credentials before filesystem work.
For well-formed credentials, it verifies the current digest before applying
the failure counter, so repeated refusals cannot lock out the valid token.
Only enabled routes count toward the per-site, per-operation threshold and
at most 1,024 counters are retained. This threshold reports repeated
failures via HTTP 429 and does not limit ingress work. The allow-list remains
the ingress boundary. Machine and login refusals have separate per-minute audit
budgets. Machine refusals and their summaries stop at one quarter of the usable
period size, login refusals at half. The on-disk size preserves those limits
across restarts.

## Verification

The Linux TLS fixture exercises both credentials, IP refusal, missing
credentials and access- and error-log redaction. See the deployment guide for the
remaining checks with a real CI host and a rotated credential.
