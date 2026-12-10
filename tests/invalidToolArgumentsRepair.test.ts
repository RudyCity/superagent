import { describe, it, expect } from "vitest";
import { InvalidToolArgumentsError } from "ai";
import {
  isInvalidToolArgumentsError,
  extractInvalidToolCallInfo,
  repairTruncatedToolArgs,
  repairTruncatedToolCall,
  isRetryableError,
} from "../src/core/agent/AgentUtils.js";

function makeInvalidArgsError() {
  return new InvalidToolArgumentsError({
    toolName: "team_task",
    toolArgs: '{"action":"add_bulk"',
    cause: new Error("JSON Parse error: Expected '}'"),
  });
}

describe("repairTruncatedToolArgs", () => {
  it("closes a truncated object at a token boundary", () => {
    expect(repairTruncatedToolArgs('{"action":"add_bulk"')).toBe('{"action":"add_bulk"}');
  });

  it("closes nested arrays/objects in the right order", () => {
    expect(repairTruncatedToolArgs('{"action":"add_bulk","tasks":[{"title":"A"}')).toBe(
      '{"action":"add_bulk","tasks":[{"title":"A"}]}'
    );
  });

  it("returns null when truncated mid-string (partial values must not execute)", () => {
    expect(repairTruncatedToolArgs('{"action":"add_bulk","tasks":[{"title":"A')).toBeNull();
  });

  it("returns null for already-valid JSON", () => {
    expect(repairTruncatedToolArgs('{"action":"list"}')).toBeNull();
  });

  it("returns null for mismatched brackets", () => {
    expect(repairTruncatedToolArgs('{"a":[}')).toBeNull();
  });

  it("returns null for non-object args", () => {
    expect(repairTruncatedToolArgs("[]")).toBeNull();
    expect(repairTruncatedToolArgs("")).toBeNull();
  });
});

describe("repairTruncatedToolCall (SDK experimental_repairToolCall hook)", () => {
  const baseCall = { toolCallId: "call_1", toolName: "team_task", args: '{"action":"add_bulk"' };

  it("repairs boundary-truncated args", async () => {
    const repaired: any = await (repairTruncatedToolCall as any)({
      toolCall: baseCall,
      tools: {},
      parameterSchema: () => ({}),
      system: undefined,
      messages: [],
      error: makeInvalidArgsError(),
    });
    expect(repaired).not.toBeNull();
    expect(repaired.args).toBe('{"action":"add_bulk"}');
    expect(repaired.toolName).toBe("team_task");
    expect(repaired.toolCallId).toBe("call_1");
  });

  it("returns null for mid-string truncation so the SDK rethrows", async () => {
    const repaired: any = await (repairTruncatedToolCall as any)({
      toolCall: { ...baseCall, args: '{"action":"add_bulk","tasks":[{"title":"A' },
      tools: {},
      parameterSchema: () => ({}),
      system: undefined,
      messages: [],
      error: makeInvalidArgsError(),
    });
    expect(repaired).toBeNull();
  });

  it("returns null for unavailable-tool errors", async () => {
    const noSuch = new Error("Model tried to call unavailable tool 'nope'.");
    noSuch.name = "AI_NoSuchToolError";
    const repaired: any = await (repairTruncatedToolCall as any)({
      toolCall: baseCall,
      tools: {},
      parameterSchema: () => ({}),
      system: undefined,
      messages: [],
      error: noSuch,
    });
    expect(repaired).toBeNull();
  });
});

describe("isInvalidToolArgumentsError / extractInvalidToolCallInfo", () => {
  it("detects a real SDK InvalidToolArgumentsError", () => {
    const err = makeInvalidArgsError();
    expect(isInvalidToolArgumentsError(err)).toBe(true);
    expect(extractInvalidToolCallInfo(err)).toEqual({
      toolName: "team_task",
      toolArgs: '{"action":"add_bulk"',
    });
  });

  it("detects wrapped errors (lastError / errors[])", () => {
    const err = makeInvalidArgsError();
    expect(isInvalidToolArgumentsError({ lastError: err })).toBe(true);
    expect(isInvalidToolArgumentsError({ errors: [new Error("x"), err] })).toBe(true);
    expect(extractInvalidToolCallInfo({ lastError: err }).toolName).toBe("team_task");
  });

  it("detects by message when the class marker is lost", () => {
    const err = new Error('Invalid arguments for tool team_task: JSON parsing failed: Text: {"action":"add_bulk"');
    expect(isInvalidToolArgumentsError(err)).toBe(true);
  });

  it("does not flag unrelated errors", () => {
    expect(isInvalidToolArgumentsError(new Error("network timeout"))).toBe(false);
    expect(isInvalidToolArgumentsError(null)).toBe(false);
    expect(isInvalidToolArgumentsError("boom")).toBe(false);
  });
});

describe("isRetryableError", () => {
  it("treats invalid tool arguments as non-retryable (no blind retry loop)", () => {
    expect(isRetryableError(makeInvalidArgsError())).toBe(false);
    expect(
      isRetryableError(new Error('Invalid arguments for tool team_task: JSON parsing failed: Text: {"action":"add_bulk"'))
    ).toBe(false);
  });
});
