# Operations and validation

## Local development
Use **New stack** on the Stacks page to submit a name, `compose.yaml` text and
optional `.env`. Creation validates the files and the effective project name,
then redirects to the stack; use **Up** separately when ready to deploy. Existing
folders are never replaced. Relative paths resolve in the new stack folder.
Configurations requiring additional files at validation time must be prepared
through the CLI; this form creates only Compose and `.env`.
On validation failure the authenticated form retains your draft. If cleanup is
reported incomplete, inspect the named folder manually before retrying. A crash
may leave a private unfinished directory; the panel does not recover it.
See [ADR 0024](adr/0024-controlled-stack-creation.md) for manual verification.

On Linux new directories and files inherit the stacks root's uid/gid, with
0700 directory permissions and 0600 files (including `.env`). Set the root's
owner to the host administrator who will use Compose; other users/groups do not
gain access. Failure to transfer ownership aborts creation.

Creation requires a filesystem allowing hard links for exclusive publication.
Some Docker Desktop shares or FUSE/NFS mounts may refuse these; the form reports
the publication error and cleans up its files. Use compatible local Linux storage
or correct the mount permissions; there is no unsafe overwrite fallback.

Project collision checks cover deployed Docker projects. Two undeployed folders
may still declare the same `name:`; Up checks ownership again before deployment.

## Manual digest deployment

An ordinary Compose service can opt in to exact-image deployment with three
labels and a digest variable in `.env`:

```yaml
services:
  app:
    image: ghcr.io/acme/app@${APP_DIGEST}
    labels:
      panel.deploy.enabled: "true"
      panel.deploy.repository: "ghcr.io/acme/app"
      panel.deploy.digest-env: "APP_DIGEST"
```

`.env` contains one full lowercase digest, for example
`APP_DIGEST=sha256:<64 lowercase hex characters>`. The declared repository has
no tag or digest. The service must already run as exactly one container, must
not build locally, use several replicas or declare an explicit Compose
`platform`, and its current `.env` value must be the one Compose resolves in
its image. Compose `env_file`, `include` and `extends` declarations are refused
in this first slice: merged sources can hide an `env_file`, whose future
contents cannot be proven from a candidate `.env` comparison. File-backed or
external Compose configs and secrets are also refused because their contents do
not appear in the effective-configuration fingerprint. Managed website runtimes
are not eligible.

On the stack page, use **Deploy image…**, review the service identity, current
desired digest, running image and known recovery point, enter the full
requested `sha256:…` digest and confirm. There is no strategy selector and no
automatic-rollback option. The operation then:

1. revalidates the declaration under the per-stack lock;
2. builds a candidate `.env` in memory and proves with `docker compose config`
   that the promotion changes only the selected service image — no service or
   top-level resource, config, secret or unrelated service field;
3. inspects `repository@sha256:…` locally first, but only an exact protected
   recovery image whose reference and image ID both match may skip the pull;
   otherwise the operation pulls exactly that reference with the Docker CLI
   because local inspection does not apply Docker's default platform. Mutable
   tags and bare image IDs are never substitutes;
4. writes one bounded attempt record below
   `<stacksRoot>/.compose-panel/digest-deploy/<stack>/<service>.json`, keeping
   the previously verified recovery digest and image ID. That image is
   classified as Protected and is not offered for explicit image reclamation.
   When a later attempt starts, the current artifact becomes the recovery point
   only if its earlier verification and still-running image identity both match
   the record;
5. backs up `.env` and atomically replaces only the digest value, preserving
   unrelated bytes, comments, quoting, ownership and mode. A detected external
   edit is a conflict and is not overwritten; the file is revalidated again
   immediately before the rename. POSIX has no atomic compare-and-rename
   against an uncooperative writer, so a write landing in the final machine
   instruction window cannot be excluded; any mismatch proven afterwards is an
   intervention, never a silent repair;
6. recreates only the selected service with
   `docker compose up -d --no-deps --no-build --pull never <service>`;
7. verifies that the single running container uses the resolved local image ID,
   then waits for Docker health when the container has a healthcheck.

The successful promotion proof also yields an opaque fingerprint of the
complete effective configuration with only the selected service image excluded.
That fingerprint is rechecked after artifact resolution, immediately before
`.env` publication and again before recreation. A changed indirect Compose
input therefore stops the operation instead of silently invalidating the
original proof. Inputs whose contents cannot be fingerprinted (`env_file`,
`include`, `extends`, file-backed/external configs and secrets) remain refused
entirely in this slice. The panel
cannot lock Docker Compose itself: an operator can still run Compose or edit an
input concurrently. Detection refuses before activation or stops before
recreation after publication, but the final uncooperative write/rename window
described above cannot be atomic and no automatic repair is attempted.

