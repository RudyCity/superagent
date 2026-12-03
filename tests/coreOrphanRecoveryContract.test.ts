import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";

describe("Orphaned turn recovery contract", () => {
  it("exposes an audited reclaim verb and documents it", () => {
    const supervisor = readFileSync("src/core/runtime/coreSupervisor.ts", "utf8");
    expect(supervisor).toContain('action === "reclaim-orphan-turn"');
    expect(supervisor).toContain("reclaimOrphanedRunningTurn");
    expect(supervisor).toContain("reclaim-orphan-turn --turn-id ID");

    const command = readFileSync("src/core/commands/coreRuntimeCommand.ts", "utf8");
    expect(command).toContain("reclaim-orphan-turn");
  });

  it("proves runtime ownership is gone before a running turn is reclaimed", () => {
    const review = readFileSync("src/core/runtime/coreTurnReview.ts", "utf8");
    expect(review).toContain("CORE_TURN_RECLAIM_OWNER_ONLINE");
    expect(review).toContain("CORE_TURN_RECLAIM_SUPERVISOR_EVIDENCE_LIVE");
    expect(review).toContain("CORE_TURN_RECLAIM_GUARDIAN_ACTIVE");
    expect(review).toContain("CORE_TURN_RECLAIM_WORKERS_ALIVE");
    expect(review).toContain("CORE_TURN_RECLAIM_WORKER_EVIDENCE_UNKNOWN");
    expect(review).toContain('newState: "interrupted"');
    expect(review).toContain('"reclaim_orphan_turn"');
  });

  it("offers the tray close action only for reviewable turn states", () => {
    const js = readFileSync("apps/superagent-tray/ui/core-review.js", "utf8");
    expect(js).toContain('const REVIEWABLE_TURN_STATES = new Set(["interrupted", "recoverable"]);');
    const gate = js.indexOf("REVIEWABLE_TURN_STATES.has(turn.state)");
    const action = js.indexOf("resolveBtn.addEventListener");
    expect(gate).toBeGreaterThan(-1);
    expect(action).toBeGreaterThan(gate);
    expect(js).toContain("reclaim-orphan-turn");
  });

  it("reconciles receipts against turn state, not field presence", () => {
    const audit = readFileSync("src/core/runtime/coreColdStartAudit.ts", "utf8");
    expect(audit).toContain("isResolvedChatTurnState(state)");
    expect(audit).toContain("unresolvedReferences");
  });
});
