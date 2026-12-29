import { createHash } from "node:crypto";
/**
 * Digest-pinned deployment contract for ordinary Compose stacks (ADR 0065).
 *
 * This module is deliberately pure: it validates one service declaration read
 * from the effective Compose configuration, proves promotion scope and promotes
 * the requested immutable digest in `.env` with comments and formatting
 * preserved. It runs no request, pull, container or state file; the deployment
 * operation builds on these primitives.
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
    /** Explicit Compose platform, when one is declared. Unsupported by the first deployment slice. */
    platform?: string | null;
    /** Whether the effective configuration declares an enabled Docker healthcheck. */
    healthcheck?: boolean;
    /** Declared replica counts (`deploy.replicas`, `scale`); malformed values are NaN. */
    replicas?: number[];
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
const REPOSITORY_SEGMENT = /^[a-z0-9]+(?:[._-][a-z0-9]+)*$/;
const REGISTRY_HOST = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/;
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
            if (!REGISTRY_HOST.test(host) || !PORT.test(port) || Number(port) < 1 || Number(port) > 65535) return false;
            // A first segment with a port is a registry host: it needs a
            // repository path. Without one, `app:123` would be a tag, not a repo.
            if (segments.length < 2) return false;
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

/** One immutable `repository@sha256:<64 lowercase hex>` reference, never a tag. */
export function isDigestPinnedReference(value: string): boolean {
    const parts = value.split("@");
    if (parts.length !== 2) return false;
    return isImageRepository(parts[0]!) && isImageDigest(parts[1]!);
}

export type PromotionScopeCheck = { ok: true } | { ok: false; reason: string };

/**
 * Compare the effective configuration hash of every service before and after
 * a candidate `.env` write. A digest variable can be interpolated into several
 * services, a label, an environment entry or a command; checking only the
 * target image is not enough. A single-service promotion must not change any
 * other service (or add/remove one).
 */
export function verifyPromotionScope(
    before: ReadonlyMap<string, string>,
    after: ReadonlyMap<string, string>,
    targetService: string,
): PromotionScopeCheck {
    if (!before.has(targetService) || !after.has(targetService)) {
        return { ok: false, reason: `The target service "${targetService}" is missing from the effective configuration.` };
    }
    const names = new Set([...before.keys(), ...after.keys()]);
    const changed: string[] = [];
    for (const name of names) {
        if (name === targetService) continue;
        const previous = before.get(name);
        const next = after.get(name);
        if (previous === undefined || next === undefined || previous !== next) changed.push(name);
    }
    if (changed.length > 0) {
        changed.sort();
        return {
            ok: false,
            reason: `Changing this variable also changes the effective configuration of: ${changed.join(", ")}. A single-service promotion must not affect another service.`,
        };
    }
    return { ok: true };
}

/**
 * Conservative raw-source detection of a Compose `env_file` key. Effective
 * `config` merges that file into `environment` and drops the declaration, so a
 * candidate `.env` comparison cannot prove what publishing `.env` will do to a
 * service using one. The first deployment slice therefore refuses the key.
 */
