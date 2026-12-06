import { describe, it, expect } from "vitest";
import { stripAnsi } from "../src/core/tools/ansi.js";

describe("stripAnsi", () => {
  it("removes SGR colour sequences", () => {
    expect(stripAnsi("\u001b[31mFAIL\u001b[39m tests/a.test.ts")).toBe("FAIL tests/a.test.ts");
  });

  it("removes bold and reset sequences", () => {
    expect(stripAnsi("\u001b[1mbold\u001b[22m and \u001b[0mreset")).toBe("bold and reset");
  });

  it("removes cursor movement and erase sequences", () => {
    expect(stripAnsi("a\u001b[2Kb\u001b[1Ac")).toBe("abc");
  });

  it("removes OSC sequences terminated by BEL", () => {
    expect(stripAnsi("\u001b]0;window title\u0007visible")).toBe("visible");
  });

  it("removes OSC sequences terminated by ST", () => {
    expect(stripAnsi("\u001b]8;;https://example.com\u001b\\link")).toBe("link");
  });

  it("leaves plain text untouched", () => {
    const plain = "no escapes here\nsecond line";
    expect(stripAnsi(plain)).toBe(plain);
  });

  it("returns empty and falsy input unchanged", () => {
    expect(stripAnsi("")).toBe("");
  });

  it("preserves newlines and tabs", () => {
    expect(stripAnsi("\u001b[32ma\tb\u001b[0m\nc")).toBe("a\tb\nc");
  });

  it("handles a realistic vitest failure block", () => {
    const raw = "\u001b[31m\u001b[1mFAIL\u001b[22m\u001b[39m tests/x.test.ts\n\u001b[2m>\u001b[22m suite\n";
    const clean = stripAnsi(raw);
    expect(clean).not.toContain("\u001b");
    expect(clean).toContain("FAIL tests/x.test.ts");
  });
});
