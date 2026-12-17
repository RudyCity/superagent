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
  "2. Disabled (extractive only)",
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
  getPresetOptionsList: (models: Record<string, string>) => [
    `1. Single Agent Model (${models.MODEL_SINGLE_SUPERAGENT || "(not set)"})`,
    "8. Save Preset & Exit",
    "< Back",
  ],
  getStep1Options: () => ["1. Load/Apply Model Preset"],
  getProfilePickerOptions: () => [],
  cleanFetchUrl: (url: string | undefined) => url || "",
};

describe("model preset wizard: remember LLM consolidation step", () => {
  beforeEach(() => {
    fs.rmSync(tempHome, { recursive: true, force: true });
  });

  it("asks for remember LLM consolidation when creating a preset", async () => {
    const { ctx, state } = makeCtx();
    const handled = await handlePresetStep(21, "My preset description", {}, ctx as any, extra);
    expect(handled).toBe(true);
    expect(state.wizard?.step).toBe(26);
    expect(state.wizard?.data.presetRememberLLMConsolidation).toBe("true");
    expect(state.options).toEqual(OPTIONS);
  });

  it("stores the enabled choice and continues to tier configuration", async () => {
    const { ctx, state } = makeCtx();
    await handlePresetStep(
      26,
      "1. Enabled (use active Superagent model)",
      { presetName: "demo", presetDescription: "desc", presetModels: "{}" },
      ctx as any,
      extra,
    );
    expect(state.wizard?.step).toBe(22);
    expect(state.wizard?.data.presetRememberLLMConsolidation).toBe("true");
    expect(state.options[0]).toContain("Single Agent Model");
  });

  it("stores the disabled choice", async () => {
    const { ctx, state } = makeCtx();
    await handlePresetStep(
      26,
      "2. Disabled (extractive only)",
      { presetName: "demo", presetDescription: "desc", presetModels: "{}" },
      ctx as any,
      extra,
    );
    expect(state.wizard?.step).toBe(22);
    expect(state.wizard?.data.presetRememberLLMConsolidation).toBe("false");
  });

  it("rejects invalid choices without advancing", async () => {
    const { ctx, state } = makeCtx();
    await handlePresetStep(26, "banana", { presetModels: "{}" }, ctx as any, extra);
    expect(state.wizard).toBeNull();
    expect(state.lines.at(-1)?.type).toBe("error");
  });

  it("returns from tier configuration to the consolidation step", async () => {
    const { ctx, state } = makeCtx();
    await handlePresetStep(
      22,
      "< Back",
      { presetName: "demo", presetDescription: "desc", presetModels: "{}" },
      ctx as any,
      extra,
    );
    expect(state.wizard?.step).toBe(26);
    expect(state.options).toEqual(OPTIONS);
  });

  it("asks for the consolidation choice after editing the description", async () => {
    const { ctx, state } = makeCtx();
    await handlePresetStep(
      31,
      "updated description",
      { presetName: "demo", presetDescription: "desc", presetModels: "{}" },
      ctx as any,
      extra,
    );
    expect(state.wizard?.step).toBe(36);
    expect(state.options).toEqual(OPTIONS);
  });

  it("stores the edit-flow choice and returns to tier configuration", async () => {
    const { ctx, state } = makeCtx();
    await handlePresetStep(
      36,
      "2. Disabled (extractive only)",
      { presetName: "demo", presetDescription: "desc", presetModels: "{}" },
      ctx as any,
      extra,
    );
    expect(state.wizard?.step).toBe(32);
    expect(state.wizard?.data.presetRememberLLMConsolidation).toBe("false");
  });
});
