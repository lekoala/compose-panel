import { hostname } from "node:os";
import { createApp, type App } from "./app.ts";
import { createComposeProvider, type ComposeCapabilities } from "./compose-provider.ts";
import type { AppConfig } from "./config.ts";
import { createDockerRunner, type DockerRunner } from "./docker.ts";
import { resolveRoot } from "./stacks.ts";

/**
 * Production wiring of the panel, shared by `src/server.ts` and its tests.
 * Every Docker boundary (Compose provider, container inspector, self-update,
 * application action runner) gets the same real runner: `createApp` falls back
 * to an unavailable runner for anything not given, which once made Docker look
 * unreachable outside Compose calls.
 */
export async function bootstrap(
    config: AppConfig,
    options: { createRunner?: (settings: { dockerPath: string; timeoutMs: number; maxBytes: number }) => DockerRunner } = {},
): Promise<{ app: App; stacksRoot: string; capabilities: ComposeCapabilities }> {
    const stacksRoot = await resolveRoot(config.stacksDir);
    const runner = (options.createRunner ?? createDockerRunner)({
        dockerPath: config.dockerPath,
        timeoutMs: config.dockerTimeoutMs,
        maxBytes: config.dockerMaxBytes,
    });
    const provider = createComposeProvider({ runner, engine: config.composeEngine, dockerPath: config.dockerPath });
    const capabilities = await provider.detect();
    // Without an explicit operator name, fall back to the machine host name so
    // several open panels can be told apart. With the supported host-network
    // deployment the container sees the Docker host's name, not its own ID.
    const instanceName = config.instanceName || hostname().trim();
    const app = createApp({ config: { ...config, instanceName }, stacksRoot, provider, runner });
    return { app, stacksRoot, capabilities };
}
