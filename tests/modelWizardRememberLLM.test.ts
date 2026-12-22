import { describe, it, expect, vi, beforeEach } from "vitest";

const tempHome = vi.hoisted(() => {
  const path = require("node:path") as typeof import("node:path");
  const os = require("node:os") as typeof import("node:os");
  return path.join(os.tmpdir(), `superagent-wizard-remember-${process.pid}`);
});

vi.mock("node:os", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:os")>();
  return { ...actual, homedir: () => tempHome, default: { ...actual, homedir: () => tempHome } };
});

import fs from "node:fs";
import { handlePresetStep } from "../src/hooks/wizard/useModelPresets.js";

const OPTIONS = [
  "1. Enabled (use active Superagent model)",
  "2. Choose dedicated model...",
  "3. Disabled (extractive only)",
  "< Back",
];

function makeCtx() {
  const state = {
    wizard: null as any,
    options: [] as string[],
    index: 0,
    input: "",
    lines: [] as any[],
  };
  const ctx = {
    setActiveWizard: (w: any) => {
      state.wizard = w;
    },
    setWizardOptions: (opts: string[]) => {
      state.options = opts;
    },
    setWizardAllOptions: (opts: string[]) => {
      state.options = opts;
    },
    setWizardSelectedIndex: (idx: number) => {
      state.index = idx;
    },
    addLine: (line: any) => {
      state.lines.push(line);
    },
    setInput: (value: string) => {
      state.input = value;
    },
    setContextLimit: () => {},
    setActiveModel: () => {},
    setWizardIsLoadingModels: () => {},
    get wizardSelectedIndex() {
      return state.index;
    },
    get wizardOptions() {
      return state.options;
    },
    get wizardIsLoadingModels() {
      return false;
    },
  };
  return { ctx, state };
}

const extra = {
  presetMode: "single" as const,
  modeLabel: "Single-Agent",
  now: 0,
  syncContextManagerModel: () => {},
  getPresetOptionsList: (
    models: Record<string, string>,
    consolidation?: { enabled?: boolean; model?: string },
  ) => {
    const consolLabel =
      consolidation?.enabled === false
        ? "disabled (extractive)"
        : consolidation?.model
          ? consolidation.model
          : "active Superagent model";
    return [
      `1. Single Agent Model (${models.MODEL_SINGLE_SUPERAGENT || "(not set)"})`,
      `8. Remember LLM Consolidation (${consolLabel})`,
      "9. Save Preset & Exit",
      "< Back",
    ];
  },
  getStep1Options: () => ["1. Load/Apply Model Preset"],
  getProfilePickerOptions: () => [],
  cleanFetchUrl: (url: string | undefined) => url || "",
};

