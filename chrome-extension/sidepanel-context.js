/* Context budget meter and manual compaction for the side panel.

   The shell forwards every `token_usage` agent event to
   `SidepanelContext.onTokenUsage(...)` and also emits the same data on the
   `usage` channel, so both paths converge on one render function.

   Public surface:
     window.SidepanelContext.init()
     window.SidepanelContext.onTokenUsage(event)
     window.SidepanelContext.compact()
     window.SidepanelContext.refreshCompaction() */

window.SidepanelContext = (function () {
  "use strict";

  var DEFAULT_CONTEXT_LIMIT = 200000;
  var WARN_RATIO = 0.7;
  var DANGER_RATIO = 0.9;

  var state = {
    promptTokens: 0,
    completionTokens: 0,
    limit: DEFAULT_CONTEXT_LIMIT,
    lastDurationMs: 0,
    compacting: false,
    loadingHistory: false,
    initialized: false
  };

  function byId(id) {
    return document.getElementById(id);
  }

  function toast(message, kind) {
    var text = message == null ? "" : String(message);
    if (window.SA && typeof window.SA.toast === "function") {
      window.SA.toast(text, kind || "info");
      return;
    }
    if (window.SidepanelToast && typeof window.SidepanelToast.show === "function") {
      window.SidepanelToast.show(text, kind || "info");
      return;
    }
    console.warn("[sidepanel] toast", kind || "info", text);
  }

  function getApi() {
    var api = window.SA;
    if (!api || typeof api.apiFetch !== "function") return null;
    return api;
  }

  function errorText(error) {
    if (!error) return "unknown error";
    if (typeof error === "string") return error;
    if (error.message) return String(error.message);
    return String(error);
  }

  function failureMessage(data, response) {
    if (data && typeof data === "object") {
      if (data.error) return String(data.error);
      if (data.message) return String(data.message);
    }
    if (response && typeof response.status === "number") return "HTTP " + response.status;
    return "request failed";
  }

  async function readJson(response) {
    if (!response || typeof response.json !== "function") return null;
    try {
      return await response.json();
    } catch (error) {
      return null;
    }
  }

  function formatTokens(value) {
    var number = Number(value);
    if (!Number.isFinite(number) || number < 0) return "0";
    if (number >= 1000000) return (number / 1000000).toFixed(1) + "M";
    if (number >= 1000) return (number / 1000).toFixed(1) + "k";
    return String(Math.round(number));
  }

  function formatTimestamp(value) {
    if (value === null || value === undefined || value === "") return "";
    var date;
    if (value instanceof Date) date = value;
    else if (typeof value === "number") date = new Date(value);
    else date = new Date(String(value));
    if (!date || Number.isNaN(date.getTime())) return String(value);
    try {
      return date.toLocaleString([], { dateStyle: "short", timeStyle: "short" });
    } catch (error) {
      return date.toLocaleString();
    }
  }

  function effectiveLimit() {
    return state.limit > 0 ? state.limit : DEFAULT_CONTEXT_LIMIT;
  }

  function publishLimit(limit) {
    var shell = window.SA && window.SA.state ? window.SA.state : null;
    if (!shell || !shell.context || typeof shell.context !== "object") return;
    shell.context.contextWindowLimit = limit;
  }

  function renderMeter() {
    var meter = byId("context-meter");
    var limit = effectiveLimit();
    var used = Math.max(0, Number(state.promptTokens) || 0);
    var ratio = used / limit;
    var percent = Math.round(ratio * 100);
    var level = ratio >= DANGER_RATIO ? "danger" : ratio >= WARN_RATIO ? "warn" : "ok";
    var fill = byId("context-fill") || (meter ? meter.querySelector(".context-fill") : null);
    var label = byId("context-label") || (meter ? meter.querySelector(".context-label") : null);

    if (meter) {
      meter.dataset.level = level;
      meter.setAttribute("title", used.toLocaleString() + " of " + limit.toLocaleString() +
        " context tokens used (" + percent + "%)");
    }
    if (fill) {
      fill.style.width = Math.max(0, Math.min(100, percent)) + "%";
    }
    if (label) {
      label.textContent = percent + "%";
    }
  }

  async function loadContextLimit() {
    var api = getApi();
    if (!api) return;
    try {
      var response = await api.apiFetch("/api/config");
      if (!response.ok) return;
      var data = await readJson(response);
      var configured = Number(data && data.settings ? data.settings.contextWindowLimit : NaN);
      if (Number.isFinite(configured) && configured > 0) {
        state.limit = configured;
        publishLimit(configured);
        renderMeter();
      }
    } catch (error) {
      console.warn("[context] context window limit unavailable", error);
    }
  }

  function onTokenUsage(event) {
    if (!event || typeof event !== "object") return;
    var promptTokens = Number(event.promptTokens);
    var completionTokens = Number(event.completionTokens);
    var durationMs = Number(event.durationMs);
    if (Number.isFinite(promptTokens) && promptTokens >= 0) state.promptTokens = promptTokens;
    if (Number.isFinite(completionTokens) && completionTokens >= 0) state.completionTokens = completionTokens;
    if (Number.isFinite(durationMs) && durationMs >= 0) state.lastDurationMs = durationMs;
    var limit = Number(event.contextWindowLimit);
    if (Number.isFinite(limit) && limit > 0 && limit !== state.limit) {
      state.limit = limit;
      publishLimit(limit);
    }
    renderMeter();
  }

  function renderCompactionHistory(list, history) {
    while (list.firstChild) list.removeChild(list.firstChild);

    if (!history.length) {
      var emptyRow = document.createElement("li");
      emptyRow.className = "list-item";
      var emptyMain = document.createElement("span");
      emptyMain.className = "list-item-main";
      emptyMain.textContent = "No compactions recorded yet";
      emptyRow.appendChild(emptyMain);
      list.appendChild(emptyRow);
      return;
    }

    history.forEach(function (value) {
      var record = value && typeof value === "object" ? value : {};
      var strategy = record.strategy ? String(record.strategy) : "compaction";
      var tokensBefore = Number(record.tokensBefore);
      var tokensAfter = Number(record.tokensAfter);
      var hasTokens = Number.isFinite(tokensBefore) && Number.isFinite(tokensAfter);

      var row = document.createElement("li");
      row.className = "list-item";

      var main = document.createElement("span");
      main.className = "list-item-main";
      main.textContent = strategy;

      var meta = document.createElement("span");
      meta.className = "list-item-meta";
      var parts = [];
      if (hasTokens) {
        parts.push(formatTokens(tokensBefore) + " \u2192 " + formatTokens(tokensAfter));
        if (tokensBefore > tokensAfter) {
          parts.push(Math.round(((tokensBefore - tokensAfter) / tokensBefore) * 100) + "% saved");
        }
      } else {
        parts.push("token delta unavailable");
      }
      var stamp = formatTimestamp(record.timestamp !== undefined ? record.timestamp : record.createdAt);
      if (stamp) parts.push(stamp);
      meta.textContent = parts.join(" \u00b7 ");

      row.appendChild(main);
      row.appendChild(meta);
      list.appendChild(row);
    });
  }

  async function refreshCompaction() {
    var list = byId("compaction-history-list");
    if (!list) return;
    if (state.loadingHistory) return;
    var api = getApi();
    if (!api) return;
    state.loadingHistory = true;
    try {
      var response = await api.apiFetch("/api/history/compaction?limit=10");
      var data = await readJson(response);
      if (!response.ok) throw new Error(failureMessage(data, response));
      renderCompactionHistory(list, Array.isArray(data && data.history) ? data.history : []);
    } catch (error) {
      toast("Compaction history failed: " + errorText(error), "error");
    } finally {
      state.loadingHistory = false;
    }
  }

  async function compact() {
    if (state.compacting) return;
    var api = getApi();
    if (!api) {
      toast("Core connection is not ready", "warning");
      return;
    }
    if (!window.SA.sessionId) {
      toast("Send a message before compacting this session", "warning");
      return;
    }

    var button = byId("btn-context-compact");
    var idleLabel = button ? button.textContent : "";
    state.compacting = true;
    if (button) {
      button.disabled = true;
      button.textContent = "Compacting\u2026";
    }

    try {
      var response = await api.apiFetch("/api/history/compaction/compact", {
        method: "POST",
        body: "{}"
      });
      var data = await readJson(response);
      if (!response.ok) throw new Error(failureMessage(data, response));
      var strategy = data && data.strategy ? String(data.strategy) : "unknown strategy";
      var tokensBefore = formatTokens(data ? data.tokensBefore : 0);
      var tokensAfter = formatTokens(data ? data.tokensAfter : 0);
      var messagesBefore = data && data.messagesBefore !== undefined ? String(data.messagesBefore) : "?";
      var messagesAfter = data && data.messagesAfter !== undefined ? String(data.messagesAfter) : "?";
      toast("Compaction (" + strategy + "): " + tokensBefore + " \u2192 " + tokensAfter +
        " tokens \u00b7 " + messagesBefore + " \u2192 " + messagesAfter + " messages", "success");
      var compactedTokens = Number(data && data.tokensAfter);
      if (Number.isFinite(compactedTokens) && compactedTokens >= 0) {
        state.promptTokens = compactedTokens;
        renderMeter();
      }
      await refreshCompaction();
    } catch (error) {
      toast("Compaction failed: " + errorText(error), "error");
    } finally {
      state.compacting = false;
      if (button) {
        button.disabled = false;
        button.textContent = idleLabel || "Compact";
      }
    }
  }

  function init() {
    if (!state.initialized) {
      state.initialized = true;
      var compactButton = byId("btn-context-compact");
      if (compactButton) {
        compactButton.addEventListener("click", function () {
          void compact();
        });
      }
      var refreshButton = byId("btn-refresh-compaction");
      if (refreshButton) {
        refreshButton.addEventListener("click", function () {
          void refreshCompaction();
        });
      }
      if (window.SA && typeof window.SA.on === "function") {
        window.SA.on("usage", onTokenUsage);
      }
    }
    renderMeter();
    void loadContextLimit();
    void refreshCompaction();
    return state;
  }

  return {
    init: init,
    onTokenUsage: onTokenUsage,
    compact: compact,
    refreshCompaction: refreshCompaction,
    refresh: refreshCompaction
  };
})();
