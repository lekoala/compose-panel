/**
 * Parser for the explicitly enabled ad-hoc service command runner.
 *
 * Grammar (per line): whitespace separates arguments; single quotes preserve
 * every byte until the next single quote; double quotes preserve whitespace
 * and shell metacharacters until the next double quote; a backslash makes the
 * next character ordinary inside or outside double quotes. There is no shell:
 * unquoted pipes, redirection, command separators/substitution, variables,
 * globbing and background operators are rejected rather than interpreted.
 */

export const COMMAND_SEQUENCE_MAX_COMMANDS = 10;
export const COMMAND_MAX_ARGUMENTS = 16;
export const COMMAND_MAX_ARGUMENT_LENGTH = 512;
export const COMMAND_MAX_LINE_LENGTH = 2048;

export type CommandParseResult = { ok: true; commands: string[][] } | { ok: false; error: string };

interface ParserOptions {
    maxCommands?: number;
    maxArguments?: number;
    maxArgumentLength?: number;
    maxLineLength?: number;
}

const UNQUOTED_OPERATORS = new Set(["|", "<", ">", "&", ";", "$", "`", "(", ")", "*", "?", "[", "]", "{", "}", "#"]);
const WHITESPACE = new Set([" ", "\t"]);

function unsupported(character: string, line: number): string {
    const names: Record<string, string> = {
        "|": "pipes",
        "<": "redirection",
        ">": "redirection",
        "&": "command chaining or background execution",
        ";": "command separators",
        $: "shell variables or command substitution",
        "`": "command substitution",
        "(": "subshells",
        ")": "subshells",
        "*": "glob expansion",
        "?": "glob expansion",
        "[": "glob expansion",
        "]": "glob expansion",
        "{": "brace expansion",
        "}": "brace expansion",
        "#": "comments",
    };
    return `Line ${line}: ${names[character] ?? "this shell syntax"} is not supported outside quotes. Quote it literally or remove it.`;
}

function parseLine(
    source: string,
    line: number,
    options: Required<ParserOptions>,
): { ok: true; argv: string[] } | { ok: false; error: string } {
    if (source.length > options.maxLineLength) {
        return { ok: false, error: `Line ${line}: a command may be at most ${options.maxLineLength} characters.` };
    }
    const argv: string[] = [];
    let current = "";
    let hasContent = false;
    let quote: "'" | '"' | null = null;
    let escaped = false;

    const finishArgument = (): { ok: true } | { ok: false; error: string } => {
        if (!hasContent) return { ok: true };
        if (current.length === 0) return { ok: false, error: `Line ${line}: empty arguments are not supported.` };
        if (current.length > options.maxArgumentLength) {
            return { ok: false, error: `Line ${line}: an argument may be at most ${options.maxArgumentLength} characters.` };
        }
        argv.push(current);
        current = "";
        hasContent = false;
        return { ok: true };
    };

    for (let index = 0; index < source.length; index += 1) {
        const character = source[index]!;
        const code = character.charCodeAt(0);
        if ((character !== "\t" && code < 32) || code === 127) {
            return { ok: false, error: `Line ${line}: control characters are not supported.` };
        }
        if (escaped) {
            current += character;
            hasContent = true;
            escaped = false;
            continue;
        }
        if (character === "\\" && quote !== "'") {
            escaped = true;
            hasContent = true;
            continue;
        }
        if (quote === "'") {
            if (character === "'") quote = null;
            else current += character;
            hasContent = true;
            continue;
        }
        if (quote === '"') {
            if (character === '"') quote = null;
            else current += character;
            hasContent = true;
            continue;
        }
        if (WHITESPACE.has(character)) {
            const finished = finishArgument();
            if (!finished.ok) return finished;
            continue;
        }
        if (character === "'" || character === '"') {
            quote = character;
            hasContent = true;
            continue;
        }
        if (UNQUOTED_OPERATORS.has(character)) return { ok: false, error: unsupported(character, line) };
        current += character;
        hasContent = true;
    }
    if (escaped) return { ok: false, error: `Line ${line}: a trailing backslash is incomplete.` };
    if (quote) return { ok: false, error: `Line ${line}: a quote is not closed.` };
    const finished = finishArgument();
    if (!finished.ok) return finished;
    if (argv.length > options.maxArguments) {
        return { ok: false, error: `Line ${line}: a command may have at most ${options.maxArguments} arguments.` };
    }
    return { ok: true, argv };
}

/**
 * Parse the textarea into independent argv arrays. Empty lines are ignored;
 * no line is ever concatenated with another or passed through a host shell.
 */
export function parseCommandSequence(source: string, parserOptions: ParserOptions = {}): CommandParseResult {
    const options: Required<ParserOptions> = {
        maxCommands: parserOptions.maxCommands ?? COMMAND_SEQUENCE_MAX_COMMANDS,
        maxArguments: parserOptions.maxArguments ?? COMMAND_MAX_ARGUMENTS,
        maxArgumentLength: parserOptions.maxArgumentLength ?? COMMAND_MAX_ARGUMENT_LENGTH,
        maxLineLength: parserOptions.maxLineLength ?? COMMAND_MAX_LINE_LENGTH,
    };
    const normalized = source.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
    const commands: string[][] = [];
    const lines = normalized.split("\n");
    for (let index = 0; index < lines.length; index += 1) {
        const line = lines[index]!;
        if (line.trim() === "") continue;
        const parsed = parseLine(line, index + 1, options);
        if (!parsed.ok) return { ok: false, error: parsed.error };
        if (parsed.argv.length === 0) continue;
        if (parsed.argv[0]!.startsWith("-")) {
            return { ok: false, error: `Line ${index + 1}: the program may not look like a command-line option.` };
        }
        commands.push(parsed.argv);
        if (commands.length > options.maxCommands) {
            return { ok: false, error: `A sequence may contain at most ${options.maxCommands} commands.` };
        }
    }
    if (commands.length === 0) return { ok: false, error: "Enter at least one command." };
    return { ok: true, commands };
}

/** Canonical editable form of one argv, round-trippable by parseCommandSequence. */
export function formatCommandArgv(argv: string[]): string {
    return argv
        .map((part) => {
            if (/^[A-Za-z0-9_+./:=@-]+$/.test(part) && !part.startsWith("-")) return part;
            // Single quotes are the shortest safe canonical form for ordinary
            // whitespace and metacharacters: backslashes stay literal instead
            // of doubling, which keeps long remembered arguments recallable
            // within the same parser line bound. An apostrophe cannot be
            // represented inside this grammar's single quotes, so only then
            // fall back to escaped double quotes.
            if (!part.includes("'")) return `'${part}'`;
            return `"${part.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
        })
        .join(" ");
}

/** Canonical textarea form of a remembered sequence, one command per line. */
export function formatCommandSequence(commands: string[][]): string {
    return commands.map(formatCommandArgv).join("\n");
}
