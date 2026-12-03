/* Superagent side panel — composer input.
   Auto-resize, preset persistence, per-session draft cache, attachment helper
   and the local slash-command hint. The shell owns chat submission: this module
   never calls /api/chat and never dispatches Enter. Classic script. */

(function () {
  "use strict";

  const MAX_ATTACHMENT_BYTES = 8 * 1024 * 1024;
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

  function createAttachment(file) {
    return new Promise((resolve, reject) => {
      try {
        if (!file) {
          reject(new Error("No file selected"));
          return;
        }
        const name = String(file.name || "attachment");
        const declaredSize = Number(file.size);
        if (Number.isFinite(declaredSize) && declaredSize > MAX_ATTACHMENT_BYTES) {
          reject(new Error(name + " is larger than the 8 MB limit"));
          return;
        }
        if (typeof FileReader !== "function") {
          reject(new Error("FileReader is unavailable in this context"));
          return;
        }
        const mimeType = typeof file.type === "string" && file.type ? file.type : guessMimeType(name);
        const isImage = /^image\//i.test(mimeType) || IMAGE_EXTENSION.test(name);
        const reader = new FileReader();
        reader.onerror = () => reject(new Error("Could not read " + name));
        reader.onload = () => {
          const data = typeof reader.result === "string" ? reader.result : "";
          if (!data || data.indexOf("data:") !== 0) {
            reject(new Error("Could not encode " + name));
            return;
          }
          resolve({
            type: isImage ? "image" : "text",
            data: data,
            mimeType: mimeType,
            name: name
          });
        };
        reader.readAsDataURL(file);
      } catch (error) {
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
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
      : ".txt,.md,.json,.js,.mjs,.ts,.tsx,.css,.html,.xml,.yaml,.yml,.csv,.log,.pdf";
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

  async function addAttachment(file) {
    try {
      const attachment = await createAttachment(file);
      attachments.push(attachment);
      notify("Attached " + attachment.name, "success");
    } catch (error) {
      notify("Attachment failed: " + errorMessage(error), "error");
    }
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
  }

  /* ---------- lifecycle ---------- */

  function init() {
    if (initialized) return;
    initialized = true;
    try {
      trackedSessionId = currentSessionId();
      wireComposer();
      wireAttachments();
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
    getComposerValue: getComposerValue,
    setComposerValue: setComposerValue,
    getAttachments: () => attachments.slice(),
    clearAttachments: () => {
      attachments = [];
    }
  };
})();
