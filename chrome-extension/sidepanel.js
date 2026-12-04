/* Superagent SidePanel shell.
   Owns connection state, loopback auth bootstrap, the authorized fetch wrapper,
   SSE dispatch and chat turn submission. Leaf modules attach to window.SA. */

const DEFAULT_BASE_URL = "http://localhost:7888";
const STATUS_CHECK_CONNECTED_MS = 20000;
const STATUS_CHECK_DISCONNECTED_MS = 5000;
const AUTH_FAILURE_THROTTLE_MS = 30000;
const BOOT_DEBOUNCE_MS = 3000;
const MAX_SAVED_WORKSPACES = 100;

let BASE_URL = DEFAULT_BASE_URL;

const state = {
  baseUrl: DEFAULT_BASE_URL,
  token: "",
  sessionId: null,
  workspace: "",
  mode: "single",
  connected: false,
  unauthorized: false,
  agentRunning: false,
  planState: "IDLE",
  turnId: null,
  chatSubmitPending: false,
  booting: false,
  lastBootAttemptAt: 0,
  lastAuthFailureAt: 0,
  context: { promptTokens: 0, completionTokens: 0, contextWindowLimit: 0, tokensPerSecond: 0 },
  pendingPermission: null,
  pendingQuestion: null,
  version: "",
  clientId: "",
  windowId: "",
  profileName: "",
  lastNavigationUrl: ""
};

const listeners = new Map();
let eventSource = null;
// Every teardown/setup starts a new generation. A setup that was awaiting an
// IPC round-trip while another setup began must not adopt its own stream.
let sseGeneration = 0;

function on(eventName, handler) {
  if (!listeners.has(eventName)) listeners.set(eventName, new Set());
  listeners.get(eventName).add(handler);
  return () => listeners.get(eventName)?.delete(handler);
}

function emit(eventName, detail) {
  for (const handler of listeners.get(eventName) || []) {
    try {
      handler(detail);
    } catch (error) {
      console.error("[sidepanel] listener failed", eventName, error);
    }
  }
}

const byId = (id) => document.getElementById(id);

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function formatDuration(ms) {
  const total = Math.max(0, Number(ms) || 0);
  if (total < 1000) return total + "ms";
  if (total < 60000) return (total / 1000).toFixed(1) + "s";
  const minutes = Math.floor(total / 60000);
  const seconds = Math.round((total % 60000) / 1000);
  return minutes + "m " + seconds + "s";
}

function ui() {
  return window.SidepanelUI || null;
}

function toast(message, kind) {
  if (window.SidepanelToast && typeof window.SidepanelToast.show === "function") {
    window.SidepanelToast.show(message, kind);
    return;
  }
  console.warn("[sidepanel] toast", kind || "info", message);
}

async function readStored(keys) {
  try {
    return await chrome.storage.local.get(keys);
  } catch {
    return {};
  }
}

async function writeStored(values) {
  try {
    await chrome.storage.local.set(values);
  } catch (error) {
    console.warn("[sidepanel] storage write failed", error);
  }
}

/* ---------------- authorized transport ---------------- */

const originalFetch = window.fetch.bind(window);

window.fetch = async (url, options = {}) => {
  let targetUrl;
  try {
    targetUrl = new URL(typeof url === "string" ? url : url.url, window.location.href);
  } catch {
    return originalFetch(url, options);
  }
  // Never forward privileged backend headers to another origin.
  if (targetUrl.origin !== new URL(BASE_URL).origin) {
    return originalFetch(url, options);
  }
  const headers = new Headers(options.headers || (url instanceof Request ? url.headers : undefined));
  headers.set("X-Client-Mode", "chrome-extension");
  if (state.token) headers.set("Authorization", "Bearer " + state.token);
  if (state.sessionId) headers.set("X-Session-Id", state.sessionId);
  if (state.workspace) headers.set("X-Workspace-Path", state.workspace);
  const response = await originalFetch(url, { ...options, headers });
  if (response.status === 401 || response.status === 403) handleAuthFailure(response.status);
  return response;
};

