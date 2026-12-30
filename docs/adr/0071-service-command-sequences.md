# ADR 0071 — Service command sequences and remembered commands

Status: accepted. Amended by [ADR 0072](0072-native-feature-defaults.md): the execution and history features are available by default, while explicit `false` values remain hard opt-outs.

## Context

[ADR 0026](0026-application-toolbox.md) deliberately limits in-container execution to actions declared by the deployed application. That boundary is safe and convenient for routine maintenance, but it means an administrator still needs SSH for an occasional operational escape hatch: inspecting application state, running a one-off console command, or applying a small sequence of maintenance commands in the exact running container.

This need does not make a web terminal desirable. An interactive terminal would add a large client component, a long-lived input channel, terminal emulation semantics and a much broader attack surface. A host shell or generic Docker runner would be broader still: Compose Panel manages Compose applications, not the operating system.

The product boundary therefore changes intentionally and narrowly: the trusted single administrator may run non-interactive ad-hoc commands inside one verified service container. Declared application actions remain the preferred, safer interface and are unchanged.

## Decision

### Availability and scope

`COMPOSE_PANEL_COMMAND_EXEC_ENABLED` defaults to `true` as an explicit product decision recorded in [ADR 0072](0072-native-feature-defaults.md). An explicit `false` remains a hard opt-out: no control is rendered and every command route is refused. Declared App actions remain available independently.

The feature is not a terminal, SSH client, host shell, global Docker CLI, scheduler or workflow engine. It accepts only non-interactive commands. There is no interactive stdin, no TTY, no terminal emulator, no user or working-directory override, no privileged mode and no caller-controlled Docker flag in the first implementation.

### Command grammar

The administrator enters one command per line in a normal server-rendered textarea. Empty lines are ignored. Each line is parsed independently into an argument array:

- whitespace separates arguments;
- single quotes preserve their contents literally;
- double quotes preserve whitespace and shell metacharacters;
- a backslash makes the next character ordinary inside or outside double quotes.

The input is never passed to a host shell and lines are never concatenated into a script. Unquoted pipes, redirection, command separators, `&&`/`||`, background operators, shell variables, command substitution, globbing, subshells, brace expansion and comments are rejected rather than interpreted. Quoted text can contain those characters literally. A command is limited to 16 arguments of at most 512 characters, a line to 2048 characters, and a sequence to 10 commands. Empty commands, empty arguments, unterminated quotes, trailing escapes, control characters and an option-looking program are rejected.

The parser is deliberately small and independently tested. It does not try to be a shell parser: unsupported ambiguous syntax is an error, not a best-effort interpretation. The existing bounded POST body limit is the total request-size bound; it applies before parsing.

### Verified execution boundary

A command target is resolved through the same verified Compose project identity as other mutations. The service must exist in the effective Compose configuration and have exactly one running container. Replicas, zero containers, ambiguous projects and unreliable Docker output are refused. The panel uses the immutable container ID returned by Compose, verifies it with `docker container inspect`, and never constructs or trusts a container name.

Execution reuses the bounded `ActionRunner.exec()` boundary. The process is equivalent to:

```text
docker exec <verified-container-id> <program> <arguments>
```

The Docker executable is fixed, arguments are an explicit array, stdin is ignored, no TTY is allocated, output is capped, and each command has a timeout. The browser supplies only the in-container program and arguments. The container default user and working directory are used.

The rendered form carries the reviewed immutable container ID. If recreation changed the service after the page was rendered, the submission is refused before admission rather than pinned to the replacement. The same ID is revalidated under the per-stack lock before execution. The Compose service and pinned container are resolved again before later commands; if the service mapping changes, the container disappears or it stops, the sequence stops and reports the established facts.

### Sequential execution and outcome

The whole sequence is parsed and validated before anything starts. It then runs in order while holding the existing per-stack lock for the entire sequence. A later command starts only after the previous command succeeded. A non-zero exit, timeout, unconfirmed termination, lost container identity or exhausted sequence deadline stops the sequence. Container revalidation reads stay capped by the configured Docker read timeout and by the remaining sequence budget, whichever is smaller. There is no automatic undo, retry, container switch, replay or resume.

The initial implementation always stops on the first failure or unknown outcome. Each step is shown as pending, running, succeeded, failed, unknown or skipped, with an exit code when one is established. Output is streamed through the existing operation view as plain text and remains bounded. That live operational stream can contain the canonical command arguments and anything the commands print; it is ephemeral, administrator-only and outside both audit and history, but it is not a secret boundary. Operators must not place secrets in arguments. Partial success is never reported as total success. A Docker CLI timeout or unconfirmed termination is unknown because it does not prove what the in-container process did afterward.

The per-command timeout defaults to five minutes and the whole sequence to fifteen minutes. Both can be configured with positive `COMPOSE_PANEL_COMMAND_TIMEOUT_MS` and `COMPOSE_PANEL_COMMAND_SEQUENCE_TIMEOUT_MS` values. Captured output remains bounded by the existing Docker output cap. Within the retained operation view, each command receives an equal share of at most four fifths of that cap for raw output. The sequence runner returns a typed overall outcome instead of asking the operation manager to reinterpret the last Docker result. The terminal block records skipped steps, any partial progress and the final outcome. The operation manager gives that small bounded block its own terminal allowance in addition to captured process output, so truncating verbose output cannot hide whether the sequence finished, what had already succeeded or which later commands never ran.

