/* Self-update (ADR 0018): the panel goes away while its container is
 * recreated. Poll the health probe and reload once it answers again after
 * an outage, or after a while if it never went down (the updater is still
 * verifying, or it refused). Without JS, reload the page by hand. */
export function wireSelfUpdateWait(): void {
    const startedAt = Date.now();
    let wentDown = false;
    function tick(): void {
        fetch("/health/live", { cache: "no-store" })
            .then((response) => {
                if (!response.ok) throw new Error(`status ${response.status}`);
                if (wentDown || Date.now() - startedAt > 20000) {
                    window.location.reload();
                    return;
                }
                setTimeout(tick, 2000);
            })
            .catch(() => {
                wentDown = true;
                setTimeout(tick, 2000);
            });
    }
    setTimeout(tick, 2000);
}

/* Docker maintenance (ADR 0040): while a prune runs, show how long it has
 * been running and poll its status; reload on the card once it ends (or
 * once another run replaced it), so the outcome replaces the running note.
 * A signed-out session stops the observation instead of retrying. Without
 * JS, the Refresh status button does the same by hand. */
export function wireMaintenanceWait(section: Element): void {
    const statusUrl = section.getAttribute("data-maintenance-wait");
    const startedAt = Number(section.getAttribute("data-started-at"));
    const elapsed = section.querySelector("[data-maintenance-elapsed]") as HTMLElement | null;
    const hint = section.querySelector("[data-maintenance-hint]") as HTMLElement | null;
    let stopped = false;
    let clock: ReturnType<typeof setInterval> | null = null;
    // Without a wait URL there is nothing to poll; do not register page handlers.
    if (!statusUrl) return;
    const endpoint = statusUrl;
    if (hint && hint.getAttribute("data-live-text")) hint.textContent = hint.getAttribute("data-live-text");
    function stop(): void {
        stopped = true;
        if (clock) clearInterval(clock);
        clock = null;
    }
    function showOutcome(): void {
        stop();
        // A hash-only change does not reload: reload in place when already
        // on the plain page, else load the card.
        if (window.location.pathname === "/server" && !window.location.search) window.location.reload();
        else window.location.replace("/server#maintenance");
    }
    function signedOut(): void {
        stop();
        if (elapsed) elapsed.textContent = "";
        if (hint && hint.getAttribute("data-signed-out-text")) hint.textContent = hint.getAttribute("data-signed-out-text");
    }
    function showElapsed(): void {
        if (!elapsed || !startedAt) return;
        const seconds = Math.max(0, Math.floor((Date.now() - startedAt) / 1000));
        const minutes = Math.floor(seconds / 60);
        elapsed.textContent = ` · running for ${minutes > 0 ? `${minutes} min ` : ""}${seconds % 60} s`;
    }
    function poll(): void {
        if (stopped) return;
        // `manual`: a sign-in redirect must not be followed and parsed.
        fetch(endpoint, { cache: "no-store", redirect: "manual", headers: { Accept: "application/json" } })
            .then((response) => {
                if (stopped) return;
                if (response.type === "opaqueredirect" || response.status === 401 || response.status === 403) {
                    signedOut();
                    return;
                }
                if (!response.ok) throw new Error(`status ${response.status}`);
                return response.json().then((payload: { status?: string; startedAt?: number }) => {
                    if (stopped) return;
                    if (payload.status !== "running" || payload.startedAt !== startedAt) showOutcome();
                    else setTimeout(poll, 3000);
                });
            })
            .catch(() => {
                if (!stopped) setTimeout(poll, 5000);
            });
    }
    showElapsed();
    clock = setInterval(showElapsed, 1000);
    setTimeout(poll, 3000);
    window.addEventListener("pagehide", stop);
    // A page restored from the back/forward cache keeps its stopped state:
    // read the current state from the server instead of a stale card.
    window.addEventListener("pageshow", (event) => {
        if ((event as PageTransitionEvent).persisted) window.location.reload();
    });
}
