import { describe, it, expect, afterEach, vi } from "vitest";
import React from "react";
import { render } from "ink-testing-library";
import { SubagentChatView } from "../src/components/subagent-chat-view.js";
import { subagentInstances } from "../src/core/tools/state.js";

// The pane only needs the shared registry; mocking the barrel keeps this render
// test from loading every tool (and every unrelated module) in the agent graph.
vi.mock("../src/core/tools.js", async () => {
  const state = await import("../src/core/tools/state.js");
  return { subagentInstances: state.subagentInstances };
});

/**
 * The pane must tell the operator which of the three states it is in: an
 * interactive chat, a worker that is still busy, or a transcript that can only
 * be read. These render tests pin the header mode and the refusal text, because
 * a wrong mode invites a message the runtime will simply reject.
 */

function seed(status: string, overrides: Record<string, unknown> = {}) {
  const instance = {
    id: "c1",
    typeName: "coder",
    role: "coder",
    status,
    logs: [],
    ...overrides,
  };
  subagentInstances.set("c1", instance as any);
  return instance;
}

describe("SubagentChatView chat modes", () => {
  afterEach(() => {
    subagentInstances.clear();
  });

  it("presents a finished worker as a chat that can be revived", () => {
    seed("completed");
    const { lastFrame } = render(
      React.createElement(SubagentChatView, { subagentId: "c1", terminalHeight: 30 })
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("💬 chat");
    expect(frame).toContain("[Enter send · Esc] back");
  });

  it("refuses a running worker with a reason instead of a send hint", () => {
    seed("running");
    const { lastFrame } = render(
      React.createElement(SubagentChatView, { subagentId: "c1", terminalHeight: 30 })
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("⏳ working");
    expect(frame).toContain("still running");
    expect(frame).not.toContain("Enter send");
  });

  it("keeps a transcript-only row read-only and says why", () => {
    const { lastFrame } = render(
      React.createElement(SubagentChatView, { subagentId: "gone", terminalHeight: 30 })
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("🔒 read-only");
    expect(frame).toContain("previous Superagent process");
  });

  it("shows a refusal notice instead of the log path", () => {
    seed("idle");
    const { lastFrame } = render(
      React.createElement(SubagentChatView, {
        subagentId: "c1",
        terminalHeight: 30,
        notice: "Images cannot be sent to a worker; remove the attachment first.",
      })
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("Images cannot be sent to a worker");
    expect(frame).not.toContain("📄 log:");
  });
});
