/**
 * teamHeartbeat.ts — keep a claimed task leased while the worker is alive.
 *
 * Step- and batch-based renewal still leaves one window: a single tool call (a
 * long build, a slow test suite) can outlive the lease on its own. This timer
 * renews on a wall-clock interval independent of the agent loop, so a claim
 * never expires under a worker that is still working.
 *
 * The module holds no store import: the tick loads the store lazily, so a
 * session without a board never pays for the SQLite graph and no import cycle
 * reaches the tool layer. Timers are unref'd and never hold the process open.
 */
const timers = new Map<string, ReturnType<typeof setInterval>>();

/** Renew at half the lease, so two beats land before a sweep could take it. */
export function heartbeatIntervalMs(leaseMs: number): number {
  return Math.max(1_000, Math.floor(Math.max(leaseMs, 2_000) / 2));
}

export interface TeamHeartbeatOptions {
  /** Lease length to ask for on every renewal. */
  leaseMs: number;
  /** Override the computed interval (tests use a short one). */
  intervalMs?: number;
}

export function startTeamHeartbeat(teamId: string, agentId: string, options: TeamHeartbeatOptions): void {
  stopTeamHeartbeat(agentId);
  const timer = setInterval(() => {
    void (async () => {
      try {
        const { renewLease } = await import("./teamStore.js");
        renewLease(teamId, agentId, options.leaseMs);
      } catch {
        /* a locked or missing board must never kill the worker */
      }
    })();
  }, options.intervalMs ?? heartbeatIntervalMs(options.leaseMs));
  timer.unref?.();
  timers.set(agentId, timer);
}

export function stopTeamHeartbeat(agentId: string): boolean {
  const timer = timers.get(agentId);
  if (!timer) return false;
  clearInterval(timer);
  timers.delete(agentId);
  return true;
}

/** Test/teardown helper: how many workers currently have a beat. */
export function teamHeartbeatCount(): number {
  return timers.size;
}

export function stopAllTeamHeartbeats(): number {
  const active = timers.size;
  for (const agentId of [...timers.keys()]) stopTeamHeartbeat(agentId);
  return active;
}
