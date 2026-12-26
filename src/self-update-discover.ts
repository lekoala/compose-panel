import type { DockerRunner } from "./docker.ts";
import { parseSelfInspect } from "./self-update.ts";
import { UpdaterArgsError } from "./self-update-run.ts";

const PANEL_CONTAINER_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;

/**
 * Expand `--discover-panel <name>` into the explicit identity arguments the
 * strict updater parser requires. Only host-initiated migration uses this:
 * Docker's own container labels provide the identity, never operator input.
 */
export async function discoverPanelArgv(argv: string[], runner: DockerRunner): Promise<string[]> {
    const index = argv.indexOf("--discover-panel");
    if (index === -1) return argv;
    const name = argv[index + 1] ?? "";
    if (!PANEL_CONTAINER_NAME.test(name)) throw new UpdaterArgsError("Invalid --discover-panel.");
    const explicit = [...argv.slice(0, index), ...argv.slice(index + 2)];
    const inspected = await runner(["container", "inspect", "--", name]);
    if (inspected.code !== 0 || inspected.timedOut) throw new UpdaterArgsError(`Docker could not describe panel container ${name}.`);
    let id: string;
    try {
        const row = (JSON.parse(inspected.stdout) as { Id?: unknown }[])[0];
        id = typeof row?.Id === "string" ? row.Id : "";
    } catch {
        id = "";
    }
    const support = parseSelfInspect(inspected.stdout, id);
    if (support.kind !== "ready") throw new UpdaterArgsError(support.reason);
    const identity = support.identity;
    const args = [
        "--panel-container",
        identity.containerId,
        "--image-ref",
        identity.imageRef,
        "--previous-image",
        identity.imageId,
        "--project",
        identity.project,
        "--service",
        identity.service,
        "--working-dir",
        identity.workingDir,
        ...explicit,
    ];
    for (const file of identity.composeFiles) args.push("--compose-file", file);
    for (const file of identity.envFiles) args.push("--env-file", file);
    return args;
}
