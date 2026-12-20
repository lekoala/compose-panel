import { each } from "./dom.ts";

/* Mark the clicked button as busy and block a double submit. */
export function wireBusyButtons(): void {
    each<HTMLFormElement>("form", (form) => {
        const button = form.querySelector("button[data-busy-label]") as HTMLButtonElement | null;
        if (!button) return;
        form.addEventListener("submit", () => {
            // Defer so the browser still submits the form normally.
            setTimeout(() => {
                button.disabled = true;
                button.textContent = button.getAttribute("data-busy-label");
            }, 0);
        });
    });
}

/* Warn before leaving the editor with unsaved changes; Ctrl/Cmd+S saves. */
export function wireEditor(form: Element): void {
    let dirty = false;
    let submitting = false;
    form.addEventListener("input", () => {
        dirty = true;
    });
    form.addEventListener("submit", () => {
        submitting = true;
    });
    window.addEventListener("beforeunload", (event) => {
        if (dirty && !submitting) {
            event.preventDefault();
            (event as BeforeUnloadEvent).returnValue = "";
        }
    });
    form.addEventListener("keydown", (event) => {
        const e = event as KeyboardEvent;
        if ((e.ctrlKey || e.metaKey) && (e.key === "s" || e.key === "S")) {
            e.preventDefault();
            const submit = (form as HTMLFormElement).requestSubmit;
            if (typeof submit === "function") (form as HTMLFormElement).requestSubmit();
        }
    });
    Array.prototype.forEach.call(form.querySelectorAll("textarea[data-code]"), (area: Element) => wireIndent(area as HTMLTextAreaElement));
    Array.prototype.forEach.call(form.querySelectorAll("textarea[data-sensitive]"), (area: Element) =>
        maskSensitive(area as HTMLTextAreaElement),
    );
    const actions = form.querySelector(".form-actions");
    if (actions) {
        const hint = document.createElement("p");
        hint.className = "muted keys";
        hint.textContent = "Tab indents. Press Esc, then Tab, to leave a field. Ctrl+S (⌘S) saves.";
        if (actions.parentNode) actions.parentNode.insertBefore(hint, actions.nextSibling);
    }
}

/* Tab inserts two spaces (YAML forbids tab indentation). Esc releases the
 * next Tab so keyboard users can still leave the field. */
function wireIndent(area: HTMLTextAreaElement): void {
    let release = false;
    area.addEventListener("keydown", (event) => {
        const e = event as KeyboardEvent;
        if (e.key === "Escape") {
            release = true;
            return;
        }
        if (e.key !== "Tab" || e.ctrlKey || e.altKey || e.metaKey || e.shiftKey || release) {
            if (e.key !== "Shift") release = false;
            return;
        }
        e.preventDefault();
        // execCommand keeps the browser's undo history; fall back if unsupported.
        if (!document.execCommand || !document.execCommand("insertText", false, "  ")) {
            area.setRangeText("  ", area.selectionStart, area.selectionEnd, "end");
            area.dispatchEvent(new Event("input", { bubbles: true }));
        }
    });
    area.addEventListener("blur", () => {
        release = false;
    });
}

/* Hide secret values until asked, e.g. when the screen is shared. The field
 * is only hidden, not removed, so the form still submits it unchanged. */
function maskSensitive(area: HTMLTextAreaElement): void {
    if (!area.value) return;
    const lines = area.value.split("\n").filter((line) => line.trim() !== "").length;
    const button = document.createElement("button");
    button.type = "button";
    button.className = "btn reveal";
    button.textContent = "Show values (" + lines + " line" + (lines === 1 ? "" : "s") + ")";
    area.hidden = true;
    if (area.parentNode) area.parentNode.insertBefore(button, area);
    button.addEventListener("click", () => {
        area.hidden = false;
        button.remove();
        area.focus();
    });
}

/* A select marked data-auto-submit submits its form on change; the
 * fallback button is only needed without JavaScript. */
export function wireAutoSubmit(): void {
    each<HTMLSelectElement>("select[data-auto-submit]", (select) => {
        const form = select.form;
        if (!form) return;
        const fallback = form.querySelector("[data-auto-submit-fallback]") as HTMLElement | null;
        if (fallback) fallback.hidden = true;
        select.addEventListener("change", () => {
            form.submit();
        });
    });
}
