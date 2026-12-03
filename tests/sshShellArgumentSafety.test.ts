import { describe, it, expect } from "vitest";
import { boundedCountForShell } from "../src/core/ssh/sshCommands.js";

describe("remote shell count arguments", () => {
  it("accepts plain integer numbers", () => {
    expect(boundedCountForShell(42, 50, 1, 5000)).toBe(42);
  });

  it("parses numeric strings", () => {
    expect(boundedCountForShell("120", 50, 1, 5000)).toBe(120);
  });

  it("falls back instead of passing a shell fragment through", () => {
    expect(boundedCountForShell("1p; w /tmp/owned", 50, 1, 5000)).toBe(50);
    expect(boundedCountForShell("1e id", 100, 1, 5000)).toBe(100);
    expect(boundedCountForShell({ malicious: true }, 2, 0, 50)).toBe(2);
  });

  it("clamps out-of-range values", () => {
    expect(boundedCountForShell(-5, 1, 1, 5000)).toBe(1);
    expect(boundedCountForShell(1e9, 100, 1, 5000)).toBe(5000);
    expect(boundedCountForShell(3.9, 1, 1, 5000)).toBe(3);
  });
});
