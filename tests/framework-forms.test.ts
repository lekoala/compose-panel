import { describe, expect, test } from "bun:test";
import {
    formState,
    schemaFromParser,
    validateForm,
    type StandardSchemaIssue,
    type StandardSchemaResult,
    type StandardSchemaV1,
} from "../src/framework/forms.ts";
import { EMPTY, h } from "../src/framework/html.ts";

const draft = () => ({ name: "acme", port: "41001" });

describe("schemaFromParser", () => {
    const schema = schemaFromParser<{ name: string; port: string }, { name: string; port: number }>((input) => {
        if (input.name === "") return { ok: false, reason: "Name is required.", field: "name" };
        if (!/^\d+$/.test(input.port)) return { ok: false, reason: "Port must be a number.", field: "port" };
        if (input.name === "blocked") return { ok: false, reason: "This form cannot be used." };
        return { ok: true, value: { name: input.name, port: Number(input.port) } };
    });

    test("returns the parsed value on success", () => {
        expect(schema["~standard"].validate({ name: "acme", port: "41001" })).toEqual({
            value: { name: "acme", port: 41001 },
        });
        expect(schema["~standard"].version).toBe(1);
    });

    test("turns a field failure into one issue with its path", () => {
        expect(schema["~standard"].validate({ name: "", port: "41001" })).toEqual({
            issues: [{ message: "Name is required.", path: ["name"] }],
        });
    });

    test("keeps a form-level failure without a path", () => {
        const result = schema["~standard"].validate({ name: "blocked", port: "41001" }) as {
            issues: StandardSchemaIssue[];
        };
        expect(result.issues).toEqual([{ message: "This form cannot be used." }]);
        expect("path" in result.issues[0]!).toBe(false);
    });
});

describe("validateForm", () => {
    const schema = schemaFromParser<ReturnType<typeof draft>, { name: string; port: number }>((input) => {
        if (input.name === "") return { ok: false, reason: "Name is required.", field: "name" };
        if (!/^\d+$/.test(input.port)) return { ok: false, reason: "Port must be a number.", field: "port" };
        return { ok: true, value: { name: input.name, port: Number(input.port) } };
    });

    test("keeps the raw values and the validated output on success", () => {
        const values = draft();
        const result = validateForm(schema, values);
        expect(result.ok).toBe(true);
        if (!result.ok) return;
        expect(result.output).toEqual({ name: "acme", port: 41001 });
        expect(result.form.values).toBe(values);
        expect(result.form.submitted).toBe(true);
        expect(result.form.hasErrors).toBe(false);
        expect(result.form.issues).toEqual([]);
    });

    test("attaches a field issue to its field and to the summary", () => {
        const result = validateForm(schema, { name: "acme", port: "nope" });
        expect(result.ok).toBe(false);
        if (result.ok) return;
        const { form } = result;
        expect(form.issues).toEqual([{ message: "Port must be a number.", field: "port" }]);
        expect(form.hasErrors).toBe(true);
        expect(form.hasError("port")).toBe(true);
        expect(form.hasError("name")).toBe(false);
        expect(form.value("port")).toBe("nope");
        expect(form.error("port").markup).toBe('<p class="field-error" id="port-error">Port must be a number.</p>');
        expect(form.aria("port").markup).toBe(' aria-invalid="true" aria-describedby="port-error"');
        expect(form.error("name")).toBe(EMPTY);
        expect(form.aria("name")).toBe(EMPTY);
        expect(form.formError()).toBe(EMPTY);
        expect(form.summary().markup).toBe('<a href="#port">Port must be a number.</a>');
    });

    test("refuses an asynchronous schema instead of awaiting it", () => {
        const asyncSchema: StandardSchemaV1<ReturnType<typeof draft>, { name: string }> = {
            "~standard": {
                version: 1,
                vendor: "test",
                validate: async () => ({ value: { name: "acme" } }),
            },
        };
        expect(() => validateForm(asyncSchema, draft())).toThrow(TypeError);
    });

    test("observes a rejecting asynchronous schema before refusing it", async () => {
        // A rejected Promise left without a handler crashes the process with an
        // unhandled rejection, so observe it in a fresh runtime.
        const source = new URL("../src/framework/forms.ts", import.meta.url).href;
        const script = `
            import { validateForm } from ${JSON.stringify(source)};
            const schema = {
                "~standard": {
                    version: 1,
                    vendor: "test",
                    validate: async () => {
                        throw new Error("late failure");
                    },
                },
            };
            let caught = false;
            try {
                validateForm(schema, { name: "acme" });
            } catch (error) {
                caught = error instanceof TypeError;
            }
            if (!caught) process.exit(2);
            await Bun.sleep(50);
        `;
        const child = Bun.spawn([process.execPath, "-e", script], { stdout: "ignore", stderr: "pipe" });
        const stderr = await new Response(child.stderr).text();
        expect({ code: await child.exited, stderr }).toEqual({ code: 0, stderr: "" });
    });

    test("reads Standard Schema path segments written as { key }", () => {
        const segmentSchema: StandardSchemaV1<ReturnType<typeof draft>, { name: string }> = {
            "~standard": {
                version: 1,
                vendor: "test",
                validate: (): StandardSchemaResult<{ name: string }> => ({
                    issues: [{ message: "Bad name.", path: [{ key: "name" }] }],
                }),
            },
        };
        const result = validateForm(segmentSchema, draft());
        expect(result.ok).toBe(false);
        if (result.ok) return;
        expect(result.form.error("name").markup).toBe('<p class="field-error" id="name-error">Bad name.</p>');
    });
});

