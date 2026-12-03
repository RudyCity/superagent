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

  it("collapses an escalating warning to its latest count", () => {
    const warn = (count: number, health: number) =>
      `ADVISOR WARNING: You have read 'a.ts' ${count} times without making any edits. Do not repeat identical file inspections.\n` +
      `[Advisor Health Score: ${health}%]`;

    const messages = buildFrom([
      { role: "user", content: "audit the page" },
      { role: "assistant", content: "Reading." },
      { role: "system", content: warn(3, 85) },
      { role: "assistant", content: "Reading again." },
      { role: "system", content: warn(4, 75) },
      { role: "assistant", content: "Still reading." },
      { role: "system", content: warn(5, 65) },
      { role: "user", content: "continue" },
    ]);

    const text = rendered(messages);
    expect((text.match(/without making any edits/g) ?? []).length).toBe(1);
    expect((text.match(/\[SYSTEM NOTICE\]/g) ?? []).length).toBe(1);
    expect(text).toContain("5 times without making any edits");
    expect(text).not.toContain("3 times without");
  });

  it("keeps notices that differ by target or reason", () => {
    const element = (index: number) =>
      `ADVISOR WARNING: You are cycling between repeated tool actions (control_chrome_cdp) across recent steps. ` +
      `Do not interact with element [${index}] again.`;

    const messages = buildFrom([
      { role: "user", content: "browse" },
      { role: "system", content: element(8) },
      { role: "assistant", content: "Trying another element." },
      { role: "system", content: element(31) },
      { role: "assistant", content: "Still trying." },
      { role: "system", content: "ADVISOR PATTERN WARNING: This specific tool call pattern (run_command) has failed repeatedly." },
      { role: "user", content: "continue" },
    ]);

    const text = rendered(messages);
    expect(text).toContain("element [8]");
    expect(text).toContain("element [31]");
    expect(text).toContain("ADVISOR PATTERN WARNING");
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

  it("delivers background-subagent completion and illegal-operation notices", () => {
    const completed =
      "[SUBAGENT_COMPLETED]\nSubagent \"researcher\" (Role: researcher, ID: sub-1) reported outcome: success.\nReport:\nDone.";
    const escalated =
      "[ILLEGAL_OPERATION — AUTO-ESCALATION]\nTool call violated the workspace boundary.";
    const messages = buildFrom([
      { role: "user", content: "run the research" },
      { role: "assistant", content: "Researching." },
      { role: "system", content: completed },
      { role: "system", content: escalated },
      { role: "user", content: "continue" },
    ]);

    const joined = rendered(messages);
    expect(joined).toContain("[SUBAGENT_COMPLETED]");
    expect(joined).toContain("[ILLEGAL_OPERATION");
    expect(joined).toContain("[SYSTEM NOTICE]");
  });
});
