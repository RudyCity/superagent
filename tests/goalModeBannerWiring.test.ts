import { describe, it, expect, vi, afterAll } from "vitest";
import fs from "fs";
import path from "path";
import os from "os";

// Regression: the goal-mode banner above the CLI message input is driven by the
// `goalMode` state in src/app.tsx, rendered by WizardPanels behind the guard
// `goalMode && !activeWizard`. The `/goal <text>` handler (goalCommand) sets it
// through `ctx.setGoalMode?.(...)`, which is optional in SlashCommandContext.
// The generic slash-command dispatch in app.tsx omitted `setGoalMode`, so the
// optional call was a silent no-op: the agent ran in goal mode but the banner
// above the input never appeared.

const appSourcePath = path.join(process.cwd(), "src", "app.tsx");

describe("goal-mode banner wiring (app.tsx -> WizardPanels)", () => {
  it("passes setGoalMode into the generic handleSlashCommand context", () => {
    const source = fs.readFileSync(appSourcePath, "utf8");
    const dispatchStart = source.indexOf("await handleSlashCommand(trimmed, {");
    expect(dispatchStart, "generic handleSlashCommand dispatch not found in app.tsx").toBeGreaterThan(-1);
    const dispatchEnd = source.indexOf("as any", dispatchStart);
    expect(dispatchEnd).toBeGreaterThan(dispatchStart);
    const dispatchBlock = source.slice(dispatchStart, dispatchEnd);
    expect(dispatchBlock).toMatch(/\bsetGoalMode\b/);
  });

  it("feeds the goalMode state into WizardPanels above the input", () => {
    const source = fs.readFileSync(appSourcePath, "utf8");
    expect(source).toMatch(/goalMode=\{goalMode\}/);
    expect(source).toMatch(/const \[goalMode, setGoalMode\] = useState/);
  });
});

describe("goalCommand UI-state contract", () => {
  // Temp home so brain-workspace side effects stay isolated if reached.
  const tempHome = path.join(os.tmpdir(), "superagent-goal-wiring-test");
  vi.spyOn(os, "homedir").mockReturnValue(tempHome);

  afterAll(() => {
    const resolved = path.resolve(tempHome);
    const tmpRoot = path.resolve(os.tmpdir());
    if (resolved.startsWith(tmpRoot) && fs.existsSync(resolved)) {
      fs.rmSync(resolved, { recursive: true, force: true });
    }
  });

  it("sets agent.goalMode and notifies UI state via ctx.setGoalMode", async () => {
    const { goalCommand } = await import("../src/core/commands/agentCommands.js");
    const sendMessage = vi.fn(async () => undefined);
    const fakeAgent = {
      goalMode: null as string | null,
      getSessionId: () => "",
      sendMessage,
    };
    const addLine = vi.fn();
    const setGoalMode = vi.fn();
    const setIsProcessing = vi.fn();
    const context = {
      agent: fakeAgent,
      addLine,
      setGoalMode,
      setIsProcessing,
    } as unknown as Parameters<typeof goalCommand.execute>[1];

    await goalCommand.execute("ship the banner", context);

    expect(fakeAgent.goalMode).toBe("ship the banner");
    expect(setGoalMode).toHaveBeenCalledTimes(1);
    expect(setGoalMode).toHaveBeenCalledWith(
      expect.objectContaining({ goal: "ship the banner", startedAt: expect.any(Number) }),
    );
    expect(sendMessage).toHaveBeenCalledWith(expect.stringContaining("ship the banner"));
  });
});
