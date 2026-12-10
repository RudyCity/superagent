import { describe, it, expect } from "vitest";
import { ToolExecutor } from "../src/core/agent/ToolExecutor.js";
import type { ToolCall } from "../src/core/conversation.js";

function tc(name: string, args: Record<string, unknown>): ToolCall {
  return { id: "test-1", name, args };
}

describe("ToolExecutor.normalizeToolCallArgs — read batch contract", () => {
  it("preserves per-file {path, offset, limit} entries instead of stripping them to bare strings", () => {
    const call = tc("read", {
      filePaths: [{ path: "src/a.ts", offset: 10, limit: 50 }, "src/b.ts"],
    });
    ToolExecutor.normalizeToolCallArgs(call);
    expect(call.args.filePaths).toEqual([
      { path: "src/a.ts", offset: 10, limit: 50 },
      "src/b.ts",
    ]);
  });

  it("collapses object entries without offset/limit to plain path strings", () => {
    const call = tc("read", { filePaths: [{ path: "src/a.ts" }] });
    ToolExecutor.normalizeToolCallArgs(call);
    expect(call.args.filePaths).toEqual(["src/a.ts"]);
  });

  it("rescues singular {filePath} shape into a batch array", () => {
    const call = tc("read", { filePath: "src/a.ts" });
    ToolExecutor.normalizeToolCallArgs(call);
    expect(call.args.filePaths).toEqual(["src/a.ts"]);
  });

  it("rescues singular {path} shape into a batch array", () => {
    const call = tc("read", { path: "src/a.ts" });
    ToolExecutor.normalizeToolCallArgs(call);
    expect(call.args.filePaths).toEqual(["src/a.ts"]);
  });

  it("rescues singular {filePath: {path, offset, limit}} preserving the range", () => {
    const call = tc("read", { filePath: { path: "src/a.ts", offset: 5, limit: 20 } });
    ToolExecutor.normalizeToolCallArgs(call);
    expect(call.args.filePaths).toEqual([{ path: "src/a.ts", offset: 5, limit: 20 }]);
  });

  it("normalizes a stringified JSON array of objects keeping ranges", () => {
    const call = tc("read", {
      filePaths: JSON.stringify([{ path: "src/a.ts", offset: 1, limit: 10 }]),
    });
    ToolExecutor.normalizeToolCallArgs(call);
    expect(call.args.filePaths).toEqual([{ path: "src/a.ts", offset: 1, limit: 10 }]);
  });

  it("drops empty/blank entries but keeps valid ones", () => {
    const call = tc("read", { filePaths: ["", "  ", "src/a.ts", { path: "" }] });
    ToolExecutor.normalizeToolCallArgs(call);
    expect(call.args.filePaths).toEqual(["src/a.ts"]);
  });

  it("does not touch non-read batch tools", () => {
    const call = tc("write_to_file", { files: [{ filePath: "a.txt", content: "hi" }] });
    ToolExecutor.normalizeToolCallArgs(call);
    expect(call.args.files).toEqual([{ filePath: "a.txt", content: "hi" }]);
    expect(call.args.filePaths).toBeUndefined();
  });
});
