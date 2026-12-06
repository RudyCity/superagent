/**
 * Regression tests for the docs-writer / data-analyst toolset narrowing.
 *
 * docs-writer writes docs but must never get shell or process-control tools.
 * data-analyst may run analysis commands but must never get file-write tools.
 */
import { describe, it, expect } from "vitest";
import {
  resolveSubagentToolset,
  subagentToolsets,
} from "../src/core/tools/toolsets.js";

function names(tools: Array<{ name: string }>): Set<string> {
  return new Set(tools.map((t) => t.name));
}

describe("docs-writer toolset narrowing", () => {
  it("has doc write tools but no shell or process tools", () => {
    const toolNames = names(
      resolveSubagentToolset("docs-writer", { toolset: "docs-writer" })
    );
    expect(toolNames.has("write_to_file")).toBe(true);
    expect(toolNames.has("run_command")).toBe(false);
    expect(toolNames.has("kill_process")).toBe(false);
    expect(toolNames.has("free_port")).toBe(false);
    expect(toolNames.has("bash")).toBe(false);
  });
});

describe("data-analyst toolset narrowing", () => {
  it("has shell for analysis but no write tools", () => {
    const toolNames = names(
      resolveSubagentToolset("data-analyst", { toolset: "data-analyst" })
    );
    expect(toolNames.has("run_command")).toBe(true);
    expect(toolNames.has("write_to_file")).toBe(false);
    expect(toolNames.has("apply_patch")).toBe(false);
    expect(toolNames.has("kill_process")).toBe(false);
  });
});

describe("coder toolset control", () => {
  it("still has both run_command and write_to_file", () => {
    const toolNames = names(resolveSubagentToolset("coder"));
    expect(toolNames.has("run_command")).toBe(true);
    expect(toolNames.has("write_to_file")).toBe(true);
  });
});

describe("subagentToolsets registry", () => {
  it("has both narrowed keys", () => {
    expect(subagentToolsets).toHaveProperty("docs-writer");
    expect(subagentToolsets).toHaveProperty("data-analyst");
  });
});
