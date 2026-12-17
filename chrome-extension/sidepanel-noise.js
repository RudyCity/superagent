/* Injected-context guard for every surface that replays saved history.
   The Core prepends model-only blocks to the transcript before a turn runs:
   compaction/restoration notices and raw <relevant-memories> payloads. They are prompt material, not
   chat turns, so drawing them produces a giant "System" bubble at the top of
   a reopened chat. The TUI and T-Line already drop these lines; this module is
   the single predicate the panel uses so the rule cannot drift per renderer. */
(function () {
  "use strict";

  const INJECTED_PREFIXES = [
    "[TencentDB",
    "[Emergency",
    "[Context",
    "<relevant-memories>"
  ];

  const INJECTED_MARKERS = [
    "Emergency Summary",
    "Context Restoration"
  ];

  function isInjectedContextText(text) {
    if (typeof text !== "string") return false;
    const value = text.trim();
    if (!value) return false;
    if (INJECTED_PREFIXES.some((prefix) => value.startsWith(prefix))) return true;
    return INJECTED_MARKERS.some((marker) => value.includes(marker));
  }

  window.SidepanelNoise = {
    isInjectedContextText: isInjectedContextText
  };
})();
