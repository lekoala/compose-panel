# ADR 0067 - Builtin-first dependencies and platform APIs

Status: accepted (2026-12-20).

## Context

- The panel ships with no runtime dependency (`"dependencies": {}`); only
  `@types/bun` is a dev dependency. The server, the browser bundle and the
  quality gates use Bun's built-ins: `Bun.serve`, `Bun.spawn`, `Bun.file`,
  `Bun.password`, `Bun.build`, `bun test`, `bun check`, `bun fmt` and `bun lint`.
- Low-level filesystem and path operations still need exact semantics such as
  `lstat`, `realpath`, `open`, `chmod` and `statfs`. Bun's Node compatibility
  exposes them through `node:fs/promises` and `node:path`. Replacing those with
  homemade wrappers would be less safe and less exact, not more "pure Bun".
- Without a written policy, a dependency could be added for convenience, or a
  later change could rewrite Node compatibility imports for stylistic reasons.
- `AGENTS.md` already requires explaining why every new dependency is
  necessary, and `tests/framework-autonomy.test.ts` keeps `src/framework/`
  limited to its own files.

## Decision

1. **Runtime dependencies stay at zero by default.** Adding one requires its
   own ADR and a PR that explains the concrete need, scope, security impact and
   maintenance cost. `bun audit` and the Trivy image scan remain gates.
2. **Prefer Bun's native APIs when their semantics cover the need**: HTTP
   serving, subprocesses, file reads, password hashing, the client bundle and
   the test/check/format/lint toolchain.
3. **Node compatibility APIs are allowed where they are the exact tool**: for
   example `node:fs/promises` for low-level verified filesystem operations and
   `node:path` for path handling. Do not wrap them just to avoid a `node:`
   import.
4. **`src/framework/` stays dependency-free and copyable**: its files may
   import only each other, as enforced by `tests/framework-autonomy.test.ts`.
5. **Browser code stays dependency-free and built with Bun**: `src/client/` is
   bundled by `Bun.build` into the committed `public/app.js`; no client-side
   package is added without the runtime-dependency rule above.
6. **Dev dependencies are limited to type definitions and tooling** that does
   not ship in the runtime image. They still need the same justification.

## Consequences

- `package.json` keeps `"dependencies": {}`. A future dependency is a visible,
  reviewed decision rather than a routine change.
- Code reviews check the policy above; a small wrapper or a Node compatibility
  import does not need an ADR, a new runtime dependency does.
- The production image and the browser bundle gain no transitive dependency,
  and the copyable framework boundary stays tested.
