import { describe, expect, it } from "vitest";
import {
  applyRetryCountdownTick,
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

describe("applyRetryCountdownTick", () => {
  const banner = "\n[SYS] Rate limit (429). Retrying in 5s (attempt 1/5)...\n";

  it("counts down inside the banner line instead of stacking a second line", () => {
    const next = applyRetryCountdownTick(banner, "Retrying in 4s... ");
    expect(next).toBe("\n[SYS] Rate limit (429). Retrying in 4s (attempt 1/5)...\n");
    expect(next.split("\n").filter((line) => line.trim()).length).toBe(1);
  });

  it("keeps the attempt counter and retry-after hint while ticking", () => {
    const hinted = "\n[SYS] Rate limit (429). Retrying in 21s (attempt 2/5, retry-after)...\n";
    expect(applyRetryCountdownTick(hinted, "Retrying in 20s... ")).toContain(
      "Retrying in 20s (attempt 2/5, retry-after)..."
    );
  });

  it("ticks the current countdown line down to 1s", () => {
    let buffer = banner;
    for (const seconds of [4, 3, 2, 1]) {
      buffer = applyRetryCountdownTick(buffer, `Retrying in ${seconds}s... `);
    }
    expect(buffer).toBe("\n[SYS] Rate limit (429). Retrying in 1s (attempt 1/5)...\n");
  });

  it("appends the tick when no status line is present", () => {
    expect(applyRetryCountdownTick("", "Retrying in 3s... ")).toBe("Retrying in 3s... ");
    expect(applyRetryCountdownTick("Working.\n", "Retrying in 3s... ")).toBe(
      "Working.\nRetrying in 3s... "
    );
    expect(applyRetryCountdownTick("Working.", "Retrying in 3s... ")).toBe(
      "Working.\nRetrying in 3s... "
    );
  });

  it("leaves the buffer alone when the event is not a countdown", () => {
    expect(applyRetryCountdownTick(banner, "plain text")).toBe(banner);
  });
});
