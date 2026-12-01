import { describe, expect, it } from "vitest";
import {
  isRetryStatusBanner,
  isRetryStatusText,
  stripTrailingRetryStatusLines,
} from "../src/utils/text.js";

describe("retry status text helpers", () => {
  it("recognizes banners, countdown ticks and their truncated residue", () => {
    expect(isRetryStatusBanner("\n[SYS] Rate limit (429). Retrying in 20s (attempt 1/5)...\n")).toBe(true);
    expect(isRetryStatusText("[SYS] Rate limit (429). Retrying in 20s (attempt 1/5)...")).toBe(true);
    expect(isRetryStatusText("[SYS] Rate limit (429).")).toBe(true);
    expect(isRetryStatusText("[SYS] Server overloaded (503).")).toBe(true);
    expect(isRetryStatusText("[SYS] Communication error: socket hang up. Retrying in 5s...")).toBe(true);
    expect(isRetryStatusText("[SYS] Retrying in 50s (attempt 3/5)...")).toBe(true);
    expect(isRetryStatusText("Retrying in 15s... ")).toBe(true);
  });

  it("does not treat normal answers as retry status", () => {
    expect(isRetryStatusText("Here is the plan: retry the request")).toBe(false);
    expect(isRetryStatusText("[SYS] Discarded 120 chars from the interrupted attempt; regenerating.")).toBe(false);
    expect(isRetryStatusBanner("[SYS] Rate limit (429).")).toBe(false);
    expect(isRetryStatusText("")).toBe(false);
  });

  it("collapses stacked attempts onto the text before them", () => {
    const buffer =
      "Working on it.\n" +
      "\n[SYS] Rate limit (429). Retrying in 20s (attempt 1/5)...\n" +
      "[SYS] Rate limit (429).\r\n" +
      "\n[SYS] Rate limit (429). Retrying in 50s (attempt 2/5)...\n";

    expect(stripTrailingRetryStatusLines(buffer)).toBe("Working on it.\n");
  });

  it("removes a lone retry status block, leaving an empty string", () => {
    expect(
      stripTrailingRetryStatusLines("\n[SYS] Rate limit (429). Retrying in 15s (attempt 3/5)...\r\n")
    ).toBe("");
  });

  it("keeps text that does not end with retry status untouched", () => {
    const normal = "Final answer.\n\nNotes:\n- item";
    expect(stripTrailingRetryStatusLines(normal)).toBe(normal);
    expect(stripTrailingRetryStatusLines("")).toBe("");
  });
});
