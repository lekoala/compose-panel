import { realpath } from "node:fs/promises";
import { join } from "node:path";
import { hashContent, readFileSafe, writeFileAtomic, type SafeFile } from "./fs-safe.ts";
import { MigrationConfigError, migrateComposeImageSource, migrationBackupPath } from "./self-update-migration.ts";
import type { DockerRunner } from "./docker.ts";
import type { ComposeProjectFiles, ComposeProvider } from "./compose-provider.ts";
import {
    UPDATER_EXIT,
    isImageId,
    isInside,
    isProjectName,
    isSafePath,
    isServiceName,
    isTagReference,
    imageRepository,
    isRepoDigest,
    isUpdaterContainerId,
    OFFICIAL_IMAGE,
    ROLLBACK_TAG,
    rollbackCommands,
    migrationRollbackCommands,
    recoveryCommands,
} from "./self-update.ts";

/**
 * The updater half of ADR 0018: runs inside the one-shot updater container
 * (`src/scripts/self-update.ts`), never inside the panel. It re-verifies
 * everything the panel decided, recreates the panel service from the local
 * image, then waits for the new container before reporting success.
 */

export interface UpdaterArgs {
    panelContainer: string;
    imageRef: string;
    targetImage: string;
    /** `repository@sha256:…` the release published; must be in the target's RepoDigests. */
    expectedDigest: string;
    /** Image the panel ran before the update, kept as `ROLLBACK_TAG`. */
    previousImage: string;
    project: string;
    service: string;
    workingDir: string;
    composeFiles: string[];
    envFiles: string[];
    /** Controlled migration of a local-build deployment to the official image. */
    migrateToOfficial: boolean;
    /** Official mutable tag written to the Compose file during migration. */
    targetReference: string | null;
}

export class UpdaterArgsError extends Error {}

const SINGLE = [
    "--panel-container",
    "--image-ref",
    "--target-image",
    "--expected-digest",
    "--previous-image",
    "--project",
    "--service",
    "--working-dir",
    "--migrate-to-official",
    "--target-reference",
] as const;

/** Strict argv parsing: every value validated, unknown or repeated flags refused. */
export function parseUpdaterArgs(argv: string[]): UpdaterArgs {
    const single = new Map<string, string>();
    const composeFiles: string[] = [];
    const envFiles: string[] = [];
    for (let index = 0; index < argv.length; index += 2) {
        const flag = argv[index]!;
        const value = argv[index + 1];
        if (value === undefined) throw new UpdaterArgsError(`Missing value for ${flag}.`);
        if (flag === "--compose-file") composeFiles.push(value);
        else if (flag === "--env-file") envFiles.push(value);
        else if ((SINGLE as readonly string[]).includes(flag) && !single.has(flag)) single.set(flag, value);
        else throw new UpdaterArgsError(`Unexpected argument ${flag}.`);
    }
    const get = (flag: (typeof SINGLE)[number]): string => {
        const value = single.get(flag);
        if (value === undefined) throw new UpdaterArgsError(`Missing ${flag}.`);
        return value;
    };
    const args: UpdaterArgs = {
        panelContainer: get("--panel-container"),
        imageRef: get("--image-ref"),
        targetImage: get("--target-image"),
        expectedDigest: get("--expected-digest"),
        previousImage: get("--previous-image"),
        project: get("--project"),
        service: get("--service"),
        workingDir: get("--working-dir"),
        composeFiles,
        envFiles,
        migrateToOfficial: single.get("--migrate-to-official") === "yes",
        targetReference: single.get("--target-reference") ?? null,
    };
    if (!isUpdaterContainerId(args.panelContainer)) throw new UpdaterArgsError("Invalid --panel-container.");
    if (!isTagReference(args.imageRef)) throw new UpdaterArgsError("Invalid --image-ref.");
    if (!isImageId(args.targetImage)) throw new UpdaterArgsError("Invalid --target-image.");
    if (single.has("--migrate-to-official") && single.get("--migrate-to-official") !== "yes") {
        throw new UpdaterArgsError("Invalid --migrate-to-official.");
    }
    if (args.migrateToOfficial) {
        if (
            args.targetReference === null ||
            !isTagReference(args.targetReference) ||
            imageRepository(args.targetReference) !== OFFICIAL_IMAGE ||
            imageRepository(args.expectedDigest) !== OFFICIAL_IMAGE
        ) {
            throw new UpdaterArgsError("Invalid --target-reference or --expected-digest.");
        }
        if (composeFiles.length !== 1) throw new UpdaterArgsError("Migration requires exactly one --compose-file.");
    } else if (!isRepoDigest(args.expectedDigest) || imageRepository(args.expectedDigest) !== imageRepository(args.imageRef)) {
        throw new UpdaterArgsError("Invalid --expected-digest.");
    }
    if (!args.migrateToOfficial && args.targetReference !== null) throw new UpdaterArgsError("Unexpected --target-reference.");
    if (!isRepoDigest(args.expectedDigest)) throw new UpdaterArgsError("Invalid --expected-digest.");
    if (!isImageId(args.previousImage)) throw new UpdaterArgsError("Invalid --previous-image.");
    if (!isProjectName(args.project)) throw new UpdaterArgsError("Invalid --project.");
    if (!isServiceName(args.service)) throw new UpdaterArgsError("Invalid --service.");
    if (!isSafePath(args.workingDir)) throw new UpdaterArgsError("Invalid --working-dir.");
    if (composeFiles.length === 0) throw new UpdaterArgsError("Missing --compose-file.");
    for (const file of [...composeFiles, ...envFiles]) {
        if (!isSafePath(file) || !isInside(args.workingDir, file)) throw new UpdaterArgsError(`Invalid file ${file}.`);
    }
    return args;
}

