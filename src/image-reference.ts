import { normalizeRepository } from "./image-check-core.ts";

export { normalizeRepository } from "./image-check-core.ts";

/** Whether one `repository@sha256:…` RepoDigests entry records the requested immutable reference, allowing Docker Hub canonicalization. */
export function digestReferenceMatches(recorded: string, requested: string): boolean {
    const recordedAt = recorded.lastIndexOf("@");
    const requestedAt = requested.lastIndexOf("@");
    if (recordedAt <= 0 || requestedAt <= 0) return false;
    return (
        recorded.slice(recordedAt + 1) === requested.slice(requestedAt + 1) &&
        normalizeRepository(recorded.slice(0, recordedAt)) === normalizeRepository(requested.slice(0, requestedAt))
    );
}