async function apiFetch(path, init = {}) {
  const headers = new Headers(init.headers || {}); if (init.body && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
  return fetch(BASE_URL + path, { ...init, headers });
}

async function apiJson(path, init = {}) {
  const response = await apiFetch(path, init);
  if (!response.ok) {
    let detail = "";
    try {
      detail = (await response.text()).slice(0, 240);
    } catch {
      detail = "";
    }
    throw new Error("HTTP " + response.status + (detail ? " — " + detail : ""));
  }
  return response.json();
}

/* ---------------- loopback auth bootstrap ---------------- */

async function requestExtensionToken(method) {
  return originalFetch(BASE_URL + "/api/auth/extension-token", {
    method,
    headers: { "X-Client-Mode": "chrome-extension" }
  });
}

async function fetchLocalCoreToken() {
  let response = await requestExtensionToken("POST");
  if (response.status === 404 || response.status === 405) {
    // Older cores only expose the GET form of the bootstrap route.
    response = await requestExtensionToken("GET");
  }
  if (!response.ok) return null;
  try {
    const data = await response.json();
    return typeof data.token === "string" && data.token ? data.token : null;
  } catch {
    return null;
  }
}

async function refreshLocalToken() {
  let token = null;
  try {
    token = await fetchLocalCoreToken();
  } catch (error) {
    console.warn("[auth] token refresh failed", error);
  }
  if (!token || token === state.token) return false;
  state.token = token;
  try {
    await chrome.storage.session.set({ apiToken: token });
  } catch {
    // Session storage is best-effort; the in-memory token still works.
  }
  const stored = await readStored(["rememberToken"]);
  if (stored.rememberToken !== false) await writeStored({ savedApiToken: token });
  emit("token", token);
  return true;
}

async function diagnoseLocalAuth() {
  const output = byId("auth-diagnostics");
  try {
    const response = await requestExtensionToken("POST");
    const body = await response.text();
    console.warn("[auth] extension-token bootstrap ->", response.status, body.slice(0, 160));
    if (output) {
      output.classList.remove("hidden");
      output.textContent = "bootstrap HTTP " + response.status + " · " + body.slice(0, 160);
    }
    return { ok: response.ok, status: response.status, body };
  } catch (error) {
    console.warn("[auth] extension-token bootstrap -> network error", error);
    if (output) {
      output.classList.remove("hidden");
      output.textContent = "bootstrap network error: " + String(error);
    }
    return { ok: false, status: 0, body: String(error) };
  }
}

async function connectWithToken(token) {
  const trimmed = String(token || "").trim();
  if (!trimmed) {
    toast("Enter the Core token before connecting", "warning");
    return;
  }
  state.token = trimmed;
  try {
    await chrome.storage.session.set({ apiToken: trimmed });
  } catch {
    // Best-effort only.
  }
  const stored = await readStored(["rememberToken"]);
  if (stored.rememberToken !== false) await writeStored({ savedApiToken: trimmed });
  await bootSidepanel(true);
}

/* ---------------- connection lifecycle ---------------- */

function setHeaderVisible(visible) {
  const header = byId("app-header");
  if (!header) return;
  header.classList.toggle("hidden", !visible);
}

function setConnectionStatus(status, detail) {
  const badge = byId("connection-status");
  const label = byId("connection-status-text");
  const hint = byId("connection-hint");
  const retry = byId("btn-retry-connect");
  const map = { online: "Online", busy: "Working", offline: "Offline", unauthorized: "Unauthorized" };
  if (badge) badge.dataset.state = status;
  if (label) label.textContent = map[status] || status;
  if (hint) {
    const text = detail || (status === "offline"
      ? "Start the Core to connect"
      : status === "unauthorized"
        ? "Token rejected — open connection settings"
        : "");
    hint.textContent = text;
    hint.classList.toggle("hidden", !text);
  }
  if (retry) retry.classList.toggle("hidden", status === "online" || status === "busy");
  state.connected = status === "online" || status === "busy";
}

async function probeCoreStatus() {
  try {
    const response = await apiFetch("/api/status");
    if (response.status === 401 || response.status === 403) return { unauthorized: true };
    if (!response.ok) return null;
    return await response.json();
  } catch {
    return null;
  }
}

function revealTokenToggle() {
  const panel = byId("token-strip");
  if (panel || document.getElementById("btn-toggle-token")) {
    if (panel) panel.classList.add("hidden");
    const toggle = document.getElementById("btn-toggle-token");
    if (toggle) toggle.classList.remove("hidden");
  }
}

function handleAuthFailure(httpStatus) {
  state.unauthorized = true;
  setHeaderVisible(true);
  setConnectionStatus("unauthorized");
  const now = Date.now();
  if (now - state.lastAuthFailureAt < AUTH_FAILURE_THROTTLE_MS) return;
  state.lastAuthFailureAt = now;
  console.warn("[auth] request rejected", httpStatus);
  revealTokenToggle();
  const messages = byId("chat-messages");
  if (messages && ui()?.appendMessage) {
    ui().appendMessage("system", "Connection rejected (HTTP " + httpStatus + "). Refreshing the local token…");
  }
  void (async () => {
    if (await refreshLocalToken()) void bootSidepanel(true);
  })();
}

async function bootSidepanel(force) {
  if (state.booting) return;
  const now = Date.now();
  if (!force && now - state.lastBootAttemptAt < BOOT_DEBOUNCE_MS) return;
  state.booting = true;
  state.lastBootAttemptAt = now;
  window.__bootstrapping = true;
  setHeaderVisible(false);
  setConnectionStatus("offline", "Connecting to local Core…");
  try {
    if (!state.token) await refreshLocalToken();
    let probe = await probeCoreStatus();
    if (!probe || probe.unauthorized) {
      if (await refreshLocalToken()) probe = await probeCoreStatus();
    }
    if (!probe || probe.unauthorized) {
      state.unauthorized = Boolean(probe && probe.unauthorized);
      setHeaderVisible(true);
      setConnectionStatus(state.unauthorized ? "unauthorized" : "offline");
      revealTokenToggle();
      return;
    }
    await enterSidepanel(probe);
  } catch (error) {
    console.warn("[boot] failed", error);
    setHeaderVisible(true);
    setConnectionStatus("offline", String(error && error.message ? error.message : error));
    revealTokenToggle();
  } finally {
    state.booting = false;
    window.__bootstrapping = false;
  }
}

async function enterSidepanel(status) {
  state.version = status.version || "";
  state.mode = status.mode || "single";
  state.planState = status.planState || "IDLE";
  state.agentRunning = Boolean(status.agentRunning);
  state.unauthorized = false;

  setHeaderVisible(true);
  setConnectionStatus(state.agentRunning ? "busy" : "online");

  const modeText = byId("active-mode-text");
  if (modeText) modeText.textContent = state.mode;

  const stored = await readStored(["lastWorkspacePath", "extensionProfileName"]);
  state.profileName = stored.extensionProfileName || "";
  const workspace = state.workspace || status.workspace || stored.lastWorkspacePath || "";
  if (workspace) setWorkspace(workspace);

  await initSidepanelSession(workspace);
  setupSSE();
  startStatusMonitor();
  mountModules();
  void registerBrowserInstance();
  if (ui()?.loadHistory) void ui().loadHistory();
}

async function initSidepanelSession(workspace, resumeSessionId) {
  const body = {
    mode: "single",
    workspace,
    clientMode: "chrome-extension"
  };
  if (resumeSessionId) {
    body.sessionId = resumeSessionId;
    body.resume = resumeSessionId;
  }
  try {
    const response = await apiFetch("/api/init", {
      method: "POST",
      body: JSON.stringify(body)
    });
    const data = await response.json().catch(() => ({}));
    if (response.status === 409) {
      // The requested session is bound elsewhere; adopt the server's binding.
      if (data && data.sessionId) {
        state.sessionId = data.sessionId;
        setWorkspace(data.workspace || workspace);
        emit("session", state.sessionId);
        return data;
      }
      toast(data.error || "Session is bound to another workspace", "warning");
      return null;
    }
    if (!response.ok) {
      toast(data.error || "Core refused the session", "error");
      return null;
    }
    state.sessionId = data.sessionId || null;
    if (data.workspace) setWorkspace(data.workspace);
    emit("session", state.sessionId);
    return data;
  } catch (error) {
    console.warn("[init] session failed", error);
    return null;
  }
}

function setWorkspace(workspace) {
  state.workspace = workspace || "";
  const text = byId("active-workspace-text");
  if (text) text.textContent = state.workspace || "Not Selected";
  if (state.workspace) void writeStored({ lastWorkspacePath: state.workspace });
  emit("workspace", state.workspace);
}

/* ---------------- status monitor ---------------- */

function startStatusMonitor() {
  stopStatusMonitor();
  scheduleStatusCheck(state.connected ? STATUS_CHECK_CONNECTED_MS : STATUS_CHECK_DISCONNECTED_MS);

  if (state.visibilityBound) return;
  state.visibilityBound = true;
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      stopStatusMonitor();
      return;
    }
    void checkServerStatus();
    startStatusMonitor();
  });
}

