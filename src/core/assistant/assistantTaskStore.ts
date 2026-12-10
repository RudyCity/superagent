/** Durable, owner/workspace scoped assistant task metadata. No worker execution.
 * This module only journals explicit state changes. It intentionally does not
 * infer successful work from a saved logical task or replay external side effects.
 */
import { createHash, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { DEFAULT_ASSISTANT_TASK_DOMAIN, validAssistantTaskDomain, type AssistantTaskDomain } from "./assistantTaskDomains.js";

export const TASK_STATES = [
  "queued", "paused", "planning", "awaiting_approval", "running",
  "completed", "failed", "cancelled", "interrupted", "reconcile_required",
] as const;
export type AssistantTaskState = typeof TASK_STATES[number];

export type AssistantTaskPriority = "low" | "normal" | "high" | "urgent";
export const ASSISTANT_TASK_PRIORITIES: readonly AssistantTaskPriority[] = ["low", "normal", "high", "urgent"];
export const DEFAULT_ASSISTANT_TASK_PRIORITY: AssistantTaskPriority = "normal";
export function validAssistantTaskPriority(value: unknown): value is AssistantTaskPriority {
  return value === "low" || value === "normal" || value === "high" || value === "urgent";
}
export function priorityRank(priority: AssistantTaskPriority | undefined | null): number {
  switch (priority) {
    case "urgent": return 3;
    case "high": return 2;
    case "low": return 0;
    default: return 1;
  }
}

const transitions: Record<AssistantTaskState, readonly AssistantTaskState[]> = {
  queued: ["paused", "planning", "cancelled"],
  paused: ["queued", "cancelled"],
  planning: ["awaiting_approval", "running", "failed", "cancelled", "interrupted"],
  awaiting_approval: ["running", "cancelled", "failed", "interrupted"],
  running: ["completed", "failed", "cancelled", "interrupted", "reconcile_required"],
  completed: [], failed: [], cancelled: [], interrupted: ["reconcile_required"],
  reconcile_required: [],
};
const ID_PATTERN = /^[a-zA-Z0-9_-]{1,128}$/;
const MAX_TASKS = 500;
const MAX_EVENTS = 2500;

export interface AssistantTaskRecord {
  taskId: string;
  goalId: string;
  ownerId: string;
  workspaceId: string;
  title: string;
  domain: AssistantTaskDomain;
  priority: AssistantTaskPriority;
  tags: string[];
  idempotencyKey: string;
  status: AssistantTaskState;
  revision: number;
  createdAt: number;
  updatedAt: number;
  evidenceIds: string[];
  /** Exact prior attempt; metadata only. Never grants implicit execution. */
  retryOfTaskId?: string;
}
export interface AssistantTaskEvent {
  seq: number;
  taskId: string;
  status: AssistantTaskState;
  at: number;
  revision: number;
}
interface TaskSnapshot {
  schemaVersion: 1;
  nextEventSeq: number;
  tasks: AssistantTaskRecord[];
  events: AssistantTaskEvent[];
}
export interface TaskOwnerScope {
  ownerId: string;
  workspaceId: string;
}
export interface AssistantTaskListFilter {
  status?: AssistantTaskState | AssistantTaskState[];
  domain?: AssistantTaskDomain;
  priority?: AssistantTaskPriority;
  tag?: string;
  q?: string;
  limit?: number;
  offset?: number;
}
export interface AssistantTaskStats {
  total: number;
  byStatus: Record<string, number>;
  byDomain: Record<string, number>;
  byPriority: Record<string, number>;
  events: number;
  nextEventSeq: number;
  capacity: { tasks: number; events: number };
}

const emptySnapshot = (): TaskSnapshot => ({
  schemaVersion: 1, nextEventSeq: 1, tasks: [], events: [],
});
function validId(id: string, field: string): string {
  if (typeof id !== "string" || !ID_PATTERN.test(id)) throw new Error("Invalid " + field);
  return id;
}
function validTitle(value: string): string {
  if (typeof value !== "string" || value.trim().length < 1 || value.length > 2048 ||
      /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(value)) throw new Error("Invalid task title");
  return value.trim();
}
function normalizeTags(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length > 16) return null;
  const seen = new Set<string>();
  const tags: string[] = [];
  for (const raw of value) {
    if (typeof raw !== "string") return null;
    const tag = raw.trim();
    if (tag.length < 1 || tag.length > 32 || /[\x00-\x1f\x7f]/.test(tag)) return null;
    if (!seen.has(tag)) { seen.add(tag); tags.push(tag); }
  }
  return tags;
}
function normalizeLimit(value: number): number {
  return Number.isFinite(value) ? Math.max(1, Math.min(500, Math.trunc(value))) : 100;
}
function normalizeOffset(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0;
}
function copy<T>(value: T): T { return JSON.parse(JSON.stringify(value)) as T; }

