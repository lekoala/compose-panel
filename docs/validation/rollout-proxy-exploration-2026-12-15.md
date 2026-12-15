# Rollout-compatible proxy: exploration record (2026-12-15)

Status: exploration only. No production recipe is claimed and no runtime
behaviour changed.

## Problem

Compose Panel has three pieces that do not compose into a zero-downtime
workflow:

- The optional service rollout starts a second instance of one service with
  `compose up --scale`, waits for health, optionally drains the old instance
  with a marker in the container and removes only the old container
  ([ADR 0035](../adr/0035-optional-service-rollout.md)).
- The Caddy site integration attaches a domain to one published
  `127.0.0.1:<port>` upstream ([ADR 0030](../adr/0030-optional-caddy-sites.md)).
- Service rollout refuses published ports, because two instances cannot publish
  the same host port. The Caddy integration is therefore not a compatible path.

A host must accept one front proxy on ports 80/443 (one IP). Keeping Caddy for
the panel and Traefik for applications would need another front layer or
another IP, which is the complexity this exploration tries to avoid.

## Requirements for a reference recipe

1. Discover both instances of the service without a published host port.
2. Route only to healthy instances and stop routing to the old instance once
   the drain marker makes its healthcheck fail.
3. Let in-flight requests finish before the old instance is stopped (or make
   their failure visible during the lab test).
4. One front proxy on the host's 80/443, with automatic TLS.
5. No custom panel runtime, no extra credential in Compose Panel and no second
   source of truth for the application's Compose configuration. The proxy
   itself needs Docker API access to discover instances (a socket mount,
   usually read-only): that is an additional consumer of the daemon socket,
   separate from the panel's own mount in `deploy/compose.yaml:30-31`.

## Options considered

| Option | Assessment |
| --- | --- |
| Caddy with the current loopback-port upstream | Works for simple hosting; incompatible with rollout by design. Kept as the simple hosting path. |
| Standard Caddy with `dynamic a` / `dynamic srv` and passive health checks | No extra module. Caddy's own documentation notes that active health checks do not work on dynamic upstreams; passive health checks are the only mechanism left on that path. Passive checks only observe responses to real requests, so they cannot detect a drain marker designed to fail the healthcheck while ordinary requests still succeed. This option is unlikely to satisfy the drain contract as-is and must be proven or rejected in the lab. |
| Caddy with `caddy-docker-proxy` | Dynamic discovery via labels, but requires a custom Caddy build with a module and Docker API access (typically a read-only socket mount). The panel already mounts the socket (`deploy/compose.yaml:30-31`); the proxy adds another consumer of it, plus the module dependency. |
| Traefik as the only front proxy | Native Docker provider; the existing rollout lab already runs a real Traefik (`tests/rollout-linux.test.ts`). It also needs Docker API access to discover containers — the lab mounts the socket read-only (`tests/rollout-linux.test.ts:202-211`) — so it adds a second socket consumer as well, plus a larger configuration surface and another container to operate. |
| Caddy + Traefik on the same host | Not the default: two front proxies on the same 80/443 need a third layer or a second IP. |
| Per-application proxy | Clean responsibility split, one more layer per site. Not chosen for the general recipe. |

## What the lab still has to prove

The existing rollout lab already drives a real Traefik through continuous fast
and slow requests and a drain marker. It does not yet cover every scenario
listed below: the failing-candidate test starts only the `web` service, without
Traefik (`tests/rollout-linux.test.ts:344-348`), and neither test kills a panel
process — both call `runRollout` in process. Proxy behaviour for a failed
candidate and panel-crash interruption therefore remain work still needed.

One detail matters for any proxy choice: in `tests/rollout-linux.test.ts` the
drain marker makes only `/health/ready` fail; ordinary application requests
still get a successful response. A proxy that relies only on passive health
checks (or on DNS discovery without checking container health) will therefore
not necessarily stop routing to the old instance. DNS discovery of both
containers proves discoverability, not readiness to receive traffic.

The next experiment should reuse that fixture with a standard Caddy image and
`reverse_proxy` dynamic DNS upstreams plus passive health checks:

1. Both scaled instances resolve through Docker DNS, and Caddy notices a new
   or removed instance during the rollout without a reload.
2. The decisive drain check: after the drain detection window, **no new request
   reaches the old instance**, even though it still answers ordinary requests
   successfully. A check that only observes the health endpoint, or that lets
   Caddy keep sending normal traffic until the old container is stopped, does
   not satisfy the contract.
3. Slow in-flight requests are not cut during the drain window.
4. A candidate that exits before becoming healthy never receives traffic
   through the proxy (the current failing-candidate test has no Traefik and
   must be extended for this).
5. After the old instance is removed, no stale DNS upstream produces 502s.
6. The panel process is killed mid-rollout (not only `runRollout` interrupted
   in process); the proxy keeps serving the healthy instance and the operator
   reconciles from Docker state as documented.

If passive health checks cannot observe the drain marker, the application
contract or the proxy must make the drain visible to routing (for example an
active healthcheck that removes the instance, or a drain that fails all new
requests). The lab must demonstrate that exact mechanism before it is
documented as a recipe.

If standard Caddy cannot meet the drain/health contract, the recipe will use
Traefik as the single front proxy for that installation. The panel stays
proxy-agnostic either way.

## Decision deferred

No proxy is selected by this record. The output of the lab run will be either:

- an official Caddy recipe for simple sites and a separate documented
  Docker-first installation with Traefik, or
- one official single-proxy recipe, with the ADR 0035 compatibility note
  updated to point to it.

Nothing in the panel runtime changes before that result.
