import { describe, expect, it, vi } from "vitest";

vi.mock("../src/core/tools/helpers.js", () => ({
  resolveWindowsShell: () => ({ isBash: false, shellPath: "powershell.exe" }),
}));

import { getSystemPrompt } from "../src/core/config/base.js";
import { SUBAGENT_SYSTEM_PROMPTS } from "../src/core/prompts.js";

// Current prompt-size ceilings, refreshed from the rendered prompts.
// Keep tight headroom so unrelated prompt growth remains visible.
// base: raised for the instruction-fidelity execution contract, which is
// prepended as the first block of the primary system prompt.
// researcher/coder: raised because subagent prompts now open with the same
// contract block.
// base: raised for the shared VISION_MODEL_OFFER rule so Chrome and CLI/T-Line
// clients offer the one-time UI-DETR-1 download instead of failing silently,
// plus the per-task ENGINE_PER_TASK choice (dom default, ui-detr only for canvas).
// researcher/coder: raised because SKILL_CHECK now names the get_skills ->
// use_skill path and warns that a cross-checkout SKILL.md path is rejected.
// researcher/coder: raised for READ_BUDGET/FINDINGS_AS_YOU_GO, which stop a
// worker from re-reading one range until its budget expires without a report,
// and for the narration/answer-depth relaxation in promptRules.ts.
// base/researcher/coder: raised for RESULT_FIRST_NARRATION (promptRules.ts)
// and the result-led TOOL_FIRST / progress-update wording (base.ts,
// READ_ONLY_GATEWAY_RULES), so pre-tool text audits the previous tool result
// instead of restating intent/scope per step.
// base: raised for intentional post-1.29.13 growth that was never
// recalibrated — the native r-memory v3 tool list (rmemory_native/doctor/
// stats/consolidate/archive/migrate bullets, 44506e8c) and MEMORY_HANDOFF
// (1.29.42). researcher/coder: raised for PARENT_APPROVAL_RULE (68b329f8)
// and the MEMORY_CANDIDATES report contract (1.29.42). All three values are
// the exact rendered sizes measured 2026-12-11 (the first failing assertion
// previously masked the researcher/coder overages).
const baselines = { base: 18755, researcher: 8058, coder: 16380 };
const prompts = {
  base: getSystemPrompt(),
  researcher: SUBAGENT_SYSTEM_PROMPTS.researcher,
  coder: SUBAGENT_SYSTEM_PROMPTS.coder,
};

describe("prompt optimization", () => {
  it("does not increase rendered prompt sizes", () => {
    const sizes = Object.fromEntries(Object.entries(prompts).map(([key, prompt]) => [key, prompt.length]));
    console.log("PROMPT_SIZES " + JSON.stringify(sizes));
    for (const key of Object.keys(baselines) as Array<keyof typeof baselines>) {
      expect(prompts[key].length, key).toBeLessThanOrEqual(baselines[key]);
    }
  });

  it("keeps researcher guidance read-only and delegates runtime verification", () => {
    const researcher = prompts.researcher;
    expect(researcher).toContain("Read-only. File mods BLOCKED. Shell/run_command BLOCKED");
    expect(researcher).toContain("ask parent for runtime verification");
    expect(researcher).toContain("Do not execute commands, write scratch files, or transfer files");
    expect(researcher).toContain("Browser control belongs to chrome-agent");
    for (const unavailable of ["run_background_process", "transfer_ssh_file", "SCRATCH_WORKSPACE", "Terminal Debug:", "browser_navigate", "write_to_file", "debug via terminal"]) {
      expect(researcher).not.toContain(unavailable);
    }
  });

  it("preserves process protection and subagent boundaries", () => {
    for (const prompt of [prompts.coder]) {
      expect(prompt).toContain("PROTECT_PROCESS: Blanket process termination is forbidden.");
      expect(prompt).toContain("Target PID ONLY after verifying ownership and authorization");
    }
    expect(prompts.coder).toContain("Git BLOCKED outside worktree");
    expect(prompts.coder).toContain("Edits outside assigned files BLOCKED");
  });

  it("retains subagent report fields", () => {
    for (const field of ["- Goal:", "- Conclusion:", "- Evidence:", "- Confidence:", "- Status:"]) {
      expect(prompts.coder).toContain(field);
      expect(prompts.researcher).toContain(field);
    }
  });

  it("resolves clarification and narration without removing permission gates", () => {
    for (const prompt of Object.values(prompts)) {
      expect(prompt).toContain("unresolved_material_ambiguity_after_available_evidence");
      expect(prompt).not.toContain("if decision_point:");
      // Narration stays subordinate to tool use and is result-led: pre-tool
      // text opens with what the previous tool result returned. The base
      // prompt keeps the long form; the orchestration prompts state the same
      // guarantee in the compact form.
      expect(prompt).toMatch(/[Nn]arration alongside tool use|narration supplements tool use/);
    }
    expect(prompts.coder).toContain("DESTRUCTIVE: Confirm irreversible or externally consequential operations");
  });
});