export function composeDeclaresEnvFile(source: string): boolean {
    for (const line of source.split(/\r\n|\n|\r/)) {
        if (/^\s*#/.test(line)) continue;
        // Not anchored: flow-style YAML may place the key after `{` or `,`.
        // A mention inside a literal block can be a false positive, which is a
        // safe refusal in this deliberately narrow first slice.
        if (/\benv_file\b["']?\s*:/.test(line)) return true;
    }
    return false;
}

/**
 * Conservative raw-source detection of Compose `include` or `extends`. Their
 * merged sources can themselves declare `env_file`; because effective `config`
 * drops that declaration, the first deployment slice refuses external service
 * composition rather than risk an unproven `.env` publication.
 */
export function composeDeclaresExternalComposition(source: string): boolean {
    for (const line of source.split(/\r\n|\n|\r/)) {
        if (/^\s*#/.test(line)) continue;
        // As with env_file, flow YAML and literal blocks can make this a false
        // positive; safe refusal is deliberate in the narrow first slice.
        if (/\b(?:include|extends)\b["']?\s*:/.test(line)) return true;
    }
    return false;
}

/** Canonical immutable Docker image ID, or null for a short/malformed one. */
export function canonicalImageId(value: string | null | undefined): string | null {
    if (!value) return null;
    const match = /^(?:sha256:)?([0-9a-f]{64})$/.exec(value);
    return match ? `sha256:${match[1]!}` : null;
}

function objectValue(value: unknown): Record<string, unknown> | null {
    return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

/** JSON structural equality: object key order is insignificant, array order is not. */
function jsonEqual(a: unknown, b: unknown): boolean {
    if (Object.is(a, b)) return true;
    if (Array.isArray(a) || Array.isArray(b)) {
        if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
        return a.every((entry, index) => jsonEqual(entry, b[index]));
    }
    const left = objectValue(a);
    const right = objectValue(b);
    if (left || right) {
        if (!left || !right) return false;
        const leftKeys = Object.keys(left);
        const rightKeys = Object.keys(right);
        if (leftKeys.length !== rightKeys.length) return false;
        return leftKeys.every((key) => Object.prototype.hasOwnProperty.call(right, key) && jsonEqual(left[key], right[key]));
    }
    return false;
}

function withoutImage(service: Record<string, unknown>): Record<string, unknown> {
    const copy = { ...service };
    delete copy.image;
    return copy;
}

function canonicalJson(value: unknown): string {
    if (Array.isArray(value)) return `[${value.map((entry) => canonicalJson(entry)).join(",")}]`;
    const object = objectValue(value);
    if (object) {
        return `{${Object.keys(object)
            .sort()
            .map((key) => `${JSON.stringify(key)}:${canonicalJson(object[key])}`)
            .join(",")}}`;
    }
    return JSON.stringify(value) ?? "null";
}

/**
 * Opaque stable fingerprint of the complete effective configuration, with only
 * the selected service image excluded. It lets the operation prove that an
 * external Compose dependency did not change between pull and recreation
 * without exposing one interpolated value outside the provider boundary.
 */
export function promotionConfigurationFingerprint(config: unknown, targetService: string): string | null {
    const root = objectValue(config);
    const services = objectValue(root?.services);
    const target = objectValue(services?.[targetService]);
    if (!root || !services || !target) return null;
    const targetCopy = { ...target };
    delete targetCopy.image;
    const copy = { ...root, services: { ...services, [targetService]: targetCopy } };
    return createHash("sha256").update(canonicalJson(copy), "utf8").digest("hex");
}

/**
 * Prove the complete effective-configuration scope of one digest promotion.
 * Unlike service hashes, this comparison also covers top-level networks,
 * volumes, configs, secrets and every service field besides the selected
 * image. It returns only a safe verdict: no interpolated value leaves the
 * provider boundary in either direction.
 */
export function verifyEffectivePromotion(
    before: unknown,
    after: unknown,
    targetService: string,
    repository: string,
    digest: string,
    digestEnv: string,
): PromotionScopeCheck {
    const beforeRoot = objectValue(before);
    const afterRoot = objectValue(after);
    const beforeServices = objectValue(beforeRoot?.services);
    const afterServices = objectValue(afterRoot?.services);
    if (!beforeRoot || !afterRoot || !beforeServices || !afterServices) {
        return { ok: false, reason: "Docker Compose did not return a complete effective configuration." };
    }

    const beforeNames = Object.keys(beforeServices);
    const afterNames = Object.keys(afterServices);
    if (
        beforeNames.length !== afterNames.length ||
        !beforeNames.every((name) => Object.prototype.hasOwnProperty.call(afterServices, name))
    ) {
        return { ok: false, reason: "The candidate configuration adds or removes a service. A single-service promotion is refused." };
    }
    // Environment-backed configs and secrets keep only the variable name in
    // the effective model. Their mounted content would still change when the
    // variable is published, so this promotion cannot be proven image-only.
    for (const section of ["configs", "secrets"] as const) {
        const resources = objectValue(beforeRoot[section]);
        if (!resources) continue;
        for (const resource of Object.values(resources)) {
            const value = objectValue(resource);
            if (!value) continue;
            if (value.file !== undefined || value.external === true) {
                return {
                    ok: false,
                    reason: `A file-backed or external Compose ${section.slice(0, -1)} cannot be fingerprinted safely by digest deployment.`,
                };
            }
            if (value.environment === digestEnv) {
                return {
                    ok: false,
                    reason: `The digest variable backs a Compose ${section.slice(0, -1)}; promoting it would change mounted configuration.`,
                };
            }
        }
    }

    const beforeTarget = objectValue(beforeServices[targetService]);
    const afterTarget = objectValue(afterServices[targetService]);
    if (!beforeTarget || !afterTarget) {
        return { ok: false, reason: `The target service "${targetService}" is missing from the effective configuration.` };
    }
    if (!verifyResolvedDigestImage(typeof afterTarget.image === "string" ? afterTarget.image : null, repository, digest)) {
        return {
            ok: false,
            reason: "The digest variable does not resolve the selected service image to the requested immutable reference.",
        };
    }

    const changed: string[] = [];
    for (const name of beforeNames) {
        if (name === targetService) continue;
        if (!jsonEqual(beforeServices[name], afterServices[name])) changed.push(name);
    }
    if (changed.length > 0) {
        changed.sort();
        return {
            ok: false,
            reason: `Changing this variable also changes the effective configuration of: ${changed.join(", ")}. A single-service promotion must not affect another service.`,
        };
    }
    if (!jsonEqual(withoutImage(beforeTarget), withoutImage(afterTarget))) {
        return { ok: false, reason: "Changing this variable changes more than the selected service image." };
    }

    const topLevel = new Set([...Object.keys(beforeRoot), ...Object.keys(afterRoot)]);
    topLevel.delete("services");
    for (const key of topLevel) {
        if (!jsonEqual(beforeRoot[key], afterRoot[key])) {
            return { ok: false, reason: "Changing this variable changes top-level Compose resources or project metadata." };
        }
    }
    return { ok: true };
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
    if (fact.replicas?.some((value) => value !== 1)) {
        return { kind: "invalid", reason: "A service with several replicas is not supported by digest deployment yet." };
    }
    if (typeof fact.platform === "string" && fact.platform.length > 0) {
        return { kind: "invalid", reason: "A service with an explicit platform is not supported by digest deployment yet." };
    }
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
    const text = raw;
    if (text.startsWith('"') || text.startsWith("'")) {
        const quote = text[0]!;
        let out = "";
        for (let i = 1; i < text.length; i += 1) {
            const ch = text[i]!;
            if (ch === "\\" && i + 1 < text.length) {
                const next = text[i + 1]!;
                if (next === quote) {
                    out += next;
                    i += 2;
                    continue;
                }
                if (quote === '"') {
                    if (next === "n") out += "\n";
                    else if (next === "t") out += "\t";
                    else if (next === "r") out += "\r";
                    else if (next === "\\" || next === '"') out += next;
                    else out += `\\${next}`;
                } else {
                    out += `\\${next}`;
                }
                i += 2;
                continue;
            }
            if (ch === quote) return { ok: true, value: out };
            out += ch;
        }
        return { ok: false, reason: "The existing value has an unterminated quote." };
    }
    // Compose cuts an unquoted value at the literal " #" comment marker and
    // trims trailing whitespace.
    const comment = text.indexOf(" #");
    return { ok: true, value: (comment === -1 ? text : text.slice(0, comment)).trim() };
}

/** Start of the whitespace+comment suffix on an unquoted value, or -1. */
function unquotedCommentStart(raw: string): number {
    const cut = raw.indexOf(" #");
    if (cut === -1) return -1;
    let start = cut;
    while (start > 0 && /[ \t\f\v\r\u00a0]/.test(raw[start - 1]!)) start -= 1;
    return start;
}

function replaceEnvValue(raw: string, digest: string): { ok: true; value: string } | { ok: false; reason: string } {
    if (raw.startsWith('"') || raw.startsWith("'")) {
        const quote = raw[0]!;
        let i = 1;
        for (; i < raw.length; i += 1) {
            const ch = raw[i]!;
            if (ch === "\\" && i + 1 < raw.length) {
                i += 1;
                continue;
            }
            if (ch === quote) break;
        }
        if (i >= raw.length) return { ok: false, reason: "The existing value has an unterminated quote." };
        return { ok: true, value: `${quote}${digest}${quote}${raw.slice(i + 1)}` };
    }
    const comment = unquotedCommentStart(raw);
    if (comment !== -1) return { ok: true, value: `${digest}${raw.slice(comment)}` };
    // Preserve trailing horizontal whitespace exactly as written.
    const trailing = /[ \t]+$/.exec(raw);
    if (trailing) return { ok: true, value: `${digest}${trailing[0]}` };
    return { ok: true, value: digest };
}

interface EnvAssignmentSpan {
    key: string;
    /** Start of the physical line holding the assignment. */
    lineStart: number;
    /** Offset after `=` and the spaces that follow it. */
    valueStart: number;
    /** End of the entire value (after the closing quote when quoted). */
    valueEnd: number;
    /** End of the physical line content (before its line ending). */
    lineEnd: number;
    /** True when a quoted value closes on a later physical line. */
    multiline: boolean;
}

class EnvScanError extends Error {}

interface EnvScanResult {
    assignments: EnvAssignmentSpan[];
    /** Keys declared on a bare line (Compose inherits them from the environment). */
    bareKeys: Set<string>;
}

/**
 * Scan `.env` statements with physical-line offsets, following the Compose
 * `.env` syntax where it affects statement boundaries: keys may contain
 * `. - [ ]` and digits, `=` and `:` are both accepted separators, and quoted
 * values may span lines with `\` escaping the next character (including an
 * apostrophe inside single quotes). A quoted value that spans lines is
 * consumed as one statement, so a line inside a certificate, key or text
 * block is never mistaken for a variable.
 *
 * The scanner refuses a file it cannot interpret with certainty: an
 * unterminated quote, or non-comment content after a closing quote on the same
 * line (which Compose would parse as another statement).
 */
function scanEnv(source: string): EnvScanResult {
    const assignments: EnvAssignmentSpan[] = [];
    const bareKeys = new Set<string>();
    let pos = 0;
    while (pos < source.length) {
        const newline = source.indexOf("\n", pos);
        const lineBreakAt = newline === -1 ? source.length : newline;
        const nextPos = newline === -1 ? source.length : newline + 1;
        let contentEnd = lineBreakAt;
        if (contentEnd > pos && source[contentEnd - 1] === "\r") contentEnd -= 1;
        const line = source.slice(pos, contentEnd);
        const match = /^[ \t]*(?:export[ \t]+)?([A-Za-z0-9_.\-[\]]+)[ \t]*[=:][ \t]*/.exec(line);
        if (!match) {
            const bare = /^[ \t]*(?:export[ \t]+)?([A-Za-z0-9_.\-[\]]+)[ \t]*$/.exec(line);
            if (bare) bareKeys.add(bare[1]!);
            pos = nextPos;
            continue;
        }
        const key = match[1]!;
        const valueStart = pos + match[0].length;
        const first = source[valueStart];
        if (first === "'" || first === '"') {
            let i = valueStart + 1;
            let closed = false;
            while (i < source.length) {
                const ch = source[i]!;
                if (ch === "\\" && i + 1 < source.length) {
                    i += 2;
                    continue;
                }
                if (ch === first) {
                    closed = true;
                    break;
                }
                i += 1;
            }
            if (!closed) throw new EnvScanError("The .env file has an unterminated quoted value.");
            const valueEnd = i + 1;
            const closingNewline = source.indexOf("\n", valueEnd);
            const closingLineBreak = closingNewline === -1 ? source.length : closingNewline;
            const closingContentEnd =
                closingLineBreak > 0 && source[closingLineBreak - 1] === "\r" ? closingLineBreak - 1 : closingLineBreak;
            const trailing = source.slice(valueEnd, closingContentEnd);
            if (trailing.length > 0 && !/^[ \t]*(?:#.*)?$/.test(trailing)) {
                throw new EnvScanError("The .env file has content after a quoted value that this scanner cannot interpret safely.");
            }
            const multiline = valueEnd > contentEnd;
            assignments.push({ key, lineStart: pos, valueStart, valueEnd, lineEnd: contentEnd, multiline });
            pos = closingNewline === -1 ? source.length : closingNewline + 1;
            continue;
        }
        assignments.push({ key, lineStart: pos, valueStart, valueEnd: contentEnd, lineEnd: contentEnd, multiline: false });
        pos = nextPos;
    }
    return { assignments, bareKeys };
}

export type EnvDigestRead = { ok: true; value: string | null } | { ok: false; reason: string };

/** Read one variable from raw `.env` text; duplicate declarations are refused. */
export function readEnvValue(source: string, key: string): EnvDigestRead {
    if (!isDigestEnvKey(key)) return { ok: false, reason: "The environment variable name is not valid." };
    let scan: EnvScanResult;
    try {
        scan = scanEnv(source);
    } catch (error) {
        return { ok: false, reason: error instanceof Error ? error.message : "The .env file could not be scanned." };
    }
    if (scan.bareKeys.has(key)) {
        return { ok: false, reason: `${key} is declared without a value and cannot be read safely.` };
    }
    const matches = scan.assignments.filter((entry) => entry.key === key);
    if (matches.length === 0) return { ok: true, value: null };
    if (matches.length > 1) return { ok: false, reason: `${key} is defined more than once in .env.` };
    const assignment = matches[0]!;
    const parsed = parseEnvAssignmentValue(source.slice(assignment.valueStart, assignment.valueEnd));
    return parsed.ok ? { ok: true, value: parsed.value } : parsed;
}

export type EnvDigestPromotion = { ok: true; source: string; previous: string | null; changed: boolean } | { ok: false; reason: string };

/**
 * Set one digest variable in raw `.env` text. Only the value range of the
 * single assignment is replaced: every other byte (mixed line endings, other
 * lines, comments, `export` prefix, quote style, trailing spaces and trailing
 * comment) stays exactly as it was. An absent variable is appended. A duplicate
 * definition, a multiline value or an unanalyzable file is refused.
 */
export function promoteEnvDigest(source: string, key: string, digest: string): EnvDigestPromotion {
    if (!isDigestEnvKey(key)) return { ok: false, reason: "The environment variable name is not valid." };
    if (!isImageDigest(digest)) return { ok: false, reason: "The digest must be one full lowercase sha256 digest." };
    let scan: EnvScanResult;
    try {
        scan = scanEnv(source);
    } catch (error) {
        return { ok: false, reason: error instanceof Error ? error.message : "The .env file could not be scanned." };
    }
    if (scan.bareKeys.has(key)) {
        return { ok: false, reason: `${key} is declared without a value and cannot be promoted safely.` };
    }
    const matches = scan.assignments.filter((entry) => entry.key === key);
    if (matches.length > 1) return { ok: false, reason: `${key} is defined more than once in .env.` };
    if (matches.length === 0) {
        const line = `${key}=${digest}`;
        if (source.length === 0) return { ok: true, source: `${line}\n`, previous: null, changed: true };
        const lastBreak = source.lastIndexOf("\n");
        const endsCrLf = lastBreak > 0 && source[lastBreak - 1] === "\r";
        const eol = lastBreak !== -1 && endsCrLf ? "\r\n" : "\n";
        if (source.endsWith("\n")) return { ok: true, source: `${source}${line}${eol}`, previous: null, changed: true };
        return { ok: true, source: `${source}${eol}${line}${eol}`, previous: null, changed: true };
    }
    const assignment = matches[0]!;
    if (assignment.multiline) {
        return { ok: false, reason: `The existing ${key} value spans multiple lines and cannot be promoted safely.` };
    }
    const previous = parseEnvAssignmentValue(source.slice(assignment.valueStart, assignment.valueEnd));
    if (!previous.ok) return { ok: false, reason: previous.reason };
    if (previous.value === digest) return { ok: true, source, previous: previous.value, changed: false };
    const replaced = replaceEnvValue(source.slice(assignment.valueStart, assignment.valueEnd), digest);
    if (!replaced.ok) return { ok: false, reason: replaced.reason };
    return {
        ok: true,
        source: `${source.slice(0, assignment.valueStart)}${replaced.value}${source.slice(assignment.valueEnd)}`,
        previous: previous.value,
        changed: true,
    };
}
