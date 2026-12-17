/* Browser control module for the Superagent side panel. Executes server-issued browser controls
   through chrome.* and reports every outcome back to the Core. Panel-initiated controls (Vision)
   carry a local control id, bypass the capability-token check and never POST results. */
const LOCAL_CONTROL_ID = "vision-manual";
const BROWSER_RESULT_PATH = "/api/browser/result";
const BROWSER_CONSENT_TTL_MS = 60000;
const BROWSER_MAX_CHAIN_DEPTH = 3;
const BROWSER_MAX_RESULT = 20000;
const BROWSER_RESTRICTED_PREFIXES = ["chrome://", "chrome-extension://", "chrome-devtools://", "edge://", "about:", "view-source:"];
const BROWSER_SENSITIVE_ACTIONS = new Set([
  "navigate", "reload", "refresh", "back", "forward", "open", "close", "switch", "duplicate", "pin", "unpin", "mute",
  "unmute", "move", "group", "ungroup", "discard", "new_window", "close_window", "reading_list_add", "reading_list_remove",
  "group_update", "history_delete", "history_clear", "errors", "screenshot", "execute_script", "eval_js_direct"
]);
const BROWSER_PAGE_ACTIONS = new Set([
  "wait", "html", "scroll", "text", "click", "hover", "keypress", "type", "paste", "dom_info", "highlight_element",
  "show_detections", "hide_detections", "errors", "screenshot", "eval_js_direct", "execute_script"
]);
const BROWSER_TAB_REQUIRED_ACTIONS = new Set([
  "navigate", "reload", "refresh", "back", "forward", "wait", "html", "scroll", "text", "click", "hover", "keypress",
  "type", "paste", "dom_info", "highlight_element", "show_detections", "hide_detections"
]);
const browserControlConsentCache = new Map();
const browserControlInjectedTabs = new Map();
let browserModuleInitialized = false;
let browserConsentQueue = Promise.resolve();
let browserInstanceTimer = null;
let browserInstanceDetail = null;
/* ------------------------------------- helpers ------------------------------------ */

function browserModuleHelpers() {
  return window.SA && typeof window.SA === "object" ? window.SA : null;
}
function browserModuleApiFetch(path, options) {
  const helpers = browserModuleHelpers();
  return helpers && typeof helpers.apiFetch === "function" ? helpers.apiFetch(path, options) : null;
}
function browserModuleToast(message, kind) {
  const helpers = browserModuleHelpers();
  if (helpers && typeof helpers.toast === "function") helpers.toast(message, kind);
  else console.warn("[browser]", message);
}
function browserEscapeHtml(value) {
  const helpers = browserModuleHelpers();
  if (helpers && typeof helpers.escapeHtml === "function") return helpers.escapeHtml(String(value == null ? "" : value));
  return String(value == null ? "" : value).replace(/[&<>"']/g, (character) => (
    { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[character]
  ));
}
function browserElement(id) {
  return document.getElementById(id);
}
function browserErrorText(error) {
  if (!error) return "Unknown browser control error";
  const message = typeof error === "string" ? error : error.message || String(error);
  return message.startsWith("Error:") ? message : "Error: " + message;
}
function browserFail(message) {
  throw new Error(message);
}
function browserSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
}
function isLocalBrowserControl(controlId) {
  return controlId === LOCAL_CONTROL_ID;
}
/* ------------------------------------- consent ------------------------------------ */

function browserOriginOf(tab) {
  try {
    return tab && tab.url ? new URL(tab.url).origin : "browser";
  } catch (error) {
    return "browser";
  }
}
function browserConsentKey(tab, action, target, value) {
  return [tab && tab.id != null ? tab.id : "panel", browserOriginOf(tab), action, JSON.stringify([target || "", value || ""])].join("|");
}
function browserRequestConsent(tab, action, target, value) {
  if (!BROWSER_SENSITIVE_ACTIONS.has(action)) return Promise.resolve(true);
  const key = browserConsentKey(tab, action, target, value);
  const cached = browserControlConsentCache.get(key);
  if (cached && cached.expiresAt > Date.now()) return Promise.resolve(cached.allowed);
  browserControlConsentCache.delete(key);
  const runDialog = () => browserShowConsentDialog(tab, action, target, value);
  const decision = browserConsentQueue.then(runDialog, runDialog);
  browserConsentQueue = decision.then(() => undefined, () => undefined);
  return decision.then((allowed) => {
    browserControlConsentCache.set(key, { allowed, expiresAt: Date.now() + BROWSER_CONSENT_TTL_MS });
    return allowed;
  });
}
function browserShowConsentDialog(tab, action, target, value) {
  return new Promise((resolve) => {
    if (!document.body || browserElement("sa-browser-consent")) {
      resolve(false);
      return;
    }
    const make = (tag, className, text) => {
      const node = document.createElement(tag);
      if (className) node.className = className;
      if (text != null) node.textContent = text;
      return node;
    };
    const overlay = make("div", "overlay");
    overlay.id = "sa-browser-consent";
    overlay.setAttribute("role", "dialog"); overlay.setAttribute("aria-modal", "true"); overlay.setAttribute("aria-labelledby", "sa-browser-consent-title");
    const dialog = make("div", "dialog dialog-sm");
    const head = make("header", "dialog-head");
    const title = make("h2", "dialog-title", "Approve browser action");
    title.id = "sa-browser-consent-title";
    head.appendChild(title);
    const body = make("div", "dialog-body");
    body.appendChild(make("p", "dialog-copy", "The agent wants to run a sensitive browser action on this tab.")); body.appendChild(make("p", "mono-note", "Origin: " + browserOriginOf(tab)));
    const parameters = [target, value].filter(Boolean).join(" / ");
    body.appendChild(make("p", "mono-note", "Action: " + action + (parameters ? " - " + parameters.slice(0, 300) : ""))); body.appendChild(make("p", "mono-note", "Approval lasts 60 seconds for the same tab, origin, action and parameters."));
    const foot = make("footer", "dialog-foot");
    const allow = make("button", "btn btn-sm btn-primary", "Allow once");
    const cancel = make("button", "btn btn-sm btn-ghost", "Cancel");
    allow.type = "button"; cancel.type = "button";
    foot.appendChild(allow);
    foot.appendChild(cancel);
    dialog.appendChild(head); dialog.appendChild(body); dialog.appendChild(foot);
    overlay.appendChild(dialog);
    let settled = false;
    let timeoutId = null;
    const settle = (allowed) => {
      if (settled) return;
      settled = true;
      if (timeoutId) clearTimeout(timeoutId);
      document.removeEventListener("keydown", onKeyDown, true);
      overlay.remove();
      resolve(allowed);
    };
    const onKeyDown = (event) => {
      if (event.key === "Escape") { event.preventDefault(); settle(false); return; }
      if (event.key !== "Tab") return;
      event.preventDefault();
      const order = [allow, cancel];
      const next = (order.indexOf(document.activeElement) + (event.shiftKey ? order.length - 1 : 1)) % order.length;
      order[next].focus();
    };
    allow.addEventListener("click", () => settle(true));
    cancel.addEventListener("click", () => settle(false));
    document.addEventListener("keydown", onKeyDown, true);
    timeoutId = setTimeout(() => settle(false), BROWSER_CONSENT_TTL_MS);
    document.body.appendChild(overlay);
    allow.focus();
  });
}
/* --------------------------------- tab resolution -------------------------------- */

