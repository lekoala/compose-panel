"use strict";
/* Compose Panel browser script. Generated from src/client/main.ts by `bun run build:client`; do not edit directly. */
(() => {

  // src/client/dom.ts
  var MAX_OUTPUT_CHARS = 256 * 1024;
  function each(selector, fn) {
    if (typeof document.querySelectorAll !== "function")
      return;
    Array.prototype.forEach.call(document.querySelectorAll(selector), (element) => fn(element));
  }
  function appendText(pre, text, maxChars) {
    const distance = pre.scrollHeight - pre.scrollTop - pre.clientHeight;
    const stick = !(distance > 24);
    pre.textContent = (pre.textContent ?? "") + text;
    if (pre.textContent.length > maxChars) {
      pre.textContent = pre.textContent.slice(pre.textContent.length - maxChars);
    }
    if (stick)
      pre.scrollTop = pre.scrollHeight;
  }

  // src/client/time.ts
  var ZONE = document.documentElement && document.documentElement.getAttribute("data-timezone") || "";
  var zoneFormatters = null;
  function formatters() {
    if (!zoneFormatters) {
      const dateOpts = {
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        hour12: false
      };
      const timeOpts = { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false };
      if (ZONE) {
        dateOpts.timeZone = ZONE;
        timeOpts.timeZone = ZONE;
      }
      zoneFormatters = {
        dateTime: new Intl.DateTimeFormat("sv-SE", dateOpts),
        time: new Intl.DateTimeFormat("sv-SE", timeOpts)
      };
    }
    return zoneFormatters;
  }
  var LOG_TIMESTAMP = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/g;
  function localizeLogText(text) {
    const dateTime = formatters().dateTime;
    return text.replace(LOG_TIMESTAMP, (stamp) => {
      const date = new Date(stamp);
      return isNaN(date.getTime()) ? stamp : dateTime.format(date);
    });
  }
  function localizeTime(el) {
    const date = new Date(el.getAttribute("datetime"));
    if (isNaN(date.getTime()))
      return;
    const format = formatters();
    el.textContent = el.getAttribute("data-local-time") === "full" ? format.dateTime.format(date) : format.time.format(date);
  }
  function localizeTimes() {
    each("time[data-local-time]", localizeTime);
  }

  // src/client/operations.ts
  var FAVICON_IDLE = "/favicon.svg";
  var BASE_TITLE = document.title;
  function activeIcon() {
    let dark = false;
    try {
      dark = window.matchMedia("(prefers-color-scheme: dark)").matches;
    } catch {}
    return dark ? "/icon-active-on-dark.svg" : "/icon-active-on-light.svg";
  }
  function setBusy(busy) {
    const link = document.getElementById("favicon-svg");
    if (link)
      link.setAttribute("href", busy ? activeIcon() : FAVICON_IDLE);
    document.title = busy ? `● ${BASE_TITLE}` : BASE_TITLE;
  }
  var STATUS_LABELS = {
    running: "Running",
    succeeded: "Succeeded",
    failed: "Failed",
    unknown: "Outcome unknown",
    refused: "Refused",
    intervention: "Intervention required"
  };
  function duration(ms) {
    const s = Math.max(0, Math.round(ms / 1000));
    return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${s % 60} s`;
  }
  function details(snap) {
    const parts = [];
    if (typeof snap.endedAt === "number" && typeof snap.startedAt === "number")
      parts.push(`took ${duration(snap.endedAt - snap.startedAt)}`);
    if (snap.exitCode !== null && snap.exitCode !== undefined)
      parts.push(`exit code ${snap.exitCode}`);
    if (snap.timedOut)
      parts.push(snap.source ? "stopped waiting at the time limit — the action may still be running in the container, so check it before retrying" : "stopped at the time limit — the operation may still be applying changes, so check the stack before retrying");
    if (snap.truncated)
      parts.push("output shortened (only the most recent part is kept)");
    return parts.join(" · ");
  }
  function wireOperation(section) {
    const url = section.getAttribute("data-op-stream");
    const status = document.getElementById("op-status");
    const meta = document.getElementById("op-meta");
    const output = document.getElementById("op-output");
    const note = document.getElementById("op-live-note");
    const refresh = document.getElementById("op-refresh");
    const busyNote = document.getElementById("op-busy-note");
    const initialStatus = section.getAttribute("data-op-status");
    let source = null;
    let open = true;
    if (!url || typeof EventSource === "undefined")
      return;
    if (!status || !output)
      return;
    const statusEl = status;
    const outputEl = output;
    if (initialStatus !== "running")
      return;
    if (note)
      note.hidden = false;
    setBusy(true);
    source = new EventSource(url);
    const activeSource = source;
    activeSource.addEventListener("snapshot", (event) => {
      try {
        const snap = JSON.parse(event.data);
        if (typeof snap.output === "string")
          outputEl.textContent = snap.output;
        renderStatus(snap);
      } catch {}
    });
    activeSource.addEventListener("output", (event) => {
      try {
        const frame = JSON.parse(event.data);
        appendText(outputEl, frame.text, MAX_OUTPUT_CHARS);
      } catch {}
    });
    activeSource.addEventListener("done", (event) => {
      try {
        renderStatus(JSON.parse(event.data));
      } catch {}
      finish();
    });
    activeSource.onerror = () => {};
    function renderStatus(snap) {
      const state = snap.status || "unknown";
      let text;
      statusEl.textContent = STATUS_LABELS[state] || state;
      statusEl.className = `state state-${state}`;
      if (meta) {
        text = details(snap);
        meta.textContent = text ? ` · ${text}` : "";
      }
      if (state !== "running")
        finish();
    }
    function finish() {
      if (!open)
        return;
      open = false;
      try {
        source?.close();
      } catch {}
      setBusy(false);
      if (note)
        note.hidden = true;
      if (busyNote)
        busyNote.hidden = true;
      if (refresh)
        refresh.hidden = false;
      each("[data-op-button]", (button) => {
        if (!button.hasAttribute("data-state-locked"))
          button.disabled = false;
      });
      each("[data-op-input]", (input) => {
        if (!input.hasAttribute("data-state-locked"))
          input.disabled = false;
      });
    }
  }

  // src/client/logs.ts
  var LOG_PREFIX = /^(?:[A-Za-z0-9][\w.-]*\s*\| )?(?:\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z ?)?/;
  function logView(pre, maxChars) {
    let lastPrefix = null;
    let total = 0;
    function row(line, eol) {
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
        end.textContent = `
`;
        element.appendChild(end);
      }
      lastPrefix = shown;
      return element;
    }
    function add(text) {
      const lines = text.split(`
`);
      for (let i = 0;i < lines.length; i++) {
        if (i === lines.length - 1 && lines[i] === "")
          break;
        const line = lines[i];
        if (line === undefined)
          continue;
        const element = row(line, i < lines.length - 1);
        total += element.textContent?.length ?? 0;
        pre.appendChild(element);
      }
      while (total > maxChars && pre.firstChild) {
        total -= pre.firstChild.textContent?.length ?? 0;
        pre.removeChild(pre.firstChild);
      }
      const firstRow = pre.firstChild;
      const firstHead = firstRow?.firstChild;
      if (firstHead && firstHead.className === "log-prefix log-same") {
        firstHead.className = "log-prefix";
      }
    }
    return {
      append(text) {
        const distance = pre.scrollHeight - pre.scrollTop - pre.clientHeight;
        const stick = !(distance > 24);
        add(text);
        if (stick)
          pre.scrollTop = pre.scrollHeight;
      },
      replace(text) {
        pre.textContent = "";
        lastPrefix = null;
        total = 0;
        add(text);
        pre.scrollTop = pre.scrollHeight;
      }
    };
  }
  function plainTextResponse(response) {
    const contentType = response.headers && typeof response.headers.get === "function" ? response.headers.get("content-type") || "" : "";
    if (response.redirected || !response.ok || contentType.toLowerCase().indexOf("text/plain") !== 0) {
      throw new Error("unexpected log response");
    }
    return response.text();
  }
  function wireLogs(section) {
    const snapshot = section.getAttribute("data-logs-snapshot");
    const url = section.getAttribute("data-logs-stream");
    const service = document.getElementById("logs-service");
    const tail = document.getElementById("logs-tail");
    const refresh = document.getElementById("logs-refresh");
    const follow = document.getElementById("logs-follow");
    const stop = document.getElementById("logs-stop");
    const status = document.getElementById("logs-status");
    const output = document.getElementById("logs-output");
    let source = null;
    let carry = "";
    let snapshotRequest = 0;
    if (!url || typeof EventSource === "undefined")
      return;
    if (!follow || !stop || !output)
      return;
    const followButton = follow;
    const stopButton = stop;
    const outputEl = output;
    const view = logView(outputEl, MAX_OUTPUT_CHARS);
    function setStatus(text) {
      if (status)
        status.textContent = text;
    }
    function selection() {
      const params = [];
      if (service && service.value)
        params.push(`service=${encodeURIComponent(service.value)}`);
      if (tail && tail.value)
        params.push(`tail=${encodeURIComponent(tail.value)}`);
      return params.length > 0 ? `?${params.join("&")}` : "";
    }
    function loadSnapshot() {
      if (!snapshot || typeof fetch !== "function")
        return;
      const request = ++snapshotRequest;
      setStatus("Loading recent lines…");
      fetch(snapshot + selection(), { headers: { Accept: "text/plain" } }).then(plainTextResponse).then((text) => {
        if (source || request !== snapshotRequest)
          return;
        view.replace(text);
        setStatus("Not following.");
      }).catch(() => {
        if (source || request !== snapshotRequest)
          return;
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
        } catch {}
        source = null;
      }
      followButton.disabled = false;
      if (refresh)
        refresh.disabled = false;
      stopButton.disabled = true;
      if (reloadSnapshot)
        loadSnapshot();
    }
    function openFollow() {
      let opened = false;
      if (source)
        return;
      snapshotRequest += 1;
      view.replace("");
      setStatus("Connecting…");
      followButton.disabled = true;
      if (refresh)
        refresh.disabled = true;
      stopButton.disabled = false;
      const stream = new EventSource(url + selection());
      source = stream;
      stream.addEventListener("replay", (event) => {
        let payload;
        opened = true;
        try {
          payload = JSON.parse(event.data);
        } catch {
          payload = null;
        }
        carry = "";
        view.replace(payload && typeof payload.text === "string" ? payload.text : "");
        setStatus(payload && payload.truncated ? "Following live. Older lines were dropped to stay within the size limit." : "Following live.");
      });
      stream.addEventListener("chunk", (event) => {
        let incoming;
        try {
          incoming = JSON.parse(event.data)?.text;
        } catch {
          return;
        }
        if (typeof incoming !== "string")
          return;
        carry += incoming;
        const newline = carry.lastIndexOf(`
`);
        if (newline >= 0) {
          view.append(carry.slice(0, newline + 1));
          carry = carry.slice(newline + 1);
        }
      });
      stream.addEventListener("end", (event) => {
        setStatus(event.data || "The log stream ended.");
        shutdown(false);
      });
      stream.onerror = () => {
        if (source && source.readyState === 2) {
          setStatus(opened ? "The connection was closed. Click Follow live to reconnect." : "Could not start following logs. Reload the page: any problem with Docker or this stack is shown at the top.");
          shutdown(false);
          return;
        }
        setStatus("Connection lost. Reconnecting…");
      };
    }
    followButton.addEventListener("click", openFollow);
    if (refresh)
      refresh.addEventListener("click", () => {
        if (!source)
          loadSnapshot();
      });
    const form = document.getElementById("logs-form");
    if (form)
      form.addEventListener("submit", (event) => {
        event.preventDefault();
        if (!source)
          loadSnapshot();
      });
    stopButton.addEventListener("click", () => {
      setStatus("Stopped following.");
      shutdown(false);
    });
    function reselect() {
      if (source) {
        setStatus("Selection changed. Follow live again for the new selection.");
        shutdown(false);
      }
    }
    if (service)
      service.addEventListener("change", reselect);
    if (tail)
      tail.addEventListener("change", reselect);
    window.addEventListener("pagehide", () => {
      shutdown(false);
    });
    loadSnapshot();
  }
  function wireContainerLogs(section) {
    const url = section.getAttribute("data-container-logs");
    const output = document.getElementById("container-logs-output");
    const status = document.getElementById("container-logs-status");
    const refresh = document.getElementById("container-logs-refresh");
    if (!url || !output || typeof fetch !== "function")
      return;
    const endpoint = url;
    const view = logView(output, MAX_OUTPUT_CHARS);
    let snapshotRequest = 0;
    function load() {
      const request = ++snapshotRequest;
      if (status)
        status.textContent = "Loading recent lines…";
      fetch(endpoint, { headers: { Accept: "text/plain" } }).then(plainTextResponse).then((text) => {
        if (request !== snapshotRequest)
          return;
        view.replace(text);
        if (status)
          status.textContent = "Read only: the panel never follows or restarts this container.";
      }).catch(() => {
        if (request !== snapshotRequest)
          return;
        if (status)
          status.textContent = "Could not read the logs. Reload the page to try again.";
      });
    }
    if (refresh)
      refresh.addEventListener("click", load);
    load();
  }

  // src/client/forms.ts
  function wireBusyButtons() {
    each("form", (form) => {
      const button = form.querySelector("button[data-busy-label]");
      if (!button)
        return;
      form.addEventListener("submit", () => {
        setTimeout(() => {
          button.disabled = true;
          button.textContent = button.getAttribute("data-busy-label");
        }, 0);
      });
    });
  }
  function wireEditor(form) {
    let dirty = false;
    let submitting = false;
    form.addEventListener("input", () => {
      dirty = true;
    });
    form.addEventListener("submit", () => {
      submitting = true;
    });
    window.addEventListener("beforeunload", (event) => {
      if (dirty && !submitting) {
        event.preventDefault();
        event.returnValue = "";
      }
    });
    form.addEventListener("keydown", (event) => {
      const e = event;
      if ((e.ctrlKey || e.metaKey) && (e.key === "s" || e.key === "S")) {
        e.preventDefault();
        const submit = form.requestSubmit;
        if (typeof submit === "function")
          form.requestSubmit();
      }
    });
    Array.prototype.forEach.call(form.querySelectorAll("textarea[data-code]"), (area) => wireIndent(area));
    Array.prototype.forEach.call(form.querySelectorAll("textarea[data-sensitive]"), (area) => maskSensitive(area));
    const actions = form.querySelector(".form-actions");
    if (actions) {
      const hint = document.createElement("p");
      hint.className = "muted keys";
      hint.textContent = "Tab indents. Press Esc, then Tab, to leave a field. Ctrl+S (⌘S) saves.";
      if (actions.parentNode)
        actions.parentNode.insertBefore(hint, actions.nextSibling);
    }
  }
  function wireIndent(area) {
    let release = false;
    area.addEventListener("keydown", (event) => {
      const e = event;
      if (e.key === "Escape") {
        release = true;
        return;
      }
      if (e.key !== "Tab" || e.ctrlKey || e.altKey || e.metaKey || e.shiftKey || release) {
        if (e.key !== "Shift")
          release = false;
        return;
      }
      e.preventDefault();
      if (!document.execCommand || !document.execCommand("insertText", false, "  ")) {
        area.setRangeText("  ", area.selectionStart, area.selectionEnd, "end");
        area.dispatchEvent(new Event("input", { bubbles: true }));
      }
    });
    area.addEventListener("blur", () => {
      release = false;
    });
  }
  function maskSensitive(area) {
    if (!area.value)
      return;
    const lines = area.value.split(`
`).filter((line) => line.trim() !== "").length;
    const button = document.createElement("button");
    button.type = "button";
    button.className = "btn reveal";
    button.textContent = `Show values (${lines} line${lines === 1 ? "" : "s"})`;
    area.hidden = true;
    if (area.parentNode)
      area.parentNode.insertBefore(button, area);
    button.addEventListener("click", () => {
      area.hidden = false;
      button.remove();
      area.focus();
    });
  }
  function wireAutoSubmit() {
    each("select[data-auto-submit]", (select) => {
      const form = select.form;
      if (!form)
        return;
      const fallback = form.querySelector("[data-auto-submit-fallback]");
      if (fallback)
        fallback.hidden = true;
      select.addEventListener("change", () => {
        form.submit();
      });
    });
  }

  // src/client/navigation.ts
  function wireNavDrawer() {
    const sidebar = document.querySelector("details.sidebar");
    if (!sidebar)
      return;
    const drawer = sidebar;
    let mobile;
    try {
      mobile = window.matchMedia("(max-width: 52rem)");
    } catch {
      mobile = null;
    }
    if (!mobile)
      return;
    const query = mobile;
    function syncNavigation() {
      drawer.open = !query.matches;
    }
    const legacy = query;
    if (typeof query.addEventListener === "function")
      query.addEventListener("change", syncNavigation);
    else if (typeof legacy.addListener === "function")
      legacy.addListener(syncNavigation);
    syncNavigation();
    document.addEventListener("keydown", (event) => {
      const e = event;
      if (e.key !== "Escape" || !query.matches || !drawer.open)
        return;
      drawer.open = false;
    });
    document.addEventListener("click", (event) => {
      if (!query.matches || !drawer.open)
        return;
      if (drawer.contains(event.target))
        return;
      drawer.open = false;
    });
  }
  function wireInfoTips() {
    function place(tip) {
      const parent = tip.parentElement;
      if (!parent)
        return;
      const button = parent.querySelector("button");
      if (!button)
        return;
      const anchor = button.getBoundingClientRect();
      const gap = 8;
      tip.style.margin = "0";
      tip.style.inset = "auto";
      const box = tip.getBoundingClientRect();
      const width = document.documentElement.clientWidth;
      const height = document.documentElement.clientHeight;
      const left = Math.max(gap, Math.min(anchor.left, width - box.width - gap));
      let top = anchor.bottom + gap;
      if (top + box.height > height - gap)
        top = anchor.top - box.height - gap;
      top = Math.max(gap, Math.min(top, height - box.height - gap));
      tip.style.left = `${left}px`;
      tip.style.top = `${top}px`;
    }
    each(".info-body[popover]", (tip) => {
      tip.addEventListener("toggle", (event) => {
        if (event.newState === "open")
          place(tip);
      });
    });
    function reposition() {
      each(".info-body:popover-open", place);
    }
    window.addEventListener("resize", reposition);
    document.addEventListener("scroll", reposition, true);
  }
  function wireNavSearch() {
    const input = document.querySelector("[data-nav-search]");
    const list = document.getElementById("nav-list");
    const empty = document.getElementById("nav-empty");
    if (!input)
      return;
    const searchInput = input;
    const items = list ? Array.prototype.slice.call(list.querySelectorAll("li")) : [];
    const rows = [];
    each("tbody tr a.stack-name", (link) => {
      const row = link.closest ? link.closest("tr") : null;
      if (row)
        rows.push(row);
    });
    function apply() {
      const query = searchInput.value.trim().toLowerCase();
      let shown = 0;
      items.forEach((item) => {
        const match = query === "" || (item.textContent ?? "").toLowerCase().indexOf(query) !== -1;
        item.hidden = !match;
        if (match)
          shown += 1;
      });
      if (empty)
        empty.hidden = query === "" || shown !== 0;
      rows.forEach((row) => {
        const name = ((row.querySelector("a.stack-name") || row).textContent ?? "").toLowerCase();
        row.hidden = query !== "" && name.indexOf(query) === -1;
      });
    }
    input.addEventListener("input", apply);
    input.addEventListener("search", apply);
  }

  // src/client/server-live.ts
  function applyServer(payload, measured) {
    if (payload.runningContainers !== null && payload.runningContainers !== undefined) {
      const running = document.getElementById("live-running");
      if (running)
        running.textContent = String(payload.runningContainers);
    }
    if (payload.attentionCount !== null && payload.attentionCount !== undefined) {
      const attentionCount = document.getElementById("live-attention");
      if (attentionCount)
        attentionCount.textContent = String(payload.attentionCount);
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
      if (exitedCount)
        exitedCount.textContent = String(payload.exitedCount);
      if (exitedBody)
        exitedBody.innerHTML = payload.exitedHtml;
      if (exited) {
        if ((payload.exitedCount ?? 0) > 0)
          exited.removeAttribute("hidden");
        else
          exited.setAttribute("hidden", "");
      }
    }
  }
  function wireServerLive(section) {
    const url = section.getAttribute("data-server-stats");
    const toggle = document.getElementById("server-live");
    const status = document.getElementById("server-live-status");
    if (!url || !toggle || typeof fetch !== "function")
      return;
    const endpoint = url;
    const liveToggle = toggle;
    let interval = parseInt(section.getAttribute("data-live-interval") ?? "", 10);
    if (!isFinite(interval) || interval < 1000)
      interval = 15000;
    function statsUrl() {
      const stacksBody = document.getElementById("live-stacks");
      const total = stacksBody ? stacksBody.getAttribute("data-mem-total") : null;
      if (!total)
        return endpoint;
      return `${endpoint}${endpoint.indexOf("?") === -1 ? "?" : "&"}mem=${encodeURIComponent(total)}`;
    }
    let enabled = false;
    let timer = null;
    let controller = null;
    let lastMeasured = "";
    const measured = { statsAt: null, stacksAt: null };
    const timeEl = document.getElementById("live-read-at");
    function setStatus(text) {
      if (status)
        status.textContent = text;
    }
    function missing(value) {
      return value === null || value === undefined;
    }
    function oldestMeasurement() {
      if (measured.statsAt === null)
        return measured.stacksAt;
      if (measured.stacksAt === null)
        return measured.statsAt;
      return Math.min(measured.statsAt, measured.stacksAt);
    }
    function showMeasuredTime(at) {
      if (!timeEl)
        return "";
      if (at === null)
        return timeEl.textContent ?? "";
      timeEl.setAttribute("datetime", new Date(at).toISOString());
      localizeTime(timeEl);
      return timeEl.textContent ?? "";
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
        } catch {}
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
      if (!enabled || document.hidden)
        return;
      timer = setTimeout(tick, interval);
    }
    function tick() {
      if (!enabled || document.hidden)
        return;
      controller = new AbortController;
      fetch(statsUrl(), { headers: { Accept: "application/json" }, signal: controller.signal }).then((response) => {
        if (response.status === 401) {
          stop();
          liveToggle.checked = false;
          setStatus("Session ended. Reload the page to sign in again.");
          return null;
        }
        if (!response.ok)
          throw new Error(`status ${response.status}`);
        return response.json();
      }).then((payload) => {
        if (!payload)
          return;
        applyServer(payload, measured);
        const label = showMeasuredTime(oldestMeasurement());
        lastMeasured = label;
        const partial = missing(payload.statsHtml) || missing(payload.stacksHtml) || missing(payload.attentionHtml) || missing(payload.exitedHtml);
        if (partial) {
          setStatus(label ? `Live · partial update · measurements from ${label}` : "Live · partial update");
        } else {
          setStatus(label ? `Live · updated ${label}` : "Live · updated");
        }
        schedule();
      }).catch((error) => {
        if (error && error.name === "AbortError")
          return;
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

  // src/client/maintenance.ts
  function wireSelfUpdateWait() {
    const startedAt = Date.now();
    let wentDown = false;
    function tick() {
      fetch("/health/live", { cache: "no-store" }).then((response) => {
        if (!response.ok)
          throw new Error(`status ${response.status}`);
        if (wentDown || Date.now() - startedAt > 20000) {
          window.location.reload();
          return;
        }
        setTimeout(tick, 2000);
      }).catch(() => {
        wentDown = true;
        setTimeout(tick, 2000);
      });
    }
    setTimeout(tick, 2000);
  }
  function wireMaintenanceWait(section) {
    const statusUrl = section.getAttribute("data-maintenance-wait");
    const startedAt = Number(section.getAttribute("data-started-at"));
    const elapsed = section.querySelector("[data-maintenance-elapsed]");
    const hint = section.querySelector("[data-maintenance-hint]");
    let stopped = false;
    let clock = null;
    if (!statusUrl)
      return;
    const endpoint = statusUrl;
    if (hint && hint.getAttribute("data-live-text"))
      hint.textContent = hint.getAttribute("data-live-text");
    function stop() {
      stopped = true;
      if (clock)
        clearInterval(clock);
      clock = null;
    }
    function showOutcome() {
      stop();
      if (window.location.pathname === "/server" && !window.location.search)
        window.location.reload();
      else
        window.location.replace("/server#maintenance");
    }
    function signedOut() {
      stop();
      if (elapsed)
        elapsed.textContent = "";
      if (hint && hint.getAttribute("data-signed-out-text"))
        hint.textContent = hint.getAttribute("data-signed-out-text");
    }
    function showElapsed() {
      if (!elapsed || !startedAt)
        return;
      const seconds = Math.max(0, Math.floor((Date.now() - startedAt) / 1000));
      const minutes = Math.floor(seconds / 60);
      elapsed.textContent = ` · running for ${minutes > 0 ? `${minutes} min ` : ""}${seconds % 60} s`;
    }
    function poll() {
      if (stopped)
        return;
      fetch(endpoint, { cache: "no-store", redirect: "manual", headers: { Accept: "application/json" } }).then((response) => {
        if (stopped)
          return;
        if (response.type === "opaqueredirect" || response.status === 401 || response.status === 403) {
          signedOut();
          return;
        }
        if (!response.ok)
          throw new Error(`status ${response.status}`);
        return response.json().then((payload) => {
          if (stopped)
            return;
          if (payload.status !== "running" || payload.startedAt !== startedAt)
            showOutcome();
          else
            setTimeout(poll, 3000);
        });
      }).catch(() => {
        if (!stopped)
          setTimeout(poll, 5000);
      });
    }
    showElapsed();
    clock = setInterval(showElapsed, 1000);
    setTimeout(poll, 3000);
    window.addEventListener("pagehide", stop);
    window.addEventListener("pageshow", (event) => {
      if (event.persisted)
        window.location.reload();
    });
  }

  // src/client/clipboard.ts
  function wireCopyButtons() {
    each("button[data-copy]", (button) => {
      button.hidden = false;
      if (button.getAttribute("data-copy-wired") === "1")
        return;
      button.setAttribute("data-copy-wired", "1");
      const original = button.textContent || "Copy";
      button.addEventListener("click", () => {
        const text = button.getAttribute("data-copy") ?? "";
        const done = () => {
          button.textContent = "Copied";
          setTimeout(() => {
            button.textContent = original;
          }, 1500);
        };
        if (navigator.clipboard?.writeText) {
          navigator.clipboard.writeText(text).then(done, () => fallbackCopy(text, done));
        } else {
          fallbackCopy(text, done);
        }
      });
    });
  }
  function fallbackCopy(text, done) {
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.className = "clipboard-scratch";
    document.body.appendChild(area);
    area.select();
    try {
      if (document.execCommand("copy"))
        done();
    } finally {
      area.remove();
    }
  }

  // src/client/main.ts
  wireNavDrawer();
  document.addEventListener("DOMContentLoaded", () => {
    const op = document.querySelector("[data-op-stream]");
    const logs = document.querySelector("[data-logs-stream]");
    const containerLogs = document.querySelector("[data-container-logs]");
    const editor = document.querySelector("[data-edit-form]");
    const serverLive = document.querySelector("[data-server-live]");
    localizeTimes();
    wireBusyButtons();
    wireAutoSubmit();
    wireNavSearch();
    wireInfoTips();
    wireCopyButtons();
    if (op)
      wireOperation(op);
    if (logs)
      wireLogs(logs);
    if (containerLogs)
      wireContainerLogs(containerLogs);
    if (editor)
      wireEditor(editor);
    if (serverLive)
      wireServerLive(serverLive);
    if (document.querySelector("[data-self-update-wait]"))
      wireSelfUpdateWait();
    const maintenanceWait = document.querySelector("[data-maintenance-wait]");
    if (maintenanceWait)
      wireMaintenanceWait(maintenanceWait);
  });
})();
