import { mergeAssets, scriptAsset, styleAsset, type Asset } from "./framework/assets.ts";
import { h, scriptTags, styleLinks, type SafeHtml } from "./framework/html.ts";
import { VERSION } from "./web/version.ts";

/**
 * A small ⓘ for secondary details, kept out of the page until asked for.
 * Native popover: works without JavaScript, on touch and with the keyboard.
 * The browser's top layer escapes clipping ancestors. app.js enhances placement
 * near the button; without it the browser centers the popover. Text is escaped.
 */
export function infoTip(text: string, label = "More information"): SafeHtml {
    const id = `info-${crypto.randomUUID()}`;
    return h`<span class="info"><button type="button" popovertarget="${id}" aria-label="${label}">i</button><span id="${id}" class="info-body" popover>${text}</span></span>`;
}

export type NoteKind = "info" | "success" | "warn" | "error";

/** A message box. A string `text` is escaped; a SafeHtml value must come from trusted templates. */
export function note(kind: NoteKind, text: string | SafeHtml, options: { title?: string; id?: string } = {}): SafeHtml {
    const role = kind === "error" ? h` role="alert"` : "";
    const id = options.id ? h` id="${options.id}"` : "";
    const title = options.title ? h`<strong>${options.title}</strong> ` : "";
    return h`<div class="note note-${kind}"${id}${role}>${title}${text}</div>`;
}

/** The primary sections of the panel, in navigation order. */
export type NavSection = "stacks" | "containers" | "updates" | "server" | "audit" | "access" | "about";

export interface NavigationOptions {
    /** Valid stack names (from `listStacks`), shown as a switcher. Names only, no state. */
    stacks: string[];
    /** The section the current page belongs to, marked `aria-current`. */
    section: NavSection;
    /** The stack being viewed, when the page is about one stack. */
    stack?: string;
}

export interface DocumentOptions {
    /** When set, the header renders an authenticated sign-out form using this CSRF token. */
    logoutCsrf?: string;
    /** How the panel is reached, shown in the footer (e.g. "127.0.0.1:5081 (loopback)"). */
    access?: string;
    /**
     * Optional operator-set instance name (e.g. the server host name), shown in
     * the browser tab so several open panels can be told apart. Never user
     * input; escaped before output.
     */
    instanceName?: string;
    /** Same-origin scripts to load with defer (e.g. "/app.js"). */
    scripts?: string[];
    /**
     * IANA display time zone (e.g. "Europe/Brussels"). When absent, the client
     * uses the reader's browser zone. Never user input; escaped before output.
     */
    timezone?: string;
    /** Standalone centered page without header and footer (sign-in, signed out). */
    bare?: boolean;
    /** When set, renders the authenticated navigation sidebar. */
    nav?: NavigationOptions;
    /**
     * Reload the page after this many seconds. Used while a background image
     * check runs, so the result is shown without JavaScript; the server keeps
     * the refresh off every other page.
     */
    refreshSeconds?: number;
}

const NAV_SECTIONS: readonly [NavSection, string, string][] = [
    ["stacks", "/", "Stacks"],
    ["containers", "/containers", "Containers"],
    ["updates", "/updates", "Updates"],
    ["server", "/server", "Server"],
    ["audit", "/audit", "Activity log"],
    ["access", "/access", "Access"],
    ["about", "/about", "About"],
];

/**
 * Authenticated navigation. Sections and the stack list are server-rendered
 * links; the disclosure starts closed (app.js opens it on wide screens) and
 * the local search is progressive enhancement. Only names are shown: no
 * state, counter or badge here.
 */
export function renderSidebar(nav: NavigationOptions): SafeHtml {
    const sections = h`${NAV_SECTIONS.map(([key, href, label]) => {
        const current = key === nav.section ? h` aria-current="page"` : "";
        return h`<a href="${href}"${current}>${label}</a>`;
    })}`;
    const hasStacks = nav.stacks.length > 0;
    const items = h`${nav.stacks.map((name) => {
        const current = name === nav.stack;
        return h`<li${current ? h` class="is-current"` : ""}><a href="/stacks/${encodeURIComponent(name)}"${current ? h` aria-current="page"` : ""}>${name}</a></li>`;
    })}`;
    const search = hasStacks
        ? h`<input type="search" class="nav-search" id="nav-search" placeholder="Filter stacks" aria-label="Filter stacks" autocomplete="off" spellcheck="false" data-nav-search>`
        : "";
    const list = hasStacks
        ? h`<ul class="nav-list" id="nav-list">${items}</ul><p class="nav-empty muted" id="nav-empty" hidden>No stack matches.</p>`
        : h`<p class="nav-empty muted">No stacks yet.</p>`;
    return h`<details class="sidebar">
<summary class="sidebar-summary">Navigation</summary>
<div class="sidebar-body">
<nav class="nav-sections" aria-label="Sections">${sections}</nav>
<div class="nav-stacks"><p class="nav-heading">Your stacks</p>${search}${list}</div>
</div>
</details>`;
}