describe("formState rendering", () => {
    test("defaults to an unsubmitted form with no errors", () => {
        const form = formState(draft());
        expect(form.submitted).toBe(false);
        expect(form.hasErrors).toBe(false);
        expect(form.summary()).toBe(EMPTY);
        expect(form.formError()).toBe(EMPTY);
        expect(form.error("port")).toBe(EMPTY);
        expect(form.aria("port")).toBe(EMPTY);
        expect(form.value("name")).toBe("acme");
    });

    test("renders form-level errors as plain summary text and formError markup", () => {
        const form = formState(draft(), [{ message: "Choose both database fields." }], { submitted: true });
        expect(form.hasErrors).toBe(true);
        expect(form.formError().markup).toBe('<p class="form-error">Choose both database fields.</p>');
        expect(form.summary().markup).toBe("Choose both database fields.");
        expect(form.error("name")).toBe(EMPTY);
        expect(form.aria("name")).toBe(EMPTY);
    });

    test("joins several messages for one field and orders summary entries", () => {
        const form = formState(draft(), [
            { message: "First field error.", field: "name" },
            { message: "Form error." },
            { message: "Second field error.", field: "name" },
        ]);
        expect(form.error("name").markup).toBe('<p class="field-error" id="name-error">First field error.<br>Second field error.</p>');
        expect(form.formError().markup).toBe('<p class="form-error">Form error.</p>');
        expect(form.summary().markup).toBe(
            '<a href="#name">First field error.</a><br>Form error.<br><a href="#name">Second field error.</a>',
        );
    });

    test("escapes messages and field names in every rendering", () => {
        const form = formState(draft(), [{ message: `<b>"x"</b>`, field: `po"rt` }]);
        expect(form.error(`po"rt`).markup).toBe('<p class="field-error" id="po&quot;rt-error">&lt;b&gt;&quot;x&quot;&lt;/b&gt;</p>');
        expect(form.aria(`po"rt`).markup).toBe(' aria-invalid="true" aria-describedby="po&quot;rt-error"');
        expect(form.summary().markup).toBe('<a href="#po&quot;rt">&lt;b&gt;&quot;x&quot;&lt;/b&gt;</a>');
    });

    test("composes with h templates for an input and its error", () => {
        const form = formState({ name: "acme", port: "nope" }, [{ message: "Port must be a number.", field: "port" }]);
        const view = h`<input id="port" name="port" value="${form.value("port")}"${form.aria("port")}>${form.error("port")}`;
        expect(view.markup).toBe(
            '<input id="port" name="port" value="nope" aria-invalid="true" aria-describedby="port-error"><p class="field-error" id="port-error">Port must be a number.</p>',
        );
    });
});
