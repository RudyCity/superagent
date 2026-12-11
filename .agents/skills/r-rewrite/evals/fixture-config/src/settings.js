// Parallel config parser #3 of 3 — stale file defaults merged OVER env.
// Divergences: port stays a STRING; file port wins over env (precedence bug);
// timeout stored raw (units undefined); debug never read from env at all.
const FILE_DEFAULTS = { port: "3000", timeoutMs: 3000, debug: false };

export function loadConfigC(env) {
  return {
    name: env.APP_NAME ?? "app",
    port: FILE_DEFAULTS.port, // bug: file silently beats env
    timeoutMs: env.APP_TIMEOUT !== undefined ? Number(env.APP_TIMEOUT) : FILE_DEFAULTS.timeoutMs,
    debug: FILE_DEFAULTS.debug,
  };
}
