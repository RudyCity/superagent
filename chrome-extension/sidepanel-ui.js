/* Side panel chat renderer: message bubbles, streaming text, reasoning, tool
   cards, inline questions and history replay. Loaded before sidepanel.js, so
   window.SA is only touched from inside functions that run after boot. */
(function () {
  "use strict";

  const RENDER_THROTTLE_MS = 80;
  const SCROLL_STICK_PX = 60;
  const PROGRESS_TAIL_CHARS = 600;
  const MAX_ARGS_CHARS = 4000;
  const MAX_RESULT_CHARS = 16000;
  const ROLE_LABELS = { user: "You", agent: "Superagent", system: "System", error: "Error" };

  const messageText = new WeakMap();
  const scrollBound = new WeakSet();
  let currentTurn = null;
  let activeToolCards = [];
  let autoScroll = true;

  /* ---------------- environment helpers ---------------- */

  function sa() {
    return window.SA || null;
  }

  function chatContainer() {
    return document.getElementById("chat-messages");
  }

  function escapeHtml(value) {
    const api = sa();
    if (api && typeof api.escapeHtml === "function") return api.escapeHtml(value);
    return String(value == null ? "" : value)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function fallbackToEscapedText(text) {
    return escapeHtml(text).replace(/\n/g, "<br>");
  }

  function renderMarkdown(text) {
    if (!window.SidepanelMarkdown) return fallbackToEscapedText(text);
    const render = window.SidepanelMarkdown.render;
    if (typeof render !== "function") return fallbackToEscapedText(text);
    try {
      return render(String(text == null ? "" : text));
    } catch (error) {
      console.warn("[ui] markdown render failed", error);
      return fallbackToEscapedText(text);
    }
  }

  function formatDuration(ms) {
    const api = sa();
    if (api && typeof api.formatDuration === "function") {
      try {
        return api.formatDuration(ms);
      } catch (error) {
        console.warn("[ui] formatDuration failed", error);
      }
    }
    const total = Math.max(0, Number(ms) || 0);
    if (total < 1000) return Math.round(total) + "ms";
    if (total < 60000) return (total / 1000).toFixed(1) + "s";
    const minutes = Math.floor(total / 60000);
    const seconds = Math.round((total % 60000) / 1000);
    return minutes + "m " + seconds + "s";
  }

  function truncate(value, max) {
    const text = String(value == null ? "" : value);
    if (text.length <= max) return text;
    return text.slice(0, max) + "\n... (" + (text.length - max) + " more characters)";
  }

  function contentToText(content) {
    if (content == null) return "";
    if (typeof content === "string") return content;
    if (Array.isArray(content)) {
      return content
        .map((part) => (part && part.type === "text" ? String(part.text || "") : part && part.type ? "[" + part.type + "]" : ""))
        .join(" ")
        .trim();
    }
    if (typeof content === "object") {
      try {
        return JSON.stringify(content);
      } catch (error) {
        return String(content);
      }
    }
    return String(content);
  }

  async function copyToClipboard(text) {
    const value = String(text == null ? "" : text);
    if (!value) return false;
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
        await navigator.clipboard.writeText(value);
        if (window.SA && typeof window.SA.toast === "function") window.SA.toast("Copied", "success");
        return true;
      }
    } catch (error) {
      console.warn("[ui] clipboard API unavailable, using fallback", error);
    }
    try {
      const area = document.createElement("textarea");
      area.value = value;
      area.setAttribute("readonly", "");
      area.style.cssText = "position:fixed;top:0;left:0;opacity:0;pointer-events:none;";
      document.body.appendChild(area);
      area.select();
      const copied = document.execCommand("copy");
      area.remove();
      if (copied && window.SA && typeof window.SA.toast === "function") window.SA.toast("Copied", "success");
      return copied;
    } catch (error) {
      console.warn("[ui] copy fallback failed", error);
      return false;
    }
  }

  /* ---------------- scrolling ---------------- */

  function isNearBottom(element) {
    return element.scrollHeight - element.clientHeight - element.scrollTop <= SCROLL_STICK_PX;
  }

  function bindScroll() {
    const host = chatContainer();
    if (!host || scrollBound.has(host)) return;
    scrollBound.add(host);
    host.addEventListener("scroll", () => {
      autoScroll = isNearBottom(host);
    }, { passive: true });
  }

  function scrollToBottom(force) {
    const host = chatContainer();
    if (!host) return;
    if (!force && !autoScroll) return;
    try {
      host.scrollTo({ top: host.scrollHeight, behavior: "instant" });
    } catch (error) {
      host.scrollTop = host.scrollHeight;
    }
    autoScroll = true;
  }

  /* ---------------- message scaffolding ---------------- */

  function createMessage(role) {
    const element = document.createElement("div");
    element.className = "msg msg-" + role;

    const head = document.createElement("div");
    head.className = "msg-head";
    const label = document.createElement("span");
    label.textContent = ROLE_LABELS[role] || ROLE_LABELS.agent;
    head.appendChild(label);

    const body = document.createElement("div");
    body.className = "msg-body";

    const tools = document.createElement("div");
    tools.className = "msg-tools";
    const copyBtn = document.createElement("button");
    copyBtn.type = "button";
    copyBtn.className = "msg-copy-btn";
    copyBtn.textContent = "Copy";
    copyBtn.title = "Copy message text";
    copyBtn.addEventListener("click", (event) => {
      event.stopPropagation();
      const stored = messageText.get(element);
      const raw = stored && typeof stored.raw === "string" ? stored.raw : "";
      void copyToClipboard(raw || body.textContent || "");
    });
    tools.appendChild(copyBtn);

    element.appendChild(head);
    element.appendChild(body);
    element.appendChild(tools);
    return { element: element, head: head, label: label, body: body, tools: tools, copyBtn: copyBtn };
  }

  function appendMessage(role, text, opts) {
    const host = chatContainer();
    if (!host) return null;
    bindScroll();
    const normalizedRole = role === "user" || role === "agent" || role === "system" || role === "error" ? role : "system";
    if (normalizedRole === "user") finishStream({});
    const value = text == null ? "" : String(text);
    const options = opts && typeof opts === "object" ? opts : {};
    const parts = createMessage(normalizedRole);
    const element = parts.element;
    if (options.kind !== undefined && options.kind !== null && options.kind !== "") {
      const kind = String(options.kind);
      element.dataset.kind = kind;
      if (kind === "error" && normalizedRole !== "error") {
        element.classList.add("msg-error");
        parts.label.textContent = ROLE_LABELS.error;
      }
    }
    messageText.set(element, { raw: value, reasoning: "" });
    parts.body.innerHTML = renderMarkdown(value);
    host.appendChild(element);
    scrollToBottom(false);
    return element;
  }

  /* ---------------- streaming ---------------- */

  function ensureStreamMessage() {
    if (currentTurn && currentTurn.element.isConnected) return currentTurn;
    const host = chatContainer();
    if (!host) return null;
    const parts = createMessage("agent");
    parts.element.dataset.streaming = "1";
    const turn = {
      element: parts.element,
      body: parts.body,
      head: parts.head,
      blocks: [],
      currentTextBlock: null,
      textStale: true,
      reasoningEl: null,
      reasoningBodyEl: null,
      groups: [],
      activeGroup: null,
      lastRenderAt: 0,
      timer: null,
      startedAt: Date.now(),
      hasContent: false
    };
    messageText.set(parts.element, { raw: "", reasoning: "" });
    activeToolCards = [];
    host.appendChild(parts.element);
    currentTurn = turn;
    return turn;
  }

  function createTextBlock(turn) {
    const element = document.createElement("div");
    element.className = "msg-text-block";
    turn.body.appendChild(element);
    const block = { kind: "text", el: element, raw: "" };
    turn.blocks.push(block);
    turn.currentTextBlock = block;
    turn.textStale = false;
    return block;
  }

  function ensureTextBlock(turn) {
    // Text that arrives after a tool batch starts a new block below the group,
    // so prose and tool activity keep their real chronological order.
    if (turn.currentTextBlock && turn.currentTextBlock.el.isConnected && !turn.textStale) {
      return turn.currentTextBlock;
    }
    return createTextBlock(turn);
  }

  function ensureReasoningElement(turn) {
    if (turn.reasoningEl && turn.reasoningEl.isConnected) return turn.reasoningEl;
    const details = document.createElement("details");
    details.className = "reasoning";
    const summary = document.createElement("summary");
    summary.textContent = "Reasoning";
    const reasoningBody = document.createElement("div");
    reasoningBody.className = "reasoning-body";
    details.appendChild(summary);
    details.appendChild(reasoningBody);
    turn.body.insertBefore(details, turn.body.firstChild);
    turn.reasoningEl = details;
    turn.reasoningBodyEl = reasoningBody;
    return details;
  }

  function renderTurn(turn) {
    if (!turn || currentTurn !== turn) return;
    const stored = messageText.get(turn.element);
    if (!stored) return;
    const stick = autoScroll;
    for (const block of turn.blocks) {
      if (block.kind !== "text") continue;
      // Whitespace-only chunks (a lone newline before a tool call) must not
      // leave an empty paragraph above the tool group.
      block.el.innerHTML = block.raw.trim() ? renderMarkdown(block.raw) : "";
    }
    if (turn.reasoningBodyEl) turn.reasoningBodyEl.textContent = stored.reasoning;
    turn.lastRenderAt = Date.now();
    if (stick) scrollToBottom(true);
  }

  function scheduleRender(turn) {
    const elapsed = Date.now() - turn.lastRenderAt;
    if (elapsed >= RENDER_THROTTLE_MS) {
      renderTurn(turn);
      return;
    }
    if (turn.timer) return;
    turn.timer = setTimeout(() => {
      turn.timer = null;
      if (currentTurn === turn) renderTurn(turn);
    }, RENDER_THROTTLE_MS - elapsed);
  }

  function appendStream(kind, content) {
    const host = chatContainer();
    if (!host) return;
    bindScroll();
    const chunk = content == null ? "" : String(content);
    if (!chunk) return;
    const turn = ensureStreamMessage();
    if (!turn) return;
    const stored = messageText.get(turn.element);
    if (!stored) return;
    if (kind === "reasoning") {
      stored.reasoning += chunk;
      ensureReasoningElement(turn);
    } else {
      const block = ensureTextBlock(turn);
      block.raw += chunk;
      stored.raw = turn.blocks.filter((entry) => entry.kind === "text").map((entry) => entry.raw).join("");
    }
    turn.hasContent = true;
    scheduleRender(turn);
  }

  function finishStream(stats) {
    const turn = currentTurn;
    if (!turn) return;
    if (turn.timer) {
      clearTimeout(turn.timer);
      turn.timer = null;
    }
    renderTurn(turn);
    collapseToolGroups(turn);
    currentTurn = null;
    activeToolCards = [];
    if (!turn.element.isConnected) return;
    const stored = messageText.get(turn.element) || { raw: "", reasoning: "" };
    const hasToolCards = turn.groups.length > 0;
    if (!stored.raw.trim() && !stored.reasoning.trim() && !hasToolCards) {
      turn.element.remove();
      return;
    }
    delete turn.element.dataset.streaming;
    const reported = stats && Number(stats.totalTimeMs);
    const elapsed = Number.isFinite(reported) && reported > 0 ? reported : Math.max(0, Date.now() - turn.startedAt);
    if (elapsed > 0) {
      const note = document.createElement("p");
      note.className = "mono-note";
      note.textContent = "Finished in " + formatDuration(elapsed);
      turn.body.appendChild(note);
    }
    scrollToBottom(false);
  }

  /* ---------------- tool cards ---------------- */

  function formatToolArgs(args) {
    if (args == null) return "";
    if (typeof args === "string") return args;
    try {
      const json = JSON.stringify(args, null, 2);
      return typeof json === "string" ? json : String(args);
    } catch (error) {
      return String(args);
    }
  }

  function formatToolResult(result) {
    if (result == null) return "";
    if (typeof result === "string") return result;
    try {
      const json = JSON.stringify(result, null, 2);
      return typeof json === "string" ? json : String(result);
    } catch (error) {
      return String(result);
    }
  }

  /* ---------------- tool groups ---------------- */

  // Group lifecycle lives in sidepanel-toolcards.js; these wrappers keep the
  // shell call sites stable and degrade safely if the module is missing.
  function toolCardModule() {
    return window.SidepanelToolCards || null;
  }

  function createToolGroup(turn) {
    const api = toolCardModule();
    return api ? api.createGroup(turn) : null;
  }

  function updateToolGroupSummary(group) { const api = toolCardModule(); if (api && group) api.updateGroup(group); }

  function settleToolGroup(group) { const api = toolCardModule(); if (api && group) api.settleGroup(group); }

  function collapseToolGroups(turn) {
    const api = toolCardModule();
    if (api) api.collapseAll(turn);
  }

  // Row building and result rendering live in sidepanel-toolcards.js; these
  // wrappers keep the shell call sites stable.
  function summarizeToolArgs(rawArgs) {
    const api = toolCardModule();
    return api ? api.summarizeArgs(rawArgs) : "";
  }

  function buildToolCard(name, argsText, paramPreview) {
    const api = toolCardModule();
    return api ? api.buildRow(name, argsText, paramPreview) : null;
  }

  function applyToolResult(record, resultText, isError) {
    const api = toolCardModule();
    if (api) api.applyResult(record, resultText, isError);
  }

  function startToolCard(event) {
    const turn = ensureStreamMessage();
    if (!turn) return null;
    const call = event && event.toolCall && typeof event.toolCall === "object" ? event.toolCall : {};
    const name = call.name ? String(call.name) : "tool";
    const rawArgs = formatToolArgs(call.args);
    const paramPreview = summarizeToolArgs(rawArgs);
    let argsText = rawArgs;
    if (event && event.description) {
      const description = String(event.description);
      argsText = argsText ? argsText + "\n\n" + description : description;
    }
    const record = buildToolCard(name, truncate(argsText, MAX_ARGS_CHARS), paramPreview);
    if (!record) return null;
    const group = turn.activeGroup && !turn.activeGroup.settled ? turn.activeGroup : createToolGroup(turn);
    record.group = group;
    group.cards.push(record);
    group.body.appendChild(record.card);
    updateToolGroupSummary(group);
    turn.textStale = true;
    turn.hasContent = true;
    activeToolCards.push(record);
    return record;
  }

  function finishToolCard(event) {
    const result = event && event.toolResult && typeof event.toolResult === "object" ? event.toolResult : {};
    const name = String(result.name || (event && event.toolCall && event.toolCall.name) || "tool");
    let record = null;
    for (let index = 0; index < activeToolCards.length; index += 1) {
      const candidate = activeToolCards[index];
      if (candidate.card.dataset.status === "running" && candidate.name === name) {
        record = candidate;
        activeToolCards.splice(index, 1);
        break;
      }
    }
    if (!record) {
      for (let index = 0; index < activeToolCards.length; index += 1) {
        if (activeToolCards[index].card.dataset.status === "running") {
          record = activeToolCards[index];
          activeToolCards.splice(index, 1);
          break;
        }
      }
    }
    if (!record) {
      const fallbackArgs = event && event.toolCall && event.toolCall.args !== undefined ? formatToolArgs(event.toolCall.args) : "";
      record = buildToolCard(name, truncate(fallbackArgs, MAX_ARGS_CHARS));
      if (!record) return;
      const turn = ensureStreamMessage();
      if (!turn) return;
      const group = turn.activeGroup && !turn.activeGroup.settled ? turn.activeGroup : createToolGroup(turn);
      record.group = group;
      group.cards.push(record);
      group.body.appendChild(record.card);
      updateToolGroupSummary(group);
      turn.hasContent = true;
      activeToolCards = activeToolCards.filter((entry) => entry !== record);
    }
    applyToolResult(record, truncate(formatToolResult(result.result), MAX_RESULT_CHARS), result.isError === true);
    scrollToBottom(false);
  }

  function appendToolCard(phase, event) {
    if (!event || typeof event !== "object") return;
    bindScroll();
    if (phase === "end") finishToolCard(event);
    else startToolCard(event);
    scrollToBottom(false);
  }

  function updateToolProgress(text) {
    const chunk = text == null ? "" : String(text);
    if (!chunk) return;
    let record = null;
    for (let index = activeToolCards.length - 1; index >= 0; index -= 1) {
      if (activeToolCards[index].card.dataset.status === "running") {
        record = activeToolCards[index];
        break;
      }
    }
    if (!record) return;
    record.progressRaw = (record.progressRaw + (record.progressRaw ? "\n" : "") + chunk).slice(-PROGRESS_TAIL_CHARS * 4);
    const tail = record.progressRaw.slice(-PROGRESS_TAIL_CHARS);
    if (!record.progressEl) {
      const preview = document.createElement("div");
      preview.className = "tool-progress mono-note";
      preview.dataset.role = "tool-progress";
      (record.body || record.card).appendChild(preview);
      record.progressEl = preview;
    }
    record.progressEl.textContent = tail;
    if (record.group) {
      record.group.details.open = true;
      updateToolGroupSummary(record.group);
    }
    scrollToBottom(false);
  }

  /* ---------------- ask_question, inline ---------------- */

  function normalizePrompt(item) {
    const source = item && typeof item === "object" ? item : { question: item };
    const options = Array.isArray(source.options) ? source.options.map((option) => String(option)) : [];
    const inputType = source.inputType === "password" ? "password" : source.inputType === "text" ? "text" : "";
    const checked = Array.isArray(source.initialCheckedIndices)
      ? source.initialCheckedIndices.map((value) => Number(value)).filter((value) => Number.isInteger(value) && value >= 0)
      : [];
    return {
      text: source.question == null ? "" : String(source.question),
      options: options,
      multi: Boolean(source.isMultiSelect),
      inputType: inputType,
      checked: checked
    };
  }

  function normalizeQuestion(event) {
    const source = event && typeof event === "object" ? event : {};
    let prompts = [];
    if (Array.isArray(source.questions) && source.questions.length > 0) {
      prompts = source.questions.map(normalizePrompt);
    } else if (Array.isArray(source.question)) {
      prompts = source.question.map(normalizePrompt);
    } else {
      prompts = [normalizePrompt({
        question: source.question,
        options: source.options,
        isMultiSelect: source.isMultiSelect,
        inputType: source.inputType,
        initialCheckedIndices: source.initialCheckedIndices
      })];
    }
    return {
      questionId: source.questionId ? String(source.questionId) : "",
      sessionId: source.sessionId ? String(source.sessionId) : "",
      initialCheckedIndices: Array.isArray(source.initialCheckedIndices) ? source.initialCheckedIndices : [],
      prompts: prompts
    };
  }

  function renderQuestion(event) {
    const host = chatContainer();
    if (!host) return null;
    bindScroll();
    const normalized = normalizeQuestion(event);

    const wrap = document.createElement("div");
    wrap.className = "inline-question";
    wrap.setAttribute("role", "group");
    wrap.setAttribute("data.initialCheckedIndices", JSON.stringify(normalized.initialCheckedIndices));
    if (normalized.questionId) wrap.dataset.questionId = normalized.questionId;

    const hint = document.createElement("p");
    hint.className = "mono-note hidden";

    const groups = [];
    for (let index = 0; index < normalized.prompts.length; index += 1) {
      const prompt = normalized.prompts[index];
      const group = document.createElement("div");
      if (prompt.text) {
        const title = document.createElement("p");
        title.className = "msg-head";
        title.textContent = prompt.text;
        group.appendChild(title);
      }
      const entry = { prompt: prompt, inputs: [], values: [], customInput: null };
      const optionHost = prompt.options.length > 0 ? document.createElement("div") : null;
      if (optionHost) optionHost.className = "option-list";
      for (let optionIndex = 0; optionIndex < prompt.options.length; optionIndex += 1) {
        const option = prompt.options[optionIndex];
        const row = document.createElement("label");
        row.className = "option-row";
        const input = document.createElement("input");
        input.type = prompt.multi ? "checkbox" : "radio";
        input.name = "sa-question-" + index;
        input.value = String(optionIndex);
        if (prompt.checked.indexOf(optionIndex) >= 0) {
          input.checked = true;
          row.classList.add("is-selected");
        }
        input.addEventListener("change", () => {
          row.classList.toggle("is-selected", input.checked);
          if (prompt.multi) return;
          for (const peer of entry.inputs) {
            if (peer === input || !peer.checked) continue;
            peer.checked = false;
            if (peer.parentElement) peer.parentElement.classList.remove("is-selected");
          }
        });
        const optionLabel = document.createElement("span");
        optionLabel.textContent = option;
        row.appendChild(input);
        row.appendChild(optionLabel);
        optionHost.appendChild(row);
        entry.inputs.push(input);
        entry.values.push(option);
      }
      if (optionHost) group.appendChild(optionHost);
      if (prompt.inputType || prompt.options.length === 0) {
        const field = document.createElement("label");
        field.className = "field";
        const caption = document.createElement("span");
        caption.className = "field-label";
        const customInput = document.createElement("input");
        const inputType = prompt.inputType;
        customInput.type = inputType === "password" ? "password" : "text";
        customInput.className = "input input-sm";
        customInput.autocomplete = "off";
        customInput.spellcheck = false;
        if (inputType === "password") {
          caption.textContent = "Secret value";
          customInput.placeholder = "Enter the secret value";
        } else {
          caption.textContent = "Your answer";
          customInput.placeholder = "Type your answer";
        }
        field.appendChild(caption);
        field.appendChild(customInput);
        group.appendChild(field);
        entry.customInput = customInput;
      }
      groups.push(entry);
      wrap.appendChild(group);
    }

    const actions = document.createElement("div");
    actions.className = "question-actions";
    const submit = document.createElement("button");
    submit.type = "button";
    submit.className = "btn btn-sm btn-primary";
    submit.textContent = "Submit";
    actions.appendChild(submit);
    wrap.appendChild(actions);
    wrap.appendChild(hint);

    let submitting = false;
    const showHint = (message) => {
      hint.textContent = message;
      hint.classList.remove("hidden");
    };
    const clearHint = () => {
      hint.textContent = "";
      hint.classList.add("hidden");
    };
    const setDisabled = (disabled) => {
      for (const entry of groups) {
        for (const input of entry.inputs) input.disabled = disabled;
        if (entry.customInput) entry.customInput.disabled = disabled;
      }
      submit.disabled = disabled;
    };
    const describeAnswer = (answer) => (Array.isArray(answer) ? answer.map((value) => String(value)).join(", ") : String(answer == null ? "" : answer));
    const collectAnswer = () => {
      const answers = [];
      for (const entry of groups) {
        const chosen = entry.inputs.filter((input) => input.checked).map((input) => entry.values[Number(input.value)]);
        const custom = entry.customInput ? entry.customInput.value.trim() : "";
        if (entry.prompt.multi) {
          const list = chosen.slice();
          if (custom) list.push(custom);
          if (list.length === 0) {
            showHint("Select at least one option or type an answer.");
            return null;
          }
          answers.push(list);
          continue;
        }
        if (custom) {
          answers.push(custom);
          continue;
        }
        if (chosen.length > 0) {
          answers.push(chosen[0]);
          continue;
        }
        showHint("Select an option or type an answer.");
        return null;
      }
      return answers.length === 1 ? answers[0] : answers;
    };
    const markAnswered = (answer) => {
      setDisabled(true);
      submit.textContent = "Answered";
      wrap.dataset.answered = "true";
      showHint("Answer submitted: " + describeAnswer(answer));
      appendMessage("system", "Answer submitted.");
      scrollToBottom(false);
    };
    async function submitAnswers() {
      if (submitting) return;
      clearHint();
      const answer = collectAnswer();
      if (answer === null) return;
      const api = sa();
      if (!api || typeof api.apiFetch !== "function") {
        showHint("Connection is not ready. Reconnect and try again.");
        return;
      }
      submitting = true;
      setDisabled(true);
      const sessionId = normalized.sessionId || (api.state && api.state.sessionId) || api.sessionId || null;
      try {
        const response = typeof api.postQuestionAnswer === "function"
          ? await api.postQuestionAnswer(normalized.questionId, answer, sessionId)
          : await window.SA.apiFetch("/api/answer", {
            method: "POST",
            body: JSON.stringify({ questionId: normalized.questionId, answer: answer, sessionId: sessionId })
          });
        if (response && response.ok) {
          markAnswered(answer);
          return;
        }
        let detail = "";
        if (response) {
          try {
            const payload = await response.json();
            detail = payload && payload.error ? String(payload.error) : "";
          } catch (error) {
            detail = "";
          }
        }
        submitting = false;
        setDisabled(false);
        showHint("The server did not accept this answer.");
        appendMessage("system", "Answer not applied (HTTP " + (response ? response.status : 0) + ")" + (detail ? ": " + detail : ""), { kind: "error" });
      } catch (error) {
        submitting = false;
        setDisabled(false);
        showHint("Answer failed. Retry once the connection recovers.");
        appendMessage("system", "Answer failed: " + (error && error.message ? error.message : String(error)), { kind: "error" });
      }
    }
    submit.addEventListener("click", () => {
      void submitAnswers();
    });
    for (const entry of groups) {
      if (!entry.customInput) continue;
      entry.customInput.addEventListener("keydown", (keyEvent) => {
        if (keyEvent.key !== "Enter") return;
        keyEvent.preventDefault();
        void submitAnswers();
      });
    }

    host.appendChild(wrap);
    scrollToBottom(false);
    return wrap;
  }

  /* ---------------- history replay ---------------- */

  function isInjectedContextText(text) {
    const noise = window.SidepanelNoise;
    if (!noise || typeof noise.isInjectedContextText !== "function") return false;
    try {
      return noise.isInjectedContextText(text) === true;
    } catch (error) {
      console.warn("[ui] injected-context check failed", error);
      return false;
    }
  }

  function indexToolResults(messages) {
    const results = new Map();
    for (const message of messages) {
      if (!message || !Array.isArray(message.toolResults)) continue;
      for (const result of message.toolResults) {
        if (!result || !result.toolCallId) continue;
        results.set(String(result.toolCallId), result);
      }
    }
    return results;
  }

  function buildHistoryToolRecord(call, result) {
    const name = call && call.name ? String(call.name) : result && result.name ? String(result.name) : "tool";
    const argsText = call && call.args !== undefined ? truncate(formatToolArgs(call.args), MAX_ARGS_CHARS) : "";
    const record = buildToolCard(
      name,
      argsText,
      summarizeToolArgs(call && call.args !== undefined ? formatToolArgs(call.args) : "")
    );
    if (result) {
      applyToolResult(record, truncate(formatToolResult(result.result), MAX_RESULT_CHARS), result.isError === true);
    } else {
      record.card.dataset.status = "done";
      record.statusEl.textContent = "Done";
    }
    return record;
  }

  // History replays finished batches collapsed: the transcript keeps the tool
  // activity one line high until the user expands it.
  function appendHistoryToolGroup(parent, entries) {
    if (!Array.isArray(entries) || entries.length === 0) return null;
    const api = toolCardModule();
    if (!api) return null;
    const built = api.detachedGroup();
    for (const entry of entries) {
      const record = buildHistoryToolRecord(entry && entry.call, entry && entry.result);
      record.group = built.group;
      built.group.cards.push(record);
      built.group.body.appendChild(record.card);
    }
    api.updateGroup(built.group);
    built.details.open = false;
    built.details.dataset.state = "collapsed";
    parent.appendChild(built.details);
    return built.details;
  }

  function collectHistoryEntries(calls, results, resultsById, renderedCallIds) {
    const entries = [];
    for (const call of calls) {
      if (!call || typeof call !== "object") continue;
      const callId = call.id ? String(call.id) : "";
      let match = callId ? results.find((entry) => entry && String(entry.toolCallId || "") === callId) : undefined;
      if (!match && callId) match = resultsById.get(callId);
      entries.push({ call: call, result: match || undefined });
      if (callId) renderedCallIds.add(callId);
    }
    return entries;
  }

  function appendHistoryAgentMessage(host, text, calls, results, resultsById, renderedCallIds) {
    const entries = collectHistoryEntries(calls, results, resultsById, renderedCallIds);
    if (!text.trim() && entries.length === 0) return;
    const parts = createMessage("agent");
    messageText.set(parts.element, { raw: text, reasoning: "" });
    if (text.trim()) {
      const textEl = document.createElement("div");
      textEl.className = "msg-text-block";
      textEl.innerHTML = renderMarkdown(text);
      parts.body.appendChild(textEl);
    }
    appendHistoryToolGroup(parts.body, entries);
    host.appendChild(parts.element);
  }

  function appendHistoryToolMessage(host, text, results, resultsById, renderedCallIds) {
    const pending = results.filter((entry) => entry && !renderedCallIds.has(String(entry.toolCallId || "")));
    const entries = pending.map((result) => {
      if (result.toolCallId) renderedCallIds.add(String(result.toolCallId));
      return { call: { name: result.name }, result: result };
    });
    if (entries.length === 0) {
      if (!text.trim()) return;
      entries.push({ call: { name: "tool" }, result: { name: "tool", result: text, isError: false } });
    }
    const parts = createMessage("agent");
    messageText.set(parts.element, { raw: "", reasoning: "" });
    appendHistoryToolGroup(parts.body, entries);
    host.appendChild(parts.element);
  }

  function replayMessages(messages, host) {
    const resultsById = indexToolResults(messages);
    const renderedCallIds = new Set();
    for (const message of messages) {
      if (!message || typeof message !== "object") continue;
      const role = String(message.role || "");
      const text = contentToText(message.content);
      const calls = Array.isArray(message.toolCalls) ? message.toolCalls : [];
      const results = Array.isArray(message.toolResults) ? message.toolResults : [];
      if (role === "user") {
        if (text.trim() && !isInjectedContextText(text)) appendMessage("user", text);
        continue;
      }
      if (role === "system") {
        if (text.trim() && !isInjectedContextText(text)) appendMessage("system", text);
        continue;
      }
      if (role === "assistant") {
        appendHistoryAgentMessage(host, text, calls, results, resultsById, renderedCallIds);
        continue;
      }
      if (role === "tool") {
        appendHistoryToolMessage(host, text, results, resultsById, renderedCallIds);
      }
    }
  }

  function resetStream() {
    if (currentTurn && currentTurn.timer) clearTimeout(currentTurn.timer);
    currentTurn = null;
    activeToolCards = [];
  }

  async function loadHistory() {
    const api = sa();
    const host = chatContainer();
    if (!host || !api || typeof api.apiFetch !== "function") return;
    const sessionId = (api.state && api.state.sessionId) || api.sessionId || null;
    if (!sessionId) return;
    resetStream();
    let response = null;
    try {
      response = await window.SA.apiFetch("/api/history?sessionId=" + encodeURIComponent(sessionId));
    } catch (error) {
      appendMessage("system", "History unavailable: " + (error && error.message ? error.message : String(error)), { kind: "error" });
      return;
    }
    if (response && response.status === 403) {
      host.replaceChildren();
      appendMessage("system", "Chat history belongs to a different workspace. Switch workspaces to reopen it.", { kind: "error" });
      return;
    }
    if (!response || !response.ok) {
      appendMessage("system", "History request failed (HTTP " + (response ? response.status : 0) + ").", { kind: "error" });
      return;
    }
    let payload = null;
    try {
      payload = await response.json();
    } catch (error) {
      payload = null;
    }
    const messages = payload && Array.isArray(payload.messages) ? payload.messages : [];
    host.replaceChildren();
    autoScroll = true;
    replayMessages(messages, host);
    scrollToBottom(true);
  }

  window.SidepanelUI = {
    appendMessage: appendMessage,
    appendStream: appendStream,
    finishStream: finishStream,
    appendToolCard: appendToolCard,
    updateToolProgress: updateToolProgress,
    renderQuestion: renderQuestion,
    loadHistory: loadHistory,
    copyToClipboard: copyToClipboard
  };
})();
