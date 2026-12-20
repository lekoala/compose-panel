import { MAX_OUTPUT_CHARS } from "./dom.ts";
import { localizeLogText } from "./time.ts";

/* A Docker log line: an optional Compose service column (`web-1  | `), then
 * an optional timestamp. Anything else is message. */
const LOG_PREFIX = /^(?:[A-Za-z0-9][\w.-]*\s*\| )?(?:\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z ?)?/;

interface LogView {
    append(text: string): void;
    replace(text: string): void;
}

/* Render log text as one row per line: a muted header above a full-width
 * message. A prefix equal to the previous line's (a stack trace, a burst in
 * the same second) is kept for copying but not shown. textContent stays
 * exactly the original text. */
function logView(pre: HTMLElement, maxChars: number): LogView {
    let lastPrefix: string | null = null;
    let total = 0;

    function row(line: string, eol: boolean): HTMLElement {
        const match = LOG_PREFIX.exec(line);
        const prefix = match?.[0] ?? "";
        const shown = localizeLogText(prefix);
        const element = document.createElement("span");
        element.className = "log-line";
        if (shown) {
            const head = document.createElement("span");
            head.className = shown === lastPrefix ? "log-prefix log-same" : "log-prefix";
            head.textContent = shown;
            element.appendChild(head);
        }
        const message = document.createElement("span");
        message.className = "log-message";
        message.textContent = localizeLogText(line.slice(prefix.length));
        element.appendChild(message);
        if (eol) {
            const end = document.createElement("span");
            end.className = "log-eol";
            end.textContent = "\n";
            element.appendChild(end);
        }
        lastPrefix = shown;
        return element;
    }

    function add(text: string): void {
        const lines = text.split("\n");
        for (let i = 0; i < lines.length; i++) {
            if (i === lines.length - 1 && lines[i] === "") break;
            const line = lines[i];
            if (line === undefined) continue;
            const element = row(line, i < lines.length - 1);
            total += element.textContent?.length ?? 0;
            pre.appendChild(element);
        }
        while (total > maxChars && pre.firstChild) {
            total -= pre.firstChild.textContent?.length ?? 0;
            pre.removeChild(pre.firstChild);
        }
        // The first visible row always shows its prefix.
        const firstRow = pre.firstChild as HTMLElement | null;
        const firstHead = firstRow?.firstChild as HTMLElement | null;
        if (firstHead && firstHead.className === "log-prefix log-same") {
            firstHead.className = "log-prefix";
        }
    }

    return {
        append(text: string): void {
            const distance = pre.scrollHeight - pre.scrollTop - pre.clientHeight;
            const stick = !(distance > 24);
            add(text);
            if (stick) pre.scrollTop = pre.scrollHeight;
        },
        replace(text: string): void {
            pre.textContent = "";
            lastPrefix = null;
            total = 0;
            add(text);
            pre.scrollTop = pre.scrollHeight;
        },
    };
}

/* Log endpoints answer plain text, including their failures. A sign-in
 * redirect or an HTML error page must never be rendered as log content. */
function plainTextResponse(response: Response): Promise<string> {
    const contentType = response.headers && typeof response.headers.get === "function" ? response.headers.get("content-type") || "" : "";
    if (response.redirected || !response.ok || contentType.toLowerCase().indexOf("text/plain") !== 0) {
        throw new Error("unexpected log response");
    }
    return response.text();
}