async function browserActiveTab() {
  for (const query of [{ active: true, lastFocusedWindow: true }, { active: true, currentWindow: true }, { active: true }]) {
    try {
      const tabs = await chrome.tabs.query(query);
      if (Array.isArray(tabs) && tabs.length > 0) return tabs[0];
    } catch (error) {
      // Try the next query shape; a closed window invalidates the first one.
    }
  }
  return null;
}
async function browserReadActiveTabReference() {
  const tab = await browserActiveTab();
  if (!tab) return null;
  return {
    tabId: tab.id == null ? null : tab.id,
    title: tab.title || "",
    url: tab.url || ""
  };
}
function browserParseTabId(target) {
  if (target == null || target === "") return null;
  const value = Number.parseInt(String(target), 10);
  return Number.isFinite(value) ? value : null;
}
function browserRequireInteger(rawValue, label) {
  const parsed = Number.parseInt(String(rawValue), 10);
  if (!Number.isFinite(parsed)) browserFail("Invalid " + label + ": " + rawValue);
  return parsed;
}
function browserIsRestrictedUrl(url) {
  const lower = String(url || "").toLowerCase();
  return BROWSER_RESTRICTED_PREFIXES.some((prefix) => lower.startsWith(prefix));
}
function browserAssertAllowedOnTab(action, tab) {
  if (!tab || !BROWSER_PAGE_ACTIONS.has(action) || !browserIsRestrictedUrl(tab.url)) return;
  browserFail("Cannot run '" + action + "' on a restricted page (" + (tab.url || "unknown") + "). Navigate to a regular website first.");
}
/* -------------------------------- result reporting ------------------------------- */

async function browserReportControlResult(controlId, controlToken, outcome) {
  // Panel-initiated actions have no pending server request; posting would 404.
  if (isLocalBrowserControl(controlId)) return;
  const request = browserModuleApiFetch(BROWSER_RESULT_PATH, {
    method: "POST",
    body: JSON.stringify({
      controlId,
      controlToken,
      result: outcome.ok ? outcome.result : outcome.error,
      isError: !outcome.ok
    })
  });
  if (!request) {
    console.warn("[browser] window.SA.apiFetch is unavailable; browser result not reported");
    return;
  }
  const response = await request;
  if (response && response.ok === false) console.warn("[browser] result POST rejected with HTTP " + response.status);
}
/* ---------------------------------- handleControl -------------------------------- */

async function handleControl(event) {
  const source = event && typeof event === "object" ? event : {};
  const control = {
    controlId: typeof source.controlId === "string" ? source.controlId : "",
    controlToken: typeof source.controlToken === "string" ? source.controlToken : "",
    action: typeof source.action === "string" ? source.action.trim() : "",
    target: source.target == null ? "" : String(source.target),
    value: source.value == null ? "" : String(source.value)
  };
  let outcome;
  try {
    if (!control.action) browserFail("Missing browser control action");
    if (!isLocalBrowserControl(control.controlId) && !control.controlToken) {
      browserFail("Missing browser control capability token");
    }
    const result = await browserDispatchAction(control.action, control.target, control.value, 0);
    outcome = { ok: true, action: control.action, result: typeof result === "string" ? result : String(result == null ? "" : result) };
  } catch (error) {
    outcome = { ok: false, action: control.action || null, error: browserErrorText(error) };
  }
  try {
    await browserReportControlResult(control.controlId, control.controlToken, outcome);
  } catch (error) {
    console.warn("[browser] failed to report browser control result", error);
  }
  return outcome;
}
async function executeBrowserControl(controlId, action, target, value, controlToken) {
  return handleControl({ controlId, controlToken: controlToken || "", action, target, value });
}
/* ---------------------------------- dispatch ------------------------------------- */
async function browserDispatchAction(action, target, value, depth) {
  if (typeof action !== "string" || !action) browserFail("Missing browser action");
  const tab = await browserActiveTab();
  if (!tab && BROWSER_TAB_REQUIRED_ACTIONS.has(action)) browserFail("No active tab is available for '" + action + "'");
  browserAssertAllowedOnTab(action, tab);
  const allowed = await browserRequestConsent(tab || { id: null, url: "" }, action, target, value);
  if (!allowed) browserFail("Denied by the user at the consent gate");
  return browserExecuteAction(action, target, value, tab, depth);
}
/* -------------------------------- chrome actions --------------------------------- */

