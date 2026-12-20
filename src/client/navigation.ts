import { each } from "./dom.ts";

/* Navigation drawer: the sidebar renders closed everywhere. On wide
 * screens it is opened (the toggle is hidden there by CSS); on small
 * screens it stays a native <details> disclosure opening as an overlay,
 * with Escape and outside-tap dismissal as enhancement. Without
 * JavaScript the menu stays usable, collapsed into its toggle. */
export function wireNavDrawer(): void {
    const sidebar = document.querySelector("details.sidebar") as HTMLDetailsElement | null;
    if (!sidebar) return;
    const drawer = sidebar;
    let mobile: MediaQueryList | null;
    try {
        mobile = window.matchMedia("(max-width: 52rem)");
    } catch {
        mobile = null;
    }
    if (!mobile) return;
    const query = mobile;
    function syncNavigation(): void {
        drawer.open = !query.matches;
    }
    const legacy = query as MediaQueryList & { addListener?: (listener: () => void) => void };
    if (typeof query.addEventListener === "function") query.addEventListener("change", syncNavigation);
    else if (typeof legacy.addListener === "function") legacy.addListener(syncNavigation);
    syncNavigation();
    // Dismissal only applies where the toggle exists: on desktop the
    // menu has no visible way to reopen once closed.
    document.addEventListener("keydown", (event) => {
        const e = event as KeyboardEvent;
        if (e.key !== "Escape" || !query.matches || !drawer.open) return;
        drawer.open = false;
    });
    document.addEventListener("click", (event) => {
        if (!query.matches || !drawer.open) return;
        if (drawer.contains(event.target as Node)) return;
        drawer.open = false;
    });
}

/* Native popovers handle dismissal and keyboard access. Place the open tip
 * near its button, keeping it inside the viewport even in clipped tables. */
export function wireInfoTips(): void {
    function place(tip: HTMLElement): void {
        const parent = tip.parentElement;
        if (!parent) return;
        const button = parent.querySelector("button");
        if (!button) return;
        const anchor = button.getBoundingClientRect();
        const gap = 8;
        tip.style.margin = "0";
        tip.style.inset = "auto";
        const box = tip.getBoundingClientRect();
        const width = document.documentElement.clientWidth;
        const height = document.documentElement.clientHeight;
        const left = Math.max(gap, Math.min(anchor.left, width - box.width - gap));
        let top = anchor.bottom + gap;
        if (top + box.height > height - gap) top = anchor.top - box.height - gap;
        top = Math.max(gap, Math.min(top, height - box.height - gap));
        tip.style.left = `${left}px`;
        tip.style.top = `${top}px`;
    }
    each<HTMLElement>(".info-body[popover]", (tip) => {
        tip.addEventListener("toggle", (event) => {
            if ((event as Event & { newState?: string }).newState === "open") place(tip);
        });
    });
    function reposition(): void {
        each<HTMLElement>(".info-body:popover-open", place);
    }
    window.addEventListener("resize", reposition);
    document.addEventListener("scroll", reposition, true);
}

export function wireNavSearch(): void {
    const input = document.querySelector("[data-nav-search]") as HTMLInputElement | null;
    const list = document.getElementById("nav-list");
    const empty = document.getElementById("nav-empty");
    if (!input) return;
    const searchInput = input;
    const items: HTMLElement[] = list ? Array.prototype.slice.call(list.querySelectorAll("li")) : [];
    const rows: HTMLElement[] = [];
    each<HTMLAnchorElement>("tbody tr a.stack-name", (link) => {
        const row = link.closest ? link.closest("tr") : null;
        if (row) rows.push(row);
    });
    function apply(): void {
        const query = searchInput.value.trim().toLowerCase();
        let shown = 0;
        items.forEach((item) => {
            const match = query === "" || (item.textContent ?? "").toLowerCase().indexOf(query) !== -1;
            item.hidden = !match;
            if (match) shown += 1;
        });
        if (empty) empty.hidden = query === "" || shown !== 0;
        rows.forEach((row) => {
            const name = ((row.querySelector("a.stack-name") || row).textContent ?? "").toLowerCase();
            row.hidden = query !== "" && name.indexOf(query) === -1;
        });
    }
    input.addEventListener("input", apply);
    input.addEventListener("search", apply);
}