export class AssistantTaskStore {
  private readonly filePath: string;
  private readonly lockPath: string;
  constructor(rootDir: string, private readonly scope: TaskOwnerScope) {
    validId(scope.ownerId, "ownerId");
    validId(scope.workspaceId, "workspaceId");
    const name = createHash("sha256").update(scope.ownerId + "\0" + scope.workspaceId)
      .digest("hex");
    this.filePath = path.join(rootDir, "assistant-tasks", name + ".json");
    this.lockPath = this.filePath + ".lock";
  }

  private async load(): Promise<TaskSnapshot> {
    let content: string;
    try { content = await fs.readFile(this.filePath, "utf8"); }
    catch (error: any) {
      if (error?.code === "ENOENT") return emptySnapshot();
      throw error;
    }
    // Never silently replace corrupt task history with an empty queue.
    if (Buffer.byteLength(content) > 8 * 1024 * 1024) throw new Error("Task journal exceeds size limit");
    const value: TaskSnapshot = JSON.parse(content);
    if (value?.schemaVersion !== 1 || !Number.isSafeInteger(value.nextEventSeq) ||
        value.nextEventSeq < 1 || !Array.isArray(value.tasks) || !Array.isArray(value.events) ||
        value.tasks.length > MAX_TASKS || value.events.length > MAX_EVENTS) {
      throw new Error("Unsupported or corrupted task journal");
    }
    // Reject cross-scope records instead of filtering them and rewriting data.
    for (const task of value.tasks) {
      if (task.ownerId !== this.scope.ownerId || task.workspaceId !== this.scope.workspaceId ||
          !ID_PATTERN.test(task.taskId) || !TASK_STATES.includes(task.status) ||
          !Number.isSafeInteger(task.revision) || task.revision < 1 ||
          (task.retryOfTaskId !== undefined && !ID_PATTERN.test(task.retryOfTaskId)) ||
          (task.domain !== undefined && !validAssistantTaskDomain(task.domain)) ||
          (task.priority !== undefined && !validAssistantTaskPriority(task.priority)) ||
          (task.tags !== undefined && normalizeTags(task.tags) === null)) {
        throw new Error("Task journal scope or schema mismatch");
      }
      task.domain ??= DEFAULT_ASSISTANT_TASK_DOMAIN;
      task.priority ??= DEFAULT_ASSISTANT_TASK_PRIORITY;
      task.tags = normalizeTags(task.tags) ?? [];
    }
    return value;
  }

