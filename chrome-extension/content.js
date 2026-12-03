(() => {
  if (window.__superagentDiagnosticsInstalled) return;
  window.__superagentDiagnosticsInstalled = true;
  window.__capturedErrors = window.__capturedErrors || [];

  const MAX_ENTRIES = 100;

  const pushCapturedError = (entry) => {
    window.__capturedErrors.push(entry);
    if (window.__capturedErrors.length > MAX_ENTRIES) {
      window.__capturedErrors.splice(0, window.__capturedErrors.length - MAX_ENTRIES);
    }
  };

  window.addEventListener("error", (event) => {
    pushCapturedError({
      type: "exception",
      message: event.message,
      source: event.filename,
      line: event.lineno,
      col: event.colno,
      stack: event.error && event.error.stack ? event.error.stack : null,
      timestamp: Date.now()
    });
  });

  window.addEventListener("unhandledrejection", (event) => {
    const reason = event.reason;
    pushCapturedError({
      type: "unhandled_rejection",
      message: reason ? reason.message || String(reason) : "Unknown rejection",
      stack: reason && reason.stack ? reason.stack : null,
      timestamp: Date.now()
    });
  });

  window.addEventListener("superagent-console-error", (event) => {
    if (!event.detail) return;
    pushCapturedError({
      type: "console_error",
      message: event.detail.message,
      timestamp: event.detail.timestamp
    });
  });

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message?.type === "SUPERAGENT_DUMP_DIAGNOSTICS") {
      sendResponse({ url: location.href, errors: window.__capturedErrors.slice(-MAX_ENTRIES) });
      return undefined;
    }
    if (message?.type === "SUPERAGENT_CLEAR_DIAGNOSTICS") {
      window.__capturedErrors.length = 0;
      sendResponse({ ok: true });
    }
    return undefined;
  });
})();
