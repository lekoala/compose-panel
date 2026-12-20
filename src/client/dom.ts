/** Shared DOM helpers for the progressive-enhancement client script. */

export const MAX_OUTPUT_CHARS = 256 * 1024;

export function each<T extends Element = Element>(selector: string, fn: (element: T) => void): void {
    if (typeof document.querySelectorAll !== "function") return;
    Array.prototype.forEach.call(document.querySelectorAll(selector), (element: Element) => fn(element as T));
}

/* Append text and keep the view pinned to the end only if the reader was
 * already there, so scrolling up to read earlier lines is not interrupted. */
export function appendText(pre: HTMLElement, text: string, maxChars: number): void {
    const distance = pre.scrollHeight - pre.scrollTop - pre.clientHeight;
    const stick = !(distance > 24);
    pre.textContent = (pre.textContent ?? "") + text;
    if (pre.textContent.length > maxChars) {
        pre.textContent = pre.textContent.slice(pre.textContent.length - maxChars);
    }
    if (stick) pre.scrollTop = pre.scrollHeight;
}
