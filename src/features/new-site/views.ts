import type { FormState } from "../../framework/forms.ts";
import { EMPTY, h, type SafeHtml } from "../../framework/html.ts";
import { documentHtml, note, type NavigationOptions } from "../../html.ts";

export interface NewSiteDraft {
    name: string;
    siteId: string;
    project: string;
    port: string;
    channel: string;
    gitUrl: string;
    gitRef: string;
    paths: string;
    databaseEngine: string;
    databaseNetwork: string;
    composer: boolean;
}

export interface ManagedSiteChannel {
    id: string;
    label: string;
    image: string;
}

export function newSitePage(options: {
    csrf: string;
    root: string;
    channels: readonly ManagedSiteChannel[];
    form: FormState<NewSiteDraft>;
    access?: string;
    instanceName?: string;
    timezone?: string;
    nav?: NavigationOptions;
}): SafeHtml {
    const form = options.form;
    const channels = h`${options.channels.map(
        (channel) =>
            h`<option value="${channel.id}"${channel.id === form.value("channel") ? h` selected` : ""}>${channel.label} (${channel.image})</option>`,
    )}`;
    const databaseEngines = h`${(
        [
            ["mariadb", "MariaDB"],
            ["mysql", "MySQL"],
            ["postgresql", "PostgreSQL"],
        ] as const
    ).map(([id, label]) => h`<option value="${id}"${id === form.value("databaseEngine") ? h` selected` : ""}>${label}</option>`)}`;
    const summary = form.hasErrors ? note("error", form.summary()) : EMPTY;
    const body = h`<p class="crumbs"><a href="/">← All stacks</a></p>
<h1>New managed site</h1>
<p class="lead">Create one PHP site under <code>${options.root}</code> from a fixed runtime profile. The panel writes a trusted <code>compose-panel-site.json</code>, a generated Compose file and an approved gateway configuration. It does not fetch code, pull an image or start a container: publish the first release, then start the site.</p>
${summary}
<form method="post" action="/new-site" class="form">
  <input type="hidden" name="csrf" value="${options.csrf}">
  <label>Folder name <span class="hint">Lowercase letters, digits, hyphens and underscores; up to 63 characters. An existing folder is never replaced.</span>
    <input type="text" id="name" name="name" value="${form.value("name")}" pattern="[a-z0-9][a-z0-9_-]{0,62}" maxlength="63" autocapitalize="none" spellcheck="false" required autofocus${form.aria("name")}>
    ${form.error("name")}
  </label>
  <label>Site ID <span class="hint">Opaque and immutable; defaults to the folder name. Changing a domain never moves the site data.</span>
    <input type="text" id="siteId" name="siteId" value="${form.value("siteId")}" pattern="[a-z0-9][a-z0-9-]{2,63}" maxlength="64" autocapitalize="none" spellcheck="false"${form.aria("siteId")}>
    ${form.error("siteId")}
  </label>
  <label>Compose project <span class="hint">Exact project name; defaults to the folder name. It is never inferred later from the folder.</span>
    <input type="text" id="project" name="project" value="${form.value("project")}" pattern="[a-z0-9][a-z0-9_-]{0,62}" maxlength="63" autocapitalize="none" spellcheck="false"${form.aria("project")}>
    ${form.error("project")}
  </label>
  <label>Gateway loopback port <span class="hint">Reserved managed-site range 41000-41999. Keep it stable across releases; detach any domain before changing it.</span>
    <input type="number" id="port" name="port" value="${form.value("port")}" min="41000" max="41999" step="1" inputmode="numeric" required${form.aria("port")}>
    ${form.error("port")}
  </label>
  <label>Runtime channel
    <select id="channel" name="channel" required${form.aria("channel")}><option value="">Choose a pinned channel…</option>${channels}</select>
    ${form.error("channel")}
  </label>
  <label>Git URL <span class="hint">Public HTTPS or a private SSH URL. No password or token in the URL.</span>
    <input type="url" id="gitUrl" name="gitUrl" value="${form.value("gitUrl")}" maxlength="2048" autocapitalize="none" spellcheck="false" required${form.aria("gitUrl")}>
    ${form.error("gitUrl")}
  </label>
  <label>Branch <span class="hint">Fully qualified, for example refs/heads/main. A short name or a wildcard is refused.</span>
    <input type="text" id="gitRef" name="gitRef" value="${form.value("gitRef")}" maxlength="255" autocapitalize="none" spellcheck="false" required${form.aria("gitRef")}>
    ${form.error("gitRef")}
  </label>
  <label>Persistent paths <span class="hint">Optional, one per line. Each path must stay below <code>shared/</code>; it is mounted writable into PHP only.</span>
    <textarea id="paths" name="paths" rows="4" spellcheck="false" autocapitalize="none"${form.aria("paths")}>${form.value("paths")}</textarea>
    ${form.error("paths")}
  </label>
  <fieldset>
    <legend>Existing database <span class="hint">Optional. The panel joins the declared external network but never connects to the database, stores a credential or runs SQL.</span></legend>
    <label>Engine
      <select id="databaseEngine" name="databaseEngine"${form.aria("databaseEngine")}><option value="">No database</option>${databaseEngines}</select>
      ${form.error("databaseEngine")}
    </label>
    <label>External network <span class="hint">Exact name of the operator-managed network shared with the database. Leave empty when no database is attached.</span>
      <input type="text" id="databaseNetwork" name="databaseNetwork" value="${form.value("databaseNetwork")}" maxlength="128" pattern="[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}" autocapitalize="none" spellcheck="false"${form.aria("databaseNetwork")}>
      ${form.error("databaseNetwork")}
    </label>
    <p class="hint">Before starting the site, provision <code>site/private/database.env</code> with the application's variables, owned by the panel account and mode <code>0600</code>. The panel checks the file but never reads its values.</p>
  </fieldset>
  <p><label><input type="checkbox" name="composer" value="on"${form.value("composer") ? h` checked` : ""}> Install Composer dependencies in each release</label></p>
  <p class="hint">Optional. The repository must commit <code>composer.lock</code> and declare <code>config.platform.php</code> for the channel. Dependencies are installed in a disposable container with no scripts, plugins, secrets or Docker socket.</p>
  <div class="form-actions">
    <button type="submit" formaction="/new-site/preview" class="btn">Preview files</button>
    <button type="submit" class="btn btn-primary" data-busy-label="Creating…">Create site</button>
    <a href="/" class="btn">Cancel</a>
  </div>
</form>`;
    return documentHtml("New managed site", body, {
        logoutCsrf: options.csrf,
        access: options.access,
        instanceName: options.instanceName,
        timezone: options.timezone,
        nav: options.nav,
        scripts: ["/app.js"],
    });
}

