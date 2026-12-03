/* Superagent side panel — vision panel.
   Captures the active tab, asks the Core UI detector for elements and paints a
   Set-of-Mark overlay (1px boxes plus numeric badges) on a canvas. Classic
   script: transport goes through window.SA.apiFetch only; failures surface in
   #vision-meta and never throw into the chat shell. */

(function () {
  "use strict";

  const DETECTION_THRESHOLD = 0.35;
  const MAX_CANVAS_DIMENSION = 2600;
  const MAX_ELEMENTS = 1500;
  const CAPTURE_TIMEOUT_MS = 5000;

  const VISION_FIELD_LABELS = Object.freeze({
    button: "Buttons",
    field: "Fields",
    input: "Fields",
    select: "Fields",
    textarea: "Fields",
    checkbox: "Checkboxes",
    link: "Links",
    text: "Text",
    heading: "Headings",
    image: "Images",
    default: "Other"
  });

  const VISION_COLORS = Object.freeze({
    button: "#7aa2f7",
    field: "#9ece6a",
    input: "#9ece6a",
    select: "#9ece6a",
    textarea: "#9ece6a",
    checkbox: "#f7768e",
    link: "#bb9af7",
    text: "#7dcfff",
    heading: "#e0af68",
    image: "#ff9e64",
    default: "#a9b1d6"
  });

  let initialized = false;
  let elements = [];
  let currentImage = null;
  let selectedIndex = -1;
  let lastError = "";
  let detecting = false;
  let drawGeneration = 0;

  function byId(id) {
    return document.getElementById(id);
  }

  function sa() {
    return window.SA || null;
  }

  function visionEscape(value) {
    const shell = sa();
    if (shell && typeof shell.escapeHtml === "function") {
      try {
        return shell.escapeHtml(value);
      } catch (error) {
        console.warn("[vision] escapeHtml failed", error);
      }
    }
    return String(value == null ? "" : value).replace(/[&<>"']/g, (character) => ({
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;"
    })[character]);
  }

  async function readJson(response) {
    try {
      return await response.json();
    } catch (error) {
      return null;
    }
  }

  function responseError(data, response) {
    if (data && typeof data.error === "string" && data.error.trim()) return data.error.trim();
    const status = response && response.status ? response.status : 0;
    return status ? "HTTP " + status : "Network error";
  }

  function errorMessage(error) {
    if (error && typeof error.message === "string" && error.message) return error.message;
    return String(error || "Unknown error");
  }

  function groupFor(label) {
    const key = String(label || "").toLowerCase();
    return VISION_FIELD_LABELS[key] || VISION_FIELD_LABELS.default;
  }

  function groupOrder() {
    const seen = [];
    for (const name of Object.values(VISION_FIELD_LABELS)) {
      if (seen.indexOf(name) === -1) seen.push(name);
    }
    return seen;
  }

  function colorFor(label) {
    const key = String(label || "").toLowerCase();
    return VISION_COLORS[key] || VISION_COLORS.default;
  }

  function clamp(value, minimum, maximum) {
    return Math.min(maximum, Math.max(minimum, value));
  }

  function setMeta(text, isError) {
    const meta = byId("vision-meta");
    if (!meta) return;
    meta.textContent = text;
    meta.title = text;
    meta.dataset.state = isError ? "error" : "ready";
  }

  function renderNotice(host, text) {
    const row = document.createElement("li");
    row.className = "mono-note";
    row.textContent = text;
    host.appendChild(row);
  }

  function normalizeElements(raw) {
    const source = Array.isArray(raw) ? raw : [];
    const normalized = [];
    for (let index = 0; index < source.length && normalized.length < MAX_ELEMENTS; index += 1) {
      const candidate = source[index];
      if (!candidate || typeof candidate !== "object") continue;
      if (!Array.isArray(candidate.box) || candidate.box.length < 4) continue;
      const box = candidate.box.slice(0, 4).map((value) => Number(value));
      if (box.some((value) => !Number.isFinite(value))) continue;
      const left = Math.min(box[0], box[2]);
      const top = Math.min(box[1], box[3]);
      const right = Math.max(box[0], box[2]);
      const bottom = Math.max(box[1], box[3]);
      const center = Array.isArray(candidate.center) ? candidate.center.slice(0, 2).map(Number) : [];
      normalized.push({
        id: candidate.id == null ? String(normalized.length + 1) : String(candidate.id),
        label: typeof candidate.label === "string" && candidate.label.trim() ? candidate.label.trim() : "element",
        score: clamp(Number(candidate.score) || 0, 0, 1),
        box: [left, top, right, bottom],
        center: [
          Number.isFinite(center[0]) ? center[0] : (left + right) / 2,
          Number.isFinite(center[1]) ? center[1] : (top + bottom) / 2
        ]
      });
    }
    return normalized;
  }

  function screenshotToDataUrl(value) {
    const raw = typeof value === "string" ? value.trim() : "";
    if (!raw) return "";
    if (/^data:image\/(png|jpe?g|webp|gif);base64,/i.test(raw)) return raw;
    if (/^[A-Za-z0-9+/=\s]+$/.test(raw)) return "data:image/png;base64," + raw.replace(/\s+/g, "");
    return "";
  }

  function decodeImage(dataUrl) {
    return new Promise((resolve, reject) => {
      if (typeof Image !== "function") {
        reject(new Error("Image decoding is unavailable"));
        return;
      }
      const image = new Image();
      image.onload = () => resolve(image);
      image.onerror = () => reject(new Error("Screenshot could not be decoded"));
      image.src = dataUrl;
    });
  }

  function resetCanvas() {
    const canvas = byId("vision-canvas");
    if (!canvas) return;
    const context = canvas.getContext("2d");
    canvas.width = 1;
    canvas.height = 1;
    if (context) context.clearRect(0, 0, 1, 1);
  }

  function drawElementBox(context, element, index, scaleX, scaleY, highlighted) {
    const box = element.box;
    const left = Math.max(0, Math.round(box[0] * scaleX));
    const top = Math.max(0, Math.round(box[1] * scaleY));
    const width = Math.max(1, Math.round((box[2] - box[0]) * scaleX));
    const height = Math.max(1, Math.round((box[3] - box[1]) * scaleY));
    const color = colorFor(element.label);

    if (highlighted) {
      context.save();
      context.globalAlpha = 0.16;
      context.fillStyle = color;
      context.fillRect(left, top, width, height);
      context.restore();
    }

    context.lineWidth = highlighted ? 2 : 1;
    context.strokeStyle = color;
    context.strokeRect(left + 0.5, top + 0.5, width, height);

    const badgeText = String(index + 1);
    context.font = "600 11px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace";
    context.textAlign = "left";
    context.textBaseline = "middle";
    const badgeWidth = Math.max(14, Math.ceil(context.measureText(badgeText).width) + 8);
    const badgeHeight = 13;
    const badgeTop = top >= badgeHeight + 1 ? top - badgeHeight : top + 1;
    context.fillStyle = color;
    context.fillRect(left, badgeTop, badgeWidth, badgeHeight);
    context.fillStyle = "#0b0f14";
    context.fillText(badgeText, left + 4, badgeTop + badgeHeight / 2 + 0.5);
  }

  function paint(highlightIndex) {
    const canvas = byId("vision-canvas");
    if (!canvas) return;
    const context = canvas.getContext("2d");
    if (!context) return;

    if (!currentImage) {
      resetCanvas();
      return;
    }
    const naturalWidth = currentImage.naturalWidth || currentImage.width || 0;
    const naturalHeight = currentImage.naturalHeight || currentImage.height || 0;
    if (!naturalWidth || !naturalHeight) {
      resetCanvas();
      return;
    }
    const scale = Math.min(1, MAX_CANVAS_DIMENSION / Math.max(naturalWidth, naturalHeight));
    const canvasWidth = Math.max(1, Math.round(naturalWidth * scale));
    const canvasHeight = Math.max(1, Math.round(naturalHeight * scale));
    if (canvas.width !== canvasWidth || canvas.height !== canvasHeight) {
      canvas.width = canvasWidth;
      canvas.height = canvasHeight;
    }
    context.clearRect(0, 0, canvasWidth, canvasHeight);
    context.drawImage(currentImage, 0, 0, canvasWidth, canvasHeight);

    const scaleX = canvasWidth / naturalWidth;
    const scaleY = canvasHeight / naturalHeight;
    for (let index = 0; index < elements.length; index += 1) {
      drawElementBox(context, elements[index], index, scaleX, scaleY, index === highlightIndex);
    }
  }

  async function loadScreenshot(value) {
    const generation = ++drawGeneration;
    const dataUrl = screenshotToDataUrl(value);
    if (!dataUrl) {
      currentImage = null;
      resetCanvas();
      return true;
    }
    try {
      const image = await decodeImage(dataUrl);
      if (generation !== drawGeneration) return false;
      currentImage = image;
      paint(selectedIndex);
      return true;
    } catch (error) {
      if (generation !== drawGeneration) return false;
      lastError = errorMessage(error);
      currentImage = null;
      resetCanvas();
      return false;
    }
  }

  function buildElementRow(el, index) {
    const row = document.createElement("li");
    row.className = "list-item";
    row.dataset.index = String(index);
    row.tabIndex = 0;
    row.setAttribute("role", "button");
    row.innerHTML =
      '<span class="vision-marker" style="position:static;flex:0 0 auto;padding:0 4px;">' +
      (index + 1) +
      "</span>" +
      `<span class="list-item-main" title="${visionEscape(el.label)}">${visionEscape(el.label)}</span>` +
      '<span class="list-item-meta">' +
      visionEscape(Math.round(el.score * 100) + "%") +
      "</span>";
    if (index === selectedIndex) row.classList.add("is-active");
    row.addEventListener("click", () => selectElement(index));
    row.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" && event.key !== " ") return;
      event.preventDefault();
      selectElement(index);
    });
    return row;
  }

  function renderElements() {
    const host = byId("vision-elements");
    if (!host) return;
    host.textContent = "";
    if (!elements.length) {
      renderNotice(host, lastError
        ? "No elements detected. " + lastError
        : "No elements detected — run Detect UI to inspect the active tab.");
      return;
    }
    const groups = new Map();
    for (let index = 0; index < elements.length; index += 1) {
      const name = groupFor(elements[index].label);
      if (!groups.has(name)) groups.set(name, []);
      groups.get(name).push({ element: elements[index], index: index });
    }
    const ordered = [];
    for (const name of groupOrder()) {
      if (!groups.has(name)) continue;
      ordered.push({ name: name, items: groups.get(name) });
      groups.delete(name);
    }
    for (const entry of groups.entries()) ordered.push({ name: entry[0], items: entry[1] });

    const fragment = document.createDocumentFragment();
    for (const group of ordered) {
      const header = document.createElement("li");
      header.className = "mono-note";
      header.textContent = group.name + " · " + group.items.length;
      fragment.appendChild(header);
      for (const item of group.items) fragment.appendChild(buildElementRow(item.element, item.index));
    }
    host.appendChild(fragment);
  }

  function updateMeta() {
    if (!elements.length) {
      setMeta(lastError ? "No elements detected · " + lastError : "No elements detected", Boolean(lastError));
      return;
    }
    const counts = new Map();
    for (const element of elements) {
      const name = groupFor(element.label);
      counts.set(name, (counts.get(name) || 0) + 1);
    }
    const parts = [elements.length + (elements.length === 1 ? " element" : " elements")];
    for (const name of groupOrder()) {
      if (counts.has(name)) parts.push(name + " " + counts.get(name));
    }
    setMeta(parts.join(" · "));
  }

  function selectElement(index) {
    const target = Number(index);
    if (!Number.isFinite(target)) return;
    selectedIndex = target >= 0 && target < elements.length ? target : -1;
    paint(selectedIndex);
    const host = byId("vision-elements");
    if (!host) return;
    for (const row of host.querySelectorAll(".list-item[data-index]")) {
      row.classList.toggle("is-active", Number(row.dataset.index) === selectedIndex);
    }
  }

  function onCanvasClick(event) {
    if (!currentImage || !elements.length) return;
    const canvas = byId("vision-canvas");
    if (!canvas || !canvas.width || !canvas.height) return;
    const rect = canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const naturalWidth = currentImage.naturalWidth || currentImage.width || 0;
    const naturalHeight = currentImage.naturalHeight || currentImage.height || 0;
    if (!naturalWidth || !naturalHeight) return;
    const clickX = (event.clientX - rect.left) * (canvas.width / rect.width);
    const clickY = (event.clientY - rect.top) * (canvas.height / rect.height);
    const scaleX = canvas.width / naturalWidth;
    const scaleY = canvas.height / naturalHeight;
    for (let index = elements.length - 1; index >= 0; index -= 1) {
      const box = elements[index].box;
      const left = box[0] * scaleX;
      const top = box[1] * scaleY;
      const width = Math.max(1, (box[2] - box[0]) * scaleX);
      const height = Math.max(1, (box[3] - box[1]) * scaleY);
      if (clickX >= left && clickX <= left + width && clickY >= top && clickY <= top + height) {
        selectElement(index);
        return;
      }
    }
  }

  function captureVisibleTabDataUrl() {
    return new Promise((resolve) => {
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        resolve(typeof value === "string" ? value : "");
      };
      const timer = setTimeout(() => finish(""), CAPTURE_TIMEOUT_MS);
      try {
        if (typeof chrome === "undefined" || !chrome.tabs ||
          typeof chrome.tabs.captureVisibleTab !== "function") {
          clearTimeout(timer);
          finish("");
          return;
        }
        chrome.tabs.captureVisibleTab(null, { format: "png" }, (dataUrl) => {
          clearTimeout(timer);
          try {
            if (chrome.runtime && chrome.runtime.lastError) {
              finish("");
              return;
            }
          } catch (error) {
            finish("");
            return;
          }
          finish(dataUrl);
        });
      } catch (error) {
        clearTimeout(timer);
        console.warn("[vision] screenshot fallback failed", error);
        finish("");
      }
    });
  }

  function setButtonBusy(button, busy) {
    if (!button) return;
    if (!button.dataset.idleLabel) button.dataset.idleLabel = button.textContent;
    button.disabled = busy;
    button.textContent = busy ? "Detecting…" : (button.dataset.idleLabel || "Detect UI");
  }

  async function detect() {
    if (detecting) return;
    const shell = sa();
    const button = byId("btn-vision-detect");
    if (!shell || typeof shell.apiFetch !== "function") {
      setMeta("Not connected to the Core", true);
      return;
    }
    detecting = true;
    lastError = "";
    setButtonBusy(button, true);
    setMeta("Capturing the active tab…");
    let detectionError = null;
    let detected = [];
    let screenshotValue = "";
    try {
      const response = await shell.apiFetch("/api/browser/detect-ui", {
        method: "POST",
        body: JSON.stringify({ threshold: DETECTION_THRESHOLD })
      });
      const data = await readJson(response);
      if (!response.ok || !data) {
        detectionError = new Error(responseError(data, response));
      } else if (typeof data.error === "string" && data.error) {
        detectionError = new Error(data.error);
      } else {
        detected = normalizeElements(data.elements);
        screenshotValue = typeof data.screenshotBase64 === "string" ? data.screenshotBase64 : "";
      }
    } catch (error) {
      detectionError = error instanceof Error ? error : new Error(String(error));
    }

    if (detectionError) {
      lastError = errorMessage(detectionError);
      elements = [];
      selectedIndex = -1;
      const fallback = await captureVisibleTabDataUrl();
      if (fallback) {
        await loadScreenshot(fallback);
        renderElements();
        setMeta("Detection failed: " + lastError + " · screenshot captured", true);
      } else {
        currentImage = null;
        resetCanvas();
        renderElements();
        setMeta("Detection failed: " + lastError, true);
      }
      detecting = false;
      setButtonBusy(button, false);
      return;
    }

    elements = detected;
    selectedIndex = -1;
    const drawn = await loadScreenshot(screenshotValue);
    renderElements();
    if (!drawn) setMeta("Screenshot could not be decoded: " + (lastError || "unknown error"), true);
    else updateMeta();
    detecting = false;
    setButtonBusy(button, false);
  }

  function clear() {
    detecting = false;
    drawGeneration += 1;
    elements = [];
    currentImage = null;
    selectedIndex = -1;
    lastError = "";
    resetCanvas();
    renderElements();
    setMeta("No capture yet");
    setButtonBusy(byId("btn-vision-detect"), false);
  }

  /* ---------------- UI-DETR-1 model status / explicit download ---------------- */

  let modelStatusTimer = null;

  function renderModelStatus(payload) {
    const panel = byId("vision-model-panel");
    const label = byId("vision-model-status");
    const idleNote = byId("vision-idle-policy");
    const button = byId("btn-vision-model-download");
    if (!label) return;

    const idleCopy = window.SidepanelVisionIdle;
    const policy = idleCopy && typeof idleCopy.policyText === "function" ? idleCopy.policyText(payload) : "";
    if (idleNote) {
      idleNote.textContent = policy;
      idleNote.hidden = !policy;
    }

    const sizeText = payload && payload.sizeMb ? payload.sizeMb + " MB" : "~510 MB";
    if (payload && payload.downloading) {
      if (panel) panel.dataset.state = "downloading";
      label.textContent = "Vision model: downloading " + sizeText + "…";
      if (button) {
        button.classList.remove("hidden");
        button.disabled = true;
        button.textContent = "Downloading…";
      }
      return;
    }
    if (payload && payload.weightsReady) {
      if (panel) panel.dataset.state = payload.daemonAsleep === true ? "asleep" : "ready";
      const daemon = payload.daemonHealthy
        ? (payload.daemonAsleep === true ? "daemon asleep (wakes on next detection)" : "daemon ready")
        : "daemon starts on demand";
      label.textContent = "Vision model: cached (" + sizeText + ") · " + daemon;
      if (button) {
        button.disabled = false;
        button.classList.add("hidden");
      }
      return;
    }
    if (panel) panel.dataset.state = "missing";
    const pythonHint = payload && payload.python ? "python " + payload.pythonVersion : "no Python 3.10-3.13";
    label.textContent = "Vision model: not downloaded (" + sizeText + ") · " + pythonHint + " · DOM engine still works";
    if (button) {
      button.classList.remove("hidden");
      button.disabled = false;
      button.textContent = "Download model (" + sizeText + ")";
    }
  }

  async function loadModelStatus() {
    const shell = sa();
    if (!shell || typeof shell.apiFetch !== "function") return null;
    try {
      const response = await shell.apiFetch("/api/browser/vision-model/status");
      const payload = await readJson(response);
      if (!response.ok) throw new Error(responseError(payload, response));
      renderModelStatus(payload);
      return payload;
    } catch (error) {
      setMeta("Vision model status unavailable: " + errorMessage(error), true);
      return null;
    }
  }

  function scheduleModelPoll() {
    if (modelStatusTimer) clearTimeout(modelStatusTimer);
    modelStatusTimer = setTimeout(async () => {
      modelStatusTimer = null;
      const payload = await loadModelStatus();
      if (payload && payload.downloading) return scheduleModelPoll();
      const shell = sa();
      if (payload && payload.weightsReady) {
        if (shell && typeof shell.toast === "function") shell.toast("UI-DETR-1 model ready", "success");
        return;
      }
      if (payload && payload.lastError) setMeta("Model download failed: " + payload.lastError, true);
    }, 3000);
  }

  async function downloadModel() {
    const shell = sa();
    if (!shell || typeof shell.apiFetch !== "function") return;
    const button = byId("btn-vision-model-download");
    if (button) {
      button.disabled = true;
      button.textContent = "Starting…";
    }
    try {
      const response = await shell.apiFetch("/api/browser/vision-model/download", { method: "POST" });
      const payload = await readJson(response);
      if (response.status === 409 || response.status === 400) {
        const reason = payload && (payload.reason || payload.error || payload.hint);
        setMeta(reason ? String(reason) : "Download unavailable", true);
        if (button) {
          button.disabled = false;
          button.textContent = "Download model";
        }
        return;
      }
      if (shell.toast) {
        shell.toast(payload && payload.message ? String(payload.message) : "Downloading vision model…", "info");
      }
      scheduleModelPoll();
    } catch (error) {
      setMeta("Model download failed: " + errorMessage(error), true);
      if (button) button.disabled = false;
    }
  }

  function initModelPanel() {
    const button = byId("btn-vision-model-download");
    if (button) button.addEventListener("click", () => void downloadModel());
    void loadModelStatus().then((payload) => {
      if (payload && payload.downloading) scheduleModelPoll();
    });
  }

  function init() {
    if (initialized) return;
    initialized = true;
    try {
      const detectButton = byId("btn-vision-detect");
      if (detectButton) {
        detectButton.dataset.idleLabel = detectButton.textContent || "Detect UI";
        detectButton.addEventListener("click", () => void detect());
      }
      const clearButton = byId("btn-vision-clear");
      if (clearButton) clearButton.addEventListener("click", clear);
      const canvas = byId("vision-canvas");
      if (canvas) canvas.addEventListener("click", onCanvasClick);
      initModelPanel();
      renderElements();
      setMeta("No capture yet");
    } catch (error) {
      console.error("[vision] init failed", error);
    }
  }

  window.SidepanelVision = {
    init: init,
    detect: detect,
    clear: clear,
    loadModelStatus: loadModelStatus,
    downloadModel: downloadModel
  };
})();
