"use strict";
(() => {
  // Native Tray Access Manager: no WebView-side policy writes or localStorage.
  // All grants are performed by the native host after OS verification + dialog.
  const $ = (id) => document.getElementById(id);
  const state = { registry: null, windows: [], installedApps: [], appSource: "active", selected: "", busy: false, view: "desktop", ruleFilter: "all", ruleSearch: "", auditLogs: [], activeTab: "requests", selectedRuleIds: new Set(), pendingRuleRequests: [], pendingDesktopUiRequests: null, requestSubTab: "all" };
  const invoke = (name, args) => {
    const native = window.__TAURI__?.core?.invoke;
    if (typeof native !== "function") throw Error("Installed native Tray required");
    return native(name, args);
  };
  const make = (tag, className = "", text = "") => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text) node.textContent = text;
    return node;
  };
  const action = (label, cls, onClick) => {
    const button = make("button", cls, label);
    button.type = "button";
    button.addEventListener("click", onClick);
    return button;
  };
  const field = (label, control, hint) => {
    const wrap = make("label", "access-field");
    wrap.append(make("span", "access-field-title", label), control);
    if (hint) wrap.append(make("span", "access-hint", hint));
    return wrap;
  };
  const option = (value, label) => {
    const node = make("option", "", label);
    node.value = value;
    return node;
  };
  const select = (id, values) => {
    const node = make("select", "access-select");
    node.id = id;
    for (const [value, label] of values) node.append(option(value, label));
    return node;
  };
  const checkbox = (id, label, checked) => {
    const control = make("label", "access-check");
    const input = make("input");
    input.id = id;
    input.type = "checkbox";
    input.checked = checked;
    control.append(input, make("span", "", label));
    return control;
  };
  const status = (message, level = "info") => {
    const el = $("access-status");
    if (el) { el.textContent = message; el.dataset.level = level; }
  };
  const validWindow = (w) =>
    w && Number.isSafeInteger(w.pid) && w.pid > 0 && typeof w.nativeId === "string" &&
    w.nativeId.length > 0 && w.nativeId.length <= 256 &&
    typeof w.title === "string" && w.title.length > 0 && typeof w.application === "string";

  function setBusy(value) {
    state.busy = value;
    for (const id of ["access-submit","access-refresh","access-select-window",
      "access-effect","access-kind","access-title-policy","access-view","access-input","access-element-role","access-element-label",
      "access-file-path","access-file-recursive","access-file-read","access-file-write","access-file-delete",
      "access-pick-file","access-pick-folder","access-audit-clear","access-audit-refresh",
      "access-src-active","access-src-installed","access-pick-exe",
      "access-rule-bulk-revoke","access-rule-bulk-clear","access-rule-select-all"]) {
      const el = $(id);
      if (el) el.disabled = value;
    }
    const submit = $("access-submit");
    if (submit && !value) submit.disabled = state.view === "file"
      ? !$("access-file-path")?.value.trim()
      : !selectedTarget();
    if (!value) {
      const allRules = state.registry?.rules || [];
      const query = (state.ruleSearch || "").trim().toLowerCase();
      const filtered = allRules.filter(r => {
        if (state.ruleFilter !== "all" && r.kind !== state.ruleFilter) return false;
        if (!query) return true;
        const app = appName(r.app?.executablePath).toLowerCase();
        const path = (r.kind === "desktop" ? (r.scope?.windowTitle || "") : (r.scope?.path || "")).toLowerCase();
        const ops = (r.operations || []).join(" ").toLowerCase();
        return app.includes(query) || path.includes(query) || ops.includes(query);
      });
      updateBulkBar(filtered);
      // Re-apply target-dependent locks (e.g. app-wide title policy for an
      // installed application) after controls are re-enabled.
      updateSelection();
    }
  }
  function appName(path) {
    return String(path || "Unknown executable").split(/[\\/]/).pop() || "Unknown executable";
  }
  function titlePolicyBadge(policy) {
    const descriptor = policy === "exact"
      ? { label: "Exact title", variant: "exact",
          hint: "The rule is bound to one verified exact window title." }
      : policy === "app"
        ? { label: "Volatile title", variant: "app",
            hint: "The rule applies to every window of the application; the window title is volatile metadata only." }
        : { label: "Legacy", variant: "legacy",
            hint: "Legacy rule without an explicit title policy; the title follows legacy inference." };
    const badge = make("span",
      "access-policy-chip access-policy-chip-" + descriptor.variant + " access-title-policy-badge",
      descriptor.label);
    badge.title = descriptor.hint;
    badge.setAttribute("aria-label", "Title policy: " + descriptor.hint);
    return badge;
  }
  function selectedWindow() {
    return state.windows.find(w => String(w.pid) + ":" + w.nativeId === state.selected);
  }
  function selectedInstalledApp() {
    return state.installedApps.find(a => "installed:" + a.executablePath === state.selected);
  }
  function selectedTarget() {
    if (state.appSource === "active") {
      const w = selectedWindow();
      if (!w) return null;
      return {
        type: "active",
        name: w.application,
        title: w.title,
        pid: w.pid,
        nativeId: w.nativeId,
        path: null,
        desc: w.title + " · PID " + w.pid,
      };
    } else {
      const a = selectedInstalledApp();
      if (!a) return null;
      return {
        type: "installed",
        name: a.name,
        title: "All windows of this application",
        pid: 0,
        nativeId: "",
        path: a.executablePath,
        desc: a.executablePath + " · Installed application",
      };
    }
  }
  function updateSourceTabs() {
    const tabActive = $("access-src-active");
    const tabInstalled = $("access-src-installed");
    if (tabActive) {
      tabActive.textContent = "Active Windows (" + state.windows.length + ")";
      tabActive.className = "access-source-btn" + (state.appSource === "active" ? " active" : "");
    }
    if (tabInstalled) {
      tabInstalled.textContent = "Installed (" + state.installedApps.length + ")";
      tabInstalled.className = "access-source-btn" + (state.appSource === "installed" ? " active" : "");
    }
  }
  function setAppSource(source) {
    state.appSource = source;
    updateSourceTabs();
    state.selected = "";
    renderCandidateList();
    updateSelection();
    if (source === "installed" && !state.installedApps.length) {
      void refreshInstalledApps();
    }
  }
  function renderCandidateList() {
    const list = $("access-app-list");
    if (!list) return;
    list.replaceChildren();
    const query = ($("access-search")?.value || "").trim().toLowerCase();

    if (state.appSource === "active") {
      const candidates = state.windows.filter(w =>
        (w.application + " " + w.title).toLowerCase().includes(query));
      if (!candidates.length) {
        list.append(make("p", "access-empty", "No matching active windows. Open the application, select Refresh, or choose the Installed tab."));
      }
      for (const w of candidates) {
        const key = String(w.pid) + ":" + w.nativeId;
        const row = action("", "access-app-row" + (key === state.selected ? " selected" : ""), () => {
          state.selected = key;
          renderCandidateList();
          updateSelection();
        });
        const avatar = make("span", "access-app-avatar", (w.application[0] || "A").toUpperCase());
        const description = make("span", "access-app-description");
        description.append(make("strong", "", w.application), make("small", "", w.title + " (PID " + w.pid + ")"));
        const registered = (state.registry?.rules || []).some(r => {
          if (r.kind !== "desktop" || r.effect !== "allow") return false;
          const appMatches = appName(r.app?.executablePath).toLowerCase().replace(/\.exe$/, "") ===
            w.application.toLowerCase().replace(/\.exe$/, "");
          if (!appMatches) return false;
          return r.scope?.windowTitle === w.title || !r.scope?.windowTitle;
        });
        const badge = make("span", "access-app-badge" + (registered ? " registered" : ""),
          registered ? "Rule exists" : "None");
        row.append(avatar, description, badge);
        list.append(row);
      }
    } else {
      const candidates = state.installedApps.filter(a =>
        (a.name + " " + (a.executablePath || "")).toLowerCase().includes(query));
      if (!candidates.length) {
        list.append(make("p", "access-empty", "No matching installed applications. Use the '📁 .exe' button to pick an executable directly."));
      }
      for (const a of candidates) {
        const key = "installed:" + a.executablePath;
        const row = action("", "access-app-row" + (key === state.selected ? " selected" : ""), () => {
          state.selected = key;
          renderCandidateList();
          updateSelection();
        });
        const avatar = make("span", "access-app-avatar installed", (a.name[0] || "A").toUpperCase());
        const description = make("span", "access-app-description");
        description.append(make("strong", "", a.name), make("small", "", a.executablePath));
        const registered = (state.registry?.rules || []).some(r => {
          if (r.kind !== "desktop" || r.effect !== "allow") return false;
          return (r.app?.executablePath || "").toLowerCase() === a.executablePath.toLowerCase() ||
            appName(r.app?.executablePath).toLowerCase().replace(/\.exe$/, "") === a.name.toLowerCase().replace(/\.exe$/, "");
        });
        const badge = make("span", "access-app-badge" + (registered ? " registered" : ""),
          registered ? "Rule exists" : "None");
        row.append(avatar, description, badge);
        list.append(row);
      }
    }
  }
  function updateSelection() {
    const target = selectedTarget();
    const title = $("access-selected-title");
    if (title) title.textContent = target ? target.name : "Select an application";
    const sub = $("access-selected-subtitle");
    if (sub) sub.textContent = target
      ? target.desc
      : (state.appSource === "active"
          ? "Select an active window from the list to register it."
          : "Select an installed application from the list to register it.");
    const titlePolicy = $("access-title-policy");
    if (titlePolicy) {
      const titlePolicyWrap = titlePolicy.parentNode;
      if (target?.type === "installed") {
        // An installed application rule covers every window of the executable,
        // so binding a single window title is not possible.
        titlePolicy.value = "app";
        titlePolicy.disabled = true;
        if (titlePolicyWrap?.style) titlePolicyWrap.style.opacity = "0.5";
        if (titlePolicyWrap) titlePolicyWrap.title = "Installed-application rules apply to every window of this executable";
      } else {
        titlePolicy.disabled = state.busy;
        if (titlePolicyWrap?.style) titlePolicyWrap.style.opacity = "1";
        if (titlePolicyWrap) titlePolicyWrap.title = "";
      }
    }
    const submit = $("access-submit");
    if (submit) submit.disabled = state.busy || (state.view === "file"
      ? !$("access-file-path")?.value.trim()
      : !target);
  }
  function setRuleFilter(filter) {
    state.ruleFilter = filter;
    for (const [id, val] of [["access-tab-all", "all"], ["access-tab-desktop", "desktop"], ["access-tab-file", "file"]]) {
      const el = $(id);
      if (el) {
        if (val === filter) el.className = "access-filter-btn active";
        else el.className = "access-filter-btn";
      }
    }
    renderRules();
  }
  function updateBulkBar(filteredRules) {
    const bulkBar = $("access-rule-bulk-bar");
    if (!bulkBar) return;
    const allRules = state.registry?.rules || [];
    if (!allRules.length) {
      bulkBar.hidden = true;
      return;
    }
    bulkBar.hidden = false;

    const filtered = Array.isArray(filteredRules) ? filteredRules : [];
    const selectAllCheck = $("access-rule-select-all");
    const selectAllLabel = $("access-rule-select-all-label");
    const selectedCount = $("access-rule-selected-count");
    const bulkRevokeBtn = $("access-rule-bulk-revoke");
    const bulkClearBtn = $("access-rule-bulk-clear");

    let countInFiltered = 0;
    for (const r of filtered) {
      if (state.selectedRuleIds.has(r.id)) countInFiltered++;
    }

    if (selectAllCheck) {
      selectAllCheck.disabled = state.busy || filtered.length === 0;
      selectAllCheck.checked = filtered.length > 0 && countInFiltered === filtered.length;
      selectAllCheck.indeterminate = countInFiltered > 0 && countInFiltered < filtered.length;
    }
    if (selectAllLabel) {
      selectAllLabel.textContent = filtered.length ? "Select all (" + filtered.length + ")" : "Select all";
    }
    const totalSelected = state.selectedRuleIds.size;
    if (selectedCount) {
      selectedCount.textContent = totalSelected === 0 ? "0 selected" : totalSelected + " selected";
    }
    if (bulkRevokeBtn) {
      bulkRevokeBtn.disabled = state.busy || totalSelected === 0;
      bulkRevokeBtn.textContent = totalSelected > 0 ? "Revoke (" + totalSelected + ") Selected" : "Revoke Selected";
    }
    if (bulkClearBtn) {
      bulkClearBtn.hidden = totalSelected === 0;
      bulkClearBtn.disabled = state.busy;
    }
  }
  function renderRules() {
    const list = $("access-rule-list");
    const count = $("access-rule-count");
    const empty = $("access-onboarding");
    if (!list) return;
    list.replaceChildren();
    const allRules = state.registry?.rules || [];
    if (count) count.textContent = allRules.length + (allRules.length === 1 ? " rule" : " rules");
    if (empty) empty.hidden = allRules.length > 0;
    const ruleBadge = $("access-tab-badge-rules");
    if (ruleBadge) ruleBadge.textContent = String(allRules.length);

    const desktopCount = allRules.filter(r => r.kind === "desktop").length;
    const fileCount = allRules.filter(r => r.kind === "file").length;
    const tabAll = $("access-tab-all");
    const tabDesktop = $("access-tab-desktop");
    const tabFile = $("access-tab-file");
    if (tabAll) tabAll.textContent = "All (" + allRules.length + ")";
    if (tabDesktop) tabDesktop.textContent = "Desktop (" + desktopCount + ")";
    if (tabFile) tabFile.textContent = "File & Folder (" + fileCount + ")";
    // Project Access allows all operations within the project scope per capability;
    // active rules act as a second control layer for applications and file/folder paths.
    for (const id of ["access-host-file-rule-count", "access-project-host-file-rule-count"]) {
      const summary = $(id);
      if (summary) summary.textContent = fileCount + " active file/folder " + (fileCount === 1 ? "rule" : "rules") + " recorded (second control layer).";
    }

    const query = (state.ruleSearch || "").trim().toLowerCase();
    const filtered = allRules.filter(r => {
      if (state.ruleFilter !== "all" && r.kind !== state.ruleFilter) return false;
      if (!query) return true;
      const app = appName(r.app?.executablePath).toLowerCase();
      const path = (r.kind === "desktop" ? (r.scope?.windowTitle || "") : (r.scope?.path || "")).toLowerCase();
      const ops = (r.operations || []).join(" ").toLowerCase();
      return app.includes(query) || path.includes(query) || ops.includes(query);
    });

    // Prune stale selected rule IDs
    const validRuleIdSet = new Set(allRules.map(r => r.id));
    for (const id of state.selectedRuleIds) {
      if (!validRuleIdSet.has(id)) state.selectedRuleIds.delete(id);
    }
    updateBulkBar(filtered);

    if (!allRules.length) {
      list.append(make("p", "access-empty",
        "No trusted applications yet. Register an application and choose the operations to allow."));
      return;
    }
    if (!filtered.length) {
      list.append(make("p", "access-empty", "No rules yet for this filter or search."));
      return;
    }
    for (const rule of filtered) {
      const isSelected = state.selectedRuleIds.has(rule.id);
      const row = make("div", "access-rule-row" + (isSelected ? " is-selected" : ""));
      row.dataset.ruleId = rule.id;

      const symbol = make("label", "access-rule-effect " + rule.effect + " access-rule-select-cell");
      const check = make("input", "access-rule-checkbox");
      check.type = "checkbox";
      check.checked = isSelected;
      check.setAttribute("aria-label", "Select rule " + rule.id);
      const onToggle = () => {
        if (check.checked) {
          state.selectedRuleIds.add(rule.id);
          row.classList.add("is-selected");
        } else {
          state.selectedRuleIds.delete(rule.id);
          row.classList.remove("is-selected");
        }
        updateBulkBar(filtered);
      };
      check.addEventListener("change", onToggle);
      check.addEventListener("click", onToggle);
      symbol.append(check, make("span", "", rule.effect === "deny" ? "Block" : "Allow"));

      const detail = make("div", "access-rule-detail");

      const headerLine = make("div", "access-rule-header");
      const title = make("strong", "access-rule-title", appName(rule.app?.executablePath));
      const kindBadge = make("span", "access-scope-badge " + rule.kind,
        rule.kind === "desktop" ? "Desktop" : "File");
      const chips = make("span", "access-op-chips");
      for (const op of (rule.operations || [])) {
        const chip = make("span", "access-op-chip op-" + op, op);
        chips.append(chip);
      }
      headerLine.append(title, kindBadge);
      if (rule.kind === "desktop") headerLine.append(titlePolicyBadge(rule.titlePolicy));
      headerLine.append(chips);

      const scopeDesc = rule.kind === "desktop"
        ? [rule.scope.windowTitle || "All windows of the verified application",
            rule.scope.elementRole ? "Role: " + rule.scope.elementRole : "",
            rule.scope.elementLabel ? "Label: " + rule.scope.elementLabel : ""].filter(Boolean).join(" · ")
        : rule.scope.path + (rule.scope.recursive ? " (including subfolders)" : "");
      const pathMeta = make("small", "access-rule-path", rule.app.executablePath);
      pathMeta.title = rule.app.executablePath;
      const infoMeta = make("small", "access-rule-meta",
        "Permanent until revoked · SHA-256: " + rule.app.sha256.slice(0, 12) + "…");
      detail.append(
        headerLine,
        make("small", "access-rule-scope", scopeDesc),
        pathMeta,
        infoMeta
      );
      const revoke = action("Revoke", "access-revoke", () => void revokeRule(rule.id));
      revoke.setAttribute("aria-label", "Revoke rule " + rule.id);
      revoke.disabled = state.busy;
      row.append(symbol, detail, revoke);
      list.append(row);
    }
  }
  async function refreshWindows() {
    if (state.busy) return;
    status("Checking running native windows...");
    try {
      const result = await invoke("list_desktop_input_windows");
      if (!result || result.success !== true || !Array.isArray(result.windows) || result.windows.length > 100)
        throw Error("Invalid window inventory");
      state.windows = result.windows.filter(validWindow);
      if (state.appSource === "active" && !selectedWindow()) state.selected = "";
      updateSourceTabs();
      renderCandidateList();
      updateSelection();
      status(state.windows.length + " active windows found. Select an application to create a rule.");
    } catch {
      state.windows = [];
      if (state.appSource === "active") state.selected = "";
      updateSourceTabs();
      renderCandidateList();
      updateSelection();
      status("Windows could not be verified. Check Core and focus the Tray.", "error");
    }
  }
  async function refreshInstalledApps() {
    if (state.busy) return;
    status("Checking installed applications on the system...");
    try {
      const list = await invoke("list_installed_desktop_apps");
      if (!Array.isArray(list)) throw Error("Invalid installed-application inventory");
      state.installedApps = list.filter(a => a && typeof a.name === "string" && typeof a.executablePath === "string");
      if (state.appSource === "installed" && !selectedInstalledApp()) state.selected = "";
      updateSourceTabs();
      renderCandidateList();
      updateSelection();
      status(state.installedApps.length + " installed applications found. Select an application to create a rule.");
    } catch (error) {
      state.installedApps = [];
      if (state.appSource === "installed") state.selected = "";
      updateSourceTabs();
      renderCandidateList();
      updateSelection();
      status("Failed to detect installed applications: " + String(error), "warning");
    }
  }
  async function pickExecutable() {
    if (state.busy) return;
    try {
      const chosen = await invoke("pick_permanent_access_executable");
      if (!chosen) return;
      const name = appName(chosen).replace(/\.exe$/i, "");
      const existing = state.installedApps.find(a => a.executablePath.toLowerCase() === chosen.toLowerCase());
      if (!existing) {
        state.installedApps.unshift({ name, executablePath: chosen });
      }
      setAppSource("installed");
      state.selected = "installed:" + chosen;
      renderCandidateList();
      updateSelection();
      updateSourceTabs();
      status("Selected executable: " + name + ". Ready to register.", "info");
    } catch (error) {
      status("Executable selection failed: " + String(error), "error");
    }
  }
  function registryValid(value) {
    return value && value.version === 2 && value.defaultEffect === "deny" &&
      Array.isArray(value.rules) && value.rules.length <= 128;
  }
  function renderRegistry() {
    const summary = $("access-policy-summary");
    if (summary) summary.textContent =
      "Default: Block · " + state.registry.rules.length + (state.registry.rules.length === 1 ? " rule" : " rules") + " · No expiration";
    renderCandidateList();
    renderRules();
  }
  async function refreshRegistry() {
    const next = await invoke("get_permanent_access_registry");
    if (!registryValid(next)) throw Error("Invalid native registry v2");
    state.registry = next;
    renderRegistry();
  }
  async function registerRule() {
    if (state.busy) return;
    const kind = state.view;
    const target = selectedTarget();
    if (kind === "desktop" && !target) return;
    const operations = [];
    if (kind === "desktop") {
      if ($("access-view")?.checked) operations.push("view");
      if ($("access-input")?.checked) operations.push("input");
      if ($("access-element-label")?.value.trim() && !$("access-element-role")?.value.trim()) {
        status("Enter the element role first when restricting by label.", "error");
        return;
      }
    } else {
      if ($("access-file-read")?.checked) operations.push("read");
      if ($("access-file-write")?.checked) operations.push("write");
      if ($("access-file-delete")?.checked) operations.push("delete");
      if (!$("access-file-path")?.value.trim()) {
        status("Select a file or folder through the native dialog first.", "error");
        return;
      }
    }
    if (!operations.length) {
      status("Select at least one operation to allow or block.", "error");
      return;
    }
    setBusy(true);
    status("Confirm the permanent rule in the native dialog...");
    // Explicit operator choice: volatile app-wide titles versus one exact window
    // title. Installed-application rules have no live window, so they stay app-wide.
    const titlePolicy = kind === "desktop" && target.type === "active" &&
      $("access-title-policy")?.value === "exact" ? "exact" : "app";
    try {
      const registry = await invoke("register_permanent_access_rule", {
        pid: kind === "desktop" ? target.pid : 0,
        nativeId: kind === "desktop" ? target.nativeId : "",
        effect: $("access-effect").value,
        kind, operations,
        exactWindow: kind === "desktop" && titlePolicy === "exact",
        titlePolicy: kind === "desktop" ? titlePolicy : null,
        elementRole: kind === "desktop" ? ($("access-element-role").value.trim() || null) : null,
        elementLabel: kind === "desktop" ? ($("access-element-label").value.trim() || null) : null,
        filePath: kind === "file" ? $("access-file-path").value.trim() : null,
        recursive: kind === "file" ? $("access-file-recursive").checked : null,
        executablePath: kind === "desktop" && target.type === "installed" ? target.path : null,
      });
      if (!registryValid(registry)) throw Error("Invalid registration response");
      state.registry = registry;
      renderRegistry();
      void refreshAuditLog();
      status("Permanent rule saved. It stays in effect until you revoke it.", "success");
    } catch (error) {
      status("Registration not applied: " + String(error), "error");
    } finally {
      setBusy(false);
    }
  }
  async function revokeRule(id) {
    if (state.busy || typeof id !== "string") return;
    setBusy(true);
    try {
      const registry = await invoke("revoke_permanent_access_rule", {id});
      if (!registryValid(registry)) throw Error("Invalid revocation response");
      state.registry = registry;
      state.selectedRuleIds.delete(id);
      renderRegistry();
      void refreshAuditLog();
      status("Rule revoked. The next input session will be denied.", "success");
    } catch (error) {
      status("Failed to revoke rule: " + String(error), "error");
    } finally {
      setBusy(false);
    }
  }
  async function revokeRulesBulk(ids) {
    if (state.busy || !Array.isArray(ids) || !ids.length) return;
    const validIds = ids.filter(id => typeof id === "string" && id.length > 0);
    if (!validIds.length) return;
    if (typeof window.confirm === "function" && !window.confirm(
      "Revoke " + validIds.length + " permanent rules selected? This action cannot be undone.")) return;
    setBusy(true);
    status("Revoking " + validIds.length + " selected rules...", "info");
    let successCount = 0;
    let lastError = null;
    for (const id of validIds) {
      try {
        const registry = await invoke("revoke_permanent_access_rule", { id });
        if (registryValid(registry)) {
          state.registry = registry;
          state.selectedRuleIds.delete(id);
          successCount++;
        }
      } catch (err) {
        lastError = err;
      }
    }
    renderRegistry();
    void refreshAuditLog();
    setBusy(false);
    if (lastError && successCount === 0) {
      status("Failed to revoke selected rules: " + String(lastError?.message || lastError), "error");
    } else if (lastError) {
      status("Revoked " + successCount + " of " + validIds.length + " rules. Some failed: " + String(lastError?.message || lastError), "warning");
    } else {
      status("Successfully revoked " + successCount + " permanent rules.", "success");
    }
  }
  function formatTime(ts) {
    if (!ts) return "";
    try {
      const d = new Date(ts);
      return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
    } catch {
      return "";
    }
  }
  function renderAuditLog() {
    const list = $("access-audit-list");
    const count = $("access-audit-count");
    if (!list) return;
    list.replaceChildren();
    if (count) count.textContent = state.auditLogs.length + (state.auditLogs.length === 1 ? " record" : " records");
    const auditBadge = $("access-tab-badge-audit");
    if (auditBadge) {
      auditBadge.textContent = String(state.auditLogs.length);
      auditBadge.title = state.auditLogs.length + " host access audit records";
      auditBadge.setAttribute("aria-label", auditBadge.title);
    }
    if (!state.auditLogs.length) {
      list.append(make("p", "access-empty", "No access activity audit records yet."));
      return;
    }
    for (const entry of state.auditLogs) {
      const row = make("div", "access-audit-row");
      const isAllow = entry.effect === "allow";
      const verdict = make("span", "access-audit-verdict " + (isAllow ? "allow" : "deny"),
        isAllow ? "ALLOW" : "BLOCK");
      const info = make("div", "access-audit-info");
      const top = make("div", "access-audit-top");
      top.append(
        make("strong", "access-audit-app", entry.application || "Unknown"),
        make("span", "access-audit-op", entry.operation || ""),
        make("span", "access-audit-time", formatTime(entry.timestamp))
      );
      const target = make("small", "access-audit-target", entry.target || entry.executablePath || "");
      target.title = entry.target || entry.executablePath || "";
      info.append(top, target);
      row.append(verdict, info);
      list.append(row);
    }
  }
  async function refreshAuditLog() {
    try {
      const logs = await invoke("get_permanent_access_audit_log", { limit: 50 });
      if (Array.isArray(logs)) {
        state.auditLogs = logs;
        renderAuditLog();
      }
    } catch {
      // Gracefully ignore on legacy Tray or mock without audit log command
    }
  }
  async function clearAuditLog() {
    if (state.busy) return;
    if (typeof window.confirm !== "function" || !window.confirm(
      "Clear the entire native access audit log? This action cannot be undone.")) return;
    setBusy(true);
    try {
      await invoke("clear_permanent_access_audit_log");
      state.auditLogs = [];
      renderAuditLog();
      status("Access audit log cleared successfully.", "success");
    } catch (e) {
      status("Failed to clear the audit log: " + String(e), "error");
    } finally {
      setBusy(false);
    }
  }
  async function pickFile(directory) {
    if (state.busy) return;
    setBusy(true);
    try {
      const selected = await invoke("pick_permanent_access_path",{directory});
      if (typeof selected === "string" && selected.length > 0 && selected.length <= 2048) {
        $("access-file-path").value = selected;
        $("access-file-recursive").checked = directory;
        status("Path selected and confirmed natively: " + selected);
      }
    } catch (error) {
      status("File picker failed: " + String(error), "error");
    } finally {
      setBusy(false);
    }
  }
  function viewChanged() {
    state.view = $("access-kind")?.value === "file" ? "file" : "desktop";
    $("access-desktop-controls").hidden = state.view !== "desktop";
    $("access-file-controls").hidden = state.view !== "file";
    if (state.view === "file") {
      status("File rules apply only to file operations managed by SuperAgent Core. Other applications are not sandboxed.", "warning");
    } else {
      status("Configure native desktop access with no time limit. Revocation is available at any time.");
    }
    updateSelection();
  }
  function setRequestSubTab(subTab) {
    state.requestSubTab = ["all", "incoming", "rules", "desktop"].includes(subTab) ? subTab : "all";
    for (const [id, val] of [
      ["access-req-subtab-all", "all"],
      ["access-req-subtab-incoming", "incoming"],
      ["access-req-subtab-rules", "rules"],
      ["access-req-subtab-desktop", "desktop"],
    ]) {
      const btn = $(id);
      if (btn) btn.className = "access-filter-btn" + (state.requestSubTab === val ? " active" : "");
    }
    const grid = $("access-req-center-grid");
    const incomingCard = $("access-req-center-incoming-card");
    const rulesCard = $("access-req-center-rules-card");
    const desktopCard = $("access-req-center-desktop-card");
    const projectHistoryCard = $("access-req-center-project-history-card");
    const ruleHistoryCard = $("access-req-center-rules-history-card");
    const desktopHistoryCard = $("access-req-center-desktop-history-card");
    if (incomingCard) incomingCard.hidden = state.requestSubTab === "rules" || state.requestSubTab === "desktop";
    if (rulesCard) rulesCard.hidden = state.requestSubTab === "incoming" || state.requestSubTab === "desktop";
    if (desktopCard) desktopCard.hidden = state.requestSubTab === "incoming" || state.requestSubTab === "rules";
    if (projectHistoryCard) projectHistoryCard.hidden = state.requestSubTab !== "incoming";
    if (ruleHistoryCard) ruleHistoryCard.hidden = state.requestSubTab !== "rules";
    if (desktopHistoryCard) desktopHistoryCard.hidden = state.requestSubTab !== "desktop";
    if (grid) {
      grid.className = "access-req-center-grid" + (state.requestSubTab !== "all" ? " is-single" : "");
    }
  }
  function setActiveTab(tabName) {
    state.activeTab = tabName;
    const tabRequests = $("access-nav-tab-requests");
    const tabRegister = $("access-nav-tab-register");
    const tabRules = $("access-nav-tab-rules");
    const tabAudit = $("access-nav-tab-audit");
    const tabMcp = $("access-nav-tab-mcp");
    const tabConnections = $("access-nav-tab-connections");
    const paneRequests = $("access-pane-requests");
    const paneRegister = $("access-pane-register");
    const paneRules = $("access-pane-rules");
    const paneAudit = $("access-pane-audit");
    const paneMcp = $("access-pane-mcp");
    const paneConnections = $("access-pane-connections");

    if (tabRequests) {
      const active = tabName === "requests";
      tabRequests.className = "access-nav-tab" + (active ? " active" : "");
      tabRequests.setAttribute("aria-selected", active ? "true" : "false");
      tabRequests.tabIndex = active ? 0 : -1;
    }
    if (tabRegister) {
      const active = tabName === "register";
      tabRegister.className = "access-nav-tab" + (active ? " active" : "");
      tabRegister.setAttribute("aria-selected", active ? "true" : "false");
      tabRegister.tabIndex = active ? 0 : -1;
    }
    if (tabRules) {
      const active = tabName === "rules";
      tabRules.className = "access-nav-tab" + (active ? " active" : "");
      tabRules.setAttribute("aria-selected", active ? "true" : "false");
      tabRules.tabIndex = active ? 0 : -1;
    }
    if (tabAudit) {
      const active = tabName === "audit";
      tabAudit.className = "access-nav-tab" + (active ? " active" : "");
      tabAudit.setAttribute("aria-selected", active ? "true" : "false");
      tabAudit.tabIndex = active ? 0 : -1;
    }

    if (tabMcp) {
      const active = (tabName === "mcp");
      tabMcp.className = "access-nav-tab" + (active ? " active" : "");
      tabMcp.setAttribute("aria-selected", active ? "true" : "false");
      tabMcp.tabIndex = active ? 0 : -1;
    }

    if (tabConnections) {
      const active = tabName === "connections";
      tabConnections.className = "access-nav-tab" + (active ? " active" : "");
      tabConnections.setAttribute("aria-selected", active ? "true" : "false");
      tabConnections.tabIndex = active ? 0 : -1;
    }
    if (paneRequests) {
      paneRequests.hidden = tabName !== "requests";
      if (tabName === "requests") {
        void refreshMcpRequests();
        void refreshPendingRuleRequests();
      }
    }
    if (paneConnections) {
      paneConnections.hidden = tabName !== "connections";
      if (tabName === "connections") void refreshMcpRequests();
    }
    if (paneRegister) paneRegister.hidden = (tabName !== "register");
    if (paneRules) paneRules.hidden = (tabName !== "rules");
    if (paneAudit) paneAudit.hidden = (tabName !== "audit");
    if (paneMcp) {
      paneMcp.hidden = (tabName !== "mcp");
      if (tabName === "mcp") void refreshMcpRequests();
    }
  }
  function updateTabFromHash() {
    const hash = typeof location !== "undefined" ? location.hash || "" : "";
    if (hash.includes(":requests")) {
      setActiveTab("requests");
    } else if (hash.includes(":audit")) {
      setActiveTab("audit");
    } else if (hash.includes(":rules")) {
      setActiveTab("rules");
    } else if (hash.includes(":connections") || hash.includes(":connection")) {
      setActiveTab("connections");
    } else if (hash.includes(":mcp") || hash.includes(":projects")) {
      setActiveTab("mcp");
    } else if (hash.includes(":register")) {
      setActiveTab("register");
    }
  }
  function showInitialSetupReminder() {
    if (!document.body?.appendChild || (state.registry?.rules || []).length > 0 ||
        $("access-initial-setup-reminder")) return;
    const reminder = make("section", "access-setup-reminder");
    reminder.id = "access-initial-setup-reminder";
    reminder.setAttribute("aria-label", "SuperAgent first-run access registration");
    const message = make("div");
    message.append(make("strong", "", "Set up SuperAgent application permissions"),
      make("p", "", "No applications are allowed yet. Register a trusted application once with no time limit."));
    const controls = make("div", "access-reminder-controls");
    controls.append(action("Open Access Manager", "access-submit", () => {
      if (typeof location !== "undefined") location.hash = "#security";
      reminder.remove();
    }), action("Later", "access-revoke", () => reminder.remove()));
    reminder.append(message, controls);
    document.body.appendChild(reminder);
  }

  function buildMcpConnectionsPane() {
    const pane = make("section", "access-pane access-mcp-section");
    pane.id = "access-pane-connections";
    pane.setAttribute("role", "tabpanel");
    pane.setAttribute("aria-labelledby", "access-nav-tab-connections");
    pane.hidden = true;

    const introduction = make("div", "access-editor access-mcp-intro");
    const introHead = make("div", "access-mcp-intro-head");
    const introCopy = make("div", "access-mcp-intro-copy");
    introCopy.append(
      make("h3", "", "MCP Connections"),
      make("p", "access-mcp-description",
        "MCP Connections is only for authorizing and monitoring OAuth connections. Read, Write, Execute, Git, and other operation capabilities are managed in Project Access. YOLO mode does not add permissions.")
    );
    const introRefresh = action("Reload", "access-audit-refresh",
      () => void refreshMcpRequests({ queueIfBusy: true }));
    introRefresh.id = "access-mcp-connections-refresh";
    introHead.append(introCopy, introRefresh);
    introduction.append(introHead);

    const notice = make("div", "access-mcp-load-error");
    notice.id = "access-mcp-connection-load-error";
    notice.setAttribute("role", "alert");
    notice.hidden = true;

    const oauthCard = make("section", "access-stored access-mcp-card");
    oauthCard.append(
      make("h3", "", "MCP Connection Requests"),
      make("p", "access-hint",
        "New connection approval goes through the MCP owner OAuth flow. Authorizing a connection does not grant the right to run tools. To configure operations, open Project Access and select an identity, project, and capability."),
    );
    const connectionLoad = action("Load", "access-audit-refresh",
      () => void refreshMcpRequests({ queueIfBusy: true }));
    connectionLoad.id = "access-mcp-connection-pending-load";
    connectionLoad.title = "Reload MCP connection sessions";
    oauthCard.append(connectionLoad);
    const workspaceGrid = make("div", "access-mcp-grid access-mcp-grid-workspace");
    workspaceGrid.append(oauthCard);

    const connectedCard = make("section", "access-stored access-mcp-card");
    const connectedHead = make("div", "access-stored-head");
    connectedHead.append(
      make("h3", "", "Connected MCP Sessions"),
      make("span", "access-count", "Checking…"),
    );
    connectedHead.lastChild.id = "access-mcp-live-summary";
    connectedCard.append(connectedHead,
      make("p", "access-hint",
        "Sessions come from the verified MCP owner. Client names are client claims, not identities automatically entitled to permission."));
    const connectedList = make("div", "access-mcp-identities access-mcp-scroll-list");
    connectedList.id = "access-mcp-live-list";
    connectedCard.append(connectedList);

    const registeredCard = make("section", "access-stored access-mcp-card");
    const registeredHead = make("div", "access-stored-head");
    registeredHead.append(
      make("h3", "", "Recorded MCP Connections"),
      make("span", "access-count", "Checking…"),
    );
    registeredHead.lastChild.id = "access-mcp-registered-summary";
    const registeredList = make("div", "access-mcp-identities access-mcp-scroll-list");
    registeredList.id = "access-mcp-registered-list";
    registeredCard.append(registeredHead,
      make("p", "access-hint",
        "Grouped by authenticated credential identity, not by MCP URL. Recorded means a credential identity that has been observed, not an operation permission. Operation capabilities are granted only through Project Access."),
      registeredList);

    const telemetryGrid = make("div", "access-mcp-grid access-mcp-grid-equal");
    telemetryGrid.append(connectedCard, registeredCard);

    const identityCard = make("section", "access-stored access-mcp-card");
    const identityHead = make("div", "access-stored-head");
    const identityRefresh = action("Reload", "access-audit-refresh",
      () => void refreshMcpRequests({ queueIfBusy: true }));
    identityRefresh.id = "access-mcp-identity-refresh";
    identityHead.append(make("h3", "", "Verified MCP Identities"), identityRefresh);
    identityCard.append(identityHead);
    identityCard.append(make("p", "access-hint",
      "Shows identities detected by Core or from recent access requests; not all of them are online."));
    const identities = make("div", "access-mcp-identities access-mcp-scroll-list");
    identities.id = "access-mcp-identity-list";
    identityCard.append(identities);

    const secondaryGrid = make("div", "access-mcp-grid access-mcp-grid-secondary");
    secondaryGrid.append(identityCard);

    const discoveryCard = make("section", "access-stored access-mcp-card");
    discoveryCard.id = "access-desktop-discovery-policy";
    const discoveryHead = make("div", "access-mcp-intro-head");
    discoveryHead.append(make("h3", "", "Read-only Desktop UI Discovery"));
    const discoveryBody = make("div", "access-mcp-intro-copy");
    discoveryBody.append(make("p", "",
      "MCP tools may read the window list, titles, and snapshots from already approved windows " +
      "without project Execute approval. Disabled by default. Input, application launch, and shutdown " +
      "still require operator approval."));
    const discoveryToggle = make("label", "access-check");
    const discoveryInput = make("input");
    discoveryInput.id = "access-desktop-discovery-toggle";
    discoveryInput.type = "checkbox";
    discoveryInput.checked = false;
    discoveryToggle.append(discoveryInput, make("span", "",
      "Allow read-only discovery without project approval"));
    const discoveryState = make("span", "access-muted", "Loading policy...");
    const describeDiscoveryPolicy = (requiresDangerous) => requiresDangerous
      ? "Disabled: read-only discovery still requires project approval."
      : "Enabled: read-only discovery is allowed without project approval.";
    // Mount the control: it was previously built but never attached, leaving the
    // operator unable to change the read-only discovery policy from the Tray.
    discoveryBody.append(discoveryToggle, discoveryState);
    if (typeof invoke === "function") {
      discoveryInput.disabled = true;
      discoveryInput.addEventListener("change", () => {
        const requiresDangerous = discoveryInput.checked !== true;
        void (async () => {
          try {
            const saved = await invoke("set_desktop_ui_discovery_policy", {
              discoveryRequiresDangerousTool: requiresDangerous,
            });
            discoveryInput.checked = saved === false;
            discoveryState.textContent = describeDiscoveryPolicy(saved !== false);
            status("Desktop UI discovery policy saved.", "success");
            // The native host records this policy change in the access audit
            // trail; refresh so the Audit Host tab shows it immediately.
            void refreshAuditLog();
          } catch {
            discoveryInput.checked = !requiresDangerous;
            discoveryState.textContent = "Failed to save the policy; the previous setting is kept.";
            status("Failed to save the Desktop UI discovery policy.", "error");
          }
        })();
      });
      void (async () => {
        try {
          const requiresDangerous = await invoke("get_desktop_ui_discovery_policy");
          discoveryInput.checked = requiresDangerous === false;
          discoveryState.textContent = describeDiscoveryPolicy(requiresDangerous !== false);
        } catch {
          discoveryState.textContent = "Policy could not be read; the strict default applies.";
        } finally {
          discoveryInput.disabled = false;
        }
      })();
    } else {
      discoveryInput.disabled = true;
      discoveryState.textContent = "The policy can only be changed from the Tray.";
    }
    discoveryCard.append(discoveryHead, discoveryBody);
    pane.append(introduction, notice, workspaceGrid, telemetryGrid, secondaryGrid, discoveryCard);
    return pane;
  }

  function buildMcpPane() {
    const pane = make("div", "access-pane");
    pane.id = "access-pane-mcp";
    pane.className += " access-mcp-section";
    pane.setAttribute("role", "tabpanel");
    pane.setAttribute("aria-labelledby", "access-nav-tab-mcp");
    pane.hidden = true;

    const banner = make("div", "access-editor access-mcp-intro");
    const bannerHead = make("div", "access-mcp-intro-head");
    const bannerCopy = make("div", "access-mcp-intro-copy");
    const bannerTitle = make("h3", "", "Project Access");
    const bannerDesc = make("p", "access-mcp-description", "Configure capabilities per MCP identity and registered project: Read, Write, Execute, Git, Worktree, Planning, and Workspace Chain. Authorizing an OAuth connection alone does not grant operation permission; host application and file rules still apply.");
    bannerCopy.append(bannerTitle, bannerDesc);
    const bannerRefresh = action("Reload", "access-audit-refresh",
      () => void refreshMcpRequests({ queueIfBusy: true }));
    bannerRefresh.id = "access-mcp-projects-refresh";
    bannerHead.append(bannerCopy, bannerRefresh);
    banner.append(bannerHead);
    const hostBoundary = make("div", "access-mcp-grant-form");
    hostBoundary.id = "access-project-host-boundary";
    hostBoundary.append(
      make("strong", "", "Second layer: Active Rules (Applications & Files)"),
      make("p", "access-hint",
        "Project Access allows operations within the project scope according to the granted capability. Active Rules act as a second protection layer that determines which applications and files/folders (including outside the project) are allowed or blocked."),
    );
    const projectHostCount = make("p", "access-hint", "Checking host file/folder rules…");
    projectHostCount.id = "access-project-host-file-rule-count";
    const projectHostActions = make("div", "access-mcp-pending-controls");
    const configureHostFiles = action("Configure Host File Boundaries", "access-audit-refresh", () => {
      const kind = $("access-kind");
      if (kind) kind.value = "file";
      setActiveTab("register");
      viewChanged();
    });
    configureHostFiles.id = "access-project-open-file-editor";
    const inspectHostFiles = action("View Active File Rules", "access-audit-refresh", () => {
      setRuleFilter("file");
      setActiveTab("rules");
    });
    inspectHostFiles.id = "access-project-open-file-rules";
    projectHostActions.append(configureHostFiles, inspectHostFiles);
    hostBoundary.append(projectHostCount, projectHostActions);
    banner.append(hostBoundary);

    const loadError = make("div", "access-mcp-load-error");
    loadError.id = "access-mcp-project-load-error";
    loadError.setAttribute("role", "alert");
    loadError.hidden = true;

    // Registration adds project metadata only; each MCP identity still needs
    // a separate, attended Security Approval decision for capabilities.
    const projectSection = make("section", "access-stored access-project-registry access-mcp-card");
    const projectHead = make("div", "access-project-head");
    const projectTitle = make("div");
    projectTitle.append(make("h3", "", "Registered Projects"),
      make("p", "access-hint", "Register a local folder, SSH target, or Workspace Chain. Each agent's permissions stay separate."));
    const projectForm = make("div", "access-project-form");
    projectForm.id = "access-project-form";
    projectForm.hidden = true;
    let editingProject = null;
    const toggleProject = action("+ Add Project", "access-submit access-project-add", () => {
      if (editingProject) resetProjectEditor();
      projectForm.hidden = !projectForm.hidden;
      toggleProject.textContent = projectForm.hidden ? "+ Add Project" : "Close Form";
      toggleProject.setAttribute("aria-expanded", String(!projectForm.hidden));
    });
    toggleProject.id = "access-project-add";
    toggleProject.setAttribute("aria-expanded", "false");
    toggleProject.setAttribute("aria-controls", "access-project-form");
    projectHead.append(projectTitle, toggleProject);

    const projectName = make("input", "access-search");
    projectName.id = "access-project-name"; projectName.maxLength = 120;
    projectName.placeholder = "Example: Tryout Online";
    const projectId = make("input", "access-search");
    projectId.id = "access-project-id"; projectId.maxLength = 63;
    projectId.placeholder = "Optional, derived from the name";
    const projectType = select("access-project-type", [["local", "Local Folder"], ["ssh", "SSH"], ["chain", "Workspace Chain"]]);
    const projectLocal = make("div", "access-project-target");
    projectLocal.id = "access-project-local";
    const projectPath = make("input", "access-search");
    projectPath.id = "access-project-root"; projectPath.readOnly = true;
    projectPath.placeholder = "Select a project folder...";
    const chooseFolder = action("Select Folder", "access-revoke access-project-folder", async () => {
      chooseFolder.disabled = true;
      try {
        const chosen = await invoke("pick_permanent_access_path", { directory: true });
        if (typeof chosen === "string" && chosen.trim()) projectPath.value = chosen;
      } catch (error) { status("Could not select a folder: " + String(error?.message || error), "error"); }
      finally { chooseFolder.disabled = false; }
    });
    chooseFolder.id = "access-project-browse";
    projectLocal.append(projectPath, chooseFolder);
    const projectRemote = make("div");
    projectRemote.id = "access-project-remote"; projectRemote.hidden = true;
    const projectTarget = make("input", "access-search");
    projectTarget.id = "access-project-target"; projectTarget.maxLength = 2048;
    projectTarget.placeholder = "ssh://user@host/absolute/path";
    projectRemote.append(field("SSH / Workspace Chain", projectTarget,
      "SSH: ssh://user@host/path (no password) · Chain: chain:existing-chain-id."));
    projectType.addEventListener("change", () => {
      projectLocal.hidden = projectType.value !== "local";
      projectRemote.hidden = projectType.value === "local";
      projectTarget.placeholder = projectType.value === "chain"
        ? "chain:existing-chain-id" : "ssh://user@host/absolute/path";
    });
    const projectDesc = make("input", "access-search");
    projectDesc.id = "access-project-description"; projectDesc.maxLength = 500;
    projectDesc.placeholder = "Optional";
    const resetProjectEditor = () => {
      editingProject = null;
      projectName.value = ""; projectId.value = ""; projectDesc.value = "";
      projectPath.value = ""; projectTarget.value = "";
      projectId.readOnly = false; projectType.disabled = false; projectType.value = "local";
      projectLocal.hidden = false; projectRemote.hidden = true;
      projectSubmit.textContent = "Register Project";
      toggleProject.textContent = "+ Add Project";
      toggleProject.setAttribute("aria-expanded", "false");
    };
    const projectSubmit = action("Register Project", "access-submit access-project-save", async () => {
      const name = projectName.value.trim();
      const id = projectId.value.trim();
      const description = projectDesc.value.trim();
      const type = projectType.value;
      const target = type === "local" ? projectPath.value.trim() : projectTarget.value.trim();
      if (!name || name.length > 120 || !target || !["local", "ssh", "chain"].includes(type) ||
          (id && !/^[a-z0-9][a-z0-9-]{0,62}$/.test(id)) ||
          (type === "chain" && !/^chain:[a-z0-9][a-z0-9-]{0,62}$/.test(target))) {
        status("Complete the name and target; Project ID may only contain lowercase letters, digits, or hyphens.", "warning");
        return;
      }
      projectSubmit.disabled = true;
      try {
        const actionName = editingProject ? "update_project" : "register_project";
        const payload = editingProject
          ? { projectId: editingProject.projectId, expectedUpdatedAt: editingProject.updatedAt,
              name, description, ...(type === "local" ? { root: target } : { target }) }
          : { name, type, ...(id ? { id } : {}),
              ...(description ? { description } : {}),
              ...(type === "local" ? { root: target } : { target }) };
        const response = await invoke("mcp_project_access_action",
          { action: actionName, payload });
        if (!response?.success || response.capabilitiesGranted !== false ||
            !response.project?.projectId) {
          throw Error(response?.error || "Core has not confirmed registration without MCP permission.");
        }
        const message = editingProject ? " updated." : " registered.";
        resetProjectEditor();
        projectForm.hidden = true;
        status("Project " + response.project.projectId + message +
          " MCP permissions are still managed separately.", "success");
        await refreshMcpRequests({ queueIfBusy: true });
        const selectProject = $("access-mcp-proj-select");
        if (selectProject?.children && Array.from(selectProject.children)
            .some(item => item.value === response.project.projectId)) {
          selectProject.value = response.project.projectId;
        }
      } catch (error) {
        const message = String(error?.message || error);
        const friendly = {
          PROJECT_DUPLICATE_ID: "Project ID is already in use. Choose a different ID.",
          PROJECT_DUPLICATE_ROOT: "The folder is already registered as another project.",
          PROJECT_CHAIN_NOT_FOUND: "Workspace Chain is not registered yet.",
          PROJECT_STALE_REVISION: "The project has changed. Reload before saving.",
          PROJECT_NOT_FOUND: "Project not found. Reload.",
          PROJECT_INVALID_ROOT: "The project folder is invalid or has moved.",
        };
        const code = Object.keys(friendly).find(key => message.includes(key));
        status("Failed to save the project: " + (code ? friendly[code] : message), "error");
      } finally {
        projectSubmit.disabled = false;
      }
    });
    projectSubmit.id = "access-project-save";
    projectForm.append(
      field("Project name", projectName),
      field("Project ID", projectId, "Stable ID used by MCP agents to select the project."),
      field("Project type", projectType),
      projectLocal, projectRemote,
      field("Description", projectDesc),
      make("p", "access-hint", "Registration does not grant permission to agents. After it succeeds, select an identity and capabilities below."),
      projectSubmit
    );
    const projectSearch = make("input", "access-search access-project-search");
    projectSearch.id = "access-project-search"; projectSearch.type = "search";
    projectSearch.placeholder = "Search project name, ID, or location...";
    projectSearch.addEventListener("input", () => renderProjectInventory());
    const projectList = make("div", "access-project-list access-mcp-scroll-list");
    projectList.id = "access-project-list";
    projectSection.append(projectHead, projectForm, projectSearch, projectList);
    // Only native Core mutations are permitted; this callback alters editor
    // state but never writes a project or grants a capability.
    window.__superagentEditProject = project => { editingProject = project; };

    // Section 2: Direct Grant Form
    const grantSection = make("section", "access-editor access-mcp-card");
    const grantTitle = make("h3", "", "Grant Project Access to MCP Agent");
    const grantDesc = make("p", "access-hint", "By default there is no access beyond what is granted. Project Access allows full access within the project scope according to the selected capability; Active Rules act as a second protection layer that determines which applications and files/folders (including outside the project) can be accessed.");

    const grantForm = make("div", "access-mcp-grant-form");
    grantForm.id = "access-mcp-direct-grant-form";

    const identField = field("MCP Identity", select("access-mcp-ident-select", [["", "Loading verified identities..."]]), "Verified identities or from recent requests; not all are online.");
    const projField = field("Registered & Active Projects", select("access-mcp-proj-select", [["", "Loading project list..."]]), "Excludes projects that are not registered or have been disabled.");

    const capsWrap = make("div", "access-field");
    const capsLabel = make("span", "access-field-title", "Capabilities");
    const capsGrid = make("div", "access-mcp-capabilities");

    capsGrid.append(
      checkbox("access-cap-read", "Read", true),
      checkbox("access-cap-write", "Write (Edit)", false),
      checkbox("access-cap-execute", "Execute (Terminal)", false),
      checkbox("access-cap-git", "Git", false),
      checkbox("access-cap-worktree", "Worktree", false),
      checkbox("access-cap-planning", "Planning", false),
      checkbox("access-cap-chain", "Workspace Chain", false)
    );
    capsWrap.append(capsLabel, capsGrid);

    const grantBtn = action("Review Project Permission", "access-submit access-mcp-primary", async () => {
      const identHandle = $("access-mcp-ident-select")?.value;
      const projId = $("access-mcp-proj-select")?.value;
      if (!identHandle || !projId) {
        status("Select an agent and a target project first.", "warn");
        return;
      }
      const caps = [];
      if ($("access-cap-read")?.checked) caps.push("read");
      if ($("access-cap-write")?.checked) caps.push("write");
      if ($("access-cap-execute")?.checked) caps.push("execute");
      if ($("access-cap-git")?.checked) caps.push("git");
      if ($("access-cap-worktree")?.checked) caps.push("worktree");
      if ($("access-cap-planning")?.checked) caps.push("planning");
      if ($("access-cap-chain")?.checked) caps.push("chain");
      if (caps.length === 0) {
        status("Select at least one capability.", "warn");
        return;
      }
      // Human confirmation happens via Access Manager click and Rust main-window focus guard.
      try {
        status("Granting project access...", "info");
        const data = await invoke("mcp_project_access_action", {
          action: "direct_grant",
          payload: { identityHandle: identHandle, projectId: projId, capabilities: caps },
        });
        if (data.success) {
          status("Project permission for '" + projId + "' granted successfully.", "success");
          void refreshMcpRequests();
        } else {
          status("Failed: " + (data.error || "Failed to grant permission"), "error");
        }
      } catch (err) {
        status("Error: " + err.message, "error");
      }
    });

    grantBtn.id = "access-mcp-project-grant";
    const toolChoiceNote = make("p", "access-hint", "Select a tool in the MCP Tool Inventory to prepare the required capability, then confirm directly in Access Manager. No permission is granted automatically.");
    toolChoiceNote.id = "access-mcp-tool-selection-note";
    grantForm.append(identField, projField, capsWrap, toolChoiceNote, grantBtn);
    $("access-mcp-ident-select")?.addEventListener("change", () => void refreshMcpToolCatalog());
    $("access-mcp-proj-select")?.addEventListener("change", () => void refreshMcpToolCatalog());
    grantSection.append(grantTitle, grantDesc, grantForm);

    const workspaceGrid = make("div", "access-mcp-grid access-mcp-grid-workspace");
    workspaceGrid.append(projectSection, grantSection);
    const toolsSection = make("section", "access-stored access-mcp-card access-mcp-tools-card");
    toolsSection.id = "access-mcp-tool-catalog";
    const toolsHead = make("div", "access-stored-head");
    const toolsTitle = make("div");
    toolsTitle.append(make("h3", "", "MCP Tool Inventory"),
      make("p", "access-hint", "All active tools, classification, OAuth/project requirements, and host file certification. Status is diagnostic only, not proof that a tool can execute."));
    const toolCount = make("span", "access-count", "Not loaded");
    toolCount.id = "access-mcp-tool-count";
    const toolRefresh = action("Reload", "access-audit-refresh", () => void refreshMcpToolCatalog());
    toolRefresh.id = "access-mcp-tool-refresh";
    toolsHead.append(toolsTitle, toolCount, toolRefresh);
    const toolFilters = make("div", "access-mcp-tool-filters");
    const toolSearch = make("input", "access-search");
    toolSearch.type = "search";
    toolSearch.id = "access-mcp-tool-search";
    toolSearch.placeholder = "Search tools, descriptions, capabilities…";
    toolSearch.setAttribute("aria-label", "Search MCP tools");
    toolSearch.addEventListener("input", () => {
      toolState.query = toolSearch.value.trim().toLowerCase();
      toolState.shown = 25; renderMcpToolCatalog();
    });
    const toolFilter = select("access-mcp-tool-filter", [
      ["all", "All tools"], ["host_uncertified", "Blocked by host policy"],
      ["missing", "Project grant missing"], ["granted", "Project grant recorded"],
      ["action_dependent", "Requires operation parameters"], ["file_rules_required", "Requires file rules"],
      ["dangerous", "Risky operation"], ["read_only", "Read-only"],
    ]);
    toolFilter.setAttribute("aria-label", "Filter MCP tool status");
    toolFilter.addEventListener("change", () => {
      toolState.filter = toolFilter.value;
      toolState.shown = 25; renderMcpToolCatalog();
    });
    toolFilters.append(toolSearch, toolFilter);
    const toolSummary = make("p", "access-summary", "Loading inventory from Core…");
    toolSummary.id = "access-mcp-tool-summary";
    toolSummary.setAttribute("role", "status");
    const matrixInspector = make("div", "access-mcp-matrix-inspector");
    matrixInspector.id = "access-mcp-matrix-inspector";
    matrixInspector.hidden = true;
    const toolList = make("div", "access-mcp-tool-list");
    toolList.id = "access-mcp-tool-list";
    const toolMore = action("Show 25 more", "access-audit-refresh", () => {
      toolState.shown += 25; renderMcpToolCatalog();
    });
    toolMore.id = "access-mcp-tool-more";
    toolMore.hidden = true;
    toolsSection.append(toolsHead, toolFilters, toolSummary, matrixInspector, toolList, toolMore);

    const legacySection = make("section", "access-stored access-mcp-card");
    legacySection.id = "access-mcp-legacy-requests";
    legacySection.hidden = true;
    legacySection.append(make("h3", "", "Legacy connection permission requests"),
      make("p", "access-hint", "Execute requests for the virtual mcp-connection project are no longer valid. Legacy requests may be denied through native review, but must not be approved or migrated automatically."));
    const legacyList = make("div", "access-mcp-list");
    legacyList.id = "access-mcp-legacy-list";
    legacySection.append(legacyList);

    pane.append(banner, loadError, workspaceGrid, projectSection, toolsSection, legacySection);
    return pane;
  }

  const mcpCache = { requests: null, identities: null, projects: null, inventory: null, live: null, tools: null, refreshing: null, refreshQueued: false };
  const toolState = { query: "", filter: "all", shown: 25, requestSeq: 0 };
  const mcpNotificationFocus = { id: null, didFocus: false };

  function toolGrantMessage(tool) {
    if (tool.approvalKind === "operator_admin")
      return "Operator action: requires OAuth admin and native approval; not available through a regular project grant.";
    if (tool.approvalKind === "target_dependent")
      return "Gateway: capability and host limits follow the target tool/parameters, not a general gateway permission.";
    if (tool.approvalKind === "request_only")
      return "Submits a request only; granting permission still requires an operator decision.";
    if (tool.approvalKind === "read_only")
      return "No project grant is required for this metadata; OAuth and host limits still apply.";
    const messages = {
      granted: "Project access is active for the project scope according to capability; Active Rules still apply when targeting applications/files outside the project.",
      missing: "Project access has not been granted to the selected identity (default deny).",
      choose_identity_project: "Select an MCP identity and project to inspect Project Access.",
      identity_unavailable: "Identity not found or verified; reconnect MCP.",
      project_unavailable: "The project is unavailable, disabled, or not a matching local target.",
      policy_unavailable: "The project permission registry could not be checked; failing closed.",
      action_dependent: "Capability varies by action; select an action before reviewing Project Access.",
    };
    return messages[tool.grantState] || "Project permission and Active Rules are checked at execution time.";
  }

  function inspectToolMatrix(tool) {
    const inspector = $("access-mcp-matrix-inspector");
    if (!inspector) return;
    inspector.replaceChildren();
    inspector.hidden = false;

    const head = make("div", "access-mcp-matrix-head");
    head.append(
      make("strong", "", "Matrix & Preflight: " + tool.name),
      make("span", "access-mcp-tool-badge " + (tool.risk === "dangerous" ? "is-risky" : ""), tool.risk === "dangerous" ? "Risky" : "Read-only")
    );

    const closeBtn = action("Close", "access-audit-refresh", () => {
      inspector.hidden = true;
      inspector.replaceChildren();
    });
    closeBtn.id = "access-mcp-matrix-close";
    head.append(closeBtn);

    const grid = make("div", "access-mcp-matrix-grid");
    const addField = (label, val, isFlag, isWarn) => {
      const field = make("div", "access-mcp-matrix-field");
      field.append(make("span", "access-mcp-matrix-label", label));
      field.append(make("span", "access-mcp-matrix-val" + (isWarn ? " is-blocked" : isFlag ? " is-ready" : ""), String(val)));
      grid.append(field);
    };

    addField("OAuth Scopes", Array.isArray(tool.oauthScopesRequired) ? tool.oauthScopesRequired.join(", ") : "mcp:tools");
    addField("Project Capability", tool.capability || (tool.capabilitiesByAction ? "action-dependent" : "none"));
    addField("Host Requirement", tool.hostRequirement || "none");
    addField("Host Readiness", tool.hostReadiness || "unknown", false, tool.hostBlocked);
    addField("Staging Ingress", tool.name.includes("chrome") || tool.name.includes("upload") ? "Certified Ingress (0o700)" : "Standard Execution");
    addField("Preflight Baseline", tool.hostBlocked ? "host_policy_blocked" : tool.grantState === "missing" ? "project_grant_missing" : "ready", tool.grantState === "granted" && !tool.hostBlocked, tool.hostBlocked);

    inspector.append(head, grid);
    inspector.scrollIntoView?.({ behavior: "smooth", block: "nearest" });
    status("Matrix & Preflight inspection opened for " + tool.name, "info");
  }

  function reviewToolCapability(tool, capability) {
    const identity = $("access-mcp-ident-select")?.value;
    const project = $("access-mcp-proj-select")?.value;
    if (!identity || !project) {
      status("Select an MCP Identity and a Registered & Active Project before reviewing tool permission.", "warning");
      (!identity ? $("access-mcp-ident-select") : $("access-mcp-proj-select"))?.focus?.();
      return;
    }
    const known = ["read","write","execute","git","worktree","planning","chain"];
    if (!known.includes(capability)) {
      status("The tool has no fixed capability. Select the appropriate operation to inspect.", "warning");
      return;
    }
    for (const cap of known) {
      const control = $("access-cap-" + cap);
      if (control) control.checked = cap === capability;
    }
    const note = $("access-mcp-tool-selection-note");
    if (note) note.textContent = "Preview only: " + tool.name + " requires " + capability +
      " on project " + project + ". Review the risk and host limits before selecting Review Project Permission. No automatic grant.";
    $("access-mcp-direct-grant-form")?.scrollIntoView?.({ behavior: "smooth", block: "center" });
    status("Capability " + capability + " selected for " + tool.name + ". No permission has been granted yet.", "info");
  }

  function renderMcpToolCatalog() {
    const list = $("access-mcp-tool-list");
    if (!list) return;
    list.replaceChildren();
    const data = mcpCache.tools;
    const count = $("access-mcp-tool-count");
    const summary = $("access-mcp-tool-summary");
    const more = $("access-mcp-tool-more");
    if (!data || !Array.isArray(data.tools)) {
      if (count) count.textContent = "Unavailable";
      if (summary) summary.textContent = "Core inventory is not available yet. Check the connection, then select Reload.";
      if (more) more.hidden = true;
      list.append(make("p", "access-empty", "Data is not verified yet; tool status is not shown from a stale cache."));
      return;
    }
    const query = toolState.query;
    const filtered = data.tools.filter(tool => {
      if (query && ![tool.name,tool.description,tool.capability,tool.hostReadiness]
          .some(value => String(value || "").toLowerCase().includes(query))) return false;
      switch (toolState.filter) {
        case "host_uncertified": return tool.hostBlocked;
        case "missing": return tool.grantState === "missing" || Object.values(tool.actionGrantStates || {}).includes("missing");
        case "granted": return tool.grantState === "granted" || Object.values(tool.actionGrantStates || {}).includes("granted");
        case "action_dependent": return tool.operationStatus === "check_action_arguments" || Boolean(tool.capabilitiesByAction);
        case "file_rules_required": return tool.operationStatus === "file_rules_required";
        case "dangerous": return tool.risk === "dangerous";
        case "read_only": return tool.risk === "safe";
        default: return true;
      }
    });
    if (count) count.textContent = data.active + " active · " + data.disabled + " inactive";
    if (summary) summary.textContent = filtered.length + " of " + data.active +
      " tools · " + data.counts.hostBlocked + " blocked by host policy · " +
      data.counts.missingProjectGrant + " require a selected grant. These checks are informational, not execution permission.";
    if (more) {
      more.hidden = filtered.length <= toolState.shown;
      more.textContent = "Show " + Math.min(25, Math.max(0, filtered.length-toolState.shown)) + " more";
    }
    if (!filtered.length) {
      list.append(make("p", "access-empty", "No tools match the search and filter."));
      return;
    }
    for (const tool of filtered.slice(0, toolState.shown)) {
      const row = make("article", "access-mcp-tool-row");
      row.dataset.toolName = tool.name;
      const header = make("div", "access-mcp-tool-head");
      header.append(make("strong", "access-mcp-tool-name", tool.name));
      const flags = make("div", "access-mcp-tool-badges");
      const riskBadge = make("span", "access-mcp-tool-badge " +
        (tool.risk === "dangerous" ? "is-risky" : ""), tool.risk === "dangerous" ? "Risky" : "Read-only");
      const hostBadge = make("span", "access-mcp-tool-badge " +
        (tool.hostBlocked ? "is-blocked" : ""), String(tool.hostReadiness).replace(/_/g," "));
      flags.append(riskBadge,hostBadge);
      if (tool.capability) flags.append(make("span", "access-mcp-tool-badge", "Project: " + tool.capability));
      header.append(flags);
      const description = make("p", "access-mcp-tool-description", String(tool.description || ""));
      const grant = make("p", "access-mcp-tool-grant", toolGrantMessage(tool));
      const oauth = make("p", "access-hint", "OAuth: " +
        (Array.isArray(tool.oauthScopesRequired) ? tool.oauthScopesRequired.join(" + ") : "verification required"));
      const host = make("p", "access-hint", tool.hostBlocked
        ? "Governed by Active Rules / policy: " + tool.hostRequirement +
          " Ensure the project grant and active rules match the target scope."
        : "Active rules: " + tool.hostRequirement);
      const buttons = make("div", "access-mcp-tool-actions");
      if (tool.approvalKind === "project") {
        let actionSelect = null;
        const actionEntries = tool.capabilitiesByAction && typeof tool.capabilitiesByAction === "object"
          ? Object.entries(tool.capabilitiesByAction).filter(([, cap]) => typeof cap === "string" && cap)
          : [];
        if (actionEntries.length) {
          const isGitTool = tool.name.includes("git");
          actionSelect = select(
            "access-mcp-tool-git-action-" + tool.name,
            actionEntries.map(([act, cap]) => [
              act,
              (isGitTool ? "Git " : "") + act + " (" + cap.charAt(0).toUpperCase() + cap.slice(1) + ")",
            ])
          );
          actionSelect.setAttribute("aria-label", "Select an operation for " + tool.name);
          const showAction = () => {
            const act = actionSelect.value;
            const cap = tool.capabilitiesByAction[act];
            const st = tool.actionGrantStates?.[act] || tool.grantState;
            grant.textContent = (isGitTool ? "Git " : "Action ") + act + " requires " + cap + ". " +
              (st === "granted" ? "Project access is active within the project scope; Active Rules apply as a second protection layer." :
                st === "missing" ? "Project access for this action has not been granted (default deny)." :
                  toolGrantMessage(tool));
          };
          actionSelect.addEventListener("change", showAction);
          buttons.append(actionSelect);
          showAction();
        }
        const review = action("Review Project Permission", "access-audit-refresh", () => {
          const capability = tool.capabilitiesByAction
            ? tool.capabilitiesByAction[actionSelect?.value] : tool.capability;
          reviewToolCapability(tool, capability);
        });
        review.id = "access-mcp-tool-review-" + tool.name;
        buttons.append(review);
      }
      if (tool.hostBlocked || tool.operationStatus === "file_rules_required") {
        const isDesktopTool = tool.name === "superagent_desktop_ui" ||
          String(tool.hostRequirement || "").toLowerCase().includes("desktop");
        const inspect = action("Inspect Host Policy", "access-audit-refresh", () => {
          setRuleFilter(isDesktopTool ? "desktop" : "file");
          setActiveTab("rules");
          status("Host rules are separate from the project grant. Uncertified tools require a certification implementation; creating an Allow rule does not fix them automatically.", "warning");
        });
        inspect.id = "access-mcp-tool-host-" + tool.name;
        buttons.append(inspect);
      }
      const inspectMatrix = action("Matrix & Preflight", "access-audit-refresh", () => {
        inspectToolMatrix(tool);
      });
      inspectMatrix.id = "access-mcp-tool-matrix-" + tool.name;
      inspectMatrix.title = "Inspect the Unified Capability Matrix and Preflight status";
      buttons.append(inspectMatrix);
      row.append(header, description, grant, oauth, host, buttons);
      list.append(row);
    }
  }

  async function refreshMcpToolCatalog() {
    const seq = ++toolState.requestSeq;
    const button = $("access-mcp-tool-refresh");
    if (button) button.disabled = true;
    mcpCache.tools = null; // stale grants must never survive selection changes
    renderMcpToolCatalog();
    const identity = $("access-mcp-ident-select")?.value || "";
    const project = $("access-mcp-proj-select")?.value || "";
    try {
      const payload = {
        ...(identity ? {identityHandle:identity} : {}),
        ...(project ? {projectId:project} : {}),
      };
      const data = await invoke("mcp_project_access_action", {action:"tools",payload});
      if (seq !== toolState.requestSeq) return;
      if (!data?.success || !Array.isArray(data.tools) ||
          !Number.isSafeInteger(data.active) || data.active !== data.tools.length ||
          data.tools.length > 512 || new Set(data.tools.map(t => t.name)).size !== data.tools.length)
        throw Error("Core returned an incomplete or invalid tool catalog.");
      mcpCache.tools = data;
      renderMcpToolCatalog();
    } catch (error) {
      if (seq !== toolState.requestSeq) return;
      mcpCache.tools = null;
      renderMcpToolCatalog();
      const summary = $("access-mcp-tool-summary");
      if (summary) summary.textContent =
        "Failed to load tool inventory: " + String(error?.message || error) +
        ". No permission is granted automatically.";
    } finally {
      if (seq === toolState.requestSeq && button) button.disabled = false;
    }
  }

  function renderLegacyMcpRequests(allRequests) {
    const root = $("access-mcp-legacy-requests");
    const list = $("access-mcp-legacy-list");
    if (!root || !list) return;
    list.replaceChildren();
    const legacy = Array.isArray(allRequests)
      ? allRequests.filter(req => req.projectId === "mcp-connection" && req.status === "pending") : [];
    root.hidden = legacy.length === 0;
    for (const req of legacy) {
      const row = make("article", "access-mcp-request-card");
      row.dataset.requestId = String(req.requestId || "");
      row.append(make("strong", "", "Legacy request · " + String(req.subject || "MCP client")),
        make("p", "access-hint", "Global Execute connection permission is no longer valid. Do not migrate it to an automatic project grant."));
      const deny = action("Deny legacy request", "access-revoke", async () => {
        deny.disabled = true;
        try { await executeMcpDecision("deny", req.requestId, "Legacy request denial"); }
        finally { deny.disabled = false; }
      });
      row.append(deny);
      list.append(row);
    }
  }

  function highlightMcpNotificationRequest() {
    const id = mcpNotificationFocus.id;
    if (!id) return false;
    const mcpTarget = Array.isArray(mcpCache.requests)
      ? mcpCache.requests.find((request) => request.requestId === id)
      : null;
    const ruleTarget = Array.isArray(state.pendingRuleRequests)
      ? state.pendingRuleRequests.find((request) => request.id === id)
      : null;
    const desktopTarget = Array.isArray(state.pendingDesktopUiRequests)
      ? state.pendingDesktopUiRequests.find((request) => request.requestId === id)
      : null;
    if (!mcpTarget && !ruleTarget && !desktopTarget) return false;
    if (desktopTarget) {
      if (state.activeTab !== "requests") setActiveTab("requests");
      if (state.requestSubTab !== "desktop") setRequestSubTab("desktop");
    } else if (ruleTarget) {
      if (state.activeTab !== "requests") setActiveTab("requests");
      if (state.requestSubTab === "incoming" || state.requestSubTab === "desktop") setRequestSubTab("all");
    } else if (mcpTarget) {
      const legacyConnectionRequest = mcpTarget.projectId === "mcp-connection";
      if (legacyConnectionRequest) {
        if (state.activeTab !== "mcp") setActiveTab("mcp");
        status("Legacy connection permission requests are no longer valid. Open the legacy request denial in Project Access; create a new grant on a registered project if needed.", "warning");
      } else if (state.activeTab !== "requests" && state.activeTab !== "mcp") {
        setActiveTab("requests");
      }
    }
    for (const listId of [
      "access-req-center-incoming-list",
      "access-req-center-rules-list",
      "access-req-center-rules-history",
      "access-req-center-desktop-list",
      "access-req-center-desktop-history",
      "access-mcp-pending-list",
      "access-mcp-legacy-list",
      "access-mcp-history-list",
    ]) {
      const root = $(listId);
      if (!root) continue;
      for (const entry of root.children) {
        if (entry.dataset.requestId !== id) continue;
        entry.classList.add("access-mcp-request-highlight");
        if (!mcpNotificationFocus.didFocus) {
          entry.tabIndex = -1;
          entry.focus({ preventScroll: true });
          entry.scrollIntoView?.({ behavior: "smooth", block: "center" });
          mcpNotificationFocus.didFocus = true;
        }
      }
    }
    return mcpNotificationFocus.didFocus === true;
  }
  function setMcpLoadError(id, problems) {
    const node = $(id);
    if (!node) return;
    node.hidden = problems.length === 0;
    node.textContent = problems.length ? "Incomplete data: " + problems.join(" · ") +
      ". Check the Core connection, then select Reload. Older data (if any) has not been re-verified." : "";
  }

  function humanMcpTarget(req) {
    return req.projectId === "mcp-connection" ? "Legacy request (no longer valid)" :
      String(req.projectName || req.projectId || "Project");
  }

  function notifyMcpDecision(kind, label, requestId) {
    window.TrayFeedback?.notify?.({
      kind,
      message: kind === "success"
        ? label + " succeeded."
        : label + " failed. See details in Access Manager.",
      scope: "security",
      dedupeKey: "mcp-project-access:" + requestId + ":" + kind,
    });
  }

  async function executeMcpDecision(actionName, requestId, label, capabilities) {
    try {
      const result = await invoke("mcp_project_access_action", {
        action: actionName, payload: { requestId, ...(capabilities ? { capabilities } : {}) },
      });
      if (!result?.success) throw Error(result?.error || "Core rejected this action.");
    } catch (error) {
      status(label + " failed: " + String(error?.message || error), "error");
      notifyMcpDecision("error", label, requestId);
      return;
    }

    status(label + " succeeded.", "success");
    notifyMcpDecision("success", label, requestId);
    try {
      await refreshMcpRequests({ queueIfBusy: true });
    } catch (error) {
      status(label + " succeeded, but the request list failed to load: " +
        String(error?.message || error), "warning");
    }
  }

  function renderMcpPending(id, requests, isConnection, idPrefix = "approval") {
    const root = $(id);
    if (!root) return;
    root.replaceChildren();
    if (!Array.isArray(requests)) {
      root.append(make("p", "access-empty", "Requests could not be loaded yet. Use Reload."));
      return;
    }
    if (!requests.length) {
      root.append(make("p", "access-empty", "No " +
        (isConnection ? "connection" : "project") + " permission requests pending approval."));
      return;
    }
    for (const req of requests) {
      const card = make("article", "access-mcp-request-card");
      card.dataset.requestId = String(req.requestId || "");
      const title = make("div", "access-mcp-request-head");
      const ownerName = typeof req.ownerConnectionName === "string" &&
        req.ownerConnectionName.trim() ? req.ownerConnectionName : null;
      title.append(
        make("strong", "", ownerName || String(req.subject || "Unknown MCP identity")),
        make("span", "access-mcp-meta", String(req.mode || "") +
          " · " + (req.createdAt ? new Date(req.createdAt).toLocaleString() : "Time unavailable"))
      );
      const ownerSubtitle = ownerName
        ? make("div", "access-mcp-meta", "Name from OAuth approval · identity: " + String(req.subject || "(unknown)"))
        : null;
      const scope = make("div", "access-mcp-target", humanMcpTarget(req));
      const pathAndReason = [String(req.projectPath || ""), String(req.reason || "")].filter(Boolean).join(" · ");
      const description = pathAndReason ? make("p", "access-mcp-description", pathAndReason) : null;
      const chips = make("div", "access-mcp-capabilities");
      const selections = [];
      for (const cap of Array.isArray(req.capabilities) ? req.capabilities : []) {
        const checkLabel = checkbox(idPrefix + "-" + req.requestId + "-" + cap, String(cap), true);
        const input = checkLabel.firstChild;
        selections.push({ capability: cap, input });
        chips.append(checkLabel);
      }
      const actions = make("div", "access-mcp-actions");
      const approve = action("Review & Approve", "access-submit", async () => {
        const target = humanMcpTarget(req);
        const selected = selections.filter(item => item.input?.checked).map(item => item.capability);
        if (!selected.length) {
          status("Select at least one capability to approve.", "warning");
          return;
        }
        // Human confirmation happens via the Access Manager click and Rust main-window focus guard.
        approve.disabled = true;
        try { await executeMcpDecision("approve", req.requestId, "Approval " + target, selected); }
        finally { approve.disabled = false; }
      });
      const deny = action("Deny", "access-revoke", async () => {
        deny.disabled = true;
        try { await executeMcpDecision("deny", req.requestId, "Denial " + humanMcpTarget(req)); }
        finally { deny.disabled = false; }
      });
      actions.append(approve, deny);
      card.append(title, ...(ownerSubtitle ? [ownerSubtitle] : []), scope, ...(description ? [description] : []), chips, actions);
      root.append(card);
    }
  }

  function updateRequestCenterBadges() {
    const projectKnown = Array.isArray(mcpCache.requests);
    const rulesKnown = Array.isArray(state.pendingRuleRequests);
    const desktopKnown = Array.isArray(state.pendingDesktopUiRequests);
    const projectPending = projectKnown
      ? mcpCache.requests.filter(req => req.projectId !== "mcp-connection" && req.status === "pending")
      : [];
    const rulePending = rulesKnown
      ? state.pendingRuleRequests.filter(req => req.status === "pending")
      : [];
    const desktopPending = desktopKnown
      ? state.pendingDesktopUiRequests.filter(req => req.status === "pending")
      : [];
    const total = projectPending.length + rulePending.length + desktopPending.length;
    const allKnown = projectKnown && rulesKnown && desktopKnown;

    const badgeTotal = $("access-tab-badge-requests");
    if (badgeTotal) {
      badgeTotal.textContent = allKnown ? String(total) : "!";
      badgeTotal.className = "access-nav-tab-badge" + (!allKnown ? " pending" : total > 0 ? " pending" : " zero");
      badgeTotal.title = allKnown ? "" : "Some Request Center queues are unavailable; counts are incomplete.";
    }
    const subAll = $("access-req-subtab-all");
    const subIncoming = $("access-req-subtab-incoming");
    const subRules = $("access-req-subtab-rules");
    const subDesktop = $("access-req-subtab-desktop");
    if (subAll) subAll.textContent = "All (" + (allKnown ? total : "!") + ")";
    if (subIncoming) subIncoming.textContent = "Incoming Access Requests (" + (projectKnown ? projectPending.length : "!") + ")";
    if (subRules) subRules.textContent = "Active Rule Requests (" + (rulesKnown ? rulePending.length : "!") + ")";
    if (subDesktop) subDesktop.textContent = "Desktop Live (" + (desktopKnown ? desktopPending.length : "!") + ")";
    if ($("access-req-center-incoming-count")) {
      $("access-req-center-incoming-count").textContent = projectKnown ? projectPending.length + (projectPending.length === 1 ? " request" : " requests") : "Data unavailable";
    }
    if ($("access-req-center-rules-count")) {
      $("access-req-center-rules-count").textContent = rulesKnown ? rulePending.length + (rulePending.length === 1 ? " request" : " requests") : "Data unavailable";
    }
    if ($("access-req-center-desktop-count")) {
      $("access-req-center-desktop-count").textContent = desktopKnown ? desktopPending.length + " pending" : "Data unavailable";
    }
    const permitBadge = $("access-rules-pending-permit-badge");
    if (permitBadge) {
      permitBadge.textContent = rulePending.length + (rulePending.length === 1 ? " request" : " requests");
      permitBadge.className = "access-nav-tab-badge" + (rulePending.length > 0 ? " pending" : " zero");
    }
  }

  function renderPendingRuleRequests() {
    const list = $("access-req-center-rules-list");
    const histList = $("access-req-center-rules-history");
    const items = Array.isArray(state.pendingRuleRequests) ? state.pendingRuleRequests : null;
    if (!items) {
      if (list) {
        list.replaceChildren();
        list.append(make("p", "access-empty", "Requests could not be loaded. Select Reload to try again."));
      }
      if (histList) {
        histList.replaceChildren();
        histList.append(make("p", "access-empty", "Request history could not be loaded."));
      }
      updateRequestCenterBadges();
      return;
    }
    const pending = items.filter(req => req.status === "pending");
    const decided = items.filter(req => req.status !== "pending");
    updateRequestCenterBadges();

    if (list) {
      list.replaceChildren();
      if (!pending.length) {
        list.append(make("p", "access-empty", "No active rule requests pending approval."));
      } else {
        for (const req of pending) {
          const card = make("article", "access-mcp-request-card");
          card.dataset.requestId = String(req.id || "");
          const headLine = make("div", "access-mcp-request-head");
          const kindBadge = make("span", "access-scope-badge " + (req.kind === "file" ? "file" : "desktop"),
            req.kind === "file" ? "File & Folder" : "Desktop Application");
          const effectBadge = make("span", "access-rule-effect " + (req.effect === "deny" ? "deny" : "allow"),
            req.effect === "deny" ? "Block" : "Allow");
          const leftHead = make("div", "access-rule-header");
          leftHead.append(make("strong", "", String(req.sourceName || "MCP / Host Client")), kindBadge, effectBadge);
          headLine.append(
            leftHead,
            make("span", "access-mcp-meta", req.createdAt ? new Date(req.createdAt).toLocaleString() : "")
          );

          const scopeText = String(req.targetPath || "") + (req.kind === "file" && req.recursive ? " (including subfolders)" : "");
          const scopeEl = make("div", "access-mcp-target access-mcp-mono", scopeText);
          const reasonEl = req.reason ? make("p", "access-mcp-description", String(req.reason)) : null;

          const chips = make("div", "access-mcp-capabilities");
          const opSelections = [];
          for (const op of Array.isArray(req.operations) ? req.operations : []) {
            const checkLabel = checkbox("rule-req-" + req.id + "-" + op, String(op), true);
            opSelections.push({ op, input: checkLabel.firstChild });
            chips.append(checkLabel);
          }

          const actions = make("div", "access-mcp-actions");
          const approveBtn = action("Review & Save to Active Rules", "access-submit", async () => {
            const selectedOps = opSelections.filter(item => item.input?.checked).map(item => item.op);
            if (!selectedOps.length) {
              status("Select at least one operation for the active rule.", "warning");
              return;
            }
            approveBtn.disabled = true;
            try {
              const res = await invoke("approve_pending_active_rule_request", {
                requestId: req.id,
                operations: selectedOps,
              });
              if (res?.registry && registryValid(res.registry)) {
                state.registry = res.registry;
                renderRegistry();
              }
              if (Array.isArray(res?.requests)) {
                state.pendingRuleRequests = res.requests;
              } else {
                await refreshPendingRuleRequests();
              }
              renderPendingRuleRequests();
              void refreshAuditLog();
              status("Active rule request approved and saved permanently.", "success");
            } catch (error) {
              status("Failed to approve the active rule request: " + String(error?.message || error), "error");
            } finally {
              approveBtn.disabled = false;
            }
          });
          const denyBtn = action("Deny", "access-revoke", async () => {
            denyBtn.disabled = true;
            try {
              const next = await invoke("deny_pending_active_rule_request", { requestId: req.id });
              if (Array.isArray(next)) {
                state.pendingRuleRequests = next;
              } else {
                await refreshPendingRuleRequests();
              }
              renderPendingRuleRequests();
              void refreshAuditLog();
              status("Active rule request denied.", "success");
            } catch (error) {
              status("Failed to deny the active rule request: " + String(error?.message || error), "error");
            } finally {
              denyBtn.disabled = false;
            }
          });
          actions.append(approveBtn, denyBtn);
          card.append(headLine, scopeEl, ...(reasonEl ? [reasonEl] : []), chips, actions);
          list.append(card);
        }
      }
    }

    if (histList) {
      histList.replaceChildren();
      if (!decided.length) {
        histList.append(make("p", "access-empty", "No active rule decision history yet."));
      } else {
        for (const req of decided.slice(0, 20)) {
          const row = make("div", "access-mcp-history-row");
          row.dataset.requestId = String(req.id || "");
          const details = make("div", "access-mcp-history-detail");
          const h = make("div", "access-mcp-history-head");
          h.append(
            make("strong", "", String(req.targetPath || "")),
            make("span", "access-mcp-state access-mcp-state-" + String(req.status || "unknown"),
              req.status === "approved" ? "Approved" : "Denied")
          );
          const meta = make("span", "access-mcp-meta",
            String(req.sourceName || "Client") + " · " +
            (Array.isArray(req.operations) ? req.operations.join(", ") : "") +
            " · " + new Date(req.decidedAt || req.createdAt || Date.now()).toLocaleString());
          details.append(h, meta);
          row.append(details);
          histList.append(row);
        }
      }
    }
  }

  async function refreshPendingRuleRequests() {
    try {
      const list = await invoke("get_pending_active_rule_requests");
      if (!Array.isArray(list)) throw Error("Core returned an invalid active-rule request list.");
      state.pendingRuleRequests = list;
      renderPendingRuleRequests();
      highlightMcpNotificationRequest();
      return { success: true };
    } catch (error) {
      state.pendingRuleRequests = null;
      renderPendingRuleRequests();
      updateRequestCenterBadges();
      return { success: false, error: String(error?.message || error) };
    }
  }

  function validDesktopUiSessionRequest(req) {
    return Boolean(req &&
      typeof req.requestId === "string" && /^desktop_req_[a-f0-9]{32}$/.test(req.requestId) &&
      typeof req.principalId === "string" && req.principalId.length > 0 && req.principalId.length <= 256 &&
      Number.isSafeInteger(req.pid) && req.pid > 0 &&
      typeof req.nativeId === "string" && req.nativeId.length > 0 && req.nativeId.length <= 256 &&
      typeof req.title === "string" && req.title.length > 0 && req.title.length <= 512 &&
      typeof req.application === "string" && req.application.length > 0 && req.application.length <= 256 &&
      ["view", "input"].includes(req.accessMode) &&
      Number.isSafeInteger(req.ttlMs) && req.ttlMs >= 60_000 && req.ttlMs <= 30 * 60_000 &&
      typeof req.reason === "string" && req.reason.length <= 240 &&
      Number.isSafeInteger(req.createdAt) && Number.isSafeInteger(req.expiresAt) &&
      ["pending", "approved", "denied", "consumed", "expired"].includes(req.status));
  }

  async function executeDesktopUiSessionRequestDecision(decision, requestId, button) {
    if (!["approve", "deny"].includes(decision) || typeof requestId !== "string") return;
    if (button) button.disabled = true;
    try {
      const result = await invoke("desktop_ui_session_requests_action", { action: decision, requestId });
      if (result?.success !== true || result?.request?.status !== (decision === "approve" ? "approved" : "denied")) {
        throw Error(result?.error || "Native Tray did not confirm the Desktop UI decision.");
      }
      status(decision === "approve"
        ? "Desktop UI request approved through the native dialog. The agent must use the request ID to open the session."
        : "Desktop UI request denied through the native dialog.", "success");
      window.TrayFeedback?.notify?.({
        kind: "success",
        message: decision === "approve" ? "Desktop UI session approved once." : "Desktop UI session request denied.",
        scope: "security",
        dedupeKey: "desktop-ui-session:" + requestId + ":" + decision,
      });
    } catch (error) {
      status("Desktop UI decision failed or was cancelled: " + String(error?.message || error), "error");
    } finally {
      await refreshDesktopUiSessionRequests();
      if (button) button.disabled = false;
    }
  }

  function renderDesktopUiSessionRequests() {
    const list = $("access-req-center-desktop-list");
    const histList = $("access-req-center-desktop-history");
    const items = Array.isArray(state.pendingDesktopUiRequests) &&
      state.pendingDesktopUiRequests.every(validDesktopUiSessionRequest)
      ? state.pendingDesktopUiRequests : null;
    updateRequestCenterBadges();
    if (!items) {
      if (list) {
        list.replaceChildren();
        list.append(make("p", "access-empty", "Desktop UI requests could not be loaded. Select Reload to try again."));
      }
      if (histList) {
        histList.replaceChildren();
        histList.append(make("p", "access-empty", "Desktop UI request history is unavailable."));
      }
      return;
    }
    const pending = items.filter(req => req.status === "pending");
    const decided = items.filter(req => req.status !== "pending");
    if (list) {
      list.replaceChildren();
      if (!pending.length) {
        list.append(make("p", "access-empty", "No Desktop Live requests pending approval."));
      } else {
        for (const req of pending) {
          const card = make("article", "access-mcp-request-card");
          card.dataset.requestId = req.requestId;
          const head = make("div", "access-mcp-request-head");
          const title = make("strong", "", req.application + " · " + req.title);
          const scope = make("span", "access-scope-badge desktop",
            req.accessMode === "input" ? "Viewer + Input" : "Viewer only");
          head.append(title, scope);
          const target = make("div", "access-mcp-target access-mcp-mono",
            "PID " + req.pid + " · " + req.nativeId);
          const meta = make("p", "access-mcp-meta",
            req.principalId + " · " + new Date(req.createdAt).toLocaleString() +
            " · " + Math.round(req.ttlMs / 60_000) + " min session");
          const reason = make("p", "access-mcp-description", req.reason);
          const expiry = make("p", "access-hint",
            "Request expires " + new Date(req.expiresAt).toLocaleString() +
            ". This approval is one-time for this exact session.");
          const actions = make("div", "access-mcp-actions");
          const approve = action("Review & Approve", "access-submit", async () => {
            await executeDesktopUiSessionRequestDecision("approve", req.requestId, approve);
          });
          const deny = action("Deny", "access-revoke", async () => {
            await executeDesktopUiSessionRequestDecision("deny", req.requestId, deny);
          });
          actions.append(approve, deny);
          card.append(head, target, meta, reason, expiry, actions);
          list.append(card);
        }
      }
    }
    if (histList) {
      histList.replaceChildren();
      if (!decided.length) {
        histList.append(make("p", "access-empty", "No Desktop UI decision history yet."));
      } else {
        for (const req of decided.slice(0, 30)) {
          const row = make("div", "access-mcp-history-row");
          row.dataset.requestId = req.requestId;
          const details = make("div", "access-mcp-history-detail");
          const head = make("div", "access-mcp-history-head");
          const label = req.application + " · " + req.title;
          const statusLabel = ({
            approved: "Approved · awaiting use",
            denied: "Denied",
            consumed: "Used",
            expired: "Expired",
          })[req.status] || req.status;
          head.append(
            make("strong", "", label),
            make("span", "access-mcp-state access-mcp-state-" + req.status, statusLabel)
          );
          details.append(head, make("span", "access-mcp-meta",
            (req.accessMode === "input" ? "Viewer + Input" : "Viewer only") +
            " · " + req.principalId + " · " +
            new Date(req.decidedAt || req.createdAt).toLocaleString()));
          row.append(details);
          histList.append(row);
        }
      }
    }
  }

  async function refreshDesktopUiSessionRequests() {
    try {
      const result = await invoke("desktop_ui_session_requests_action", { action: "list" });
      if (result?.success !== true || !Array.isArray(result.requests) ||
          result.requests.length > 96 || !result.requests.every(validDesktopUiSessionRequest)) {
        throw Error("Core returned an incomplete or invalid Desktop UI request inventory.");
      }
      state.pendingDesktopUiRequests = result.requests;
      renderDesktopUiSessionRequests();
      return { success: true };
    } catch (error) {
      state.pendingDesktopUiRequests = null;
      renderDesktopUiSessionRequests();
      updateRequestCenterBadges();
      return { success: false, error: String(error?.message || error) };
    }
  }

  function buildRequestCenterPane() {
    const pane = make("div", "access-pane access-mcp-section");
    pane.id = "access-pane-requests";
    pane.setAttribute("role", "tabpanel");
    pane.setAttribute("aria-labelledby", "access-nav-tab-requests");
    pane.hidden = false;

    const intro = make("div", "access-editor access-mcp-intro");
    const introHead = make("div", "access-mcp-intro-head");
    const introCopy = make("div", "access-mcp-intro-copy");
    introCopy.append(
      make("h3", "", "Request Center"),
      make("p", "access-mcp-description",
        "Manage project access requests, host rules, and Desktop Live sessions, and review project access decision history in one place.")
    );
    const introActions = make("div", "access-mcp-pending-controls");
    const toggleNewRuleReq = action("+ Submit Active Rule Request", "access-submit", () => {
      ruleReqForm.hidden = !ruleReqForm.hidden;
      toggleNewRuleReq.textContent = ruleReqForm.hidden ? "+ Submit Active Rule Request" : "Close Form";
    });
    toggleNewRuleReq.id = "access-req-new-rule-toggle";
    const requestLoadError = make("div", "access-mcp-load-error");
    requestLoadError.id = "access-req-center-load-error";
    requestLoadError.setAttribute("role", "alert");
    requestLoadError.setAttribute("aria-live", "assertive");
    requestLoadError.hidden = true;
    const refreshAllBtn = action("Reload", "access-audit-refresh", async () => {
      if (refreshAllBtn.disabled) return;
      refreshAllBtn.disabled = true;
      refreshAllBtn.textContent = "Loading…";
      refreshAllBtn.setAttribute("aria-busy", "true");
      requestLoadError.hidden = true;
      requestLoadError.textContent = "";
      try {
        const [mcpResult, ruleResult, desktopResult] = await Promise.all([
          refreshMcpRequests({ queueIfBusy: true }),
          refreshPendingRuleRequests(),
          refreshDesktopUiSessionRequests(),
        ]);
        const requestFailures = Object.entries(mcpResult?.failures || {})
          .filter(([key]) => key !== "live");
        const problems = [];
        if (requestFailures.length) {
          const detail = requestFailures
            .map(([key, value]) => key + ": " + value).join("; ");
          problems.push("MCP data: " + detail);
        }
        if (ruleResult?.success !== true)
          problems.push("Active-rule requests: " + (ruleResult?.error || "refresh failed"));
        if (desktopResult?.success !== true)
          problems.push("Desktop UI requests: " + (desktopResult?.error || "refresh failed"));
        if (problems.length) {
          requestLoadError.textContent = "Some Request Center data could not be loaded: " +
            problems.join(" · ") + ". Retry with Reload.";
          requestLoadError.hidden = false;
          status("Request Center refresh incomplete. Check the alert above.", "error");
        } else {
          status("Request Center refreshed.", "success");
        }
      } catch (error) {
        requestLoadError.textContent = "Request Center refresh failed: " +
          String(error?.message || error) + ". Retry with Reload.";
        requestLoadError.hidden = false;
        status("Request Center refresh failed: " + String(error?.message || error), "error");
      } finally {
        refreshAllBtn.disabled = false;
        refreshAllBtn.textContent = "Reload";
        refreshAllBtn.setAttribute("aria-busy", "false");
      }
    });
    refreshAllBtn.id = "access-req-center-refresh";
    introActions.append(toggleNewRuleReq, refreshAllBtn);
    introHead.append(introCopy, introActions);

    const subBar = make("div", "access-req-center-subtabs");
    const subTabs = make("div", "access-filter-tabs");
    const subAll = action("All (0)", "access-filter-btn active", () => setRequestSubTab("all"));
    subAll.id = "access-req-subtab-all";
    const subIncoming = action("Incoming Access Requests (0)", "access-filter-btn", () => setRequestSubTab("incoming"));
    subIncoming.id = "access-req-subtab-incoming";
    const subRules = action("Active Rule Requests (0)", "access-filter-btn", () => setRequestSubTab("rules"));
    subRules.id = "access-req-subtab-rules";
    const subDesktop = action("Desktop Live (0)", "access-filter-btn", () => setRequestSubTab("desktop"));
    subDesktop.id = "access-req-subtab-desktop";
    subTabs.append(subAll, subIncoming, subRules, subDesktop);
    subBar.append(subTabs);

    const ruleReqForm = make("div", "access-req-rule-form");
    ruleReqForm.id = "access-req-rule-form";
    ruleReqForm.hidden = true;
    const reqSourceInput = make("input", "access-search");
    reqSourceInput.id = "access-req-rule-source";
    reqSourceInput.placeholder = "Example: Gemini MCP / T-Line";
    reqSourceInput.value = "MCP Client";
    const reqKindSelect = select("access-req-rule-kind", [
      ["file", "Host File & Folder"],
      ["desktop", "Desktop Application"],
    ]);
    const reqPathInput = make("input", "access-search");
    reqPathInput.id = "access-req-rule-path";
    reqPathInput.placeholder = "Select a folder or file...";
    const pickDirBtn = action("Select Folder", "access-revoke", async () => {
      const chosen = await invoke("pick_permanent_access_path", { directory: true }).catch(() => null);
      if (typeof chosen === "string" && chosen) {
        reqPathInput.value = chosen;
        reqRecCheck.firstChild.checked = true;
      }
    });
    pickDirBtn.id = "access-req-pick-dir";
    const pickFileBtn = action("Select File", "access-revoke", async () => {
      const chosen = await invoke("pick_permanent_access_path", { directory: false }).catch(() => null);
      if (typeof chosen === "string" && chosen) {
        reqPathInput.value = chosen;
        reqRecCheck.firstChild.checked = false;
      }
    });
    pickFileBtn.id = "access-req-pick-file";
    const pickExeBtn = action("Select .exe", "access-revoke", async () => {
      const chosen = await invoke("pick_permanent_access_executable").catch(() => null);
      if (typeof chosen === "string" && chosen) {
        reqPathInput.value = chosen;
      }
    });
    pickExeBtn.id = "access-req-pick-exe";
    pickExeBtn.hidden = true;
    const pathRow = make("div", "access-project-target access-req-span-all");
    pathRow.append(reqPathInput, pickDirBtn, pickFileBtn, pickExeBtn);

    const reqRecCheck = checkbox("access-req-rule-recursive", "Apply recursively to subfolders", true);
    const reqReasonInput = make("input", "access-search");
    reqReasonInput.id = "access-req-rule-reason";
    reqReasonInput.placeholder = "Reason for the active rule request...";

    const opsRow = make("div", "access-req-rule-ops access-req-span-all");
    const fileOpsWrap = make("div", "access-req-rule-ops");
    fileOpsWrap.id = "access-req-ops-file";
    const opRead = checkbox("access-req-op-read", "read", true);
    const opWrite = checkbox("access-req-op-write", "write", true);
    const opDelete = checkbox("access-req-op-delete", "delete", false);
    fileOpsWrap.append(opRead, opWrite, opDelete);

    const desktopOpsWrap = make("div", "access-req-rule-ops");
    desktopOpsWrap.id = "access-req-ops-desktop";
    desktopOpsWrap.hidden = true;
    const opView = checkbox("access-req-op-view", "view", true);
    const opInput = checkbox("access-req-op-input", "input", false);
    desktopOpsWrap.append(opView, opInput);
    opsRow.append(fileOpsWrap, desktopOpsWrap);

    const syncReqFormKind = () => {
      const isDesktop = reqKindSelect.value === "desktop";
      pickDirBtn.hidden = isDesktop;
      pickFileBtn.hidden = isDesktop;
      pickExeBtn.hidden = !isDesktop;
      reqRecCheck.hidden = isDesktop;
      if (isDesktop) {
        reqRecCheck.firstChild.checked = false;
      }
      fileOpsWrap.hidden = isDesktop;
      desktopOpsWrap.hidden = !isDesktop;
      reqPathInput.placeholder = isDesktop
        ? "Select a desktop application .exe file..."
        : "Select a folder or file...";
    };
    reqKindSelect.addEventListener("change", () => {
      reqPathInput.value = "";
      syncReqFormKind();
    });
    syncReqFormKind();

    const submitRuleReqBtn = action("Send to Request Center & OS Notification", "access-submit access-req-span-all", async () => {
      const isDesktop = reqKindSelect.value === "desktop";
      const targetPath = reqPathInput.value.trim();
      if (!targetPath) {
        status(isDesktop
          ? "Select the application .exe file first."
          : "Select the folder/file path first.", "warning");
        return;
      }
      const ops = [];
      if (isDesktop) {
        if (opView.firstChild.checked) ops.push("view");
        if (opInput.firstChild.checked) ops.push("input");
      } else {
        if (opRead.firstChild.checked) ops.push("read");
        if (opWrite.firstChild.checked) ops.push("write");
        if (opDelete.firstChild.checked) ops.push("delete");
      }
      if (!ops.length) {
        status("Select at least one operation.", "warning");
        return;
      }
      submitRuleReqBtn.disabled = true;
      try {
        await invoke("submit_active_rule_request", {
          sourceName: reqSourceInput.value.trim() || "MCP Client",
          kind: reqKindSelect.value,
          effect: "allow",
          targetPath,
          recursive: isDesktop ? false : Boolean(reqRecCheck.firstChild.checked),
          operations: ops,
          reason: reqReasonInput.value.trim() || "New active rule request",
        });
        reqPathInput.value = "";
        reqReasonInput.value = "";
        reqKindSelect.value = "file";
        syncReqFormKind();
        ruleReqForm.hidden = true;
        toggleNewRuleReq.textContent = "+ Submit Active Rule Request";
        await refreshPendingRuleRequests();
        status("Active rule request submitted and the OS notification triggered.", "success");
      } catch (error) {
        status("Failed to submit the active rule request: " + String(error?.message || error), "error");
      } finally {
        submitRuleReqBtn.disabled = false;
      }
    });

    ruleReqForm.append(
      field("Requesting Source / Connection", reqSourceInput),
      field("Rule Type", reqKindSelect),
      pathRow,
      reqRecCheck,
      field("Note / Reason", reqReasonInput),
      opsRow,
      submitRuleReqBtn
    );

    intro.append(introHead, subBar, ruleReqForm);

    const grid = make("div", "access-req-center-grid");
    grid.id = "access-req-center-grid";

    const incomingCard = make("section", "access-stored access-mcp-card");
    incomingCard.id = "access-req-center-incoming-card";
    const incomingHead = make("div", "access-stored-head");
    const incomingTitle = make("h3", "", "Incoming Access Requests");
    const incomingBadge = make("span", "access-count", "0 requests");
    incomingBadge.id = "access-req-center-incoming-count";
    incomingHead.append(incomingTitle, incomingBadge);
    const incomingList = make("div", "access-mcp-list");
    incomingList.id = "access-req-center-incoming-list";
    incomingCard.append(
      incomingHead,
      make("p", "access-hint", "Project access requests and MCP agent capability grants pending approval."),
      incomingList
    );

    const rulesCard = make("section", "access-stored access-mcp-card");
    rulesCard.id = "access-req-center-rules-card";
    const rulesHead = make("div", "access-stored-head");
    const rulesTitle = make("h3", "", "Active Rule Requests");
    const rulesBadge = make("span", "access-count", "0 requests");
    rulesBadge.id = "access-req-center-rules-count";
    rulesHead.append(rulesTitle, rulesBadge);
    const rulesList = make("div", "access-mcp-list");
    rulesList.id = "access-req-center-rules-list";
    rulesList.append(make("p", "access-empty", "No active rule requests pending approval."));
    rulesCard.append(
      rulesHead,
      make("p", "access-hint", "Requests for permanent permission on host files/folders or desktop applications."),
      rulesList
    );

    const desktopCard = make("section", "access-stored access-mcp-card");
    desktopCard.id = "access-req-center-desktop-card";
    const desktopHead = make("div", "access-stored-head");
    const desktopTitle = make("h3", "", "Desktop Live Session Requests");
    const desktopBadge = make("span", "access-count", "0 pending");
    desktopBadge.id = "access-req-center-desktop-count";
    desktopHead.append(desktopTitle, desktopBadge);
    const desktopList = make("div", "access-mcp-list");
    desktopList.id = "access-req-center-desktop-list";
    desktopList.append(make("p", "access-empty", "No Desktop UI requests pending approval."));
    desktopCard.append(
      desktopHead,
      make("p", "access-hint",
        "One-time approval for a local desktop_ui session. Viewer and Input permissions remain bound to the exact window, session duration, and Permanent Host Rules. This does not open a remote PC controller or bypass the Host File Policy."),
      desktopList
    );

    grid.append(incomingCard, rulesCard, desktopCard);

    const ruleHistCard = make("section", "access-stored access-mcp-card");
    ruleHistCard.id = "access-req-center-rules-history-card";
    ruleHistCard.hidden = state.requestSubTab !== "rules";
    const ruleHistHead = make("div", "access-stored-head");
    ruleHistHead.append(make("h3", "", "Active Rule Decision History"));
    const ruleHistList = make("div", "access-mcp-list access-mcp-scroll-list");
    ruleHistList.id = "access-req-center-rules-history";
    ruleHistList.append(make("p", "access-empty", "No active rule decision history yet."));
    ruleHistCard.append(ruleHistHead, ruleHistList);
    rulesCard.append(ruleHistCard);

    const projectHistCard = make("section", "access-stored access-mcp-card access-req-center-project-history");
    projectHistCard.id = "access-req-center-project-history-card";
    projectHistCard.hidden = state.requestSubTab !== "incoming";
    const projectHistHead = make("div", "access-stored-head");
    projectHistHead.append(make("h3", "", "Project Access History"));
    const projectHistList = make("div", "access-mcp-list access-mcp-scroll-list");
    projectHistList.id = "access-mcp-history-list";
    projectHistList.append(make("p", "access-empty", "No permissions or decisions recorded yet."));
    projectHistCard.append(
      projectHistHead,
      make("p", "access-hint", "MCP agent project access grant and revocation decisions."),
      projectHistList
    );
    incomingCard.append(projectHistCard);

    const desktopHistCard = make("section", "access-stored access-mcp-card");
    desktopHistCard.id = "access-req-center-desktop-history-card";
    desktopHistCard.hidden = state.requestSubTab !== "desktop";
    const desktopHistHead = make("div", "access-stored-head");
    desktopHistHead.append(make("h3", "", "Desktop Live Decision History"));
    const desktopHistList = make("div", "access-mcp-list access-mcp-scroll-list");
    desktopHistList.id = "access-req-center-desktop-history";
    desktopHistList.append(make("p", "access-empty", "No Desktop UI decision history yet."));
    desktopHistCard.append(desktopHistHead, desktopHistList);
    desktopCard.append(desktopHistCard);

    pane.append(intro, requestLoadError, grid);
    return pane;
  }

  function renderMcpHistory(id, requests) {
    const root = $(id);
    if (!root) return;
    root.replaceChildren();
    if (!Array.isArray(requests)) {
      root.append(make("p", "access-empty", "History could not be loaded yet."));
      return;
    }
    if (!requests.length) {
      root.append(make("p", "access-empty", "No permissions or decisions recorded yet."));
      return;
    }
    const ordered = [...requests].sort((a, b) =>
      Number(b.decidedAt || b.createdAt || 0) - Number(a.decidedAt || a.createdAt || 0));
    for (const req of ordered.slice(0, 30)) {
      const row = make("div", "access-mcp-history-row");
      row.dataset.requestId = String(req.requestId || "");
      const details = make("div", "access-mcp-history-detail");
      const head = make("div", "access-mcp-history-head");
      const title = make("strong", "", humanMcpTarget(req));
      const state = make("span", "access-mcp-state access-mcp-state-" + String(req.status || "unknown"),
        ({ approved: "Approved", denied: "Denied", revoked: "Revoked" })[req.status] || String(req.status || "Unknown"));
      head.append(title, state);
      const meta = make("span", "access-mcp-meta",
        String(req.subject || "MCP Identity") + " · " +
        (Array.isArray(req.capabilities) ? req.capabilities.join(", ") : "") +
        " · " + new Date(req.decidedAt || req.createdAt || Date.now()).toLocaleString());
      details.append(head, meta);
      row.append(details);
      if (req.status === "approved") {
        const revoke = action("Revoke Permission", "access-revoke", async () => {
          // Native dialog confirms the exact grant before it is revoked.
          revoke.disabled = true;
          try { await executeMcpDecision("revoke", req.requestId, "Permission revocation"); }
          finally { revoke.disabled = false; }
        });
        row.append(revoke);
      }
      root.append(row);
    }
  }

  function populateMcpIdentitySelect(id, identities) {
    const node = $(id);
    if (!node) return;
    const current = node.value;
    node.replaceChildren(option("", identities?.length ?
      "Select a verified identity..." : "No verified identities yet"));
    for (const identity of identities || []) {
      if (!identity?.identityHandle || !identity?.subject) continue;
      const recent = Array.isArray(identity.scopes) && identity.scopes.length === 0;
      node.append(option(identity.identityHandle,
        identity.subject + " · " + identity.mode + (recent ? " (latest request)" : "") +
        " · " + identity.identityHandle));
    }
    if ((identities || []).some(identity => identity.identityHandle === current)) node.value = current;
  }

  function renderMcpConnectedClients(result) {
    const root = $("access-mcp-live-list");
    const summary = $("access-mcp-live-summary");
    if (!root || !summary) return;
    root.replaceChildren();
    if (result?.state !== "verified" || !Array.isArray(result?.clients)) {
      summary.textContent = "Unavailable";
      root.append(make("p", "access-empty",
        "Core has not received a session list from the verified MCP owner. This is not proof that MCP is disconnected; check the Core target and Runtime Detection."));
      return;
    }
    const clients = result.clients;
    const valid = clients.length <= 64 && clients.every(client =>
      client && /^ses_[a-f0-9]{12}$/.test(client.sessionHandle) &&
      /^idh_[a-f0-9]{16}$/.test(client.principalHandle) &&
      ["oauth", "static-bearer"].includes(client.authMode) &&
      ["active", "idle", "retiring"].includes(client.state) &&
      Number.isSafeInteger(client.inFlight) && client.inFlight >= 0 &&
      Number.isSafeInteger(client.lastSeenAt));
    if (!valid) {
      summary.textContent = "Invalid data";
      root.append(make("p", "access-empty",
        "The MCP session inventory failed validation. The data is rejected rather than shown as verified connections."));
      return;
    }
    const principals = new Set(clients.map(client => client.principalHandle)).size;
    summary.textContent = clients.length + (clients.length === 1 ? " session" : " sessions") + " · " + principals + (principals === 1 ? " identity" : " identities");
    if (!clients.length) {
      root.append(make("p", "access-empty", "No active MCP sessions detected on this MCP owner."));
      return;
    }
    for (const client of clients) {
      const row = make("div", "access-mcp-identity-row");
      const reportedName = typeof client.claimedClientName === "string" &&
        client.claimedClientName.trim() ? client.claimedClientName : "Unnamed MCP client";
      const assignedName = typeof client.ownerConnectionName === "string" &&
        client.ownerConnectionName.trim() ? client.ownerConnectionName : null;
      const head = make("div", "access-mcp-row-head");
      const badge = make("span", "access-mcp-inline-pill access-mcp-pill-" + client.state,
        (client.authMode === "oauth" ? "OAuth" : "Bearer") + " · " + client.state);
      head.append(
        make("strong", "", assignedName
          ? assignedName + " (name from OAuth approval)"
          : reportedName + " (name from client)"),
        badge
      );
      row.append(
        head,
        ...(assignedName ? [make("span", "access-mcp-meta",
          "Application reports: " + reportedName)] : []),
        make("span", "access-mcp-meta access-mcp-mono",
          client.inFlight + " active requests · " +
          client.principalHandle + " · " + client.sessionHandle +
          " · last seen " + new Date(client.lastSeenAt).toLocaleString()),
      );
      root.append(row);
    }
  }

  function renderMcpRegisteredConnections(result) {
    const root = $("access-mcp-registered-list");
    const summary = $("access-mcp-registered-summary");
    if (!root || !summary) return;
    root.replaceChildren();
    const verified = result?.state === "verified" &&
      result.registrationState === "verified";
    let registrations = Array.isArray(result?.registeredConnections)
      ? result.registeredConnections : [];

    // A live, owner-verified session remains useful when native metadata
    // persistence is unavailable or an older Core lacks the new registry.
    // These fallback entries are explicitly NOT called persisted registrations.
    const fallback = result?.state === "verified" &&
      result.registrationState !== "verified" &&
      Array.isArray(result.clients);
    if (fallback) {
      const groups = new Map();
      for (const client of result.clients) {
        if (!client || !/^idh_[a-f0-9]{16}$/.test(client.principalHandle)) continue;
        const previous = groups.get(client.principalHandle);
        if (previous) {
          previous.sessionCount++;
          if (client.lastSeenAt > previous.lastObservedAt) {
            previous.reportedClientName = client.claimedClientName;
            previous.ownerConnectionName = client.ownerConnectionName;
            previous.lastObservedAt = client.lastSeenAt;
          }
        } else {
          groups.set(client.principalHandle, {
            connectionHandle: client.principalHandle, authMode: client.authMode,
            reportedClientName: client.claimedClientName,
            ownerConnectionName: client.ownerConnectionName,
            lastObservedAt: client.lastSeenAt,
            sessionCount: 1, status: "connected",
          });
        }
      }
      registrations = [...groups.values()];
    }
    const valid = registrations.length <= 128 && registrations.every(record =>
      record && /^idh_[a-f0-9]{16}$/.test(record.connectionHandle) &&
      ["oauth", "static-bearer"].includes(record.authMode) &&
      Number.isSafeInteger(record.lastObservedAt) &&
      Number.isSafeInteger(record.sessionCount) &&
      record.sessionCount >= 0 && record.sessionCount <= 64 &&
      ["connected", "disconnected"].includes(record.status) &&
      (record.reportedClientName == null ||
        (typeof record.reportedClientName === "string" && record.reportedClientName.length <= 64)) &&
      (record.ownerConnectionName == null ||
        (typeof record.ownerConnectionName === "string" && record.ownerConnectionName.length <= 64)));
    if (!valid) {
      summary.textContent = "Invalid data";
      root.append(make("p", "access-empty", "The connection records failed validation."));
      return;
    }
    const live = verified || fallback;
    const online = live ? registrations.filter(row => row.status === "connected").length : 0;
    summary.textContent = registrations.length + (registrations.length === 1 ? " connection" : " connections") + " · " + online +
      (live ? " connected" : " status unverified");
    if (!registrations.length) {
      root.append(make("p", "access-empty",
        result?.state === "verified"
          ? "No connection identities detected in the current MCP sessions yet."
          : "Connection data is not available yet. No connection is reported offline without owner verification."));
      return;
    }
    for (const record of registrations) {
      const row = make("div", "access-mcp-identity-row");
      const name = record.ownerConnectionName || record.reportedClientName || "Unnamed MCP client";
      const head = make("div", "access-mcp-row-head");
      const statusText = live
        ? (record.status === "connected" ? "Connected" : "Disconnected")
        : "Status not verified yet";
      const statusTone = live
        ? (record.status === "connected" ? "active" : "idle")
        : "unverified";
      head.append(
        make("strong", "", name + (record.ownerConnectionName
          ? " (name from OAuth approval)" : " (name claimed by client)")),
        make("span", "access-mcp-inline-pill access-mcp-pill-" + statusTone,
          (record.authMode === "oauth" ? "OAuth" : "Bearer") + " · " + statusText)
      );
      row.append(head);
      if (record.ownerConnectionName && record.reportedClientName)
        row.append(make("span", "access-mcp-meta",
          "Name from application: " + record.reportedClientName));
      row.append(make("span", "access-mcp-meta access-mcp-mono",
        (live ? record.sessionCount + (record.sessionCount === 1 ? " session" : " sessions") + " · " : "") +
        record.connectionHandle + " · last seen " +
        new Date(record.lastObservedAt).toLocaleString()));
      root.append(row);
    }
    if (fallback) {
      root.append(make("p", "access-hint",
        "A live connection was detected, but persistent metadata recording is not available in this Core."));
    }
  }

  function renderMcpIdentities(identities) {
    const root = $("access-mcp-identity-list");
    if (!root) return;
    root.replaceChildren();
    if (!Array.isArray(identities)) {
      root.append(make("p", "access-empty", "Identities could not be loaded yet."));
      return;
    }
    if (!identities.length) {
      root.append(make("p", "access-empty",
        "No identities can be granted permission by Core yet. Online sessions above are not automatically entitled to permission. Send superagent_request_project_access from the MCP client, then reload."));
      return;
    }
    for (const id of identities) {
      const row = make("div", "access-mcp-identity-row");
      const head = make("div", "access-mcp-row-head");
      head.append(
        make("strong", "", String(id.subject || "Unknown identity")),
        make("span", "access-mcp-inline-pill access-mcp-pill-neutral", String(id.mode || "oauth"))
      );
      row.append(head);
      row.append(make("span", "access-mcp-meta access-mcp-mono",
        String(id.identityHandle || "") +
        (Array.isArray(id.scopes) && id.scopes.length === 0 ? " · latest request, not necessarily online" : "")));
      root.append(row);
    }
  }

  async function changeProject(actionName, project, updates = {}) {
    if (!project?.projectId || !Number.isSafeInteger(project.updatedAt)) {
      status("Project revision unavailable. Reload first.", "warning"); return;
    }
    try {
      const result = await invoke("mcp_project_access_action", {
        action: actionName,
        payload: { projectId: project.projectId, expectedUpdatedAt: project.updatedAt, ...updates },
      });
      if (!result?.success) throw Error(result?.code || result?.error || "Core did not confirm the change.");
      status("Project " + project.projectId + " successfully " +
        (actionName === "remove_project" ? "deleted" : updates.enabled === false ? "disabled" :
          updates.enabled === true ? "enabled" : "updated") +
        ". Relevant MCP permissions were revoked by Core.", "success");
      await refreshMcpRequests();
    } catch (error) {
      status("Project change rejected: " + String(error?.message || error), "error");
      await refreshMcpRequests();
    }
  }

  function renderProjectInventory(available = Array.isArray(mcpCache.inventory)) {
    const root = $("access-project-list");
    if (!root) return;
    root.replaceChildren();
    if (!available || !Array.isArray(mcpCache.inventory)) {
      root.append(make("p", "access-empty", "Project list unavailable. Reload."));
      return;
    }
    const query = String($("access-project-search")?.value || "").trim().toLowerCase();
    const items = mcpCache.inventory.filter(project => project && project.projectId &&
      String(project.name + " " + project.projectId + " " + project.target)
        .toLowerCase().includes(query));
    if (!items.length) {
      root.append(make("p", "access-empty",
        query ? "No projects match the search." : "No projects yet. Select + Add Project."));
      return;
    }
    for (const project of items) {
      const row = make("div", "access-project-row");
      const detail = make("div", "access-project-detail");
      const detailHead = make("div", "access-mcp-row-head");
      detailHead.append(
        make("strong", "", String(project.name || project.projectId)),
        make("span", "access-project-no-grant " + (project.enabled === false ? "is-inactive" : "is-active"),
          project.enabled === false ? "Inactive · cannot be granted MCP permission" : "Active · MCP permission is separate")
      );
      detail.append(
        detailHead,
        make("span", "access-mcp-meta access-mcp-mono", String(project.projectId) + " · " +
          String(project.type || "local") + " · " + String(project.target || "")));
      const controls = make("div", "access-project-actions");
      const edit = action("Edit", "access-audit-refresh", () => {
        const form = $("access-project-form");
        const name = $("access-project-name");
        const id = $("access-project-id");
        const type = $("access-project-type");
        const desc = $("access-project-description");
        const rootPath = $("access-project-root");
        const remote = $("access-project-target");
        const submit = $("access-project-save");
        if (!form || !name || !id || !type || !desc || !rootPath || !remote || !submit) return;
        name.value = project.name || ""; id.value = project.projectId; id.readOnly = true;
        type.value = project.type; type.disabled = true;
        desc.value = project.description || "";
        rootPath.value = project.type === "local" ? project.target : "";
        remote.value = project.type !== "local" ? project.target : "";
        $("access-project-local").hidden = project.type !== "local";
        $("access-project-remote").hidden = project.type === "local";
        // The editor state is owned by buildMcpPane via its closure.
        window.__superagentEditProject?.(project);
        form.hidden = false; submit.textContent = "Save Changes";
        $("access-project-add").textContent = "Cancel";
        $("access-project-add").setAttribute("aria-expanded", "true");
      });
      const toggle = action(project.enabled === false ? "Enable" : "Disable",
        "access-audit-refresh", async () => {
          toggle.disabled = true;
          try { await changeProject("update_project", project, { enabled: project.enabled === false }); }
          finally { toggle.disabled = false; }
        });
      const remove = action("Delete", "access-revoke", async () => {
        remove.disabled = true;
        try { await changeProject("remove_project", project); }
        finally { remove.disabled = false; }
      });
      controls.append(edit, toggle, remove);
      row.append(detail, controls);
      root.append(row);
    }
  }

  function setMcpPendingLoadBusy(busy) {
    const buttons = [
      ["access-mcp-connections-refresh", "Reload"],
      ["access-mcp-connection-pending-load", "Load"],
      ["access-mcp-identity-refresh", "Reload"],
      ["access-mcp-projects-refresh", "Reload"],
    ];
    for (const [id, idleLabel] of buttons) {
      const button = $(id);
      if (!button) continue;
      button.disabled = busy;
      button.textContent = busy ? "Loading…" : idleLabel;
      button.setAttribute("aria-busy", String(busy));
    }
  }

  async function refreshMcpRequests({ queueIfBusy = false } = {}) {
    if (mcpCache.refreshing) {
      if (queueIfBusy) mcpCache.refreshQueued = true;
      return mcpCache.refreshing;
    }
    setMcpPendingLoadBusy(true);
    const refreshOnce = async () => {
      const sources = [
        ["requests", "requests"], ["identities", "identities"], ["projects", "projects"],
        ["inventory", "project_inventory"], ["live", "connected_clients"],
      ];
      const responses = await Promise.allSettled(sources.map(([, action]) =>
        invoke("mcp_project_access_action", action === "connected_clients"
          ? { action, payload: {} } : { action })));
      const failures = {};
      for (let i = 0; i < sources.length; i++) {
        const [key] = sources[i];
        const res = responses[i];
        if (key === "live") {
          mcpCache.live = res.status === "fulfilled" && res.value?.success === true
            ? res.value : null;
          if (!mcpCache.live) failures.live = res.status === "rejected"
            ? String(res.reason?.message || res.reason)
            : String(res.value?.error || "session inventory unavailable");
        } else if (res.status === "fulfilled" && res.value?.success &&
                   Array.isArray(res.value[key === "inventory" ? "projects" : key])) {
          mcpCache[key] = res.value[key === "inventory" ? "projects" : key];
        } else {
          failures[key] = res.status === "rejected"
            ? String(res.reason?.message || res.reason)
            : String(res.value?.error || "invalid response");
        }
      }
      const problems = (keys) => keys.filter(key => failures[key])
        .map(key => key + ": " + failures[key]);
      setMcpLoadError("access-mcp-project-load-error", problems(["requests", "identities", "projects", "inventory"]));
      setMcpLoadError("access-mcp-connection-load-error", problems(["live"]));

      const allRequests = mcpCache.requests;
      const projectRequests = allRequests?.filter(req => req.projectId !== "mcp-connection");
      const projectPending = projectRequests?.filter(req => req.status === "pending");
      const projectHistory = projectRequests?.filter(req => req.status !== "pending");
      const badgeProject = $("access-tab-badge-mcp");
      const badgeConnection = $("access-tab-badge-connections");
      const connectionSessions = Array.isArray(mcpCache.live?.clients) ? mcpCache.live.clients.length : 0;
      for (const [badge, count] of [[badgeProject, projectPending?.length], [badgeConnection, connectionSessions]]) {
        if (badge) {
          badge.textContent = typeof count === "number" ? String(count) : "!";
          badge.className = "access-nav-tab-badge" + (badge === badgeProject && count > 0 ? " pending" : count === 0 ? " zero" : "");
        }
      }
      if ($("access-mcp-pending-count")) {
        $("access-mcp-pending-count").textContent =
          projectPending ? projectPending.length + (projectPending.length === 1 ? " request" : " requests") : "Not loaded";
      }
      // Failed refreshes never leave stale, actionable approval buttons on screen.
      renderMcpPending("access-mcp-pending-list", failures.requests ? null : projectPending, false, "approval");
      renderMcpPending("access-req-center-incoming-list", failures.requests ? null : projectPending, false, "req-center");
      renderMcpHistory("access-mcp-history-list", failures.requests ? null : projectHistory);
      renderLegacyMcpRequests(failures.requests ? null : allRequests);
      updateRequestCenterBadges();
      renderMcpConnectedClients(mcpCache.live);
      renderMcpRegisteredConnections(mcpCache.live);
      renderMcpIdentities(failures.identities ? null : mcpCache.identities);
      populateMcpIdentitySelect("access-mcp-ident-select", mcpCache.identities);

      const validProjects = Array.isArray(mcpCache.projects) ?
        mcpCache.projects.filter(project => project.projectId &&
          project.enabled !== false && project.projectId !== "mcp-connection") : [];
      const projectSelect = $("access-mcp-proj-select");
      if (projectSelect) {
        const previousProject = projectSelect.value;
        projectSelect.replaceChildren(option("",
          validProjects.length ? "Select a registered project..." : "No active registered projects yet"));
        for (const project of validProjects) {
          projectSelect.append(option(project.projectId,
            String(project.name || project.projectId) + " · " +
            String(project.type || "local") + " · " + String(project.target || "")));
        }
        if (validProjects.some(project => project.projectId === previousProject)) {
          projectSelect.value = previousProject;
        }
      }
      renderProjectInventory(failures.inventory === undefined);
      const identitiesAvailable = Boolean(mcpCache.identities?.length);
      if ($("access-mcp-project-grant")) {
        $("access-mcp-project-grant").disabled =
          Boolean(failures.identities || failures.projects) || !identitiesAvailable || !validProjects.length;
      }
      if (Object.keys(failures).length) {
        status("Some MCP permission data failed to load. See the message on the MCP tab.", "warning");
      }
      if ($("access-mcp-tool-catalog")) void refreshMcpToolCatalog();
      return { success: Object.keys(failures).length === 0, failures };
    };
    const task = (async () => {
      let result;
      do {
        mcpCache.refreshQueued = false;
        try {
          result = await refreshOnce();
        } catch (error) {
          const message = String(error?.message || error);
          setMcpLoadError("access-mcp-project-load-error", [message]);
          status("MCP data could not be refreshed: " + message, "error");
          result = { success: false, failures: { refresh: message } };
        }
      } while (mcpCache.refreshQueued);
      return result;
    })();
    mcpCache.refreshing = task;
    try { return await task; }
    finally {
      if (mcpCache.refreshing === task) {
        mcpCache.refreshing = null;
        mcpCache.refreshQueued = false;
        setMcpPendingLoadBusy(false);
      }
    }
  }

  function build() {
    const parent = $("page-security-container") || $("settings-subpage-security");
    const old = $("desktop-trust-panel");
    if (!parent || !old) return;
    const root = make("section", "access-manager");
    root.id = "access-manager";
    const head = make("div", "access-header");
    const intro = make("div");
    intro.append(make("span", "access-eyebrow", "SUPERAGENT · HOST ACCESS CONTROL"),
      make("h2", "", "Access Manager"),
      make("p", "", "Configure native permissions, MCP connections, and projects separately. Permissions remain in effect until revoked."));
    const pill = make("span", "access-permanent-pill", "● Permanent registration");
    head.append(intro,pill);

    const onboarding = make("div","access-onboarding");
    onboarding.id = "access-onboarding";
    onboarding.append(make("strong","","Start with a trusted application"),
      make("p","","All applications are blocked by default. Select an active window or installed application and the capabilities it may use, then confirm in the native dialog."));
    const hostOverview = make("section", "access-editor access-mcp-intro");
    hostOverview.id = "access-host-boundary";
    hostOverview.append(
      make("h3", "", "Applications & Files — host rules"),
      make("p", "access-hint",
        "Configure the applications/windows and files or folders that may be used through SuperAgent Core operations. This is not an agent permission for projects. For MCP agents, select the project and capability in Project Access first; host file access and tool certification are still checked separately."),
    );
    const hostRuleCount = make("p", "access-hint", "Checking host file/folder rules…");
    hostRuleCount.id = "access-host-file-rule-count";
    const hostOverviewActions = make("div", "access-mcp-pending-controls");
    const openProjectPermissions = action("Manage Project Access", "access-audit-refresh", () => setActiveTab("mcp"));
    openProjectPermissions.id = "access-host-open-project";
    const openFileRules = action("View Active File Rules", "access-audit-refresh", () => {
      setRuleFilter("file");
      setActiveTab("rules");
    });
    openFileRules.id = "access-host-open-file-rules";
    hostOverviewActions.append(openProjectPermissions, openFileRules);
    hostOverview.append(hostRuleCount, hostOverviewActions);
    const topbar = make("div","access-toolbar");
    const search = make("input","access-search");
    search.id = "access-search"; search.placeholder = "Search applications / windows..."; search.type = "search";
    search.addEventListener("input",renderCandidateList);
    const refreshBtn = action("Refresh","access-refresh", () => {
      if (state.appSource === "installed") void refreshInstalledApps();
      else void refreshWindows();
    });
    refreshBtn.id = "access-refresh";
    topbar.append(search, refreshBtn);

    const split = make("div","access-layout");
    const aside = make("aside","access-sidebar");

    const sourceBar = make("div", "access-source-bar");
    const sourceTabs = make("div", "access-source-tabs");
    const tabActive = action("Active Windows (" + state.windows.length + ")", "access-source-btn active", () => setAppSource("active"));
    tabActive.id = "access-src-active";
    const tabInstalled = action("Installed (" + state.installedApps.length + ")", "access-source-btn", () => setAppSource("installed"));
    tabInstalled.id = "access-src-installed";
    sourceTabs.append(tabActive, tabInstalled);
    const browseExeBtn = action("📁 .exe", "access-browse-btn", () => void pickExecutable());
    browseExeBtn.id = "access-pick-exe";
    browseExeBtn.title = "Select a .exe file directly from disk";
    sourceBar.append(sourceTabs, browseExeBtn);

    aside.append(sourceBar, topbar);
    const candidates = make("div","access-app-list");
    candidates.id = "access-app-list";
    aside.append(candidates);
    const editor = make("div","access-editor");
    const selected = make("div","access-selected");
    selected.append(make("strong","","Select an application"),make("small","","Loading application list..."));
    selected.firstChild.id = "access-selected-title";
    selected.lastChild.id = "access-selected-subtitle";
    editor.append(selected);

    const grid = make("div","access-form-grid");
    const kind = select("access-kind",[["desktop","Application window access"],["file","Core File & Folder Access"]]);
    kind.addEventListener("change",viewChanged);
    const effect = select("access-effect",[["allow","Allow operation"],["deny","Block operation"]]);
    grid.append(field("Permission type",kind),field("Decision",effect));
    editor.append(grid);
    const desktop = make("div","access-desktop-controls");
    desktop.id = "access-desktop-controls";
    desktop.append(make("h3","","Native desktop capabilities"));
    const switches = make("div","access-switches");
    switches.append(checkbox("access-view","View windows and content",true),
      checkbox("access-input","Type, click, and navigate",true));
    desktop.append(switches);
    const titlePolicySelect = select("access-title-policy", [
      ["app", "Entire application (volatile title)"],
      ["exact", "Exact window title"],
    ]);
    desktop.append(field("Window title policy", titlePolicySelect,
      "Volatile titles follow the application; exact titles bind one verified window."));
    const elementGrid = make("div","access-form-grid");
    const role = select("access-element-role",[["","All elements"],["edit","Edit / input"],["button","Button"],["text","Text"],["textbox","Textbox"],["document","Document"],["menuitem","Menu item"],["list","List"],["tree","Tree"]]);
    const label = make("input","access-search");
    label.id = "access-element-label"; label.type="text"; label.maxLength=512;
    label.placeholder="Empty = all labels for this role";
    elementGrid.append(field("Role elemen (opsional)",role),
      field("Label elemen persis (opsional)",label));
    desktop.append(elementGrid,
      make("p","access-limit-note","Select a specific role and label to restrict clicking/typing to that control. Keyboard button actions without an element are only allowed by an application-wide rule."),
      make("p","access-limit-note","Input permission still respects UAC, window focus, and native OS verification."));
    editor.append(desktop);
    const files = make("div","access-file-controls");
    files.id = "access-file-controls"; files.hidden = true;
    files.append(make("h3","","File & Folder Rules"),
      make("p","access-limit-note","These rules protect file operations run through SuperAgent Core and MCP tools. They are not an OS sandbox for Antigravity, Chrome, or other applications."));
    const pathInput = make("input","access-search");
    pathInput.id="access-file-path"; pathInput.placeholder="Use the native picker →"; pathInput.readOnly = true;
    files.append(field("Verified file / folder",pathInput));
    const browse = make("div","access-file-browser");
    const file = action("Select file","access-revoke",()=>void pickFile(false));
    file.id="access-pick-file";
    const folder = action("Select folder","access-revoke",()=>void pickFile(true));
    folder.id="access-pick-folder";
    browse.append(file,folder);
    files.append(browse,checkbox("access-file-recursive","Include all subfolders",false));
    const ops = make("div","access-switches");
    ops.append(checkbox("access-file-read","Read",true),checkbox("access-file-write","Write",false),
      checkbox("access-file-delete","Delete",false));
    files.append(ops);
    editor.append(files);
    const submit = action("Review & Register","access-submit",()=>void registerRule());
    submit.id = "access-submit";
    editor.append(submit);
    split.append(aside,editor);
    const stored = make("div","access-stored");
    const h = make("div","access-stored-head");
    h.append(make("h3","","Registered rules"),make("span","access-count","0 rules"));
    h.lastChild.id = "access-rule-count";
    const summary = make("p","access-summary","");
    summary.id = "access-policy-summary";

    const filterBar = make("div", "access-filter-bar");
    const tabs = make("div", "access-filter-tabs");
    const tabAll = action("All (0)", "access-filter-btn active", () => setRuleFilter("all"));
    tabAll.id = "access-tab-all";
    const tabDesktop = action("Desktop (0)", "access-filter-btn", () => setRuleFilter("desktop"));
    tabDesktop.id = "access-tab-desktop";
    const tabFile = action("File & Folder (0)", "access-filter-btn", () => setRuleFilter("file"));
    tabFile.id = "access-tab-file";
    tabs.append(tabAll, tabDesktop, tabFile);

    const ruleSearch = make("input", "access-rule-search");
    ruleSearch.id = "access-rule-search";
    ruleSearch.type = "search";
    ruleSearch.placeholder = "Search rules by name, path, or permission...";
    ruleSearch.addEventListener("input", (e) => {
      state.ruleSearch = e?.target?.value || ruleSearch.value || "";
      renderRules();
    });
    filterBar.append(tabs, ruleSearch);

    const bulkBar = make("div", "access-bulk-bar");
    bulkBar.id = "access-rule-bulk-bar";
    bulkBar.hidden = true;

    const bulkSelectWrap = make("label", "access-bulk-select-wrap");
    const selectAllCheck = make("input", "access-bulk-check");
    selectAllCheck.id = "access-rule-select-all";
    selectAllCheck.type = "checkbox";
    selectAllCheck.setAttribute("aria-label", "Select all shown rules");
    const selectAllLabel = make("span", "", "Select all");
    selectAllLabel.id = "access-rule-select-all-label";
    bulkSelectWrap.append(selectAllCheck, selectAllLabel);

    const onSelectAllToggle = () => {
      const allRules = state.registry?.rules || [];
      const query = (state.ruleSearch || "").trim().toLowerCase();
      const filtered = allRules.filter(r => {
        if (state.ruleFilter !== "all" && r.kind !== state.ruleFilter) return false;
        if (!query) return true;
        const app = appName(r.app?.executablePath).toLowerCase();
        const path = (r.kind === "desktop" ? (r.scope?.windowTitle || "") : (r.scope?.path || "")).toLowerCase();
        const ops = (r.operations || []).join(" ").toLowerCase();
        return app.includes(query) || path.includes(query) || ops.includes(query);
      });
      if (selectAllCheck.checked) {
        for (const r of filtered) state.selectedRuleIds.add(r.id);
      } else {
        for (const r of filtered) state.selectedRuleIds.delete(r.id);
      }
      renderRules();
    };
    selectAllCheck.addEventListener("change", onSelectAllToggle);
    selectAllCheck.addEventListener("click", onSelectAllToggle);

    const bulkRight = make("div", "access-bulk-actions");
    const selectedCount = make("span", "access-bulk-count", "0 selected");
    selectedCount.id = "access-rule-selected-count";

    const bulkRevokeBtn = action("Revoke Selected", "access-bulk-revoke", () => {
      void revokeRulesBulk(Array.from(state.selectedRuleIds));
    });
    bulkRevokeBtn.id = "access-rule-bulk-revoke";
    bulkRevokeBtn.disabled = true;

    const bulkClearBtn = action("Cancel", "access-bulk-clear", () => {
      state.selectedRuleIds.clear();
      renderRules();
    });
    bulkClearBtn.id = "access-rule-bulk-clear";
    bulkClearBtn.hidden = true;

    bulkRight.append(selectedCount, bulkRevokeBtn, bulkClearBtn);
    bulkBar.append(bulkSelectWrap, bulkRight);

    const rules = make("div","access-rule-list");
    rules.id = "access-rule-list";
    stored.append(h, summary, filterBar, bulkBar, rules);

    const auditPanel = make("div", "access-audit-panel");
    auditPanel.id = "access-audit-panel";
    const auditHead = make("div", "access-audit-head");
    const auditTitleWrap = make("div", "access-audit-title-wrap");
    const auditPulse = make("span", "access-live-pulse", "●");
    auditTitleWrap.append(make("h3", "", "Native Access Audit Trail"), auditPulse, make("span", "access-count", "0 records"));
    auditTitleWrap.lastChild.id = "access-audit-count";

    const auditActions = make("div", "access-audit-actions");
    const clearBtn = action("Clear Log", "access-audit-clear", () => void clearAuditLog());
    clearBtn.id = "access-audit-clear";
    const auditRefreshBtn = action("Refresh Log", "access-audit-refresh", () => void refreshAuditLog());
    auditRefreshBtn.id = "access-audit-refresh";
    auditActions.append(clearBtn, auditRefreshBtn);
    auditHead.append(auditTitleWrap, auditActions);

    const auditList = make("div", "access-audit-list");
    auditList.id = "access-audit-list";
    auditPanel.append(auditHead, auditList);

    const navTabs = make("nav", "access-nav-tabs");
    navTabs.setAttribute("role", "tablist");
    navTabs.setAttribute("aria-label", "Security Approval Manager section groups");

    const tabRequests = make("button", "access-nav-tab active");
    tabRequests.id = "access-nav-tab-requests";
    tabRequests.type = "button";
    tabRequests.setAttribute("role", "tab");
    tabRequests.setAttribute("aria-selected", "true");
    tabRequests.setAttribute("aria-controls", "access-pane-requests");
    tabRequests.tabIndex = 0;
    const requestsBadge = make("span", "access-nav-tab-badge zero", "0");
    requestsBadge.id = "access-tab-badge-requests";
    tabRequests.append(
      make("span", "access-nav-tab-label", "Request Center"),
      requestsBadge
    );
    tabRequests.addEventListener("click", () => setActiveTab("requests"));

    const tabRegister = make("button", "access-nav-tab");
    tabRegister.id = "access-nav-tab-register";
    tabRegister.type = "button";
    tabRegister.setAttribute("role", "tab");
    tabRegister.setAttribute("aria-selected", "false");
    tabRegister.setAttribute("aria-controls", "access-pane-register");
    tabRegister.tabIndex = -1;
    tabRegister.append(
      make("span", "access-nav-tab-label", "Applications & Files")
    );
    tabRegister.addEventListener("click", () => setActiveTab("register"));

    const tabRules = make("button", "access-nav-tab");
    tabRules.id = "access-nav-tab-rules";
    tabRules.type = "button";
    tabRules.setAttribute("role", "tab");
    tabRules.setAttribute("aria-selected", "false");
    tabRules.setAttribute("aria-controls", "access-pane-rules");
    tabRules.tabIndex = -1;
    const ruleBadge = make("span", "access-nav-tab-badge", "0");
    ruleBadge.id = "access-tab-badge-rules";
    tabRules.append(
      make("span", "access-nav-tab-label", "Active Rules"),
      ruleBadge
    );
    tabRules.addEventListener("click", () => setActiveTab("rules"));

    const tabAudit = make("button", "access-nav-tab");
    tabAudit.id = "access-nav-tab-audit";
    tabAudit.type = "button";
    tabAudit.setAttribute("role", "tab");
    tabAudit.setAttribute("aria-selected", "false");
    tabAudit.setAttribute("aria-controls", "access-pane-audit");
    tabAudit.tabIndex = -1;
    const auditPulseDot = make("span", "access-live-pulse-dot", "●");
    const auditBadge = make("span", "access-nav-tab-badge", "0");
    auditBadge.id = "access-tab-badge-audit";
    tabAudit.setAttribute("aria-label", "Host access audit log");
    tabAudit.title = "Audit records for host application and file access";
    tabAudit.append(
      make("span", "access-nav-tab-label", "Host Audit"),
      auditPulseDot,
      auditBadge
    );
    tabAudit.addEventListener("click", () => setActiveTab("audit"));

    const tabMcp = make("button", "access-nav-tab");
    tabMcp.id = "access-nav-tab-mcp";
    tabMcp.type = "button";
    tabMcp.setAttribute("role", "tab");
    tabMcp.setAttribute("aria-selected", "false");
    tabMcp.setAttribute("aria-controls", "access-pane-mcp");
    tabMcp.tabIndex = -1;
    tabMcp.append(
      make("span", "access-nav-tab-label", "Project Access")
    );
    tabMcp.addEventListener("click", () => setActiveTab("mcp"));

    const tabConnections = make("button", "access-nav-tab");
    tabConnections.id = "access-nav-tab-connections";
    tabConnections.type = "button";
    tabConnections.setAttribute("role", "tab");
    tabConnections.setAttribute("aria-selected", "false");
    tabConnections.setAttribute("aria-controls", "access-pane-connections");
    tabConnections.tabIndex = -1;
    const connectionBadge = make("span", "access-nav-tab-badge zero", "0");
    connectionBadge.id = "access-tab-badge-connections";
    tabConnections.append(make("span", "access-nav-tab-label", "MCP Connections"), connectionBadge);
    tabConnections.addEventListener("click", () => setActiveTab("connections"));

    navTabs.append(tabRequests, tabRegister, tabRules, tabConnections, tabMcp, tabAudit);
    const tabOrder = [tabRequests, tabRegister, tabRules, tabConnections, tabMcp, tabAudit];
    navTabs.addEventListener("keydown", event => {
      if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
      const selected = tabOrder.findIndex(tab => tab.getAttribute("aria-selected") === "true");
      if (selected < 0) return;
      const next = event.key === "Home" ? 0 : event.key === "End"
        ? tabOrder.length - 1 : (selected + (event.key === "ArrowRight" ? 1 : -1) + tabOrder.length) % tabOrder.length;
      event.preventDefault();
      tabOrder[next].click();
      tabOrder[next].focus?.();
    });

    const paneRegister = make("div", "access-pane");
    paneRegister.id = "access-pane-register";
    paneRegister.setAttribute("role", "tabpanel");
    paneRegister.setAttribute("aria-labelledby", "access-nav-tab-register");
    paneRegister.hidden = true;
    paneRegister.append(hostOverview, onboarding, split);

    const rulePermitBar = make("section", "access-editor access-mcp-intro access-rule-permit-banner");
    rulePermitBar.id = "access-rule-permit-banner";
    const permitHead = make("div", "access-mcp-intro-head");
    const permitCopy = make("div", "access-mcp-intro-copy");
    permitCopy.append(
      make("h3", "", "Request Permit for Active Rules"),
      make("p", "access-hint",
        "All permission requests (request permits) for host files/folders or desktop applications arrive and are managed in the Request Center together with project requests.")
    );
    const permitControls = make("div", "access-mcp-pending-controls");
    const openPermitBtn = action("+ Submit Request Permit", "access-submit", () => {
      setActiveTab("requests");
      setRequestSubTab("rules");
      const form = $("access-req-rule-form");
      if (form) form.hidden = false;
      const toggle = $("access-req-new-rule-toggle");
      if (toggle) toggle.textContent = "Close Form";
    });
    openPermitBtn.id = "access-rules-open-permit-form";

    const viewPendingPermitsBtn = action("Open Request Center", "access-audit-refresh", () => {
      setActiveTab("requests");
      setRequestSubTab("rules");
    });
    viewPendingPermitsBtn.id = "access-rules-view-pending-permits";
    const pendingPermitBadge = make("span", "access-nav-tab-badge zero", "0 requests");
    pendingPermitBadge.id = "access-rules-pending-permit-badge";
    viewPendingPermitsBtn.append(pendingPermitBadge);
    permitControls.append(openPermitBtn, viewPendingPermitsBtn);
    permitHead.append(permitCopy, permitControls);
    rulePermitBar.append(permitHead);

    const paneRules = make("div", "access-pane");
    paneRules.id = "access-pane-rules";
    paneRules.setAttribute("role", "tabpanel");
    paneRules.setAttribute("aria-labelledby", "access-nav-tab-rules");
    paneRules.hidden = true;
    paneRules.append(
      make("p", "access-hint",
        "Active Rules is the host policy for Core applications, windows, and files/folders. It is not a per-project MCP grant list. To change agent capabilities, use Project Access."),
      rulePermitBar,
      stored);

    const paneAudit = make("div", "access-pane");
    paneAudit.id = "access-pane-audit";
    paneAudit.setAttribute("role", "tabpanel");
    paneAudit.setAttribute("aria-labelledby", "access-nav-tab-audit");
    paneAudit.hidden = true;
    paneAudit.append(auditPanel);

    const footer = make("p", "access-status", "Loading native policy...");
    footer.id = "access-status";
    footer.setAttribute("role", "status");
    footer.setAttribute("aria-live", "polite");

    const paneRequests = buildRequestCenterPane();
    const paneConnections = buildMcpConnectionsPane();
    const paneMcp = buildMcpPane();

    root.append(head, navTabs, paneRequests, paneRegister, paneRules, paneConnections, paneMcp, paneAudit, footer);
    parent.insertBefore(root, old);
    void refreshMcpRequests();
    void refreshPendingRuleRequests();
    void refreshDesktopUiSessionRequests();
    // Permanent host ACL and attended desktop input sessions are different
    // approvals. Retain the full trusted-session controls on demand.
    const trustPanel = make("section", "access-editor access-trusted-session");
    trustPanel.append(make("h3", "", "Temporary Desktop Input Sessions"),
      make("p", "access-hint", "Native per-window input approvals remain separate from permanent permissions and MCP permissions."));
    const toggleTrust = action("Open Desktop Input session settings", "access-audit-refresh", () => {
      old.hidden = !old.hidden;
      toggleTrust.textContent = old.hidden
        ? "Open Desktop Input session settings" : "Close Desktop Input session settings";
      toggleTrust.setAttribute("aria-expanded", old.hidden ? "false" : "true");
    });
    toggleTrust.id = "access-trusted-session-toggle";
    toggleTrust.setAttribute("aria-controls", "desktop-trust-panel");
    toggleTrust.setAttribute("aria-expanded", "false");
    trustPanel.append(toggleTrust);
    paneRegister.append(trustPanel);
    paneRegister.append(old);
    old.hidden = true;
    updateTabFromHash();
    updateSelection();
  }
  async function install() {
    const old = $("desktop-trust-panel");
    if (!old || (!$("page-security-container") && !$("settings-subpage-security"))) return;
    try {
      // Hide legacy only after the native v2 command is verified.
      const registry = await invoke("get_permanent_access_registry");
      if (!registryValid(registry)) return;
      state.registry = registry;
      build();
      renderRegistry();
      // Register navigation before any optional/slow OS app discovery. Without
      // this, notification clicks during Tray startup silently lose their target.
      // Navigation only. Runtime Detection cannot issue or modify grants.
      window.__superagentAccessManagerOpenTab = (tabName) => {
        if (tabName !== "requests" && tabName !== "connections" && tabName !== "mcp") return;
        setActiveTab(tabName);
        void refreshMcpRequests();
        void refreshPendingRuleRequests();
        if (tabName === "requests") void refreshDesktopUiSessionRequests();
      };
      // Navigation-only notification affordance. The actual approval/deny
      // buttons remain protected by their existing native human review.
      window.__superagentAccessManagerFocusRequest = async (requestId, tabHint = null) => {
        if (typeof requestId !== "string" || !requestId || requestId.length > 150 ||
          /[\x00-\x1f]/.test(requestId)) return {targetFound:false};
        const tab = tabHint === "requests" || tabHint === "connections" || tabHint === "mcp" ? tabHint : null;
        if (window.__superagentPendingAccessNotificationId === requestId) {
          window.__superagentPendingAccessNotificationId = null;
          window.__superagentPendingAccessNotificationTab = null;
        }
        mcpNotificationFocus.id = requestId;
        mcpNotificationFocus.didFocus = false;
        setActiveTab(tab || "requests");
        if (tabHint === "desktop") setRequestSubTab("desktop");
        const wasRefreshing = Boolean(mcpCache.refreshing);
        await Promise.all([refreshMcpRequests(), refreshPendingRuleRequests(), refreshDesktopUiSessionRequests()]);
        let found = highlightMcpNotificationRequest() === true;
        if (!found && wasRefreshing) {
          await Promise.all([refreshMcpRequests(), refreshPendingRuleRequests(), refreshDesktopUiSessionRequests()]);
          found = highlightMcpNotificationRequest() === true;
        }
        return {targetFound:found,
          tab:state.activeTab};
      };
      window.__superagentAccessManagerRefresh = () => {
        void refreshMcpRequests({ queueIfBusy: true });
        void refreshPendingRuleRequests();
        void refreshDesktopUiSessionRequests();
        void refreshRegistry().catch(() => {});
        void refreshWindows().catch(() => {});
        void refreshInstalledApps().catch(() => {});
        void refreshAuditLog().catch(() => {});
        updateTabFromHash();
      };
      window.__TAURI__?.event?.listen?.("access-manager://requests-updated", () => {
        void refreshMcpRequests({ queueIfBusy: true });
        void refreshPendingRuleRequests();
        void refreshDesktopUiSessionRequests();
      });
      const focusListenerPromise = window.__TAURI__?.event?.listen?.("access-manager://focus-request-center", () => {
        setActiveTab("requests");
        void refreshMcpRequests();
        void refreshPendingRuleRequests();
        void refreshDesktopUiSessionRequests();
      });
      if (focusListenerPromise && typeof focusListenerPromise.then === "function") {
        Promise.resolve(focusListenerPromise).then(() => {
          window.__TAURI__?.core?.invoke?.("tray_mark_ui_events_ready", {
            events: ["access-manager://focus-request-center"],
          }).catch(() => {});
        }, () => {});
      }
      const refreshRequestsIfVisible = () => {
        if (document.hidden || document.visibilityState === "hidden") return;
        const pane = $("access-pane-requests");
        if (state.activeTab !== "requests" || !pane || pane.hidden) return;
        void refreshMcpRequests({ queueIfBusy: true });
        void refreshPendingRuleRequests();
        void refreshDesktopUiSessionRequests();
      };
      window.addEventListener("focus", refreshRequestsIfVisible);
      if (typeof setInterval === "function") {
        setInterval(refreshRequestsIfVisible, 4000);
      }
      const pendingNotificationId = window.__superagentPendingAccessNotificationId;
      const pendingNotificationTab = window.__superagentPendingAccessNotificationTab;
      if (typeof pendingNotificationId === "string")
        void window.__superagentAccessManagerFocusRequest(pendingNotificationId, pendingNotificationTab);
      const hydrateNativePanels = () => {
        void refreshAuditLog();
        showInitialSetupReminder();
        void refreshWindows().catch(() => {});
        void refreshInstalledApps();
      };
      // Native window enumeration and installed-app discovery are the most
      // expensive reads in the Tray. They are only needed once the Security
      // page is opened, never during the startup paint.
      if (window.__trayOnPageReady) {
        window.__trayOnPageReady(["security", "settings"], hydrateNativePanels);
      } else {
        hydrateNativePanels();
      }
      window.addEventListener("hashchange", () => {
        if (location.hash === "#security" || location.hash.startsWith("#security:") ||
            location.hash === "#settings" || location.hash.startsWith("#settings:")) {
          updateTabFromHash();
          void refreshRegistry().catch(() => status("Native registry unavailable.", "error"));
          void refreshAuditLog().catch(() => {});
        }
      });

    } catch {
      // Older installed Tray: preserve legacy panel, never fake active v2.
    }
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", () => void install());
  else void install();
})();
