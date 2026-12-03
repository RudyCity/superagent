/* Superagent side panel — chat history.
   Saved session list, resume, and new-chat bootstrap. Classic script: all
   transport goes through window.SA.apiFetch, which also attaches the bearer
   token, client mode and workspace headers. Every handler is defensive; a
   broken history panel must never take the chat down with it. */

(function () {
  "use strict";

  const MODE = "single";
  const CLIENT_MODE = "chrome-extension";
  const MINUTE_MS = 60000;
  const HOUR_MS = 60 * MINUTE_MS;
  const DAY_MS = 24 * HOUR_MS;
  const MAX_FALLBACK_MESSAGES = 500;

  let initialized = false;
  let loadGeneration = 0;
  let resumePending = false;
  let newChatPending = false;
  let knownWorkspace = "";
  let sessions = [];

  function byId(id) {
    return document.getElementById(id);
  }

  function sa() {
    return window.SA || null;
  }

  function shellApi(path, init) {
    const shell = sa();
    if (!shell || typeof shell.apiFetch !== "function") {
      return Promise.reject(new Error("Sidepanel shell is not ready"));
    }
    return shell.apiFetch(path, init);
  }

  async function readJson(response) {
    try {
      return await response.json();
    } catch (error) {
      return null;
    }
  }

  function responseError(data, response) {
    if (data && typeof data.error === "string" && data.error.trim()) return data.error.trim();
    if (data && typeof data.message === "string" && data.message.trim()) return data.message.trim();
    const status = response && response.status ? response.status : 0;
    return status ? "HTTP " + status : "Network error";
  }

  function errorMessage(error) {
    if (error && typeof error.message === "string" && error.message) return error.message;
    return String(error || "Unknown error");
  }

  function notify(message, kind) {
    const shell = sa();
    if (shell && typeof shell.toast === "function") {
      try {
        shell.toast(message, kind || "info");
        return;
      } catch (error) {
        console.warn("[history] toast failed", error);
      }
    }
    console.warn("[history]", kind || "info", message);
  }

  function currentWorkspace() {
    const shell = sa();
    const fromState = shell && shell.state && typeof shell.state.workspace === "string"
      ? shell.state.workspace.trim()
      : "";
    if (fromState) return fromState;
    const label = byId("active-workspace-text");
    const text = label ? label.textContent.trim() : "";
    return text && text !== "Not Selected" ? text : "";
  }

  function currentSessionId() {
    const shell = sa();
    const id = shell && shell.state ? shell.state.sessionId : null;
    return typeof id === "string" && id ? id : "";
  }

  function unitCount(value) {
    const count = Math.max(0, Math.floor(Number(value) || 0));
    return count + (count === 1 ? " message" : " messages");
  }

  function relativeTime(value) {
    const stamp = new Date(value).getTime();
    if (!Number.isFinite(stamp)) return "";
    const delta = Date.now() - stamp;
    if (delta < 45000) return "just now";
    if (delta < HOUR_MS) return Math.max(1, Math.floor(delta / MINUTE_MS)) + "m ago";
    if (delta < DAY_MS) return Math.floor(delta / HOUR_MS) + "h ago";
    if (delta < 7 * DAY_MS) return Math.floor(delta / DAY_MS) + "d ago";
    const date = new Date(stamp);
    if (date.getFullYear() === new Date().getFullYear()) {
      return date.toLocaleDateString(undefined, { month: "short", day: "numeric" });
    }
    return date.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
  }

  function displayNameOf(session) {
    const name = typeof session.displayName === "string" ? session.displayName.trim() : "";
    if (name) return name;
    const first = typeof session.firstChat === "string" ? session.firstChat.trim() : "";
    if (first) return first.slice(0, 80);
    return "Untitled chat";
  }

  function previewOf(session) {
    const preview = typeof session.preview === "string" ? session.preview.trim() : "";
    if (preview) return preview;
    const last = typeof session.lastChat === "string" ? session.lastChat.trim() : "";
    return last;
  }

  function renderNotice(host, text) {
    host.textContent = "";
    const row = document.createElement("li");
    row.className = "mono-note";
    row.textContent = text;
    host.appendChild(row);
  }

  function truncateStyle(element) {
    element.style.display = "block";
    element.style.overflow = "hidden";
    element.style.textOverflow = "ellipsis";
    element.style.whiteSpace = "nowrap";
  }

  function highlightActiveSession(sessionId) {
    const host = byId("chat-history-list");
    if (!host) return;
    const activeId = typeof sessionId === "string" && sessionId ? sessionId : currentSessionId();
    for (const row of host.querySelectorAll(".list-item[data-session-id]")) {
      const match = Boolean(activeId) && row.dataset.sessionId === activeId;
      row.classList.toggle("is-active", match);
      if (match) row.setAttribute("aria-current", "true");
      else row.removeAttribute("aria-current");
    }
  }

  function renderSessions() {
    const host = byId("chat-history-list");
    if (!host) return;
    host.textContent = "";
    if (!sessions.length) {
      renderNotice(host, "No saved sessions for this workspace");
      return;
    }
    const activeId = currentSessionId();
    const fragment = document.createDocumentFragment();
    for (const session of sessions) {
      if (!session || typeof session !== "object") continue;
      const id = typeof session.id === "string" ? session.id.trim() : "";
      if (!id) continue;
      const name = displayNameOf(session);
      const preview = previewOf(session);
      const row = document.createElement("li");
      row.className = "list-item";
      row.dataset.sessionId = id;
      row.tabIndex = 0;
      row.setAttribute("role", "button");
      row.title = preview ? name + "\n" + preview : name;

      const main = document.createElement("span");
      main.className = "list-item-main";
      const nameLine = document.createElement("span");
      nameLine.className = "history-name";
      nameLine.textContent = name;
      truncateStyle(nameLine);
      main.appendChild(nameLine);
      if (preview) {
        const previewLine = document.createElement("span");
        previewLine.className = "mono-note";
        previewLine.textContent = preview;
        truncateStyle(previewLine);
        main.appendChild(previewLine);
      }

      const meta = document.createElement("span");
      meta.className = "list-item-meta";
      const relative = relativeTime(session.lastModified);
      meta.textContent = unitCount(session.messageCount) + (relative ? " · " + relative : "");

      row.appendChild(main);
      row.appendChild(meta);
      if (activeId && activeId === id) {
        row.classList.add("is-active");
        row.setAttribute("aria-current", "true");
      }
      row.addEventListener("click", () => {
        void resumeSession(id);
      });
      row.addEventListener("keydown", (event) => {
        if (event.key !== "Enter" && event.key !== " ") return;
        event.preventDefault();
        void resumeSession(id);
      });
      fragment.appendChild(row);
    }
    if (!fragment.childNodes.length) {
      renderNotice(host, "No saved sessions for this workspace");
      return;
    }
    host.appendChild(fragment);
  }

  async function loadSessionList() {
    const host = byId("chat-history-list");
    if (!host) return;
    const workspace = currentWorkspace();
    if (!workspace) {
      sessions = [];
      renderNotice(host, "Select a workspace to view sessions");
      return;
    }
    const generation = ++loadGeneration;
    if (!sessions.length) renderNotice(host, "Loading sessions…");
    host.setAttribute("aria-busy", "true");
    try {
      const response = await shellApi(
        "/api/history/sessions?mode=" + encodeURIComponent(MODE) +
        "&workspace=" + encodeURIComponent(workspace)
      );
      const data = await readJson(response);
      if (generation !== loadGeneration) return;
      if (!response.ok || !data || data.success !== true) {
        sessions = [];
        renderNotice(host, "Could not load sessions: " + responseError(data, response));
        return;
      }
      const rows = Array.isArray(data.sessions) ? data.sessions : [];
      sessions = rows.filter((row) => row && typeof row === "object" && typeof row.id === "string" && row.id);
      renderSessions();
    } catch (error) {
      if (generation !== loadGeneration) return;
      sessions = [];
      renderNotice(host, "Could not load sessions: " + errorMessage(error));
    } finally {
      host.removeAttribute("aria-busy");
    }
  }

  /* ---------- fallback chat rendering (used only when SidepanelUI is absent) ---------- */

  function normalizeRole(role) {
    if (role === "user") return "user";
    if (role === "assistant" || role === "agent") return "agent";
    if (role === "system") return "system";
    return "";
  }

  function extractText(message) {
    const content = message.content;
    if (typeof content === "string") return content.trim();
    if (Array.isArray(content)) {
      return content
        .map((part) => (part && typeof part.text === "string" ? part.text : ""))
        .filter(Boolean)
        .join("\n")
        .trim();
    }
    return "";
  }

  function appendBubble(host, role, text) {
    const ui = window.SidepanelUI;
    if (ui && typeof ui.appendMessage === "function") {
      try {
        ui.appendMessage(role, text);
        return;
      } catch (error) {
        console.warn("[history] appendMessage failed, using fallback", error);
      }
    }
    const message = document.createElement("div");
    message.className = "msg msg-" + role;
    const head = document.createElement("div");
    head.className = "msg-head";
    head.textContent = role === "user" ? "You" : role === "agent" ? "Superagent" : "System";
    const body = document.createElement("div");
    body.className = "msg-body";
    body.textContent = text;
    message.appendChild(head);
    message.appendChild(body);
    host.appendChild(message);
  }

  function isInjectedContextText(text) {
    const noise = window.SidepanelNoise;
    if (!noise || typeof noise.isInjectedContextText !== "function") return false;
    try {
      return noise.isInjectedContextText(text) === true;
    } catch (error) {
      console.warn("[history] injected-context check failed", error);
      return false;
    }
  }

  function renderMessagesFallback(messages) {
    const host = byId("chat-messages");
    if (!host) return;
    host.textContent = "";
    const list = Array.isArray(messages) ? messages : [];
    let rendered = 0;
    for (const message of list) {
      if (!message || typeof message !== "object") continue;
      const role = normalizeRole(message.role);
      if (!role) continue;
      const text = extractText(message);
      if (!text) continue;
      if ((role === "user" || role === "system") && isInjectedContextText(text)) continue;
      appendBubble(host, role, text);
      rendered += 1;
      if (rendered >= MAX_FALLBACK_MESSAGES) break;
    }
    if (!rendered) {
      appendBubble(host, "system", "This session has no displayable messages yet.");
    } else if (list.length > rendered) {
      appendBubble(host, "system", "Showing the first " + rendered + " messages.");
    }
    host.scrollTop = host.scrollHeight;
  }

  async function renderHistory(activeSessionId, messages) {
    const ui = window.SidepanelUI;
    if (ui && typeof ui.loadHistory === "function") {
      try {
        await ui.loadHistory();
        return;
      } catch (error) {
        console.warn("[history] loadHistory failed, using fallback", error);
      }
    }
    renderMessagesFallback(messages);
    highlightActiveSession(activeSessionId);
  }

  /* ---------- session actions ---------- */

  async function resumeSession(sessionId) {
    const id = typeof sessionId === "string" ? sessionId.trim() : "";
    if (!id || resumePending || newChatPending) return;
    const workspace = currentWorkspace();
    if (!workspace) {
      notify("Select a workspace before resuming a chat", "warning");
      return;
    }
    const shell = sa();
    if (!shell) return;
    const host = byId("chat-history-list");
    resumePending = true;
    if (host) host.setAttribute("aria-busy", "true");
    try {
      const initResponse = await shell.apiFetch("/api/init", {
        method: "POST",
        body: JSON.stringify({
          mode: MODE,
          workspace: workspace,
          clientMode: CLIENT_MODE,
          sessionId: id,
          resume: id
        })
      });
      const initData = await readJson(initResponse);
      if (!initResponse.ok || !initData || initData.success !== true) {
        notify("Could not resume the chat: " + responseError(initData, initResponse), "error");
        return;
      }
      const activeId = typeof initData.sessionId === "string" && initData.sessionId
        ? initData.sessionId
        : id;
      let historyMessages = [];
      try {
        const historyResponse = await shell.apiFetch("/api/history?sessionId=" + encodeURIComponent(activeId));
        const historyData = await readJson(historyResponse);
        if (!historyResponse.ok) {
          notify("Session restored, but history failed to load: " +
            responseError(historyData, historyResponse), "warning");
        } else if (historyData && Array.isArray(historyData.messages)) {
          historyMessages = historyData.messages;
        }
      } catch (historyError) {
        notify("Session restored, but history failed to load", "warning");
      }

      if (shell.state) shell.state.sessionId = activeId;
      if (typeof shell.setWorkspace === "function" &&
        typeof initData.workspace === "string" && initData.workspace &&
        initData.workspace !== currentWorkspace()) {
        shell.setWorkspace(initData.workspace);
      }
      if (typeof shell.setupSSE === "function") {
        try {
          await shell.setupSSE();
        } catch (streamError) {
          console.warn("[history] event stream failed to reopen", streamError);
        }
      }
      await renderHistory(activeId, historyMessages);
      highlightActiveSession(activeId);
      if (typeof shell.emit === "function") {
        try {
          shell.emit("session", activeId);
        } catch (emitError) {
          console.warn("[history] session emit failed", emitError);
        }
      }
      notify("Chat resumed", "success");
    } catch (error) {
      notify("Could not resume the chat: " + errorMessage(error), "error");
    } finally {
      resumePending = false;
      if (host) host.removeAttribute("aria-busy");
    }
  }

  async function startNewChat() {
    if (newChatPending || resumePending) return;
    const workspace = currentWorkspace();
    if (!workspace) {
      notify("Select a workspace before starting a new chat", "warning");
      return;
    }
    const shell = sa();
    if (!shell || typeof shell.apiFetch !== "function") return;
    newChatPending = true;
    try {
      const response = await shell.apiFetch("/api/init", {
        method: "POST",
        body: JSON.stringify({
          mode: MODE,
          workspace: workspace,
          clientMode: CLIENT_MODE
        })
      });
      const data = await readJson(response);
      if (!response.ok || !data || data.success !== true) {
        notify("Could not start a new chat: " + responseError(data, response), "error");
        return;
      }
      const activeId = typeof data.sessionId === "string" ? data.sessionId : "";
      if (shell.state) shell.state.sessionId = activeId || null;
      if (typeof shell.setWorkspace === "function" &&
        typeof data.workspace === "string" && data.workspace &&
        data.workspace !== currentWorkspace()) {
        shell.setWorkspace(data.workspace);
      }
      const messages = byId("chat-messages");
      if (messages) messages.textContent = "";
      if (typeof shell.setupSSE === "function") {
        try {
          await shell.setupSSE();
        } catch (streamError) {
          console.warn("[history] event stream failed to reopen", streamError);
        }
      }
      highlightActiveSession(activeId);
      if (typeof shell.emit === "function") {
        try {
          shell.emit("session", activeId);
        } catch (emitError) {
          console.warn("[history] session emit failed", emitError);
        }
      }
      notify("New chat started", "success");
      void loadSessionList();
    } catch (error) {
      notify("Could not start a new chat: " + errorMessage(error), "error");
    } finally {
      newChatPending = false;
    }
  }

  function init() {
    if (initialized) return;
    initialized = true;
    try {
      const refresh = byId("btn-refresh-history-sidebar");
      if (refresh) refresh.addEventListener("click", () => void loadSessionList());

      const newChat = byId("btn-new-chat");
      if (newChat) newChat.addEventListener("click", () => void startNewChat());

      const single = byId("history-mode-single");
      if (single) {
        single.checked = true;
        single.addEventListener("change", () => {
          if (single.checked) void loadSessionList();
        });
      }

      const shell = sa();
      if (shell && typeof shell.on === "function") {
        shell.on("tab", (tab) => {
          if (tab === "history") void loadSessionList();
        });
        shell.on("session", (sessionId) => {
          highlightActiveSession(typeof sessionId === "string" ? sessionId : "");
        });
        shell.on("workspace", () => {
          const nextWorkspace = currentWorkspace();
          if (nextWorkspace === knownWorkspace) return;
          knownWorkspace = nextWorkspace;
          sessions = [];
          const host = byId("chat-history-list");
          if (host) host.textContent = "";
        });
      }

      knownWorkspace = currentWorkspace();

      const view = byId("view-history");
      if (view && !view.hidden) void loadSessionList();
    } catch (error) {
      console.error("[history] init failed", error);
    }
  }

  window.SidepanelHistory = {
    init: init,
    loadSessionList: loadSessionList,
    resumeSession: resumeSession,
    startNewChat: startNewChat,
    highlightActiveSession: highlightActiveSession
  };
})();
