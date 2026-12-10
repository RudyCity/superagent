import { describe, it, expect } from "vitest";
import { ToolExecutor } from "../src/core/agent/ToolExecutor.js";
import type { ToolCall } from "../src/core/conversation.js";

function tc(name: string, args: Record<string, unknown>): ToolCall {
  return { id: "test-1", name, args };
}

describe("ToolExecutor.normalizeToolCallArgs — singular rescue for edit tools", () => {
  it("write_to_file: rescues singular {filePath, content} into files[]", () => {
    const call = tc("write_to_file", { filePath: "a.txt", content: "hello" });
    ToolExecutor.normalizeToolCallArgs(call);
    expect(call.args.files).toEqual([{ filePath: "a.txt", content: "hello" }]);
  });

  it("write_to_file: preserves overwrite flag when present", () => {
    const call = tc("write_to_file", { filePath: "a.txt", content: "hello", overwrite: true });
    ToolExecutor.normalizeToolCallArgs(call);
    expect(call.args.files).toEqual([{ filePath: "a.txt", content: "hello", overwrite: true }]);
  });

  it("replace_file_content: rescues singular {filePath, targetContent, replacementContent} into edits[]", () => {
    const call = tc("replace_file_content", {
      filePath: "a.ts",
      targetContent: "old",
      replacementContent: "new",
    });
    ToolExecutor.normalizeToolCallArgs(call);
    expect(call.args.edits).toEqual([
      { filePath: "a.ts", targetContent: "old", replacementContent: "new" },
    ]);
  });

  it("replace_file_content: rescues oldString/newString aliases and keeps range when provided", () => {
    const call = tc("replace_file_content", {
      filePath: "a.ts",
      oldString: "old",
      newString: "new",
      startLine: 3,
      endLine: 9,
    });
    ToolExecutor.normalizeToolCallArgs(call);
    expect(call.args.edits).toEqual([
      { filePath: "a.ts", targetContent: "old", replacementContent: "new", startLine: 3, endLine: 9 },
    ]);
  });

  it("multi_replace_file_content: rescues singular {filePath, chunks} into files[]", () => {
    const chunks = [{ targetContent: "a", replacementContent: "b", startLine: 1, endLine: 2 }];
    const call = tc("multi_replace_file_content", { filePath: "a.ts", chunks });
    ToolExecutor.normalizeToolCallArgs(call);
    expect(call.args.files).toEqual([{ filePath: "a.ts", chunks }]);
  });

  it("apply_patch: rescues singular {filePath, patchContent} into patches[]", () => {
    const call = tc("apply_patch", { filePath: "a.ts", patchContent: "@@ -1 +1 @@" });
    ToolExecutor.normalizeToolCallArgs(call);
    expect(call.args.patches).toEqual([{ filePath: "a.ts", patchContent: "@@ -1 +1 @@" }]);
  });

  it("apply_patch: rescues {path, patch} aliases", () => {
    const call = tc("apply_patch", { path: "a.ts", patch: "@@ -1 +1 @@" });
    ToolExecutor.normalizeToolCallArgs(call);
    expect(call.args.patches).toEqual([{ filePath: "a.ts", patchContent: "@@ -1 +1 @@" }]);
  });

  it("does not fabricate a batch when required singular fields are missing", () => {
    const call = tc("write_to_file", { filePath: "a.txt" });
    ToolExecutor.normalizeToolCallArgs(call);
    expect(call.args.files).toBeUndefined();
  });

  it("leaves an already-batched call untouched", () => {
    const call = tc("write_to_file", { files: [{ filePath: "a.txt", content: "x" }] });
    ToolExecutor.normalizeToolCallArgs(call);
    expect(call.args.files).toEqual([{ filePath: "a.txt", content: "x" }]);
  });
});
