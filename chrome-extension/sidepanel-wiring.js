/* DOM wiring for the side panel shell. Kept separate from sidepanel.js so the
   connection/streaming spine stays small and the listener list stays reviewable. */
(function () {
  "use strict";

  function init() {
    const SA = window.SA;
    if (!SA || SA.state.wiringBound) return;
    SA.state.wiringBound = true;

    const byId = SA.byId;
    const emit = SA.emit;

    byId("tab-chat")?.addEventListener("click", () => SA.switchTab("chat"));
    for (const tab of document.querySelectorAll(".tab[data-view]")) {
      tab.addEventListener("click", () => SA.switchTab(tab.dataset.view));
    }

    byId("btn-send")?.addEventListener("click", (event) => {
      event.preventDefault();
      void SA.submitChat();
    });
    byId("btn-stop")?.addEventListener("click", () => void SA.abortTurn());
    byId("btn-retry-connect")?.addEventListener("click", () => void SA.bootSidepanel(true));

    byId("btn-toggle-token")?.addEventListener("click", () => {
      const strip = byId("token-strip");
      const expanded = strip && !strip.classList.contains("hidden");
      strip?.classList.toggle("hidden", expanded);
      byId("btn-toggle-token")?.setAttribute("aria-expanded", expanded ? "false" : "true");
      if (!expanded) byId("api-token")?.focus();
    });

    byId("btn-init")?.addEventListener("click", () => {
      void SA.connectWithToken(byId("api-token")?.value || "");
    });

    byId("remember-token")?.addEventListener("change", () => {
      void SA.writeStored({ rememberToken: Boolean(byId("remember-token")?.checked) });
    });

    byId("btn-header-settings")?.addEventListener("click", () => {
      byId("settings-overlay")?.classList.remove("hidden");
      byId("btn-close-settings")?.focus();
    });
    byId("btn-close-settings")?.addEventListener("click", () => {
      byId("settings-overlay")?.classList.add("hidden");
    });
    byId("btn-save-settings")?.addEventListener("click", () => {
      emit("settings-save");
      byId("settings-overlay")?.classList.add("hidden");
    });

    byId("btn-approve-once")?.addEventListener("click", () => void SA.resolvePermission(true));
    byId("btn-approve-session")?.addEventListener("click", () => void SA.resolvePermission("session"));
    byId("btn-deny-permission")?.addEventListener("click", () => void SA.resolvePermission(false));
    byId("btn-submit-answer")?.addEventListener("click", () => void SA.submitAnswer());

    byId("btn-switch-workspace")?.addEventListener("click", () => {
      byId("workspace-dropdown")?.classList.toggle("hidden");
    });

    byId("chat-input")?.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
        event.preventDefault();
        void SA.submitChat();
      }
    });

    document.addEventListener("keydown", (event) => {
      if (event.key !== "Escape") return;
      for (const id of ["settings-overlay", "permission-overlay", "question-overlay"]) {
        const overlay = byId(id);
        if (overlay && !overlay.classList.contains("hidden") && overlay.dataset.dismissable === "true") {
          overlay.classList.add("hidden");
        }
      }
      byId("workspace-dropdown")?.classList.add("hidden");
    });

    chrome.runtime.onMessage.addListener((message, sender) => {
      // Only trust messages that originate from this extension's own pages.
      // Without this check any content script or externally connectable page
      // could drive sidepanel state.
      if (sender?.id !== chrome.runtime.id) return undefined;
      if (message?.type === "PAGE_NAVIGATION_COMPLETE") {
        SA.state.lastNavigationUrl = message.url || "";
        emit("navigation", message);
      }
      if (message?.type === "ACTIVE_TAB_UPDATE") emit("active-tab", message);
      return undefined;
    });

    byId("chat-input")?.addEventListener("input", () => {
      const input = byId("chat-input");
      if (!input) return;
      input.style.height = "auto";
      input.style.height = Math.min(input.scrollHeight, 190) + "px";
    });
  }

  window.SidepanelWiring = { init };
})();
