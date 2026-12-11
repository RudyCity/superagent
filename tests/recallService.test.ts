import { describe, it, expect, vi } from "vitest";
import { recallService } from "../src/core/recallService.js";
import { filterEligibleMemoryRecords } from "../src/core/memoryLifecycle.js";

/**
 * Phase D-4 characterization: RecallService is the single recall governance
 * path. applyGovernance must be exactly the canonical memoryLifecycle
 * filter (the former hand-copied subset in RMemoryStrategy is gone), and
 * recallAtomic must fetch + govern in one call for bootstrap-style callers.
 */
describe("RecallService (D-4 unification)", () => {
  const projectId = "p_test_project";
  const fixture = [
    { id: "g1", content: "global fact", metadata: { scope: "global", validationStatus: "verified" } },
    { id: "p1", content: "project fact", metadata: { scope: "project", projectId, validationStatus: "verified" } },
    { id: "p-other", content: "other project fact", metadata: { scope: "project", projectId: "p_other", validationStatus: "verified" } },
    { id: "legacy-g", content: "[global] legacy global", metadata: {} },
    { id: "legacy-p", content: `[project:${projectId}] legacy project`, metadata: {} },
    { id: "stale", content: "stale temporary", metadata: { scope: "project", projectId, retentionClass: "temporary", validationStatus: "verified", updatedAt: "2020-01-01T00:00:00.000Z" } },
    { id: "quarantined", content: "quarantined fact", metadata: { scope: "global", reviewState: "quarantined" } },
    { id: "rev", content: "revision snapshot", metadata: { scope: "global", type: "memory_revision" } },
    { id: "msg-1", content: "episode message", metadata: { scope: "project", projectId, type: "message", session: "sess-1", role: "user" } },
    { id: "conf-a", content: "assert X version one", metadata: { scope: "project", projectId, assertionKey: "k1", validationStatus: "verified" } },
    { id: "conf-b", content: "assert X version two", metadata: { scope: "project", projectId, assertionKey: "k1", validationStatus: "verified" } },
  ] as any[];

  it("applyGovernance is exactly the canonical memoryLifecycle filter", () => {
    const viaService = recallService.applyGovernance(fixture, { projectId, scope: "all" });
    const direct = filterEligibleMemoryRecords(fixture, { projectId, scope: "all" });
    expect(viaService).toEqual(direct);
    // Cross-project + revision rows are rejected/skipped; stale, quarantined
    // and both conflicting assertions are withheld; message episodes exempt.
    expect(viaService.items.map((i: any) => i.id)).toEqual(
      expect.arrayContaining(["g1", "p1", "legacy-g", "legacy-p", "msg-1"]),
    );
    expect(viaService.items.map((i: any) => i.id)).not.toContain("stale");
    expect(viaService.items.map((i: any) => i.id)).not.toContain("quarantined");
    expect(viaService.items.map((i: any) => i.id)).not.toContain("conf-a");
    expect(viaService.withheldCount).toBeGreaterThanOrEqual(3);
    expect(viaService.conflictPairCount).toBeGreaterThanOrEqual(1);
  });

  it("recallAtomic fetches then governs in one call", async () => {
    const searchAtomic = vi.fn().mockResolvedValue({ items: fixture });
    const client = { searchAtomic } as any;
    const result = await recallService.recallAtomic(client, "assert", { projectId, limit: 5, scope: "all" });
    expect(searchAtomic).toHaveBeenCalledWith({ query: "assert", limit: 5, projectId });
    expect(result.retrievedCount).toBe(fixture.length);
    expect(result.items.map((i: any) => i.id)).toContain("g1");
    expect(result.items.map((i: any) => i.id)).not.toContain("p-other");
  });
});