export function wireLogs(section: Element): void {
    const snapshot = section.getAttribute("data-logs-snapshot");
    const url = section.getAttribute("data-logs-stream");
    const service = document.getElementById("logs-service") as HTMLSelectElement | null;
    const tail = document.getElementById("logs-tail") as HTMLSelectElement | null;
    const refresh = document.getElementById("logs-refresh") as HTMLButtonElement | null;
    const follow = document.getElementById("logs-follow") as HTMLButtonElement | null;
    const stop = document.getElementById("logs-stop") as HTMLButtonElement | null;
    const status = document.getElementById("logs-status");
    const output = document.getElementById("logs-output");
    let source: EventSource | null = null;
    let carry = "";
    let snapshotRequest = 0;
    if (!url || typeof EventSource === "undefined") return;
    if (!follow || !stop || !output) return;
    const followButton = follow;
    const stopButton = stop;
    const outputEl = output;
    const view = logView(outputEl, MAX_OUTPUT_CHARS);

    function setStatus(text: string): void {
        if (status) status.textContent = text;
    }

    /* Current selection, as the server validates it (ADR 0020). */
    function selection(): string {
        const params: string[] = [];
        if (service && service.value) params.push(`service=${encodeURIComponent(service.value)}`);
        if (tail && tail.value) params.push(`tail=${encodeURIComponent(tail.value)}`);
        return params.length > 0 ? `?${params.join("&")}` : "";
    }

    /* History: the last lines, one bounded request, no process left running. */
    function loadSnapshot(): void {
        if (!snapshot || typeof fetch !== "function") return;
        const request = ++snapshotRequest;
        setStatus("Loading recent lines…");
        fetch(snapshot + selection(), { headers: { Accept: "text/plain" } })
            .then(plainTextResponse)
            .then((text) => {
                if (source || request !== snapshotRequest) return;
                view.replace(text);
                setStatus("Not following.");
            })
            .catch(() => {
                if (source || request !== snapshotRequest) return;
                setStatus("Could not read the logs. Reload the page to try again.");
            });
    }

    function shutdown(reloadSnapshot: boolean): void {
        if (carry) {
            view.append(carry);
            carry = "";
        }
        if (source) {
            try {
                source.close();
            } catch {
                /* ignore */
            }
            source = null;
        }
        followButton.disabled = false;
        if (refresh) refresh.disabled = false;
        stopButton.disabled = true;
        if (reloadSnapshot) loadSnapshot();
    }

    function openFollow(): void {
        let opened = false;
        if (source) return;
        // A history read started before the follow is older than the live
        // stream and must not overwrite it when it finishes later.
        snapshotRequest += 1;
        view.replace("");
        setStatus("Connecting…");
        followButton.disabled = true;
        if (refresh) refresh.disabled = true;
        stopButton.disabled = false;
        const stream = new EventSource(url + selection());
        source = stream;
        stream.addEventListener("replay", (event) => {
            let payload: { text?: unknown; truncated?: boolean } | null;
            opened = true;
            try {
                payload = JSON.parse((event as MessageEvent).data) as { text?: unknown; truncated?: boolean } | null;
            } catch {
                payload = null;
            }
            carry = "";
            view.replace(payload && typeof payload.text === "string" ? payload.text : "");
            setStatus(
                payload && payload.truncated
                    ? "Following live. Older lines were dropped to stay within the size limit."
                    : "Following live.",
            );
        });
        stream.addEventListener("chunk", (event) => {
            // Buffer partial lines so a timestamp split across SSE frames is
            // reassembled and localized only once.
            let incoming: unknown;
            try {
                incoming = (JSON.parse((event as MessageEvent).data) as { text?: unknown } | null)?.text;
            } catch {
                return;
            }
            if (typeof incoming !== "string") return;
            carry += incoming;
            const newline = carry.lastIndexOf("\n");
            if (newline >= 0) {
                view.append(carry.slice(0, newline + 1));
                carry = carry.slice(newline + 1);
            }
        });
        stream.addEventListener("end", (event) => {
            setStatus((event as MessageEvent).data || "The log stream ended.");
            shutdown(false);
        });
        stream.onerror = () => {
            if (source && source.readyState === 2) {
                // CLOSED: the server refused the stream (not a dropped connection).
                setStatus(
                    opened
                        ? "The connection was closed. Click Follow live to reconnect."
                        : "Could not start following logs. Reload the page: any problem with Docker or this stack is shown at the top.",
                );
                shutdown(false);
                return;
            }
            setStatus("Connection lost. Reconnecting…");
        };
    }

    followButton.addEventListener("click", openFollow);
    if (refresh)
        refresh.addEventListener("click", () => {
            if (!source) loadSnapshot();
        });
    /* In-place refresh like Refresh: without JavaScript the form submits
     * natively to the plain-text snapshot. */
    const form = document.getElementById("logs-form") as HTMLFormElement | null;
    if (form)
        form.addEventListener("submit", (event) => {
            event.preventDefault();
            if (!source) loadSnapshot();
        });
    stopButton.addEventListener("click", () => {
        setStatus("Stopped following.");
        shutdown(false);
    });
    /* A new selection applies to the next read: stop the current follow
     * rather than mixing selections in one stream. */
    function reselect(): void {
        if (source) {
            setStatus("Selection changed. Follow live again for the new selection.");
            shutdown(false);
        }
    }
    if (service) service.addEventListener("change", reselect);
    if (tail) tail.addEventListener("change", reselect);
    window.addEventListener("pagehide", () => {
        shutdown(false);
    });
    // Show history on open, without starting a permanent follow.
    loadSnapshot();
}

/* Read-only log snapshot for one container: a single bounded fetch, re-run
 * on demand. There is no follow and no action on the container. */
export function wireContainerLogs(section: Element): void {
    const url = section.getAttribute("data-container-logs");
    const output = document.getElementById("container-logs-output");
    const status = document.getElementById("container-logs-status");
    const refresh = document.getElementById("container-logs-refresh") as HTMLButtonElement | null;
    if (!url || !output || typeof fetch !== "function") return;
    const endpoint = url;
    const view = logView(output, MAX_OUTPUT_CHARS);
    let snapshotRequest = 0;
    function load(): void {
        const request = ++snapshotRequest;
        if (status) status.textContent = "Loading recent lines…";
        fetch(endpoint, { headers: { Accept: "text/plain" } })
            .then(plainTextResponse)
            .then((text) => {
                if (request !== snapshotRequest) return;
                view.replace(text);
                if (status) status.textContent = "Read only: the panel never follows or restarts this container.";
            })
            .catch(() => {
                if (request !== snapshotRequest) return;
                if (status) status.textContent = "Could not read the logs. Reload the page to try again.";
            });
    }
    if (refresh) refresh.addEventListener("click", load);
    load();
}