The outcome is deliberately limited to **Deployed**, **Healthy**, **Unhealthy**
or **Unknown/intervention**. Deployed proves only the running artifact; it does
not prove that an application endpoint serves traffic. Healthy means Docker's
own healthcheck passed; a healthcheck still starting at the bounded deadline is
Unknown, not Unhealthy. Longer healthcheck intervals or start periods are not
waited out beyond that bounded budget and likewise produce Unknown. A failure
after `.env` publication does not restore the file silently: the new digest
remains desired state, the service can show
**Recreate pending**, and the operator reconciles with the normal Docker CLI.
Nothing is replayed, resumed or rolled back automatically after a crash.

Rollback is not a separate reverse operation: while the service still has its
one running container, open **Deploy image…**, copy the protected recovery
digest shown there into the requested digest field, and confirm. That both
restores the digest as desired state in `.env` and recreates the service. If
the registry no longer serves that digest, the operation may still use the
exact protected image already present locally; it never falls back to another
artifact, a mutable tag or an unverified image ID.

If that container has already exited, the browser operation is deliberately
unavailable. Recover it explicitly from the Compose CLI instead: read
`recoveryDigest` in
`<stacksRoot>/.compose-panel/digest-deploy/<stack>/<service>.json`, restore the
declared digest variable to that value in `.env` (without letting an editor
rewrite unrelated bytes), verify the Compose project name and file context,
then recreate only that service, for example:

```sh
docker compose -p <project> --env-file .env -f compose.yaml \
  up -d --no-deps --no-build --pull never <service>
```

If you only want to repair desired state without recreating, edit `.env`
deliberately in the stack editor instead; the service then remains **Recreate
pending** until an explicit Up or a later digest deployment. Failed attempts
do not replace the last verified recovery point. The panel-owned record is
only evidence and protection metadata; hosted applications do not depend on
it. CI-triggered digest deployment, zero-downtime rollout and multi-service
promotion are not implemented.

The panel runs real Docker commands for state, validation, operations and log follows. On Windows, developing HTML and pure logic is possible without Docker. Process, signal and Docker tests must pass on Linux (CI).

## Safety of future commands
Add new operations to the `ComposeProvider` (`src/compose-provider.ts`), not to controllers. The Docker provider builds calls with `Bun.spawn(["docker", "compose", ...], { cwd, stdout: "pipe", stderr: "pipe", stdin: "ignore" })`. Do not use a shell. Consume both streams even if no SSE is connected. Set timeouts and output caps. Preserve the argument order, the project directory, any Compose files and env sources.

Reads that can replace a long-running subscription belong on the boundary too. `readLogs` (one-shot `compose logs --tail N --timestamps --no-color`, bounded by the runner timeout and output cap) is the counterpart to `followLogs`: it serves the history snapshot the stack page loads on open, while `LogManager` keeps owning only the SSE follow.

## YAML validation
Use `docker compose config --quiet` with the effective project and explicit input files. This is not a dry-run of `up`. Test that build and volume paths stay the same between the validated draft and the saved version. Do not log `config --environment` or an interpolated YAML containing secrets.

## Before switching over from another panel
Coming from Dockge: follow [migrating-from-dockge.md](migrating-from-dockge.md). In general:
- Back up the stacks directories and the other panel's data volume (rollback).
- Keep exactly the same absolute paths mounted for the stacks.
- Stop **concurrent administration operations** between the two panels. Do not run both in write mode at the same time.
- Validate the Compose plugin, socket access, restoration and rollback on a test machine.
- After the switch-over, Docker stays autonomous; no stack should be restarted just because the panel restarts.

## Diagnostics
An `unknown` means a command failed or the project identity could not be established, not that the stack is stopped. An operation interrupted by a crash may have partially acted on Docker; re-read the state before retrying.

If a command is stopped at its time limit, the panel reports an **unknown** outcome and does not claim the work stopped. When the process exit could not be confirmed, the stack's lock is kept on purpose: no new action, save or deployment starts for that stack until the panel restarts. This guard is in memory only (it is not persisted), so a panel restart releases it. Inspect the stack on the host (for example with `docker compose ps` and the panel's own logs) before restarting the panel and retrying.