### Coordination and admission

A command sequence is a normal operation from the lock manager's point of view. It conflicts with edits, Compose lifecycle actions, managed-site deployment/backup/restore work, declared app actions, rollout, digest deployment and another command sequence on the same stack or project. Shutdown and self-update admission apply. Managed-site pending-deploy, invalid-manifest and drift admission are enforced under the same lock as other actions.

The lock coordinates panel work; it is not a sandbox and cannot prevent in-container side effects from affecting data used by other applications. Command execution uses the existing mutation invalidation hooks so image-update and server inventory state is not treated as authoritative after a mutation.

### Remembered commands, available but never automatic

`COMPOSE_PANEL_COMMAND_HISTORY_ENABLED` defaults to `true`; an explicit `false` disables the history feature. Availability only exposes the choice: the execution form shows a visible **Remember commands** checkbox, unchecked by default because arguments can be sensitive. Remembering always requires a per-execution choice.

History is operator convenience, not an audit log and not a durable queue. It is stored as one bounded JSON file under `<stacksRoot>/.compose-panel/commands/history.json`, separate from audit. There is no database, external service or scheduler. The file is written atomically with owner-only permissions; symlinked or non-regular managed paths are refused. Writes are serialized inside the panel's single Bun process. Compose Panel remains a mono-instance deployment: two panels must not share one `stacksRoot`, and this feature deliberately adds no interprocess lock. At most 100 entries are retained globally, newest first, and the serialized file stays within a 1 MiB bound by dropping older entries.

An entry records a stable random ID, timestamps, stack and project identity, service, ordered structured argument arrays, the operation ID when known, per-command state and exit code, and overall state. It never records stdout, stderr, environment variables, interpolated Compose configuration, registry credentials, session data, Origin data or CSRF tokens. The UI warns that command arguments are plain text on disk and must not contain secrets.

Entries can be recalled into the editor, copied, individually deleted, or cleared entirely. Recall never executes anything; the administrator can edit the text and must explicitly submit it. The service and container target are resolved and validated fresh on every execution. Missing or changed targets are never replaced by inference.

Deletion and clearing are authenticated, CSRF-protected POST operations. Clearing uses a native two-step confirmation which discloses that it applies to remembered commands in every stack. They affect only history, never audit.

### Audit distinction

Standard audit records the security-relevant fact of command execution: timestamp, actor, stack, service, command count and overall outcome. It never contains arbitrary command arguments or output. Audit is written even when history is disabled or an entry was not remembered. Deleting history does not delete audit.

If remembering was requested and the initial history write fails, execution is refused before anything runs. If a later history update fails after execution started, the operation outcome is preserved and the history problem is reported separately.

A row still marked running is live only while its operation is live in the current panel process. After a restart it is shown as unknown/interrupted. There is no automatic replay because the feature has no durable queue by design.

## Consequences

- An administrator can handle small application-specific maintenance tasks without opening SSH, while keeping a narrower interface than a terminal.
- The feature is powerful by design. Enabling it means trusting the administrator with arbitrary non-interactive commands in application containers; container selection is not a security boundary.
- The explicit parser avoids host-shell semantics but also means common shell constructs must be written differently or deliberately quoted. Multiline scripts and interactive input remain outside this implementation.
- Persistent history increases local sensitivity because arguments are visible in plain text. The unchecked per-execution choice, warning, permissions, retention and delete/clear controls keep that risk explicit and bounded.
- A crash can leave a running entry whose true outcome is unknown. This is honest and preferable to replaying privileged commands.

## Alternatives considered

- **Keep only declared App actions.** Safest, but does not solve the operational escape hatch that motivated this change.
- **A full web terminal.** Rejected: interactive input, terminal emulation and long-lived shell state are much broader than the maintenance need.
- **Host shell execution.** Rejected: it would leave the Compose application boundary and could expose the host rather than only the selected container.
- **A generic Docker command runner.** Rejected: callers would control Docker flags and host-side effects instead of only in-container argv.
- **Shell-compatible parsing.** Rejected: faithfully implementing shell expansion, redirection and substitution is large and dangerous; partial emulation is ambiguous.
- **A durable queue or scheduler.** Rejected: it would create replay, retry and recovery obligations contrary to the panel's operation model.

## Verification

Focused tests cover the parser grammar and bounds, order and first-failure behavior, timeout/unknown handling, total deadlines, pinned immutable IDs, replicas, replacement refusal, conflicting operations, CSRF/Origin/session/shutdown admission, markup escaping, persistence, retention, deletion, restart recall, malformed or symlinked history, audit separation and output exclusion. The guarded Docker lab test runs one command, a successful sequence, a mid-sequence failure, history recall and restart without replay on a disposable daemon.

Manual verification before release: with the default options in the preview, run a successful one-line command, a successful sequence, a sequence whose middle command fails, and confirm that the final command is skipped. Recall and edit an existing history entry, copy it, delete it, run one execution without remembering it, and verify the same page in a mobile-width browser. Use only a disposable preview or lab stack, never a production container.
