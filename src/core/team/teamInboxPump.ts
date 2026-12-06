/**
 * teamInboxPump.ts — push board messages into a running worker.
 *
 * `team_inbox` is pull-only: a worker that never calls it will not see a blocker
 * or a handoff posted after it started. The pump polls the board on a wall-clock
 * interval and injects unread messages into the worker's history, so an idle
 * waiter can be woken with the information it needs.
 *
 * The module holds no store import at load time (the tick imports it lazily), so
 * a session without a board never pays for the SQLite graph.
 */

export interface InboxEventLike {
  seq: number;
  kind: string;
  agentId: string;
  payload?: Record<string, unknown>;
}

/** Cap so a chatty board cannot crowd out the worker's own context. */
export const MAX_INBOX_NUDGE_CHARS = 1_500;

/**
 * Renders unread board messages as one system message. Returns "" when there is
 * nothing worth injecting.
 */
export function formatInboxNudge(events: readonly InboxEventLike[]): string {
  const messages = events.filter((event) => event.kind === "message");
  if (messages.length === 0) return "";
  const lines = ["[TEAM_INBOX] New board messages since you last read the board:"];
  for (const event of messages) {
    const kind = String(event.payload?.kind ?? "note");
    const body = String(event.payload?.message ?? "").replace(/\s+/g, " ").trim();
    if (!body) continue;
    lines.push(`- ${event.agentId} (${kind}): ${body}`);
  }
  if (lines.length === 1) return "";
  lines.push(
    "Act on blockers/handoffs before continuing; do not reply here — use team_message or your final report."
  );
  const text = lines.join("\n");
  return text.length > MAX_INBOX_NUDGE_CHARS
    ? `${text.slice(0, MAX_INBOX_NUDGE_CHARS - 3)}...`
    : text;
}

export interface InboxPumpOptions {
  teamId: string;
  agentId: string;
  /** Called with the rendered nudge; the caller injects it into the worker. */
  inject: (text: string) => void;
  intervalMs?: number;
  maxMessages?: number;
}

const pumps = new Map<string, ReturnType<typeof setInterval>>();

/** Stops the pump for one worker. Returns true when a timer was cleared. */
export function stopInboxPump(agentId: string): boolean {
  const timer = pumps.get(agentId);
  if (!timer) return false;
  clearInterval(timer);
  pumps.delete(agentId);
  return true;
}

/** Starts (or restarts) the pump for one worker. */
export function startInboxPump(options: InboxPumpOptions): void {
  stopInboxPump(options.agentId);
  const intervalMs = Math.max(2_000, options.intervalMs ?? 20_000);
  let inFlight = false;
  const timer = setInterval(() => {
    if (inFlight) return;
    inFlight = true;
    void (async () => {
      try {
        const { listUnreadMessages } = await import("./teamStoreOps.js");
        const { advanceInboxCursor } = await import("./teamStore.js");
        const unread = listUnreadMessages(options.teamId, options.agentId, options.maxMessages ?? 5);
        const text = formatInboxNudge(unread);
        if (text) {
          options.inject(text);
          advanceInboxCursor(
            options.teamId,
            options.agentId,
            Math.max(...unread.map((event) => event.seq))
          );
        }
      } catch {
        /* a locked or missing board must never kill the worker */
      } finally {
        inFlight = false;
      }
    })();
  }, intervalMs);
  timer.unref?.();
  pumps.set(options.agentId, timer);
}

/** Test/teardown helper. */
export function inboxPumpCount(): number {
  return pumps.size;
}

export function stopAllInboxPumps(): number {
  const active = pumps.size;
  for (const agentId of [...pumps.keys()]) stopInboxPump(agentId);
  return active;
}
