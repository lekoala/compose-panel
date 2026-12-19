/**
 * Form state and Standard Schema v1 support.
 *
 * The framework implements the structural Standard Schema contract without a
 * dependency: a parser returning `{ ok: true; value }` or
 * `{ ok: false; reason; field? }` becomes a schema. A form keeps the raw
 * submitted values next to the issues produced by validation. Issues with a
 * field path render next to their field; issues without a path stay
 * form-level.
 *
 * Validation is synchronous: an async schema is refused rather than awaited,
 * because form handlers validate before choosing a response.
 */
import { EMPTY, h, type SafeHtml } from "./html.ts";

export interface StandardSchemaIssue {
    readonly message: string;
    readonly path?: ReadonlyArray<PropertyKey | { readonly key: PropertyKey }> | undefined;
}

export type StandardSchemaResult<Output> =
    { readonly value: Output; readonly issues?: undefined } | { readonly issues: ReadonlyArray<StandardSchemaIssue> };

/** The structural Standard Schema v1 contract, without importing a library. */
export interface StandardSchemaV1<Input = unknown, Output = Input> {
    readonly "~standard": {
        readonly version: 1;
        readonly vendor: string;
        readonly validate: (value: unknown) => StandardSchemaResult<Output> | Promise<StandardSchemaResult<Output>>;
        readonly types?:
            | {
                  readonly input: Input;
                  readonly output: Output;
              }
            | undefined;
    };
}

export type ParserResult<Output> =
    { readonly ok: true; readonly value: Output } | { readonly ok: false; readonly reason: string; readonly field?: string };

/**
 * Adapts a plain parser to Standard Schema v1. A failure becomes one issue:
 * with `path: [field]` when the parser names the field that failed, without a
 * path when the error belongs to the whole form.
 */
export function schemaFromParser<Input, Output>(parse: (input: Input) => ParserResult<Output>): StandardSchemaV1<Input, Output> {
    return {
        "~standard": {
            version: 1,
            vendor: "framework",
            validate(value) {
                const result = parse(value as Input);
                if (result.ok) return { value: result.value };
                return {
                    issues: [result.field === undefined ? { message: result.reason } : { message: result.reason, path: [result.field] }],
                };
            },
        },
    };
}

/** An issue attached to a form field (the first path segment) or to the whole form. */
export interface FormIssue {
    readonly message: string;
    readonly field?: string;
}

export interface FormState<Values extends object> {
    /** The raw submitted values, kept as-is for redisplay. */
    readonly values: Values;
    /** Whether the values come from a submitted form rather than a fresh page. */
    readonly submitted: boolean;
    readonly issues: readonly FormIssue[];
    readonly hasErrors: boolean;
    value<Name extends keyof Values & string>(name: Name): Values[Name];
    hasError(name: string): boolean;
    /** The field's error element, or nothing when the field is valid. */
    error(name: string): SafeHtml;
    /** The form-level errors, or nothing when there are none. */
    formError(): SafeHtml;
    /** Summary content for a top-of-form alert: field errors link to their input, form errors stay plain text. */
    summary(): SafeHtml;
    /** ARIA attributes for a field's input (`aria-invalid` and `aria-describedby`), or nothing. */
    aria(name: string): SafeHtml;
}

function issueField(issue: StandardSchemaIssue): string | undefined {
    const first = issue.path?.[0];
    if (first === undefined) return undefined;
    const key = typeof first === "object" ? first.key : first;
    return typeof key === "string" ? key : String(key);
}

function normalizeIssues(issues: readonly StandardSchemaIssue[]): readonly FormIssue[] {
    return issues.map((issue) => {
        const field = issueField(issue);
        return field === undefined ? { message: issue.message } : { message: issue.message, field };
    });
}

function joined(messages: readonly string[]): SafeHtml {
    return h`${messages.flatMap((message, index) => (index === 0 ? [message] : [h`<br>`, message]))}`;
}

/** Builds a form from raw values and already-normalized issues. */
export function formState<Values extends object>(
    values: Values,
    issues: readonly FormIssue[] = [],
    options: { submitted?: boolean } = {},
): FormState<Values> {
    const allIssues = issues.map((issue) => (issue.field === undefined ? { message: issue.message } : issue));
    const fieldMessages = (name: string) => allIssues.filter((issue) => issue.field === name).map((issue) => issue.message);
    const formMessages = allIssues.filter((issue) => issue.field === undefined).map((issue) => issue.message);
    return {
        values,
        submitted: options.submitted ?? false,
        issues: allIssues,
        hasErrors: allIssues.length > 0,
        value<Name extends keyof Values & string>(name: Name): Values[Name] {
            return values[name];
        },
        hasError(name) {
            return allIssues.some((issue) => issue.field === name);
        },
        error(name) {
            const messages = fieldMessages(name);
            if (messages.length === 0) return EMPTY;
            return h`<p class="field-error" id="${name}-error">${joined(messages)}</p>`;
        },
        formError() {
            if (formMessages.length === 0) return EMPTY;
            return h`<p class="form-error">${joined(formMessages)}</p>`;
        },
        summary() {
            if (allIssues.length === 0) return EMPTY;
            return h`${allIssues.flatMap((issue, index) => {
                const entry = issue.field === undefined ? issue.message : h`<a href="#${issue.field}">${issue.message}</a>`;
                return index === 0 ? [entry] : [h`<br>`, entry];
            })}`;
        },
        aria(name) {
            if (!allIssues.some((issue) => issue.field === name)) return EMPTY;
            return h` aria-invalid="true" aria-describedby="${name}-error"`;
        },
    };
}

export type ValidationResult<Values extends object, Output> =
    | { readonly ok: true; readonly form: FormState<Values>; readonly output: Output }
    | { readonly ok: false; readonly form: FormState<Values> };

/** Validates raw form values with a synchronous Standard Schema and keeps both sides. */
export function validateForm<Values extends object, Output>(
    schema: StandardSchemaV1<Values, Output>,
    values: Values,
): ValidationResult<Values, Output> {
    const result = schema["~standard"].validate(values);
    if (result instanceof Promise) {
        // Observe a rejection before refusing the schema, so a failing async
        // validator does not surface as an unhandled rejection.
        void result.catch(() => {});
        throw new TypeError("validateForm only supports synchronous schemas");
    }
    if (result.issues !== undefined) {
        return { ok: false, form: formState(values, normalizeIssues(result.issues), { submitted: true }) };
    }
    return { ok: true, form: formState(values, [], { submitted: true }), output: result.value };
}
