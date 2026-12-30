# Agent instructions — Compose Panel

Read `README.md`, `docs/product.md`, `docs/architecture.md`, `docs/security.md`, and `docs/roadmap.md` before editing code. This is a minimal application, not a port of an existing panel. Past milestones (P0–P6) are recorded in `CHANGELOG.md`; `docs/roadmap.md` lists unscheduled next steps, each needing an ADR first.

## Non-negotiable scope
- One local Linux Docker Engine and one Bun web process. Single trusted administrator.
- Compose-first web hosting ([ADR 0056](docs/adr/0056-compose-first-web-hosting.md)): the Compose applications layer is core, managed websites are an optional per-site layer opted in by a valid manifest (no global enable flag, [ADR 0063](docs/adr/0063-managed-sites-stable.md)), and image checks, grouped updates and Docker diagnostics are shared. General Docker management and operating-system administration are explicitly not planned; see [product.md](docs/product.md) before adding scope.
- Existing Compose directories are the source of truth. Docker is the source of truth for container state.
- HTML from the server, minimal vanilla JS, optional pinned static Actual CSS. No Vue, React, Socket.IO, ORM, Redis, scheduler, generic job framework, remote agents, or interactive terminal.
- No arbitrary Docker command or arbitrary file browser. Only explicit allowed actions. Docker storage maintenance (ADR 0040, amended by ADR 0064 and ADR 0068) is part of that allow-list: a fixed build-cache prune with a one-week age floor, explicit removal of selected immutable image IDs after classification and review (`docker image rm --no-prune`, revalidated per image), and explicit removal of selected unused local volume names after review (`docker volume rm`, revalidated per volume). Never containers or networks, never a bulk volume prune, and never `docker system prune`. No scheduler. Advanced service commands ([ADR 0071](docs/adr/0071-service-command-sequences.md)) are the only ad-hoc execution exception: available by default but manually initiated, non-interactive parsed argv in one verified service container, fixed `docker exec`, no shell, no terminal, no stdin/TTY, first-failure stop, bounded output/time/history and no replay.
- No database or durable operation queue in V1. No claim of restart recovery. A crash may leave an operation outcome unknown.
- Compose CLI calls go through the `ComposeProvider` boundary (`src/compose-provider.ts`); do not scatter engine-specific argument building or `if (engine === ...)` checks. V1 targets Docker Compose only.

## Security invariants
1. Auth before non-loopback exposure or any mutation. Keep `127.0.0.1` hard-coded until auth and deployment protections are reviewed.
2. All privileged mutations require authorization AND CSRF protection, including endpoints that trigger Docker commands.
3. Validate stack names before path resolution. Reject symlinks and escapes. Defend filesystem reads/writes against TOCTOU as reasonably possible on Linux.
4. Fixed `docker` executable and explicit argument arrays. NEVER pass user input through `sh -c`, `bash -c`, or equivalent.
5. Compose project identity, working directory, `-f` files, and `.env` interpolation must be explicit and verified before mutation. Do not assume project name equals folder name.
6. `compose.yaml` and `.env` are sensitive; never inject into HTML without escaping, never log secrets, never publish raw interpolated config.
7. One modifying operation per stack, including saves. Closing the browser only stops observation, not the operation. No automatic replay after crash.
8. Never modify running Docker resources during tests on a host Docker daemon. Use isolated disposable test daemons/fixtures.
9. Limit upload sizes, process duration, captured output, log retention and SSE subscribers. Handle broken pipes, errors and signal shutdown.
10. Existing stacks must remain manageable by `docker compose` CLI without this panel.

## Working style
- HTML first, progressive enhancement. Core navigation and operations must remain usable without JavaScript. Prefer native browser capabilities and server-rendered HTML; use vanilla JavaScript to enhance interactions where useful, without requiring identical no-JS functionality.
- Language: code, comments, identifiers, tests, UI strings and documentation in English.
- Make one coherent, testable change per PR. A mechanical migration may land in
  one PR, but keep security-sensitive changes in their own PR. Explain why every
  new dependency is necessary; follow the builtin-first policy in
  [ADR 0067](docs/adr/0067-builtin-first.md).
- No speculative abstractions, event buses or plugin systems.
- Add regression tests for every nontrivial bug or security issue.
- Do not test user-facing copy with unit tests. Displayed wording is not a behavior contract and must stay free to be edited; the code is the source of truth. Tests must assert behavior, not exact UI strings.
- Preserve existing file contents when reading; never round-trip YAML through a parser on save.
- Use Linux CI for process/signal tests; Windows Bun process behavior is not proof of Linux correctness.
- Clearly mark mock/stub features; do not advertise incomplete functions.
- If docs disagree, open a small ADR. Do not silently redefine scope.

## Code style
- Build HTML fragments and multi-line strings with template literals, not `+` concatenation.
- Assemble HTML only from trusted markup; escape every dynamic value with `escapeHtml()`.

## Quality gates
`bun run test`, `bun run typecheck` (`bun check` builtin, no `tsc` dependency), `bun run check:client` (the committed `public/app.js` matches `src/client/`), `bun fmt --check` (builtin Prettier-compatible formatter for TS/JS, configured in `bunfig.toml` and `.prettierignore`; run `bun fmt` before committing) and `bun run lint` (builtin linter with the default recommended rules, failing on warnings). For Docker-related code, add an isolated Linux integration test and document manual verification before calling the PR done. No live Docker deployment in unattended CI.

`bun lint` became a release command in Bun 1.5, so it is now a gate. Its configuration stays in the `[lint]` section of `bunfig.toml`. Type-aware rules are off because their first run reported hundreds of `require-await` and `await-thenable` findings dominated by interface-required async stubs in tests, which is not an acceptable signal-to-noise cost; re-evaluate if that changes. Fix the defects lint reports instead of disabling rules. Use a line-level `eslint-disable` comment with a reason only for deliberate exceptions, such as control characters in a sanitizing regex.

## PR report template
Summary; changed files; behavior; failure and rollback behavior; tests run; dependency delta; security considerations; known limitations.
