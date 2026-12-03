(() => {
  const captureConsoleError = (args) => {
    try {
      return args.map((arg) => {
        if (arg instanceof Error) return arg.message + (arg.stack ? "\n" + arg.stack : "");
        if (typeof arg === "object" && arg !== null) {
          try {
            return JSON.stringify(arg);
          } catch {
            return String(arg);
          }
        }
        return String(arg);
      }).join(" ");
    } catch (error) {
      return "Error serializing console args: " + error.message;
    }
  };

  const originalConsoleError = console.error;
  console.error = function (...args) {
    try {
      window.dispatchEvent(new CustomEvent("superagent-console-error", {
        detail: { message: captureConsoleError(args), timestamp: Date.now() }
      }));
    } catch {
      // Diagnostics must never interrupt the page.
    }
    try {
      originalConsoleError.apply(console, args);
    } catch {
      // Preserve the original console behaviour even when apply fails.
    }
  };
})();