let statusTimer = null;

function stopStatusMonitor() {
  if (statusTimer) clearTimeout(statusTimer);
  statusTimer = null;
}

function scheduleStatusCheck(delay) {
  stopStatusMonitor();
  if (document.hidden) return;
  statusTimer = setTimeout(async () => {
    await checkServerStatus();
    scheduleStatusCheck(state.connected ? STATUS_CHECK_CONNECTED_MS : STATUS_CHECK_DISCONNECTED_MS);
  }, delay);
}

async function checkServerStatus() {
  const probe = await probeCoreStatus();
  if (!probe) {
    if (state.connected) {
      setConnectionStatus("offline", "Core connection lost");
      teardownSSE();
    }
    return;
  }
  if (probe.unauthorized) {
    handleAuthFailure(401);
    return;
  }
  state.agentRunning = Boolean(probe.agentRunning);
  setConnectionStatus(state.agentRunning ? "busy" : "online");
  setProcessing(state.agentRunning);
  if (!eventSource && state.sessionId) setupSSE();
}

/* ---------------- SSE ---------------- */

function teardownSSE() {
  sseGeneration += 1;
  if (eventSource) {
    try {
      eventSource.close();
    } catch {
      // Already closed.
    }
  }
  eventSource = null;
}

async function resolveWindowId() {
  if (state.windowId) return state.windowId;
  try {
    const current = await chrome.windows.getCurrent();
    state.windowId = String(current.id ?? "");
  } catch {
    state.windowId = "";
  }
  return state.windowId;
}

