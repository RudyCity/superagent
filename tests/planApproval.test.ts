import { afterEach, describe, expect, it } from "vitest";
import { presentPlanTool } from "../src/core/tools/planTools.js";
import { registerPlanHandler } from "../src/core/tools/state.js";
import { superagentToolset, chromeExtensionToolset } from "../src/core/tools/toolsets.js";

afterEach(() => registerPlanHandler(null));

describe("plan approval tool", () => {
  it("is available to both chat toolsets", () => {
    expect(superagentToolset.some(tool => tool.name === "present_plan")).toBe(true);
    expect(chromeExtensionToolset.some(tool => tool.name === "present_plan")).toBe(true);
  });

  it("returns approval only after the handler approves", async () => {
    let received = "";
    registerPlanHandler(async plan => {
      received = plan;
      return { approved: true };
    });
    const result = await presentPlanTool.execute({ plan: "# Plan\n- step one" }, process.cwd());
    expect(received).toContain("step one");
    expect(result).toBe("Plan approved by the user. Proceed with implementation.");
  });

  it("returns the rejection feedback and forbids editing", async () => {
    registerPlanHandler(async () => ({ approved: false, feedback: "split step two" }));
    const result = await presentPlanTool.execute({ plan: "plan" }, process.cwd());
    expect(result).toContain("Plan rejected by the user: split step two");
    expect(result).toContain("Do not edit files");
  });

  it("fails closed without an interactive client and validates input", async () => {
    expect(await presentPlanTool.execute({ plan: "plan" }, process.cwd()))
      .toContain("No plan handler is registered");
    registerPlanHandler(async () => ({ approved: true }));
    expect(await presentPlanTool.execute({ plan: "   " }, process.cwd()))
      .toContain("'plan' is required");
  });
});