/**
 * Environment of the updater's Docker and Compose calls: `PATH`, `HOME` and,
 * when set, `DOCKER_HOST` (which daemon to talk to; unset in the updater
 * container, which uses the mounted socket). The updater runs in the panel
 * image, whose `ENV` (`STACKS_DIR`, `PORT`, …) would otherwise take
 * precedence over `--env-file` during interpolation and silently change the
 * recreated deployment.
 */
export function updaterEnvironment(env: Record<string, string | undefined>): Record<string, string> {
    const kept: Record<string, string> = {};
    for (const key of ["PATH", "HOME", "DOCKER_HOST"]) {
        const value = env[key];
        if (value !== undefined) kept[key] = value;
    }
    return kept;
}

export interface UpdaterDeps {
    runner: DockerRunner;
    provider: ComposeProvider;
    /** One line of progress for the administrator (container logs). */
    log: (line: string) => void;
    /** Raw Compose output, forwarded as it arrives. */
    write: (chunk: string) => void;
    fileExists: (path: string) => Promise<boolean>;
    sleep: (ms: number) => Promise<void>;
    now: () => number;
    /** Bound for `compose up`. */
    upTimeoutMs?: number;
    /** Bound for the new container to become healthy (or stay up). */
    readyTimeoutMs?: number;
    /** Without a health check, how long the new container must keep running. */
    stableMs?: number;
    pollMs?: number;
}

interface ContainerState {
    id: string;
    image: string;
    status: string;
    health: string | null;
    startedAt: string;
    version: string | null;
}

function asRecord(value: unknown): Record<string, unknown> {
    return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}

function parseContainer(stdout: string): ContainerState | null {
    try {
        const parsed: unknown = JSON.parse(stdout);
        if (!Array.isArray(parsed)) return null;
        const row = asRecord(parsed[0]);
        if (typeof row.Id !== "string" || typeof row.Image !== "string") return null;
        const state = asRecord(row.State);
        const health = asRecord(state.Health);
        const config = asRecord(row.Config);
        const labels = asRecord(config.Labels);
        const version = labels["org.opencontainers.image.version"];
        return {
            id: row.Id,
            image: row.Image,
            status: typeof state.Status === "string" ? state.Status : "",
            health: typeof health.Status === "string" ? health.Status : null,
            startedAt: typeof state.StartedAt === "string" ? state.StartedAt : "",
            version: typeof version === "string" && version.length <= 64 ? version : null,
        };
    } catch {
        return null;
    }
}

const COMPOSE_FILE_MAX_BYTES = 256 * 1024;

interface MigrationWrite {
    file: SafeFile;
    transformed: string;
    backupPath: string;
}

