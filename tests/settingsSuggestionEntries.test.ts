import { describe, it, expect } from "vitest";
import {
  getDashboardSuggestions,
  getSuggestionDescriptions,
} from "../src/utils/dashboardSuggestions.js";

describe("setting command palette entries", () => {
  it("describes the settings that ship with the team layer", () => {
    const descriptions = getSuggestionDescriptions();
    expect(descriptions["/setting-team-coordination"]).toMatch(/team goal/i);
    expect(descriptions["/setting-max-subagents"]).toMatch(/subagent rows/i);
  });

  it("offers the row-count values for /setting-max-subagents", () => {
    const suggestions = getDashboardSuggestions("/setting-max-subagents 1");
    expect(suggestions).toContain("/setting-max-subagents 1");
    expect(suggestions.length).toBeGreaterThan(0);
    expect(suggestions.every((value) => value.startsWith("/setting-max-subagents "))).toBe(true);
  });

  it("lists every supported row count", () => {
    const descriptions = getSuggestionDescriptions();
    expect(descriptions["/setting-max-subagents"]).toBeDefined();
    const all = getDashboardSuggestions("/setting-max-subagents ");
    expect(all).toContain("/setting-max-subagents 1");
    expect(all).toContain("/setting-max-subagents 10");
  });
});
