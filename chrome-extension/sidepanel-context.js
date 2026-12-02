// Context budget meter and manual compaction for the SidePanel.
// Relies on globals from sidepanel.js (BASE_URL, apiToken via fetch wrapper) and
// receives token_usage events from the SSE dispatcher, which calls
// window.SidepanelContext.onTokenUsage(usage).

window.SidepanelContext = (function () {
  const state = { promptTokens: 0, completionTokens: 0, limit: 0, compacting: false };

  function meter() {
    return document.getElementById("context-meter");
  }

  function render() {
    const el = meter();
    if (!el) return;
    if (!state.promptTokens) {
      el.textContent = "ctx --";
      el.title = "Waiting for the first token report from the core.";
      el.style.color = "";
      return;
    }
    const pct = state.limit > 0 ? Math.round((state.promptTokens / state.limit) * 100) : null;
    const tokens = state.promptTokens >= 1000
      ? (state.promptTokens / 1000).toFixed(1) + "k"
      : String(state.promptTokens);
    el.textContent = pct === null ? "ctx " + tokens : "ctx " + tokens + " · " + pct + "%";
    el.title = pct === null
      ? state.promptTokens + " prompt tokens used (context window limit not reported). Click to compact."
      : state.promptTokens + " of " + state.limit + " prompt tokens (" + pct + "%). Click to compact.";
    el.style.color = pct !== null && pct >= 75 ? "var(--color-amber-warning, #d7a600)" : "";
  }

  async function loadLimit() {
    try {
      const res = await fetch(BASE_URL + "/api/config");
      if (!res.ok) return;
      const data = await res.json();
      const limit = Number(data && data.settings && data.settings.contextWindowLimit);
      if (Number.isFinite(limit) && limit > 0) {
        state.limit = limit;
        render();
      }
    } catch (_) {
      // The meter still works without a known limit.
    }
  }

  async function compact() {
    if (state.compacting) return;
    if (!window.currentSessionId) {
      if (typeof appendMessage === "function") appendMessage("system", "Compaction needs an active session.");
      return;
    }
    if (!confirm("Compact this session's history now? Older turns are summarised to free context.")) return;
    state.compacting = true;
    const button = document.getElementById("btn-context-compact");
    if (button) {
      button.disabled = true;
      button.textContent = "Compacting...";
    }
    try {
      const res = await fetch(BASE_URL + "/api/history/compaction/compact", { method: "POST" });
      const data = await res.json().catch(function () { return {}; });
      if (!res.ok) throw new Error(data.error || "HTTP " + res.status);
      if (typeof appendMessage === "function") {
        const strategy = data.strategy ? " (" + data.strategy + ")" : "";
        appendMessage(
          "system",
          "Compaction" + strategy + ": " + data.tokensBefore + " -> " + data.tokensAfter +
          " tokens across " + data.messagesBefore + " -> " + data.messagesAfter + " messages."
        );
      }
      if (typeof loadChatHistory === "function") await loadChatHistory(window.currentSessionId);
      void loadHistory();
    } catch (err) {
      if (typeof appendMessage === "function") appendMessage("system", "Compaction failed: " + err.message);
    } finally {
      state.compacting = false;
      if (button) {
        button.disabled = false;
        button.textContent = "Compact History";
      }
    }
  }

  function describeEntry(entry, index) {
    if (!entry || typeof entry !== "object") return "Compaction #" + (index + 1);
    const parts = [];
    const stamp = entry.timestamp || entry.createdAt || entry.ts;
    if (stamp) {
      const parsed = new Date(stamp);
      parts.push(isNaN(parsed.getTime()) ? String(stamp) : parsed.toLocaleString());
    }
    if (entry.strategy) parts.push(entry.strategy);
    if (entry.tokensBefore != null && entry.tokensAfter != null) {
      parts.push(entry.tokensBefore + " -> " + entry.tokensAfter + " tokens");
    }
    if (parts.length === 0) {
      try {
        return JSON.stringify(entry).slice(0, 140);
      } catch (_) {
        return "Compaction #" + (index + 1);
      }
    }
    return parts.join(" · ");
  }

  async function loadHistory() {
    const list = document.getElementById("compaction-history-list");
    if (!list) return;
    try {
      const res = await fetch(BASE_URL + "/api/history/compaction?limit=10");
      const data = await res.json().catch(function () { return {}; });
      const history = Array.isArray(data.history) ? data.history : [];
      list.textContent = "";
      if (history.length === 0) {
        const empty = document.createElement("div");
        empty.className = "p-2 text-[10px] text-vscode-muted italic";
        empty.textContent = "No compaction recorded yet";
        list.appendChild(empty);
        return;
      }
      history.forEach(function (entry, index) {
        const row = document.createElement("div");
        row.className = "p-1.5 rounded-sm bg-vscode-inner border border-vscode-dim text-[10px] font-mono break-all";
        row.textContent = describeEntry(entry, index);
        list.appendChild(row);
      });
    } catch (_) {
      // Leave the previous list in place on transient failures.
    }
  }

  function init() {
    const button = document.getElementById("btn-context-compact");
    if (button) button.addEventListener("click", compact);
    const meterEl = meter();
    if (meterEl) meterEl.addEventListener("click", compact);
    const refreshBtn = document.getElementById("btn-refresh-compaction");
    if (refreshBtn) refreshBtn.addEventListener("click", loadHistory);
    render();
    void loadLimit();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }

  return {
    onTokenUsage: function (usage) {
      if (!usage) return;
      state.promptTokens = Number(usage.promptTokens) || 0;
      state.completionTokens = Number(usage.completionTokens) || 0;
      render();
    },
    refresh: function () {
      void loadLimit();
      return loadHistory();
    },
  };
})();
