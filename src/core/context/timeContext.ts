/**
 * Per-step time context.
 *
 * The agent loop rebuilds its prompt on every step, so a clock sampled once at
 * session start goes stale during a long autonomous run. Each step therefore
 * gets a fresh snapshot that names the exact instant in the active time zone,
 * reports how long it has been since the previous snapshot, and explicitly
 * supersedes any older snapshot the model has already seen.
 */

/** Time of the last distinct step context, used for the elapsed clock. */
export interface TimeContextSnapshot {
  at: number;
  turn: number;
  step: number;
}

export interface TimeContextPosition {
  turn?: number;
  step?: number;
  /** IANA zone of the client that sent the request (desktop/browser), when known. */
  browserTimeZone?: string;
}

export interface TimeContextInput extends TimeContextPosition {
  now?: Date;
  /** Explicit override; the client zone wins when both are supplied. */
  timeZone?: string;
  previous?: TimeContextSnapshot | null;
}

/**
 * User-role messages that are runtime bookkeeping, not requests. Counting them
 * as turns would inflate the turn number the model is told about.
 */
const SYNTHETIC_USER_PREFIXES = [
  "[RMemory Agent Memory Context]:",
  "[System Conversation Summary]:",
];

const FALLBACK_TIME_ZONE = "UTC";

function systemTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || FALLBACK_TIME_ZONE;
  } catch {
    return FALLBACK_TIME_ZONE;
  }
}

function isValidTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
    return true;
  } catch {
    return false;
  }
}

/** Requested zone when it is a real IANA zone, otherwise the process zone. */
export function resolveTimeZone(timeZone?: string): string {
  const candidate = typeof timeZone === "string" ? timeZone.trim() : "";
  if (candidate && isValidTimeZone(candidate)) return candidate;
  return systemTimeZone();
}

const MAX_CLIENT_TIME_ZONE_LENGTH = 64;

/**
 * Validates the zone a remote client sends with its request. Untrusted input:
 * anything that is not a real IANA zone (wrong type, oversized, garbage) is
 * dropped so the renderer falls back to the host zone instead of throwing.
 */
export function normalizeClientTimeZone(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const candidate = value.trim();
  if (!candidate || candidate.length > MAX_CLIENT_TIME_ZONE_LENGTH) return undefined;
  return isValidTimeZone(candidate) ? candidate : undefined;
}

function zonedParts(now: Date, timeZone: string): Record<string, string> {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(now);
  const values: Record<string, string> = {};
  for (const part of parts) {
    if (part.type !== "literal") values[part.type] = part.value;
  }
  return values;
}

/** Offset of `timeZone` at `now`, in minutes east of UTC (Jakarta = +420). */
export function zoneOffsetMinutes(now: Date, timeZone: string): number {
  try {
    const zoneName = new Intl.DateTimeFormat("en-US", { timeZone, timeZoneName: "longOffset" })
      .formatToParts(now)
      .find((part) => part.type === "timeZoneName")?.value ?? "";
    const match = /^GMT([+-])(\d{1,2})(?::?(\d{2}))?$/.exec(zoneName);
    if (match) {
      const sign = match[1] === "-" ? -1 : 1;
      return sign * (Number(match[2]) * 60 + Number(match[3] || 0));
    }
    if (zoneName === "GMT" || zoneName === "UTC") return 0;
  } catch {
    // Fall through to wall-clock arithmetic below.
  }
  const parts = zonedParts(now, timeZone);
  const wallClock = Date.UTC(
    Number(parts.year),
    Number(parts.month) - 1,
    Number(parts.day),
    Number(parts.hour),
    Number(parts.minute),
    Number(parts.second),
  );
  return Math.round((wallClock - now.getTime()) / 60_000);
}

/** `+07:00` / `-04:00` style offset, the form an ISO timestamp expects. */
export function formatUtcOffset(offsetMinutes: number): string {
  const sign = offsetMinutes < 0 ? "-" : "+";
  const absolute = Math.abs(Math.round(offsetMinutes));
  const hours = String(Math.floor(absolute / 60)).padStart(2, "0");
  const minutes = String(absolute % 60).padStart(2, "0");
  return `${sign}${hours}:${minutes}`;
}

