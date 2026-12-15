/**
 * Digest-pinned deployment contract for ordinary Compose stacks (ADR 0065).
 *
 * The first slice is deliberately pure: it validates one service declaration
 * read from the effective Compose configuration and promotes the requested
 * immutable digest in `.env` with comments and formatting preserved. It runs
 * no request, pull, container or state file; the deployment operation and the
 * CI trigger build on these primitives.
 *
 * A service opts in with three labels:
 *   panel.deploy.enabled: "true"
 *   panel.deploy.repository: "ghcr.io/acme/app"
 *   panel.deploy.digest-env: "APP_DIGEST"
 * and an image reference of the form `${repository}@${digest-env}`.
 */
export const DIGEST_DEPLOY_LABEL_KEYS = ["panel.deploy.enabled", "panel.deploy.repository", "panel.deploy.digest-env"] as const;

export interface DigestDeployLabels {
    enabled?: string;
    repository?: string;
    digestEnv?: string;
}

export interface ServiceDeployFact {
    image: string | null;
    build: boolean;
    labels: DigestDeployLabels;
}

export interface DigestDeployDeclaration {
    service: string;
    /** Immutable repository the CI trigger is not allowed to choose. */
    repository: string;
    /** `.env` variable holding the desired `sha256:...` digest. */
    digestEnv: string;
    /** Digest resolved from the current effective configuration. */
    currentDigest: string;
}

export type DigestDeployTarget =
    { kind: "disabled" } | { kind: "invalid"; reason: string } | { kind: "ok"; declaration: DigestDeployDeclaration };

const DIGEST = /^sha256:[0-9a-f]{64}$/;
const ENV_KEY = /^[A-Z][A-Z0-9_]{0,63}$/;
const REPOSITORY_SEGMENT = /^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$/;
const PORT = /^[0-9]{1,5}$/;

/** Select only the three `panel.deploy.*` labels; every other label stays in the provider. */
export function projectDigestDeployLabels(value: unknown): DigestDeployLabels {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return {};
    const labels = value as Record<string, unknown>;
    const result: DigestDeployLabels = {};
    for (const key of DIGEST_DEPLOY_LABEL_KEYS) {
        const selected = labels[key];
        if (typeof selected !== "string") continue;
        if (key === "panel.deploy.enabled") result.enabled = selected;
        else if (key === "panel.deploy.repository") result.repository = selected;
        else result.digestEnv = selected;
    }
    return result;
}

/** One full lowercase `sha256:` digest; a tag or shortened digest is refused. */
export function isImageDigest(value: string): boolean {
    return DIGEST.test(value);
}

/**
 * Repository grammar without a tag or digest. The registry host may carry one
 * numeric port in its first segment; every other segment is a lowercase path
 * component. This is stricter than Docker and admits every normal registry.
 */
export function isImageRepository(value: string): boolean {
    if (value.length === 0 || value.length > 255 || /\s/.test(value) || value.includes("@") || value.includes("#")) return false;
    if (value.startsWith("/") || value.endsWith("/") || value.includes("//")) return false;
    const segments = value.split("/");
    for (const [index, segment] of segments.entries()) {
        if (segment.length === 0) return false;
        const colon = segment.indexOf(":");
        if (colon !== -1) {
            if (index !== 0) return false;
            const host = segment.slice(0, colon);
            const port = segment.slice(colon + 1);
            if (!REPOSITORY_SEGMENT.test(host) || !PORT.test(port) || Number(port) < 1 || Number(port) > 65535) return false;
            continue;
        }
        if (!REPOSITORY_SEGMENT.test(segment)) return false;
    }
    return true;
}

export function isDigestEnvKey(value: string): boolean {
    return ENV_KEY.test(value);
}

/** The effective image for the service is exactly `${repository}@${digest}`. */
export function verifyResolvedDigestImage(image: string | null, repository: string, digest: string): boolean {
    return image === `${repository}@${digest}`;
}

/**
 * Resolve one service declaration. Absent `panel.deploy.enabled` means the
 * service is not opted in; any other value than exactly "true" is an invalid
 * declaration, never silently disabled. A missing, malformed or build-based
 * declaration is refused so a typo cannot start a deployment with the wrong
 * repository or variable.
 */
export function resolveDigestDeployTarget(service: string, fact: ServiceDeployFact): DigestDeployTarget {
    if (fact.labels.enabled === undefined) return { kind: "disabled" };
    if (fact.labels.enabled !== "true") {
        return { kind: "invalid", reason: 'panel.deploy.enabled must be exactly "true" when present.' };
    }
    if (fact.build) return { kind: "invalid", reason: "A build-based service cannot be deployed by digest." };
    const repository = fact.labels.repository;
    if (repository === undefined || !isImageRepository(repository)) {
        return { kind: "invalid", reason: "panel.deploy.repository must be a repository without a tag or digest." };
    }
    const digestEnv = fact.labels.digestEnv;
    if (digestEnv === undefined || !isDigestEnvKey(digestEnv)) {
        return { kind: "invalid", reason: "panel.deploy.digest-env must be an uppercase environment variable name." };
    }
    if (fact.image === null) return { kind: "invalid", reason: "The service has no image." };
    const prefix = `${repository}@`;
    if (!fact.image.startsWith(prefix)) {
        return { kind: "invalid", reason: `The service image must resolve to ${prefix}<digest>.` };
    }
    const currentDigest = fact.image.slice(prefix.length);
    if (!isImageDigest(currentDigest)) {
        return { kind: "invalid", reason: "The service image must resolve to one full sha256 digest." };
    }
    return { kind: "ok", declaration: { service, repository, digestEnv, currentDigest } };
}

