import { parseHumanBytes } from "./insights.ts";

/**
 * Docker storage maintenance (ADR 0040): the pure part.
 *
 * The browser only ever names one of these three scopes. Every argument,
 * including the age floor, is fixed here: no filter, path or amount from a
 * request reaches the command line. Volumes are never pruned, and
 * `docker system prune` is deliberately not offered because it would also
 * remove stopped containers and networks.
 */
export const MAINTENANCE_SCOPES = ["build-cache", "dangling-images", "unused-images"] as const;
export type MaintenanceScope = (typeof MAINTENANCE_SCOPES)[number];

/** One week. Applies to the build cache and to every image scope. */
export const MAINTENANCE_MIN_AGE_HOURS = 168;
export const MAINTENANCE_MIN_AGE_FILTER = `until=${MAINTENANCE_MIN_AGE_HOURS}h`;

export function isMaintenanceScope(value: string): value is MaintenanceScope {
    return (MAINTENANCE_SCOPES as readonly string[]).includes(value);
}

/**
 * Exact Docker argument arrays. `build-cache` uses `docker builder prune`;
 * without the buildx plugin the CLI falls back to the legacy builder, which
 * accepts the same `--filter until=` option. Buildx-specific builders and
 * BuildKit garbage collection are not covered by this command.
 *
 * `unused-images` adds `-a`: it also removes tagged images that no container
 * (running or stopped) references, which is the case that reclaims images left
 * behind by repeated publishes. A stopped container still keeps its image.
 */
export function maintenanceArgv(scope: MaintenanceScope): string[] {
    switch (scope) {
        case "build-cache":
            return ["builder", "prune", "-f", "--filter", MAINTENANCE_MIN_AGE_FILTER];
        case "dangling-images":
            return ["image", "prune", "-f", "--filter", MAINTENANCE_MIN_AGE_FILTER];
        case "unused-images":
            return ["image", "prune", "-a", "-f", "--filter", MAINTENANCE_MIN_AGE_FILTER];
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
 * Read-only estimate of what each scope would remove (ADR 0040, amended). One
 * fixed read, `docker system df -v`, gives every image and build cache record
 * with its age, references and size; nothing is removed or simulated.
 */
export const MAINTENANCE_PREVIEW_ARGV = ["system", "df", "-v", "--format", "{{json .}}"];

/**
 * How the estimate relates to what the prune will free. Image sizes count only
 * the layers each image does not share, so removing several images that share
 * layers frees at least that much. Build cache records may be kept by BuildKit
 * rules the listing does not show, so they free at most that much.
 */
export type EstimateBound = "at-least" | "at-most";

export interface ScopeEstimate {
    count: number;
    /** null when Docker printed a size the panel cannot read. */
    bytes: number | null;
    bound: EstimateBound;
}

export type MaintenancePreview = Record<MaintenanceScope, ScopeEstimate>;

export class MaintenancePreviewParseError extends Error {
    constructor() {
        super("Docker returned an unexpected disk usage listing.");
        this.name = "MaintenancePreviewParseError";
    }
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

function record(value: unknown): Record<string, unknown> {
    if (typeof value !== "object" || value === null || Array.isArray(value)) throw new MaintenancePreviewParseError();
    return value as Record<string, unknown>;
}

function list(value: unknown): Record<string, unknown>[] {
    if (value === undefined || value === null) return [];
    if (!Array.isArray(value)) throw new MaintenancePreviewParseError();
    return value.map(record);
}

function text(value: unknown): string {
    return typeof value === "string" ? value : "";
}

/** Older than the age floor; an unreadable time is never counted. */
function old(value: unknown, now: number): boolean {
    const time = parseDockerTime(text(value));
    return time !== null && now - time >= MIN_AGE_MS;
}

function add(estimate: ScopeEstimate, size: unknown): void {
    estimate.count += 1;
    const bytes = parseHumanBytes(text(size));
    estimate.bytes = estimate.bytes === null || bytes === null ? null : estimate.bytes + bytes;
}

/**
 * Apply each prune's own rules to the listing: an image no container
 * references, created more than a week ago (dangling: untagged too); a build
 * cache record neither in use nor shared, last used more than a week ago.
 */
export function estimatePrune(stdout: string, now: number): MaintenancePreview {
    let parsed: unknown;
    try {
        parsed = JSON.parse(stdout.trim());
    } catch {
        throw new MaintenancePreviewParseError();
    }
    const listing = record(parsed);
    const preview: MaintenancePreview = {
        "build-cache": { count: 0, bytes: 0, bound: "at-most" },
        "dangling-images": { count: 0, bytes: 0, bound: "at-least" },
        "unused-images": { count: 0, bytes: 0, bound: "at-least" },
    };
    for (const image of list(listing.Images)) {
        if (text(image.Containers) !== "0" || !old(image.CreatedAt, now)) continue;
        add(preview["unused-images"], image.UniqueSize);
        if (text(image.Repository) === "<none>" && text(image.Tag) === "<none>") add(preview["dangling-images"], image.UniqueSize);
    }
    for (const entry of list(listing.BuildCache)) {
        if (text(entry.InUse) === "true" || text(entry.Shared) === "true") continue;
        if (!old(text(entry.LastUsedAt) || text(entry.CreatedAt), now)) continue;
        add(preview["build-cache"], entry.Size);
    }
    return preview;
}
