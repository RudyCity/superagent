import { describe, it, expect } from "vitest";
import { buildSubagentTranscript } from "../src/components/subagent-chat-view.js";

function makeInstance(overrides: Record<string, unknown> = {}) {
  return {
    id: "ab12cd3",
    typeName: "coder",
    role: "coder",
    status: "running",
    prompt: "Implement the store",
    logs: ["┌───[ ✦ COGNITIVE THINKING ]\n", "│ plan the schema\n", "└───[ ⚙️ TOOL CALL: write_to_file ]\n"],
    result: undefined,
    ...overrides,
  };
}

describe("subagent chat transcript", () => {
  it("labels the transcript with id, type and live status", () => {
    const lines = buildSubagentTranscript(makeInstance());
    expect(lines[0]).toContain("SUBAGENT ab12cd3");
    expect(lines[0]).toContain("coder");
    expect(lines[0]).toContain("running");
  });

  it("shows the prompt and the captured process log", () => {
    const text = buildSubagentTranscript(makeInstance()).join("\n");
    expect(text).toContain("PROMPT");
    expect(text).toContain("Implement the store");
    expect(text).toContain("PROCESS");
    expect(text).toContain("plan the schema");
    expect(text).toContain("write_to_file");
  });

  it("hides the report while the worker is still running", () => {
    const text = buildSubagentTranscript(makeInstance({ result: "done already" })).join("\n");
    expect(text).not.toContain("REPORT");
  });

  it("appends the report once the worker is finished", () => {
    const lines = buildSubagentTranscript(
      makeInstance({ status: "completed", result: "Changed 3 files\nTests: 8/8" })
    );
    const text = lines.join("\n");
    expect(text).toContain("REPORT");
    expect(text).toContain("Tests: 8/8");
  });

  it("keeps only the tail when maxLines is set", () => {
    const lines = buildSubagentTranscript(makeInstance(), { maxLines: 3 });
    expect(lines).toHaveLength(3);
    expect(lines[lines.length - 1]).toContain("write_to_file");
  });

  it("explains a missing instance instead of throwing", () => {
    expect(buildSubagentTranscript(undefined).join("\n")).toMatch(/not found/);
  });
});
