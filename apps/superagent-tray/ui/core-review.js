"use strict";

/**
 * SuperAgent Tray - Core boot operator review.
 *
 * Only reachable when Core refuses to boot because durable chat turns are still
 * ambiguous. Lists them through the authenticated local Core CLI, lets the
 * operator close one turn at a time, and retries the start afterwards.
 *
 * Guarantees mirrored from the CLI: no turn payload is replayed, every resolved
 * turn is backed up under recovery-evidence/, and each decision is audited.
 */
(() => {
  const DEFAULT_REASON = "operator reviewed in SuperAgent Tray; no automatic replay";
  const CORE_PORT = 7888;
  // Only these states can be resolved by the CLI. A live `running` turn must be
  // reclaimed first (proving no owner is alive); an `accepted`/`queued` turn is
  // not a blocker the operator may close here.
  const REVIEWABLE_TURN_STATES = new Set(["interrupted", "recoverable"]);

  const byId = (id) => document.getElementById(id);
  const invoke = (action, payload = {}) => {
    const tauriInvoke = window.__TAURI__?.core?.invoke;
    if (!tauriInvoke) return Promise.reject(new Error("Tauri IPC is not available"));
    return tauriInvoke(action, payload);
  };
  const message = (error) => (error instanceof Error ? error.message : String(error ?? "Unknown error"));

  const state = { turns: [], sessions: [], filter: "", busy: false, loaded: false };

  const overlay = () => byId("core-review-overlay");
  const listEl = () => byId("core-review-list");
  const statusEl = () => byId("core-review-status");
  const filterWrap = () => byId("core-review-filter-wrap");
  const filterEl = () => byId("core-review-filter");
  const retryBtn = () => byId("core-review-retry");
  const cancelBtn = () => byId("core-review-cancel");
  const closeBtn = () => byId("core-review-close");

  const setStatus = (text) => {
    const el = statusEl();
    if (!el) return;
    el.hidden = !text;
    el.textContent = text || "";
  };

  const setBusy = (busy) => {
    state.busy = busy;
    for (const button of [cancelBtn(), closeBtn(), retryBtn()]) {
      if (button) button.disabled = busy;
    }
    for (const button of listEl()?.querySelectorAll("button") || []) button.disabled = busy;
    if (retryBtn()) retryBtn().disabled = busy || state.turns.filter((turn) => !turn.autoResolvable).length > 0;
  };

  const formatTime = (value) => {
    if (!Number.isFinite(value) || value <= 0) return "unknown time";
    try {
      return new Date(value).toLocaleString();
    } catch {
      return "unknown time";
    }
  };

  const manualRemaining = () => state.turns.filter((turn) => !turn.autoResolvable).length;

  const render = () => {
    const list = listEl();
    if (!list) return;
    list.replaceChildren();

    const visible = state.filter
      ? state.turns.filter((turn) => turn.sessionId === state.filter)
      : state.turns;

    if (visible.length === 0) {
      const empty = document.createElement("p");
      empty.className = "core-review-empty";
      empty.textContent = state.turns.length === 0
        ? "No chats are holding Core."
        : "No chats for this session.";
      list.append(empty);
      return;
    }

    for (const turn of visible) {
      const card = document.createElement("article");
      card.className = "core-review-turn";
      card.dataset.auto = turn.autoResolvable ? "true" : "false";

      const head = document.createElement("div");
      head.className = "core-review-turn-head";
      const stateTag = document.createElement("span");
      stateTag.className = "core-review-state";
      stateTag.textContent = turn.state || "unknown";
      const sessionTag = document.createElement("span");
      sessionTag.className = "core-review-meta";
      sessionTag.textContent = `${turn.sessionId || "unknown session"} · ${turn.workspace || "unknown workspace"}`;
      head.append(stateTag, sessionTag);

      const meta = document.createElement("div");
      meta.className = "core-review-meta";
      meta.textContent = `Created ${formatTime(turn.createdAt)} · started ${turn.startedAt ? formatTime(turn.startedAt) : "never"}`;

      const preview = document.createElement("p");
      preview.className = "core-review-preview";
      preview.textContent = turn.preview || "(no content)";

      card.append(head, meta, preview);

      if (turn.error) {
        const errorLine = document.createElement("p");
        errorLine.className = "core-review-note";
        errorLine.textContent = `Core note: ${turn.error}`;
        card.append(errorLine);
      }

      if (turn.autoResolvable) {
        const note = document.createElement("p");
        note.className = "core-review-note";
        note.textContent = "Never started. It closes automatically when Core starts; no command is replayed.";
        card.append(note);
      } else if (REVIEWABLE_TURN_STATES.has(turn.state)) {
        const actions = document.createElement("div");
        actions.className = "core-review-actions";
        const resolveBtn = document.createElement("button");
        resolveBtn.type = "button";
        resolveBtn.className = "button primary sm";
        resolveBtn.textContent = "Close & continue";
        resolveBtn.addEventListener("click", () => void resolveTurn(turn));
        actions.append(resolveBtn);
        card.append(actions);
      } else {
        const note = document.createElement("p");
        note.className = "core-review-note";
        note.textContent = `State "${turn.state}" cannot be closed from this dialog. ` +
          "First prove no owner is alive, then run: " +
          `superagent core reclaim-orphan-turn --turn-id ${turn.turnId} --reason "..." --confirm` +
          " — then reopen this dialog and click Close & continue.";
        card.append(note);
      }

      list.append(card);
    }
  };

  const renderFilter = () => {
    const wrap = filterWrap();
    const select = filterEl();
    if (!wrap || !select) return;
    state.sessions = [...new Set(state.turns.map((turn) => turn.sessionId).filter(Boolean))];
    wrap.hidden = state.sessions.length < 2;
    select.replaceChildren();
    const all = document.createElement("option");
    all.value = "";
    all.textContent = "All sessions";
    select.append(all);
    for (const sessionId of state.sessions) {
      const option = document.createElement("option");
      option.value = sessionId;
      option.textContent = sessionId;
      select.append(option);
    }
    select.value = state.filter;
  };

  const syncControls = () => {
    renderFilter();
    render();
    setBusy(state.busy);
    if (state.turns.length === 0) {
      setStatus("All chats reviewed. Click Start Core to continue.");
    }
  };

  const load = async () => {
    setBusy(true);
    setStatus("Checking chats holding Core...");
    try {
      const report = await invoke("list_core_boot_blockers", { port: CORE_PORT });
      state.turns = Array.isArray(report?.turns) ? report.turns : [];
      state.loaded = true;
      if (report?.decision === "already_running") {
        close();
        window.TrayFeedback?.notify?.({ kind: "info", message: "SuperAgent Core is already running.", scope: "runtime" });
        return;
      }
      if (report?.unresolvedTurns === null) {
        setStatus("History database unreadable. Check manually with: superagent core boot-audit");
      } else {
        setStatus("");
      }
      syncControls();
    } catch (error) {
      setStatus("Failed to read chat list: " + message(error));
    } finally {
      setBusy(false);
      if (retryBtn()) retryBtn().disabled = state.busy || manualRemaining() > 0;
    }
  };

  const startCore = async () => {
    setBusy(true);
    setStatus("Starting Core...");
    try {
      await invoke("start_core_server", { port: CORE_PORT });
      close();
      window.TrayFeedback?.notify?.({
        kind: "success", message: "SuperAgent Core server is running on port 7888.", scope: "runtime",
      });
      return true;
    } catch (error) {
      setStatus("Core still refuses to start: " + message(error));
      await load();
      return false;
    } finally {
      setBusy(false);
    }
  };

  const resolveTurn = async (turn) => {
    if (state.busy) return;
    setBusy(true);
    setStatus(`Reviewing chat ${turn.turnId}...`);
    try {
      await invoke("resolve_core_boot_turn", {
        turnId: turn.turnId, outcome: "failed", reason: DEFAULT_REASON,
      });
    } catch (error) {
      setStatus("Failed to close chat: " + message(error));
      setBusy(false);
      return;
    }
    setBusy(false);
    await load();
    if (state.loaded && manualRemaining() === 0 && state.turns.length > 0) {
      setStatus("All chats reviewed. Starting Core...");
      await startCore();
    }
  };

  const open = () => {
    const dialog = overlay();
    if (!dialog) return;
    state.filter = "";
    state.turns = [];
    state.loaded = false;
    setStatus("");
    dialog.hidden = false;
    overlay()?.querySelector(".modal-dialog")?.focus?.();
    void load();
  };

  const close = () => {
    if (state.busy) return;
    const dialog = overlay();
    if (!dialog) return;
    dialog.hidden = true;
    setStatus("");
  };

  const hydrate = () => {
    cancelBtn()?.addEventListener("click", close);
    closeBtn()?.addEventListener("click", close);
    retryBtn()?.addEventListener("click", () => void startCore());
    filterEl()?.addEventListener("change", () => {
      state.filter = filterEl().value || "";
      render();
    });

    const dialog = overlay();
    if (dialog) {
      dialog.addEventListener("click", (event) => {
        if (event.target === dialog) close();
      });
      window.addEventListener("keydown", (event) => {
        if (event.key === "Escape" && !dialog.hidden) close();
      });
    }
  };

  window.__superagentOpenCoreReview = open;
  window.__superagentCloseCoreReview = close;

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", hydrate);
  else hydrate();
})();
