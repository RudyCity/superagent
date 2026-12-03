/* Tool batch groups for the side panel transcript.
   One collapsible <details> per consecutive batch of tool calls; the batch folds
   into its summary line shortly after the last call settles so the following
   assistant prose stays readable. Kept out of sidepanel-ui.js to respect the
   module size ceiling. */
(function () {
  "use strict";

  const COLLAPSE_DELAY_MS = 600;

  function formatDuration(ms) {
    const api = window.SA;
    if (api && typeof api.formatDuration === "function") {
      try {
        return api.formatDuration(ms);
      } catch (error) {
        // Fall through to the local implementation.
      }
    }
    const total = Math.max(0, Number(ms) || 0);
    if (total < 1000) return total + "ms";
    if (total < 60000) return (total / 1000).toFixed(1) + "s";
    const minutes = Math.floor(total / 60000);
    return minutes + "m " + Math.round((total % 60000) / 1000) + "s";
  }

  function groupNames(cards) {
    const names = [];
    for (const record of cards) {
      if (record.name && !names.includes(record.name)) names.push(record.name);
    }
    const joined = names.join(", ");
    return joined.length > 46 ? joined.slice(0, 44) + "â€¦" : joined;
  }

  function updateGroup(group) {
    if (!group || !group.titleEl) return;
    const total = group.cards.length;
    const failed = group.cards.filter((record) => record.card.dataset.status === "error").length;
    const running = group.cards.filter((record) => record.card.dataset.status === "running").length;
    const names = groupNames(group.cards);
    group.titleEl.textContent = total === 1 ? "1 tool call" : total + " tool calls";
    if (group.namesEl) group.namesEl.textContent = names || (running > 0 ? "startingâ€¦" : "no tools");
    if (group.failEl) {
      group.failEl.textContent = failed > 0 ? failed + " failed" : "";
      group.failEl.classList.toggle("hidden", failed === 0);
    }
    if (group.timeEl) {
      if (running > 0) {
        group.timeEl.textContent = running + " running";
      } else {
        const elapsed = Math.max(0, (group.endedAt || Date.now()) - group.startedAt);
        group.timeEl.textContent = formatDuration(elapsed);
      }
    }
    group.details.dataset.state = running > 0 ? "running" : group.details.dataset.state || "running";
    const parts = [group.titleEl.textContent, names || "no tools"];
    if (group.failEl && failed > 0) parts.push(failed + " failed");
    if (group.timeEl && group.timeEl.textContent) parts.push(group.timeEl.textContent);
    group.details.setAttribute("aria-label", parts.join(", "));
  }

  function buildGroup() {
    const details = document.createElement("details");
    details.className = "tool-group";
    details.open = true;
    details.dataset.state = "running";
    const summary = document.createElement("summary");
    summary.className = "tool-group-summary";
    const chevron = document.createElement("span");
    chevron.className = "tool-group-chevron";
    chevron.setAttribute("aria-hidden", "true");
    const titleEl = document.createElement("span");
    titleEl.className = "tool-group-title";
    titleEl.textContent = "Tools";
    const namesEl = document.createElement("span");
    namesEl.className = "tool-group-names";
    const failEl = document.createElement("span");
    failEl.className = "tool-group-fail hidden";
    const timeEl = document.createElement("span");
    timeEl.className = "tool-group-time";
    summary.appendChild(chevron);
    summary.appendChild(titleEl);
    summary.appendChild(namesEl);
    summary.appendChild(failEl);
    summary.appendChild(timeEl);
    const body = document.createElement("div");
    body.className = "tool-group-body";
    details.appendChild(summary);
    details.appendChild(body);
    return {
      details: details,
      summary: summary,
      chevron: chevron,
      titleEl: titleEl,
      namesEl: namesEl,
      failEl: failEl,
      timeEl: timeEl,
      body: body,
      cards: [],
      startedAt: Date.now(),
      endedAt: 0,
      settled: false,
      collapseTimer: null
    };
  }

  function createGroup(turn) {
    if (!turn || !turn.body) return null;
    const group = buildGroup();
    turn.body.appendChild(group.details);
    turn.groups.push(group);
    turn.activeGroup = group;
    turn.hasContent = true;
    updateGroup(group);
    return group;
  }

  // Detached group for transcript replay: built and filled by the caller, then
  // appended finished and collapsed.
  function detachedGroup() {
    const group = buildGroup();
    group.settled = true;
    group.endedAt = Date.now();
    return { details: group.details, group: group };
  }

  function settleGroup(group) {
    if (!group || group.settled) return;
    if (group.cards.some((record) => record.card.dataset.status === "running")) return;
    group.settled = true;
    group.endedAt = Date.now();
    group.details.dataset.state = "settled";
    updateGroup(group);
    group.collapseTimer = setTimeout(() => {
      group.collapseTimer = null;
      if (!group.details.isConnected) return;
      group.details.open = false;
      group.details.dataset.state = "collapsed";
    }, COLLAPSE_DELAY_MS);
  }

  function collapseAll(turn) {
    if (!turn || !Array.isArray(turn.groups)) return;
    for (const group of turn.groups) {
      if (group.collapseTimer) {
        clearTimeout(group.collapseTimer);
        group.collapseTimer = null;
      }
      if (group.cards.some((record) => record.card.dataset.status === "running")) continue;
      group.settled = true;
      if (!group.endedAt) group.endedAt = Date.now();
      group.details.open = false;
      group.details.dataset.state = "collapsed";
      updateGroup(group);
    }
    turn.activeGroup = null;
  }

  // ---- unified tool row: summary carries name + parameter preview + status;
  // ---- the body holds the full arguments and the result in one collapsible.

  function summarizeArgs(rawArgs) {
    const text = String(rawArgs == null ? "" : rawArgs).trim();
    if (!text) return "";
    let parsed = null;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      parsed = null;
    }
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const parts = [];
      for (const [key, value] of Object.entries(parsed)) {
        if (value === null || value === undefined) continue;
        if (typeof value === "object") continue;
        const flat = String(value).replace(/\s+/g, " ").trim();
        if (!flat) continue;
        parts.push(key + ": " + flat);
        if (parts.join(" Â· ").length > 54) break;
      }
      if (parts.length > 0) {
        const joined = parts.join(" Â· ");
        return joined.length > 62 ? joined.slice(0, 60) + "â€¦" : joined;
      }
    }
    const flat = text.replace(/\s+/g, " ").trim();
    return flat.length > 62 ? flat.slice(0, 60) + "â€¦" : flat;
  }

  function copyRow(record) {
    const ui = window.SidepanelUI;
    if (!ui || typeof ui.copyToClipboard !== "function") return;
    const chunks = [record.name];
    if (record.argsText) chunks.push("Arguments:\n" + record.argsText);
    if (record.resultText) chunks.push("Result:\n" + record.resultText);
    void ui.copyToClipboard(chunks.join("\n\n"));
  }

  function lineCount(text) {
    const lines = String(text || "").split("\n").length;
    return lines + (lines === 1 ? " line" : " lines");
  }

  function buildSection(labelText, bodyText, payloadClass, isError) {
    const section = document.createElement("section");
    section.className = "tool-section" + (isError ? " tool-section-error" : "");
    const head = document.createElement("div");
    head.className = "tool-section-head";
    const label = document.createElement("span");
    label.className = "tool-section-label";
    label.textContent = labelText;
    const meta = document.createElement("span");
    meta.className = "tool-section-meta";
    meta.textContent = lineCount(bodyText);
    head.appendChild(label);
    head.appendChild(meta);
    const payload = document.createElement("pre");
    payload.className = payloadClass;
    payload.textContent = bodyText;
    section.appendChild(head);
    section.appendChild(payload);
    return section;
  }

  function buildRow(name, argsText, paramPreview) {
    const row = document.createElement("details");
    row.className = "tool-row";
    row.dataset.status = "running";
    row.open = false;

    const summary = document.createElement("summary");
    summary.className = "tool-row-summary";
    const dot = document.createElement("span");
    dot.className = "tool-dot";
    dot.setAttribute("aria-hidden", "true");
    const nameEl = document.createElement("span");
    nameEl.className = "tool-name";
    nameEl.textContent = name;
    const paramsEl = document.createElement("span");
    paramsEl.className = "tool-params";
    paramsEl.textContent = paramPreview || "no parameters";
    paramsEl.title = paramsEl.textContent;
    const statusEl = document.createElement("span");
    statusEl.className = "tool-status";
    statusEl.textContent = "Running";
    const copyBtn = document.createElement("button");
    copyBtn.type = "button";
    copyBtn.className = "tool-copy-btn";
    copyBtn.textContent = "Copy";
    copyBtn.title = "Copy tool call and result";
    summary.appendChild(dot);
    summary.appendChild(nameEl);
    summary.appendChild(paramsEl);
    summary.appendChild(statusEl);
    summary.appendChild(copyBtn);
    row.appendChild(summary);

    const body = document.createElement("div");
    body.className = "tool-row-body";
    row.appendChild(body);

    const record = {
      name: name,
      card: row,
      body: body,
      statusEl: statusEl,
      paramsEl: paramsEl,
      argsText: argsText || "",
      resultText: "",
      progressEl: null,
      progressRaw: ""
    };
    if (record.argsText) body.appendChild(buildSection("Arguments", record.argsText, "tool-args", false));
    copyBtn.addEventListener("click", (event) => {
      event.stopPropagation();
      event.preventDefault();
      copyRow(record);
    });
    return record;
  }

  function applyResult(record, resultText, isError) {
    if (!record) return;
    record.card.dataset.status = isError ? "error" : "done";
    record.statusEl.textContent = isError ? "Failed" : "Done";
    record.resultText = resultText || "";
    if (record.progressEl) {
      record.progressEl.remove();
      record.progressEl = null;
    }
    const host = record.body || record.card;
    if (record.resultText) {
      host.appendChild(buildSection(
        isError ? "Error output" : "Result",
        record.resultText,
        "tool-result" + (isError ? " tool-result-error" : ""),
        isError
      ));
      if (isError) record.card.open = true;
    }
    const group = record.group;
    if (group) {
      updateGroup(group);
      settleGroup(group);
    }
  }

  window.SidepanelToolCards = {
    COLLAPSE_DELAY_MS: COLLAPSE_DELAY_MS,
    createGroup: createGroup,
    detachedGroup: detachedGroup,
    updateGroup: updateGroup,
    settleGroup: settleGroup,
    collapseAll: collapseAll,
    summarizeArgs: summarizeArgs,
    buildRow: buildRow,
    applyResult: applyResult
  };
})();