function browserReadingList() {
  if (!chrome.readingList) browserFail("chrome.readingList is unavailable in this browser build; grant the readingList permission");
  return chrome.readingList;
}
function browserTabGroups() {
  if (!chrome.tabGroups) browserFail("chrome.tabGroups is unavailable; grant the tabGroups permission");
  return chrome.tabGroups;
}
function browserManagement() {
  const api = chrome.management;
  if (!api || typeof api.getAll !== "function") {
    browserFail("chrome.management is unavailable; add the 'management' permission to the extension manifest to list installed extensions");
  }
  return api;
}
function browserHistory() {
  const api = chrome.history;
  if (!api || typeof api.search !== "function") {
    browserFail("chrome.history is unavailable; add the 'history' permission to the extension manifest to use history actions");
  }
  return api;
}
function browserTabIdsFromTarget(target) {
  const ids = String(target || "").split(",").map((part) => Number.parseInt(part.trim(), 10)).filter((id) => Number.isFinite(id));
  if (ids.length === 0) browserFail("No valid tab ids in target: " + target);
  return ids;
}
function browserTabSummary(tab) {
  return {
    id: tab.id, windowId: tab.windowId, index: tab.index, title: tab.title || "", url: tab.url || "", active: Boolean(tab.active),
    pinned: Boolean(tab.pinned), muted: Boolean(tab.mutedInfo && tab.mutedInfo.muted), groupId: tab.groupId, discarded: Boolean(tab.discarded)
  };
}
async function browserExecuteAction(action, target, value, tab, depth) {
  switch (action) {
  case "top_sites":
    return JSON.stringify(await chrome.topSites.get(), null, 2);
  case "reading_list_add":
    if (!target) browserFail("reading_list_add requires a URL target");
    await browserReadingList().addEntry({ url: target, title: value || target, hasBeenRead: false });
    return "Added " + target + " to the reading list";
  case "reading_list_remove":
    if (!target) browserFail("reading_list_remove requires a URL target");
    await browserReadingList().removeEntry({ url: target });
    return "Removed " + target + " from the reading list";
  case "reading_list_get":
    return JSON.stringify(await browserReadingList().query({}), null, 2);
  case "group_update": {
    const groupId = browserRequireInteger(target, "group id");
    let update = {};
    if (value) {
      try { update = JSON.parse(value); } catch (error) { update = { title: value }; }
    }
    await browserTabGroups().update(groupId, update);
    return "Updated tab group " + groupId + " with " + JSON.stringify(update);
  }
  case "group_get": {
    const api = browserTabGroups();
    if (target) return JSON.stringify(await api.get(browserRequireInteger(target, "group id")), null, 2);
    return JSON.stringify(await api.query({}), null, 2);
  }
  case "management_list":
    return JSON.stringify(await browserManagement().getAll(), null, 2);
  case "management_get":
    if (!target) browserFail("management_get requires an extension id");
    return JSON.stringify(await browserManagement().get(target), null, 2);
  case "open": {
    const url = target || "about:blank";
    if (/^\s*javascript:/i.test(url)) browserFail("Refusing to open a javascript: URL");
    const created = await chrome.tabs.create({ url });
    return "Opened tab " + created.id + " (" + (created.url || url) + ")";
  }
  case "close": {
    const tabId = browserParseTabId(target) != null ? browserParseTabId(target) : tab && tab.id;
    if (tabId == null) browserFail("close requires a tab id target");
    await chrome.tabs.remove(tabId);
    return "Closed tab " + tabId;
  }
  case "list": {
    const tabs = await chrome.tabs.query({});
    return JSON.stringify(tabs.map(browserTabSummary), null, 2);
  }
  case "switch": {
    const updated = await chrome.tabs.update(browserRequireInteger(target, "tab id"), { active: true });
    if (updated && updated.windowId != null) {
      try { await chrome.windows.update(updated.windowId, { focused: true }); } catch (error) { /* window closing */ }
    }
    return "Switched to tab " + target;
  }
  case "duplicate": {
    const tabId = browserParseTabId(target) != null ? browserParseTabId(target) : tab && tab.id;
    if (tabId == null) browserFail("duplicate requires a tab id target");
    const duplicated = await chrome.tabs.duplicate(tabId);
    return "Duplicated tab " + tabId + " as tab " + (duplicated ? duplicated.id : "unknown");
  }
  case "pin":
  case "unpin": {
    const tabId = browserParseTabId(target) != null ? browserParseTabId(target) : tab && tab.id;
    if (tabId == null) browserFail(action + " requires a tab id target");
    await chrome.tabs.update(tabId, { pinned: action === "pin" });
    return (action === "pin" ? "Pinned" : "Unpinned") + " tab " + tabId;
  }
  case "mute":
  case "unmute": {
    const tabId = browserParseTabId(target) != null ? browserParseTabId(target) : tab && tab.id;
    if (tabId == null) browserFail(action + " requires a tab id target");
    await chrome.tabs.update(tabId, { muted: action === "mute" });
    return (action === "mute" ? "Muted" : "Unmuted") + " tab " + tabId;
  }
  case "move":
    await chrome.tabs.move(browserRequireInteger(target, "tab id"), { index: browserRequireInteger(value, "tab index") });
    return "Moved tab " + target + " to index " + value;
  case "group": {
    const tabIds = browserTabIdsFromTarget(target);
    const options = { tabIds };
    if (value) options.groupId = browserRequireInteger(value, "group id");
    const groupId = await chrome.tabs.group(options);
    return "Grouped tabs [" + tabIds.join(", ") + "] under group " + groupId;
  }
  case "ungroup": {
    const tabIds = browserTabIdsFromTarget(target);
    await chrome.tabs.ungroup(tabIds);
    return "Ungrouped tabs [" + tabIds.join(", ") + "]";
  }
  case "discard": {
    const tabId = browserParseTabId(target) != null ? browserParseTabId(target) : tab && tab.id;
    if (tabId == null) browserFail("discard requires a tab id target");
    await chrome.tabs.discard(tabId);
    return "Discarded tab " + tabId;
  }
  case "new_window": {
    const options = target ? { url: target } : {};
    const created = await chrome.windows.create(options);
    return "Created window " + (created && created.id != null ? created.id : "unknown");
  }
  case "close_window": {
    const windowId = target ? browserRequireInteger(target, "window id") : tab && tab.windowId;
    if (windowId == null) browserFail("close_window requires a window id target");
    await chrome.windows.remove(windowId);
    return "Closed window " + windowId;
  }
  case "screenshot": {
    const windowId = tab && tab.windowId != null ? tab.windowId : null;
    const dataUrl = await chrome.tabs.captureVisibleTab(windowId, { format: "png" });
    if (typeof dataUrl !== "string" || !dataUrl.startsWith("data:image/png;base64,")) {
      browserFail("Screenshot capture did not return a PNG data URL");
    }
    return dataUrl;
  }
  case "navigate":
    if (!tab) browserFail("navigate requires an active tab");
    if (!target) browserFail("navigate requires a URL target");
    if (/^\s*javascript:/i.test(target)) browserFail("Refusing to navigate to a javascript: URL");
    await chrome.tabs.update(tab.id, { url: target });
    return "Navigated to " + target;
  case "reload":
  case "refresh":
    if (!tab) browserFail("reload requires an active tab");
    await chrome.tabs.reload(tab.id, {});
    return "Reloaded tab " + tab.id;
  case "clear_cache": {
    // `chrome.browsingData` needs its own permission, so the extension clears
    // the isolated tab's HTTP cache by reloading it with `bypassCache`.
    const cacheTabId = browserParseTabId(target) != null ? browserParseTabId(target) : tab && tab.id;
    if (cacheTabId == null) browserFail("clear_cache requires an active tab or a numeric tab id target");
    await chrome.tabs.reload(cacheTabId, { bypassCache: true });
    return "Reloaded tab " + cacheTabId + " with cache bypass (per-tab cache clear)";
  }
  case "back":
    if (!tab) browserFail("back requires an active tab");
    await chrome.tabs.goBack(tab.id);
    return "Navigated back in tab " + tab.id;
  case "forward":
    if (!tab) browserFail("forward requires an active tab");
    await chrome.tabs.goForward(tab.id);
    return "Navigated forward in tab " + tab.id;
  case "history_search":
    return JSON.stringify(await browserHistory().search({ text: target || "", maxResults: value ? browserRequireInteger(value, "max results") : 100 }), null, 2);
  case "history_delete":
    if (!target) browserFail("history_delete requires a URL target");
    await browserHistory().deleteUrl({ url: target });
    return "Deleted " + target + " from browser history";
  case "history_clear":
    await browserHistory().deleteAll();
    return "Cleared browser history";
  case "errors": {
    if (!tab) browserFail("errors requires an active tab");
    await browserEnsureInjected(tab);
    const results = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: () => window.__capturedErrors || [] });
    return JSON.stringify(results && results[0] && results[0].result != null ? results[0].result : [], null, 2);
  }
  case "show_detections":
    if (!tab) browserFail("show_detections requires an active tab");
    await browserEnsureInjected(tab);
    return browserRunPageFunction(tab, browserDrawDetections, [target]);
  case "hide_detections":
    if (!tab) browserFail("hide_detections requires an active tab");
    await browserEnsureInjected(tab);
    return browserRunPageFunction(tab, browserClearDetectionOverlay, []);
  case "highlight_element":
    if (!tab) browserFail("highlight_element requires an active tab");
    await browserEnsureInjected(tab);
    return browserRunPageAction(tab, action, target, value);
  case "eval_js_direct":
  case "execute_script": {
    if (!tab) browserFail(action + " requires an active tab");
    await browserEnsureInjected(tab);
    const results = await chrome.scripting.executeScript({
      target: { tabId: tab.id }, world: "MAIN", args: [target, value], func: browserEvaluatePageScript
    });
    return browserNormalizePageResult(results && results[0] ? results[0].result : "");
  }
  case "wait":
  case "html":
  case "scroll":
  case "text":
  case "click":
  case "hover":
  case "keypress":
  case "type":
  case "paste":
  case "dom_info":
    if (!tab) browserFail(action + " requires an active tab");
    await browserEnsureInjected(tab);
    return browserRunPageAction(tab, action, target, value);
  case "execute_chain": {
    if (depth >= BROWSER_MAX_CHAIN_DEPTH) browserFail("execute_chain nesting is limited to " + BROWSER_MAX_CHAIN_DEPTH + " levels");
    let steps;
    try { steps = JSON.parse(target); } catch (error) { browserFail("execute_chain target must be a JSON array of steps"); }
    if (!Array.isArray(steps) || steps.length === 0) browserFail("execute_chain requires a non-empty JSON array of steps");
    const outcomes = [];
    for (let index = 0; index < steps.length; index += 1) {
      const step = steps[index] && typeof steps[index] === "object" ? steps[index] : {};
      if (typeof step.action !== "string" || !step.action) browserFail("Chain step " + index + " is missing an action");
      try {
        const result = await browserDispatchAction(step.action, step.target == null ? "" : String(step.target), step.value == null ? "" : String(step.value), depth + 1);
        outcomes.push({ index, action: step.action, ok: true, result });
      } catch (error) {
        browserFail("Chain failed at step " + index + " (" + step.action + "): " + browserErrorText(error));
      }
      if (index < steps.length - 1) await browserSleep(150);
    }
    return "Chain executed " + outcomes.length + " step(s): " + JSON.stringify(outcomes).slice(0, BROWSER_MAX_RESULT);
  }
  default:
    browserFail("Unknown browser action: " + action);
  }
  return "";
}
/* --------------------------------- page injection -------------------------------- */

