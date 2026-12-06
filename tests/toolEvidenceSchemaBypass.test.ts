import { describe, it, expect } from "vitest";
import { formatToolEvidence, isSchemaBearingToolResult } from "../src/core/context/ToolEvidence.js";

const SCHEMA_PAYLOAD = JSON.stringify({
  name: "read",
  description: "Read file contents concurrently.",
  parameters: {
    type: "object",
    properties: {
      filePaths: { type: "array", items: { type: "string" } },
      offset: { type: "number" },
      limit: { type: "number" },
    },
    required: ["filePaths"],
  },
});

describe("isSchemaBearingToolResult", () => {
  it("recognises a describe_tool schema payload", () => {
    expect(isSchemaBearingToolResult("describe_tool", SCHEMA_PAYLOAD)).toBe(true);
  });

  it("recognises a list_tools schema payload", () => {
    expect(isSchemaBearingToolResult("list_tools", SCHEMA_PAYLOAD)).toBe(true);
  });

  it("ignores non-schema tools even when the payload mentions properties", () => {
    expect(isSchemaBearingToolResult("run_command", SCHEMA_PAYLOAD)).toBe(false);
  });

  it("ignores schema tools whose payload is not a schema document", () => {
    expect(isSchemaBearingToolResult("describe_tool", "Tool: read\nFormat: text")).toBe(false);
  });
});

describe("formatToolEvidence schema bypass", () => {
  it("returns a long schema payload verbatim instead of compacting it", () => {
    const out = formatToolEvidence(SCHEMA_PAYLOAD, "describe_tool", false, 200);
    expect(out).toBe(SCHEMA_PAYLOAD);
    expect(out).not.toContain("[truncated");
  });

  it("still compacts a long non-schema payload", () => {
    const noisy = Array.from({ length: 400 }, (_, i) => `log line ${i}`).join("\n");
    const out = formatToolEvidence(noisy, "run_command", false, 200);
    expect(out).toContain("[truncated");
    expect(out.length).toBeLessThan(noisy.length);
  });

  it("passes short output through untouched", () => {
    expect(formatToolEvidence("short", "run_command", false, 200)).toBe("short");
  });
});
