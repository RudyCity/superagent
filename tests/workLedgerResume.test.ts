import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { Conversation } from "../src/core/conversation.js";
import { Agent } from "../src/core/agent.js";
import { PathResolver } from "../src/core/agent/PathResolver.js";
import { ContextBuilder } from "../src/core/agent/ContextBuilder.js";

/**
 * Work ledger contract:
 * - Conversation.writeWorkLedger persists `<sessionPath>.ledger.md` on eviction.
 * - Session paths are deterministic from sessionId (PathResolver), so a resumed
 *   session resolves to the SAME path and therefore the same ledger file.
 * - ContextBuilder injects the ledger into the system prompt when present.
 */
describe("Work ledger persistence + resume injection", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "work-ledger-test-"));
  });

  afterEach(() => {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  });

  it("writes <sessionPath>.ledger.md when eviction folds old messages", async () => {
    const sessionPath = path.join(tmpDir, "sess_ledger", "sess_ledger.json");
    const conv = new Conversation();
    // saveToFile sets sessionHistoryFilePath (the ledger anchor).
    await conv.saveToFile(sessionPath);

    // Exceed the hard cap (1000) to trigger eviction + ledger write.
    for (let i = 0; i < 1005; i++) conv.addUserMessage(`message ${i}`);

    const ledgerPath = `${sessionPath}.ledger.md`;
    expect(fs.existsSync(ledgerPath)).toBe(true);
    const ledger = fs.readFileSync(ledgerPath, "utf-8");
    expect(ledger).toContain("# Work ledger");
    expect(ledger).toContain("[System Conversation Summary]:");
  });

  it("resolves the same history path for the same sessionId (resume keeps ledger)", () => {
    const agent = new Agent({
      workingDirectory: process.cwd(),
      sessionId: "sess_resume_ledger",
    } as any);

    const first = PathResolver.resolveHistoryFilePath(agent, "sess_resume_ledger");
    const resumed = PathResolver.resolveHistoryFilePath(agent, "sess_resume_ledger");
    expect(resumed).toBe(first);
    expect(path.basename(first)).toBe("sess_resume_ledger.json");

    // The ledger path derived from the resumed session is identical, so the
    // file written before resume is the file read after resume.
    expect(`${resumed}.ledger.md`).toBe(`${first}.ledger.md`);
  });

  it("injects the ledger into the system prompt built by ContextBuilder", async () => {
    process.env.SUPERAGENT_TEST_SIMPLE_TASK = "true";
    const agent = new Agent({
      workingDirectory: process.cwd(),
      sessionId: "sess_inject_ledger",
    } as any);

    const sessionPath = agent.getCurrentHistoryFilePath();
    const ledgerPath = `${sessionPath}.ledger.md`;
    fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
    fs.writeFileSync(
      ledgerPath,
      "# Work ledger\n\nUpdated: 2026-12-10T00:00:00.000Z\n\n[System Conversation Summary]:\n- Files touched: src/core/conversation.ts\n- Last error: run_command: boom\n",
      "utf-8",
    );

    try {
      const ctx = await ContextBuilder.buildContext(agent);
      expect(ctx.finalSystemPrompt).toContain("# WORK LEDGER (persisted work state)");
      expect(ctx.finalSystemPrompt).toContain("src/core/conversation.ts");
    } finally {
      try { fs.rmSync(ledgerPath, { force: true }); } catch {}
    }
  });

  it("omits the ledger section when no ledger file exists", async () => {
    process.env.SUPERAGENT_TEST_SIMPLE_TASK = "true";
    const agent = new Agent({
      workingDirectory: process.cwd(),
      sessionId: "sess_no_ledger",
    } as any);

    const sessionPath = agent.getCurrentHistoryFilePath();
    const ledgerPath = `${sessionPath}.ledger.md`;
    try { fs.rmSync(ledgerPath, { force: true }); } catch {}

    const ctx = await ContextBuilder.buildContext(agent);
    expect(ctx.finalSystemPrompt).not.toContain("# WORK LEDGER");
  });
});