/** A pre-existing backup is reusable only when it is the exact pre-migration file. */
async function validateMigrationBackup(file: SafeFile, backupPath: string): Promise<void> {
    const existing = await readFileSafe(backupPath, COMPOSE_FILE_MAX_BYTES);
    if (existing && existing.hash !== file.hash) {
        throw new MigrationConfigError(`The migration backup already exists with different content: ${backupPath}`);
    }
}

/** Preserve the exact pre-migration file next to it; an identical backup can be reused after a restored attempt. */
async function writeMigrationBackup(file: SafeFile, backupPath: string): Promise<void> {
    const existing = await readFileSafe(backupPath, COMPOSE_FILE_MAX_BYTES);
    if (existing) {
        if (existing.hash === file.hash) return;
        throw new MigrationConfigError(`The migration backup already exists with different content: ${backupPath}`);
    }
    await writeFileAtomic(backupPath, file.source, file);
}

/** Restore only when the file still contains exactly what this updater wrote. */
async function restoreMigrationConfig(write: MigrationWrite): Promise<boolean> {
    try {
        const current = await readFileSafe(write.file.path, COMPOSE_FILE_MAX_BYTES);
        if (!current || current.hash !== hashContent(write.transformed)) return false;
        await writeFileAtomic(write.file.path, write.file.source, write.file);
        return true;
    } catch {
        return false;
    }
}

/** Validate the rewrite and backup before the updater changes either Docker or the deployment file. */
async function prepareMigrationWrite(args: UpdaterArgs, targetReference: string): Promise<MigrationWrite> {
    if (args.composeFiles.length !== 1) throw new MigrationConfigError("Migration supports exactly one Compose file.");
    const path = args.composeFiles[0]!;
    const canonical = await realpath(path).catch(() => null);
    if (canonical !== null && canonical !== path)
        throw new MigrationConfigError("The Compose file path contains a symbolic link, which migration does not rewrite.");
    const file = await readFileSafe(path, COMPOSE_FILE_MAX_BYTES);
    if (!file) throw new MigrationConfigError("The Compose file of the panel deployment is missing.");
    const transformed = migrateComposeImageSource(file.source, args.service, args.imageRef, targetReference);
    if (transformed === file.source) throw new MigrationConfigError("The Compose file rewrite would not change the image source.");
    if (Buffer.byteLength(transformed, "utf8") > COMPOSE_FILE_MAX_BYTES) {
        throw new MigrationConfigError("The migrated Compose file would exceed the panel's file size limit.");
    }
    const backupPath = migrationBackupPath(path);
    if (!isSafePath(backupPath) || !isInside(args.workingDir, backupPath)) {
        throw new MigrationConfigError("The migration backup path is not inside the deployment directory.");
    }
    await validateMigrationBackup(file, backupPath);
    return { file, transformed, backupPath };
}

/** Write the validated backup and compose file, then let Compose prove the effective image source. */
async function writeMigrationConfig(write: MigrationWrite): Promise<void> {
    const unchanged = async (): Promise<void> => {
        const current = await readFileSafe(write.file.path, COMPOSE_FILE_MAX_BYTES);
        if (!current || current.hash !== write.file.hash) {
            throw new MigrationConfigError("The Compose file changed while the migration was being prepared, so it was not overwritten.");
        }
    };
    await unchanged();
    await writeMigrationBackup(write.file, write.backupPath);
    await unchanged();
    await writeFileAtomic(write.file.path, write.transformed, write.file);
}

/** Tag and inspect the rollback image before any migration write, so the tag cannot still name an older operation. */
async function prepareRollbackImage(args: UpdaterArgs, runner: DockerRunner): Promise<string | null> {
    const kept = await runner(["image", "tag", "--", args.previousImage, ROLLBACK_TAG]);
    if (kept.code !== 0 || kept.timedOut) {
        return `Docker could not tag the previous image as ${ROLLBACK_TAG}, so a rollback would not be protected.`;
    }
    const inspected = await runner(["image", "inspect", "--", ROLLBACK_TAG]);
    if (inspected.code !== 0 || inspected.timedOut || inspected.truncated)
        return `Docker could not verify ${ROLLBACK_TAG} after tagging it.`;
    try {
        const row = (JSON.parse(inspected.stdout) as { Id?: unknown }[])[0];
        if (row?.Id === args.previousImage) return null;
    } catch {
        // Verified below as a mismatch; the exact identity is never guessed.
    }
    return `${ROLLBACK_TAG} does not identify the exact previous image ${args.previousImage}.`;
}

