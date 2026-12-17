import { describe, it, expect } from "vitest";
import { getSystemCheckCache, updateSystemCheckCache, clearSystemCheckCache } from "../src/core/config/systemCache.js";

describe("Startup Optimization & System Cache", () => {
  it("should update and read system check cache", () => {
    updateSystemCheckCache({ rg: true, uv: true, python: true });
    const cache = getSystemCheckCache();
    expect(cache).toBeDefined();
    expect(cache?.rg).toBe(true);
    expect(cache?.uv).toBe(true);
    expect(cache?.python).toBe(true);
  });

  it("should persist cache across reads", () => {
    const before = getSystemCheckCache();
    expect(before).toBeDefined();
    updateSystemCheckCache({ officeCli: true });
    const after = getSystemCheckCache();
    expect(after?.officeCli).toBe(true);
  });
});
