/**
 * `nginx:1.27` and `docker.io/library/nginx:1.27` are the same repository as
 * Docker records it (`nginx`). The tag and digest are dropped; only the
 * repository is compared against `RepoDigests` entries.
 */
export function normalizeRepository(ref: string): string {
    let value = ref.trim().toLowerCase();
    const at = value.indexOf("@");
    if (at >= 0) value = value.slice(0, at);
    value = value
        .replace(/^docker\.io\/library\//, "")
        .replace(/^docker\.io\//, "")
        .replace(/^index\.docker\.io\/(library\/)?/, "");
    const slash = value.lastIndexOf("/");
    const last = value.slice(slash + 1);
    const colon = last.lastIndexOf(":");
    return colon >= 0 ? `${value.slice(0, slash + 1)}${last.slice(0, colon)}` : value;
}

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
