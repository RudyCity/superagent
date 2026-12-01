import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const executionState = vi.hoisted(() => ({
  active: 0,
  maxActive: 0,
  started: [] as string[],
}));

vi.mock("../src/core/permissions.js", async (importOriginal) => {
  const original = await importOriginal<any>();
  return {
    ...original,
    executeToolCall: vi.fn(async (tc: any) => {
      executionState.active += 1;
      executionState.maxActive = Math.max(executionState.maxActive, executionState.active);
      executionState.started.push(tc.id);
      await new Promise((resolve) => setTimeout(resolve, 25));
      executionState.active -= 1;
      return { toolCallId: tc.id, name: tc.name, result: tc.id };
    }),
    getToolDescription: vi.fn(() => "parallel-test"),
    isDangerousCommand: vi.fn(() => false),
    isToolCallOutOfBounds: vi.fn(() => false),
    isModelConfigAccess: vi.fn(() => false),
    isSensitiveEnvFileAccess: vi.fn(() => false),
    isYoloMode: vi.fn(() => false),
    isFullYoloMode: vi.fn(() => false),
    isToolCallWithinYoloScope: vi.fn(() => false),
  };
});

import { ToolExecutor, shouldParallelizeToolCalls, buildToolCallSchedule } from "../src/core/agent/ToolExecutor.js";
import { readTool } from "../src/core/tools/fileReadTools.js";
import { writeToFileTool, replaceFileContentTool, multiReplaceFileContentTool, applyPatchTool } from "../src/core/tools/fileEditTools.js";
import type { ToolCall } from "../src/core/conversation.js";

const makeToolCall = (id: string, name = "read"): ToolCall => ({
  id,
  name,
  args: { filePaths: [`src/${id}.ts`] },
});

const spawnCall = (id: string, args: Record<string, unknown> = {}): ToolCall => ({
  id,
  name: "invoke_subagent",
  args: { typeName: "reviewer", role: id, prompt: `task ${id}`, ...args },
});

function makeAgent(isMultiAgent: boolean) {
  return {
    getActiveTools: vi.fn(async () => []),
    onEvent: vi.fn(),
    workingDirectory: process.cwd(),
    worktreePath: null,
    isMultiAgent,
    tier: isMultiAgent ? "master" : "single",
    delegationDepth: 1,
    planState: "IDLE",
    allowSessionOutOfBounds: false,
    allowSessionFileWriteOutOfBounds: false,
    allowSessionEnvAccess: false,
    allowSessionDangerous: false,
    isSimpleTask: false,
    simpleTaskApproved: false,
    getPlanFilePath: vi.fn(() => "plan.md"),
    getTaskFilePath: vi.fn(() => "task.md"),
    getWalkthroughFilePath: vi.fn(() => "walkthrough.md"),
    emitViolation: vi.fn(),
  };
}