## Technical references
- [Bun.spawn — official documentation](https://bun.com/docs/runtime/child-process)
- [Bun HTTP server, SSE, timeout](https://bun.com/docs/runtime/http/server)
- [Docker Compose, project options and files](https://docs.docker.com/reference/cli/docker/compose/)
- [Docker Compose config](https://docs.docker.com/reference/cli/docker/compose/config/)
## Deployment metadata

The stack detail page reads the actual image ID of every container, including
stopped containers, pinned images and local builds. OCI labels
`org.opencontainers.image.version`, `.revision` and `.source` describe that
image. Repository digests are shown in full when Docker has them; the image ID
is separate and is not a registry manifest digest. Replicas may differ.

Declare optional metadata under each service's `labels` using the generic
`stack.*` convention:

```yaml
services:
  app:
    image: registry.example.com/app:stable
    labels:
      stack.environment: staging
      stack.version: "${APP_VERSION}"
      stack.revision: "${APP_COMMIT}"
      stack.branch: main
      stack.build: "428"
      stack.build.url: https://ci.example.com/builds/428
      stack.source: https://git.example.com/app
      stack.url: https://staging.example.com
      stack.managed-by: Example CI
```

Only these nine labels are read. Resolved values are displayed as **declared
Compose metadata**, separately from the deployed image: editing a file does not
change a running container. When all declaring services agree,
`stack.managed-by` adds a **Managed by** badge and a warning in Actions that an
external deployment may overwrite changes made from the panel; it never blocks
an action ([ADR 0025](adr/0025-declared-deployment-owner.md)). Put no secrets in these labels. Links allow HTTP(S)
only and do not prove reachability. No URL is fetched by the panel.

`bun run preview` includes a simulated `release` stack: open it, try **Pull**
and then **Up**. The deployed version stays at 2.4.0 until Up changes it to
2.5.0; declared metadata stays as written in the file. All preview metadata and
links are fictional. See [ADR 0023](adr/0023-deployment-metadata.md) for the
isolated Linux test and manual verification procedure.

## Application actions

A stack can offer non-interactive maintenance actions (clear a cache, apply
migrations, run a health check) through the **App actions** page. Two files
declare them, and the split is deliberate:

- The Compose file says **where** to run, through an `x-compose-panel` extension
  that Compose ignores at deploy time:

  ```yaml
  x-compose-panel:
    toolbox:
      sources:
        - id: backend
          service: app
          runner: composer
          workdir: /app
          user: www-data
  ```

  `service` and `runner` (`composer`, `npm`, `bun` or `exec`) are required;
  `workdir` and `user` are optional and otherwise use the container's own
  defaults. A `workdir` must be an absolute path inside the container. An `exec`
  source also names its `manifest` (`composer.json` or `package.json`).

- The project manifest says **what** may run, only through declared actions:

  ```json
  {
    "scripts": { "cache:clear": "php bin/console cache:clear" },
    "extra": {
      "compose-panel": {
        "version": 1,
        "actions": { "cache:clear": { "label": "Clear the cache", "timeout": 120 } }
      }
    }
  }
  ```

  For `package.json`, use a root `"compose-panel"` property instead of
  `extra`. Only the listed actions are exposed; every key must name an existing
  entry of `scripts`. The panel launches the runner (`composer run-script`,
  `npm run`, `bun run`), never the extracted command, so `pre`/`post` hooks keep
  working.

- With the `exec` runner, the image needs no package manager: each action
  declares its own fixed `command`, run as is without the panel adding a shell,
  and needs no `scripts` entry ([ADR 0036](adr/0036-exec-runner.md)):

  ```yaml
  x-compose-panel:
    toolbox:
      sources:
        - id: app
          service: web
          runner: exec
          manifest: composer.json
  ```

  ```json
  {
    "extra": {
      "compose-panel": {
        "version": 1,
        "actions": {
          "world:reset": {
            "label": "Reset the demo world",
            "confirmation": "Erase this environment's data and reseed it?",
            "command": ["php", "bin/console", "app:world:reset", "--no-interaction"]
          }
        }
      }
    }
  }
  ```

  A `command` is a list of 1-16 non-empty strings whose first item is not an
  option. One style per source: a script runner refuses an action that declares
  a `command`, and `exec` refuses an action without one.

  The manifest is trusted executable code. A command can explicitly invoke an
  interpreter, including `sh -c`; the panel does not prohibit this or inspect
  the program's behavior. No command or argument comes from the browser.

The panel reads the manifest from the running container, launches the action
with a fixed argument array (no shell, no TTY, no free arguments) under the
per-stack lock, and streams the bounded output like any other operation. The
service must be running, with exactly one container; a stopped service or a
service with several replicas is unavailable. If the manifest changes between
loading the page and clicking, the run is refused and asks you to reload.

The manifest is trusted code, like the Compose file: a deployment can change an
action's behavior. The tool's timeout is honest — a run stopped at the limit is
reported as an unknown outcome, and the panel cannot guarantee that the work
inside the container stopped. The image must provide the runner (or, under
`exec`, the command's program) on its `PATH`; the panel never installs Composer,
npm or Bun.

Composer applies its own `config.process-timeout` (300 s by default) to a
script, so a larger `timeout` in the manifest has no effect until that setting is
raised. The panel passes `--no-interaction`, so a prompt such as "Continue as
root?" never blocks the action. See
[ADR 0026](adr/0026-application-toolbox.md).


## Advanced service commands

A running single-container service shows **Execute command…** in the Services
table by default; set `COMPOSE_PANEL_COMMAND_EXEC_ENABLED=false` to remove the
feature. This is an operational escape hatch for application-specific
maintenance, not a terminal and not a replacement for declared App actions.

Enter one non-interactive command per line, for example:

```text
php bin/console cache:clear
php bin/console app:message "Hello world"
```

Whitespace separates arguments. Use single or double quotes around arguments
containing spaces or shell metacharacters; a backslash escapes the next
character outside single quotes. The panel parses each line into an argument
array and runs it with `docker exec` in the verified container. It never passes
the textarea to a host shell. Unquoted pipes, redirection, `&&`/`||`, command
separators, variables, command substitution, globbing and background operators
are rejected rather than interpreted. Multiline scripts, interactive input,
replicas, a custom user and a custom working directory are outside this first
implementation.

Commands run in order and always stop at the first failure or unknown outcome.
Each line is shown as pending, running, succeeded, failed, unknown or skipped.
The operation keeps running if you close the browser, but it is never replayed
after a panel crash. The ephemeral operation stream can include the full
arguments and anything printed by the commands; it is not a secret boundary.
A timeout is unknown because the work inside the container may continue;
inspect the container before retrying.

When command history is available (the default), the form shows an unchecked
**Remember commands** choice for each execution. Set
`COMPOSE_PANEL_COMMAND_HISTORY_ENABLED=false` to disable the feature.
Remembered arguments are stored in plain text under
`<stacksRoot>/.compose-panel/commands/history.json`; output is never stored.
Do not put passwords, tokens or other secrets in command arguments. Entries can
be recalled into the editor, copied, deleted individually or cleared globally
after an explicit confirmation. Recall never executes by itself, and the target
container is verified fresh on every execution. A row left running by a restart
is shown as interrupted/unknown and
is never resumed.

The activity log records the actor, stack, service, command count and outcome,
not arbitrary command arguments or output. Deleting history does not delete
that audit record. See [ADR 0071](adr/0071-service-command-sequences.md).

## Service rollout

A service that declares `panel.rollout.enabled: "true"` gets a **Rollout** link
in the Services table (and a readiness page under **Rollout**). The panel starts a second instance
without recreating the first, waits for it to become healthy, optionally drains
the old one, then stops and removes only the old container. See
[ADR 0035](adr/0035-optional-service-rollout.md) and the operator guide in
[deployment.md](deployment.md#optional-service-rollout).

Reconciliation after a failed or interrupted rollout is manual:

- Inspect with `docker compose -p <project> -f <file> ps -a` and
  `docker inspect`. The activity log records the outcome; the operation output
  names the phase that failed.
- Before the first drain attempt, the panel removes a candidate only when it can
  prove the container was created by that operation. If the identity is
  ambiguous, it removes nothing.
- After the first drain attempt, the panel never removes automatically. If the
  old container was marked but not stopped, the marker is still present; remove
  it yourself only after deciding whether to finish or roll back. The panel does
  not remove it.
- Identify the old and candidate containers by full ID and inspect their images,
  health and logs before choosing which to keep. Do not infer their roles from
  a container name or number. Before restoring a drained instance, verify that
  its release remains compatible with the current schema and shared state.
- After reconciliation, verify the proxy routes to the intended instance and
  exactly one container remains for the service, running and healthy. Include
  stopped containers in the count: a leftover stopped container also blocks
  rollout.
- If the candidate is unhealthy, inspect its logs. A normal `Up` recreates the
  service with downtime; the panel never switches back automatically.
- Do not run a panel action while reconciling with the CLI.

Rollout currently has a browser workflow, with session, Origin and CSRF guards;
there is no supported CI token or non-browser rollout API. Do not automate a
retry after a disconnected observer, client timeout or panel crash: observation
ending does not stop an operation, and a crash can leave its outcome unknown.
Inspect Docker state before deciding on another attempt.

The integration test is opt-in on a disposable lab daemon and uses a real proxy;
it is not part of unattended CI.