async function resolveActiveTab() {
  try {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    return tab || null;
  } catch {
    return null;
  }
}

async function buildSseUrl() {
  await resolveWindowId();
  const params = new URLSearchParams();
  if (state.clientId) params.set("clientId", state.clientId);
  if (state.windowId) params.set("windowId", state.windowId);
  if (state.profileName) params.set("profileName", state.profileName);
  if (state.sessionId) params.set("sessionId", state.sessionId);
  if (state.workspace) params.set("workspace", state.workspace);
  params.set("source", "sidepanel");
  const tab = await resolveActiveTab();
  if (tab) {
    if (tab.title) params.set("tabTitle", tab.title);
    if (tab.url) params.set("tabUrl", tab.url);
  }
  return BASE_URL + "/api/events?" + params.toString();
}

async function setupSSE() {
  if (!state.sessionId) return;
  teardownSSE();
  const generation = sseGeneration;
  const sseUrl = await buildSseUrl();
  if (generation !== sseGeneration) return;
  const stream = createAuthorizedEventStream(sseUrl);
  if (generation !== sseGeneration) {
    try {
      stream.close();
    } catch {
      // Lost the race before assigning; nothing else holds this stream.
    }
    return;
  }
  eventSource = stream;
  stream.onopen = async ({ reconnected }) => {
    if (reconnected) {
      await checkServerStatus();
      if (ui()?.loadHistory) void ui().loadHistory();
    }
  };
  stream.onmessage = (event) => {
    try {
      handleEvent(JSON.parse(event.data));
    } catch (error) {
      console.warn("[sse] unparsable frame", error);
    }
  };
  stream.onerror = (error) => {
    const text = String(error && error.message ? error.message : error);
    const match = text.match(/HTTP (401|403)/);
    if (match) {
      handleAuthFailure(Number(match[1]));
      return;
    }
    if (state.connected) setConnectionStatus("offline", "Event stream dropped");
    setProcessing(false);
  };
}

