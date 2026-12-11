// Parallel config parser #1 of 3 — env-only, seconds-based timeout.
// Divergences: port default 3000; timeout interpreted as SECONDS (x1000);
// debug only literal "true"; invalid port -> NaN leaks downstream.
export function loadConfigA(env) {
  return {
    name: env.APP_NAME ?? "app",
    port: Number(env.APP_PORT ?? 3000),
    timeoutMs: Number(env.APP_TIMEOUT ?? 30) * 1000,
    debug: env.APP_DEBUG === "true",
  };
}
