import { describe, expect, it, afterEach, beforeEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { logPrompt, closePromptLogger } from "../src/core/agent/PromptLogger.js";

let root = "";

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "prompt-logger-"));
  process.env.SUPERAGENT_CONFIG_DIR = root;
  delete process.env.SUPERAGENT_SESSION_ID;
});

afterEach(async () => {
  closePromptLogger();
  // Give the pooled stream a tick to flush before removing the temp dir.
  await new Promise((resolve) => setTimeout(resolve, 50));
  delete process.env.SUPERAGENT_CONFIG_DIR;
  if (root) fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

async function readEntries(sessionId: string): Promise<any[]> {
  closePromptLogger();
  // Stream end flushes asynchronously; give the OS a tick before reading.
  await new Promise((resolve) => setTimeout(resolve, 150));
  const file = path.join(root, "prompts", `sess_${sessionId}.jsonl`);
  const raw = fs.readFileSync(file, "utf-8").trim();
  return raw ? raw.split("\n").map((line) => JSON.parse(line)) : [];
}

describe("PromptLogger", () => {
  it("defaults to metadata level (no full system prompt or messages persisted)", async () => {
    const messages = [{ role: "user", content: "hello world", timestamp: 1 }];
    logPrompt("LoopIterationProcessor:streamText", "model-x", "TOP-SECRET-SYSTEM", messages, { sessionId: "meta-session" });

    const entries = await readEntries("meta-session");
    expect(entries).toHaveLength(1);
    expect(entries[0].system).not.toContain("TOP-SECRET-SYSTEM");
    expect(entries[0].system).toContain("<hash:");
    expect(entries[0].messages.count).toBe(1);
  });

  it("dedups identical consecutive prompts (retry attempts) for all labels", async () => {
    const messages = [{ role: "user", content: "same prompt", timestamp: 1 }];
    logPrompt("LoopIterationProcessor:streamText", "model-x", "sys", messages, { sessionId: "dedup-session" });
    logPrompt("LoopIterationProcessor:streamText", "model-x", "sys", messages, { sessionId: "dedup-session" });
    logPrompt("LoopIterationProcessor:streamText", "model-x", "sys", messages, { sessionId: "dedup-session" });

    const entries = await readEntries("dedup-session");
    expect(entries).toHaveLength(1);
  });

  it("logs again once the conversation grows (different last message)", async () => {
    logPrompt("LoopIterationProcessor:streamText", "model-x", "sys",
      [{ role: "user", content: "first", timestamp: 1 }], { sessionId: "grow-session" });
    logPrompt("LoopIterationProcessor:streamText", "model-x", "sys",
      [
        { role: "user", content: "first", timestamp: 1 },
        { role: "assistant", content: "reply", timestamp: 2 },
        { role: "user", content: "second", timestamp: 3 },
      ], { sessionId: "grow-session" });

    const entries = await readEntries("grow-session");
    expect(entries).toHaveLength(2);
  });
});