describe("ToolExecutor parallel dispatch", () => {
  beforeEach(() => {
    executionState.active = 0;
    executionState.maxActive = 0;
    executionState.started = [];
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it.each([
    { mode: "single", isMultiAgent: false },
    { mode: "multi", isMultiAgent: true },
  ])("dispatches independent read-only calls concurrently in $mode mode", async ({ isMultiAgent }) => {
    const agent = makeAgent(isMultiAgent);
    const calls = [makeToolCall("read-a"), makeToolCall("read-b"), makeToolCall("read-c")];

    expect(shouldParallelizeToolCalls(calls, agent.workingDirectory)).toBe(true);

    const results = await ToolExecutor.executeTools(
      agent as any,
      calls,
      [],
      [],
      true,
      "test prompt"
    );

    expect(executionState.maxActive).toBeGreaterThan(1);
    expect(executionState.started).toHaveLength(3);
    expect(results.map((result) => result.toolCallId)).toEqual(["read-a", "read-b", "read-c"]);
  });

  it("denies a headless tool that is not in the explicit per-job allowlist", async () => {
    const agent = makeAgent(false) as any;
    agent.restrictHeadlessTools = true;
    agent.headlessAllowedTools = new Set(["read"]);
    const permissions = await import("../src/core/permissions.js");
    vi.mocked(permissions.executeToolCall).mockClear();

    const results = await ToolExecutor.executeTools(
      agent,
      [{ id: "denied-command", name: "run_command", args: { command: "dangerous command" } } as ToolCall],
      [],
      [],
      true,
      "test prompt",
    );

    expect(results).toHaveLength(1);
    expect(results[0].isError).toBe(true);
    expect(String(results[0].result)).toContain("not explicitly allowlisted");
    expect(permissions.executeToolCall).not.toHaveBeenCalled();
  });

  it("keeps mutating and shell calls out of the concurrent dispatch path", () => {
    expect(shouldParallelizeToolCalls([makeToolCall("read-a"), makeToolCall("write-a", "write_to_file")])).toBe(false);
    expect(shouldParallelizeToolCalls([makeToolCall("shell-a", "run_command"), makeToolCall("shell-b", "run_command")])).toBe(false);
    expect(shouldParallelizeToolCalls([makeToolCall("read-only-one")])).toBe(false);
  });

  it("schedules safe read groups around ordered side-effect barriers", () => {
    const calls = [
      makeToolCall("read-a"),
      makeToolCall("read-b"),
      { id: "write-a", name: "write_to_file", args: { files: [{ filePath: "src/x.ts", content: "x" }] } },
      makeToolCall("read-c"),
      makeToolCall("read-d"),
    ] as ToolCall[];

    const groups = buildToolCallSchedule(calls, process.cwd());

    expect(groups.map((group) => ({
      ids: group.calls.map((call) => call.id),
      parallel: group.parallel,
    }))).toEqual([
      { ids: ["read-a", "read-b"], parallel: true },
      { ids: ["write-a"], parallel: false },
      { ids: ["read-c", "read-d"], parallel: true },
    ]);
  });

  it.each([
    { name: "read", tool: readTool, args: { filePath: "src/example.ts" }, required: "filePaths" },
    { name: "write_to_file", tool: writeToFileTool, args: { filePath: "src/example.ts", content: "x" }, required: "files" },
    { name: "replace_file_content", tool: replaceFileContentTool, args: { filePath: "src/example.ts", targetContent: "x", replacementContent: "y", startLine: 1, endLine: 1 }, required: "edits" },
    { name: "multi_replace_file_content", tool: multiReplaceFileContentTool, args: { filePath: "src/example.ts", chunks: [] }, required: "files" },
    { name: "apply_patch", tool: applyPatchTool, args: { filePath: "src/example.ts", patchContent: "" }, required: "patches" },
  ])("rejects single-file invocation of $name and requires $required batch input", async ({ tool, args, required }) => {
    expect((tool.parameters as any).required).toContain(required);
    const exposedProperties = Object.keys((tool.parameters as any).properties || {});
    expect(exposedProperties).not.toContain("filePath");
    expect(exposedProperties).not.toContain("patchContent");
    expect(exposedProperties).not.toContain("targetContent");
    expect(exposedProperties).not.toContain("replacementContent");
    const result = await (tool as any).execute(args, process.cwd());
    expect(String(result)).toContain("disabled");
  });

  it("overlaps background delegation starts in one model turn", () => {
    const calls = [spawnCall("spawn-a"), spawnCall("spawn-b", { mode: "background" })];

    expect(shouldParallelizeToolCalls(calls, process.cwd())).toBe(true);
    expect(buildToolCallSchedule(calls, process.cwd()).map((group) => ({
      ids: group.calls.map((call) => call.id),
      parallel: group.parallel,
    }))).toEqual([{ ids: ["spawn-a", "spawn-b"], parallel: true }]);
  });

  it("keeps blocking delegations as ordered barriers", () => {
    const calls = [
      spawnCall("spawn-inline", { mode: "inline" }),
      spawnCall("spawn-wait", { wait: true }),
      spawnCall("spawn-bg-wait", { mode: "background", wait: true }),
      spawnCall("spawn-bg"),
    ];

    // An explicit mode wins over `wait`, exactly like the tool's own precedence.
    expect(buildToolCallSchedule(calls, process.cwd()).map((group) => ({
      ids: group.calls.map((call) => call.id),
      parallel: group.parallel,
    }))).toEqual([
      { ids: ["spawn-inline"], parallel: false },
      { ids: ["spawn-wait"], parallel: false },
      { ids: ["spawn-bg-wait", "spawn-bg"], parallel: true },
    ]);
  });

  it("does not let a background delegation jump a mutating barrier", () => {
    const calls = [
      spawnCall("spawn-a"),
      { id: "write-a", name: "write_to_file", args: { files: [{ filePath: "src/x.ts", content: "x" }] } },
      spawnCall("spawn-b"),
    ] as ToolCall[];

    expect(shouldParallelizeToolCalls(calls, process.cwd())).toBe(false);
    expect(buildToolCallSchedule(calls, process.cwd()).map((group) => group.calls.map((call) => call.id)))
      .toEqual([["spawn-a"], ["write-a"], ["spawn-b"]]);
  });

  it("starts background delegations concurrently while preserving result order", async () => {
    const agent = makeAgent(false);
    const calls = [spawnCall("spawn-a"), spawnCall("spawn-b"), spawnCall("spawn-c")];

    const results = await ToolExecutor.executeTools(agent as any, calls, [], [], true, "test prompt");

    expect(executionState.maxActive).toBeGreaterThan(1);
    expect(results.map((result) => result.toolCallId)).toEqual(["spawn-a", "spawn-b", "spawn-c"]);
  });

  it("auto-normalizes stringified JSON array in readTool", async () => {
    // Testing normalization on readTool itself with package.json
    const res = await readTool.execute({ filePaths: "[\"package.json\"]" }, process.cwd());
    expect(String(res)).not.toContain("disabled");
    expect(String(res)).toContain("superagent");
  });

  it("auto-normalizes stringified JSON array in ToolExecutor without triggering disabled single-file rejection", async () => {
    const agent = makeAgent(false);
    const call: ToolCall = {
      id: "read-stringified",
      name: "read",
      args: { filePaths: "[\"package.json\"]" },
    };

    const results = await ToolExecutor.executeTools(
      agent as any,
      [call],
      [],
      [],
      true,
      "test prompt"
    );

    expect(results).toHaveLength(1);
    expect(results[0].isError).toBeFalsy();
    expect(results[0].toolCallId).toBe("read-stringified");
  });

  it("auto-normalizes single path string in filePaths without rejection", async () => {
    const res = await readTool.execute({ filePaths: "package.json" }, process.cwd());
    expect(String(res)).not.toContain("disabled");
    expect(String(res)).toContain("superagent");
  });

  it("auto-normalizes stringified JSON array with Windows backslash paths in readTool", async () => {
    // Windows paths with unescaped backslashes like C:\Users\USER... typically fail JSON.parse
    const rawWindowsJson = "[\"C:\\Users\\USER\\Documents\\antigravity\\focused-mendel\\package.json\"]";
    const agent = makeAgent(false);
    const call: ToolCall = {
      id: "read-win",
      name: "read",
      args: { filePaths: rawWindowsJson },
    };

    ToolExecutor.normalizeToolCallArgs(call);
    expect(Array.isArray(call.args.filePaths)).toBe(true);
    expect((call.args.filePaths as string[])[0]).toContain("package.json");

    // Also verify object array with path property
    const objCall: ToolCall = {
      id: "read-obj",
      name: "read",
      args: { filePaths: [{ path: "package.json" }] },
    };
    ToolExecutor.normalizeToolCallArgs(objCall);
    expect(call.args.filePaths).toBeDefined();
    expect(objCall.args.filePaths).toEqual(["package.json"]);
  });
});