function keepEvent(event) {
  if (event.sessionId && state.sessionId && event.sessionId !== state.sessionId) return false;
  if (event.workspace && state.workspace && event.workspace.toLowerCase() !== state.workspace.toLowerCase()) return false;
  return true;
}

function handleEvent(data) {
  if (!data || typeof data !== "object") return;
  if (!keepEvent(data)) return;

  if (data.type === "error") {
    setProcessing(false);
    pushSystemMessage(data.message || data.error || "Unknown error", "error");
    return;
  }

  switch (data.type) {
    case "agent_event":
      handleAgentEvent(data.event || data);
      return;
    case "status":
      if (data.agentRunning === false || data.status === "aborted") setProcessing(false);
      return;
    case "permission_required":
      openPermission(data);
      return;
    case "question_required":
      openQuestion(data);
      return;
    case "plan_approval_required":
      openPlan(data);
      return;
    case "browser_control_required":
      if (window.SidepanelBrowser?.handleControl) void window.SidepanelBrowser.handleControl(data);
      return;
    case "subagents_update":
      emit("subagents", data.subagents || []);
      return;
    case "tool_progress":
      if (ui()?.updateToolProgress) ui().updateToolProgress(data.content || data.message || "");
      return;
    case "chat_turn_status":
      handleTurnStatus(data);
      return;
    case "chat_replay_gap":
      if (ui()?.loadHistory) void ui().loadHistory();
      void checkServerStatus();
      return;
    default:
      return;
  }
}

function handleTurnStatus(event) {
  if (event.turnId && state.turnId && event.turnId !== state.turnId) return;
  if (event.state === "running" || event.state === "queued") {
    setProcessing(true, event.state === "queued" ? "Queued…" : "Working…");
    return;
  }
  if (event.state === "completed" || event.state === "failed" ||
    event.state === "cancelled" || event.state === "interrupted") {
    setProcessing(false);
  }
}

function handleAgentEvent(event) {
  switch (event.type) {
    case "text":
      setProcessing(true);
      if (ui()?.appendStream) ui().appendStream("text", event.content || "");
      return;
    case "reasoning":
      if (ui()?.appendStream) ui().appendStream("reasoning", event.content || "");
      return;
    case "tool_start":
      if (ui()?.appendToolCard) ui().appendToolCard("start", event);
      return;
    case "tool_end":
      if (ui()?.appendToolCard) ui().appendToolCard("end", event);
      return;
    case "system":
      pushSystemMessage(event.content || "");
      return;
    case "error":
      setProcessing(false);
      pushSystemMessage(event.message || event.content || "Agent error", "error");
      return;
    case "token_usage":
      state.context.promptTokens = Number(event.promptTokens) || 0;
      state.context.completionTokens = Number(event.completionTokens) || 0;
      state.context.tokensPerSecond = event.durationMs
        ? Math.round((Number(event.completionTokens) || 0) / (Number(event.durationMs) / 1000))
        : state.context.tokensPerSecond;
      emit("usage", state.context);
      if (window.SidepanelContext?.onTokenUsage) window.SidepanelContext.onTokenUsage(event);
      return;
    case "done":
      setProcessing(false);
      if (ui()?.finishStream) ui().finishStream(event.stats || {});
      if (event.stats?.totalTimeMs) emit("turn-done", event.stats);
      return;
    default:
      return;
  }
}

