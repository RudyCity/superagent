/**
 * Agent Control Grant: operator-issued, bounded authorization for an agent to
 * drive one exact desktop window or one exact Android LAN device.
 *
 * The grant is created only by an attended operator action and is never
 * derivable from an MCP call, a viewer token, or a discovery snapshot. It
 * replaces per-action human dialogs with a short-lived, revocable capability
 * that still passes every existing identity, foreground, and consent gate.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const AGENT_CONTROL_GRANT_FILENAME = "agent-control-grants.json";
export const AGENT_CONTROL_GRANT_VERSION = 1;
export const MAX_AGENT_CONTROL_GRANTS = 8;
export const MAX_AGENT_CONTROL_AUDIT = 200;
export const MAX_AGENT_CONTROL_STORE_BYTES = 64 * 1024;
export const MIN_AGENT_CONTROL_TTL_MS = 60_000;
export const MAX_AGENT_CONTROL_TTL_MS = 60 * 60_000;

export type AgentControlTarget =
  | { kind: "native"; pid: number; nativeId: string }
  | { kind: "android"; deviceId: string; fingerprint: string };

export const NATIVE_AGENT_ACTIONS = [
  "click",
  "double_click",
  "right_click",
  "type",
  "key",
  "scroll",
  "drag",
  "paste",
] as const;

export const ANDROID_AGENT_ACTIONS = [
  "tap",
  "swipe",
  "text",
  "back",
  "home",
  "recents",
  "element",
  "schema",
  "frame",
] as const;

export type NativeAgentAction = (typeof NATIVE_AGENT_ACTIONS)[number];
export type AndroidAgentAction = (typeof ANDROID_AGENT_ACTIONS)[number];
export type AgentControlAction = NativeAgentAction | AndroidAgentAction;

export interface AgentControlGrant {
  version: 1;
  id: string;
  target: AgentControlTarget;
  actions: string[];
  createdAt: number;
  expiresAt: number;
  createdBy: string;
  projectDirectory: string | null;
}

export interface AgentControlAuditEntry {
  at: number;
  grantId: string;
  target: AgentControlTarget;
  action: string;
  outcome: "allowed" | "denied";
  code: string;
}

export interface AgentControlStore {
  version: 1;
  grants: AgentControlGrant[];
  audit: AgentControlAuditEntry[];
}

export type AgentControlErrorCode =
  | "AGENT_CONTROL_STORE_INVALID"
  | "AGENT_CONTROL_STORE_UNWRITABLE"
  | "AGENT_CONTROL_GRANT_INVALID"
  | "AGENT_CONTROL_GRANT_LIMIT"
  | "AGENT_CONTROL_GRANT_MISSING"
  | "AGENT_CONTROL_GRANT_EXPIRED"
  | "AGENT_CONTROL_TARGET_MISMATCH"
  | "AGENT_CONTROL_ACTION_NOT_GRANTED";

export type AgentControlDenialCode =
  | "AGENT_CONTROL_GRANT_MISSING"
  | "AGENT_CONTROL_GRANT_EXPIRED"
  | "AGENT_CONTROL_TARGET_MISMATCH"
  | "AGENT_CONTROL_ACTION_NOT_GRANTED";

export class AgentControlError extends Error {
  readonly code: AgentControlErrorCode;
  constructor(code: AgentControlErrorCode, message: string) {
    super(message);
    this.name = "AgentControlError";
    this.code = code;
  }
}

export interface AgentControlAuthorization {
  ok: true;
  grantId: string;
  expiresAt: number;
  remainingSeconds: number;
  projectDirectory: string | null;
}

export interface AgentControlDenial {
  ok: false;
  code: AgentControlDenialCode;
  message: string;
}

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;

function descriptor(value: unknown, max: number): value is string {
  return typeof value === "string"
    && value.length > 0
    && value.length <= max
    && value.trim() === value
    && !/[\u0000-\u001f\u007f]/.test(value);
}

function actionsFor(kind: AgentControlTarget["kind"]): readonly string[] {
  return kind === "native" ? NATIVE_AGENT_ACTIONS : ANDROID_AGENT_ACTIONS;
}

export function isAgentActionAllowed(kind: AgentControlTarget["kind"], action: string): boolean {
  return actionsFor(kind).includes(action);
}

export function normalizeAgentControlTarget(value: unknown): AgentControlTarget | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (record.kind === "native") {
    const pid = record.pid;
    if (typeof pid !== "number" || !Number.isInteger(pid) || pid < 1 || pid > 4_294_967_295) return null;
    if (!descriptor(record.nativeId, 256)) return null;
    return { kind: "native", pid, nativeId: record.nativeId };
  }
  if (record.kind === "android") {
    if (!descriptor(record.deviceId, 36) || !UUID.test(record.deviceId)) return null;
    if (!descriptor(record.fingerprint, 64) || !/^[a-f0-9]{64}$/i.test(record.fingerprint)) return null;
    return { kind: "android", deviceId: record.deviceId.toLowerCase(), fingerprint: record.fingerprint.toLowerCase() };
  }
  return null;
}

export function sameAgentControlTarget(a: AgentControlTarget, b: AgentControlTarget): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === "native" && b.kind === "native") {
    return a.pid === b.pid && a.nativeId === b.nativeId;
  }
  if (a.kind === "android" && b.kind === "android") {
    return a.deviceId === b.deviceId && a.fingerprint === b.fingerprint;
  }
  return false;
}

export function grantPath(configDir: string): string {
  return path.join(configDir, AGENT_CONTROL_GRANT_FILENAME);
}

function emptyStore(): AgentControlStore {
  return { version: AGENT_CONTROL_GRANT_VERSION, grants: [], audit: [] };
}

function validateGrant(value: unknown): AgentControlGrant {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new AgentControlError("AGENT_CONTROL_STORE_INVALID", "Agent control grant entry is not an object.");
  }
  const record = value as Record<string, unknown>;
  const target = normalizeAgentControlTarget(record.target);
  if (record.version !== AGENT_CONTROL_GRANT_VERSION || !target
    || !descriptor(record.id, 64) || !UUID.test(String(record.id))
    || !Array.isArray(record.actions) || record.actions.length === 0
    || record.actions.length > actionsFor(target.kind).length
    || record.actions.some((action) => typeof action !== "string" || !isAgentActionAllowed(target.kind, action))
    || new Set(record.actions).size !== record.actions.length
    || typeof record.createdAt !== "number" || !Number.isFinite(record.createdAt)
    || typeof record.expiresAt !== "number" || !Number.isFinite(record.expiresAt)
    || record.expiresAt <= record.createdAt
    || record.expiresAt - record.createdAt > MAX_AGENT_CONTROL_TTL_MS
    || !descriptor(record.createdBy, 128)
    || !(record.projectDirectory === null || descriptor(record.projectDirectory, 1024))) {
    throw new AgentControlError("AGENT_CONTROL_STORE_INVALID", "Agent control grant entry failed validation.");
  }
  return {
    version: AGENT_CONTROL_GRANT_VERSION,
    id: String(record.id),
    target,
    actions: record.actions as string[],
    createdAt: record.createdAt,
    expiresAt: record.expiresAt,
    createdBy: record.createdBy,
    projectDirectory: record.projectDirectory as string | null,
  };
}

function validateAudit(value: unknown): AgentControlAuditEntry[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_AGENT_CONTROL_AUDIT) {
    throw new AgentControlError("AGENT_CONTROL_STORE_INVALID", "Agent control audit log is invalid.");
  }
  return value.map((entry) => {
    const record = entry as Record<string, unknown> | null;
    const target = normalizeAgentControlTarget(record?.target);
    if (!record || !target || typeof record.at !== "number" || !Number.isFinite(record.at)
      || !descriptor(record.grantId, 64) || !descriptor(record.action, 32)
      || (record.outcome !== "allowed" && record.outcome !== "denied")
      || !descriptor(record.code, 64)) {
      throw new AgentControlError("AGENT_CONTROL_STORE_INVALID", "Agent control audit entry is invalid.");
    }
    return {
      at: record.at, grantId: String(record.grantId), target,
      action: String(record.action), outcome: record.outcome as "allowed" | "denied",
      code: String(record.code),
    };
  });
}

export function readAgentControlStore(configDir: string): AgentControlStore {
  const file = grantPath(configDir);
  let metadata: fs.Stats;
  try {
    metadata = fs.lstatSync(file);
  } catch (error: any) {
    if (error?.code === "ENOENT") return emptyStore();
    throw new AgentControlError("AGENT_CONTROL_STORE_INVALID", "Agent control grant store cannot be inspected.");
  }
  if (!metadata.isFile() || metadata.isSymbolicLink()
    || metadata.size > MAX_AGENT_CONTROL_STORE_BYTES || metadata.size < 2) {
    throw new AgentControlError("AGENT_CONTROL_STORE_INVALID", "Agent control grant store must be a bounded regular file.");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    throw new AgentControlError("AGENT_CONTROL_STORE_INVALID", "Agent control grant store JSON is invalid.");
  }
  const record = parsed as Record<string, unknown> | null;
  if (!record || record.version !== AGENT_CONTROL_GRANT_VERSION
    || !Array.isArray(record.grants) || record.grants.length > MAX_AGENT_CONTROL_GRANTS) {
    throw new AgentControlError("AGENT_CONTROL_STORE_INVALID", "Agent control grant store shape is invalid.");
  }
  return {
    version: AGENT_CONTROL_GRANT_VERSION,
    grants: record.grants.map(validateGrant),
    audit: validateAudit(record.audit),
  };
}

export function writeAgentControlStore(configDir: string, store: AgentControlStore): void {
  const file = grantPath(configDir);
  let bytes: Buffer;
  try {
    bytes = Buffer.from(JSON.stringify(store, null, 2), "utf8");
  } catch {
    throw new AgentControlError("AGENT_CONTROL_GRANT_INVALID", "Agent control grant store cannot be serialized.");
  }
  if (bytes.length > MAX_AGENT_CONTROL_STORE_BYTES) {
    throw new AgentControlError("AGENT_CONTROL_GRANT_INVALID", "Agent control grant store exceeds its size limit.");
  }
  try {
    const metadata = fs.lstatSync(file);
    if (!metadata.isFile() || metadata.isSymbolicLink()) {
      throw new AgentControlError("AGENT_CONTROL_STORE_UNWRITABLE", "Refusing a non-regular agent control grant destination.");
    }
  } catch (error: any) {
    if (error?.code !== "ENOENT") {
      if (error instanceof AgentControlError) throw error;
      throw new AgentControlError("AGENT_CONTROL_STORE_UNWRITABLE", "Agent control grant destination cannot be inspected.");
    }
  }
  const temp = path.join(configDir, `.${AGENT_CONTROL_GRANT_FILENAME}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`);
  try {
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(temp, bytes, { flag: "wx", mode: 0o600 });
    fs.renameSync(temp, file);
  } catch (error: any) {
    try { fs.rmSync(temp, { force: true }); } catch { /* temp cleanup is best-effort */ }
    if (error instanceof AgentControlError) throw error;
    throw new AgentControlError("AGENT_CONTROL_STORE_UNWRITABLE", "Agent control grant store write failed; previous grants retained.");
  }
}

