import { describe, it, expect } from "vitest";
import { MessageBuilder } from "../src/core/agent/MessageBuilder.js";
import type { CoreMessage } from "ai";

const ADVISOR_WARNING =
  "ADVISOR WARNING: You have read 'agent.ts' 3 times without making any edits. Do not repeat identical file inspections.\n" +
  "[Advisor Health Score: 85%]\n" +
  "[SYSTEM AUTO-CORRECTION SKILL]: Repeated read warning. Synthesize your findings and reply to the user.";

function buildFrom(messages: Array<{ role: string; content: string }>): CoreMessage[] {
  const agent: any = {
    isMultiAgent: false,
    tier: "single",
    subagentType: undefined,
    conversation: {
      getMessages: () => messages,
      addMessage: () => {},
      addSystemMessage: () => {},
    },
    getCurrentHistoryFilePath: () => undefined,
    writeToLogFile: () => {},
  };
  return new MessageBuilder().buildMessages(agent, true);
}

const rendered = (messages: CoreMessage[]): string => JSON.stringify(messages);

const textOf = (message: CoreMessage): string =>
  typeof message.content === "string"
    ? message.content
    : (message.content as any[]).map(part => (part && part.type === "text" ? part.text : "")).join("\n");

describe("runtime notices reach the model", () => {
  it("delivers an advisor warning stored as a system message", () => {
    const messages = buildFrom([
      { role: "user", content: "read the file" },
      { role: "assistant", content: "Reading." },
      { role: "system", content: ADVISOR_WARNING },
      { role: "user", content: "continue" },
    ]);

    expect(rendered(messages)).toContain("ADVISOR WARNING: You have read 'agent.ts' 3 times");
    expect(rendered(messages)).toContain("[SYSTEM NOTICE]");
    expect(rendered(messages)).toContain("[SYSTEM AUTO-CORRECTION SKILL]");
  });

  it("delivers the [SYS] continuation nudge and an advisor pause notice", () => {
    const messages = buildFrom([
      { role: "user", content: "do the task" },
      { role: "assistant", content: "Working." },
      { role: "system", content: "[SYS] Continue immediately. Use the available tools to finish." },
      { role: "system", content: "Advisor detected an unprogressed read loop: 'a.ts' was read 5 times. Pausing execution." },
      { role: "user", content: "keep going" },
    ]);

    const text = rendered(messages);
    expect(text).toContain("[SYS] Continue immediately");
    expect(text).toContain("Advisor detected an unprogressed read loop");
  });

  it("keeps RMemory context as a system message and ignores unrelated system text", () => {
    const messages = buildFrom([
      { role: "user", content: "hello" },
      { role: "system", content: "[RMemory Agent Memory Context]: the user prefers tabs" },
      { role: "system", content: "Agent execution aborted by user." },
      { role: "assistant", content: "Hi." },
    ]);

    const memory = messages.find(m => m.role === "system");
    expect(memory).toBeDefined();
    expect(String(memory!.content)).toContain("[RMemory Agent Memory Context]");
    expect(rendered(messages)).not.toContain("Agent execution aborted by user.");
  });

  it("keeps the assistant tool-call/tool-result pair valid around an injected notice", () => {
    const agent: any = {
      isMultiAgent: false,
      tier: "single",
      subagentType: undefined,
      conversation: {
        getMessages: () => [
          { role: "user", content: "check the page" },
          {
            role: "assistant",
            content: "Checking.",
            toolCalls: [{ id: "call-1", name: "control_chrome_cdp", args: { command: "snapshot" } }],
          },
          {
            role: "tool",
            toolResults: [{ toolCallId: "call-1", name: "control_chrome_cdp", result: "page unresponsive" }],
          },
          { role: "system", content: ADVISOR_WARNING },
          { role: "user", content: "continue" },
        ],
        addMessage: () => {},
      },
      getCurrentHistoryFilePath: () => undefined,
      writeToLogFile: () => {},
    };

    const messages = new MessageBuilder().buildMessages(agent, true);
    const toolResult = messages.find(m => m.role === "tool");
    expect(toolResult).toBeDefined();

    const assistantBeforeTool = messages[messages.indexOf(toolResult!) - 1];
    expect(assistantBeforeTool.role).toBe("assistant");
    expect(Array.isArray(assistantBeforeTool.content)).toBe(true);

    const notice = messages.find(
      m => m.role === "user" && textOf(m).includes("[SYSTEM NOTICE]")
    );
    expect(notice).toBeDefined();
    expect(textOf(notice!)).toContain("ADVISOR WARNING");
  });
});
