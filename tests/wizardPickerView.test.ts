/**
 * wizardPickerView.test.ts - type-to-filter view math shared by the provider
 * pickers in the login and model wizards.
 */
import { describe, it, expect } from "vitest";
import {
  buildPickerView,
  originalChoiceIndex,
  pickerChoice,
  pickerTitle,
  stripOptionNumber,
  PICKER_EMPTY_LABEL,
  type PickerView,
} from "../src/utils/wizardPickerView.js";
import { PROVIDER_TEMPLATE_LABELS } from "../src/core/loginWizardLogic.js";

const TEMPLATES = [...PROVIDER_TEMPLATE_LABELS];

describe("buildPickerView", () => {
  it("returns every option and clamps the selection when the query is blank", () => {
    const view = buildPickerView(["1. OpenRouter", "2. OpenAI"], "   ", 7);
    expect(view.isSearching).toBe(false);
    expect(view.options).toEqual(["1. OpenRouter", "2. OpenAI"]);
    expect(view.selectedIndex).toBe(1);
  });

  it("narrows the list and clamps the selection while filtering", () => {
    const view = buildPickerView(TEMPLATES, "openrouter", 20);
    expect(view.isSearching).toBe(true);
    expect(view.options.length).toBeGreaterThan(0);
    expect(view.options.length).toBeLessThan(TEMPLATES.length);
    expect(view.options[0]).toMatch(/OpenRouter/i);
    expect(view.selectedIndex).toBeLessThanOrEqual(view.options.length - 1);
  });

  it("keeps the numbered prefix so a filtered label still resolves to a provider", () => {
    const view = buildPickerView(TEMPLATES, "chatgpt", 0);
    expect(view.options.length).toBeGreaterThan(0);
    expect(view.options[0]).toMatch(/^\d+\.\s+ChatGPT/i);
  });

  it("exposes an empty option list when nothing matches", () => {
    const view = buildPickerView(TEMPLATES, "qqqqqq", 3);
    expect(view.isSearching).toBe(true);
    expect(view.options).toEqual([]);
    expect(view.selectedIndex).toBe(0);
  });
});

describe("pickerChoice", () => {
  it("resolves the highlighted option from the filtered view", () => {
    const view = buildPickerView(TEMPLATES, "openrouter", 0);
    expect(pickerChoice(view)).toBe(view.options[0]);
  });

  it("returns null for the no-results placeholder and for an empty view", () => {
    const placeholder: PickerView = {
      options: [PICKER_EMPTY_LABEL],
      selectedIndex: 0,
      query: "qqqqqq",
      isSearching: true,
    };
    expect(pickerChoice(placeholder)).toBeNull();
    expect(pickerChoice(buildPickerView(TEMPLATES, "qqqqqq", 0))).toBeNull();
  });
});

describe("originalChoiceIndex", () => {
  it("maps a filtered provider label back to its 1-based position in the full list", () => {
    const openai = TEMPLATES.find((o) => /OpenAI/i.test(o) && !/Custom/i.test(o))!;
    const idx = originalChoiceIndex(TEMPLATES, openai);
    expect(idx).toBeGreaterThan(0);
    expect(TEMPLATES[idx - 1]).toBe(openai);
  });

  it("returns 0 for a choice outside the list", () => {
    expect(originalChoiceIndex(TEMPLATES, "< Back")).toBe(0);
  });
});

describe("pickerTitle", () => {
  it("shows the live result count while searching", () => {
    const view = buildPickerView(TEMPLATES, "openrouter", 0);
    const title = pickerTitle("🔑 SELECT PROVIDER TEMPLATE", view, TEMPLATES.length, "providers");
    expect(title).toContain(`${view.options.length}/${TEMPLATES.length} results`);
    expect(title).toContain('🔍 "openrouter"');
  });

  it("advertises type-to-filter and the total count when idle", () => {
    const view = buildPickerView(TEMPLATES, "", 0);
    const title = pickerTitle("🔑 SELECT PROVIDER TEMPLATE", view, TEMPLATES.length, "providers");
    expect(title).toContain(`${TEMPLATES.length} providers`);
    expect(title).toContain("type to filter");
  });
});

describe("PICKER_EMPTY_LABEL", () => {
  it("is distinct from a real provider label", () => {
    expect(TEMPLATES).not.toContain(PICKER_EMPTY_LABEL);
  });
});

describe("stripOptionNumber", () => {
  it("removes the ordinal a provider option carries internally", () => {
    expect(stripOptionNumber("4. Custom OpenAI Endpoint")).toBe("Custom OpenAI Endpoint");
    expect(stripOptionNumber("24. ChatGPT (OAuth)")).toBe("ChatGPT (OAuth)");
    expect(stripOptionNumber("2. OpenAI Test [openai]")).toBe("OpenAI Test [openai]");
  });

  it("leaves labels without an ordinal untouched", () => {
    expect(stripOptionNumber("< Back")).toBe("< Back");
    expect(stripOptionNumber("gpt-4o")).toBe("gpt-4o");
    expect(stripOptionNumber("(no results)")).toBe("(no results)");
  });
});
