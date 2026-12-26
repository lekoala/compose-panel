/**
 * Controlled migration of a local-build panel deployment to the official image
 * (ADR 0069). The Compose file rewrite is deliberately line-oriented: only the
 * one service's direct `image` and `build` keys are touched, and layouts the
 * migration cannot prove are refused instead of normalized through a parser.
 */

export class MigrationConfigError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "MigrationConfigError";
    }
}

function escapeRegExp(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function indentation(line: string): number | null {
    const match = /^( *)/.exec(line);
    if (!match) return null;
    const spaces = match[1] ?? "";
    if (line[spaces.length] === "\t") return null;
    return spaces.length;
}

function structural(line: string): boolean {
    return line.trim() !== "" && !line.trimStart().startsWith("#");
}

function closingQuoteIndex(value: string, quote: string): number | null {
    for (let index = 1; index < value.length; index++) {
        const char = value[index]!;
        if (quote === '"' && char === "\\") {
            index++;
            continue;
        }
        if (char !== quote) continue;
        if (quote === "'" && value[index + 1] === "'") {
            index++;
            continue;
        }
        return index;
    }
    return null;
}

function scalarValue(line: string): string | null {
    const match = /^[ ]*[A-Za-z0-9_.-]+:[ \t]*/.exec(line);
    if (!match) return null;
    const rest = line.slice(match[0].length);
    const quote = rest[0] === "'" || rest[0] === '"' ? rest[0] : null;
    if (quote !== null) {
        const closing = closingQuoteIndex(rest, quote);
        return (closing === null ? rest : rest.slice(0, closing + 1)).trimEnd();
    }
    let end = rest.length;
    for (let index = 0; index < rest.length; index++) {
        if (rest[index] === "#" && (index === 0 || rest[index - 1] === " " || rest[index - 1] === "\t")) {
            end = index;
            break;
        }
    }
    return rest.slice(0, end).trimEnd();
}

function multilineScalar(value: string): boolean {
    if (/^[|>]/.test(value)) return true;
    const quote = value[0];
    return (quote === "'" || quote === '"') && closingQuoteIndex(value, quote) === null;
}

/** The fixed sibling file preserving the pre-migration Compose configuration. */
export function migrationBackupPath(composeFile: string): string {
    return `${composeFile}.before-official-image`;
}

/**
 * Replace the service's explicit local image reference with `targetRef` and
 * remove its direct `build` key. The current image must be a plain scalar in
 * the same service block: interpolation, anchors, multi-line values and other
 * indirect forms are refused because rewriting them would change more than
 * the image source.
 */
export function migrateComposeImageSource(source: string, service: string, currentRef: string, targetRef: string): string {
    const crlf = source.includes("\r\n");
    if (crlf && source.replace(/\r\n/g, "").includes("\n")) {
        throw new MigrationConfigError("The Compose file mixes line ending styles, which migration does not rewrite.");
    }
    const newline = crlf ? "\r\n" : "\n";
    const lines = source.split(/\r?\n/);
    const trailing = lines.at(-1) === "" ? newline : null;
    if (trailing !== null) lines.pop();

    let servicesIndex = -1;
    for (const [index, line] of lines.entries()) {
        if (/^services:[ \t]*(?:#.*)?$/.test(line)) {
            if (servicesIndex !== -1) throw new MigrationConfigError("The Compose file has more than one services key.");
            servicesIndex = index;
        }
    }
    if (servicesIndex === -1) throw new MigrationConfigError("The Compose file has no top-level services key.");

    const serviceKey = new RegExp(`^([ ]+)${escapeRegExp(service)}:[ \\t]*(?:#.*)?$`);
    let serviceIndex = -1;
    let serviceIndent = -1;
    let childIndent: number | null = null;
    let servicesEnd = lines.length;
    for (let index = servicesIndex + 1; index < lines.length; index++) {
        const line = lines[index]!;
        if (!structural(line)) continue;
        const indent = indentation(line);
        if (indent === null) throw new MigrationConfigError("The Compose file uses tab indentation, which migration does not rewrite.");
        if (indent === 0) {
            servicesEnd = index;
            break;
        }
        if (childIndent === null) childIndent = indent;
        if (indent === childIndent && serviceIndex === -1) {
            const match = serviceKey.exec(line);
            if (match) {
                serviceIndex = index;
                serviceIndent = match[1]!.length;
            }
        }
    }
    if (serviceIndex === -1) throw new MigrationConfigError(`The Compose file has no direct ${service} service key.`);

    let serviceEnd = servicesEnd;
    for (let index = serviceIndex + 1; index < servicesEnd; index++) {
        const line = lines[index]!;
        if (!structural(line)) continue;
        const indent = indentation(line);
        if (indent === null) throw new MigrationConfigError("The Compose file uses tab indentation, which migration does not rewrite.");
        if (indent <= serviceIndent) {
            serviceEnd = index;
            break;
        }
    }

    let directIndent: number | null = null;
    let imageIndex = -1;
    let buildIndex = -1;
    let buildEnd = -1;
    const directKey = /^([ ]+)([A-Za-z0-9_.-]+):(?:[ \t]|$)/;
    for (let index = serviceIndex + 1; index < serviceEnd; index++) {
        const line = lines[index]!;
        if (!structural(line)) continue;
        const indent = indentation(line);
        if (indent === null) throw new MigrationConfigError("The Compose file uses tab indentation, which migration does not rewrite.");
        if (indent <= serviceIndent) break;
        const match = directKey.exec(line);
        if (!match) continue;
        if (directIndent === null) directIndent = match[1]!.length;
        if (indent !== directIndent) continue;
        const key = match[2]!;
        if (key === "image") {
            if (imageIndex !== -1) throw new MigrationConfigError(`The ${service} service has more than one image key.`);
            imageIndex = index;
        } else if (key === "build") {
            if (buildIndex !== -1) throw new MigrationConfigError(`The ${service} service has more than one build key.`);
            buildIndex = index;
            buildEnd = index + 1;
            const buildValue = scalarValue(line);
            if (buildValue !== null && multilineScalar(buildValue)) {
                throw new MigrationConfigError(`The ${service} build value spans several lines, which migration does not rewrite.`);
            }
            if (buildValue === "") {
                // Remove through the last nested structural line. Blank lines
                // and comments between nested keys go with the block; trailing
                // ones stay in place because they may separate or document
                // the next service key.
                let lastNested = index;
                for (let scan = index + 1; scan < serviceEnd; scan++) {
                    const nested = lines[scan]!;
                    if (!structural(nested)) continue;
                    const nestedIndent = indentation(nested);
                    if (nestedIndent === null)
                        throw new MigrationConfigError("The Compose file uses tab indentation, which migration does not rewrite.");
                    if (nestedIndent <= indent) break;
                    lastNested = scan;
                }
                buildEnd = lastNested + 1;
            }
        }
    }
    if (imageIndex === -1) throw new MigrationConfigError(`The ${service} service has no direct image key.`);
    if (buildIndex === -1) throw new MigrationConfigError(`The ${service} service has no local build key to remove.`);
    if (scalarValue(lines[imageIndex]!) !== currentRef) {
        throw new MigrationConfigError(`The ${service} image is not the plain local reference reported by Docker Compose.`);
    }

    const imageLine = lines[imageIndex]!;
    const colon = imageLine.indexOf(":");
    const rest = imageLine.slice(colon + 1);
    const leading = /^[ \t]*/.exec(rest)?.[0] ?? "";
    const remainder = rest.slice(leading.length);
    if (!remainder.startsWith(currentRef)) {
        throw new MigrationConfigError(`The ${service} image is not the plain local reference reported by Docker Compose.`);
    }
    lines[imageIndex] = `${imageLine.slice(0, colon + 1)}${leading}${targetRef}${remainder.slice(currentRef.length)}`;
    lines.splice(buildIndex, buildEnd - buildIndex);
    return `${lines.join(newline)}${trailing ?? ""}`;
}