/** Parse one assignment value with the supported `.env` quoting and comments. */
function parseEnvAssignmentValue(raw: string): { ok: true; value: string } | { ok: false; reason: string } {
    const text = raw.trim();
    if (text.startsWith('"') || text.startsWith("'")) {
        const quote = text[0]!;
        let out = "";
        for (let i = 1; i < text.length; i += 1) {
            const ch = text[i]!;
            if (quote === '"' && ch === "\\" && i + 1 < text.length) {
                const next = text[i + 1]!;
                out += next === "n" ? "\n" : next === "t" ? "\t" : next === "r" ? "\r" : next;
                i += 1;
                continue;
            }
            if (ch === quote) return { ok: true, value: out };
            out += ch;
        }
        return { ok: false, reason: "The existing value has an unterminated quote." };
    }
    const comment = /\s+#/.exec(text);
    return { ok: true, value: (comment ? text.slice(0, comment.index) : text).trim() };
}

function replaceEnvValue(raw: string, digest: string): { ok: true; value: string } | { ok: false; reason: string } {
    if (raw.startsWith('"') || raw.startsWith("'")) {
        const quote = raw[0]!;
        let i = 1;
        for (; i < raw.length; i += 1) {
            const ch = raw[i]!;
            if (quote === '"' && ch === "\\" && i + 1 < raw.length) {
                i += 1;
                continue;
            }
            if (ch === quote) break;
        }
        if (i >= raw.length) return { ok: false, reason: "The existing value has an unterminated quote." };
        return { ok: true, value: `${quote}${digest}${quote}${raw.slice(i + 1)}` };
    }
    const comment = /\s+#/.exec(raw);
    if (!comment) return { ok: true, value: digest };
    return { ok: true, value: `${digest}${raw.slice(comment.index)}` };
}

interface AssignmentLines {
    indices: number[];
}

function findAssignmentLines(lines: string[], key: string): AssignmentLines {
    const pattern = new RegExp(`^\\s*(?:export\\s+)?${key}\\s*=`);
    const indices: number[] = [];
    for (const [index, line] of lines.entries()) {
        if (pattern.test(line)) indices.push(index);
    }
    return { indices };
}

function assignmentMatch(line: string, key: string): RegExpExecArray | null {
    return new RegExp(`^(\\s*(?:export\\s+)?${key}\\s*=\\s*)(.*)$`).exec(line);
}

export type EnvDigestRead = { ok: true; value: string | null } | { ok: false; reason: string };

/** Read one variable from raw `.env` text; duplicate assignments are refused. */
export function readEnvValue(source: string, key: string): EnvDigestRead {
    if (!isDigestEnvKey(key)) return { ok: false, reason: "The environment variable name is not valid." };
    const lines = source.split(/\r?\n/);
    const { indices } = findAssignmentLines(lines, key);
    if (indices.length === 0) return { ok: true, value: null };
    if (indices.length > 1) return { ok: false, reason: `${key} is defined more than once in .env.` };
    const match = assignmentMatch(lines[indices[0]!]!, key);
    if (!match) return { ok: true, value: null };
    const parsed = parseEnvAssignmentValue(match[2]!);
    return parsed.ok ? { ok: true, value: parsed.value } : parsed;
}

export type EnvDigestPromotion = { ok: true; source: string; previous: string | null; changed: boolean } | { ok: false; reason: string };

/**
 * Set one digest variable in raw `.env` text. Comments, other lines, the
 * variable's quote style, `export` prefix and trailing comment are preserved;
 * an absent variable is appended. A duplicate definition is refused instead of
 * guessing which one Compose uses.
 */
export function promoteEnvDigest(source: string, key: string, digest: string): EnvDigestPromotion {
    if (!isDigestEnvKey(key)) return { ok: false, reason: "The environment variable name is not valid." };
    if (!isImageDigest(digest)) return { ok: false, reason: "The digest must be one full lowercase sha256 digest." };
    const eol = source.includes("\r\n") ? "\r\n" : "\n";
    const lines = source.split(/\r?\n/);
    const { indices } = findAssignmentLines(lines, key);
    if (indices.length > 1) return { ok: false, reason: `${key} is defined more than once in .env.` };
    if (indices.length === 0) {
        const line = `${key}=${digest}`;
        if (source.length === 0) return { ok: true, source: `${line}${eol}`, previous: null, changed: true };
        if (source.endsWith("\n")) return { ok: true, source: `${source}${line}${eol}`, previous: null, changed: true };
        return { ok: true, source: `${source}${eol}${line}${eol}`, previous: null, changed: true };
    }
    const line = lines[indices[0]!]!;
    const match = assignmentMatch(line, key);
    if (!match) return { ok: false, reason: `The existing ${key} assignment could not be read.` };
    const previous = parseEnvAssignmentValue(match[2]!);
    if (!previous.ok) return { ok: false, reason: previous.reason };
    if (previous.value === digest) return { ok: true, source, previous: previous.value, changed: false };
    const replaced = replaceEnvValue(match[2]!, digest);
    if (!replaced.ok) return { ok: false, reason: replaced.reason };
    lines[indices[0]!] = `${match[1]!}${replaced.value}`;
    return { ok: true, source: lines.join(eol), previous: previous.value, changed: true };
}
