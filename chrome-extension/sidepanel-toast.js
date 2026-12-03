/* Side panel feedback layer: an aria-live toast stack and the shared focus
   trap for ambient overlays. Both pieces are additive and defensive; nothing
   here rewrites the shell's own handlers.

   Public surface:
     window.SidepanelToast.init()          - build the stack, attach listeners
     window.SidepanelToast.show(message, kind)
       kind: "info" | "success" | "warning" | "error"
   A legacy object form ({ kind, timeoutMs }) is also accepted so modules that
   still call window.showToast(...) keep working. */

window.SidepanelToast = (function () {
  "use strict";

  var MAX_TOASTS = 4;
  var DEFAULT_DURATION_MS = 4000;
  var ERROR_DURATION_MS = 8000;
  var COPY_RESET_MS = 1200;

  var KINDS = {
    info: { role: "status", durationMs: DEFAULT_DURATION_MS },
    success: { role: "status", durationMs: DEFAULT_DURATION_MS },
    warning: { role: "status", durationMs: DEFAULT_DURATION_MS },
    error: { role: "alert", durationMs: ERROR_DURATION_MS }
  };

  var FOCUSABLE_SELECTOR = [
    "a[href]",
    "button:not([disabled])",
    "input:not([disabled])",
    "select:not([disabled])",
    "textarea:not([disabled])",
    "summary",
    "[tabindex]:not([tabindex=\"-1\"])"
  ].join(",");

  var stack = null;
  var controllers = new Map();
  var initialized = false;
  var trap = { overlay: null, previous: null };
  var lastExternalFocus = null;

  /* ---------------- toast stack ---------------- */

  function ensureStack() {
    if (!document.body) return null;
    var existing = document.getElementById("toast-stack");
    if (existing) {
      stack = existing;
    } else {
      stack = document.createElement("div");
      stack.id = "toast-stack";
      stack.className = "toast-stack";
      document.body.appendChild(stack);
    }
    stack.setAttribute("aria-live", "polite");
    if (!stack.hasAttribute("aria-atomic")) stack.setAttribute("aria-atomic", "false");
    return stack;
  }

  function legacyCopy(value) {
    try {
      var area = document.createElement("textarea");
      area.value = value;
      area.setAttribute("readonly", "");
      area.style.position = "fixed";
      area.style.top = "-1000px";
      area.style.opacity = "0";
      document.body.appendChild(area);
      area.select();
      var copied = Boolean(document.execCommand && document.execCommand("copy"));
      document.body.removeChild(area);
      return copied;
    } catch (error) {
      return false;
    }
  }

  function copyText(value, button) {
    var text = value == null ? "" : String(value);
    function settle(ok) {
      if (!button) return;
      button.textContent = ok ? "Copied" : "Failed";
      setTimeout(function () {
        if (button.isConnected) button.textContent = "Copy";
      }, COPY_RESET_MS);
    }
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
        navigator.clipboard.writeText(text).then(function () {
          settle(true);
        }, function () {
          settle(legacyCopy(text));
        });
        return;
      }
    } catch (error) {
      // Fall through to the textarea fallback below.
    }
    settle(legacyCopy(text));
  }

  function dropOldest(target) {
    while (target.children.length > MAX_TOASTS) {
      var oldest = target.firstElementChild;
      if (!oldest) break;
      var control = controllers.get(oldest);
      if (control && typeof control.dismiss === "function") {
        control.dismiss();
      } else {
        target.removeChild(oldest);
      }
    }
  }

  function show(message, kind) {
    var target = ensureStack();
    var text = message == null ? "" : String(message);
    if (!target) {
      console.warn("[toast] no stack available", text);
      return function () {};
    }

    var options = kind && typeof kind === "object" ? kind : null;
    var requested = options ? options.kind : kind;
    var name = KINDS[requested] ? requested : "info";
    var meta = KINDS[name];

    var toast = document.createElement("div");
    toast.className = "rui-toast";
    toast.setAttribute("data-kind", name);
    toast.setAttribute("role", meta.role);

    var messageEl = document.createElement("span");
    messageEl.className = "rui-toast-msg";
    messageEl.textContent = text;

    var copy = document.createElement("button");
    copy.type = "button";
    copy.className = "rui-toast-copy";
    copy.textContent = "Copy";
    copy.setAttribute("aria-label", "Copy notification text");

    var close = document.createElement("button");
    close.type = "button";
    close.className = "rui-toast-close";
    close.textContent = "\u00d7";
    close.setAttribute("aria-label", "Dismiss notification");

    toast.appendChild(messageEl);
    toast.appendChild(copy);
    toast.appendChild(close);
    target.appendChild(toast);

    var duration = meta.durationMs;
    if (options && Number.isFinite(Number(options.timeoutMs)) && Number(options.timeoutMs) > 0) {
      duration = Number(options.timeoutMs);
    }

    var control = {
      timer: null,
      startedAt: 0,
      remaining: duration,
      dismissed: false,
      hovered: false,
      focused: false,
      dismiss: null
    };

    function dismiss() {
      if (control.dismissed) return;
      control.dismissed = true;
      if (control.timer) clearTimeout(control.timer);
      control.timer = null;
      controllers.delete(toast);
      if (toast.parentNode) toast.parentNode.removeChild(toast);
    }

    function arm() {
      if (control.dismissed || control.timer) return;
      if (control.hovered || control.focused) return;
      control.remaining = Math.max(0, control.remaining);
      control.startedAt = Date.now();
      control.timer = setTimeout(dismiss, control.remaining);
    }

    function pause() {
      if (control.dismissed || !control.timer) return;
      clearTimeout(control.timer);
      control.timer = null;
      control.remaining -= Date.now() - control.startedAt;
      if (control.remaining < 0) control.remaining = 0;
    }

    control.dismiss = dismiss;
    controllers.set(toast, control);

    copy.addEventListener("click", function () {
      copyText(text, copy);
    });
    close.addEventListener("click", dismiss);
    toast.addEventListener("mouseenter", function () {
      control.hovered = true;
      pause();
    });
    toast.addEventListener("mouseleave", function () {
      control.hovered = false;
      arm();
    });
    toast.addEventListener("focusin", function () {
      control.focused = true;
      pause();
    });
    toast.addEventListener("focusout", function (event) {
      if (toast.contains(event.relatedTarget)) return;
      control.focused = false;
      arm();
    });

    arm();
    dropOldest(target);
    return dismiss;
  }

  /* ---------------- overlay focus trap ---------------- */

  function activeOverlay() {
    var overlays = document.querySelectorAll(".overlay:not(.hidden)");
    return overlays.length ? overlays[overlays.length - 1] : null;
  }

  function isFocusable(element) {
    if (!element || element.disabled) return false;
    if (element.hidden) return false;
    if (element.getAttribute("aria-hidden") === "true") return false;
    if (element.getAttribute("tabindex") === "-1") return false;
    if (typeof element.getClientRects === "function" && element.getClientRects().length === 0) return false;
    return true;
  }

  function focusableIn(overlay) {
    if (!overlay) return [];
    var nodes = overlay.querySelectorAll(FOCUSABLE_SELECTOR);
    var items = [];
    for (var i = 0; i < nodes.length; i += 1) {
      if (isFocusable(nodes[i])) items.push(nodes[i]);
    }
    return items;
  }

  function hideOverlay(overlay) {
    if (overlay) overlay.classList.add("hidden");
  }

  function rememberPreviousFocus(overlay) {
    if (trap.previous && !trap.previous.isConnected) trap.previous = null;
    if (trap.previous) return;
    var active = document.activeElement;
    var candidate = overlay && overlay.contains(active) ? lastExternalFocus : active;
    if (!candidate || candidate === document.body) return;
    if (overlay && overlay.contains(candidate)) return;
    trap.previous = candidate;
  }

  function restoreFocus(target) {
    if (!target || !target.isConnected || typeof target.focus !== "function") return false;
    var host = target.closest ? target.closest(".overlay") : null;
    if (host && host.classList.contains("hidden")) return false;
    try {
      target.focus();
      return true;
    } catch (error) {
      return false;
    }
  }

  function syncOverlay() {
    var overlay = activeOverlay();
    if (overlay === trap.overlay) return;
    var previousOverlay = trap.overlay;
    trap.overlay = overlay;

    if (overlay) {
      if (!previousOverlay) rememberPreviousFocus(overlay);
      var active = document.activeElement;
      if (overlay.contains(active)) return;
      if (trap.previous && overlay.contains(trap.previous) && restoreFocus(trap.previous)) return;
      var items = focusableIn(overlay);
      if (items.length) {
        items[0].focus();
        return;
      }
      overlay.setAttribute("tabindex", "-1");
      try {
        overlay.focus();
      } catch (error) {
        // A dialog without focusable content stays inert; nothing else to do.
      }
      return;
    }

    if (!previousOverlay) return;
    var restore = trap.previous;
    trap.previous = null;
    if (restoreFocus(restore)) return;
    restoreFocus(lastExternalFocus);
  }

  function onDocumentFocusIn(event) {
    var element = event.target;
    if (!element || element.nodeType !== 1) return;
    if (element.closest && element.closest(".overlay")) return;
    lastExternalFocus = element;
  }

  function onDocumentKeydown(event) {
    var overlay = activeOverlay();
    if (!overlay) return;

    if (event.key === "Escape") {
      if (overlay.dataset.dismissable === "true") {
        event.preventDefault();
        hideOverlay(overlay);
      }
      return;
    }

    if (event.key !== "Tab") return;

    var items = focusableIn(overlay);
    if (items.length === 0) {
      event.preventDefault();
      return;
    }

    var first = items[0];
    var last = items[items.length - 1];
    var active = document.activeElement;

    if (!overlay.contains(active)) {
      event.preventDefault();
      first.focus();
      return;
    }
    if (event.shiftKey) {
      if (active === first || active === overlay) {
        event.preventDefault();
        last.focus();
      }
      return;
    }
    if (active === last || active === overlay) {
      event.preventDefault();
      first.focus();
    }
  }

  function onDocumentClick(event) {
    var target = event.target;
    if (!target || target.nodeType !== 1) return;
    if (!target.classList || !target.classList.contains("overlay")) return;
    if (target.classList.contains("hidden")) return;
    if (target.dataset.dismissable === "true") hideOverlay(target);
  }

  function overlayMutationRelevant(mutation) {
    if (mutation.type === "attributes") {
      var target = mutation.target;
      return Boolean(target && target.nodeType === 1 && target.classList && target.classList.contains("overlay"));
    }
    var added = mutation.addedNodes || [];
    for (var i = 0; i < added.length; i += 1) {
      var node = added[i];
      if (!node || node.nodeType !== 1) continue;
      if (node.classList.contains("overlay")) return true;
      if (node.querySelector && node.querySelector(".overlay")) return true;
    }
    return false;
  }

  function init() {
    ensureStack();
    if (initialized) return api;
    initialized = true;
    document.addEventListener("focusin", onDocumentFocusIn, true);
    document.addEventListener("keydown", onDocumentKeydown);
    document.addEventListener("click", onDocumentClick);
    if (typeof MutationObserver === "function" && document.body) {
      var observer = new MutationObserver(function (mutations) {
        for (var i = 0; i < mutations.length; i += 1) {
          if (overlayMutationRelevant(mutations[i])) {
            syncOverlay();
            return;
          }
        }
      });
      observer.observe(document.body, {
        subtree: true,
        attributes: true,
        attributeFilter: ["class"],
        childList: true
      });
    }
    syncOverlay();
    return api;
  }

  var api = {
    init: init,
    show: show
  };

  // Legacy callers still use window.showToast(message, { kind, timeoutMs }).
  window.showToast = show;

  return api;
})();
