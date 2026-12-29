import { appendText, each, MAX_OUTPUT_CHARS } from "./dom.ts";

const FAVICON_IDLE = "/favicon.svg";
const BASE_TITLE = document.title;

function activeIcon(): string {
    let dark = false;
    try {
        dark = window.matchMedia("(prefers-color-scheme: dark)").matches;
    } catch {
        /* keep the light variant */
    }
    return dark ? "/icon-active-on-dark.svg" : "/icon-active-on-light.svg";
}

/* Swap the tab icon while an operation runs. Firefox animates the SVG;
 * other browsers show its first frame, so the title also gets a marker. */
function setBusy(busy: boolean): void {
    const link = document.getElementById("favicon-svg");
    if (link) link.setAttribute("href", busy ? activeIcon() : FAVICON_IDLE);
    document.title = busy ? `● ${BASE_TITLE}` : BASE_TITLE;
}

const STATUS_LABELS: Record<string, string> = {
    running: "Running",
    succeeded: "Succeeded",
    failed: "Failed",
    unknown: "Outcome unknown",
    refused: "Refused",
    intervention: "Intervention required",
};

function duration(ms: number): string {
    const s = Math.max(0, Math.round(ms / 1000));
    return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${s % 60} s`;
}

interface OperationSnapshot {
    endedAt?: number;
    startedAt?: number;
    exitCode?: number | null;
    timedOut?: boolean;
    source?: string;
    truncated?: boolean;
    status?: string;
    output?: string;
}

/* Keep in sync with operationDetails() in src/html.ts. */
function details(snap: OperationSnapshot): string {
    const parts: string[] = [];
    if (typeof snap.endedAt === "number" && typeof snap.startedAt === "number")
        parts.push(`took ${duration(snap.endedAt - snap.startedAt)}`);
    if (snap.exitCode !== null && snap.exitCode !== undefined) parts.push(`exit code ${snap.exitCode}`);
    if (snap.timedOut)
        parts.push(
            snap.source
                ? "stopped waiting at the time limit — the action may still be running in the container, so check it before retrying"
                : "stopped at the time limit — the operation may still be applying changes, so check the stack before retrying",
        );
    if (snap.truncated) parts.push("output shortened (only the most recent part is kept)");
    return parts.join(" · ");
}

export function wireOperation(section: Element): void {
    const url = section.getAttribute("data-op-stream");
    const status = document.getElementById("op-status");
    const meta = document.getElementById("op-meta");
    const output = document.getElementById("op-output");
    const note = document.getElementById("op-live-note");
    const refresh = document.getElementById("op-refresh");
    const busyNote = document.getElementById("op-busy-note");
    const initialStatus = section.getAttribute("data-op-status");
    let source: EventSource | null = null;
    let open = true;
    if (!url || typeof EventSource === "undefined") return;
    if (!status || !output) return;
    const statusEl = status;
    const outputEl = output;
    if (initialStatus !== "running") return; // Historical output is already rendered.
    if (note) note.hidden = false;
    setBusy(true);
    source = new EventSource(url);
    const activeSource = source;
    activeSource.addEventListener("snapshot", (event) => {
        try {
            const snap = JSON.parse((event as MessageEvent).data) as OperationSnapshot;
            if (typeof snap.output === "string") outputEl.textContent = snap.output;
            renderStatus(snap);
        } catch {
            /* keep the server-rendered content */
        }
    });
    activeSource.addEventListener("output", (event) => {
        try {
            const frame = JSON.parse((event as MessageEvent).data) as { text: string };
            appendText(outputEl, frame.text, MAX_OUTPUT_CHARS);
        } catch {
            /* invalid frame */
        }
    });
    activeSource.addEventListener("done", (event) => {
        try {
            renderStatus(JSON.parse((event as MessageEvent).data) as OperationSnapshot);
        } catch {
            /* ignore */
        }
        finish();
    });
    activeSource.onerror = () => {
        // EventSource retries on its own; the server also times out idle streams.
        // No 401 handling here (EventSource never exposes the status): an
        // expired session closes the stream server-side at the next
        // heartbeat, which surfaces as an error and a retry that stays
        // unauthenticated until the reader signs in again.
    };
    function renderStatus(snap: OperationSnapshot): void {
        const state = snap.status || "unknown";
        let text: string;
        statusEl.textContent = STATUS_LABELS[state] || state;
        statusEl.className = `state state-${state}`;
        if (meta) {
            text = details(snap);
            meta.textContent = text ? ` · ${text}` : "";
        }
        if (state !== "running") finish();
    }
    function finish(): void {
        if (!open) return;
        open = false;
        try {
            source?.close();
        } catch {
            /* ignore */
        }
        setBusy(false);
        if (note) note.hidden = true;
        if (busyNote) busyNote.hidden = true;
        if (refresh) refresh.hidden = false;
        // Unlock the actions; those blocked by the stack state stay locked
        // until a reload shows the new state.
        each<HTMLButtonElement>("[data-op-button]", (button) => {
            if (!button.hasAttribute("data-state-locked")) button.disabled = false;
        });
        each<HTMLTextAreaElement>("[data-op-input]", (input) => {
            if (!input.hasAttribute("data-state-locked")) input.disabled = false;
        });
    }
}
