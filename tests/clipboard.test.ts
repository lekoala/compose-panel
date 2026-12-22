import { expect, test } from "bun:test";

class FakeButton {
    hidden = true;
    textContent = "Copy build script";
    private attributes = new Map<string, string>();
    private listeners = new Map<string, (() => void)[]>();

    getAttribute(name: string): string | null {
        return this.attributes.get(name) ?? null;
    }

    setAttribute(name: string, value: string): void {
        this.attributes.set(name, value);
    }

    addEventListener(type: string, handler: () => void): void {
        this.listeners.set(type, [...(this.listeners.get(type) ?? []), handler]);
    }

    click(): void {
        for (const handler of this.listeners.get("click") ?? []) handler();
    }
}

class FakeTextarea {
    value = "";
    className = "";
    removed = false;

    setAttribute(): void {}
    select(): void {}
    remove(): void {
        this.removed = true;
    }
}

test("a copy button restores its own label after repeated clicks", async () => {
    const button = new FakeButton();
    button.setAttribute("data-copy", "echo build");
    const textarea = new FakeTextarea();
    const timers: (() => void)[] = [];
    const documentValue = {
        body: { appendChild(): void {} },
        createElement: () => textarea,
        execCommand: () => true,
        querySelectorAll: (selector: string) => (selector === "button[data-copy]" ? [button] : []),
    };
    const originalSetTimeout = globalThis.setTimeout;
    Object.defineProperty(globalThis, "document", { value: documentValue, configurable: true, writable: true });
    Object.defineProperty(globalThis, "navigator", { value: {}, configurable: true, writable: true });
    globalThis.setTimeout = ((handler: () => void) => {
        timers.push(handler);
        return 1;
    }) as typeof setTimeout;
    try {
        const { wireCopyButtons } = await import("../src/client/clipboard.ts");
        wireCopyButtons();

        button.click();
        expect(button.textContent).toBe("Copied");
        button.click();
        expect(timers).toHaveLength(2);
        for (const restore of timers) restore();
        expect(button.textContent).toBe("Copy build script");
        expect(textarea.removed).toBe(true);
    } finally {
        globalThis.setTimeout = originalSetTimeout;
    }
});
