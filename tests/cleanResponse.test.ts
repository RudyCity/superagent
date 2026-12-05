import { describe, it, expect } from "vitest";
import { cleanAssistantResponse } from "../src/utils/text.js";
import { Conversation } from "../src/core/conversation.js";

describe("cleanAssistantResponse", () => {
  it("should strip single echoed instruction prefix", () => {
    const input = `- Do NOT ask for permission/confirmation to make changes or run tests.
Actual response starts here.`;
    expect(cleanAssistantResponse(input)).toBe("Actual response starts here.");
  });

  it("should strip multiple echoed instruction prefixes and separators", () => {
    const input = `- Do NOT ask for permission/confirmation to make changes or run tests.
- Proceed directly to execution.
--------------------------------------------------
This is the actual user-facing assistant response.`;
    expect(cleanAssistantResponse(input)).toBe("This is the actual user-facing assistant response.");
  });

  it("should handle custom separator lines and extra whitespaces", () => {
    const input = `
==================================================

- Do NOT ask for permission/confirmation to make changes or run tests.
- Proceed directly to execution.

--------------------------------------------------

Wait, let me start coding.`;
    expect(cleanAssistantResponse(input)).toBe("Wait, let me start coding.");
  });

  it("should leave unrelated responses completely untouched", () => {
    const input = "Hello, how can I help you today?";
    expect(cleanAssistantResponse(input)).toBe("Hello, how can I help you today?");
  });

  it("should strip user's specific dynamic context instruction block", () => {
    const input = `Do not wait for further user approval on edits. You do not need to ask for permission again unless there is an unexpected architecture-altering error or critical blocker. Proceed to next step.

---
Clean output.`;
    expect(cleanAssistantResponse(input)).toBe("Clean output.");
  });

  it("should clean assistant response when added to conversation", async () => {
    const convo = new Conversation({
      id: "test-convo-id",
      workingDirectory: process.cwd(),
    });
    
    convo.addAssistantMessage(`- Proceed directly to execution.
Everything is configured.`);
    
    const messages = convo.getMessages();
    const assistantMsg = messages.find(m => m.role === "assistant");
    expect(assistantMsg).toBeDefined();
    expect(assistantMsg?.content).toBe("Everything is configured.");
  });
});
