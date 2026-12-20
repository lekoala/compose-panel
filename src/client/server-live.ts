import { localizeTime } from "./time.ts";

interface ServerPayload {
    readAt: number;
    runningContainers?: number | null;
    attentionCount?: number | null;
    statsHtml?: string | null;
    stacksHtml?: string | null;
    attentionHtml?: string | null;
    exitedHtml?: string | null;
    exitedCount?: number | null;
}

interface MeasuredZones {
    statsAt: number | null;
    stacksAt: number | null;
}

/* Live refresh of the Server page. The endpoint returns the same
 * server-rendered rows as the first render, so a column is added once and
 * every value is escaped server-side. A null section is a collection
 * failure: the last good rows stay visible and keep the time of their last
 * successful measurement, so a partial refresh is never dated as fresh.
 * Sequential setTimeout (not setInterval) so a slow read cannot overlap the
 * next one, paused while the tab is hidden, aborted on disable or page
 * hide. No history is kept. */
function applyServer(payload: ServerPayload, measured: MeasuredZones): void {
    if (payload.runningContainers !== null && payload.runningContainers !== undefined) {
        const running = document.getElementById("live-running");
        if (running) running.textContent = String(payload.runningContainers);
    }
    if (payload.attentionCount !== null && payload.attentionCount !== undefined) {
        const attentionCount = document.getElementById("live-attention");
        if (attentionCount) attentionCount.textContent = String(payload.attentionCount);
    }
    const statsBody = document.getElementById("live-stats");
    if (statsBody && payload.statsHtml !== null && payload.statsHtml !== undefined) {
        statsBody.innerHTML = payload.statsHtml;
        measured.statsAt = payload.readAt;
    }
    const stacksBody = document.getElementById("live-stacks");
    if (stacksBody && payload.stacksHtml !== null && payload.stacksHtml !== undefined) {
        stacksBody.innerHTML = payload.stacksHtml;
        measured.stacksAt = payload.readAt;
    }
    const attentionBody = document.getElementById("live-attention-rows");
    if (attentionBody && payload.attentionHtml !== null && payload.attentionHtml !== undefined) {
        attentionBody.innerHTML = payload.attentionHtml;
    }
    if (payload.exitedHtml !== null && payload.exitedHtml !== undefined) {
        const exited = document.getElementById("live-exited");
        const exitedCount = document.getElementById("live-exited-count");
        const exitedBody = document.getElementById("live-exited-rows");
        if (exitedCount) exitedCount.textContent = String(payload.exitedCount);
        if (exitedBody) exitedBody.innerHTML = payload.exitedHtml;
        if (exited) {
            if ((payload.exitedCount ?? 0) > 0) exited.removeAttribute("hidden");
            else exited.setAttribute("hidden", "");
        }
    }
}

export function wireServerLive(section: Element): void {
    const url = section.getAttribute("data-server-stats");
    const toggle = document.getElementById("server-live") as HTMLInputElement | null;
    const status = document.getElementById("server-live-status");
    if (!url || !toggle || typeof fetch !== "function") return;
    const endpoint = url;
    const liveToggle = toggle;
    let interval = parseInt(section.getAttribute("data-live-interval") ?? "", 10);
    if (!isFinite(interval) || interval < 1000) interval = 15000;

    /* The refresh does not read docker info, so the memory total the page
     * already displays is echoed back to keep the stack bars on the same
     * scale. Presentation only. */
    function statsUrl(): string {
        const stacksBody = document.getElementById("live-stacks");
        const total = stacksBody ? stacksBody.getAttribute("data-mem-total") : null;
        if (!total) return endpoint;
        return `${endpoint}${endpoint.indexOf("?") === -1 ? "?" : "&"}mem=${encodeURIComponent(total)}`;
    }
    let enabled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let controller: AbortController | null = null;
    let lastMeasured = "";
    // When each measured zone was last collected successfully. The zone may
    // be older than this payload: its rows then stay visible, undated.
    const measured: MeasuredZones = { statsAt: null, stacksAt: null };
    const timeEl = document.getElementById("live-read-at");

    function setStatus(text: string): void {
        if (status) status.textContent = text;
    }

    function missing(value: unknown): boolean {
        return value === null || value === undefined;
    }

    /* The page is dated by its oldest displayed measurement: a table kept
     * from an earlier collection must not look fresher than it is. */
    function oldestMeasurement(): number | null {
        if (measured.statsAt === null) return measured.stacksAt;
        if (measured.stacksAt === null) return measured.statsAt;
        return Math.min(measured.statsAt, measured.stacksAt);
    }

    function showMeasuredTime(at: number | null): string {
        if (!timeEl) return "";
        if (at === null) return timeEl.textContent ?? "";
        timeEl.setAttribute("datetime", new Date(at).toISOString());
        localizeTime(timeEl);
        return timeEl.textContent ?? "";
    }

    function clearTimer(): void {
        if (timer) {
            clearTimeout(timer);
            timer = null;
        }
    }
    function abortInFlight(): void {
        if (controller) {
            try {
                controller.abort();
            } catch {
                /* ignore */
            }
            controller = null;
        }
    }
    function stop(): void {
        enabled = false;
        clearTimer();
        abortInFlight();
    }

    function schedule(): void {
        clearTimer();
        if (!enabled || document.hidden) return;
        timer = setTimeout(tick, interval);
    }

    function tick(): void {
        if (!enabled || document.hidden) return;
        controller = new AbortController();
        fetch(statsUrl(), { headers: { Accept: "application/json" }, signal: controller.signal })
            .then((response): Promise<ServerPayload> | null => {
                if (response.status === 401) {
                    // The session ended: stop instead of polling forever.
                    stop();
                    liveToggle.checked = false;
                    setStatus("Session ended. Reload the page to sign in again.");
                    return null;
                }
                if (!response.ok) throw new Error(`status ${response.status}`);
                return response.json() as Promise<ServerPayload>;
            })
            .then((payload) => {
                if (!payload) return;
                applyServer(payload, measured);
                const label = showMeasuredTime(oldestMeasurement());
                lastMeasured = label;
                const partial =
                    missing(payload.statsHtml) ||
                    missing(payload.stacksHtml) ||
                    missing(payload.attentionHtml) ||
                    missing(payload.exitedHtml);
                if (partial) {
                    setStatus(label ? `Live · partial update · measurements from ${label}` : "Live · partial update");
                } else {
                    setStatus(label ? `Live · updated ${label}` : "Live · updated");
                }
                schedule();
            })
            .catch((error: unknown) => {
                if (error && (error as { name?: string }).name === "AbortError") return;
                // Keep the last good values visible, clearly marked as old.
                setStatus(lastMeasured ? `Live update failed · measurements from ${lastMeasured}` : "Live update failed.");
                schedule();
            });
    }

    liveToggle.addEventListener("change", () => {
        if (liveToggle.checked) {
            enabled = true;
            tick();
        } else {
            stop();
            setStatus("");
        }
    });
    document.addEventListener("visibilitychange", () => {
        if (document.hidden) {
            clearTimer();
            abortInFlight();
        } else if (enabled) {
            tick();
        }
    });
    window.addEventListener("pagehide", stop);
}