async function browserEnsureInjected(tab) {
  if (!tab || tab.id == null) browserFail("No tab is available for page interaction");
  if (!chrome.scripting || typeof chrome.scripting.executeScript !== "function") browserFail("chrome.scripting is unavailable; grant the scripting permission");
  const cacheKey = tab.id + "|" + (tab.url || "");
  if (browserControlInjectedTabs.get(tab.id) === cacheKey) return;
  try {
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ["main-world.js"], world: "MAIN" });
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ["content.js"] });
  } catch (error) {
    browserFail("Cannot inject the page helper into this tab: " + (error.message || String(error)));
  }
  browserControlInjectedTabs.set(tab.id, cacheKey);
}
async function browserRunPageFunction(tab, func, args) {
  const results = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func, args });
  return browserNormalizePageResult(results && results[0] ? results[0].result : "");
}
async function browserRunPageAction(tab, action, target, value) {
  return browserRunPageFunction(tab, browserPageAutomation, [action, target, value]);
}
function browserNormalizePageResult(result) {
  if (typeof result === "string") {
    if (result.startsWith("Error:")) browserFail(result.slice("Error:".length).trim());
    return result;
  }
  if (result == null) return "";
  try { return JSON.stringify(result); } catch (error) { return String(result); }
}
/* ------------------------------ injected page functions -------------------------- */