/** `2026-12-08T17:39:30+07:00[Asia/Jakarta]` — instant plus the zone it is in. */
export function formatZonedTimestamp(now: Date, timeZone: string): string {
  const zone = resolveTimeZone(timeZone);
  const parts = zonedParts(now, zone);
  const offset = formatUtcOffset(zoneOffsetMinutes(now, zone));
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}${offset}[${zone}]`;
}

/** Compact elapsed duration: `under 1s`, `45s`, `11m 1s`, `2h 5m`, `3d 4h`. */
export function formatElapsed(elapsedMs: number | null | undefined): string {
  if (elapsedMs == null || !Number.isFinite(elapsedMs) || elapsedMs < 0) return "unavailable";
  if (elapsedMs < 1_000) return "under 1s";
  const totalSeconds = Math.round(elapsedMs / 1_000);
  const days = Math.floor(totalSeconds / 86_400);
  const hours = Math.floor((totalSeconds % 86_400) / 3_600);
  const minutes = Math.floor((totalSeconds % 3_600) / 60);
  const seconds = totalSeconds % 60;
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
  if (minutes > 0) return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
  return `${seconds}s`;
}

function positiveInteger(value: number | undefined): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  const rounded = Math.floor(value);
  return rounded > 0 ? rounded : undefined;
}

function describePosition(turn: number | undefined, step: number | undefined): string {
  const parts: string[] = [];
  if (turn) parts.push(`turn ${turn}`);
  if (step) parts.push(`step ${step}`);
  return parts.length > 0 ? parts.join(", ") : "this step";
}

/**
 * Renders the time-context block. Pure: the caller supplies the clock, the zone
 * and the previous snapshot, so the output is reproducible in tests.
 */
export function buildTimeContext(input: TimeContextInput = {}): string {
  const now = input.now ?? new Date();
  const browserTimeZone = normalizeClientTimeZone(input.browserTimeZone);
  // The client's zone is authoritative for this request: the timestamp is
  // rendered in it and the block says so, instead of quietly using the host zone.
  const timeZone = browserTimeZone ?? resolveTimeZone(input.timeZone);
  const position = describePosition(positiveInteger(input.turn), positiveInteger(input.step));
  const elapsed = input.previous ? formatElapsed(now.getTime() - input.previous.at) : "unavailable";
  const zoneLine = browserTimeZone
    ? `Browser time zone for this request: ${timeZone}. Interpret otherwise-unqualified dates and times in this zone.`
    : `Time zone in use: ${timeZone}. Interpret otherwise-unqualified dates and times in this zone.`;
  return [
    "time-context",
    "Supersedes earlier snapshots",
    "",
    "time-context",
    `Time sampled while preparing ${position}: ${formatZonedTimestamp(now, timeZone)}`,
    zoneLine,
    `Elapsed since the preceding step context: ${elapsed}.`,
  ].join("\n");
}

/** Last snapshot per agent, so the elapsed clock survives prompt rebuilds. */
const snapshots = new WeakMap<object, TimeContextSnapshot>();

/**
 * Step-scoped variant that keeps the elapsed clock for one agent. A rebuilt
 * prompt inside the same step (retry, re-injection) must not reset the clock,
 * so the snapshot is replaced only when the step or turn actually advances.
 */
export function buildTimeContextForStep(
  owner: object,
  position: TimeContextPosition = {},
  now: Date = new Date(),
): string {
  const previous = snapshots.get(owner) ?? null;
  const turn = positiveInteger(position.turn) ?? 0;
  const step = positiveInteger(position.step) ?? 0;
  // A rebuilt prompt inside the same step has no preceding step context: the
  // elapsed line would describe the retry, not the step before it.
  const sameStep = !!previous && previous.turn === turn && previous.step === step;
  const text = buildTimeContext({
    now,
    turn,
    step,
    browserTimeZone: position.browserTimeZone,
    previous: sameStep ? null : previous,
  });
  const next: TimeContextSnapshot = { at: now.getTime(), turn, step };
  if (!previous || turn > previous.turn || step > previous.step) {
    snapshots.set(owner, next);
  }
  return text;
}

/** Drops the stored snapshot (new session, or after a process-level reset). */
export function resetTimeContext(owner: object): void {
  snapshots.delete(owner);
}

/**
 * The setting defaults to ON: only an explicit `false` in model-config.json
 * removes the block, so an old config file keeps the new behaviour.
 */
export function isTimeContextEnabled(settings: { timeContextEnabled?: boolean } | null | undefined): boolean {
  return settings?.timeContextEnabled !== false;
}

/** Genuine user requests so far, excluding runtime bookkeeping messages. */
export function countUserTurns(messages: Array<{ role: string; content: unknown }>): number {
  let turns = 0;
  for (const message of messages) {
    if (message.role !== "user") continue;
    const text = typeof message.content === "string" ? message.content : "";
    if (SYNTHETIC_USER_PREFIXES.some((prefix) => text.startsWith(prefix))) continue;
    turns += 1;
  }
  return turns;
}
