import { each } from "./dom.ts";

/** Copy buttons are optional progressive enhancement; the value stays visible and selectable without JS. */
export function wireCopyButtons(): void {
    each<HTMLButtonElement>("button[data-copy]", (button) => {
        button.hidden = false;
        if (button.getAttribute("data-copy-wired") === "1") return;
        button.setAttribute("data-copy-wired", "1");
        button.addEventListener("click", () => {
            const text = button.getAttribute("data-copy") ?? "";
            const original = button.textContent || "Copy";
            const done = () => {
                button.textContent = "Copied";
                setTimeout(() => {
                    button.textContent = original;
                }, 1500);
            };
            if (navigator.clipboard?.writeText) {
                navigator.clipboard.writeText(text).then(done, () => fallbackCopy(text, done));
            } else {
                fallbackCopy(text, done);
            }
        });
    });
}

function fallbackCopy(text: string, done: () => void): void {
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.className = "clipboard-scratch";
    document.body.appendChild(area);
    area.select();
    try {
        if (document.execCommand("copy")) done();
    } finally {
        area.remove();
    }
}