export function newSitePreviewPage(options: {
    csrf: string;
    draft: NewSiteDraft;
    manifestSource: string;
    compose: string;
    gateway: string;
    opcache: string;
    access?: string;
    instanceName?: string;
    timezone?: string;
    nav?: NavigationOptions;
}): SafeHtml {
    const hidden = h`${(
        [
            ["name", options.draft.name],
            ["siteId", options.draft.siteId],
            ["project", options.draft.project],
            ["port", options.draft.port],
            ["channel", options.draft.channel],
            ["gitUrl", options.draft.gitUrl],
            ["gitRef", options.draft.gitRef],
            ["databaseEngine", options.draft.databaseEngine],
            ["databaseNetwork", options.draft.databaseNetwork],
            ["composer", options.draft.composer ? "on" : ""],
        ] as const
    ).map(([name, value]) => h`<input type="hidden" name="${name}" value="${value}">`)}`;
    const body = h`<p class="crumbs"><a href="/new-site">← New managed site</a></p>
<h1>Preview managed site</h1>
<p class="lead">Nothing has been written. Check the trusted manifest and the generated files; creating the site writes exactly these bytes and validates the Compose file in its final folder.</p>
${note("info", "After creation, publish the first release before starting the site. The gateway is bound to 127.0.0.1 and is not exposed until you attach a domain.")}
<dl class="meta"><dt>Folder</dt><dd><code>${options.draft.name}</code></dd><dt>Site</dt><dd><code>${options.draft.siteId}</code></dd><dt>Project</dt><dd><code>${options.draft.project}</code></dd><dt>Gateway</dt><dd><code>127.0.0.1:${options.draft.port}</code></dd><dt>Database</dt><dd>${options.draft.databaseEngine ? h`${options.draft.databaseEngine} on <code>${options.draft.databaseNetwork}</code>` : "not attached"}</dd><dt>Composer</dt><dd>${options.draft.composer ? "installed in each release" : "not used"}</dd></dl>
<h2>compose-panel-site.json</h2>
<pre class="output">${options.manifestSource}</pre>
<h2>compose.yaml</h2>
<pre class="output">${options.compose}</pre>
<h2>generated/nginx-site.conf</h2>
<pre class="output">${options.gateway}</pre>
<h2>generated/opcache.ini</h2>
<pre class="output">${options.opcache}</pre>
<form method="post" action="/new-site" class="form">
  <input type="hidden" name="csrf" value="${options.csrf}">
  ${hidden}
  <textarea name="paths" hidden>${options.draft.paths}</textarea>
  <div class="form-actions">
    <button type="submit" class="btn btn-primary" data-busy-label="Creating…">Create site</button>
    <a href="/new-site" class="btn">Cancel</a>
  </div>
</form>`;
    return documentHtml("Preview managed site", body, {
        logoutCsrf: options.csrf,
        access: options.access,
        instanceName: options.instanceName,
        timezone: options.timezone,
        nav: options.nav,
        scripts: ["/app.js"],
    });
}
