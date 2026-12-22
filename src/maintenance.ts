import { parseHumanBytes } from "./insights.ts";

/**
 * Docker storage maintenance: the fixed build-cache prune and the shared
 * listing/pure helpers (ADR 0040, amended by ADR 0064).
 *
 * The browser only ever names the build-cache scope. Images are no longer
 * removed by an opaque `image prune`: `image-storage.ts` classifies each local
 * image and the operator selects explicit Docker IDs, revalidated at removal
 * time. Volumes are never pruned in bulk (exact unused local volume removal
 * is the separate reviewed flow of ADR 0068), and `docker system prune` is
 * deliberately not offered because it would also remove stopped containers
 * and networks.
 */
export const MAINTENANCE_SCOPES = ["build-cache"] as const;
export type MaintenanceScope = (typeof MAINTENANCE_SCOPES)[number];

/** One week. Applies to the build cache and to the image age floor. */
export const MAINTENANCE_MIN_AGE_HOURS = 168;
export const MAINTENANCE_MIN_AGE_FILTER = `until=${MAINTENANCE_MIN_AGE_HOURS}h`;

export function isMaintenanceScope(value: string): value is MaintenanceScope {
    return (MAINTENANCE_SCOPES as readonly string[]).includes(value);
}

/**
 * Exact Docker argument array. `build-cache` uses `docker builder prune`;
 * without the buildx plugin the CLI falls back to the legacy builder, which
 * accepts the same `--filter until=` option. Buildx-specific builders and
 * BuildKit garbage collection are not covered by this command.
 */
export function maintenanceArgv(scope: MaintenanceScope): string[] {
    switch (scope) {
        case "build-cache":
            return ["builder", "prune", "-f", "--filter", MAINTENANCE_MIN_AGE_FILTER];
    }
}

export function parseReclaimedBytes(stdout: string): number | null {
    const match = /^\s*Total reclaimed space:\s*(.+?)\s*$/im.exec(stdout);
    if (!match) return null;
    // Docker prints decimal units (kB, MB, GB); the shared parser knows them,
    // and returns null for an unknown value instead of guessing.
    return parseHumanBytes(match[1]!);
}

/**
 * Read-only listing used by the build-cache estimate and the image
 * classification. One fixed read, `docker system df -v`, gives every image and
 * build cache record with its age, references and size; nothing is removed or
 * simulated.
 */
export const MAINTENANCE_PREVIEW_ARGV = ["system", "df", "-v", "--format", "{{json .}}"];

export interface ScopeEstimate {
    count: number;
    /** Sum of Docker's rounded sizes, or null when a size cannot be read. */
    bytes: number | null;
}

const MIN_AGE_MS = MAINTENANCE_MIN_AGE_HOURS * 3600 * 1000;

/** Docker prints "2026-12-08 23:05:19 +0100 CET" or "… 15:35:39.198698253 +0000 UTC". */
export function parseDockerTime(value: string): number | null {
    const match = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})(\.\d+)? ([+-]\d{2})(\d{2})\b/.exec(value.trim());
    if (!match) return null;
    const fraction = match[3] ? match[3].slice(0, 4) : "";
    const time = Date.parse(`${match[1]}T${match[2]}${fraction}${match[4]}:${match[5]}`);
    return Number.isNaN(time) ? null : time;
}

/** Exposed for the image classifier's age floor. */
export const MAINTENANCE_MIN_AGE_MS = MIN_AGE_MS;
