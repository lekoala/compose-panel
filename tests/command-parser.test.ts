import { describe, expect, test } from "bun:test";
import {
    COMMAND_MAX_ARGUMENTS,
    COMMAND_MAX_LINE_LENGTH,
    COMMAND_SEQUENCE_MAX_COMMANDS,
    formatCommandArgv,
    formatCommandSequence,
    parseCommandSequence,
} from "../src/command-parser.ts";

function parsed(source: string): string[][] {
    const result = parseCommandSequence(source);
    if (!result.ok) throw new Error(result.error);
    return result.commands;
}

describe("command parser", () => {
    test("parses one command and several independent lines", () => {
        expect(parsed("echo hello")).toEqual([["echo", "hello"]]);
        expect(parsed("echo one\nphp bin/console cache:clear")).toEqual([
            ["echo", "one"],
            ["php", "bin/console", "cache:clear"],
        ]);
    });

    test("ignores blank lines, surrounding whitespace, LF and CRLF", () => {
        expect(parsed("\n  echo one  \r\n\t\r\necho\t two  \n")).toEqual([
            ["echo", "one"],
            ["echo", "two"],
        ]);
    });

    test("single and double quotes preserve spaces and shell metacharacters literally", () => {
        expect(parsed(`php bin/console app:message "Hello world"`)).toEqual([["php", "bin/console", "app:message", "Hello world"]]);
        expect(parsed(`echo "a|b" 'c;d' "x $y"`)).toEqual([["echo", "a|b", "c;d", "x $y"]]);
    });

    test("backslashes escape the next character outside single quotes", () => {
        expect(parsed(String.raw`echo hello\ world \"quoted\"`)).toEqual([["echo", "hello world", '"quoted"']]);
        expect(parsed(String.raw`echo 'a\b'`)).toEqual([["echo", String.raw`a\b`]]);
    });

    test("rejects unterminated quotes, trailing escapes and empty commands", () => {
        expect(parseCommandSequence('echo "unterminated').ok).toBe(false);
        expect(parseCommandSequence("echo trailing\\").ok).toBe(false);
        expect(parseCommandSequence("  \n\t\n").ok).toBe(false);
    });

    test("rejects unsupported shell operators outside quotes", () => {
        for (const source of [
            "echo one | cat",
            "echo one > file",
            "echo one < file",
            "echo one && echo two",
            "echo one; echo two",
            "echo one &",
            "echo $HOME",
            "echo `date`",
            "echo *.yaml",
            "echo (x)",
            "echo a#b",
        ]) {
            const result = parseCommandSequence(source);
            expect(result.ok).toBe(false);
        }
    });

    test("quoted operators remain ordinary argument content", () => {
        expect(parsed('echo "a|b" "c>d" "e&&f" "$HOME" "*.yaml"')).toEqual([["echo", "a|b", "c>d", "e&&f", "$HOME", "*.yaml"]]);
    });

    test("enforces sequence, argument-count, argument-length and line-length bounds", () => {
        const manyCommands = Array.from({ length: COMMAND_SEQUENCE_MAX_COMMANDS + 1 }, (_, index) => `echo ${index}`).join("\n");
        expect(parseCommandSequence(manyCommands).ok).toBe(false);
        const extraArguments = Array.from({ length: COMMAND_MAX_ARGUMENTS }, (_, index) => "a" + index).join(" ");
        const manyArguments = "echo " + extraArguments;
        expect(parseCommandSequence(manyArguments).ok).toBe(false);
        expect(parseCommandSequence(`echo ${"x".repeat(513)}`).ok).toBe(false);
        expect(parseCommandSequence(`echo ${"x".repeat(2048)}`).ok).toBe(false);
    });

    test("preserves a quoted tab as ordinary argument content", () => {
        const parsed = parseCommandSequence('printf "a\tb"');
        expect(parsed).toEqual({ ok: true, commands: [["printf", "a\tb"]] });
    });

    test("rejects empty quoted arguments, control characters and option-looking programs", () => {
        expect(parseCommandSequence('echo ""').ok).toBe(false);
        expect(parseCommandSequence("echo a\u0000b").ok).toBe(false);
        expect(parseCommandSequence("echo a\u007fb").ok).toBe(false);
        expect(parseCommandSequence("-sh hello").ok).toBe(false);
    });

    test("does not invoke or concatenate through a host shell", () => {
        expect(parsed('sh -c "echo hello"')).toEqual([["sh", "-c", "echo hello"]]);
        expect(parsed("echo one\necho two")).toHaveLength(2);
    });

    test("canonical formatting keeps a near-boundary backslash command recallable", () => {
        const long = "\\".repeat(512);
        const tail = "\\".repeat(480);
        const commands = [["echo", long, long, long, tail]];
        const canonical = formatCommandSequence(commands);
        expect(canonical.length).toBeGreaterThan(COMMAND_MAX_LINE_LENGTH - 32);
        expect(canonical.length).toBeLessThanOrEqual(COMMAND_MAX_LINE_LENGTH);
        expect(parsed(canonical)).toEqual(commands);
    });

    test("canonical formatting round-trips arguments containing apostrophes", () => {
        const commands = [["echo", "it's escaped", 'quote"slash\\']];
        expect(parsed(formatCommandSequence(commands))).toEqual(commands);
    });

    test("canonical formatting round-trips through the parser", () => {
        const commands = [
            ["php", "bin/console", "app:message", "Hello world"],
            ["echo", "a|b", 'quote"slash\\', "--literal"],
        ];
        expect(parsed(formatCommandSequence(commands))).toEqual(commands);
        expect(formatCommandArgv(["echo", "hello world"])).toBe("echo 'hello world'");
    });
});
