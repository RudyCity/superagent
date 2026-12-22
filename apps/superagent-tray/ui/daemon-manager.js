"use strict";
(() => {
  const $ = (id) => document.getElementById(id);
  const invoke = (cmd, args = {}) => {
    const fn = window.__TAURI__?.core?.invoke;
    if (!fn) return Promise.reject(new Error("Native SuperAgent Tray is required"));
    return fn(cmd, args);
  };

  const state = {
    loading: false,
    busy: false,
    filter: "all",
    query: "",
    items: [],
    previewId: null,
    selected: new Set(),
    progress: null,
    poller: null,
    lastTerminalRefresh: null,
    warnings: [],
    scannedAt: null,
  };

  const ACTIVE_STATES = new Set(["online", "active", "observed", "idle", "unverified", "running", "degraded"]);
  const STALE_STATES = new Set(["stale", "stopped", "inactive", "unreachable", "blocked"]);

  function isActiveState(s) {
    return ACTIVE_STATES.has(String(s || "").toLowerCase());
  }

  function toneForState(s, blocker) {
    const low = String(s || "").toLowerCase();
    if (blocker || low === "blocked" || low === "error") return "danger";
    if (low === "online" || low === "active" || low === "running") return "online";
    if (low === "observed" || low === "idle" || low === "degraded" || low === "unverified") return "warn";
    return "muted";
  }

  function groupForKind(kind, itemState) {
    const k = String(kind || "").toLowerCase();
    const s = String(itemState || "").toLowerCase();
    if (STALE_STATES.has(s) && !isActiveState(s)) return "stale";
    if (k === "core" || k === "core-supervisor") return "core";
    if (k === "mcp" || k === "acp" || k === "cloudflare" || k === "muse-watch" || k === "external") return "remote";
    return "hosts";
  }

  function humanKind(kind) {
    switch (String(kind || "").toLowerCase()) {
      case "core": return "Core";
      case "core-supervisor": return "Supervisor";
      case "mcp": return "MCP";
      case "acp": return "ACP";
      case "remember": return "Memory";
      case "tline-backend": return "T-Line";
      case "daemon-native": return "Daemon";
      case "cloudflare": return "Tunnel";
      case "muse-watch": return "Muse";
      case "daemon-direct":
      case "scheduler": return "Scheduler";
      case "tline-transport":
      case "channel-host": return "Host";
      case "process": return "CLI / Process";
      case "managed": return "Managed";
      case "external": return "External";
      default: return String(kind || "Daemon");
    }
  }

  function safeError(error) {
    const raw = String(error?.message || error || "Operation failed");
    const match = raw.match(/SHUTDOWN_[A-Z0-9_]+/);
    return match ? match[0].replace(/_/g, " ") : raw.slice(0, 180);
  }

  function normalizeDaemons(previewRes, runtimeRes, schedulerRes) {
    const rows = [];
    const seen = new Set();

    const pushRow = (row) => {
      const key = `${row.kind}:${row.port || 0}:${row.pid || 0}:${row.label}`;
      if (seen.has(key)) return;
      seen.add(key);
      if (row.pid && row.port) {
        const pidPortKey = `pp:${row.pid}:${row.port}`;
        if (seen.has(pidPortKey)) return;
        seen.add(pidPortKey);
      }
      const active = isActiveState(row.state);
      const deletable = Boolean(
        !active &&
        row.port &&
        ["core", "core-supervisor", "external", "tline-transport", "channel-host", "muse-watch"].includes(String(row.kind || "").toLowerCase())
      );
      rows.push({
        ...row,
        active,
        deletable,
        group: groupForKind(row.kind, row.state),
        tone: toneForState(row.state, row.blocker),
      });
    };

    const previewServices = previewRes?.preview?.services;
    if (Array.isArray(previewServices)) {
      for (const svc of previewServices) {
        pushRow({
          id: svc.id || `svc-${svc.kind}-${svc.pid || svc.port || rows.length}`,
          label: svc.label || humanKind(svc.kind),
          kind: svc.kind || "managed",
          state: svc.state || "unverified",
          detail: svc.blocker || svc.detail || svc.processName || "Registered daemon",
          port: svc.port || null,
          pid: svc.pid || null,
          processName: svc.processName || null,
          ownerVerified: svc.ownerVerified === true,
          stoppable: svc.selectable === true || svc.forceSelectable === true || svc.manualKillSelectable === true,
          blocker: svc.blocker || null,
          targetPage: svc.kind === "core" || svc.kind === "core-supervisor" ? "runtime:core"
            : svc.kind === "mcp" ? "runtime:mcp"
            : svc.kind === "cloudflare" ? "runtime:cloudflare"
            : svc.kind === "muse-watch" ? "runtime:muse"
            : "runtime",
        });
      }
    }

    if (runtimeRes) {
      if (Array.isArray(runtimeRes.cores)) {
        for (const core of runtimeRes.cores) {
          const formattedVer = core.version ? `v${String(core.version).replace(/^v/, "")}` : null;
          const existing = core.port ? rows.find((r) => r.kind === "core" && r.port === core.port) : null;
          if (existing) {
            if (formattedVer && !existing.version) existing.version = formattedVer;
            if (core.buildDigest && !existing.buildDigest) existing.buildDigest = core.buildDigest;
            if (core.buildModifiedAt && !existing.buildModifiedAt) existing.buildModifiedAt = core.buildModifiedAt;
            continue;
          }
          pushRow({
            id: `rt-core-${core.port}-${core.pid || 0}`,
            label: core.selected ? `SuperAgent Core (Primary :${core.port})` : `SuperAgent Core (:${core.port})`,
            kind: "core",
            state: core.state || "stale",
            detail: formattedVer ? `${formattedVer} · ${core.evidence || core.source}` : (core.evidence || core.source || "Detected Core"),
            version: formattedVer,
            buildDigest: core.buildDigest || null,
            buildModifiedAt: core.buildModifiedAt || null,
            port: core.port || null,
            pid: core.pid || null,
            processName: "superagent-core",
            ownerVerified: core.pid_verified === true || core.pidVerified === true,
            stoppable: false,
            blocker: null,
            targetPage: "runtime:core",
          });
        }
      }
      if (Array.isArray(runtimeRes.independentHosts)) {
        for (const host of runtimeRes.independentHosts) {
          pushRow({
            id: `rt-host-${host.kind}-${host.port}`,
            label: host.kind === "tline-transport" ? "T-Line Transport Host" : "Channel Host",
            kind: host.kind,
            state: host.state || "unreachable",
            detail: host.detail || host.evidence || "Independent loopback host",
            port: host.port || null,
            pid: host.pid || null,
            processName: null,
            ownerVerified: host.backendReady === true,
            stoppable: false,
            blocker: null,
            targetPage: "runtime:hosts",
          });
        }
      }
      if (Array.isArray(runtimeRes.remoteServices)) {
        for (const svc of runtimeRes.remoteServices) {
          pushRow({
            id: `rt-remote-${svc.kind}-${svc.port || 0}-${svc.pid || 0}`,
            label: svc.kind === "mcp" ? "MCP Server"
              : svc.kind === "cloudflare" ? "Cloudflare Tunnel"
              : svc.kind === "muse-watch" ? "Muse Watcher"
              : svc.kind === "core-supervisor" ? "Core Supervisor"
              : humanKind(svc.kind),
            kind: svc.kind,
            state: svc.state || "stale",
            detail: svc.detail || svc.evidence || "Registry entry",
            port: svc.port || null,
            pid: svc.pid || null,
            processName: null,
            ownerVerified: svc.canStop === true || svc.canRestart === true,
            stoppable: svc.canStop === true,
            blocker: svc.controlReason || null,
            targetPage: svc.kind === "mcp" ? "runtime:mcp"
              : svc.kind === "cloudflare" ? "runtime:cloudflare"
              : svc.kind === "muse-watch" ? "runtime:muse"
              : "runtime:core",
          });
        }
      }
      if (Array.isArray(runtimeRes.processes)) {
        for (const proc of runtimeRes.processes) {
          pushRow({
            id: `rt-proc-${proc.pid}`,
            label: `SuperAgent ${proc.role || "process"}`,
            kind: "process",
            state: proc.state || "stale",
            detail: proc.workspace || proc.evidence || "Local process journal",
            port: null,
            pid: proc.pid || null,
            processName: null,
            ownerVerified: proc.state === "active",
            stoppable: false,
            blocker: null,
            targetPage: "runtime:processes",
          });
        }
      }
      if (Array.isArray(runtimeRes.companionDaemons)) {
        const existingPids = new Set(rows.map((r) => r.pid).filter(Boolean));
        for (const d of runtimeRes.companionDaemons) {
          if (d.pid && existingPids.has(d.pid)) continue;
          pushRow({
            id: `rt-comp-${d.kind}-${d.pid}`,
            label: d.label || humanKind(d.kind),
            kind: d.kind || "daemon-native",
            state: d.state || "online",
            detail: d.evidence || d.processName || "OS-verified companion daemon",
            port: d.port || null,
            pid: d.pid || null,
            startedAt: d.startedAt || 0,
            processName: d.processName || null,
            version: d.version ? `v${String(d.version).replace(/^v/, "")}` : null,
            buildDigest: d.buildDigest || null,
            buildModifiedAt: d.buildModifiedAt || null,
            ownerVerified: true,
            stoppable: false,
            companionStoppable: Boolean(d.pid && d.startedAt && d.processName),
            blocker: null,
            targetPage: d.kind === "mcp" ? "runtime:mcp" : "runtime",
          });
        }
      }
    }

    if (schedulerRes && typeof schedulerRes === "object") {
      const running = schedulerRes.running === true;
      const coreRow = rows.find((r) => r.kind === "core" && r.active && r.version);
      pushRow({
        id: "daemon-cron-scheduler",
        label: "Cron & Reminder Scheduler",
        kind: "scheduler",
        state: running ? "online" : "idle",
        detail: `${Number(schedulerRes.totalJobsCount || 0)} jobs configured · ${Number(schedulerRes.activeJobsCount || 0)} running${schedulerRes.mode ? ` · ${schedulerRes.mode}` : ""}`,
        version: coreRow?.version || null,
        buildDigest: coreRow?.buildDigest || null,
        buildModifiedAt: coreRow?.buildModifiedAt || null,
        port: null,
        pid: schedulerRes.pid || null,
        processName: null,
        ownerVerified: running,
        stoppable: false,
        blocker: null,
        targetPage: "jobs",
      });
    }

    const rank = { online: 0, warn: 1, danger: 2, muted: 3 };
    rows.sort((a, b) => {
      if (a.active !== b.active) return a.active ? -1 : 1;
      const ra = rank[a.tone] ?? 9;
      const rb = rank[b.tone] ?? 9;
      if (ra !== rb) return ra - rb;
      return a.label.localeCompare(b.label);
    });
    return rows;
  }

  function filteredItems() {
    const q = state.query.trim().toLowerCase();
    return state.items.filter((item) => {
      if (state.filter === "active" && !item.active) return false;
      if (state.filter === "core" && item.group !== "core") return false;
      if (state.filter === "remote" && item.group !== "remote") return false;
      if (state.filter === "hosts" && item.group !== "hosts") return false;
      if (state.filter === "stale" && item.group !== "stale" && !item.blocker) return false;
      if (!q) return true;
      const haystack = `${item.label} ${item.kind} ${item.state} ${item.detail} ${item.version || ""} ${item.buildDigest || ""} ${item.pid || ""} ${item.port || ""} ${item.processName || ""}`.toLowerCase();
      return haystack.includes(q);
    });
  }

  function isStoppable(item) {
    return Boolean((item.stoppable && state.previewId) || item.companionStoppable);
  }

  function selectableVisible() {
    return filteredItems().filter((i) => isStoppable(i) || i.deletable);
  }

  function selectedItems() {
    return state.items.filter((i) => state.selected.has(i.id));
  }

  function syncToolbarButtons() {
    const lock = state.loading || state.busy;
    const stopBtn = $("dm-stop-selected-btn");
    const deleteBtn = $("dm-delete-selected-btn");
    const cleanBtn = $("dm-clean-stale-btn");
    const refreshBtn = $("dm-refresh-btn");
    const clearBtn = $("dm-clear-btn");
    const selectAll = $("dm-select-all");

    const checked = selectedItems();
    const stopCount = checked.filter((i) => isStoppable(i)).length;
    const deleteCount = checked.filter((i) => i.deletable).length;

    if (stopBtn) stopBtn.disabled = lock || stopCount === 0;
    if (deleteBtn) deleteBtn.disabled = lock || deleteCount === 0;
    if (cleanBtn) cleanBtn.disabled = lock;
    if (refreshBtn) refreshBtn.disabled = lock;
    if (clearBtn) clearBtn.disabled = state.busy;

    const visibleSelectable = selectableVisible();
    if (selectAll) {
      selectAll.disabled = lock || visibleSelectable.length === 0;
      selectAll.checked = visibleSelectable.length > 0 && visibleSelectable.every((i) => state.selected.has(i.id));
    }
    const selEl = $("dm-selected-count");
    if (selEl) selEl.textContent = `${state.selected.size} selected`;
  }

  function updateSummary() {
    const total = state.items.length;
    const activeCount = state.items.filter((i) => i.active).length;
    const coreCount = state.items.filter((i) => i.group === "core" && i.active).length;
    const remoteCount = state.items.filter((i) => i.group === "remote" && i.active).length;
    const hostCount = state.items.filter((i) => i.group === "hosts" && i.active).length;
    const staleCount = state.items.filter((i) => i.group === "stale" || i.blocker).length;

    const setText = (id, val) => { const el = $(id); if (el) el.textContent = String(val); };
    setText("dm-kpi-active", activeCount);
    setText("dm-kpi-active-meta", `${total} total entries tracked across local runtime`);
    setText("dm-kpi-core", coreCount);
    setText("dm-kpi-remote", remoteCount);
    setText("dm-kpi-hosts", hostCount);

    setText("dm-count-all", total);
    setText("dm-count-active", activeCount);
    setText("dm-count-core", state.items.filter((i) => i.group === "core").length);
    setText("dm-count-remote", state.items.filter((i) => i.group === "remote").length);
    setText("dm-count-hosts", state.items.filter((i) => i.group === "hosts").length);
    setText("dm-count-stale", staleCount);

    setText("dm-last-scan", state.scannedAt ? `Updated ${state.scannedAt.toLocaleTimeString()}` : "Not scanned yet");
    syncToolbarButtons();
  }

  function setNotice(text, tone = "info") {
    const el = $("dm-notice");
    if (!el) return;
    if (!text) {
      el.hidden = true;
      el.textContent = "";
      return;
    }
    el.hidden = false;
    el.dataset.tone = tone;
    el.textContent = text;
  }

  function drawProgress() {
    const panel = $("dm-progress");
    const title = $("dm-progress-title");
    const list = $("dm-progress-steps");
    if (!panel || !title || !list) return;
    if (!state.progress) {
      panel.hidden = true;
      list.replaceChildren();
      return;
    }
    panel.hidden = false;
    const stageLabels = {
      running: "Stopping selected daemons…",
      complete: "Selected daemons stopped.",
      partial: "Partial — some daemons are still active.",
      failed: "Stop failed or cancelled.",
    };
    title.textContent = stageLabels[state.progress.stage] || "Daemon stop status";
    list.replaceChildren();
    for (const step of state.progress.steps || []) {
      const li = document.createElement("li");
      li.className = "dm-progress-step";
      const left = document.createElement("div");
      const name = document.createElement("strong");
      name.textContent = step.label || step.id || "Daemon";
      const msg = document.createElement("div");
      msg.className = "dm-progress-step-msg";
      msg.textContent = step.message || "";
      left.append(name, msg);

      const badge = document.createElement("span");
      badge.className = "dm-pill";
      badge.dataset.tone = step.status === "stopped" ? "online" : step.status === "blocked" || step.status === "failed" ? "danger" : "warn";
      badge.textContent = step.status || "queued";
      li.append(left, badge);
      list.appendChild(li);
    }
  }

  function acceptProgress(progress) {
    if (!progress || typeof progress !== "object") return;
    state.progress = progress;
    state.busy = progress.stage === "running";
    drawProgress();
    syncToolbarButtons();
    if (!state.busy && state.poller !== null) {
      clearInterval(state.poller);
      state.poller = null;
    }
    if (!state.busy && progress.runId && state.lastTerminalRefresh !== progress.runId) {
      state.lastTerminalRefresh = progress.runId;
      void Promise.resolve().then(async () => {
        if (!state.busy && !state.loading) await refresh();
      });
    }
  }

  async function pollStatus() {
    try {
      const response = await invoke("shutdown_manager_action", { action: "status" });
      if (response?.progress) acceptProgress(response.progress);
    } catch {}
  }

  function startPolling() {
    if (state.poller !== null) return;
    state.poller = setInterval(() => { void pollStatus(); }, 1000);
  }

  function makeCell(text, className) {
    const td = document.createElement("td");
    if (className) td.className = className;
    td.textContent = text;
    return td;
  }

  function renderTable() {
    const tbody = $("dm-table-body");
    if (!tbody) return;
    tbody.replaceChildren();

    if (state.loading && state.items.length === 0) {
      const tr = document.createElement("tr");
      const td = document.createElement("td");
      td.colSpan = 8;
      td.className = "dm-empty";
      td.textContent = "Scanning local SuperAgent daemons…";
      tr.appendChild(td);
      tbody.appendChild(tr);
      return;
    }

    const list = filteredItems();
    if (list.length === 0) {
      const tr = document.createElement("tr");
      const td = document.createElement("td");
      td.colSpan = 8;
      td.className = "dm-empty";
      td.textContent = state.items.length === 0
        ? "No SuperAgent daemons detected."
        : "No daemons match the current filter.";
      tr.appendChild(td);
      tbody.appendChild(tr);
      return;
    }

    for (const item of list) {
      const tr = document.createElement("tr");

      // Checkbox cell
      const tdCheck = document.createElement("td");
      tdCheck.className = "dm-col-check";
      const cb = document.createElement("input");
      cb.type = "checkbox";
      cb.className = "dm-check";
      cb.checked = state.selected.has(item.id);
      const canSelect = Boolean(isStoppable(item) || item.deletable);
      cb.disabled = state.busy || !canSelect;
      cb.setAttribute("aria-label", `Select ${item.label}`);
      cb.addEventListener("change", () => {
        if (cb.checked) state.selected.add(item.id);
        else state.selected.delete(item.id);
        syncToolbarButtons();
      });
      tdCheck.appendChild(cb);
      tr.appendChild(tdCheck);

      // Name + detail
      const tdName = document.createElement("td");
      const wrap = document.createElement("div");
      wrap.className = "dm-name-cell";
      const nameEl = document.createElement("span");
      nameEl.className = "dm-name";
      nameEl.textContent = item.label;
      const detailEl = document.createElement("span");
      detailEl.className = "dm-detail";
      detailEl.title = item.detail || "";
      detailEl.textContent = item.processName ? `${item.processName} · ${item.detail}` : item.detail;
      wrap.append(nameEl, detailEl);
      tdName.appendChild(wrap);
      tr.appendChild(tdName);

      // Kind tag
      const tdKind = document.createElement("td");
      const kindTag = document.createElement("span");
      kindTag.className = "dm-kind-tag";
      kindTag.textContent = humanKind(item.kind);
      tdKind.appendChild(kindTag);
      tr.appendChild(tdKind);

      // Version / build digest (for human audit)
      const tdVer = document.createElement("td");
      if (item.version || item.buildDigest) {
        const verWrap = document.createElement("div");
        verWrap.className = "dm-version-cell";
        const buildDate = item.buildModifiedAt ? new Date(item.buildModifiedAt).toISOString().slice(0, 16).replace("T", " ") : "";
        const tipParts = [];
        if (item.version) tipParts.push(`Version ${item.version}`);
        if (item.buildDigest) tipParts.push(`SHA-256 ${item.buildDigest}`);
        if (buildDate) tipParts.push(`Build ${buildDate} UTC`);
        verWrap.title = tipParts.join(" · ");
        const mainVer = document.createElement("span");
        mainVer.className = "dm-version-main";
        mainVer.textContent = item.version || item.buildDigest;
        verWrap.appendChild(mainVer);
        const subMeta = item.version && item.buildDigest
          ? item.buildDigest
          : (item.buildModifiedAt ? new Date(item.buildModifiedAt).toISOString().slice(0, 10) : "");
        if (subMeta) {
          const metaEl = document.createElement("span");
          metaEl.className = "dm-version-meta";
          metaEl.textContent = subMeta;
          verWrap.appendChild(metaEl);
        }
        tdVer.appendChild(verWrap);
      } else {
        tdVer.className = "dm-mono";
        tdVer.textContent = "—";
      }
      tr.appendChild(tdVer);

      // Status pill
      const tdState = document.createElement("td");
      const pill = document.createElement("span");
      pill.className = "dm-pill";
      pill.dataset.tone = item.tone;
      const dot = document.createElement("span");
      dot.className = "dm-pill-dot";
      dot.setAttribute("aria-hidden", "true");
      const label = document.createElement("span");
      label.textContent = item.state;
      pill.append(dot, label);
      tdState.appendChild(pill);
      tr.appendChild(tdState);

      // Port / PID
      tr.appendChild(makeCell(item.port ? `:${item.port}` : "—", "dm-mono"));
      tr.appendChild(makeCell(item.pid ? String(item.pid) : "—", "dm-mono"));

      // Actions
      const tdAct = document.createElement("td");
      const actWrap = document.createElement("div");
      actWrap.className = "dm-row-actions";

      const inspectBtn = document.createElement("button");
      inspectBtn.type = "button";
      inspectBtn.className = "dm-row-btn";
      inspectBtn.textContent = "Inspect";
      inspectBtn.addEventListener("click", () => {
        window.navigateToPage?.(item.targetPage || "runtime");
      });
      actWrap.appendChild(inspectBtn);

      if (item.kind === "core" && item.active && item.port) {
        const restartBtn = document.createElement("button");
        restartBtn.type = "button";
        restartBtn.className = "dm-row-btn";
        restartBtn.disabled = state.busy || state.loading;
        restartBtn.textContent = "Restart";
        restartBtn.addEventListener("click", () => {
          void restartCore(item.port);
        });
        actWrap.appendChild(restartBtn);
      }

      if (item.kind === "scheduler") {
        const toggleBtn = document.createElement("button");
        toggleBtn.type = "button";
        toggleBtn.className = item.state === "online" ? "dm-row-btn danger" : "dm-row-btn";
        toggleBtn.disabled = state.busy || state.loading;
        toggleBtn.textContent = item.state === "online" ? "Stop" : "Start";
        toggleBtn.addEventListener("click", () => {
          void toggleScheduler(item.state === "online" ? "stop" : "start");
        });
        actWrap.appendChild(toggleBtn);
      }

      if (item.companionStoppable) {
        const stopCompBtn = document.createElement("button");
        stopCompBtn.type = "button";
        stopCompBtn.className = "dm-row-btn danger";
        stopCompBtn.disabled = state.busy || state.loading;
        stopCompBtn.textContent = "Stop";
        stopCompBtn.addEventListener("click", () => {
          void stopCompanion(item);
        });
        actWrap.appendChild(stopCompBtn);
      } else if (item.stoppable) {
        const stopBtn = document.createElement("button");
        stopBtn.type = "button";
        stopBtn.className = "dm-row-btn danger";
        stopBtn.disabled = state.busy || !state.previewId;
        stopBtn.textContent = "Stop";
        stopBtn.addEventListener("click", () => {
          void stopDaemons([item.id]);
        });
        actWrap.appendChild(stopBtn);
      }

      tdAct.appendChild(actWrap);
      tr.appendChild(tdAct);
      tbody.appendChild(tr);
    }

    const foot = $("dm-showing-count");
    if (foot) {
      foot.textContent = `Showing ${list.length} of ${state.items.length} daemon entries`;
    }
    syncToolbarButtons();
  }

  async function stopCompanion(item) {
    if (state.loading || state.busy) return;
    state.loading = true;
    syncToolbarButtons();
    setNotice(`Waiting for confirmation to stop ${item.label} (PID ${item.pid})…`, "info");
    try {
      await invoke("stop_companion_daemon", {
        pid: item.pid,
        startedAt: item.startedAt,
        processName: item.processName,
        label: item.label,
      });
      setNotice(`Stopped ${item.label} (PID ${item.pid}).`, "info");
      state.loading = false;
      await refresh(true);
    } catch (error) {
      setNotice(safeError(error), "error");
      state.loading = false;
      syncToolbarButtons();
    }
  }

  async function restartCore(port) {
    if (state.loading || state.busy) return;
    state.loading = true;
    syncToolbarButtons();
    setNotice(`Restarting SuperAgent Core on :${port}…`, "info");
    try {
      await invoke("restart_core_server", { port });
      setNotice(`Restarted SuperAgent Core on :${port}.`, "info");
      state.loading = false;
      await refresh(true);
    } catch (error) {
      setNotice(safeError(error), "error");
      state.loading = false;
      syncToolbarButtons();
    }
  }

  async function toggleScheduler(action) {
    if (state.loading || state.busy) return;
    state.loading = true;
    syncToolbarButtons();
    setNotice(`${action === "start" ? "Starting" : "Stopping"} Cron & Reminder Scheduler…`, "info");
    try {
      await invoke("daemon_action", { action, payload: null });
      setNotice(`Scheduler ${action === "start" ? "started" : "stopped"}.`, "info");
      state.loading = false;
      await refresh(true);
    } catch (error) {
      setNotice(safeError(error), "error");
      state.loading = false;
      syncToolbarButtons();
    }
  }

  async function stopSelectedBulk() {
    if (state.loading || state.busy) return;
    const checked = selectedItems();
    const previewIds = checked
      .filter((i) => i.stoppable && state.previewId)
      .map((i) => i.id);
    const companions = checked.filter((i) => i.companionStoppable);
    if (!previewIds.length && !companions.length) return;

    if (companions.length > 0) {
      state.loading = true;
      syncToolbarButtons();
      setNotice(`Waiting for confirmation to stop ${companions.length} companion daemon(s)…`, "info");
      try {
        const res = await invoke("stop_companion_daemons", {
          targets: companions.map((c) => ({
            pid: c.pid,
            startedAt: c.startedAt,
            processName: c.processName,
            label: c.label,
          })),
        });
        const stopped = Number(res?.stoppedCount || 0);
        const failed = Number(res?.failedCount || 0);
        setNotice(
          failed > 0
            ? `Stopped ${stopped} companion daemon(s), ${failed} failed.`
            : `Stopped ${stopped} companion daemon(s).`,
          failed > 0 ? "error" : "info",
        );
      } catch (error) {
        setNotice(safeError(error), "error");
        state.loading = false;
        syncToolbarButtons();
        if (!previewIds.length) return;
      } finally {
        state.loading = false;
        syncToolbarButtons();
      }
      if (!previewIds.length) {
        await refresh(true);
        return;
      }
    }

    if (previewIds.length > 0) {
      await stopDaemons(previewIds);
    }
  }

  async function stopDaemons(ids) {
    if (state.loading || state.busy || !state.previewId || !ids.length) return;
    state.loading = true;
    syncToolbarButtons();
    setNotice("Waiting for native stop confirmation…", "info");
    try {
      const response = await invoke("shutdown_manager_action", {
        action: "close_selected",
        previewId: state.previewId,
        selected: Array.from(ids),
      });
      if (!response?.accepted) throw new Error("Stop request was not accepted.");
      state.busy = true;
      state.progress = {
        runId: response.runId,
        stage: "running",
        steps: ids.map((id) => ({ id, label: id, status: "queued", message: "Verifying owner…" })),
      };
      drawProgress();
      setNotice("Stopping selected daemons…", "info");
      startPolling();
      await pollStatus();
    } catch (error) {
      setNotice(safeError(error), "error");
    } finally {
      state.loading = false;
      syncToolbarButtons();
    }
  }

  async function deleteSelectedStale() {
    if (state.loading || state.busy) return;
    const ports = Array.from(new Set(
      selectedItems()
        .filter((i) => i.deletable && i.port)
        .map((i) => String(i.port))
    ));
    if (!ports.length) return;
    state.loading = true;
    syncToolbarButtons();
    setNotice(`Archiving ${ports.length} selected stale registration port(s)…`, "info");
    try {
      const result = await invoke("shutdown_manager_action", {
        action: "clean_stale",
        selected: ports,
      });
      const count = Number(result?.archivedCount || 0);
      const skipped = Number(result?.skippedLive || 0);
      if (count > 0) {
        setNotice(`Deleted (archived) ${count} stale registration file(s) (${skipped} live skipped).`, "info");
      } else {
        setNotice(`No matching stale files could be deleted (${skipped} live skipped).`, "info");
      }
      state.loading = false;
      await refresh(true);
    } catch (error) {
      setNotice(safeError(error), "error");
      state.loading = false;
      syncToolbarButtons();
    }
  }

  async function cleanStale() {
    if (state.loading || state.busy) return;
    state.loading = true;
    syncToolbarButtons();
    setNotice("Scanning and archiving stale daemon registrations…", "info");
    try {
      const result = await invoke("shutdown_manager_action", { action: "clean_stale" });
      const count = Number(result?.archivedCount || 0);
      const skipped = Number(result?.skippedLive || 0);
      if (count > 0) {
        setNotice(`Archived ${count} stale registration file(s) (${skipped} live skipped).`, "info");
      } else {
        setNotice(`No stale registrations found (${skipped} live checked).`, "info");
      }
      state.loading = false;
      await refresh(true);
    } catch (error) {
      setNotice(safeError(error), "error");
      state.loading = false;
      syncToolbarButtons();
    }
  }

  function clearView() {
    if (state.busy) return;
    state.filter = "all";
    state.query = "";
    state.selected.clear();
    state.progress = null;
    const input = $("dm-search-input");
    if (input) input.value = "";
    document.querySelectorAll("#dm-filter-rail .dm-chip").forEach((btn) => {
      const isAll = btn.dataset.dmFilter === "all";
      btn.classList.toggle("active", isAll);
      btn.setAttribute("aria-pressed", isAll ? "true" : "false");
    });
    setNotice("", "info");
    drawProgress();
    renderTable();
  }

  async function refresh(preserveNotice = false) {
    if (state.loading || state.busy) return;
    state.loading = true;
    state.previewId = null;
    state.selected.clear();
    syncToolbarButtons();
    renderTable();

    try {
      const [previewRes, runtimeRes, schedulerRes] = await Promise.allSettled([
        invoke("shutdown_manager_action", { action: "preview" }),
        invoke("detect_runtime"),
        invoke("daemon_action", { action: "status", payload: null }),
      ]);

      const warnings = [];
      if (previewRes.status !== "fulfilled") warnings.push("daemon stop inventory unavailable");
      if (runtimeRes.status !== "fulfilled") warnings.push("runtime scan unavailable");
      if (schedulerRes.status !== "fulfilled") warnings.push("scheduler status unavailable");

      state.previewId = previewRes.status === "fulfilled"
        ? (previewRes.value?.preview?.previewId || null)
        : null;
      state.items = normalizeDaemons(
        previewRes.status === "fulfilled" ? previewRes.value : null,
        runtimeRes.status === "fulfilled" ? runtimeRes.value : null,
        schedulerRes.status === "fulfilled" ? schedulerRes.value : null,
      );
      state.warnings = warnings;
      state.scannedAt = new Date();

      if (warnings.length === 3) {
        setNotice("Unable to reach SuperAgent daemon inventory. Check Runtime Detection or restart Tray.", "error");
      } else if (warnings.length > 0) {
        setNotice(`Partial telemetry: ${warnings.join(", ")}.`, "info");
      } else if (!preserveNotice) {
        setNotice("", "info");
      }
    } catch (error) {
      setNotice(safeError(error), "error");
    } finally {
      state.loading = false;
      updateSummary();
      renderTable();
    }
  }

  function install() {
    $("dm-refresh-btn")?.addEventListener("click", () => { void refresh(); });
    $("dm-clear-btn")?.addEventListener("click", clearView);
    $("dm-clean-stale-btn")?.addEventListener("click", () => { void cleanStale(); });
    $("dm-delete-selected-btn")?.addEventListener("click", () => { void deleteSelectedStale(); });
    $("dm-stop-selected-btn")?.addEventListener("click", () => {
      void stopSelectedBulk();
    });
    $("dm-progress-clear")?.addEventListener("click", () => {
      state.progress = null;
      drawProgress();
    });
    $("dm-select-all")?.addEventListener("change", (event) => {
      const checked = Boolean(event.target?.checked);
      const list = selectableVisible();
      if (checked) {
        for (const item of list) state.selected.add(item.id);
      } else {
        for (const item of list) state.selected.delete(item.id);
      }
      renderTable();
    });
    $("dm-search-input")?.addEventListener("input", (event) => {
      state.query = String(event.target?.value || "");
      renderTable();
    });
    document.querySelectorAll("#dm-filter-rail .dm-chip").forEach((chip) => {
      chip.addEventListener("click", () => {
        state.filter = chip.dataset.dmFilter || "all";
        document.querySelectorAll("#dm-filter-rail .dm-chip").forEach((btn) => {
          btn.classList.toggle("active", btn === chip);
          btn.setAttribute("aria-pressed", btn === chip ? "true" : "false");
        });
        renderTable();
      });
    });

    const openListener = window.__TAURI__?.event?.listen?.("desktop-open-shutdown-manager", () => {
      window.navigateToPage?.("daemons");
    });
    if (openListener && typeof openListener.then === "function") {
      Promise.resolve(openListener).then(() => {
        window.__TAURI__?.core?.invoke?.("tray_mark_ui_events_ready", {
          events: ["desktop-open-shutdown-manager"],
        }).catch(() => {});
      }, () => {});
    }
    window.__TAURI__?.event?.listen?.("shutdown-manager-progress", (event) => {
      acceptProgress(event?.payload);
    });
    window.__superagentDaemonManagerRefresh = refresh;
    window.__superagentDaemonManagerOpen = () => window.navigateToPage?.("daemons");
    syncToolbarButtons();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", install);
  } else {
    install();
  }
})();