/**
 * Run the update. Returns the process exit code: `refused` when nothing was
 * changed, `failed` once the recreate was attempted, `updated` on success.
 */
export async function runSelfUpdate(args: UpdaterArgs, deps: UpdaterDeps): Promise<number> {
    const { runner, provider, log } = deps;
    const refuse = (reason: string): number => {
        log(`Refused: ${reason} Nothing was changed.`);
        return UPDATER_EXIT.refused;
    };
    const migrationBackup = args.migrateToOfficial && args.composeFiles.length === 1 ? migrationBackupPath(args.composeFiles[0]!) : null;
    const rollback = (): void => {
        log(`Roll back to the exact previous image (${args.previousImage}, kept as ${ROLLBACK_TAG}) from the host:`);
        const lines = migrationBackup
            ? migrationRollbackCommands(args, migrationBackup, args.previousImage)
            : rollbackCommands(args, args.previousImage);
        for (const line of lines) log(`  ${line}`);
    };
    const fail = (reason: string): number => {
        log(`Failed: ${reason}`);
        log("Redo the update from the host:");
        const retryTarget = args.migrateToOfficial && args.targetReference ? { ...args, imageRef: args.targetReference } : args;
        for (const line of recoveryCommands(retryTarget)) log(`  ${line}`);
        rollback();
        return UPDATER_EXIT.failed;
    };
    let migrationWrite: MigrationWrite | null = null;
    const failBeforeRecreate = async (reason: string): Promise<number> => {
        if (!migrationWrite) return refuse(reason);
        if (await restoreMigrationConfig(migrationWrite)) {
            log(`Refused: ${reason} The original Compose configuration was restored; nothing was changed.`);
            return UPDATER_EXIT.refused;
        }
        log(`Failed: ${reason} The original Compose configuration could not be restored automatically.`);
        rollback();
        return UPDATER_EXIT.failed;
    };
    const files: ComposeProjectFiles = {
        project: args.project,
        cwd: args.workingDir,
        composeFiles: args.composeFiles,
        envFiles: args.envFiles,
    };

    log(`${args.migrateToOfficial ? "Migrating" : "Updating"} Compose project ${args.project}, service ${args.service}.`);
    log(`Previous image: ${args.previousImage}`);
    log(`Target image:   ${args.targetImage} (${args.expectedDigest})`);

    // 1. The tag must still resolve locally to the approved image, and that
    //    image must carry the digest its release published.
    const targetReference = args.migrateToOfficial ? args.targetReference : args.imageRef;
    if (!targetReference) return refuse("The migration has no official target reference.");
    const tag = await runner(["image", "inspect", "--", targetReference]);
    let tagged: { Id?: unknown; RepoDigests?: unknown } | null;
    try {
        tagged = tag.code === 0 ? ((JSON.parse(tag.stdout) as { Id?: unknown; RepoDigests?: unknown }[])[0] ?? null) : null;
    } catch {
        tagged = null;
    }
    if (tagged?.Id !== args.targetImage)
        return refuse(`${targetReference} no longer points to the approved image. Check for updates again.`);
    const digests = Array.isArray(tagged.RepoDigests) ? tagged.RepoDigests : [];
    if (!digests.includes(args.expectedDigest))
        return refuse(`The approved image does not carry the release digest ${args.expectedDigest}.`);

    // 2. Interpolation must be explicit: an unrecorded .env would be read implicitly.
    if (args.envFiles.length === 0 && (await deps.fileExists(join(args.workingDir, ".env")))) {
        return refuse(`${args.workingDir}/.env exists but Docker did not record it for this deployment.`);
    }

    // 3. The deployment files must still resolve the service to the same tag.
    const details = await provider.serviceImageDetails({ ...files, service: args.service });
    if (details === null) return refuse("docker compose config failed for the panel deployment.");
    if (details.image !== args.imageRef)
        return refuse(
            `The Compose file now sets image ${details.image} for ${args.service}, not ${args.imageRef}. Apply that change from the host.`,
        );
    if (args.migrateToOfficial && !details.build)
        return refuse(`The ${args.service} service does not build locally, so there is no local deployment to migrate.`);

    // 4. Validate the migration rewrite before Docker state changes. Writing it
    //    is deferred until the rollback image has been prepared and verified.
    let preparedMigration: MigrationWrite | null = null;
    if (args.migrateToOfficial) {
        try {
            preparedMigration = await prepareMigrationWrite(args, targetReference);
        } catch (error) {
            return refuse(error instanceof Error ? error.message : "The Compose file could not be migrated.");
        }
    }

    // 5. Keep the exact previous image reachable for a rollback. A stale tag is
    //    overwritten, then inspected against the immutable previous image ID
    //    before any Compose file is modified.
    const rollbackProblem = await prepareRollbackImage(args, runner);
    if (rollbackProblem) return refuse(rollbackProblem);

    // 6. A migration rewrites exactly one Compose file, keeping the original
    //    next to it. Compose itself must then prove the service uses the
    //    official image and no longer builds locally.
    if (args.migrateToOfficial && preparedMigration) {
        try {
            await writeMigrationConfig(preparedMigration);
            migrationWrite = preparedMigration;
        } catch (error) {
            return refuse(error instanceof Error ? error.message : "The Compose file could not be migrated.");
        }
        log(`Migration backup: ${migrationWrite.backupPath}`);
        const migrated = await provider.serviceImageDetails({ ...files, service: args.service });
        if (migrated === null) return await failBeforeRecreate("docker compose config failed after the migration rewrite.");
        if (migrated.image !== targetReference || migrated.build) {
            return await failBeforeRecreate("docker compose config does not prove the official image source after the migration rewrite.");
        }
    }

    // 7. Recreate the panel service from the local image only.
    log("Recreating the panel container. The panel stops now.");
    const up = await provider.recreateService({
        ...files,
        service: args.service,
        force: args.migrateToOfficial,
        timeoutMs: deps.upTimeoutMs ?? 5 * 60 * 1000,
        onOutput: deps.write,
    });
    if (up.timedOut) return fail("docker compose up did not finish in time.");
    if (up.code !== 0) return fail(`docker compose up exited with code ${up.code}.`);

    // 7. Wait for the new container: a different one, on the target image,
    //    healthy (or still running when the image has no health check).
    const deadline = deps.now() + (deps.readyTimeoutMs ?? 3 * 60 * 1000);
    const stableMs = deps.stableMs ?? 10_000;
    let firstSeen: { startedAt: string; at: number } | null = null;
    while (deps.now() < deadline) {
        await deps.sleep(deps.pollMs ?? 2000);
        const listed = await runner([
            "container",
            "ls",
            "--all",
            "--no-trunc",
            "--quiet",
            "--filter",
            `label=com.docker.compose.project=${args.project}`,
            "--filter",
            `label=com.docker.compose.service=${args.service}`,
        ]);
        if (listed.code !== 0) continue;
        const ids = listed.stdout
            .split("\n")
            .map((line) => line.trim())
            .filter(Boolean);
        if (ids.length !== 1 || !isUpdaterContainerId(ids[0]!)) continue;
        if (ids[0] === args.panelContainer) return fail("Compose kept the previous panel container.");
        const inspected = await runner(["container", "inspect", "--", ids[0]!]);
        const state = inspected.code === 0 ? parseContainer(inspected.stdout) : null;
        if (!state) continue;
        if (state.image !== args.targetImage) return fail("The new panel container does not run the expected image.");
        if (state.status === "exited" || state.status === "dead") return fail(`The new panel container stopped (${state.status}).`);
        if (state.health === "unhealthy") return fail("The new panel container is unhealthy.");
        if (state.status !== "running") continue;
        let ready = state.health === "healthy";
        if (state.health === null) {
            // No health check: the same start must last `stableMs` (a restart
            // loop changes StartedAt and resets the clock).
            const seen: { startedAt: string; at: number } | null = firstSeen;
            if (seen && seen.startedAt === state.startedAt) ready = deps.now() - seen.at >= stableMs;
            else firstSeen = { startedAt: state.startedAt, at: deps.now() };
        }
        if (ready) {
            log(
                `${args.migrateToOfficial ? "Migrated" : "Updated"}${state.version ? ` to ${state.version}` : ""}. The new panel container is running.`,
            );
            rollback();
            return UPDATER_EXIT.updated;
        }
    }
    return fail("The new panel container did not become ready in time.");
}
