/* Superagent side panel — composer input.
   Auto-resize, preset persistence, per-session draft cache, attachment helper
   and the local slash-command hint. The shell owns chat submission: this module
   never calls /api/chat and never dispatches Enter. Classic script. */

(function () {
  "use strict";

  const MAX_ATTACHMENT_BYTES = 8 * 1024 * 1024;
  const MAX_ATTACHMENTS = 4;
  const MAX_TOTAL_IMAGE_BYTES = 12 * 1024 * 1024;
  const MAX_TEXT_CHARS = 120000;
  const MAX_TOTAL_TEXT_CHARS = 240000;
  const IMAGE_MAX_EDGE = 1600;
  const IMAGE_DOWNSCALE_AFTER_BYTES = 1.5 * 1024 * 1024;
  const IMAGE_REENCODE_QUALITY = 0.86;
  const DRAFT_PREFIX = "composerDraft:";
  const PRESET_KEY = "composerPresetId";
  const DRAFT_DEBOUNCE_MS = 400;
  const DRAFT_CLEAR_DELAY_MS = 500;
  const DRAFT_CLEAR_RETRY_MS = 700;
  const DRAFT_CLEAR_ATTEMPTS = 8;
  const PRESET_WATCH_TIMEOUT_MS = 15000;
  const MAX_COMPOSER_HEIGHT = 190;
  const DEFAULT_HINT = "Enter to send · Shift+Enter for newline";
  const SLASH_HINT = "Commands: /goal /loop /resume /clear";
  const IMAGE_EXTENSION = /\.(png|jpe?g|gif|webp|bmp|svg|avif)$/i;
  const TEXT_DOCUMENT_EXTENSIONS = new Set([
    "txt", "md", "markdown", "json", "json5", "js", "mjs", "cjs", "jsx", "ts", "tsx", "css", "scss",
    "html", "htm", "xml", "yaml", "yml", "csv", "tsv", "log", "py", "sh", "rs", "go", "java", "kt",
    "c", "h", "cpp", "hpp", "cs", "rb", "php", "sql", "ini", "toml", "env", "gitignore", "dockerfile"
  ]);

  const MIME_BY_EXTENSION = {
    txt: "text/plain",
    md: "text/markdown",
    json: "application/json",
    js: "text/javascript",
    mjs: "text/javascript",
    ts: "text/plain",
    tsx: "text/plain",
    css: "text/css",
    html: "text/html",
    xml: "application/xml",
    yaml: "text/yaml",
    yml: "text/yaml",
    csv: "text/csv",
    log: "text/plain",
    png: "image/png",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    gif: "image/gif",
    webp: "image/webp",
    bmp: "image/bmp",
    svg: "image/svg+xml",
    avif: "image/avif"
  };

  let initialized = false;
  let defaultHintText = DEFAULT_HINT;
  let draftTimer = null;
  let clearTimer = null;
  let presetObserver = null;
  let presetObserverTimer = null;
  let presetSavedId = "";
  let presetTouched = false;
  let trackedSessionId = null;
  let attachments = [];
  const memoryStore = Object.create(null);

  function byId(id) {
    return document.getElementById(id);
  }

  function sa() {
    return window.SA || null;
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
        console.warn("[input] toast failed", error);
      }
    }
    console.warn("[input]", kind || "info", message);
  }

  function currentSessionId() {
    const shell = sa();
    const id = shell && shell.state ? shell.state.sessionId : null;
    return typeof id === "string" && id ? id : "";
  }

  function draftKey(sessionId) {
    return DRAFT_PREFIX + (sessionId || "pending");
  }

  /* ---------- chrome.storage.local with an in-memory fallback ---------- */

  function hasStorage() {
    try {
      return typeof chrome !== "undefined" && Boolean(chrome.storage && chrome.storage.local);
    } catch (error) {
      return false;
    }
  }

  async function storageGet(keys) {
    if (hasStorage()) {
      try {
        const stored = await chrome.storage.local.get(keys);
        if (stored && typeof stored === "object") return stored;
      } catch (error) {
        console.warn("[input] storage read failed", error);
      }
    }
    const result = {};
    for (const key of keys) {
      if (Object.prototype.hasOwnProperty.call(memoryStore, key)) result[key] = memoryStore[key];
    }
    return result;
  }

  async function storageSet(values) {
    for (const key of Object.keys(values)) memoryStore[key] = values[key];
    if (!hasStorage()) return;
    try {
      await chrome.storage.local.set(values);
    } catch (error) {
      console.warn("[input] storage write failed", error);
    }
  }

  async function storageRemove(key) {
    delete memoryStore[key];
    if (!hasStorage()) return;
    try {
      await chrome.storage.local.remove(key);
    } catch (error) {
      console.warn("[input] storage remove failed", error);
    }
  }

  /* ---------- composer value helpers ---------- */

  function getComposerValue() {
    const input = byId("chat-input");
    return input ? input.value : "";
  }

  function resizeComposer() {
    const input = byId("chat-input");
    if (!input || !input.offsetParent) return;
    input.style.height = "auto";
    const height = Math.min(input.scrollHeight || 0, MAX_COMPOSER_HEIGHT);
    input.style.height = height + "px";
  }

  function updateSlashHint() {
    const hint = byId("input-mode-hint");
    if (!hint) return;
    const value = getComposerValue();
    if (/^\s*\//.test(value)) {
      hint.textContent = SLASH_HINT;
      hint.title = "Local commands: /goal objective · /loop task · /resume · /clear";
      hint.dataset.mode = "slash";
    } else {
      hint.textContent = defaultHintText;
      hint.title = "";
      delete hint.dataset.mode;
    }
  }

  function setComposerValue(text) {
    const input = byId("chat-input");
    if (!input) return false;
    input.value = typeof text === "string" ? text : "";
    resizeComposer();
    updateSlashHint();
    if (!input.value.trim()) {
      if (draftTimer) {
        clearTimeout(draftTimer);
        draftTimer = null;
      }
      void clearDraft();
    } else {
      scheduleDraftSave();
    }
    try {
      input.dispatchEvent(new Event("input", { bubbles: true }));
    } catch (error) {
      console.warn("[input] input event dispatch failed", error);
    }
    return true;
  }

  /* ---------- per-session draft cache ---------- */

  function scheduleDraftSave() {
    if (draftTimer) clearTimeout(draftTimer);
    draftTimer = setTimeout(() => {
      draftTimer = null;
      void saveDraft();
    }, DRAFT_DEBOUNCE_MS);
  }

  async function saveDraft() {
    const input = byId("chat-input");
    if (!input) return;
    const sessionId = trackedSessionId !== null ? trackedSessionId : currentSessionId();
    const key = draftKey(sessionId);
    const text = input.value;
    if (!text.trim()) {
      await storageRemove(key);
      return;
    }
    await storageSet({ [key]: text });
  }

  async function restoreDraft() {
    const input = byId("chat-input");
    if (!input || input.value.trim()) return;
    const sessionId = trackedSessionId !== null ? trackedSessionId : currentSessionId();
    const key = draftKey(sessionId);
    const stored = await storageGet([key]);
    const text = stored && typeof stored[key] === "string" ? stored[key] : "";
    if (!text || input.value.trim()) return;
    input.value = text;
    resizeComposer();
    updateSlashHint();
  }

  async function clearDraft() {
    const sessionId = trackedSessionId !== null ? trackedSessionId : currentSessionId();
    await storageRemove(draftKey(sessionId));
  }

  function scheduleDraftClear() {
    if (clearTimer) clearTimeout(clearTimer);
    let attempts = 0;
    const check = () => {
      clearTimer = null;
      const input = byId("chat-input");
      if (!input) return;
      if (!input.value.trim()) {
        void clearDraft();
        return;
      }
      attempts += 1;
      if (attempts < DRAFT_CLEAR_ATTEMPTS) {
        clearTimer = setTimeout(check, DRAFT_CLEAR_RETRY_MS);
      }
    };
    clearTimer = setTimeout(check, DRAFT_CLEAR_DELAY_MS);
  }

  async function handleSessionChange(nextId) {
    const input = byId("chat-input");
    if (!input) return;
    const next = typeof nextId === "string" && nextId ? nextId : currentSessionId();
    if (next === trackedSessionId) {
      if (!input.value.trim()) await restoreDraft();
      return;
    }
    if (draftTimer) {
      clearTimeout(draftTimer);
      draftTimer = null;
    }
    const previous = trackedSessionId;
    const previousText = input.value;
    trackedSessionId = next;
    if (previous && previousText.trim()) await saveDraftText(previous, previousText);
    if (input.value.trim()) input.value = "";
    resizeComposer();
    updateSlashHint();
    await restoreDraft();
  }

  async function saveDraftText(sessionId, text) {
    const key = draftKey(sessionId);
    if (!String(text || "").trim()) {
      await storageRemove(key);
      return;
    }
    await storageSet({ [key]: text });
  }

  /* ---------- slash hint + composer wiring ---------- */

  function onComposerInput() {
    resizeComposer();
    updateSlashHint();
    const value = getComposerValue();
    if (!value.trim()) {
      if (draftTimer) {
        clearTimeout(draftTimer);
        draftTimer = null;
      }
      void clearDraft();
      return;
    }
    scheduleDraftSave();
  }

  function wireComposer() {
    const input = byId("chat-input");
    if (!input) return;
    const hint = byId("input-mode-hint");
    if (hint && hint.textContent && hint.textContent.trim()) {
      defaultHintText = hint.textContent.trim();
    }
    input.addEventListener("input", onComposerInput);
    input.addEventListener("paste", (event) => {
      const clipboard = event.clipboardData;
      const items = clipboard && clipboard.items ? Array.from(clipboard.items) : [];
      const files = items
        .filter((item) => item && item.kind === "file" && /^image\//i.test(item.type || ""))
        .map((item) => item.getAsFile())
        .filter(Boolean);
      if (files.length === 0) return;
      event.preventDefault();
      for (const file of files) void addAttachment(file);
    });
    input.addEventListener("keydown", (event) => {
      // Listen only: submit remains the shell's job, so Enter is never dispatched.
      if (event.key === "Enter" && !event.shiftKey && !event.isComposing) scheduleDraftClear();
    }, { passive: true });
    const composer = byId("composer");
    if (composer) composer.addEventListener("submit", scheduleDraftClear);
    const sendButton = byId("btn-send");
    if (sendButton) sendButton.addEventListener("click", scheduleDraftClear);
    window.addEventListener("resize", resizeComposer, { passive: true });
    resizeComposer();
    updateSlashHint();
  }

  /* ---------- preset persistence ---------- */

  function disconnectPresetObserver() {
    if (presetObserver) {
      presetObserver.disconnect();
      presetObserver = null;
    }
    if (presetObserverTimer) {
      clearTimeout(presetObserverTimer);
      presetObserverTimer = null;
    }
  }

  function presetExists(select, value) {
    if (!select || !value) return false;
    const options = select.options || [];
    for (let index = 0; index < options.length; index += 1) {
      if (options[index].value === value) return true;
    }
    return false;
  }

  function applySavedPreset() {
    if (presetTouched || !presetSavedId) return;
    const select = byId("input-preset-select");
    if (!presetExists(select, presetSavedId)) return;
    if (select.value !== presetSavedId) select.value = presetSavedId;
  }

  async function initPreset() {
    const select = byId("input-preset-select");
    if (!select) return;
    select.addEventListener("change", () => {
      presetTouched = true;
      presetSavedId = select.value || "";
      void storageSet({ [PRESET_KEY]: presetSavedId });
    });
    const stored = await storageGet([PRESET_KEY]);
    presetSavedId = stored && typeof stored[PRESET_KEY] === "string" ? stored[PRESET_KEY] : "";
    if (!presetSavedId) return;
    applySavedPreset();
    if (presetExists(select, presetSavedId)) return;
    if (typeof MutationObserver !== "function") return;
    presetObserver = new MutationObserver(() => {
      applySavedPreset();
      if (presetExists(select, presetSavedId)) disconnectPresetObserver();
    });
    presetObserver.observe(select, { childList: true });
    presetObserverTimer = setTimeout(disconnectPresetObserver, PRESET_WATCH_TIMEOUT_MS);
  }

  /* ---------- attachments ---------- */

  function guessMimeType(name) {
    const match = /\.([A-Za-z0-9]+)$/.exec(String(name || ""));
    const extension = match ? match[1].toLowerCase() : "";
    return MIME_BY_EXTENSION[extension] || "application/octet-stream";
  }

  function bytesLabel(bytes) {
    const value = Number(bytes) || 0;
    if (value >= 1024 * 1024) return (value / (1024 * 1024)).toFixed(1) + " MB";
    if (value >= 1024) return Math.round(value / 1024) + " KB";
    return value + " B";
  }

  function attachmentId() {
    return "att-" + Math.random().toString(36).slice(2, 10);
  }

  function readFileAsDataUrl(file) {
    return new Promise((resolve, reject) => {
      if (typeof FileReader !== "function") {
        reject(new Error("FileReader is unavailable in this context"));
        return;
      }
      const reader = new FileReader();
      reader.onerror = () => reject(new Error("Could not read " + (file.name || "file")));
      reader.onload = () => {
        const data = typeof reader.result === "string" ? reader.result : "";
        if (!data || data.indexOf("data:") !== 0) {
          reject(new Error("Could not encode " + (file.name || "file")));
          return;
        }
        resolve(data);
      };
      reader.readAsDataURL(file);
    });
  }

  function readFileAsText(file) {
    if (typeof file.text === "function") {
      return file.text().then((value) => (typeof value === "string" ? value : ""));
    }
    return new Promise((resolve, reject) => {
      if (typeof FileReader !== "function") {
        reject(new Error("FileReader is unavailable in this context"));
        return;
      }
      const reader = new FileReader();
      reader.onerror = () => reject(new Error("Could not read " + (file.name || "file")));
      reader.onload = () => resolve(typeof reader.result === "string" ? reader.result : "");
      reader.readAsText(file);
    });
  }

  function loadImageElement(dataUrl) {
    return new Promise((resolve, reject) => {
      const image = new Image();
      image.onload = () => resolve(image);
      image.onerror = () => reject(new Error("Could not decode the selected image"));
      image.src = dataUrl;
    });
  }

  async function shrinkImage(dataUrl, mimeType) {
    const image = await loadImageElement(dataUrl);
    const width = Number(image.naturalWidth) || Number(image.width) || 0;
    const height = Number(image.naturalHeight) || Number(image.height) || 0;
    if (!width || !height) return "";
    const longestEdge = Math.max(width, height);
    const scale = longestEdge > IMAGE_MAX_EDGE ? IMAGE_MAX_EDGE / longestEdge : 1;
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(width * scale));
    canvas.height = Math.max(1, Math.round(height * scale));
    const context = canvas.getContext("2d");
    if (!context) return "";
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    const encoded = mimeType === "image/png"
      ? canvas.toDataURL("image/png")
      : canvas.toDataURL("image/jpeg", IMAGE_REENCODE_QUALITY);
    return typeof encoded === "string" && encoded.indexOf("data:image/") === 0 ? encoded : "";
  }

  async function encodeImage(file, name) {
    const raw = await readFileAsDataUrl(file);
    const mimeType = typeof file.type === "string" && file.type ? file.type : guessMimeType(name);
    if (raw.length <= IMAGE_DOWNSCALE_AFTER_BYTES) return { dataUrl: raw, mimeType: mimeType };
    const shrunk = await shrinkImage(raw, mimeType);
    if (shrunk) {
      return {
        dataUrl: shrunk,
        mimeType: shrunk.indexOf("data:image/png") === 0 ? "image/png" : "image/jpeg"
      };
    }
    if (raw.length > MAX_ATTACHMENT_BYTES) {
      throw new Error(name + " is larger than the " + bytesLabel(MAX_ATTACHMENT_BYTES) + " limit and could not be resized");
    }
    return { dataUrl: raw, mimeType: mimeType };
  }

  async function encodeDocument(file, name) {
    const extension = (/\.([A-Za-z0-9]+)$/.exec(name) || [])[1] || "";
    const lower = extension.toLowerCase();
    if (!TEXT_DOCUMENT_EXTENSIONS.has(lower)) {
      throw new Error(name + " is not a text file; only text-based documents and images can be attached");
    }
    const text = await readFileAsText(file);
    if (text.indexOf("\u0000") !== -1) {
      throw new Error(name + " looks like a binary file and cannot be attached");
    }
    const truncated = text.length > MAX_TEXT_CHARS;
    const clipped = truncated
      ? text.slice(0, MAX_TEXT_CHARS) + "\n\n[truncated: only the first " + MAX_TEXT_CHARS + " characters were attached]"
      : text;
    return { text: clipped, mimeType: guessMimeType(name), chars: clipped.length, truncated: truncated };
  }

  async function createAttachment(file) {
    if (!file) throw new Error("No file selected");
    const name = String(file.name || "attachment");
    const declaredSize = Number(file.size);
    if (Number.isFinite(declaredSize) && declaredSize > MAX_ATTACHMENT_BYTES) {
      throw new Error(name + " is larger than the " + bytesLabel(MAX_ATTACHMENT_BYTES) + " limit");
    }
    const mimeType = typeof file.type === "string" && file.type ? file.type : guessMimeType(name);
    if (/^image\//i.test(mimeType) || IMAGE_EXTENSION.test(name)) {
      const encoded = await encodeImage(file, name);
      return {
        type: "image",
        kind: "image",
        name: name,
        mimeType: encoded.mimeType,
        dataUrl: encoded.dataUrl,
        size: encoded.dataUrl.length
      };
    }
    const document = await encodeDocument(file, name);
    return {
      type: "text",
      kind: "text",
      name: name,
      mimeType: document.mimeType,
      text: document.text,
      chars: document.chars,
      truncated: document.truncated,
      size: Number.isFinite(declaredSize) ? declaredSize : document.chars
    };
  }

  function ensurePicker(kind) {
    const id = kind === "image" ? "sa-attach-image-input" : "sa-attach-doc-input";
    let picker = byId(id);
    if (picker) return picker;
    picker = document.createElement("input");
    picker.type = "file";
    picker.id = id;
    picker.hidden = true;
    picker.accept = kind === "image"
      ? "image/*"
      : ".txt,.md,.markdown,.json,.json5,.js,.mjs,.cjs,.jsx,.ts,.tsx,.css,.scss,.html,.htm,.xml,.yaml,.yml,.csv,.tsv,.log,.py,.sh,.rs,.go,.java,.kt,.c,.h,.cpp,.hpp,.cs,.rb,.php,.sql,.ini,.toml";
    document.body.appendChild(picker);
    picker.addEventListener("change", () => {
      const file = picker.files && picker.files[0];
      try {
        picker.value = "";
      } catch (error) {
        // Resetting the input is best-effort.
      }
      if (file) void addAttachment(file);
    });
    return picker;
  }

  function imageBudgetUsed() {
    return attachments.reduce((total, entry) => total + (entry.kind === "image" ? entry.size || 0 : 0), 0);
  }

  function textBudgetUsed() {
    return attachments.reduce((total, entry) => total + (entry.kind === "text" ? entry.chars || 0 : 0), 0);
  }

  function attachmentLabel(attachment) {
    if (attachment.kind === "image") return "Image";
    if (attachment.kind === "tab") return "Tab";
    return "File";
  }

  function renderAttachments() {
    const host = byId("composer-chips");
    if (!host) return;
    while (host.firstChild) host.removeChild(host.firstChild);
    if (attachments.length === 0) {
      host.classList.add("hidden");
      return;
    }
    host.classList.remove("hidden");
    for (const attachment of attachments) {
      const chip = document.createElement("span");
      chip.className = "attachment-chip";
      chip.dataset.kind = attachment.kind;
      const kind = document.createElement("span");
      kind.className = "attachment-chip-kind";
      kind.textContent = attachmentLabel(attachment);
      const name = document.createElement("span");
      name.className = "attachment-chip-name";
      name.textContent = attachment.name || "attachment";
      name.title = attachment.kind === "tab" ? String(attachment.url || "") : String(attachment.name || "");
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "attachment-chip-remove";
      remove.dataset.id = attachment.id || "";
      remove.setAttribute("aria-label", "Remove " + (attachment.name || "attachment"));
      remove.textContent = "\u00d7";
      chip.appendChild(kind);
      chip.appendChild(name);
      chip.appendChild(remove);
      host.appendChild(chip);
    }
  }

  function removeAttachment(id) {
    attachments = attachments.filter((entry) => entry.id !== id);
    renderAttachments();
  }

  async function addAttachment(file) {
    if (attachments.length >= MAX_ATTACHMENTS) {
      notify("Attach at most " + MAX_ATTACHMENTS + " items per message", "warning");
      return;
    }
    try {
      const attachment = await createAttachment(file);
      if (attachment.kind === "image" && imageBudgetUsed() + attachment.size > MAX_TOTAL_IMAGE_BYTES) {
        notify("Image attachments exceed the " + bytesLabel(MAX_TOTAL_IMAGE_BYTES) + " per-message budget", "error");
        return;
      }
      if (attachment.kind === "text" && textBudgetUsed() + attachment.chars > MAX_TOTAL_TEXT_CHARS) {
        notify("Text attachments exceed the " + MAX_TOTAL_TEXT_CHARS + " character per-message budget", "error");
        return;
      }
      attachment.id = attachmentId();
      attachments.push(attachment);
      renderAttachments();
      notify("Attached " + attachment.name, "success");
    } catch (error) {
      notify("Attachment failed: " + errorMessage(error), "error");
    }
  }

  async function addTabReference() {
    const browser = window.SidepanelBrowser;
    let tab = null;
    if (browser && typeof browser.readActiveTabReference === "function") {
      try {
        tab = await browser.readActiveTabReference();
      } catch (error) {
        tab = null;
      }
    }
    if (!tab || !tab.url) {
      notify("No active tab to attach", "warning");
      return;
    }
    if (attachments.some((entry) => entry.kind === "tab" && entry.url === tab.url)) {
      notify("The current tab is already attached", "info");
      return;
    }
    attachments = attachments.filter((entry) => entry.kind !== "tab");
    attachments.push({
      id: attachmentId(),
      type: "tab",
      kind: "tab",
      name: tab.title || tab.url,
      title: tab.title || "",
      url: tab.url,
      tabId: tab.tabId == null ? null : tab.tabId,
      size: 0
    });
    renderAttachments();
    notify("Referenced the current tab", "success");
  }

  function buildMessageParts() {
    const text = getComposerValue().trim();
    const blocks = [];
    const images = [];
    for (const attachment of attachments) {
      if (attachment.kind === "image") {
        images.push({ type: "image", image: attachment.dataUrl, mimeType: attachment.mimeType });
        blocks.push("### Attached image: " + attachment.name);
      } else if (attachment.kind === "text") {
        blocks.push("### Attached file: " + attachment.name + "\n````\n" + attachment.text + "\n````");
      } else if (attachment.kind === "tab") {
        blocks.push([
          "### Current tab",
          "- Title: " + (attachment.title || "(untitled)"),
          "- URL: " + attachment.url,
          "- Tab id: " + (attachment.tabId == null ? "unavailable" : attachment.tabId),
          "",
          "Read this tab with the chrome browser-control tools when you need its page content; the page itself is not in this message."
        ].join("\n"));
      }
    }
    const composed = [text].concat(blocks).filter((part) => typeof part === "string" && part.trim()).join("\n\n");
    if (!composed && images.length === 0) return { message: "", displayText: "" };
    const labels = attachments.map((attachment) => attachmentLabel(attachment).toLowerCase() + ": " + (attachment.name || "attachment"));
    const displayText = [text, labels.length ? "[Attached \u00b7 " + labels.join(" \u00b7 ") + "]" : ""]
      .filter((part) => typeof part === "string" && part.trim())
      .join("\n\n");
    if (images.length === 0) return { message: composed, displayText: displayText };
    const parts = [{ type: "text", text: composed }];
    for (const image of images) parts.push(image);
    return { message: parts, displayText: displayText };
  }

  function wireAttachments() {
    const imageButton = byId("btn-attach-image");
    if (imageButton) {
      imageButton.addEventListener("click", () => {
        const picker = ensurePicker("image");
        if (picker) picker.click();
      });
    }
    const docButton = byId("btn-attach-doc");
    if (docButton) {
      docButton.addEventListener("click", () => {
        const picker = ensurePicker("document");
        if (picker) picker.click();
      });
    }
    const tabButton = byId("btn-attach-tab");
    if (tabButton) {
      tabButton.addEventListener("click", () => {
        void addTabReference();
      });
    }
    const chips = byId("composer-chips");
    if (chips) {
      chips.addEventListener("click", (event) => {
        const target = event.target;
        const button = target && typeof target.closest === "function" ? target.closest(".attachment-chip-remove") : null;
        if (!button) return;
        removeAttachment(button.dataset.id || "");
      });
    }
  }

  /* ---------- lifecycle ---------- */

  function init() {
    if (initialized) return;
    initialized = true;
    try {
      trackedSessionId = currentSessionId();
      wireComposer();
      wireAttachments();
      renderAttachments();
      void initPreset();
      void restoreDraft();

      const shell = sa();
      if (shell && typeof shell.on === "function") {
        shell.on("session", (sessionId) => {
          void handleSessionChange(typeof sessionId === "string" ? sessionId : "");
        });
        shell.on("workspace", () => {
          void handleSessionChange(currentSessionId());
        });
        shell.on("tab", (tab) => {
          if (tab === "chat") {
            resizeComposer();
            updateSlashHint();
          }
        });
      }
    } catch (error) {
      console.error("[input] init failed", error);
    }
  }

  window.SidepanelInput = {
    init: init,
    createAttachment: createAttachment,
    addTabReference: addTabReference,
    buildMessageParts: buildMessageParts,
    getComposerValue: getComposerValue,
    setComposerValue: setComposerValue,
    getAttachments: () => attachments.slice(),
    clearAttachments: () => {
      attachments = [];
      renderAttachments();
    }
  };
})();
