"use strict";

/**
 * SuperAgent Chrome Delegate Controller for SuperAgent Tray.
 * Manages WebSocket bridge listener (ws://127.0.0.1:17341), pairing code generation,
 * active Chrome extension profiles, and manual client disconnections.
 */

(function () {
  const $ = (id) => document.getElementById(id);
  const notifyDelegate = (kind, message) => window.TrayFeedback?.notify({
    kind, message, scope: "delegate",
  });

  const delegateState = {
    running: false,
    port: 17341,
    endpoint: "ws://127.0.0.1:17341",
    activeProfiles: [],
    openSockets: 0,
    pairingCode: null,
    pairingExpiresAt: null,
    pairingTtlMs: null,
    authMode: "pairing_required",
    loading: false,
    pollTimer: null,
    countdownTimer: null,
    unreachable: false,
    desiredEnabled: true,
  };
  let statusRequest = null;

  function showListenerFeedback(message, error = false) {
    const feedback = $("delegate-listener-feedback");
    if (!feedback) return;
    feedback.hidden = false;
    feedback.textContent = message;
    feedback.className = error ? "delegate-listener-feedback error" : "delegate-listener-feedback";
  }

  function explainListenerFailure(error) {
    const message = String(error?.message || error || "Unknown Core error");
    if (/EADDRINUSE|address already in use|DELEGATE_BRIDGE_BIND_FAILED|port 17341 in use/i.test(message)) {
      return "Port 17341 is held by another process or an old Core worker. The listener was not started on the active Core. Perform a verified handover instead of killing the process, then try again.";
    }
    if (/DELEGATE_RECOVERY_NO_UNIQUE_VERIFIED_OWNER|DELEGATE_RECOVERY_ACTIVE_WORKER_UNVERIFIED/.test(message)) {
      return "Port 17341 is held by a process that cannot be verified as the previous Core worker. For safety, SuperAgent will not close that process.";
    }
    if (/DELEGATE_BRIDGE_BUSY|DELEGATE_RECOVERY_OWNER_INFLIGHT_UNVERIFIED/.test(message)) {
      return "The Delegate is still handling requests. Finish active requests before moving the listener.";
    }
    return "Failed to change the listener: " + message.slice(0, 280);
  }

  const escapeHtml = (str) =>
    String(str ?? "").replace(/[&<>"']/g, (char) => ({
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;",
    }[char]));

  const timeFormat = new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });

  function formatTime(ms) {
    if (!ms) return "-";
    try {
      return timeFormat.format(new Date(ms));
    } catch {
      return String(ms);
    }
  }

  function formatDuration(ms) {
    if (!ms) return "just now";
    const sec = Math.floor(ms / 1000);
    if (sec < 60) return `${sec}s ago`;
    const min = Math.floor(sec / 60);
    if (min < 60) return `${min}m ago`;
    const hrs = Math.floor(min / 60);
    return `${hrs}h ${min % 60}m ago`;
  }

  async function invokeDelegate(action, payload) {
    const invoke = window.__TAURI__?.core?.invoke;
    if (typeof invoke === "function") {
      if (action === "status") {
        return invoke("get_delegate_status");
      }
      return invoke("delegate_action", { action, payload: payload ?? null });
    }

    // HTTP loopback fallback
    let url = "/api/desktop/delegate/status";
    let method = "GET";
    let body = undefined;

    if (action === "renew-code") {
      url = "/api/desktop/delegate/renew-pair-code";
      method = "POST";
    } else if (action === "disconnect") {
      url = "/api/desktop/delegate/disconnect";
      method = "POST";
      body = JSON.stringify(payload);
    } else if (action === "start" || action === "stop") {
      url = "/api/desktop/delegate/lifecycle";
      method = "POST";
      body = JSON.stringify({ action });
    }

    const res = await fetch(url, {
      method,
      headers: body ? { "Content-Type": "application/json" } : {},
      body,
    });
    if (!res.ok) {
      const errData = await res.json().catch(() => ({}));
      throw new Error(errData.error || `HTTP ${res.status}`);
    }
    return res.json();
  }

  async function fetchDelegateStatus(options = {}) {
    // A status poll must not swallow the explicit refresh after Start/Stop.
    if (statusRequest) {
      if (!options.force) return statusRequest;
      await statusRequest.catch(() => {});
    }
    const run = (async () => {
      delegateState.loading = true;
      const refreshBtn = $("delegate-refresh-btn");
      const ticket = options.manual === true ? window.TrayFeedback?.begin({
        key: "delegate:refresh", button: refreshBtn, label: "Refreshing Delegate…",
      }) : null;
      if (refreshBtn) refreshBtn.disabled = true;

      try {
        const data = await invokeDelegate("status");
        if (!data || data.success === false || typeof data.running !== "boolean") {
          throw new Error("Core did not return a valid listener status.");
        }
        delegateState.unreachable = false;
        delegateState.running = data.running;
        delegateState.desiredEnabled = typeof data.desiredEnabled === "boolean"
          ? data.desiredEnabled : data.running;
        delegateState.portOwnerUnknown = data.portOwnerUnknown === true;
        delegateState.port = data.port || 17341;
        delegateState.endpoint = data.endpoint || `ws://127.0.0.1:${delegateState.port}`;
        delegateState.activeProfiles = data.activeProfiles || [];
        delegateState.openSockets = data.openSockets || 0;
        delegateState.pairingCode = data.pairingCode || null;
        delegateState.pairingExpiresAt = data.pairingExpiresAt || null;
        delegateState.pairingTtlMs = data.pairingTtlMs || null;
        delegateState.authMode = data.authMode || "pairing_required";
        renderDelegateUI();
        return data;
      } catch (err) {
        console.warn("[Delegate] Failed to fetch status:", err);
        // Do not misrepresent a disconnected Core as a stopped listener.
        delegateState.unreachable = true;
        delegateState.running = false;
        delegateState.pairingCode = null;
        delegateState.pairingExpiresAt = null;
        delegateState.pairingTtlMs = null;
        renderDelegateUI();
        showListenerFeedback("Listener status could not be read from Core. " +
          String(err?.message || err).slice(0, 180), true);
        return null;
      } finally {
        delegateState.loading = false;
        if (refreshBtn) refreshBtn.disabled = false;
        ticket?.end();
      }
    })();
    statusRequest = run;
    try { return await run; }
    finally { if (statusRequest === run) statusRequest = null; }
  }

  function startCountdown() {
    if (delegateState.countdownTimer) {
      clearInterval(delegateState.countdownTimer);
      delegateState.countdownTimer = null;
    }

    function update() {
      const countdownEl = $("delegate-pair-countdown");
      if (!countdownEl) return;

      if (!delegateState.pairingExpiresAt || !delegateState.pairingCode) {
        countdownEl.textContent = "No active pairing code";
        countdownEl.className = "pair-countdown-chip expired";
        return;
      }

      const remMs = delegateState.pairingExpiresAt - Date.now();
      if (remMs <= 0) {
        countdownEl.textContent = "Expired";
        countdownEl.className = "pair-countdown-chip expired";
        delegateState.pairingCode = null;
        renderPairingCodeBox();
        return;
      }

      const sec = Math.floor(remMs / 1000) % 60;
      const min = Math.floor(remMs / 60000);
      countdownEl.textContent = `Valid for ${min}m ${sec < 10 ? "0" : ""}${sec}s`;
      countdownEl.className = "pair-countdown-chip active";
    }

    update();
    delegateState.countdownTimer = setInterval(() => {
      if (!document.hidden) update();
    }, 1000);
  }

  function renderPairingCodeBox() {
    const codeEl = $("delegate-pair-code");
    const copyBtn = $("delegate-pair-copy");
    if (!codeEl) return;

    if (delegateState.pairingCode) {
      codeEl.textContent = delegateState.pairingCode;
      codeEl.classList.remove("empty");
      if (copyBtn) copyBtn.disabled = false;
    } else {
      codeEl.textContent = "---- ----";
      codeEl.classList.add("empty");
      if (copyBtn) copyBtn.disabled = true;
    }
  }

  function renderDelegateUI() {
    // 1. Header / Listener Status
    const statusDot = $("delegate-status-dot");
    const statusText = $("delegate-status-text");
    const toggleBtn = $("delegate-listener-toggle");
    const endpointEl = $("delegate-endpoint-val");

    if (statusDot) {
      statusDot.className = delegateState.running ? "status-dot online" : "status-dot offline";
    }
    if (statusText) {
      statusText.textContent = delegateState.unreachable ? "Core Unreachable"
        : delegateState.running ? "Listener Active" : "Listener Stopped";
    }
    if (endpointEl) {
      endpointEl.textContent = delegateState.endpoint;
    }
    if (toggleBtn) {
      toggleBtn.textContent = delegateState.running ? "Stop Listener" : "Start Listener";
      toggleBtn.className = delegateState.running ? "button ghost danger" : "button primary";
    }

    const renewBtn = $("delegate-pair-renew");
    if (renewBtn) renewBtn.disabled = !delegateState.running || delegateState.unreachable;
    if (!delegateState.unreachable && delegateState.portOwnerUnknown) {
      showListenerFeedback("Port 17341 is in use by another process or an old Core worker. Start Listener will only attempt recovery from a verified worker.", true);
    } else if (!delegateState.unreachable && delegateState.desiredEnabled && !delegateState.running) {
      showListenerFeedback("The listener should be active but is stopped. Click Start Listener for safe recovery.", true);
    }

    // 2. Summary stats
    const totalClientsEl = $("delegate-stat-clients");
    const openSocketsEl = $("delegate-stat-sockets");
    const authModeEl = $("delegate-stat-authmode");

    if (totalClientsEl) totalClientsEl.textContent = String(delegateState.activeProfiles.length);
    if (openSocketsEl) openSocketsEl.textContent = String(delegateState.openSockets);
    if (authModeEl) {
      authModeEl.textContent = delegateState.authMode === "pairing_required" ? "Pairing Protected" : "Development";
    }

    // 3. Pairing Code & Countdown
    renderPairingCodeBox();
    startCountdown();

    // 4. Profiles Table
    const tbody = $("delegate-profiles-tbody");
    if (!tbody) return;

    if (!delegateState.activeProfiles.length) {
      tbody.innerHTML = `<tr>
        <td colspan="5" class="empty-state">
          No Chrome extensions currently connected.<br />
          <small class="text-secondary">Open your Chrome extension popup and enter the pairing code above.</small>
        </td>
      </tr>`;
      return;
    }

    const now = Date.now();
    tbody.innerHTML = delegateState.activeProfiles
      .map((client) => {
        const connectedSince = formatDuration(now - client.connectedAt);
        const exactTime = formatTime(client.connectedAt);
        return `<tr class="delegate-client-row" data-client-id="${escapeHtml(client.clientId)}">
          <td>
            <div class="client-name-cell">
              <strong class="client-label">${escapeHtml(client.label || "Chrome Delegate")}</strong>
              <small class="client-id font-mono">${escapeHtml(client.clientId)}</small>
            </div>
          </td>
          <td>
            <code class="extension-id-badge font-mono" title="${escapeHtml(client.extensionId)}">${escapeHtml(client.extensionId)}</code>
          </td>
          <td>
            <span class="pill">
              <span class="pill-dot"></span>
              Connected
            </span>
          </td>
          <td>
            <span class="connect-time" title="${escapeHtml(exactTime)}">${escapeHtml(connectedSince)}</span>
          </td>
          <td class="text-right">
            <button type="button" class="button ghost sm danger client-disconnect-btn" data-client-id="${escapeHtml(client.clientId)}" title="Disconnect and unpair this Chrome extension">Disconnect</button>
          </td>
        </tr>`;
      })
      .join("");
  }

  function setupEventListeners() {
    // Refresh button
    $("delegate-refresh-btn")?.addEventListener("click",
      () => void fetchDelegateStatus({ force: true, manual: true }));

    // Toggle Listener Start / Stop
    $("delegate-listener-toggle")?.addEventListener("click", async () => {
      const btn = $("delegate-listener-toggle");
      if (!btn || btn.disabled) return;
      const action = delegateState.running ? "stop" : "start";
      const shouldRun = action === "start";
      if (delegateState.unreachable) {
        showListenerFeedback("Core is unreachable. Check the Core connection, then click Refresh first.", true);
        notifyDelegate("error", "Core unavailable. Refresh before changing Delegate listener.");
        return;
      }
      const ticket = window.TrayFeedback?.begin({
        key: "delegate:listener", button: btn,
        label: shouldRun ? "Starting Listener…" : "Stopping Listener…",
      });
      if (window.TrayFeedback && !ticket) return;
      btn.disabled = true;
      showListenerFeedback(shouldRun ? "Starting listener..." : "Stopping listener...");
      try {
        const result = await invokeDelegate(action);
        if (result?.success === false || result?.running !== shouldRun) {
          throw new Error(result?.error || "Core did not confirm the listener change.");
        }
        await fetchDelegateStatus({ force: true });
        if (delegateState.running !== shouldRun || delegateState.unreachable) {
          throw new Error("Listener change result did not match Core status.");
        }
        showListenerFeedback(shouldRun
          ? "Listener active on port 17341. If Chrome is not CONNECTED yet, open the Delegate popup and click Reconnect."
          : "Listener stopped. Core, MCP, and tunnel processes keep running.");
        notifyDelegate("success", shouldRun
          ? "Chrome Delegate listener started and verified."
          : "Chrome Delegate listener stopped and verified.");
      } catch (err) {
        showListenerFeedback(explainListenerFailure(err), true);
        notifyDelegate(/timeout|timed out/i.test(String(err)) ? "warning" : "error",
          "Delegate listener outcome not verified. Inspect listener status.");
        try { await fetchDelegateStatus({ force: true }); } catch {}
      } finally {
        btn.disabled = false;
        ticket?.end();
        renderDelegateUI();
      }
    });

    // Renew Pairing Code
    $("delegate-pair-renew")?.addEventListener("click", async () => {
      const btn = $("delegate-pair-renew");
      if (!delegateState.running || delegateState.unreachable) {
        showListenerFeedback("Start the listener before creating a pairing code.", true);
        return;
      }
      const ticket = window.TrayFeedback?.begin({
        key: "delegate:renew", button: btn, label: "Renewing pairing code…",
      });
      if (window.TrayFeedback && !ticket) return;
      if (btn) btn.disabled = true;
      try {
        const res = await invokeDelegate("renew-code");
        if (res?.code) {
          delegateState.pairingCode = res.code;
          delegateState.pairingExpiresAt = res.expiresAt;
          delegateState.pairingTtlMs = res.ttlRemainingMs;
          renderPairingCodeBox();
          startCountdown();
        } else {
          await fetchDelegateStatus();
        }
        if (!delegateState.pairingCode) throw Error("Pairing code not confirmed");
        notifyDelegate("success", "New Chrome Delegate pairing code is ready.");
      } catch (err) {
        notifyDelegate("error", "Pairing code renewal was not verified.");
      } finally {
        if (btn) btn.disabled = !delegateState.running || delegateState.unreachable;
        ticket?.end();
        if (btn) btn.disabled = !delegateState.running || delegateState.unreachable;
      }
    });

    // Copy Pairing Code
    $("delegate-pair-copy")?.addEventListener("click", async () => {
      if (!delegateState.pairingCode) return;
      try {
        await navigator.clipboard.writeText(delegateState.pairingCode);
        const copyBtn = $("delegate-pair-copy");
        const origText = copyBtn.textContent;
        copyBtn.textContent = "Copied!";
        setTimeout(() => {
          copyBtn.textContent = origText;
        }, 2000);
        notifyDelegate("success", "Pairing code copied.");
      } catch {
        notifyDelegate("error", "Could not copy the pairing code.");
      }
    });

    // Disconnect button in client rows
    $("delegate-profiles-tbody")?.addEventListener("click", async (e) => {
      const btn = e.target.closest(".client-disconnect-btn");
      if (btn) {
        const clientId = btn.dataset.clientId;
        if (!clientId) return;
        if (!confirm(`Disconnect Chrome extension client ${clientId}?`)) return;
        const ticket = window.TrayFeedback?.begin({
          key: "delegate:disconnect:" + clientId, button: btn, label: "Disconnecting…",
        });
        if (window.TrayFeedback && !ticket) return;
        btn.disabled = true;
        try {
          await invokeDelegate("disconnect", { clientId });
          await fetchDelegateStatus({ force: true });
          notifyDelegate(delegateState.activeProfiles.some((client) => client.clientId === clientId)
            ? "warning" : "success", delegateState.activeProfiles.some((client) => client.clientId === clientId)
              ? "Disconnect requested. Verify remaining client connection."
              : "Chrome Delegate client disconnected.");
        } catch (err) {
          notifyDelegate("error", "Client disconnect was not verified.");
          btn.disabled = false;
        } finally { ticket?.end(); }
      }
    });

    // View Delegate Logs button
    $("delegate-view-logs-btn")?.addEventListener("click", () => {
      if (typeof window.navigateToPage === "function") {
        window.navigateToPage("logs");
        const sourceFilter = $("logs-filter-source");
        if (sourceFilter) {
          sourceFilter.value = "delegate";
          sourceFilter.dispatchEvent(new Event("change"));
        }
      }
    });

    // Sub-navigation tabs
    const delegateTabNames = ["connection", "orchestrator", "diagnostics", "cdp"];
    const delegateTabButtons = delegateTabNames
      .map((name) => $(`delegate-tab-btn-${name}`))
      .filter(Boolean);

    delegateTabButtons.forEach((btn, idx) => {
      const tabName = delegateTabNames[idx];
      btn?.addEventListener?.("click", () => delegateSwitchTab(tabName));
      btn?.addEventListener?.("keydown", (e) => {
        let targetIdx = -1;
        if (e.key === "ArrowRight") {
          targetIdx = (idx + 1) % delegateTabButtons.length;
        } else if (e.key === "ArrowLeft") {
          targetIdx = (idx - 1 + delegateTabButtons.length) % delegateTabButtons.length;
        } else if (e.key === "Home") {
          targetIdx = 0;
        } else if (e.key === "End") {
          targetIdx = delegateTabButtons.length - 1;
        }
        if (targetIdx !== -1) {
          e.preventDefault?.();
          delegateTabButtons[targetIdx]?.focus?.();
          delegateTabButtons[targetIdx]?.click?.();
        }
      });
    });

    window.addEventListener?.("hashchange", () => {
      const hash = window.location?.hash?.replace(/^#/, "") || "";
      if (hash.startsWith("delegate:")) {
        const sub = hash.split(":")[1];
        if (sub) delegateSwitchTab(sub);
      }
    });
    const initialHash = window.location?.hash?.replace(/^#/, "") || "";
    if (initialHash.startsWith("delegate:")) {
      const sub = initialHash.split(":")[1];
      if (sub) delegateSwitchTab(sub);
    }
  }

  function delegateSwitchTab(tabName) {
    const tabs = ["connection", "orchestrator", "diagnostics", "cdp"];
    const activeTab = tabs.includes(tabName) ? tabName : "connection";

    for (const name of tabs) {
      const btn = $(`delegate-tab-btn-${name}`);
      if (btn) {
        const isTarget = name === activeTab;
        btn.classList?.toggle?.("active", isTarget);
        btn.setAttribute?.("aria-selected", isTarget ? "true" : "false");
        btn.tabIndex = isTarget ? 0 : -1;
      }
      const subpage = $(`delegate-subpage-${name}`);
      if (subpage) {
        subpage.hidden = name !== activeTab;
      }
    }
  }
  window.delegateSwitchTab = delegateSwitchTab;

  function startPolling() {
    if (delegateState.pollTimer) clearInterval(delegateState.pollTimer);
    delegateState.pollTimer = setInterval(() => {
      if (document.hidden) return;
      const pageDelegate = $("page-delegate");
      if (pageDelegate && !pageDelegate.hidden) {
        fetchDelegateStatus();
      }
    }, 5000);
  }

  window.__superagentDelegateRefresh = fetchDelegateStatus;
  window.__superagentDelegateState = delegateState;

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", () => {
      setupEventListeners();
      startPolling();
    });
  } else {
    setupEventListeners();
    startPolling();
  }
})();