async function browserPageAutomation(action, target, value) {
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
  const clean = (text) => String(text == null ? "" : text).replace(/\s+/g, " ").trim();
  const coordsPattern = /^(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)(?:\|(.+))?$/;
  const describe = (element) => {
    if (!element) return "page";
    const tag = String(element.tagName || "node").toLowerCase();
    if (element.id) return tag + "#" + element.id;
    const label = element.getAttribute
      ? element.getAttribute("aria-label") || element.getAttribute("name") || element.getAttribute("placeholder") : "";
    return label ? tag + "[" + clean(label).slice(0, 40) + "]" : tag;
  };
  const findHasText = (selector) => {
    const match = /^(.*?):has-text\(\s*(['"]?)(.*?)\2\s*\)/.exec(selector);
    if (!match) return null;
    const base = (match[1] || "*").trim() || "*";
    const needle = String(match[3] || "").toLowerCase();
    let candidates;
    try { candidates = Array.from(document.querySelectorAll(base)); } catch (error) { return null; }
    if (!needle) return candidates[0] || null;
    for (const candidate of candidates) {
      if (clean(candidate.textContent || candidate.innerText).toLowerCase().includes(needle)) return candidate;
    }
    return null;
  };
  const resolveSelector = (selector) => {
    if (!selector) return null;
    for (const part of String(selector).split(/,(?![^()]*\))/)) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      if (trimmed.includes(":has-text(")) {
        const found = findHasText(trimmed);
        if (found) return found;
        continue;
      }
      try {
        const found = document.querySelector(trimmed);
        if (found) return found;
      } catch (error) {
        // Skip an invalid selector segment and try the next one.
      }
    }
    return null;
  };
  const centerOf = (element) => { const rect = element.getBoundingClientRect(); return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }; };
  const resolveTarget = (rawTarget) => {
    const raw = clean(rawTarget);
    if (!raw) return null;
    const coords = coordsPattern.exec(raw);
    if (coords) {
      const x = Number(coords[1]);
      const y = Number(coords[2]);
      let element = document.elementFromPoint(x, y);
      if ((!element || element === document.body || element === document.documentElement) && coords[3]) {
        const fallback = resolveSelector(coords[3]);
        if (fallback) {
          const centered = centerOf(fallback);
          return { element: fallback, x: centered.x, y: centered.y, fromCoords: false };
        }
      }
      return element ? { element, x, y, fromCoords: true } : null;
    }
    const element = resolveSelector(raw);
    if (!element) return null;
    const centered = centerOf(element);
    return { element, x: centered.x, y: centered.y, fromCoords: false };
  };
  const prepare = async (element) => {
    if (!element || typeof element.scrollIntoView !== "function") return;
    const rect = element.getBoundingClientRect();
    const viewportHeight = window.innerHeight || document.documentElement.clientHeight;
    const viewportWidth = window.innerWidth || document.documentElement.clientWidth;
    if (rect.top >= 0 && rect.left >= 0 && rect.bottom <= viewportHeight && rect.right <= viewportWidth) return;
    element.scrollIntoView({ block: "center", inline: "center" });
    await sleep(120);
  };
  const setFieldValue = (element, text) => {
    const stringValue = String(text == null ? "" : text);
    const editable = element.closest ? element.closest("[contenteditable='true']") : null;
    const tag = String(element.tagName || "").toUpperCase();
    if (tag === "SELECT") {
      element.value = stringValue;
      element.dispatchEvent(new Event("input", { bubbles: true }));
      element.dispatchEvent(new Event("change", { bubbles: true }));
      return;
    }
    if (tag === "INPUT" || tag === "TEXTAREA") {
      const prototype = tag === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const descriptor = Object.getOwnPropertyDescriptor(prototype, "value");
      if (descriptor && descriptor.set) descriptor.set.call(element, stringValue);
      else element.value = stringValue;
      element.dispatchEvent(new Event("input", { bubbles: true }));
      element.dispatchEvent(new Event("change", { bubbles: true }));
      return;
    }
    if (element.isContentEditable || editable) {
      const host = element.isContentEditable ? element : editable;
      host.focus();
      const range = document.createRange();
      range.selectNodeContents(host);
      const selection = window.getSelection();
      selection.removeAllRanges(); selection.addRange(range);
      let inserted = false;
      try { inserted = document.execCommand("insertText", false, stringValue); } catch (error) { inserted = false; }
      if (!inserted) host.textContent = stringValue;
      host.dispatchEvent(new Event("input", { bubbles: true }));
      host.dispatchEvent(new Event("change", { bubbles: true }));
      return;
    }
    element.value = stringValue;
    element.dispatchEvent(new Event("input", { bubbles: true }));
    element.dispatchEvent(new Event("change", { bubbles: true }));
  };
  const buildSelector = (node) => {
    if (!node || node.nodeType !== 1) return "";
    if (node.id) {
      try { if (document.querySelectorAll("#" + node.id).length === 1) return "#" + node.id; } catch (error) { /* structural path */ }
    }
    const testId = node.getAttribute ? node.getAttribute("data-testid") : "";
    if (testId) return '[data-testid="' + testId + '"]';
    const parts = [];
    let current = node;
    while (current && current !== document.body && parts.length < 6) {
      let index = 1;
      let sibling = current.previousElementSibling;
      while (sibling) {
        if (sibling.tagName === current.tagName) index += 1;
        sibling = sibling.previousElementSibling;
      }
      parts.unshift(String(current.tagName).toLowerCase() + ":nth-of-type(" + index + ")");
      current = current.parentElement;
    }
    return parts.join(" > ");
  };
  try {
    if (action === "wait") {
      const numericTarget = Number.parseInt(target, 10);
      const numericValue = Number.parseInt(value, 10);
      if (!Number.isNaN(numericValue) && (!target || Number.isNaN(numericTarget))) {
        await sleep(numericValue);
        return "Waited for " + numericValue + "ms";
      }
      if (!Number.isNaN(numericTarget)) {
        await sleep(numericTarget);
        return "Waited for " + numericTarget + "ms";
      }
      const timeout = !Number.isNaN(numericValue) ? numericValue : 5000;
      if (target === "page_load" || target === "document_load") {
        const started = Date.now();
        while (document.readyState !== "complete") {
          if (Date.now() - started > timeout) return "Error: Timeout waiting for page load";
          await sleep(100);
        }
        return "Page loaded";
      }
      const selector = target || "body";
      const started = Date.now();
      while (Date.now() - started <= timeout) {
        if (resolveSelector(selector)) return "Element " + selector + " is present";
        await sleep(100);
      }
      return "Error: Timeout waiting for selector: " + selector;
    }
    if (action === "html") {
      if (!target) return document.documentElement ? document.documentElement.outerHTML : "";
      const element = resolveSelector(target);
      if (!element) return "Error: Element not found for selector: " + target;
      const markup = element.outerHTML || "";
      return markup.length > 200000 ? markup.slice(0, 200000) + "\n<!-- truncated -->" : markup;
    }
    if (action === "scroll") {
      const direction = String(target || "").toLowerCase();
      const halfPage = Math.round((window.innerHeight || 600) * 0.8);
      if (!direction || direction === "down") { window.scrollBy(0, halfPage); return "Scrolled page down"; }
      if (direction === "up") { window.scrollBy(0, -halfPage); return "Scrolled page up"; }
      if (direction === "top") { window.scrollTo(0, 0); return "Scrolled page to top"; }
      if (direction === "bottom") { window.scrollTo(0, document.body ? document.body.scrollHeight : 0); return "Scrolled page to bottom"; }
      const element = resolveSelector(target);
      if (!element) return "Error: Element not found for selector: " + target;
      element.scrollIntoView({ block: "center", inline: "center" });
      return "Scrolled to " + describe(element);
    }
    if (action === "text") {
      if (!target) return document.body ? String(document.body.innerText || "").slice(0, 100000) : "";
      const element = resolveSelector(target);
      if (!element) return "Error: Element not found for selector: " + target;
      return String(element.innerText || element.textContent || "").slice(0, 100000);
    }
    if (action === "dom_info") {
      const coords = coordsPattern.exec(clean(target));
      const element = coords ? document.elementFromPoint(Number(coords[1]), Number(coords[2])) : resolveSelector(target);
      if (!element) return JSON.stringify({ found: false, target: String(target || "") });
      const rect = element.getBoundingClientRect();
      return JSON.stringify({
        found: true, tagName: String(element.tagName || ""), id: element.id || null,
        role: element.getAttribute("role") || null, ariaLabel: element.getAttribute("aria-label") || null,
        placeholder: element.getAttribute("placeholder") || null, name: element.getAttribute("name") || null,
        text: clean(element.innerText || element.textContent).slice(0, 120), selector: buildSelector(element),
        isClickable: ["A", "BUTTON", "INPUT", "SELECT", "TEXTAREA", "LABEL"].includes(String(element.tagName).toUpperCase()) ||
          element.getAttribute("role") === "button",
        rect: { x: rect.left, y: rect.top, width: rect.width, height: rect.height }
      });
    }
    if (action === "highlight_element") {
      document.querySelectorAll("[data-sa-highlight]").forEach((node) => node.remove());
      if (!target || target === "clear") return "Highlight cleared";
      const resolved = resolveTarget(target);
      if (!resolved) return "Error: Element not found for target: " + target;
      if (!resolved.fromCoords) await prepare(resolved.element);
      const rect = resolved.element.getBoundingClientRect();
      const box = document.createElement("div");
      box.setAttribute("data-sa-highlight", "1");
      box.style.cssText = "position:fixed;left:" + rect.left + "px;top:" + rect.top + "px;width:" + Math.max(1, rect.width) +
        "px;height:" + Math.max(1, rect.height) + "px;border:3px dashed #fbbc05;background:rgba(251,188,5,0.15);" +
        "box-sizing:border-box;pointer-events:none;z-index:2147483645;";
      document.body.appendChild(box);
      return "Highlighted " + describe(resolved.element);
    }
    const resolved = resolveTarget(target);
    if (!resolved) return "Error: Element not found for target: " + target;
    const element = resolved.element;
    if (!resolved.fromCoords) await prepare(element);
    const centered = centerOf(element);
    const clientX = resolved.fromCoords ? resolved.x : centered.x;
    const clientY = resolved.fromCoords ? resolved.y : centered.y;
    if (action === "click") {
      element.dispatchEvent(new MouseEvent("mouseover", { bubbles: true, clientX, clientY }));
      element.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, clientX, clientY }));
      if (typeof element.focus === "function") element.focus();
      await sleep(30);
      element.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, cancelable: true, clientX, clientY }));
      const native = element.closest ? element.closest("input,textarea,button,select,a,label") : null;
      if (native && typeof native.click === "function") native.click();
      else element.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, clientX, clientY }));
      element.dispatchEvent(new Event("change", { bubbles: true }));
      return "Clicked " + describe(element);
    }
    if (action === "hover") {
      element.dispatchEvent(new MouseEvent("mouseover", { bubbles: true, clientX, clientY }));
      element.dispatchEvent(new MouseEvent("mouseenter", { bubbles: true, clientX, clientY }));
      element.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX, clientY }));
      return "Hovered over " + describe(element);
    }
    if (action === "keypress") {
      const key = value || "Enter";
      for (const type of ["keydown", "keypress", "keyup"]) {
        element.dispatchEvent(new KeyboardEvent(type, { key, bubbles: true, cancelable: true }));
      }
      if (key === "Enter" && element.closest) {
        const form = element.closest("form");
        if (form) form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      }
      return 'Pressed "' + key + '" on ' + describe(element);
    }
    if (action === "type" || action === "paste") {
      setFieldValue(element, value);
      return (action === "type" ? 'Typed "' : 'Pasted "') + String(value == null ? "" : value).slice(0, 120) +
        '" into ' + describe(element);
    }
    return "Error: Unsupported page action: " + action;
  } catch (error) {
    return "Error: " + (error && error.message ? error.message : String(error));
  }
}
function browserDrawDetections(elementsJson) {
  try {
    let elements;
    try { elements = JSON.parse(elementsJson || "[]"); } catch (error) { elements = []; }
    if (!Array.isArray(elements)) elements = [];
    const existing = document.getElementById("__sa_detr_overlay__");
    if (existing) existing.remove();
    const overlay = document.createElement("div");
    overlay.id = "__sa_detr_overlay__";
    overlay.style.cssText = "position:fixed;inset:0;pointer-events:none;z-index:2147483646;";
    const colors = { button: "#4285f4", input: "#34a853", select: "#fbbc05", checkbox: "#ea4335", link: "#9c27b0", text: "#00bcd4", image: "#ff5722", default: "#607d8b" };
    elements.forEach((element) => {
      const box = Array.isArray(element.box) ? element.box : [0, 0, 0, 0];
      const color = colors[element.label] || colors.default;
      const node = document.createElement("div");
      node.style.cssText = "position:absolute;left:" + Number(box[0] || 0) + "px;top:" + Number(box[1] || 0) + "px;width:" +
        Math.max(0, Number(box[2] || 0) - Number(box[0] || 0)) + "px;height:" + Math.max(0, Number(box[3] || 0) - Number(box[1] || 0)) +
        "px;border:2px solid " + color + ";box-sizing:border-box;pointer-events:none;";
      const tag = document.createElement("span");
      tag.style.cssText = "position:absolute;left:-2px;top:-18px;padding:1px 4px;background:" + color + ";color:#ffffff;font:10px monospace;white-space:nowrap;";
      tag.textContent = String(element.label || "element") + " " + Math.round((Number(element.score) || 0) * 100) + "%";
      node.appendChild(tag);
      overlay.appendChild(node);
    });
    document.body.appendChild(overlay);
    return "Showed " + elements.length + " detection box(es)";
  } catch (error) {
    return "Error: " + (error && error.message ? error.message : String(error));
  }
}
function browserClearDetectionOverlay() {
  const overlay = document.getElementById("__sa_detr_overlay__");
  if (overlay) overlay.remove();
  document.querySelectorAll("[data-sa-highlight]").forEach((node) => node.remove());
  return "Detection overlay hidden";
}
async function browserEvaluatePageScript(mode, payload) {
  const modeText = String(mode == null ? "" : mode);
  try {
    if (modeText === "get_html") {
      const element = payload ? document.querySelector(payload) : document.documentElement;
      return element ? element.outerHTML || "" : "Element not found";
    }
    if (modeText === "set_slate_content") {
      let data;
      try { data = JSON.parse(payload); } catch (error) { return "Error: set_slate_content needs a JSON payload with selector and text"; }
      const host = document.querySelector(data.selector);
      if (!host) return "Element not found";
      const editable = host.isContentEditable ? host : host.closest("[contenteditable='true']");
      if (!editable) return "Element is not contenteditable";
      editable.focus();
      const range = document.createRange();
      range.selectNodeContents(editable); range.collapse(false);
      const selection = window.getSelection();
      selection.removeAllRanges(); selection.addRange(range);
      document.execCommand("insertText", false, String(data.text || ""));
      editable.dispatchEvent(new Event("input", { bubbles: true }));
      return "Set editor content";
    }
    const code = modeText === "code" || modeText === "expression" ? String(payload || "") : String(payload || "") || modeText;
    if (!code.trim()) return "Error: eval_js_direct requires JavaScript code in the value field";
    let evaluated;
    try { evaluated = new Function("return (" + code + "\n);")(); } catch (expressionError) { evaluated = new Function(code)(); }
    if (evaluated && typeof evaluated.then === "function") evaluated = await evaluated;
    let serialized;
    try { serialized = JSON.stringify(evaluated); } catch (error) { serialized = String(evaluated); }
    if (serialized === undefined) serialized = String(evaluated);
    return serialized.length > 20000 ? serialized.slice(0, 20000) + " ...(truncated)" : serialized;
  } catch (error) {
    return "Error: " + (error && error.message ? error.message : String(error));
  }
}
/* ------------------------------ instance registration ---------------------------- */

