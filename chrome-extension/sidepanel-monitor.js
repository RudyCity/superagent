/* Activity monitor for the Superagent side panel. Polls the Core while the panel is visible and
   renders background tasks, git changes, subagents and advisor health into the macros/context
   panels. Every server-provided string is escaped before it reaches innerHTML. */

const MONITOR_POLL_MS = 5000;
const MONITOR_MAX_BACKOFF_MS = 30000;
const MONITOR_MAX_FAILURES = 5;
const MONITOR_MAX_ROWS = 16;
const MONITOR_MAX_TASKS = 4;
const MONITOR_MAX_CHANGES = 5;
const MONITOR_MAX_SUBAGENTS = 4;

function monitorEscape(value) {
  const helpers = window.SA;
  if (helpers && typeof helpers.escapeHtml === "function") {
    return helpers.escapeHtml(String(value == null ? "" : value));
  }
  return String(value == null ? "" : value).replace(/[&<>"']/g, (character) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;"
  })[character]);
}

let monitorModuleInitialized = false;
let monitorPollTimer = null;
let monitorPollInFlight = false;
let monitorFailureCount = 0;
let monitorRefreshQueued = false;

/* ------------------------------------ helpers ------------------------------------- */

function monitorHelpers() {
  return window.SA && typeof window.SA === "object" ? window.SA : null;
}

function monitorElement(id) {
  return document.getElementById(id);
}

function monitorApiFetch(path, options) {
  const helpers = monitorHelpers();
  return helpers && typeof helpers.apiFetch === "function" ? helpers.apiFetch(path, options) : null;
}

function monitorToast(message, kind) {
  const helpers = monitorHelpers();
  if (helpers && typeof helpers.toast === "function") helpers.toast(message, kind);
  else console.warn("[monitor]", message);
}

async function monitorGetJson(path) {
  const request = monitorApiFetch(path);
  if (!request) return null;
  try {
    const response = await request;
    if (!response || !response.ok) return null;
    return await response.json();
  } catch (error) {
    return null;
  }
}

function monitorNumber(value) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : 0;
}

/* ------------------------------------ polling ------------------------------------ */

function monitorSchedule(delayMs) {
  if (monitorPollTimer) clearTimeout(monitorPollTimer);
  monitorPollTimer = setTimeout(() => {
    monitorPollTimer = null;
    void monitorPoll();
  }, Math.max(0, delayMs));
}

async function monitorPoll() {
  if (document.hidden) return;
  if (monitorPollInFlight) {
    monitorSchedule(MONITOR_POLL_MS);
    return;
  }
  monitorPollInFlight = true;
  let succeeded = false;
  try {
    const results = await Promise.all([
      monitorGetJson("/api/background-tasks"),
      monitorGetJson("/api/git/changes"),
      monitorGetJson("/api/instances"),
      monitorGetJson("/api/advisor/status")
    ]);
    succeeded = results.some((payload) => payload != null);
    monitorRenderActivity(results[0], results[1], results[2]);
    monitorRenderAdvisor(results[3]);
  } catch (error) {
    console.warn("[monitor] poll failed", error);
  } finally {
    monitorPollInFlight = false;
    monitorFailureCount = succeeded ? 0 : monitorFailureCount + 1;
    const delay = monitorFailureCount >= MONITOR_MAX_FAILURES
      ? MONITOR_MAX_BACKOFF_MS
      : MONITOR_POLL_MS;
    if (monitorRefreshQueued) {
      monitorRefreshQueued = false;
      monitorSchedule(0);
    } else if (!document.hidden) {
      monitorSchedule(delay);
    }
  }
}

function monitorRefreshNow() {
  if (monitorPollInFlight) {
    monitorRefreshQueued = true;
    return;
  }
  void monitorPoll();
}

/* ----------------------------------- rendering ----------------------------------- */

function monitorTaskRow(t) {
  const running = !t.hasExited;
  const detail = running ? "task" : "exited" + (t.exitCode == null ? "" : " " + t.exitCode);
  return `
    <li class="list-item" data-monitor-task="${monitorEscape(t.id)}">
      <div class="list-item-main"><span class="mono-note">${monitorEscape(t.command)}</span></div>
      <span class="list-item-meta">${monitorEscape(detail)}</span>
      ${running ? '<button class="btn btn-xs" type="button" data-kill-task="' + monitorEscape(t.id) + '">Kill</button>' : ""}
    </li>`;
}

function monitorChangeRow(change) {
  const filepath = String(change.filepath == null ? "" : change.filepath);
  const filename = filepath.split(/[\\/]/).pop() || filepath;
  return `
    <li class="list-item">
      <div class="list-item-main"><span class="mono-note">${monitorEscape(filename)}</span></div>
      <span class="list-item-meta">${monitorEscape(change.status)}</span>
    </li>`;
}

function monitorSubagentRow(agent) {
  const label = agent.typeName || agent.role || agent.id || "subagent";
  const task = agent.currentTask || agent.prompt || "";
  const shortId = String(agent.id == null ? "" : agent.id).slice(0, 8);
  return `
    <li class="list-item">
      <div class="list-item-main">
        <span>${monitorEscape(label)}</span>
        <div class="mono-note">${monitorEscape(shortId)}${task ? " · " + monitorEscape(String(task).slice(0, 90)) : ""}</div>
      </div>
      <span class="list-item-meta">${monitorEscape(agent.status)}</span>
    </li>`;
}

function monitorSectionRow(label, count) {
  return `
    <li class="list-item">
      <div class="list-item-main"><span class="mono-note">${monitorEscape(label + " (" + count + ")")}</span></div>
    </li>`;
}

