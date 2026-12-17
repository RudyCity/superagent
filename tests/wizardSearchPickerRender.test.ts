/**
 * wizardSearchPickerRender.test.ts - real Ink render of the searchable provider
 * picker: the visible list must follow the typed query, and the title must say
 * so, because the key handler selects whatever is highlighted here.
 */
import { describe, it, expect, afterEach } from "vitest";
import React from "react";
import { render, cleanup } from "ink-testing-library";
import { WizardSearchPicker } from "../src/components/wizard-search-picker.js";
import { PROVIDER_TEMPLATE_LABELS } from "../src/core/loginWizardLogic.js";

const TEMPLATES = [...PROVIDER_TEMPLATE_LABELS];

afterEach(() => {
  cleanup();
});

function renderPicker(query: string, selectedIndex = 0, maxVisible?: number): string {
  const element = React.createElement(WizardSearchPicker, {
    baseTitle: "🔑 SELECT PROVIDER TEMPLATE",
    borderColor: "cyan",
    query,
    options: TEMPLATES,
    selectedIndex,
    maxVisible,
    noun: "providers",
  });
  const instance = render(element as any);
  const output = instance.lastFrame() ?? "";
  instance.unmount();
  return output;
}

describe("WizardSearchPicker", () => {
  it("filters the visible provider list down to the typed query", () => {
    const output = renderPicker("chatgpt");
    expect(output).toContain("ChatGPT (OAuth)");
    expect(output).not.toContain("OpenRouter");
    expect(output).toContain(`1/${TEMPLATES.length} results`);
  });

  it("advertises type-to-filter when idle and still lists the full catalog", () => {
    const output = renderPicker("", 0, 6);
    expect(output).toContain("type to filter");
    expect(output).toContain("OpenRouter");
    expect(output).toContain("more options below");
  });

  it("renders provider names without their internal ordinals", () => {
    const output = renderPicker("", 0, 6);
    expect(output).not.toMatch(/\b\d+\.\s+OpenRouter/);
    expect(output).not.toMatch(/\b\d+\.\s+OpenAI/);
    expect(output).toContain("Custom OpenAI Endpoint");
  });

  it("renders the no-results placeholder for an unmatched query", () => {
    const output = renderPicker("qqqqqq");
    expect(output).toContain("(no results)");
    expect(output).toContain(`0/${TEMPLATES.length} results`);
  });
});