async function browserResolveClientId() {
  const helpers = browserModuleHelpers();
  const inMemory = helpers && helpers.state && helpers.state.clientId;
  if (typeof inMemory === "string" && inMemory) return inMemory;
  try {
    const stored = await chrome.storage.local.get(["extensionClientId"]);
    return typeof stored.extensionClientId === "string" ? stored.extensionClientId : "";
  } catch (error) {
    return "";
  }
}
async function browserCurrentWindowId() {
  try {
    const current = await chrome.windows.getCurrent();
    return current && current.id != null ? String(current.id) : "";
  } catch (error) {
    return "";
  }
}
async function browserUpdateInstance(detail) {
  try {
    const helpers = browserModuleHelpers();
    const clientId = await browserResolveClientId();
    const windowId = detail && detail.windowId != null ? String(detail.windowId) : await browserCurrentWindowId();
    if (!clientId || !windowId) return;
    let tabTitle = detail && detail.title ? String(detail.title) : "";
    let tabUrl = detail && detail.url ? String(detail.url) : "";
    if (!tabUrl) {
      const tab = await browserActiveTab();
      tabTitle = tab && tab.title ? tab.title : tabTitle;
      tabUrl = tab && tab.url ? tab.url : tabUrl;
    }
    const request = browserModuleApiFetch("/api/browser/update-instance", {
      method: "POST",
      body: JSON.stringify({
        clientId, windowId, source: "sidepanel",
        profileName: helpers && helpers.state ? helpers.state.profileName || "" : "",
        tabTitle, tabUrl
      })
    });
    if (!request) return;
    const response = await request;
    if (response && response.ok === false) console.warn("[browser] update-instance rejected with HTTP " + response.status);
  } catch (error) {
    console.warn("[browser] update-instance failed", error);
  }
}
function browserScheduleInstanceUpdate(detail) {
  browserInstanceDetail = detail || {};
  if (browserInstanceTimer) clearTimeout(browserInstanceTimer);
  browserInstanceTimer = setTimeout(() => {
    browserInstanceTimer = null;
    const pending = browserInstanceDetail;
    browserInstanceDetail = null;
    void browserUpdateInstance(pending);
  }, 400);
}
/* ------------------------------------ macros UI ---------------------------------- */

