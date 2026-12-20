/* Compose Panel live updates: operation output, log follow over SSE, and small
 * form conveniences. Vanilla JS only, progressive enhancement: every page works
 * without it. Live regions are replaced with server-rendered, escaped
 * fragments; every other server text is inserted via textContent, never HTML. */
(function () {
    "use strict";

    var MAX_OUTPUT_CHARS = 256 * 1024;

    /* Append text and keep the view pinned to the end only if the reader was
     * already there, so scrolling up to read earlier lines is not interrupted. */
    function appendText(pre, text, maxChars) {
        var distance = pre.scrollHeight - pre.scrollTop - pre.clientHeight;
        var stick = !(distance > 24);
        pre.textContent += text;
        if (pre.textContent.length > maxChars) {
            pre.textContent = pre.textContent.slice(pre.textContent.length - maxChars);
        }
        if (stick) pre.scrollTop = pre.scrollHeight;
    }

    function each(selector, fn) {
        if (typeof document.querySelectorAll !== "function") return;
        Array.prototype.forEach.call(document.querySelectorAll(selector), fn);
    }

    /* Log endpoints answer plain text, including their failures. A sign-in
     * redirect or an HTML error page must never be rendered as log content. */
    function plainTextResponse(response) {
        var contentType = response.headers && typeof response.headers.get === "function" ? response.headers.get("content-type") || "" : "";
        if (response.redirected || !response.ok || contentType.toLowerCase().indexOf("text/plain") !== 0) {
            throw new Error("unexpected log response");
        }
        return response.text();
    }

    var FAVICON_IDLE = "/favicon.svg";
    var BASE_TITLE = document.title;

    /* Fixed display zone from COMPOSE_PANEL_TIMEZONE (data-timezone on <html>).
     * Empty means the reader's own browser zone. Stored times stay UTC; this is
     * presentation only. */
    var ZONE = (document.documentElement && document.documentElement.getAttribute("data-timezone")) || "";
    var zoneFormatters = null;

    function formatters() {
        var dateOpts, timeOpts;
        if (!zoneFormatters) {
            dateOpts = {
                year: "numeric",
                month: "2-digit",
                day: "2-digit",
                hour: "2-digit",
                minute: "2-digit",
                second: "2-digit",
                hour12: false,
            };
            timeOpts = { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false };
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
    var LOG_TIMESTAMP = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/g;
    function localizeLogText(text) {
        var dateTime = formatters().dateTime;
        return text.replace(LOG_TIMESTAMP, function (stamp) {
            var date = new Date(stamp);
            return isNaN(date.getTime()) ? stamp : dateTime.format(date);
        });
    }

    /* A Docker log line: an optional Compose service column (`web-1  | `), then
     * an optional timestamp. Anything else is message. */
    var LOG_PREFIX = /^(?:[A-Za-z0-9][\w.-]*\s*\| )?(?:\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z ?)?/;

    /* Render log text as one row per line: a muted header above a full-width
     * message. A prefix equal to the previous line's (a stack trace, a burst
     * in the same second) is kept for
     * copying but not shown. textContent stays exactly the original text. */
    function logView(pre, maxChars) {
        var lastPrefix = null;
        var total = 0;

        function row(line, eol) {
            var prefix = LOG_PREFIX.exec(line)[0];
            var shown = localizeLogText(prefix);
            var element = document.createElement("span");
            var head, message, end;
            element.className = "log-line";
            if (shown) {
                head = document.createElement("span");
                head.className = shown === lastPrefix ? "log-prefix log-same" : "log-prefix";
                head.textContent = shown;
                element.appendChild(head);
            }
            message = document.createElement("span");
            message.className = "log-message";
            message.textContent = localizeLogText(line.slice(prefix.length));
            element.appendChild(message);
            if (eol) {
                end = document.createElement("span");
                end.className = "log-eol";
                end.textContent = "\n";
                element.appendChild(end);
            }
            lastPrefix = shown;
            return element;
        }

        function add(text) {
            var lines = text.split("\n");
            var i, element;
            for (i = 0; i < lines.length; i++) {
                if (i === lines.length - 1 && lines[i] === "") break;
                element = row(lines[i], i < lines.length - 1);
                total += element.textContent.length;
                pre.appendChild(element);
            }
            while (total > maxChars && pre.firstChild) {
                total -= pre.firstChild.textContent.length;
                pre.removeChild(pre.firstChild);
            }
            // The first visible row always shows its prefix.
            if (pre.firstChild && pre.firstChild.firstChild && pre.firstChild.firstChild.className === "log-prefix log-same") {
                pre.firstChild.firstChild.className = "log-prefix";
            }
        }

        return {
            append: function (text) {
                var distance = pre.scrollHeight - pre.scrollTop - pre.clientHeight;
                var stick = !(distance > 24);
                add(text);
                if (stick) pre.scrollTop = pre.scrollHeight;
            },
            replace: function (text) {
                pre.textContent = "";
                lastPrefix = null;
                total = 0;
                add(text);
                pre.scrollTop = pre.scrollHeight;
            },
        };
    }

    function activeIcon() {
        var dark = false;
        try {
            dark = window.matchMedia("(prefers-color-scheme: dark)").matches;
        } catch {
            /* keep the light variant */
        }
        return dark ? "/icon-active-on-dark.svg" : "/icon-active-on-light.svg";
    }

    /* Swap the tab icon while an operation runs. Firefox animates the SVG;
     * other browsers show its first frame, so the title also gets a marker. */
    function setBusy(busy) {
        var link = document.getElementById("favicon-svg");
        if (link) link.setAttribute("href", busy ? activeIcon() : FAVICON_IDLE);
        document.title = busy ? "● " + BASE_TITLE : BASE_TITLE;
    }

    var STATUS_LABELS = {
        running: "Running",
        succeeded: "Succeeded",
        failed: "Failed",
        unknown: "Outcome unknown",
        refused: "Refused",
        intervention: "Intervention required",
    };

    function duration(ms) {
        var s = Math.max(0, Math.round(ms / 1000));
        return s < 60 ? s + " s" : Math.floor(s / 60) + " min " + (s % 60) + " s";
    }

    /* Keep in sync with operationDetails() in src/html.ts. */
    function details(snap) {
        var parts = [];
        if (typeof snap.endedAt === "number" && typeof snap.startedAt === "number")
            parts.push("took " + duration(snap.endedAt - snap.startedAt));
        if (snap.exitCode !== null && snap.exitCode !== undefined) parts.push("exit code " + snap.exitCode);
        if (snap.timedOut)
            parts.push(
                snap.source
                    ? "stopped waiting at the time limit — the action may still be running in the container, so check it before retrying"
                    : "stopped at the time limit — the operation may still be applying changes, so check the stack before retrying",
            );
        if (snap.truncated) parts.push("output shortened (only the most recent part is kept)");
        return parts.join(" · ");
    }

    function wireOperation(section) {
        var url = section.getAttribute("data-op-stream");
        var status = document.getElementById("op-status");
        var meta = document.getElementById("op-meta");
        var output = document.getElementById("op-output");
        var note = document.getElementById("op-live-note");
        var refresh = document.getElementById("op-refresh");
        var busyNote = document.getElementById("op-busy-note");
        var initialStatus = section.getAttribute("data-op-status");
        var source = null;
        var open = true;
        if (!url || typeof EventSource === "undefined") return;
        if (!status || !output) return;
        if (initialStatus !== "running") return; // Historical output is already rendered.
        if (note) note.hidden = false;
        setBusy(true);
        source = new EventSource(url);
        source.addEventListener("snapshot", function (e) {
            var snap;
            try {
                snap = JSON.parse(e.data);
                if (typeof snap.output === "string") output.textContent = snap.output;
                renderStatus(snap);
            } catch {
                /* keep the server-rendered content */
            }
        });
        source.addEventListener("output", function (e) {
            try {
                appendText(output, JSON.parse(e.data).text, MAX_OUTPUT_CHARS);
            } catch {
                /* invalid frame */
            }
        });
        source.addEventListener("done", function (e) {
            try {
                renderStatus(JSON.parse(e.data));
            } catch {
                /* ignore */
            }
            finish();
        });
        source.onerror = function () {
            // EventSource retries on its own; the server also times out idle streams.
            // No 401 handling here (EventSource never exposes the status): an
            // expired session closes the stream server-side at the next
            // heartbeat, which surfaces as an error and a retry that stays
            // unauthenticated until the reader signs in again.
        };
        function renderStatus(snap) {
            var state = snap.status || "unknown";
            var text;
            status.textContent = STATUS_LABELS[state] || state;
            status.className = "state state-" + state;
            if (meta) {
                text = details(snap);
                meta.textContent = text ? " · " + text : "";
            }
            if (state !== "running") finish();
        }
        function finish() {
            if (!open) return;
            open = false;
            try {
                source.close();
            } catch {
                /* ignore */
            }
            setBusy(false);
            if (note) note.hidden = true;
            if (busyNote) busyNote.hidden = true;
            if (refresh) refresh.hidden = false;
            // Unlock the actions; those blocked by the stack state stay locked
            // until a reload shows the new state.
            each("[data-op-button]", function (button) {
                if (!button.hasAttribute("data-state-locked")) button.disabled = false;
            });
        }
    }

    function wireLogs(section) {
        var snapshot = section.getAttribute("data-logs-snapshot");
        var url = section.getAttribute("data-logs-stream");
        var service = document.getElementById("logs-service");
        var tail = document.getElementById("logs-tail");
        var refresh = document.getElementById("logs-refresh");
        var follow = document.getElementById("logs-follow");
        var stop = document.getElementById("logs-stop");
        var status = document.getElementById("logs-status");
        var output = document.getElementById("logs-output");
        var source = null;
        var carry = "";
        var snapshotRequest = 0;
        if (!url || typeof EventSource === "undefined") return;
        if (!follow || !stop || !output) return;
        var view = logView(output, MAX_OUTPUT_CHARS);

        function setStatus(text) {
            if (status) status.textContent = text;
        }

        /* Current selection, as the server validates it (ADR 0020). */
        function selection() {
            var params = [];
            if (service && service.value) params.push("service=" + encodeURIComponent(service.value));
            if (tail && tail.value) params.push("tail=" + encodeURIComponent(tail.value));
            return params.length > 0 ? "?" + params.join("&") : "";
        }

        /* History: the last lines, one bounded request, no process left running. */
        function loadSnapshot() {
            if (!snapshot || typeof fetch !== "function") return;
            var request = ++snapshotRequest;
            setStatus("Loading recent lines…");
            fetch(snapshot + selection(), { headers: { Accept: "text/plain" } })
                .then(plainTextResponse)
                .then(function (text) {
                    if (source || request !== snapshotRequest) return;
                    view.replace(text);
                    setStatus("Not following.");
                })
                .catch(function () {
                    if (source || request !== snapshotRequest) return;
                    setStatus("Could not read the logs. Reload the page to try again.");
                });
        }

        function shutdown(reloadSnapshot) {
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
            follow.disabled = false;
            if (refresh) refresh.disabled = false;
            stop.disabled = true;
            if (reloadSnapshot) loadSnapshot();
        }

        function openFollow() {
            var opened = false;
            if (source) return;
            // A history read started before the follow is older than the live
            // stream and must not overwrite it when it finishes later.
            snapshotRequest += 1;
            view.replace("");
            setStatus("Connecting…");
            follow.disabled = true;
            if (refresh) refresh.disabled = true;
            stop.disabled = false;
            source = new EventSource(url + selection());
            source.addEventListener("replay", function (e) {
                var payload;
                opened = true;
                try {
                    payload = JSON.parse(e.data);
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
            source.addEventListener("chunk", function (e) {
                // Buffer partial lines so a timestamp split across SSE frames is
                // reassembled and localized only once.
                var incoming;
                var newline;
                try {
                    incoming = JSON.parse(e.data).text;
                } catch {
                    return;
                }
                if (typeof incoming !== "string") return;
                carry += incoming;
                newline = carry.lastIndexOf("\n");
                if (newline >= 0) {
                    view.append(carry.slice(0, newline + 1));
                    carry = carry.slice(newline + 1);
                }
            });
            source.addEventListener("end", function (e) {
                setStatus(e.data || "The log stream ended.");
                shutdown(false);
            });
            source.onerror = function () {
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

        follow.addEventListener("click", openFollow);
        if (refresh)
            refresh.addEventListener("click", function () {
                if (!source) loadSnapshot();
            });
        /* In-place refresh like Refresh: without JavaScript the form submits
         * natively to the plain-text snapshot. */
        var form = document.getElementById("logs-form");
        if (form)
            form.addEventListener("submit", function (e) {
                e.preventDefault();
                if (!source) loadSnapshot();
            });
        stop.addEventListener("click", function () {
            setStatus("Stopped following.");
            shutdown(false);
        });
        /* A new selection applies to the next read: stop the current follow
         * rather than mixing selections in one stream. */
        function reselect() {
            if (source) {
                setStatus("Selection changed. Follow live again for the new selection.");
                shutdown(false);
            }
        }
        if (service) service.addEventListener("change", reselect);
        if (tail) tail.addEventListener("change", reselect);
        window.addEventListener("pagehide", function () {
            shutdown(false);
        });
        // Show history on open, without starting a permanent follow.
        loadSnapshot();
    }

    /* Read-only log snapshot for one container: a single bounded fetch, re-run
     * on demand. There is no follow and no action on the container. */
    function wireContainerLogs(section) {
        var url = section.getAttribute("data-container-logs");
        var output = document.getElementById("container-logs-output");
        var status = document.getElementById("container-logs-status");
        var refresh = document.getElementById("container-logs-refresh");
        if (!url || !output || typeof fetch !== "function") return;
        var view = logView(output, MAX_OUTPUT_CHARS);
        var snapshotRequest = 0;
        function load() {
            var request = ++snapshotRequest;
            if (status) status.textContent = "Loading recent lines…";
            fetch(url, { headers: { Accept: "text/plain" } })
                .then(plainTextResponse)
                .then(function (text) {
                    if (request !== snapshotRequest) return;
                    view.replace(text);
                    if (status) status.textContent = "Read only: the panel never follows or restarts this container.";
                })
                .catch(function () {
                    if (request !== snapshotRequest) return;
                    if (status) status.textContent = "Could not read the logs. Reload the page to try again.";
                });
        }
        if (refresh) refresh.addEventListener("click", load);
        load();
    }

    /* Show times in the panel's display zone (or the reader's own) instead of UTC. */
    function localizeTime(el) {
        var date = new Date(el.getAttribute("datetime"));
        if (isNaN(date.getTime())) return;
        var format = formatters();
        el.textContent = el.getAttribute("data-local-time") === "full" ? format.dateTime.format(date) : format.time.format(date);
    }

    function localizeTimes() {
        each("time[data-local-time]", localizeTime);
    }

    /* Mark the clicked button as busy and block a double submit. */
    function wireBusyButtons() {
        each("form", function (form) {
            var button = form.querySelector("button[data-busy-label]");
            if (!button) return;
            form.addEventListener("submit", function () {
                // Defer so the browser still submits the form normally.
                setTimeout(function () {
                    button.disabled = true;
                    button.textContent = button.getAttribute("data-busy-label");
                }, 0);
            });
        });
    }

    /* Warn before leaving the editor with unsaved changes; Ctrl/Cmd+S saves. */
    function wireEditor(form) {
        var dirty = false;
        var submitting = false;
        var hint;
        form.addEventListener("input", function () {
            dirty = true;
        });
        form.addEventListener("submit", function () {
            submitting = true;
        });
        window.addEventListener("beforeunload", function (e) {
            if (dirty && !submitting) {
                e.preventDefault();
                e.returnValue = "";
            }
        });
        form.addEventListener("keydown", function (e) {
            if ((e.ctrlKey || e.metaKey) && (e.key === "s" || e.key === "S")) {
                e.preventDefault();
                if (typeof form.requestSubmit === "function") form.requestSubmit();
            }
        });
        Array.prototype.forEach.call(form.querySelectorAll("textarea[data-code]"), wireIndent);
        Array.prototype.forEach.call(form.querySelectorAll("textarea[data-sensitive]"), maskSensitive);
        var actions = form.querySelector(".form-actions");
        if (actions) {
            hint = document.createElement("p");
            hint.className = "muted keys";
            hint.textContent = "Tab indents. Press Esc, then Tab, to leave a field. Ctrl+S (⌘S) saves.";
            actions.parentNode.insertBefore(hint, actions.nextSibling);
        }
    }

    /* Tab inserts two spaces (YAML forbids tab indentation). Esc releases the
     * next Tab so keyboard users can still leave the field. */
    function wireIndent(area) {
        var release = false;
        area.addEventListener("keydown", function (e) {
            if (e.key === "Escape") {
                release = true;
                return;
            }
            if (e.key !== "Tab" || e.ctrlKey || e.altKey || e.metaKey || e.shiftKey || release) {
                if (e.key !== "Shift") release = false;
                return;
            }
            e.preventDefault();
            // execCommand keeps the browser's undo history; fall back if unsupported.
            if (!document.execCommand || !document.execCommand("insertText", false, "  ")) {
                area.setRangeText("  ", area.selectionStart, area.selectionEnd, "end");
                area.dispatchEvent(new Event("input", { bubbles: true }));
            }
        });
        area.addEventListener("blur", function () {
            release = false;
        });
    }

    /* Hide secret values until asked, e.g. when the screen is shared. The field
     * is only hidden, not removed, so the form still submits it unchanged. */
    function maskSensitive(area) {
        if (!area.value) return;
        var lines = area.value.split("\n").filter(function (line) {
            return line.trim() !== "";
        }).length;
        var button = document.createElement("button");
        button.type = "button";
        button.className = "btn reveal";
        button.textContent = "Show values (" + lines + " line" + (lines === 1 ? "" : "s") + ")";
        area.hidden = true;
        area.parentNode.insertBefore(button, area);
        button.addEventListener("click", function () {
            area.hidden = false;
            button.remove();
            area.focus();
        });
    }

    /* Navigation drawer: the sidebar renders closed everywhere. On wide
     * screens it is opened (the toggle is hidden there by CSS); on small
     * screens it stays a native <details> disclosure opening as an overlay,
     * with Escape and outside-tap dismissal as enhancement. Without
     * JavaScript the menu stays usable, collapsed into its toggle. */
    function wireNavDrawer() {
        var sidebar = document.querySelector("details.sidebar");
        if (!sidebar) return;
        var mobile = null;
        try {
            mobile = window.matchMedia("(max-width: 52rem)");
        } catch {
            mobile = null;
        }
        if (!mobile) return;
        function syncNavigation() {
            sidebar.open = !mobile.matches;
        }
        if (typeof mobile.addEventListener === "function") mobile.addEventListener("change", syncNavigation);
        else if (typeof mobile.addListener === "function") mobile.addListener(syncNavigation);
        syncNavigation();
        // Dismissal only applies where the toggle exists: on desktop the
        // menu has no visible way to reopen once closed.
        document.addEventListener("keydown", function (e) {
            if (e.key !== "Escape" || !mobile.matches || !sidebar.open) return;
            sidebar.open = false;
        });
        document.addEventListener("click", function (e) {
            if (!mobile.matches || !sidebar.open) return;
            if (sidebar.contains(e.target)) return;
            sidebar.open = false;
        });
    }

    // Runs immediately (this script is deferred, so the DOM is parsed):
    // wide screens must not flash a closed sidebar.
    wireNavDrawer();

    /* Native popovers handle dismissal and keyboard access. Place the open tip
     * near its button, keeping it inside the viewport even in clipped tables. */
    function wireInfoTips() {
        function place(tip) {
            var button = tip.parentElement.querySelector("button");
            if (!button) return;
            var anchor = button.getBoundingClientRect();
            var gap = 8;
            tip.style.margin = "0";
            tip.style.inset = "auto";
            var box = tip.getBoundingClientRect();
            var width = document.documentElement.clientWidth;
            var height = document.documentElement.clientHeight;
            var left = Math.max(gap, Math.min(anchor.left, width - box.width - gap));
            var top = anchor.bottom + gap;
            if (top + box.height > height - gap) top = anchor.top - box.height - gap;
            top = Math.max(gap, Math.min(top, height - box.height - gap));
            tip.style.left = left + "px";
            tip.style.top = top + "px";
        }
        each(".info-body[popover]", function (tip) {
            tip.addEventListener("toggle", function (event) {
                if (event.newState === "open") place(tip);
            });
        });
        function reposition() {
            each(".info-body:popover-open", place);
        }
        window.addEventListener("resize", reposition);
        document.addEventListener("scroll", reposition, true);
    }

    function wireNavSearch() {
        var input = document.querySelector("[data-nav-search]");
        var list = document.getElementById("nav-list");
        var empty = document.getElementById("nav-empty");
        if (!input) return;
        var items = list ? Array.prototype.slice.call(list.querySelectorAll("li")) : [];
        var rows = [];
        each("tbody tr a.stack-name", function (link) {
            var row = link.closest ? link.closest("tr") : null;
            if (row) rows.push(row);
        });
        function apply() {
            var query = input.value.trim().toLowerCase();
            var shown = 0;
            items.forEach(function (item) {
                var match = query === "" || item.textContent.toLowerCase().indexOf(query) !== -1;
                item.hidden = !match;
                if (match) shown += 1;
            });
            if (empty) empty.hidden = query === "" || shown !== 0;
            rows.forEach(function (row) {
                var name = (row.querySelector("a.stack-name") || row).textContent.toLowerCase();
                row.hidden = query !== "" && name.indexOf(query) === -1;
            });
        }
        input.addEventListener("input", apply);
        input.addEventListener("search", apply);
    }

    /* A select marked data-auto-submit submits its form on change; the
     * fallback button is only needed without JavaScript. */
    function wireAutoSubmit() {
        each("select[data-auto-submit]", function (select) {
            var form = select.form;
            if (!form) return;
            var fallback = form.querySelector("[data-auto-submit-fallback]");
            if (fallback) fallback.hidden = true;
            select.addEventListener("change", function () {
                form.submit();
            });
        });
    }

    /* Live refresh of the Server page. The endpoint returns the same
     * server-rendered rows as the first render, so a column is added once and
     * every value is escaped server-side. A null section is a collection
     * failure: the last good rows stay visible and keep the time of their last
     * successful measurement, so a partial refresh is never dated as fresh.
     * Sequential setTimeout (not setInterval) so a slow read cannot overlap the
     * next one, paused while the tab is hidden, aborted on disable or page
     * hide. No history is kept. */
    function applyServer(payload, measured) {
        if (payload.runningContainers !== null && payload.runningContainers !== undefined) {
            var running = document.getElementById("live-running");
            if (running) running.textContent = String(payload.runningContainers);
        }
        if (payload.attentionCount !== null && payload.attentionCount !== undefined) {
            var attentionCount = document.getElementById("live-attention");
            if (attentionCount) attentionCount.textContent = String(payload.attentionCount);
        }
        var statsBody = document.getElementById("live-stats");
        if (statsBody && payload.statsHtml !== null && payload.statsHtml !== undefined) {
            statsBody.innerHTML = payload.statsHtml;
            measured.statsAt = payload.readAt;
        }
        var stacksBody = document.getElementById("live-stacks");
        if (stacksBody && payload.stacksHtml !== null && payload.stacksHtml !== undefined) {
            stacksBody.innerHTML = payload.stacksHtml;
            measured.stacksAt = payload.readAt;
        }
        var attentionBody = document.getElementById("live-attention-rows");
        if (attentionBody && payload.attentionHtml !== null && payload.attentionHtml !== undefined) {
            attentionBody.innerHTML = payload.attentionHtml;
        }
        if (payload.exitedHtml !== null && payload.exitedHtml !== undefined) {
            var exited = document.getElementById("live-exited");
            var exitedCount = document.getElementById("live-exited-count");
            var exitedBody = document.getElementById("live-exited-rows");
            if (exitedCount) exitedCount.textContent = String(payload.exitedCount);
            if (exitedBody) exitedBody.innerHTML = payload.exitedHtml;
            if (exited) {
                if (payload.exitedCount > 0) exited.removeAttribute("hidden");
                else exited.setAttribute("hidden", "");
            }
        }
    }

    function wireServerLive(section) {
        var url = section.getAttribute("data-server-stats");
        var toggle = document.getElementById("server-live");
        var status = document.getElementById("server-live-status");
        if (!url || !toggle || typeof fetch !== "function") return;
        var interval = parseInt(section.getAttribute("data-live-interval"), 10);
        if (!isFinite(interval) || interval < 1000) interval = 15000;

        /* The refresh does not read docker info, so the memory total the page
         * already displays is echoed back to keep the stack bars on the same
         * scale. Presentation only. */
        function statsUrl() {
            var stacksBody = document.getElementById("live-stacks");
            var total = stacksBody ? stacksBody.getAttribute("data-mem-total") : null;
            if (!total) return url;
            return url + (url.indexOf("?") === -1 ? "?" : "&") + "mem=" + encodeURIComponent(total);
        }
        var enabled = false,
            timer = null,
            controller = null,
            lastMeasured = "";
        // When each measured zone was last collected successfully. The zone may
        // be older than this payload: its rows then stay visible, undated.
        var measured = { statsAt: null, stacksAt: null };
        var timeEl = document.getElementById("live-read-at");

        function setStatus(text) {
            if (status) status.textContent = text;
        }

        function missing(value) {
            return value === null || value === undefined;
        }

        /* The page is dated by its oldest displayed measurement: a table kept
         * from an earlier collection must not look fresher than it is. */
        function oldestMeasurement() {
            if (measured.statsAt === null) return measured.stacksAt;
            if (measured.stacksAt === null) return measured.statsAt;
            return Math.min(measured.statsAt, measured.stacksAt);
        }

        function showMeasuredTime(at) {
            if (!timeEl) return "";
            if (at === null) return timeEl.textContent;
            timeEl.setAttribute("datetime", new Date(at).toISOString());
            localizeTime(timeEl);
            return timeEl.textContent;
        }

        function clearTimer() {
            if (timer) {
                clearTimeout(timer);
                timer = null;
            }
        }
        function abortInFlight() {
            if (controller) {
                try {
                    controller.abort();
                } catch {
                    /* ignore */
                }
                controller = null;
            }
        }
        function stop() {
            enabled = false;
            clearTimer();
            abortInFlight();
        }

        function schedule() {
            clearTimer();
            if (!enabled || document.hidden) return;
            timer = setTimeout(tick, interval);
        }

        function tick() {
            if (!enabled || document.hidden) return;
            controller = new AbortController();
            fetch(statsUrl(), { headers: { Accept: "application/json" }, signal: controller.signal })
                .then(function (response) {
                    if (response.status === 401) {
                        // The session ended: stop instead of polling forever.
                        stop();
                        toggle.checked = false;
                        setStatus("Session ended. Reload the page to sign in again.");
                        return null;
                    }
                    if (!response.ok) throw new Error("status " + response.status);
                    return response.json();
                })
                .then(function (payload) {
                    if (!payload) return;
                    applyServer(payload, measured);
                    var label = showMeasuredTime(oldestMeasurement());
                    lastMeasured = label;
                    var partial =
                        missing(payload.statsHtml) ||
                        missing(payload.stacksHtml) ||
                        missing(payload.attentionHtml) ||
                        missing(payload.exitedHtml);
                    if (partial) {
                        setStatus(label ? "Live · partial update · measurements from " + label : "Live · partial update");
                    } else {
                        setStatus(label ? "Live · updated " + label : "Live · updated");
                    }
                    schedule();
                })
                .catch(function (error) {
                    if (error && error.name === "AbortError") return;
                    // Keep the last good values visible, clearly marked as old.
                    setStatus(lastMeasured ? "Live update failed · measurements from " + lastMeasured : "Live update failed.");
                    schedule();
                });
        }

        toggle.addEventListener("change", function () {
            if (toggle.checked) {
                enabled = true;
                tick();
            } else {
                stop();
                setStatus("");
            }
        });
        document.addEventListener("visibilitychange", function () {
            if (document.hidden) {
                clearTimer();
                abortInFlight();
            } else if (enabled) {
                tick();
            }
        });
        window.addEventListener("pagehide", stop);
    }

    /* Self-update (ADR 0018): the panel goes away while its container is
     * recreated. Poll the health probe and reload once it answers again after
     * an outage, or after a while if it never went down (the updater is still
     * verifying, or it refused). Without JS, reload the page by hand. */
    function wireSelfUpdateWait() {
        var startedAt = Date.now();
        var wentDown = false;
        function tick() {
            fetch("/health/live", { cache: "no-store" })
                .then(function (response) {
                    if (!response.ok) throw new Error("status " + response.status);
                    if (wentDown || Date.now() - startedAt > 20000) {
                        window.location.reload();
                        return;
                    }
                    setTimeout(tick, 2000);
                })
                .catch(function () {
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
    function wireMaintenanceWait(section) {
        var statusUrl = section.getAttribute("data-maintenance-wait");
        var startedAt = Number(section.getAttribute("data-started-at"));
        var elapsed = section.querySelector("[data-maintenance-elapsed]");
        var hint = section.querySelector("[data-maintenance-hint]");
        var stopped = false;
        var clock = null;
        if (hint && hint.getAttribute("data-live-text")) hint.textContent = hint.getAttribute("data-live-text");
        function stop() {
            stopped = true;
            if (clock) clearInterval(clock);
            clock = null;
        }
        function showOutcome() {
            stop();
            // A hash-only change does not reload: reload in place when already
            // on the plain page, else load the card.
            if (window.location.pathname === "/server" && !window.location.search) window.location.reload();
            else window.location.replace("/server#maintenance");
        }
        function signedOut() {
            stop();
            if (elapsed) elapsed.textContent = "";
            if (hint && hint.getAttribute("data-signed-out-text")) hint.textContent = hint.getAttribute("data-signed-out-text");
        }
        function showElapsed() {
            if (!elapsed || !startedAt) return;
            var seconds = Math.max(0, Math.floor((Date.now() - startedAt) / 1000));
            var minutes = Math.floor(seconds / 60);
            elapsed.textContent = " · running for " + (minutes > 0 ? minutes + " min " : "") + (seconds % 60) + " s";
        }
        function poll() {
            if (stopped) return;
            // `manual`: a sign-in redirect must not be followed and parsed.
            fetch(statusUrl, { cache: "no-store", redirect: "manual", headers: { Accept: "application/json" } })
                .then(function (response) {
                    if (stopped) return;
                    if (response.type === "opaqueredirect" || response.status === 401 || response.status === 403) {
                        signedOut();
                        return;
                    }
                    if (!response.ok) throw new Error("status " + response.status);
                    return response.json().then(function (payload) {
                        if (stopped) return;
                        if (payload.status !== "running" || payload.startedAt !== startedAt) showOutcome();
                        else setTimeout(poll, 3000);
                    });
                })
                .catch(function () {
                    if (!stopped) setTimeout(poll, 5000);
                });
        }
        showElapsed();
        clock = setInterval(showElapsed, 1000);
        setTimeout(poll, 3000);
        window.addEventListener("pagehide", stop);
        // A page restored from the back/forward cache keeps its stopped state:
        // read the current state from the server instead of a stale card.
        window.addEventListener("pageshow", function (event) {
            if (event.persisted) window.location.reload();
        });
    }

    document.addEventListener("DOMContentLoaded", function () {
        var op = document.querySelector("[data-op-stream]");
        var logs = document.querySelector("[data-logs-stream]");
        var containerLogs = document.querySelector("[data-container-logs]");
        var editor = document.querySelector("[data-edit-form]");
        var serverLive = document.querySelector("[data-server-live]");
        localizeTimes();
        wireBusyButtons();
        wireAutoSubmit();
        wireNavSearch();
        wireInfoTips();
        if (op) wireOperation(op);
        if (logs) wireLogs(logs);
        if (containerLogs) wireContainerLogs(containerLogs);
        if (editor) wireEditor(editor);
        if (serverLive) wireServerLive(serverLive);
        if (document.querySelector("[data-self-update-wait]")) wireSelfUpdateWait();
        var maintenanceWait = document.querySelector("[data-maintenance-wait]");
        if (maintenanceWait) wireMaintenanceWait(maintenanceWait);
    });
})();