function monitorRenderActivity(tasksPayload, changesPayload, instancesPayload) {
  const list = monitorElement("monitor-list");
  if (!list) return;

  const tasks = tasksPayload && tasksPayload.success && Array.isArray(tasksPayload.tasks) ? tasksPayload.tasks : [];
  const changes = changesPayload && changesPayload.success && Array.isArray(changesPayload.changes) ? changesPayload.changes : [];
  const subagents = instancesPayload && Array.isArray(instancesPayload.subagents) ? instancesPayload.subagents : [];
  const runningTasks = tasks.filter((task) => !task.hasExited);
  const exitedTasks = tasks.filter((task) => task.hasExited);
  const runningAgents = subagents.filter((agent) => agent.status === "running");

  const rows = [];
  const addRows = (items, limit, render) => {
    items.slice(0, limit).forEach((item) => rows.push(render(item)));
    if (items.length > limit) {
      rows.push(monitorSectionRow("more", items.length - limit));
    }
  };

  if (runningTasks.length > 0) {
    rows.push(monitorSectionRow("Background tasks", runningTasks.length));
    addRows(runningTasks, MONITOR_MAX_TASKS, monitorTaskRow);
  }
  if (changes.length > 0) {
    rows.push(monitorSectionRow("File changes", changes.length));
    addRows(changes, MONITOR_MAX_CHANGES, monitorChangeRow);
  }
  if (runningAgents.length > 0) {
    rows.push(monitorSectionRow("Subagents", runningAgents.length));
    addRows(runningAgents, MONITOR_MAX_SUBAGENTS, monitorSubagentRow);
  }
  if (rows.length === 0 && exitedTasks.length > 0) {
    rows.push(monitorSectionRow("Finished tasks", exitedTasks.length));
    addRows(exitedTasks, MONITOR_MAX_TASKS, monitorTaskRow);
  }
  if (rows.length === 0) {
    rows.push(`
      <li class="list-item">
        <div class="list-item-main"><span class="mono-note">No background activity</span></div>
      </li>`);
  }

  const visible = rows.slice(0, MONITOR_MAX_ROWS);
  if (rows.length > MONITOR_MAX_ROWS) {
    visible.push(monitorSectionRow("more rows", rows.length - MONITOR_MAX_ROWS));
  }
  list.innerHTML = visible.join("");
}

function monitorRenderAdvisor(payload) {
  const host = monitorElement("advisor-status");
  if (!host) return;
  if (!payload || payload.success === false || !payload.config) {
    host.innerHTML = '<span class="mono-note">Advisor status unavailable</span>';
    return;
  }
  const config = payload.config || {};
  const metrics = payload.metrics || {};
  const enabled = config.enabled !== false;
  const parts = [
    enabled ? "Advisor on" : "Advisor off",
    "events " + monitorNumber(metrics.totalEvents),
    "warnings " + monitorNumber(metrics.totalWarnings),
    "pauses " + monitorNumber(metrics.totalPauses),
    "warn at " + monitorNumber(config.warnThreshold),
    "pause at " + monitorNumber(config.pauseThreshold)
  ];
  host.innerHTML = parts
    .map((part) => '<span class="mono-note">' + monitorEscape(part) + "</span>")
    .join(" · ");
}

/* ------------------------------------- actions ----------------------------------- */

async function monitorKillTask(id, button) {
  if (!id) return;
  const request = monitorApiFetch("/api/background-tasks/kill", {
    method: "POST",
    body: JSON.stringify({ id })
  });
  if (!request) {
    monitorToast("Core connection unavailable", "warning");
    if (button) button.disabled = false;
    return;
  }
  try {
    const response = await request;
    if (!response || !response.ok) throw new Error("HTTP " + (response ? response.status : "unavailable"));
    monitorToast("Stopped background task", "info");
    monitorFailureCount = 0;
    monitorRefreshNow();
  } catch (error) {
    monitorToast("Could not stop task: " + (error.message || String(error)), "error");
    if (button) button.disabled = false;
  }
}

/* ------------------------------------ bootstrap ---------------------------------- */

function monitorInit() {
  if (monitorModuleInitialized) return;
  monitorModuleInitialized = true;

  const list = monitorElement("monitor-list");
  if (list) {
    list.addEventListener("click", (event) => {
      const target = event.target;
      const button = target && typeof target.closest === "function" ? target.closest("[data-kill-task]") : null;
      if (!button) return;
      event.preventDefault();
      button.disabled = true;
      void monitorKillTask(button.getAttribute("data-kill-task"), button);
    });
  }

  for (const id of ["btn-refresh-macros", "btn-refresh-compaction"]) {
    const button = monitorElement(id);
    if (button) button.addEventListener("click", () => monitorRefreshNow());
  }

  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      if (monitorPollTimer) clearTimeout(monitorPollTimer);
      monitorPollTimer = null;
      return;
    }
    monitorFailureCount = 0;
    monitorRefreshNow();
  });

  const helpers = monitorHelpers();
  if (helpers && typeof helpers.on === "function") {
    helpers.on("tab", (view) => {
      if (view === "macros" || view === "advisor") monitorRefreshNow();
    });
    helpers.on("subagents", () => monitorRefreshNow());
  }

  monitorRefreshNow();
}

/* ------------------------------------ public API --------------------------------- */

window.SidepanelMonitor = {
  init: monitorInit,
  refresh: monitorRefreshNow,
  escape: monitorEscape
};
