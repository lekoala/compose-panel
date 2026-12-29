import type { CommandResult } from "./docker.ts";
import type { ImageDetails } from "./compose-state.ts";

const MANIFEST_MEDIA_TYPES = new Set([
    "application/vnd.oci.image.index.v1+json",
    "application/vnd.docker.distribution.manifest.list.v2+json",
    "application/vnd.oci.image.manifest.v1+json",
    "application/vnd.docker.distribution.manifest.v2+json",
]);
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const FULL_IMAGE_ID = /^(?:sha256:)?[0-9a-f]{64}$/;

/** A full immutable Docker image ID, with or without the `sha256:` prefix. */
export function isFullImageId(value: string): boolean {
    return FULL_IMAGE_ID.test(value);
}

/**
 * Why a tag could not be compared. Registry failures are classified so the
 * administrator sees one sentence; local failures keep their own reasons
 * because the fix is different (pull first, or the tag itself is ambiguous).
 */
export type RemoteCheckReason =
    | "not-found"
    | "unauthorized"
    | "rate-limited"
    | "timeout"
    | "invalid-output"
    | "unsupported"
    | "no-local-digest"
    | "ambiguous-local-digest";

/** Why a service is outside the check, with no network call. */
export type NotTrackedReason = "build" | "digest-pinned" | "image-id" | "no-image";

export type RemoteVerdict =
    | { kind: "up-to-date"; localDigest: string; remoteDigest: string }
    | { kind: "update-available"; localDigest: string; remoteDigest: string }
    | { kind: "unknown"; reason: RemoteCheckReason }
    | { kind: "not-tracked"; reason: NotTrackedReason };

export type LocalDigestResolution =
    { kind: "digest"; reference: string; digest: string } | { kind: "unknown"; reference: string; reason: RemoteCheckReason };

/**
 * Remove Docker Hub's redundant host/namespace spellings without changing the
 * reference's registry. A namespaced repository such as
 * `docker.io/localhost/app` cannot be shortened to `localhost/app`: Docker
 * would parse that first component as a different registry.
 */
export function stripDockerHubPrefix(value: string): string {
    const registryLike = (reference: string): boolean => {
        const slash = reference.indexOf("/");
        if (slash === -1) return false;
        const first = reference.slice(0, slash);
        return first === "localhost" || first.includes(".") || first.includes(":");
    };
    let valueOut = value;
    for (const prefix of ["docker.io/", "index.docker.io/"]) {
        if (!valueOut.startsWith(prefix)) continue;
        const rest = valueOut.slice(prefix.length);
        if (registryLike(rest)) return `docker.io/${rest}`;
        valueOut = rest;
        break;
    }
    if (!valueOut.startsWith("library/")) return valueOut;
    const rest = valueOut.slice("library/".length);
    return registryLike(rest) ? valueOut : rest;
}

/**
 * `nginx:1.27` and `docker.io/library/nginx:1.27` are the same repository as
 * Docker records it (`nginx`). The tag and digest are dropped; only the
 * repository is compared against `RepoDigests` entries.
 */
export function normalizeRepository(ref: string): string {
    let value = ref.trim().toLowerCase();
    const at = value.indexOf("@");
    if (at >= 0) value = value.slice(0, at);
    value = stripDockerHubPrefix(value);
    const slash = value.lastIndexOf("/");
    const last = value.slice(slash + 1);
    const colon = last.lastIndexOf(":");
    return colon >= 0 ? `${value.slice(0, slash + 1)}${last.slice(0, colon)}` : value;
}

export function isManifestMediaType(mediaType: string): boolean {
    return MANIFEST_MEDIA_TYPES.has(mediaType);
}

/**
 * Which digest the local tag was pulled from, by capability (ADR 0041):
 * the per-reference `Descriptor.digest` when it describes an index or a
 * manifest, else a single unambiguous `RepoDigests` entry for the same
 * repository, else `unknown`. Membership alone is never used: two tags of one
 * repository that share a local image would both look "up to date".
 */
export function resolveLocalDigest(detail: ImageDetails | undefined, ref: string): LocalDigestResolution {
    if (!detail) return { kind: "unknown", reference: ref, reason: "no-local-digest" };
    const descriptor = detail.descriptor;
    if (descriptor && isManifestMediaType(descriptor.mediaType) && DIGEST.test(descriptor.digest)) {
        return { kind: "digest", reference: ref, digest: descriptor.digest };
    }
    const repository = normalizeRepository(ref);
    const digests = new Set<string>();
    for (const entry of detail.repoDigests) {
        const at = entry.lastIndexOf("@");
        if (at <= 0) continue;
        const digest = entry.slice(at + 1);
        if (!DIGEST.test(digest)) continue;
        if (normalizeRepository(entry.slice(0, at)) !== repository) continue;
        digests.add(digest);
    }
    // Docker records a repository digest per image, not per tag: an image
    // pulled as `repo:a` and then retagged `repo:b` carries the digest that
    // belonged to `a`. A single RepoDigests entry is therefore only usable when
    // this reference is the only tag of that repository on the image.
    const repositoryTags = detail.repoTags.map(normalizeRepository).filter((name) => name === repository);
    if (digests.size === 1 && repositoryTags.length === 1) {
        return { kind: "digest", reference: ref, digest: [...digests][0]! };
    }
    return {
        kind: "unknown",
        reference: ref,
        reason: digests.size === 0 || repositoryTags.length === 0 ? "no-local-digest" : "ambiguous-local-digest",
    };
}

/** `imagetools inspect --format '{{json .Manifest}}'` answers `{mediaType, digest, manifests?}`. */
export function parseRemoteManifest(stdout: string): { digest: string } | null {
    let parsed: unknown;
    try {
        parsed = JSON.parse(stdout.trim());
    } catch {
        return null;
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
    const record = parsed as Record<string, unknown>;
    const digest = record.digest;
    if (typeof digest !== "string" || !DIGEST.test(digest)) return null;
    // An unexpected top-level media type is not something this comparison
    // understands: report unknown instead of comparing it.
    const mediaType = record.mediaType;
    if (typeof mediaType === "string" && !isManifestMediaType(mediaType)) return null;
    return { digest };
}

/**
 * One classified reason from a failed CLI call. Raw registry output is never
 * rendered or logged; only this vocabulary reaches the page.
 */
export function classifyRemoteResult(result: CommandResult): RemoteCheckReason {
    if (result.timedOut) return "timeout";
    if (result.truncated) return "invalid-output";
    const text = `${result.stderr}\n${result.stdout}`.toLowerCase();
    if (/unknown command|not a docker command|no such plugin|plugin .*not (installed|found)|buildx.*(missing|not found)/.test(text)) {
        return "unsupported";
    }
    if (/\b401\b|unauthorized|authentication required|access denied|forbidden/.test(text)) return "unauthorized";
    if (/\b429\b|too many requests|rate limit|toomanyrequests/.test(text)) return "rate-limited";
    if (/not found|manifest unknown|name unknown|repository does not exist/.test(text)) return "not-found";
    return "invalid-output";
}
