import { each } from "./dom.ts";

/* Fixed display zone from COMPOSE_PANEL_TIMEZONE (data-timezone on <html>).
 * Empty means the reader's own browser zone. Stored times stay UTC; this is
 * presentation only. */
const ZONE = (document.documentElement && document.documentElement.getAttribute("data-timezone")) || "";
let zoneFormatters: { dateTime: Intl.DateTimeFormat; time: Intl.DateTimeFormat } | null = null;

function formatters(): { dateTime: Intl.DateTimeFormat; time: Intl.DateTimeFormat } {
    if (!zoneFormatters) {
        const dateOpts: Intl.DateTimeFormatOptions = {
            year: "numeric",
            month: "2-digit",
            day: "2-digit",
            hour: "2-digit",
            minute: "2-digit",
            second: "2-digit",
            hour12: false,
        };
        const timeOpts: Intl.DateTimeFormatOptions = { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false };
        if (ZONE) {
            dateOpts.timeZone = ZONE;
            timeOpts.timeZone = ZONE;
        }
        zoneFormatters = {
            dateTime: new Intl.DateTimeFormat("sv-SE", dateOpts),
            time: new Intl.DateTimeFormat("sv-SE", timeOpts),
        };
    }
    return zoneFormatters;
}

/* Docker emits RFC3339 UTC timestamps in every log line; rewrite each to the
 * display zone. Unknown patterns are left untouched. */
const LOG_TIMESTAMP = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/g;
export function localizeLogText(text: string): string {
    const dateTime = formatters().dateTime;
    return text.replace(LOG_TIMESTAMP, (stamp) => {
        const date = new Date(stamp);
        return isNaN(date.getTime()) ? stamp : dateTime.format(date);
    });
}

/* Show times in the panel's display zone (or the reader's own) instead of UTC. */
export function localizeTime(el: Element): void {
    const date = new Date(el.getAttribute("datetime") as string);
    if (isNaN(date.getTime())) return;
    const format = formatters();
    el.textContent = el.getAttribute("data-local-time") === "full" ? format.dateTime.format(date) : format.time.format(date);
}

export function localizeTimes(): void {
    each("time[data-local-time]", localizeTime);
}