function browserRenderMacros(macros) {
  const list = browserElement("macros-list");
  if (!list) return;
  if (!Array.isArray(macros) || macros.length === 0) {
    list.innerHTML = '<li class="list-item"><span class="list-item-main mono-note">No saved browser macros</span></li>';
    return;
  }
  list.innerHTML = macros.map((macro) => {
    const name = browserEscapeHtml(macro && macro.name ? macro.name : "Untitled macro");
    const steps = macro && Array.isArray(macro.steps) ? macro.steps.length : 0;
    const description = macro && macro.description ? browserEscapeHtml(macro.description) : "";
    const meta = description || (steps + " step" + (steps === 1 ? "" : "s"));
    return '<li class="list-item"><div class="list-item-main"><div>' + name + '</div><div class="mono-note">' +
      meta + '</div></div><span class="list-item-meta">' + steps + ' steps</span></li>';
  }).join("");
}
async function browserRefreshMacros() {
  const list = browserElement("macros-list");
  if (!list) return;
  try {
    const request = browserModuleApiFetch("/api/browser/macros");
    if (!request) {
      list.innerHTML = '<li class="list-item"><span class="list-item-main mono-note">Core connection unavailable</span></li>';
      return;
    }
    const response = await request;
    if (!response || !response.ok) browserFail("HTTP " + (response ? response.status : "unavailable"));
    const payload = await response.json();
    const macros = Array.isArray(payload) ? payload : Array.isArray(payload && payload.macros) ? payload.macros : [];
    browserRenderMacros(macros);
  } catch (error) {
    list.innerHTML = '<li class="list-item"><span class="list-item-main mono-note">Could not load macros: ' +
      browserEscapeHtml(browserErrorText(error)) + "</span></li>";
  }
}
async function browserInjectDiagnostics() {
  try {
    const tab = await browserActiveTab();
    if (!tab || tab.id == null) browserFail("No active tab to instrument");
    await browserEnsureInjected(tab);
    browserModuleToast("Console capture is active for this tab", "info");
  } catch (error) {
    browserModuleToast(browserErrorText(error), "error");
  }
}
/* ----------------------------------- bootstrap ----------------------------------- */