function pushSystemMessage(text, kind) {
  if (!text) return;
  if (ui()?.appendMessage) {
    ui().appendMessage("system", text, kind ? { kind } : undefined);
  }
}

/* ---------------- chat ---------------- */

function setProcessing(active, label) {
  const indicator = byId("processing-indicator");
  const text = byId("processing-text");
  if (indicator) indicator.classList.toggle("hidden", !active); if (text && label) text.textContent = label;
  state.agentRunning = active;
  if (!active && indicator) indicator.classList.add("hidden");
}

async function submitChat() {
  const input = byId("chat-input");
  const composer = window.SidepanelInput;
  const text = input ? input.value.trim() : "";
  const composed = composer && typeof composer.buildMessageParts === "function"
    ? composer.buildMessageParts()
    : null;
  const message = composed ? composed.message : text;
  const displayText = composed && composed.displayText ? composed.displayText : text;
  const empty = typeof message === "string"
    ? !message.trim()
    : !Array.isArray(message) || message.length === 0;
  if (empty) return;
  if (!state.sessionId) {
    toast("No active session — reconnect first", "warning");
    return;
  }
  if (state.chatSubmitPending) return;
  state.chatSubmitPending = true;
  const clientMessageId = crypto.randomUUID();
  state.turnId = clientMessageId;
  try {
    const response = await apiFetch("/api/chat", {
      method: "POST",
      body: JSON.stringify({ message, sessionId: state.sessionId, clientMessageId })
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      toast(data.error || "Chat rejected (HTTP " + response.status + ")", "error");
      return;
    }
    if (input) {
      input.value = "";
      input.style.height = "";
    }
    if (composer && typeof composer.clearAttachments === "function") composer.clearAttachments();
    if (ui()?.appendMessage) ui().appendMessage("user", displayText);
    setProcessing(true, data.duplicate ? "Duplicate turn ignored" : "Working…");
  } catch (error) {
    toast("Chat failed: " + (error.message || error), "error");
  } finally {
    state.chatSubmitPending = false;
  }
}

async function abortTurn() {
  if (!state.sessionId) return;
  try {
    await apiFetch("/api/abort", {
      method: "POST",
      body: JSON.stringify({ sessionId: state.sessionId })
    });
    setProcessing(false);
  } catch (error) {
    toast("Stop failed: " + (error.message || error), "error");
  }
}

/* ---------------- overlays ---------------- */

function openPermission(event) {
  state.pendingPermission = event;
  const overlay = byId("permission-overlay");
  const tool = byId("permission-tool");
  const desc = byId("permission-desc");
  const name = event.toolCall?.name || event.toolName || "tool";
  if (tool) tool.textContent = name;
  if (desc) desc.textContent = event.description || "The agent needs permission to continue.";
  overlay?.classList.remove("hidden");
  overlay?.setAttribute("data-dismissable", "true");
  byId("btn-approve-once")?.focus();
}

async function resolvePermission(approval) {
  const pending = state.pendingPermission;
  if (pending) {
    await apiFetch("/api/approve", {
      method: "POST",
      body: JSON.stringify({
        permissionId: pending.permissionId,
        approval,
        sessionId: pending.sessionId || state.sessionId
      })
    }).catch((error) => toast("Approval failed: " + (error.message || error), "error"));
  }
  state.pendingPermission = null;
  byId("permission-overlay")?.classList.add("hidden");
}

function openQuestion(data) {
  if (data.options && data.options.length > 0 && ui()?.renderQuestion) {
    ui().renderQuestion(data);
    return;
  }
  const overlay = byId("question-overlay");
  const title = byId("question-title");
  const optionsHost = byId("question-options-container");
  if (title) title.textContent = data.question || "Question";
  if (optionsHost) {
    optionsHost.innerHTML = "";
    const initialCheckedIndices = Array.isArray(data.initialCheckedIndices) ? data.initialCheckedIndices : [];
    (data.options || []).forEach((option, index) => {
      const row = document.createElement("label");
      row.className = "option-row" + (initialCheckedIndices.includes(index) ? " is-selected" : "");
      row.innerHTML = '<input type="' + (data.isMultiSelect ? "checkbox" : "radio") +
        '" name="question-option" value="' + index + '"' +
        (initialCheckedIndices.includes(index) ? " checked" : "") + '><span>' +
        escapeHtml(option) + "</span>";
      optionsHost.appendChild(row);
    });
  }
  state.pendingQuestion = data;
  overlay?.classList.remove("hidden");
  overlay?.setAttribute("data-dismissable", "true");
}

async function submitAnswer() {
  const pending = state.pendingQuestion;
  if (!pending) return;
  const selected = [...document.querySelectorAll("#question-options-container input:checked")]
    .map((input) => pending.options?.[Number(input.value)] ?? input.value);
  const custom = byId("question-custom-input")?.value?.trim();
  const hasOptions = Array.isArray(pending.options) && pending.options.length > 0;
  const answer = pending.inputType || !hasOptions
    ? (custom || selected[0] || "")
    : (pending.isMultiSelect ? selected : (custom || selected[0] || ""));
  try {
    await apiFetch("/api/answer", {
      method: "POST",
      body: JSON.stringify({ questionId: pending.questionId, answer, sessionId: pending.sessionId || state.sessionId })
    });
  } catch (error) {
    toast("Answer failed: " + (error.message || error), "error");
  }
  state.pendingQuestion = null;
  byId("question-overlay")?.classList.add("hidden");
  const customInput = byId("question-custom-input");
  if (customInput) customInput.value = "";
}

async function openPlan(event) {
  const overlay = byId("plan-overlay");
  if (!overlay) return;
  if (event.planState && event.planState !== "PLANNING_PENDING") {
    overlay.classList.add("hidden");
    return;
  }
  const body = byId("plan-body");
  if (body) {
    try {
      const documents = await apiJson("/api/documents");
      body.textContent = documents.plan || documents.tasks || "The agent prepared a plan for approval.";
    } catch {
      body.textContent = "The agent prepared a plan for approval.";
    }
  }
  overlay.classList.remove("hidden");
  overlay.setAttribute("data-dismissable", "true");
  byId("btn-approve-plan")?.focus();
}

async function resolvePlan(action) {
  try {
    await apiFetch("/api/plan/approve", {
      method: "POST",
      body: JSON.stringify({ action })
    });
  } catch (error) {
    toast("Plan decision failed: " + (error.message || error), "error");
  }
  byId("plan-overlay")?.classList.add("hidden");
}

/* ---------------- shell wiring ---------------- */

function switchTab(name) {
  for (const tab of document.querySelectorAll(".tab[data-view]")) {
    const active = tab.dataset.view === name;
    tab.classList.toggle("is-active", active);
    tab.setAttribute("aria-selected", active ? "true" : "false");
  }
  for (const view of document.querySelectorAll(".view[data-view]")) {
    const active = view.dataset.view === name;
    view.classList.toggle("is-active", active);
    view.hidden = !active;
  }
  emit("tab", name);
}

function mountModules() {
  if (state.modulesMounted) return;
  state.modulesMounted = true;
  const modules = [
    "SidepanelSelect",
    "SidepanelToast",
    "SidepanelInput",
    "SidepanelHistory",
    "SidepanelContext",
    "SidepanelConfig",
    "SidepanelWorkspaces",
    "SidepanelBrowser",
    "SidepanelMonitor",
    "SidepanelExplorer",
    "SidepanelVision"
  ];
  for (const name of modules) {
    const module = window[name];
    if (!module || typeof module.init !== "function") continue;
    try {
      module.init();
    } catch (error) {
      console.error("[sidepanel] module init failed", name, error);
    }
  }
}

function wireCopyDelegation() {
  document.addEventListener("click", (event) => {
    const button = event.target.closest(".tool-copy-btn, .msg-copy-btn");
    if (!button) return;
    const source = button.dataset.copySource;
    const text = source === "closest"
      ? (button.closest(".tool-card, .msg")?.querySelector(".tool-result, .tool-args, .msg-body")?.innerText || "")
      : (button.dataset.copyText || "");
    if (!text) return;
    if (ui()?.copyToClipboard) void ui().copyToClipboard(text);
  });
}
async function restoreStorage() {
  const stored = await readStored([
    "baseUrl", "savedApiToken", "apiToken", "rememberToken",
    "extensionClientId", "extensionProfileName", "lastWorkspacePath", "theme"
  ]);
  if (stored.baseUrl) {
    state.baseUrl = stored.baseUrl;
    BASE_URL = stored.baseUrl;
  }
  if (stored.rememberToken === undefined) await writeStored({ rememberToken: true });
  const token = stored.savedApiToken || stored.apiToken || "";
  if (token) state.token = token;
  state.profileName = stored.extensionProfileName || "";
  state.workspace = stored.lastWorkspacePath || "";
  state.clientId = stored.extensionClientId || "";
  if (!state.clientId) {
    state.clientId = crypto.randomUUID();
    await writeStored({ extensionClientId: state.clientId });
  }
  if (stored.theme) document.documentElement.dataset.theme = stored.theme;
  const baseInput = byId("base-url");
  if (baseInput) baseInput.value = state.baseUrl;
  const tokenInput = byId("api-token");
  if (tokenInput && state.token) tokenInput.value = state.token;
  const remember = byId("remember-token");
  if (remember) remember.checked = stored.rememberToken !== false;
  if (state.workspace) setWorkspace(state.workspace);
}

async function registerBrowserInstance() {
  try {
    await resolveWindowId();
    const tab = await resolveActiveTab();
    await apiFetch("/api/browser/update-instance", {
      method: "POST",
      body: JSON.stringify({
        clientId: state.clientId,
        windowId: state.windowId,
        source: "sidepanel",
        profileName: state.profileName,
        tabTitle: tab?.title || "",
        tabUrl: tab?.url || ""
      })
    });
  } catch (error) {
    console.warn("[browser] instance registration failed", error);
  }
}

function exposePublicApi() {
  window.SA = {
    state,
    byId,
    escapeHtml,
    formatDuration,
    apiFetch,
    apiJson,
    on,
    emit,
    toast,
    get baseUrl() {
      return BASE_URL;
    },
    get token() {
      return state.token;
    },
    get sessionId() {
      return state.sessionId;
    },
    get workspace() {
      return state.workspace;
    },
    setWorkspace,
    switchTab,
    setProcessing,
    submitChat,
    abortTurn,
    connectWithToken,
    bootSidepanel,
    refreshLocalToken,
    initSidepanelSession,
    setupSSE,
    teardownSSE,
    handleEvent,
    registerBrowserInstance,
    openPermission,
    openQuestion,
    openPlan,
    resolvePermission,
    submitAnswer,
    resolvePlan,
    readStored,
    writeStored,
    revealTokenToggle
  };
}

async function start() {
  exposePublicApi();
  wireCopyDelegation();
  if (window.SidepanelWiring?.init) window.SidepanelWiring.init();
  await restoreStorage();
  void bootSidepanel();
  chrome.windows.onFocusChanged.addListener((windowId) => {
    if (windowId === chrome.windows.WINDOW_ID_NONE) return;
    void registerBrowserInstance();
    if (!eventSource && state.sessionId) setupSSE();
  });
}

void bootSidepanel();

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", () => void start());
} else {
  void start();
}
