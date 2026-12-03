/* Superagent side panel — workspace explorer.
   Git-tracked file list plus a read-only preview, with a Git status view.
   Classic script: transport goes through window.SA.apiFetch only, the poll is
   bounded and paused while the document is hidden, and every path is escaped
   before it reaches the DOM. A failing explorer never breaks the chat. */

(function () {
  "use strict";

  const POLL_INTERVAL_MS = 15000;
  const FILTER_DEBOUNCE_MS = 180;
  const MAX_RENDERED_ROWS = 400;
  const MAX_PREVIEW_CHARS = 400000;

  const GIT_STATUS_LABELS = {
    M: "Modified",
    A: "Added",
    D: "Deleted",
    R: "Renamed",
    C: "Copied",
    U: "Unmerged",
    "??": "Untracked",
    "!!": "Ignored"
  };

  let initialized = false;
  let files = [];
  let changes = [];
  let gitMode = false;
  let selectedPath = "";
  let lastError = "";
  let knownWorkspace = "";
  let filesGeneration = 0;
  let changesGeneration = 0;
  let pollTimer = null;
  let filterTimer = null;

  function byId(id) {
    return document.getElementById(id);
  }

  function sa() {
    return window.SA || null;
  }

  function esc(value) {
    const shell = sa();
    if (shell && typeof shell.escapeHtml === "function") {
      try {
        return shell.escapeHtml(value);
      } catch (error) {
        console.warn("[explorer] escapeHtml failed", error);
      }
    }
    return String(value == null ? "" : value)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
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
        console.warn("[explorer] toast failed", error);
      }
    }
    console.warn("[explorer]", kind || "info", message);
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

  function filterTerm() {
    const input = byId("explorer-filter");
    return input ? String(input.value || "").trim().toLowerCase() : "";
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

  function renderNotice(host, text) {
    const row = document.createElement("li");
    row.className = "mono-note";
    row.textContent = text;
    host.appendChild(row);
  }

  function makeRow(mainText, metaText, filepath) {
    const row = document.createElement("li");
    row.className = "list-item";
    row.dataset.filepath = filepath;
    row.tabIndex = 0;
    row.setAttribute("role", "button");
    row.title = filepath;
    row.innerHTML =
      '<span class="list-item-main">' + esc(mainText) + "</span>" +
      (metaText
        ? '<span class="list-item-meta" style="overflow:hidden;text-overflow:ellipsis;max-width:55%;">' +
          esc(metaText) + "</span>"
        : "");
    if (selectedPath && selectedPath === filepath) row.classList.add("is-active");
    row.addEventListener("click", () => {
      void openFile(filepath);
    });
    row.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" && event.key !== " ") return;
      event.preventDefault();
      void openFile(filepath);
    });
    return row;
  }

  function renderFiles() {
    const host = byId("explorer-files");
    if (!host) return;
    host.textContent = "";
    const term = filterTerm();
    const pool = files.filter((filepath) => !term || filepath.toLowerCase().indexOf(term) !== -1);
    if (!pool.length) {
      if (lastError) renderNotice(host, "No files listed: " + lastError);
      else renderNotice(host, term ? "No files match the filter" : "No tracked files in this workspace");
      return;
    }
    const truncated = pool.length > MAX_RENDERED_ROWS;
    const visible = truncated ? pool.slice(0, MAX_RENDERED_ROWS) : pool;
    const fragment = document.createDocumentFragment();
    for (const filepath of visible) {
      const parts = splitPath(filepath);
      fragment.appendChild(makeRow(parts.name, parts.dir, filepath));
    }
    host.appendChild(fragment);
    if (truncated) {
      renderNotice(host, "Showing the first " + MAX_RENDERED_ROWS + " of " + pool.length +
        " files. Use the filter to narrow the list.");
    }
  }

  function renderChanges() {
    const host = byId("explorer-files");
    if (!host) return;
    host.textContent = "";
    const term = filterTerm();
    const pool = changes.filter((change) => {
      if (!change || typeof change.filepath !== "string") return false;
      return !term || change.filepath.toLowerCase().indexOf(term) !== -1;
    });
    if (!pool.length) {
      if (lastError) renderNotice(host, "No Git changes: " + lastError);
      else renderNotice(host, term ? "No changed files match the filter" : "No pending Git changes");
      return;
    }
    const truncated = pool.length > MAX_RENDERED_ROWS;
    const visible = truncated ? pool.slice(0, MAX_RENDERED_ROWS) : pool;
    const fragment = document.createDocumentFragment();
    for (const change of visible) {
      const filepath = change.filepath;
      const status = typeof change.status === "string" ? change.status.trim() : "";
      const letter = status || "?";
      const label = GIT_STATUS_LABELS[letter] || status || "Changed";
      const row = makeRow(filepath, letter, filepath);
      row.title = label + " — " + filepath;
      row.setAttribute("aria-label", label + ": " + filepath);
      fragment.appendChild(row);
    }
    host.appendChild(fragment);
    if (truncated) {
      renderNotice(host, "Showing the first " + MAX_RENDERED_ROWS + " of " + pool.length + " changes.");
    }
  }

  function renderActive() {
    if (gitMode) renderChanges();
    else renderFiles();
  }

  function setPreviewHead(text) {
    const head = byId("explorer-preview-head");
    if (head) head.textContent = text;
  }

  function setPreviewBody(text) {
    const body = byId("explorer-preview");
    if (body) body.textContent = text;
  }

  function clearPreview() {
    selectedPath = "";
    setPreviewHead("Select a file");
    setPreviewBody("");
  }

  async function openFile(filepath) {
    const path = typeof filepath === "string" ? filepath : "";
    if (!path) return;
    const shell = sa();
    if (!shell || typeof shell.apiFetch !== "function") return;
    selectedPath = path;
    renderActive();
    setPreviewHead(path);
    setPreviewBody("Loading…");
    try {
      const response = await shell.apiFetch("/api/workspace/file/read", {
        method: "POST",
        body: JSON.stringify({ filepath: path })
      });
      const data = await readJson(response);
      if (!response.ok || !data || data.success !== true) {
        setPreviewBody(responseError(data, response));
        return;
      }
      if (typeof data.content !== "string") {
        setPreviewBody("(empty file)");
        return;
      }
      if (data.content.length > MAX_PREVIEW_CHARS) {
        setPreviewBody(data.content.slice(0, MAX_PREVIEW_CHARS) +
          "\n\n… preview truncated at " + MAX_PREVIEW_CHARS + " characters");
      } else {
        setPreviewBody(data.content);
      }
    } catch (error) {
      setPreviewBody("Could not read the file: " + errorMessage(error));
    }
  }

  async function refresh() {
    if (document.hidden) return;
    const shell = sa();
    if (!shell || typeof shell.apiFetch !== "function") return;
    const host = byId("explorer-files");
    const generation = ++filesGeneration;
    if (host && !files.length) {
      host.textContent = "";
      renderNotice(host, "Loading files…");
    }
    try {
      const response = await shell.apiFetch("/api/workspace/files");
      const data = await readJson(response);
      if (generation !== filesGeneration) return;
      if (!response.ok) {
        lastError = responseError(data, response);
        renderFiles();
        return;
      }
      const raw = data && Array.isArray(data.files) ? data.files : [];
      files = raw.filter((filepath) => typeof filepath === "string" && filepath.length > 0);
      lastError = data && typeof data.error === "string" ? data.error : "";
      if (!gitMode) renderFiles();
    } catch (error) {
      if (generation !== filesGeneration) return;
      lastError = errorMessage(error);
      if (!gitMode) renderFiles();
    }
  }

  async function loadGitChanges() {
    if (document.hidden) return;
    const shell = sa();
    if (!shell || typeof shell.apiFetch !== "function") return;
    const host = byId("explorer-files");
    const generation = ++changesGeneration;
    if (host && !changes.length) {
      host.textContent = "";
      renderNotice(host, "Loading Git changes…");
    }
    try {
      const response = await shell.apiFetch("/api/git/changes");
      const data = await readJson(response);
      if (generation !== changesGeneration) return;
      if (!response.ok) {
        lastError = responseError(data, response);
        renderChanges();
        return;
      }
      const raw = data && Array.isArray(data.changes) ? data.changes : [];
      changes = raw.filter((change) => change && typeof change === "object" &&
        typeof change.filepath === "string" && change.filepath.length > 0);
      lastError = data && typeof data.error === "string" ? data.error : "";
      if (gitMode) renderChanges();
    } catch (error) {
      if (generation !== changesGeneration) return;
      lastError = errorMessage(error);
      if (gitMode) renderChanges();
    }
  }

  function refreshActive() {
    return gitMode ? loadGitChanges() : refresh();
  }

  function stopPolling() {
    if (pollTimer) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
  }

  function schedulePoll() {
    stopPolling();
    if (document.hidden) return;
    pollTimer = setTimeout(async () => {
      pollTimer = null;
      try {
        await refreshActive();
      } catch (error) {
        console.warn("[explorer] poll failed", error);
      }
      schedulePoll();
    }, POLL_INTERVAL_MS);
  }

  function toggleGitMode() {
    gitMode = !gitMode;
    lastError = "";
    const button = byId("btn-explorer-git");
    if (button) {
      button.textContent = gitMode ? "Files" : "Git changes";
      button.setAttribute("aria-pressed", gitMode ? "true" : "false");
    }
    setPreviewHead("Select a file");
    setPreviewBody("");
    selectedPath = "";
    if (gitMode) void loadGitChanges();
    else void refresh();
  }

  function onFilterInput() {
    if (filterTimer) clearTimeout(filterTimer);
    filterTimer = setTimeout(() => {
      filterTimer = null;
      renderActive();
    }, FILTER_DEBOUNCE_MS);
  }

  function onVisibilityChange() {
    if (document.hidden) {
      stopPolling();
      return;
    }
    void refreshActive();
    schedulePoll();
  }

  function init() {
    if (initialized) return;
    initialized = true;
    try {
      const refreshButton = byId("btn-refresh-explorer");
      if (refreshButton) refreshButton.addEventListener("click", () => void refreshActive());

      const gitButton = byId("btn-explorer-git");
      if (gitButton) {
        gitButton.setAttribute("aria-pressed", "false");
        gitButton.addEventListener("click", toggleGitMode);
      }

      const filter = byId("explorer-filter");
      if (filter) filter.addEventListener("input", onFilterInput);

      document.addEventListener("visibilitychange", onVisibilityChange);

      const shell = sa();
      if (shell && typeof shell.on === "function") {
        shell.on("tab", (tab) => {
          if (tab === "workspace") void refreshActive();
        });
        shell.on("workspace", () => {
          const nextWorkspace = currentWorkspace();
          if (nextWorkspace === knownWorkspace) return;
          knownWorkspace = nextWorkspace;
          files = [];
          changes = [];
          lastError = "";
          filesGeneration += 1;
          changesGeneration += 1;
          clearPreview();
          renderActive();
        });
      }

      knownWorkspace = currentWorkspace();
      schedulePoll();
    } catch (error) {
      console.error("[explorer] init failed", error);
    }
  }

  window.SidepanelExplorer = {
    init: init,
    refresh: refresh,
    loadGitChanges: loadGitChanges,
    refreshActive: refreshActive
  };
})();
