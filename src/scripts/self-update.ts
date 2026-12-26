// Entry point of the one-shot updater container (ADR 0018). Started by the
// panel with fixed, validated arguments; never run inside the panel itself.
// The host installer may instead ask it to discover the standard panel
// container through the mounted Docker socket (ADR 0069); Docker's own labels
// then provide exactly the same deployment identity.
import { createComposeProvider } from "../compose-provider.ts";
import { createDockerRunner } from "../docker.ts";
import { UPDATER_EXIT } from "../self-update.ts";
import { discoverPanelArgv } from "../self-update-discover.ts";
import { UpdaterArgsError, parseUpdaterArgs, runSelfUpdate, updaterEnvironment } from "../self-update-run.ts";

// Interpolation must match the deployment, not the image: no inherited ENV.
const runner = createDockerRunner({ timeoutMs: 30_000, maxBytes: 1024 * 1024, env: updaterEnvironment(process.env) });
let args: ReturnType<typeof parseUpdaterArgs>;
try {
    args = parseUpdaterArgs(await discoverPanelArgv(Bun.argv.slice(2), runner));
} catch (error) {
    console.error(`Refused: ${error instanceof UpdaterArgsError ? error.message : "invalid arguments."} Nothing was changed.`);
    process.exit(UPDATER_EXIT.refused);
}

const provider = createComposeProvider({ runner });
const stamp = () => new Date().toISOString().slice(0, 19).replace("T", " ");
let code: number;
try {
    code = await runSelfUpdate(args, {
        runner,
        provider,
        log: (line) => console.log(`${stamp()} ${line}`),
        write: (chunk) => process.stdout.write(chunk),
        fileExists: (path) => Bun.file(path).exists(),
        sleep: (ms) => Bun.sleep(ms),
        now: () => Date.now(),
    });
} catch (error) {
    console.error(`${stamp()} Failed: ${error instanceof Error ? error.message : "unexpected error"}`);
    code = UPDATER_EXIT.failed;
}
process.exit(code);
