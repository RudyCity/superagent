import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../src/core/config/defaultConfig.js";

/**
 * Guard for the "no iteration cap" contract. `/setting-max-iterations 0`
 * already means unlimited; these assertions keep the shipped defaults, and the
 * runtime fallback, from quietly restoring a finite cap that raises the
 * "continue for another N steps?" prompt mid-task.
 */
const read = (relative: string) => readFileSync(new URL(relative, import.meta.url), "utf8");

describe("iteration limit defaults", () => {
  it("ships an uncapped agent loop", () => {
    expect(DEFAULT_CONFIG.settings?.maxIterations).toBe(0);
  });

  it("keeps goal mode uncapped by default", () => {
    expect(read("../src/core/agent.ts")).toContain(
      "DEFAULT_GOAL_MAX_ITERATIONS = Number.POSITIVE_INFINITY",
    );
  });

  it("resolves an unset or non-positive setting to unlimited instead of 500", () => {
    for (const file of ["../src/core/agent.ts", "../src/core/agent/ContextBuilder.ts"]) {
      const source = read(file);
      expect(source).not.toContain("|| 500");
      expect(source).toContain("configuredMax && configuredMax > 0 ? configuredMax : Infinity");
    }
  });
});