function browserInit() {
  if (browserModuleInitialized) return;
  browserModuleInitialized = true;
  const refreshMacros = browserElement("btn-refresh-macros");
  if (refreshMacros) refreshMacros.addEventListener("click", () => void browserRefreshMacros());
  const injectDiagnostics = browserElement("btn-inject-diagnostics");
  if (injectDiagnostics) injectDiagnostics.addEventListener("click", () => void browserInjectDiagnostics());
  try {
    chrome.tabs.onRemoved.addListener((tabId) => browserControlInjectedTabs.delete(tabId));
  } catch (error) {
    console.warn("[browser] tab lifecycle listener unavailable", error);
  }
  const helpers = browserModuleHelpers();
  if (helpers && typeof helpers.on === "function") {
    helpers.on("active-tab", (detail) => browserScheduleInstanceUpdate(detail));
    helpers.on("navigation", (detail) => browserScheduleInstanceUpdate({
      windowId: detail && detail.windowId, tabId: detail && detail.tabId,
      url: detail && detail.url, title: ""
    }));
    helpers.on("tab", (view) => {
      if (view === "macros") void browserRefreshMacros();
    });
  }
  void browserRefreshMacros();
  void browserUpdateInstance(null);
}
/* ------------------------------------ public API --------------------------------- */

window.SidepanelBrowser = {
  init: browserInit,
  handleControl,
  executeBrowserControl,
  isLocalBrowserControl,
  readActiveTabReference: browserReadActiveTabReference,
  localControlId: LOCAL_CONTROL_ID
};
// Vision and other panel widgets call this global directly.
window.executeBrowserControl = executeBrowserControl;