function recordAudit(store: AgentControlStore, entry: AgentControlAuditEntry): void {
  store.audit.push(entry);
  if (store.audit.length > MAX_AGENT_CONTROL_AUDIT) {
    store.audit.splice(0, store.audit.length - MAX_AGENT_CONTROL_AUDIT);
  }
}

export interface CreateAgentControlGrantInput {
  target: unknown;
  actions: unknown;
  ttlMs: unknown;
  createdBy: unknown;
  projectDirectory?: unknown;
  now?: number;
}

/** Operator-issued grant creation. Never callable from an MCP argument. */
export function createAgentControlGrant(
  configDir: string,
  input: CreateAgentControlGrantInput,
): AgentControlGrant {
  const target = normalizeAgentControlTarget(input.target);
  if (!target) {
    throw new AgentControlError("AGENT_CONTROL_GRANT_INVALID", "Grant target must be an exact native window or paired Android device.");
  }
  if (!Array.isArray(input.actions) || input.actions.length === 0) {
    throw new AgentControlError("AGENT_CONTROL_GRANT_INVALID", "Grant must name at least one action.");
  }
  const actions: string[] = [];
  for (const action of input.actions) {
    if (typeof action !== "string" || !isAgentActionAllowed(target.kind, action)) {
      throw new AgentControlError("AGENT_CONTROL_GRANT_INVALID", `Action '${String(action)}' is not valid for this target kind.`);
    }
    if (!actions.includes(action)) actions.push(action);
  }
  if (!descriptor(input.createdBy, 128)) {
    throw new AgentControlError("AGENT_CONTROL_GRANT_INVALID", "Grant creator identity is required.");
  }
  const ttlMs = input.ttlMs;
  if (typeof ttlMs !== "number" || !Number.isInteger(ttlMs)
    || ttlMs < MIN_AGENT_CONTROL_TTL_MS || ttlMs > MAX_AGENT_CONTROL_TTL_MS) {
    throw new AgentControlError("AGENT_CONTROL_GRANT_INVALID", "Grant TTL must be between 1 and 60 minutes.");
  }
  const projectDirectory = input.projectDirectory === undefined || input.projectDirectory === null
    ? null
    : input.projectDirectory;
  if (!(projectDirectory === null || descriptor(projectDirectory, 1024))) {
    throw new AgentControlError("AGENT_CONTROL_GRANT_INVALID", "Grant project directory is invalid.");
  }
  const now = input.now ?? Date.now();
  const store = readAgentControlStore(configDir);
  if (store.grants.length >= MAX_AGENT_CONTROL_GRANTS) {
    throw new AgentControlError("AGENT_CONTROL_GRANT_LIMIT", "Too many active agent control grants; revoke one first.");
  }
  const grant: AgentControlGrant = {
    version: AGENT_CONTROL_GRANT_VERSION,
    id: crypto.randomUUID(),
    target,
    actions,
    createdAt: now,
    expiresAt: now + ttlMs,
    createdBy: input.createdBy,
    projectDirectory,
  };
  store.grants.push(grant);
  writeAgentControlStore(configDir, store);
  return grant;
}

