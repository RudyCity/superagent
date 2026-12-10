import { describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { AssistantTaskStore, priorityRank, validAssistantTaskPriority } from "../src/core/assistant/assistantTaskStore.js";

async function fixture(run: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(path.join(os.tmpdir(), "assistant-task-priority-test-"));
  try { await run(root); } finally { await rm(root, { recursive: true, force: true }); }
}
const owner = { ownerId: "local", workspaceId: "project_1" };

describe("assistant task priority/tags/filter/stats", () => {
  it("defaults priority to normal and tags to [], validates inputs", async () => fixture(async root => {
    const store = new AssistantTaskStore(root, owner);
    const plain = await store.create({ goalId: "g1", title: "Plain", idempotencyKey: "p1" });
    expect(plain.priority).toBe("normal");
    expect(plain.tags).toEqual([]);
    const tagged = await store.create({
      goalId: "g1", title: "Tagged", idempotencyKey: "p2",
      priority: "urgent", tags: [" backend ", "backend", "api"],
    });
    expect(tagged.priority).toBe("urgent");
    expect(tagged.tags).toEqual(["backend", "api"]);
    await expect(store.create({
      goalId: "g1", title: "Bad", idempotencyKey: "p3", priority: "critical" as never,
    })).rejects.toThrow("Invalid task priority");
    await expect(store.create({
      goalId: "g1", title: "Bad", idempotencyKey: "p4", tags: ["ok", "  "],
    })).rejects.toThrow("Invalid task tags");
    await expect(store.create({
      goalId: "g1", title: "Bad", idempotencyKey: "p5",
      tags: Array.from({ length: 17 }, (_, i) => "t" + i),
    })).rejects.toThrow("Invalid task tags");
  }));

  it("treats different priority/tags under same idempotency key as conflict", async () => fixture(async root => {
    const store = new AssistantTaskStore(root, owner);
    const first = await store.create({
      goalId: "g1", title: "Same", idempotencyKey: "same1", priority: "high", tags: ["a"],
    });
    const replay = await store.create({
      goalId: "g1", title: "Same", idempotencyKey: "same1", priority: "high", tags: ["a"],
    });
    expect(replay.taskId).toBe(first.taskId);
    await expect(store.create({
      goalId: "g1", title: "Same", idempotencyKey: "same1", priority: "low", tags: ["a"],
    })).rejects.toThrow("Idempotency");
    await expect(store.create({
      goalId: "g1", title: "Same", idempotencyKey: "same1", priority: "high", tags: ["b"],
    })).rejects.toThrow("Idempotency");
  }));

  it("filters list by status/domain/priority/tag/q with pagination, legacy list(number) intact", async () => fixture(async root => {
    const store = new AssistantTaskStore(root, owner);
    await store.create({ goalId: "g1", title: "Fix login bug", idempotencyKey: "f1", priority: "urgent", tags: ["auth"] });
    await store.create({ goalId: "g1", title: "Write docs", idempotencyKey: "f2", priority: "low", tags: ["docs"] });
    await store.create({ goalId: "g1", title: "Fix logout bug", idempotencyKey: "f3", priority: "urgent", tags: ["auth", "ui"] });
    expect((await store.list(100)).length).toBe(3);
    expect((await store.list({ priority: "urgent" })).map(t => t.title))
      .toEqual(["Fix logout bug", "Fix login bug"]);
    expect((await store.list({ tag: "auth" })).length).toBe(2);
    expect((await store.list({ q: "LOGIN" })).map(t => t.title)).toEqual(["Fix login bug"]);
    expect((await store.list({ status: "queued" })).length).toBe(3);
    expect((await store.list({ status: "running" })).length).toBe(0);
    expect((await store.list({ limit: 1, offset: 1 })).map(t => t.title)).toEqual(["Write docs"]);
    expect((await store.list({ priority: "urgent", tag: "ui" })).map(t => t.title))
      .toEqual(["Fix logout bug"]);
  }));

  it("reports stats with zero-filled status/priority buckets", async () => fixture(async root => {
    const store = new AssistantTaskStore(root, owner);
    await store.create({ goalId: "g1", title: "One", idempotencyKey: "s1", priority: "high" });
    await store.create({ goalId: "g1", title: "Two", idempotencyKey: "s2" });
    const stats = await store.stats();
    expect(stats.total).toBe(2);
    expect(stats.byStatus.queued).toBe(2);
    expect(stats.byStatus.running).toBe(0);
    expect(stats.byPriority.high).toBe(1);
    expect(stats.byPriority.normal).toBe(1);
    expect(stats.byPriority.urgent).toBe(0);
    expect(stats.byPriority.low).toBe(0);
    expect(stats.events).toBe(2);
    expect(stats.nextEventSeq).toBe(3);
    expect(stats.capacity.tasks).toBeGreaterThan(0);
    expect(stats.capacity.events).toBeGreaterThan(0);
  }));

  it("compacts events keeping the tail and preserving nextEventSeq", async () => fixture(async root => {
    const store = new AssistantTaskStore(root, owner);
    const task = await store.create({ goalId: "g1", title: "Churn", idempotencyKey: "c1" });
    const planning = await store.transition({ taskId: task.taskId, expectedRevision: 1, status: "planning" });
    const running = await store.transition({ taskId: task.taskId, expectedRevision: planning.revision, status: "running" });
    await store.transition({ taskId: task.taskId, expectedRevision: running.revision, status: "completed" });
    const before = await store.stats();
    expect(before.events).toBe(4);
    const result = await store.compactEvents(2);
    expect(result).toEqual({ removed: 2, remaining: 2 });
    const after = await store.stats();
    expect(after.events).toBe(2);
    expect(after.nextEventSeq).toBe(before.nextEventSeq);
    const tail = await store.eventsAfter(0);
    expect(tail.events.map(e => e.status)).toEqual(["running", "completed"]);
    expect(await store.compactEvents(100)).toEqual({ removed: 0, remaining: 2 });
    await expect(store.compactEvents(-1)).rejects.toThrow("Invalid keepLast");
    await expect(store.compactEvents(1.5)).rejects.toThrow("Invalid keepLast");
  }));

  it("copies priority and tags on retryAsDraft", async () => fixture(async root => {
    const store = new AssistantTaskStore(root, owner);
    const source = await store.create({
      goalId: "g1", title: "Retry me", idempotencyKey: "r1", priority: "high", tags: ["x", "y"],
    });
    const planning = await store.transition({ taskId: source.taskId, expectedRevision: 1, status: "planning" });
    const running = await store.transition({ taskId: source.taskId, expectedRevision: planning.revision, status: "running" });
    const failed = await store.transition({ taskId: source.taskId, expectedRevision: running.revision, status: "failed" });
    const retry = await store.retryAsDraft({ taskId: source.taskId, expectedRevision: failed.revision, idempotencyKey: "r1_retry" });
    expect(retry.priority).toBe("high");
    expect(retry.tags).toEqual(["x", "y"]);
    expect(retry.tags).not.toBe(source.tags);
  }));

  it("exposes priority helpers with locked ranks", () => {
    expect(validAssistantTaskPriority("urgent")).toBe(true);
    expect(validAssistantTaskPriority("critical")).toBe(false);
    expect(validAssistantTaskPriority(undefined)).toBe(false);
    expect(priorityRank("urgent")).toBe(3);
    expect(priorityRank("high")).toBe(2);
    expect(priorityRank("normal")).toBe(1);
    expect(priorityRank("low")).toBe(0);
    expect(priorityRank(undefined)).toBe(1);
    expect(priorityRank(null)).toBe(1);
  });
});
