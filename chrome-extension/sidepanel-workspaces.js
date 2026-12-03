/* Superagent side panel — workspace switcher.
   Fills the saved-workspace dropdown, switches the Core session to a typed
   absolute path and keeps the history/explorer panels in sync. The shell owns
   opening and closing the dropdown; this module only fills it. Classic script:
   transport goes through window.SA.apiFetch only. */

(function () {
  "use strict";

  const STORAGE_KEY = "savedWorkspaces";
  const MAX_SAVED_WORKSPACES = 100;

  let initialized = false;
  let switching = false;
  let savedWorkspaces = [];

  function byId(id) {
    return document.getElementById(id);
  }

  function sa() {
    return window.SA || null;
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
        console.warn("[workspaces] toast failed", error);
      }
    }
    console.warn("[workspaces]", kind || "info", message);
  }

  function hasStorage() {
    try {
      return typeof chrome !== "undefined" && Boolean(chrome.storage && chrome.storage.local);
    } catch (error) {
      return false;
    }
  }

  function normalizePath(value) {
    let text = typeof value === "string" ? value.trim() : "";
    if (!text) return "";
    if (text.length > 1) {
      const first = text.charAt(0);
      const last = text.charAt(text.length - 1);
      if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
        text = text.slice(1, -1).trim();
      }
    }
    return text;
  }

  function splitPath(filepath) {
    const normalized = String(filepath || "").replace(/\\/g, "/");
    const parts = normalized.split("/").filter(Boolean);
    if (!parts.length) return { name: normalized, dir: "" };
    return {
      name: parts[parts.length - 1],
      dir: parts.length > 1 ? parts.slice(0, -1).join("/") : ""
    };
  }

  function currentWorkspace() {
    const shell = sa();
    if (shell && shell.state && typeof shell.state.workspace === "string") {
      return shell.state.workspace;
    }
    const label = byId("active-workspace-text");
    const text = label ? label.textContent.trim() : "";
    return text && text !== "Not Selected" ? text : "";
  }

  async function readSavedWorkspaces() {
    if (!hasStorage()) return savedWorkspaces.slice();
    try {
      const stored = await chrome.storage.local.get([STORAGE_KEY]);
      const list = stored && Array.isArray(stored[STORAGE_KEY]) ? stored[STORAGE_KEY] : [];
      return list.map(normalizePath).filter(Boolean).slice(0, MAX_SAVED_WORKSPACES);
    } catch (error) {
      console.warn("[workspaces] storage read failed", error);
      return savedWorkspaces.slice();
    }
  }

  async function writeSavedWorkspaces(list) {
    savedWorkspaces = list.slice(0, MAX_SAVED_WORKSPACES);
    if (!hasStorage()) return;
    try {
      await chrome.storage.local.set({ [STORAGE_KEY]: savedWorkspaces });
    } catch (error) {
      console.warn("[workspaces] storage write failed", error);
    }
  }

  async function rememberWorkspace(path) {
    const clean = normalizePath(path);
    if (!clean) return;
    const current = await readSavedWorkspaces();
    const next = [clean];
    const seen = new Set([clean.toLowerCase()]);
    for (const item of current) {
      const key = item.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      next.push(item);
    }
    await writeSavedWorkspaces(next);
    await renderSavedList();
  }

  function makeRow(path) {
    const parts = splitPath(path);
    const row = document.createElement("li");
    row.className = "list-item";
    row.dataset.workspace = path;
    row.tabIndex = 0;
    row.setAttribute("role", "button");
    row.title = path;
    const main = document.createElement("span");
    main.className = "list-item-main";
    main.textContent = parts.name || path;
    const meta = document.createElement("span");
    meta.className = "list-item-meta";
    meta.textContent = parts.dir;
    meta.style.overflow = "hidden";
    meta.style.textOverflow = "ellipsis";
    meta.style.maxWidth = "55%";
    row.appendChild(main);
    if (parts.dir) row.appendChild(meta);
    if (currentWorkspace().toLowerCase() === path.toLowerCase()) row.classList.add("is-active");
    return row;
  }

  async function renderSavedList() {
    const host = byId("saved-workspaces-list");
    if (!host) return;
    const list = await readSavedWorkspaces();
    host.textContent = "";
    if (!list.length) {
      const empty = document.createElement("li");
      empty.className = "mono-note";
      empty.textContent = "No saved workspaces yet";
      host.appendChild(empty);
      return;
    }
    const fragment = document.createDocumentFragment();
    for (const path of list) fragment.appendChild(makeRow(path));
    host.appendChild(fragment);
  }

  function closeDropdown() {
    const dropdown = byId("workspace-dropdown");
    if (dropdown) dropdown.classList.add("hidden");
  }

  function setSwitchingUi(active) {
    const confirmButton = byId("btn-new-workspace");
    if (confirmButton) {
      if (!confirmButton.dataset.idleLabel) confirmButton.dataset.idleLabel = confirmButton.textContent;
      confirmButton.disabled = active;
      confirmButton.textContent = active
        ? "Switching…"
        : (confirmButton.dataset.idleLabel || "Use path");
    }
    const browseButton = byId("btn-browse");
    if (browseButton) browseButton.disabled = active;
    const dropdown = byId("workspace-dropdown");
    if (dropdown) dropdown.setAttribute("aria-busy", active ? "true" : "false");
  }

  async function refreshDependentPanels() {
    try {
      const history = window.SidepanelHistory;
      if (history && typeof history.loadSessionList === "function") void history.loadSessionList();
    } catch (error) {
      console.warn("[workspaces] history refresh failed", error);
    }
    try {
      const explorer = window.SidepanelExplorer;
      if (explorer && typeof explorer.refreshActive === "function") void explorer.refreshActive();
      else if (explorer && typeof explorer.refresh === "function") void explorer.refresh();
    } catch (error) {
      console.warn("[workspaces] explorer refresh failed", error);
    }
    try {
      const ui = window.SidepanelUI;
      if (ui && typeof ui.loadHistory === "function") void ui.loadHistory();
    } catch (error) {
      console.warn("[workspaces] chat refresh failed", error);
    }
  }

  async function usePath() {
    if (switching) return;
    const input = byId("workspace-path");
    const workspace = normalizePath(input ? input.value : "");
    if (!workspace) {
      if (input) input.focus();
      notify("Enter the absolute workspace path", "warning");
      return;
    }
    const shell = sa();
    if (!shell || typeof shell.apiFetch !== "function") {
      notify("Sidepanel is not connected yet", "warning");
      return;
    }
    switching = true;
    setSwitchingUi(true);
    try {
      const response = await shell.apiFetch("/api/switch-workspace", {
        method: "POST",
        body: JSON.stringify({ workspace: workspace, mode: "single" })
      });
      const data = await readJson(response);
      if (!response.ok || !data || data.success !== true) {
        const detail = responseError(data, response);
        const serverError = response.status === 409 || response.status === 503;
        notify(detail, serverError ? "warning" : "error");
        if (input) input.focus();
        return;
      }
      const activeWorkspace = typeof data.workspace === "string" && data.workspace
        ? data.workspace
        : workspace;
      if (shell.state) {
        shell.state.sessionId = typeof data.sessionId === "string" && data.sessionId
          ? data.sessionId
          : null;
      }
      if (typeof shell.setWorkspace === "function") shell.setWorkspace(activeWorkspace);
      if (typeof shell.setupSSE === "function") {
        try {
          await shell.setupSSE();
        } catch (streamError) {
          console.warn("[workspaces] event stream failed to reopen", streamError);
        }
      }
      if (input) {
        input.value = activeWorkspace;
        input.blur();
      }
      closeDropdown();
      await rememberWorkspace(activeWorkspace);
      const name = splitPath(activeWorkspace).name || activeWorkspace;
      notify("Workspace ready: " + name, "success");
      void refreshDependentPanels();
    } catch (error) {
      notify("Workspace switch failed: " + errorMessage(error), "error");
    } finally {
      switching = false;
      setSwitchingUi(false);
    }
  }

  function browse() {
    const input = byId("workspace-path");
    if (input) {
      input.focus();
      if (typeof input.select === "function") input.select();
    }
    notify("Type the absolute workspace path", "info");
  }

  function rowFromEvent(event) {
    const target = event.target;
    if (!target || typeof target.closest !== "function") return null;
    return target.closest(".list-item[data-workspace]");
  }

  function onSavedListClick(event) {
    const row = rowFromEvent(event);
    if (!row) return;
    const path = row.dataset.workspace || "";
    const input = byId("workspace-path");
    if (input) input.value = path;
    void usePath();
  }

  function onSavedListKeydown(event) {
    if (event.key !== "Enter" && event.key !== " ") return;
    const row = rowFromEvent(event);
    if (!row) return;
    event.preventDefault();
    const path = row.dataset.workspace || "";
    const input = byId("workspace-path");
    if (input) input.value = path;
    void usePath();
  }

  function onPaste() {
    const input = byId("workspace-path");
    if (!input) return;
    window.setTimeout(() => {
      const cleaned = normalizePath(input.value);
      if (cleaned !== input.value) input.value = cleaned;
    }, 0);
  }

  function init() {
    if (initialized) return;
    initialized = true;
    try {
      const confirmButton = byId("btn-new-workspace");
      if (confirmButton) confirmButton.addEventListener("click", () => void usePath());

      const browseButton = byId("btn-browse");
      if (browseButton) browseButton.addEventListener("click", browse);

      const input = byId("workspace-path");
      if (input) {
        input.addEventListener("keydown", (event) => {
          if (event.key !== "Enter") return;
          event.preventDefault();
          void usePath();
        });
        input.addEventListener("paste", onPaste);
        if (!input.value) {
          const active = currentWorkspace();
          if (active) input.value = active;
        }
      }

      // The shell toggles the dropdown; this listener only refreshes its rows.
      const switchButton = byId("btn-switch-workspace");
      if (switchButton) {
        switchButton.addEventListener("click", () => {
          void renderSavedList();
        });
      }

      const list = byId("saved-workspaces-list");
      if (list) {
        list.addEventListener("click", onSavedListClick);
        list.addEventListener("keydown", onSavedListKeydown);
      }

      const shell = sa();
      if (shell && typeof shell.on === "function") {
        shell.on("workspace", () => {
          void renderSavedList();
        });
      }

      void renderSavedList();
    } catch (error) {
      console.error("[workspaces] init failed", error);
    }
  }

  window.SidepanelWorkspaces = {
    init: init,
    usePath: usePath,
    browse: browse,
    rememberWorkspace: rememberWorkspace,
    renderSavedList: renderSavedList
  };
})();