export function listAgentControlGrants(configDir: string, now = Date.now()): AgentControlGrant[] {
  return readAgentControlStore(configDir).grants.filter((grant) => grant.expiresAt > now);
}

export function revokeAgentControlGrant(configDir: string, id: string): AgentControlGrant[] {
  if (!descriptor(id, 64)) {
    throw new AgentControlError("AGENT_CONTROL_GRANT_INVALID", "Grant id is invalid.");
  }
  const store = readAgentControlStore(configDir);
  const before = store.grants.length;
  store.grants = store.grants.filter((grant) => grant.id !== id);
  if (store.grants.length !== before) writeAgentControlStore(configDir, store);
  return store.grants;
}

export function revokeAgentControlGrantsForTarget(configDir: string, target: unknown): AgentControlGrant[] {
  const normalized = normalizeAgentControlTarget(target);
  if (!normalized) {
    throw new AgentControlError("AGENT_CONTROL_GRANT_INVALID", "Revoke target is invalid.");
  }
  const store = readAgentControlStore(configDir);
  const before = store.grants.length;
  store.grants = store.grants.filter((grant) => !sameAgentControlTarget(grant.target, normalized));
  if (store.grants.length !== before) writeAgentControlStore(configDir, store);
  return store.grants;
}

export function revokeAllAgentControlGrants(configDir: string): AgentControlGrant[] {
  const store = readAgentControlStore(configDir);
  store.grants = [];
  writeAgentControlStore(configDir, store);
  return store.grants;
}