describe("model preset wizard: remember LLM consolidation menu", () => {
  beforeEach(() => {
    fs.rmSync(tempHome, { recursive: true, force: true });
  });

  it("goes straight from create description to tier configuration list with consolidation entry", async () => {
    const { ctx, state } = makeCtx();
    const handled = await handlePresetStep(21, "My preset description", {}, ctx as any, extra);
    expect(handled).toBe(true);
    expect(state.wizard?.step).toBe(22);
    expect(state.wizard?.data.presetRememberLLMConsolidation).toBe("true");
    expect(state.wizard?.data.presetRememberLLMConsolidationModel).toBe("");
    expect(state.options).toContain("8. Remember LLM Consolidation (active Superagent model)");
  });

  it("opens consolidation options when selected from tier configuration", async () => {
    const { ctx, state } = makeCtx();
    await handlePresetStep(
      22,
      "8. Remember LLM Consolidation (active Superagent model)",
      { presetName: "demo", presetDescription: "desc", presetModels: "{}" },
      ctx as any,
      extra,
    );
    expect(state.wizard?.step).toBe(26);
    expect(state.options).toEqual(OPTIONS);
  });

  it("stores the enabled active-model choice and clears any dedicated model", async () => {
    const { ctx, state } = makeCtx();
    await handlePresetStep(
      26,
      "1. Enabled (use active Superagent model)",
      {
        presetName: "demo",
        presetDescription: "desc",
        presetModels: "{}",
        presetRememberLLMConsolidationModel: "mini@gpt-4o-mini",
      },
      ctx as any,
      extra,
    );
    expect(state.wizard?.step).toBe(22);
    expect(state.wizard?.data.presetRememberLLMConsolidation).toBe("true");
    expect(state.wizard?.data.presetRememberLLMConsolidationModel).toBe("");
    expect(state.options[1]).toBe("8. Remember LLM Consolidation (active Superagent model)");
  });

  it("opens provider picker for dedicated consolidation model", async () => {
    const { ctx, state } = makeCtx();
    await handlePresetStep(
      26,
      "2. Choose dedicated model...",
      { presetName: "demo", presetDescription: "desc", presetModels: "{}" },
      ctx as any,
      extra,
    );
    expect(state.wizard?.step).toBe(23);
    expect(state.wizard?.data.tier).toBe("consolidation");
    expect(state.options.length).toBeGreaterThan(0);
  });

  it("skips vision step when a dedicated consolidation model is picked", async () => {
    const { ctx, state } = makeCtx();
    await handlePresetStep(
      24,
      "gpt-4o-mini",
      {
        presetName: "demo",
        presetDescription: "desc",
        presetModels: "{}",
        tier: "consolidation",
        provider: "Mini",
      },
      ctx as any,
      extra,
    );
    expect(state.wizard?.step).toBe(22);
    expect(state.wizard?.data.presetRememberLLMConsolidation).toBe("true");
    expect(state.wizard?.data.presetRememberLLMConsolidationModel).toBe("mini@gpt-4o-mini");
    expect(state.options[1]).toBe("8. Remember LLM Consolidation (mini@gpt-4o-mini)");
  });

  it("stores the disabled choice", async () => {
    const { ctx, state } = makeCtx();
    await handlePresetStep(
      26,
      "3. Disabled (extractive only)",
      { presetName: "demo", presetDescription: "desc", presetModels: "{}" },
      ctx as any,
      extra,
    );
    expect(state.wizard?.step).toBe(22);
    expect(state.wizard?.data.presetRememberLLMConsolidation).toBe("false");
    expect(state.options[1]).toBe("8. Remember LLM Consolidation (disabled (extractive))");
  });

  it("rejects invalid choices without advancing", async () => {
    const { ctx, state } = makeCtx();
    await handlePresetStep(26, "banana", { presetModels: "{}" }, ctx as any, extra);
    expect(state.wizard).toBeNull();
    expect(state.lines.at(-1)?.type).toBe("error");
  });

  it("returns from consolidation menu back to tier configuration", async () => {
    const { ctx, state } = makeCtx();
    await handlePresetStep(
      26,
      "< Back",
      { presetName: "demo", presetDescription: "desc", presetModels: "{}" },
      ctx as any,
      extra,
    );
    expect(state.wizard?.step).toBe(22);
    expect(state.options[0]).toContain("Single Agent Model");
  });

  it("returns from tier configuration back to description", async () => {
    const { ctx, state } = makeCtx();
    await handlePresetStep(
      22,
      "< Back",
      { presetName: "demo", presetDescription: "desc", presetModels: "{}" },
      ctx as any,
      extra,
    );
    expect(state.wizard?.step).toBe(21);
    expect(state.input).toBe("desc");
  });

  it("goes straight from edit description to tier configuration list", async () => {
    const { ctx, state } = makeCtx();
    await handlePresetStep(
      31,
      "updated description",
      {
        presetName: "demo",
        presetDescription: "desc",
        presetModels: "{}",
        presetRememberLLMConsolidation: "true",
        presetRememberLLMConsolidationModel: "mini@gpt-4o-mini",
      },
      ctx as any,
      extra,
    );
    expect(state.wizard?.step).toBe(32);
    expect(state.options[1]).toBe("8. Remember LLM Consolidation (mini@gpt-4o-mini)");
  });

  it("stores the edit-flow disabled choice and returns to tier configuration", async () => {
    const { ctx, state } = makeCtx();
    await handlePresetStep(
      36,
      "3. Disabled (extractive only)",
      { presetName: "demo", presetDescription: "desc", presetModels: "{}" },
      ctx as any,
      extra,
    );
    expect(state.wizard?.step).toBe(32);
    expect(state.wizard?.data.presetRememberLLMConsolidation).toBe("false");
  });
});