  private async mutate<T>(change: (snapshot: TaskSnapshot) => T | Promise<T>): Promise<T> {
    await fs.mkdir(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
    // Exclusive creation prevents concurrent writers in separate runtime processes.
    // A stale lock fails closed; never steal an unknown writer's lease.
    let handle;
    for (let attempt = 0; attempt < 20; attempt++) {
      try {
        handle = await fs.open(this.lockPath, "wx", 0o600);
        break;
      } catch (error: any) {
        // Windows can transiently deny an exclusive lock open while another
        // writer is releasing/renaming it. Retry briefly but never steal it.
        const transientWindowsLock = process.platform === "win32" &&
          (error?.code === "EPERM" || error?.code === "EACCES");
        if (error?.code !== "EEXIST" && !transientWindowsLock) throw error;
        if (attempt === 19) throw new Error("Task journal busy; operator reconciliation required");
        // Bounded wait for ordinary concurrent submissions. Never steal a lock:
        // an abandoned writer requires explicit operator reconciliation.
        await new Promise<void>(resolve => setTimeout(resolve, 10 + attempt * 2));
      }
    }
    if (!handle) throw new Error("Task journal lock unavailable");
    try {
      const snapshot = await this.load();
      const result = await change(snapshot);
      const tmp = this.filePath + "." + randomUUID() + ".tmp";
      try {
        await fs.writeFile(tmp, JSON.stringify(snapshot), { mode: 0o600, flag: "wx" });
        await fs.rename(tmp, this.filePath);
      } finally { await fs.rm(tmp, { force: true }).catch(() => {}); }
      return copy(result);
    } finally {
      await handle.close();
      await fs.rm(this.lockPath, { force: true }).catch(() => {});
    }
  }

  private append(snapshot: TaskSnapshot, task: AssistantTaskRecord): void {
    if (snapshot.events.length >= MAX_EVENTS) throw new Error("Task event capacity reached");
    snapshot.events.push({
      seq: snapshot.nextEventSeq++, taskId: task.taskId,
      status: task.status, revision: task.revision, at: task.updatedAt,
    });
  }

  async create(input: {
    goalId: string; title: string; idempotencyKey: string; domain?: AssistantTaskDomain;
    priority?: AssistantTaskPriority; tags?: string[];
  }): Promise<AssistantTaskRecord> {
    validId(input.goalId, "goalId");
    validId(input.idempotencyKey, "idempotencyKey");
    const title = validTitle(input.title);
    const domain = input.domain ?? DEFAULT_ASSISTANT_TASK_DOMAIN;
    if (!validAssistantTaskDomain(domain)) throw new Error("Invalid assistant task domain");
    const priority = input.priority === undefined ? DEFAULT_ASSISTANT_TASK_PRIORITY : input.priority;
    if (!validAssistantTaskPriority(priority)) throw new Error("Invalid task priority");
    const tags = input.tags === undefined ? [] : normalizeTags(input.tags);
    if (tags === null) throw new Error("Invalid task tags");
    return this.mutate(snapshot => {
      const existing = snapshot.tasks.find(t => t.idempotencyKey === input.idempotencyKey);
      if (existing) {
        if (existing.goalId !== input.goalId || existing.title !== title || existing.domain !== domain ||
            existing.priority !== priority || existing.tags.length !== tags.length ||
            existing.tags.some((tag, index) => tag !== tags[index])) {
          throw new Error("Idempotency key reused with conflicting task parameters");
        }
        return existing;
      }
      if (snapshot.tasks.length >= MAX_TASKS) throw new Error("Task capacity reached");
      const now = Date.now();
      const task: AssistantTaskRecord = {
        taskId: randomUUID(), goalId: input.goalId, ownerId: this.scope.ownerId,
        workspaceId: this.scope.workspaceId, title, domain, priority, tags,
        idempotencyKey: input.idempotencyKey, status: "queued",
        revision: 1, createdAt: now, updatedAt: now, evidenceIds: [],
      };
      snapshot.tasks.push(task);
      this.append(snapshot, task);
      return task;
    });
  }

  /** An explicit new draft cloned from a terminal attempt. This operation
   * only writes metadata; the worker must still receive a separate Run.
   * Source checks and idempotency are atomic under the scope journal lock. */
  async retryAsDraft(input: {
    taskId: string; expectedRevision: number; idempotencyKey: string;
  }): Promise<AssistantTaskRecord> {
    validId(input.taskId, "taskId");
    validId(input.idempotencyKey, "idempotencyKey");
    if (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 1)
      throw new Error("Invalid revision");
    return this.mutate(snapshot => {
      const source = snapshot.tasks.find(t => t.taskId === input.taskId);
      if (!source || source.revision !== input.expectedRevision)
        throw new Error("Task revision conflict");
      if (!["failed", "cancelled", "reconcile_required"].includes(source.status))
        throw new Error("Only terminal reviewed tasks can be retried as drafts");
      const existing = snapshot.tasks.find(t => t.idempotencyKey === input.idempotencyKey);
      if (existing) {
        if (existing.retryOfTaskId !== source.taskId)
          throw new Error("Idempotency key reused for another task");
        return existing;
      }
      if (snapshot.tasks.length >= MAX_TASKS) throw new Error("Task capacity reached");
      const now = Date.now();
      const task: AssistantTaskRecord = {
        taskId: randomUUID(), goalId: source.goalId, ownerId: this.scope.ownerId,
        workspaceId: this.scope.workspaceId, title: source.title,
        domain: source.domain, priority: source.priority, tags: [...source.tags],
        idempotencyKey: input.idempotencyKey,
        status: "queued", revision: 1, createdAt: now, updatedAt: now,
        evidenceIds: [], retryOfTaskId: source.taskId,
      };
      snapshot.tasks.push(task);
      this.append(snapshot, task);
      return task;
    });
  }

  async transition(input: {
    taskId: string; expectedRevision: number; status: AssistantTaskState; evidenceIds?: string[];
  }): Promise<AssistantTaskRecord> {
    validId(input.taskId, "taskId");
    if (!TASK_STATES.includes(input.status)) throw new Error("Unknown task state");
    if (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 1) throw new Error("Invalid revision");
    const evidenceIds = input.evidenceIds ?? [];
    if (!Array.isArray(evidenceIds) || evidenceIds.length > 16 ||
        evidenceIds.some(id => typeof id !== "string" || !ID_PATTERN.test(id))) {
      throw new Error("Invalid evidence references");
    }
    return this.mutate(snapshot => {
      const task = snapshot.tasks.find(t => t.taskId === input.taskId);
      if (!task) throw new Error("Task not found in owner/workspace scope");
      if (task.revision !== input.expectedRevision) throw new Error("Task revision conflict");
      if (!transitions[task.status].includes(input.status)) {
        throw new Error("Illegal transition " + task.status + " -> " + input.status);
      }
      task.status = input.status;
      task.revision += 1;
      task.updatedAt = Date.now();
      task.evidenceIds = [...evidenceIds];
      this.append(snapshot, task);
      return task;
    });
  }

  async get(taskId: string): Promise<AssistantTaskRecord | null> {
    validId(taskId, "taskId");
    const snapshot = await this.load();
    const task = snapshot.tasks.find(t => t.taskId === taskId);
    return task ? copy(task) : null;
  }

  async list(filter?: AssistantTaskListFilter | number): Promise<AssistantTaskRecord[]> {
    const snapshot = await this.load();
    let limit = 100;
    let offset = 0;
    let tasks = snapshot.tasks;
    if (typeof filter === "number") {
      limit = normalizeLimit(filter);
    } else if (filter) {
      if (filter.limit !== undefined) limit = normalizeLimit(filter.limit);
      if (filter.offset !== undefined) offset = normalizeOffset(filter.offset);
      if (filter.status !== undefined) {
        const statuses = Array.isArray(filter.status) ? filter.status : [filter.status];
        tasks = tasks.filter(t => statuses.includes(t.status));
      }
      if (filter.domain !== undefined) tasks = tasks.filter(t => t.domain === filter.domain);
      if (filter.priority !== undefined) tasks = tasks.filter(t => t.priority === filter.priority);
      if (filter.tag !== undefined) { const tag = filter.tag; tasks = tasks.filter(t => t.tags.includes(tag)); }
      if (filter.q !== undefined) {
        const needle = filter.q.toLowerCase();
        tasks = tasks.filter(t => t.title.toLowerCase().includes(needle));
      }
    }
    return copy(tasks.slice().reverse().slice(offset, offset + limit));
  }

  async stats(): Promise<AssistantTaskStats> {
    const snapshot = await this.load();
    const byStatus: Record<string, number> = {};
    for (const state of TASK_STATES) byStatus[state] = 0;
    const byPriority: Record<string, number> = {};
    for (const priority of ASSISTANT_TASK_PRIORITIES) byPriority[priority] = 0;
    const byDomain: Record<string, number> = {};
    for (const task of snapshot.tasks) {
      byStatus[task.status] = (byStatus[task.status] ?? 0) + 1;
      byPriority[task.priority] = (byPriority[task.priority] ?? 0) + 1;
      byDomain[task.domain] = (byDomain[task.domain] ?? 0) + 1;
    }
    return {
      total: snapshot.tasks.length, byStatus, byDomain, byPriority,
      events: snapshot.events.length, nextEventSeq: snapshot.nextEventSeq,
      capacity: { tasks: MAX_TASKS, events: MAX_EVENTS },
    };
  }

  async compactEvents(keepLast = 1000): Promise<{ removed: number; remaining: number }> {
    if (!Number.isSafeInteger(keepLast) || keepLast < 0 || keepLast > MAX_EVENTS)
      throw new Error("Invalid keepLast");
    const current = await this.load();
    if (current.events.length <= keepLast)
      return { removed: 0, remaining: current.events.length };
    return this.mutate(snapshot => {
      if (snapshot.events.length <= keepLast)
        return { removed: 0, remaining: snapshot.events.length };
      const kept = keepLast === 0 ? [] : snapshot.events.slice(-keepLast);
      const removed = snapshot.events.length - kept.length;
      snapshot.events = kept;
      return { removed, remaining: kept.length };
    });
  }

  async eventsAfter(cursor = 0, limit = 100): Promise<{
    events: AssistantTaskEvent[]; nextCursor: number;
  }> {
    if (!Number.isSafeInteger(cursor) || cursor < 0) throw new Error("Invalid event cursor");
    const snapshot = await this.load();
    const events = snapshot.events.filter(e => e.seq > cursor)
      .slice(0, Math.max(1, Math.min(100, limit)));
    return { events: copy(events), nextCursor: events.at(-1)?.seq ?? cursor };
  }
}
