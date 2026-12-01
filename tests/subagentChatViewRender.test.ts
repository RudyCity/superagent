import { describe, it, expect, afterEach } from "vitest";
import React from "react";
import { render } from "ink-testing-library";
import { SubagentChatView } from "../src/components/subagent-chat-view.js";
import { subagentInstances } from "../src/core/tools.js";

/**
 * Render smoke tests for the subagent transcript pane. These complement the pure
 * builder tests: they prove the Ink tree mounts, the header is rendered and the
 * reader is told how to leave.
 */

function seedInstance(overrides: Record<string, unknown> = {}) {
  const instance = {
    id: "wx1",
    typeName: "coder",
    role: "coder",
    status: "completed",
    prompt: "Implement the store",
    logs: ["┌───[ ✦ COGNITIVE THINKING ]\n", "│ plan the schema\n"],
    result: "Changed 3 files",
    ...overrides,
  };
  subagentInstances.set(String(instance.id), instance as any);
  return instance;
}

describe("SubagentChatView render", () => {
  afterEach(() => {
    subagentInstances.clear();
  });

  it("mounts with the worker header and the way back", () => {
    seedInstance();
    const { lastFrame } = render(
      React.createElement(SubagentChatView, { subagentId: "wx1", terminalHeight: 30 })
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("SUBAGENT CHAT");
    expect(frame).toContain("wx1");
    expect(frame).toContain("back");
  });

  it("shows the process output and the final report", () => {
    seedInstance();
    const { lastFrame } = render(
      React.createElement(SubagentChatView, { subagentId: "wx1", terminalHeight: 40 })
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("plan the schema");
    expect(frame).toContain("Changed 3 files");
  });

  it("explains a worker that is gone instead of rendering nothing", () => {
    const { lastFrame } = render(
      React.createElement(SubagentChatView, { subagentId: "missing-id", terminalHeight: 30 })
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("from disk");
    expect(frame).toMatch(/not found|No transcript on disk/);
  });
});
