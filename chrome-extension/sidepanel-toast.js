// r-ui feedback layer for the sidepanel: a small toast stack (Pillar 6, with a
// tactile copy action) plus a focus trap that keeps ambient overlays keyboard
// safe. Both are additive: nothing here changes existing handlers.

(function () {
  const KINDS = {
    success: { icon: "✓", role: "status" },
    warning: { icon: "!", role: "status" },
    error: { icon: "✕", role: "alert" },
    info: { icon: "i", role: "status" },
  };

  let stack = null;

  function ensureStack() {
    if (stack && document.body.contains(stack)) return stack;
    stack = document.createElement("div");
    stack.className = "rui-toast-stack";
    stack.setAttribute("aria-live", "polite");
    stack.setAttribute("aria-atomic", "false");
    document.body.appendChild(stack);
    return stack;
  }

  /**
   * showToast("Saved", { kind: "success", copyText: "...", timeoutMs: 4000 })
   * kind: success | warning | error | info (default info)
   */
  function showToast(message, options) {
    const opts = options || {};
    const kind = KINDS[opts.kind] ? opts.kind : "info";
    const meta = KINDS[kind];

    const toast = document.createElement("div");
    toast.className = "rui-toast rui-toast--" + kind;
    toast.setAttribute("role", meta.role);

    const icon = document.createElement("span");
    icon.className = "rui-toast-icon";
    icon.setAttribute("aria-hidden", "true");
    icon.textContent = meta.icon;

    const text = document.createElement("span");
    text.className = "rui-toast-message";
    text.textContent = String(message == null ? "" : message);

    toast.appendChild(icon);
    toast.appendChild(text);

    if (opts.actionLabel && typeof opts.onAction === "function") {
      const action = document.createElement("button");
      action.type = "button";
      action.className = "rui-toast-action";
      action.textContent = opts.actionLabel;
      action.addEventListener("click", function () {
        try {
          opts.onAction();
        } finally {
          remove();
        }
      });
      toast.appendChild(action);
    } else if (opts.copyText) {
      const copy = document.createElement("button");
      copy.type = "button";
      copy.className = "rui-toast-action";
      copy.textContent = "Copy";
      copy.addEventListener("click", function () {
        if (typeof copyToClipboard === "function") {
          copyToClipboard(opts.copyText, copy);
        } else if (navigator.clipboard) {
          navigator.clipboard.writeText(String(opts.copyText)).catch(function () {});
        }
      });
      toast.appendChild(copy);
    }

    const dismiss = document.createElement("button");
    dismiss.type = "button";
    dismiss.className = "rui-toast-dismiss";
    dismiss.setAttribute("aria-label", "Dismiss notification");
    dismiss.textContent = "×";
    dismiss.addEventListener("click", remove);
    toast.appendChild(dismiss);

    ensureStack().appendChild(toast);

    const timeoutMs = Number.isFinite(opts.timeoutMs) ? opts.timeoutMs : 4000;
    let timer = null;
    if (timeoutMs > 0) {
      timer = setTimeout(remove, timeoutMs);
    }

    function remove() {
      if (timer) clearTimeout(timer);
      if (toast.parentNode) toast.parentNode.removeChild(toast);
    }

    return remove;
  }

  window.showToast = showToast;
  window.SidepanelToast = { show: showToast };

  // ── Focus trap for ambient overlays ────────────────────────────────────
  const FOCUSABLE = [
    "button:not([disabled])",
    "[href]",
    "input:not([disabled])",
    "select:not([disabled])",
    "textarea:not([disabled])",
    '[tabindex]:not([tabindex="-1"])',
  ].join(",");

  function activeOverlay() {
    const overlays = Array.from(document.querySelectorAll(".overlay.active"));
    return overlays.length ? overlays[overlays.length - 1] : null;
  }

  function focusableItems(overlay) {
    return Array.from(overlay.querySelectorAll(FOCUSABLE)).filter(function (el) {
      return el.offsetParent !== null || el === document.activeElement;
    });
  }

  document.addEventListener("keydown", function (event) {
    const overlay = activeOverlay();
    if (!overlay) return;

    if (event.key === "Escape" && overlay.dataset.dismissable === "true") {
      event.preventDefault();
      overlay.classList.remove("active");
      return;
    }

    if (event.key !== "Tab") return;
    const items = focusableItems(overlay);
    if (items.length === 0) return;

    const first = items[0];
    const last = items[items.length - 1];
    const active = document.activeElement;

    if (!overlay.contains(active)) {
      event.preventDefault();
      first.focus();
      return;
    }
    if (event.shiftKey && active === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && active === last) {
      event.preventDefault();
      first.focus();
    }
  });

  // Move focus into an overlay the moment it opens (approval dialogs included).
  if (typeof MutationObserver === "function") {
    const observer = new MutationObserver(function () {
      const overlay = activeOverlay();
      if (!overlay || overlay.contains(document.activeElement)) return;
      const items = focusableItems(overlay);
      if (items.length) items[0].focus();
    });
    observer.observe(document.body, { subtree: true, attributes: true, attributeFilter: ["class"] });
  }
})();
