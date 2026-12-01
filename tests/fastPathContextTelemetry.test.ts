/**
 * Fast-path context telemetry.
 *
 * The line is written to superagent.log on every conversational fast-path turn so
 * the default digest budget (settings.guidelines.fastPathRulesLines) can be tuned
 * from real session sizes instead of guesswork.
 */
import { describe, it, expect } from "vitest";
import { formatFastPathContextTelemetry } from "../src/core/agent/FastPath.js";

describe("formatFastPathContextTelemetry", () => {
  it("reports size, section count, budget and injected markers", () => {
    const context = [
      "# ACTIVE WORKSPACE: \"/repo\"",
      "- WORKSPACE_GROUNDING: ...",
      "PROJECT-SCOPED RULES (condensed):\nRULE-1",
      "MANDATORY SKILLS (headers only):\n- instruction-fidelity",
    ].join("\n\n");

    const line = formatFastPathContextTelemetry(context, 40);

    expect(line).toContain(`FastPath context: ${context.length} chars`);
    expect(line).toContain("4 sections");
    expect(line).toContain("rules budget 40 lines");
    expect(line).toContain("injected [PROJECT-SCOPED RULES, MANDATORY SKILLS]");
  });

  it("says none when only workspace facts were injected", () => {
    const line = formatFastPathContextTelemetry('# ACTIVE WORKSPACE: "/repo"', 0);
    expect(line).toContain("rules budget 0 lines");
    expect(line).toContain("injected [none]");
  });

  it("names design and persona markers when present", () => {
    const context = ["PROJECT DESIGN SYSTEM (design.md):\ntokens", "AGENT PERSONA (soul.md):\nvoice"].join("\n\n");
    const line = formatFastPathContextTelemetry(context, 40);
    expect(line).toContain("injected [PROJECT DESIGN SYSTEM, AGENT PERSONA]");
  });
});