/**
 * Authorization gate used by every agent-driven input path. Expired and
 * mismatched grants deny closed; a denial is audited but never mutates the
 * grant itself so a concurrent operator revoke stays authoritative.
 */
export function authorizeAgentControl(
  configDir: string,
  request: { target: unknown; action: unknown; now?: number },
): AgentControlAuthorization | AgentControlDenial {
  const target = normalizeAgentControlTarget(request.target);
  const action = typeof request.action === "string" ? request.action : "";
  const now = request.now ?? Date.now();
  if (!target) {
    return { ok: false, code: "AGENT_CONTROL_TARGET_MISMATCH", message: "Agent control target is not an exact verified identity." };
  }
  let store: AgentControlStore;
  try {
    store = readAgentControlStore(configDir);
  } catch {
    return { ok: false, code: "AGENT_CONTROL_GRANT_MISSING", message: "Agent control grant store is unavailable; deny by default." };
  }
  const grant = store.grants.find((candidate) => sameAgentControlTarget(candidate.target, target));
  const deny = (code: AgentControlDenialCode, message: string): AgentControlDenial => {
    store!.audit.push({
      at: now, grantId: grant?.id ?? "none", target: target!,
      action: action || "invalid", outcome: "denied", code,
    });
    if (store!.audit.length > MAX_AGENT_CONTROL_AUDIT) {
      store!.audit.splice(0, store!.audit.length - MAX_AGENT_CONTROL_AUDIT);
    }
    try { writeAgentControlStore(configDir, store!); } catch { /* audit failure never grants */ }
    return { ok: false, code, message };
  };
  if (!grant) return deny("AGENT_CONTROL_GRANT_MISSING", "No agent control grant exists for this exact target.");
  if (grant.expiresAt <= now) return deny("AGENT_CONTROL_GRANT_EXPIRED", "Agent control grant expired; a new operator approval is required.");
  if (!isAgentActionAllowed(target.kind, action) || !grant.actions.includes(action)) {
    return deny("AGENT_CONTROL_ACTION_NOT_GRANTED", `Action '${action || "invalid"}' is not covered by this grant.`);
  }
  recordAudit(store, {
    at: now, grantId: grant.id, target, action, outcome: "allowed", code: "AGENT_CONTROL_ALLOWED",
  });
  try { writeAgentControlStore(configDir, store); } catch { /* the grant remains valid in memory */ }
  return {
    ok: true,
    grantId: grant.id,
    expiresAt: grant.expiresAt,
    remainingSeconds: Math.max(1, Math.ceil((grant.expiresAt - now) / 1000)),
    projectDirectory: grant.projectDirectory,
  };
}