/** The panel stylesheet, declared once by the document layout. */
const LAYOUT_ASSETS: readonly Asset[] = [styleAsset("/styles.css")];

export function documentHtml(title: string, content: SafeHtml, options: DocumentOptions = {}): SafeHtml {
    const scriptAssets = (options.scripts ?? (options.nav ? ["/app.js"] : [])).map(scriptAsset);
    const assets = mergeAssets(LAYOUT_ASSETS, scriptAssets, content.assets);
    const logout = options.logoutCsrf
        ? h`<div class="session"><form method="post" action="/logout" class="logout"><input type="hidden" name="csrf" value="${options.logoutCsrf}"><button type="submit" class="btn btn-quiet">Sign out</button></form></div>`
        : "";
    const timezone = options.timezone ? h` data-timezone="${options.timezone}"` : "";
    const refresh =
        options.refreshSeconds && options.refreshSeconds > 0
            ? h`<meta http-equiv="refresh" content="${Math.min(Math.floor(options.refreshSeconds), 60)}">`
            : "";
    const main = h`<main>${content}</main>`;
    const shell = h`<div class="shell">
    <header><a href="/" class="brand"><img src="/brand-mark.svg" alt="" width="20" height="20">Compose Panel</a>${logout}</header>
    ${options.nav ? h`<div class="layout"><aside class="sidebar-wrap">${renderSidebar(options.nav)}</aside>${main}</div>` : main}
    <footer>Compose Panel ${VERSION}${options.access ? h` · ${options.access}` : ""}</footer>
  </div>`;
    const bodyContent = options.bare ? h`<main class="bare">${content}</main>` : shell;
    // Styles stay in the head; scripts run after the markup is parsed.
    const scriptBlock = assets.some((asset) => asset.kind !== "style") ? h`\n  ${scriptTags(assets)}` : "";
    return h`<!doctype html>
<html lang="en"${timezone}>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="theme-color" media="(prefers-color-scheme: light)" content="#F4F4F2">
  <meta name="theme-color" media="(prefers-color-scheme: dark)" content="#0E0E10">
  ${refresh}
  <title>${title}${options.instanceName ? h` · ${options.instanceName}` : ""} · Compose Panel</title>
  ${styleLinks(assets)}
  <link id="favicon-svg" rel="icon" href="/favicon.svg" type="image/svg+xml">
  <link rel="apple-touch-icon" href="/apple-touch-icon.png">
</head>
<body>
  ${bodyContent}${scriptBlock}
</body>
</html>`;
}

/** A simple page with a heading, a message and a way back. */
export function messagePage(
    title: string,
    message: string,
    back: { href: string; label: string },
    options: DocumentOptions = {},
): SafeHtml {
    const content = h`<h1>${title}</h1><p class="lead">${message}</p><p><a href="${back.href}">${back.label}</a></p>`;
    return documentHtml(title, options.bare ? h`<div class="login card">${content}</div>` : content, options);
}

export function loginPage(options: { csrf: string; error?: string | null; instanceName?: string }): SafeHtml {
    const error = options.error ? note("error", options.error) : "";
    const body = h`<div class="login card">
<picture><source media="(prefers-color-scheme: dark)" srcset="/icon-boot-on-dark.svg"><img src="/icon-boot-on-light.svg" alt="" width="64" height="64" class="login-mark"></picture>
<h1>Compose Panel</h1>
<p class="muted">Sign in to manage your stacks.</p>${error}
<form method="post" action="/login" class="form">
  <input type="hidden" name="csrf" value="${options.csrf}">
  <label>Username <input name="user" type="text" autocomplete="username" autocapitalize="none" spellcheck="false" required autofocus></label>
  <label>Password <input name="password" type="password" autocomplete="current-password" required></label>
  <button type="submit" class="btn btn-primary">Sign in</button>
</form>
</div>`;
    return documentHtml("Sign in", body, { bare: true, instanceName: options.instanceName });
}

/** Label/value row shared by the detail tables. */
export function detailRow(label: string, value: SafeHtml): SafeHtml {
    return h`<tr><th scope="row">${label}</th><td>${value}</td></tr>`;
}

export function htmlResponse(body: SafeHtml, status = 200): Response {
    return new Response(body.markup, {
        status,
        headers: {
            "Content-Type": "text/html; charset=utf-8",
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
            // Not "no-referrer": with it, browsers send `Origin: null` on the
            // panel's own form posts, which the strict Origin check must refuse.
            // "same-origin" sends the real origin to the panel and nothing to
            // other sites.
            "Referrer-Policy": "same-origin",
            "X-Frame-Options": "DENY",
            Vary: "Cookie",
            "Content-Security-Policy":
                "default-src 'none'; style-src 'self'; script-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
        },
    });
}
