/* Compose Panel live updates: operation output, log follow over SSE, and small
 * form conveniences. Vanilla TypeScript bundled to public/app.js; progressive
 * enhancement: every page works without it. Live regions are replaced with
 * server-rendered, escaped fragments; every other server text is inserted via
 * textContent, never HTML. */
import { localizeTimes } from "./time.ts";
import { wireOperation } from "./operations.ts";
import { wireContainerLogs, wireLogs } from "./logs.ts";
import { wireAutoSubmit, wireBusyButtons, wireEditor } from "./forms.ts";
import { wireInfoTips, wireNavDrawer, wireNavSearch } from "./navigation.ts";
import { wireServerLive } from "./server-live.ts";
import { wireMaintenanceWait, wireSelfUpdateWait } from "./maintenance.ts";
import { wireCopyButtons } from "./clipboard.ts";

// Runs immediately (this script is deferred, so the DOM is parsed):
// wide screens must not flash a closed sidebar.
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
    if (op) wireOperation(op);
    if (logs) wireLogs(logs);
    if (containerLogs) wireContainerLogs(containerLogs);
    if (editor) wireEditor(editor);
    if (serverLive) wireServerLive(serverLive);
    if (document.querySelector("[data-self-update-wait]")) wireSelfUpdateWait();
    const maintenanceWait = document.querySelector("[data-maintenance-wait]");
    if (maintenanceWait) wireMaintenanceWait(maintenanceWait);
});
