/**
 * agentAbortReason.test.ts — every turn abort must carry a reason into the
 * durable log and the selfdev terminal payload. Previously abort() took no
 * reason and the abort path never reached superagent.log, so "cancelled by
 * itself" was indistinguishable from Esc / insert / watchdog / disconnect.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const agentSource = readFileSync(path.join(repoRoot, "src", "core", "agent.ts"), "utf8");
const keyboardSource = readFileSync(path.join(repoRoot, "src", "hooks", "useKeyboardHandler.ts"), "utf8");
const appSource = readFileSync(path.join(repoRoot, "src", "app.tsx"), "utf8");
const cliSource = readFileSync(path.join(repoRoot, "src", "cli.tsx"), "utf8");

describe("abort reason plumbing", () => {
  it("Agent.abort accepts a reason, logs it, and records it on the terminal payload", () => {
    expect(agentSource).toContain("abort(reason?: string): void");
    expect(agentSource).toContain("this.lastAbortReason = reason ?? \"unspecified\"");
    expect(agentSource).toContain("Turn aborted (${this.lastAbortReason}).");
    expect(agentSource).toContain("abortReason: this.lastAbortReason");
  });

  it("keyboard abort paths pass explicit reasons", () => {
    expect(keyboardSource).toContain('abort("user Esc")');
    expect(keyboardSource).toContain('abort("user Ctrl+C")');
  });

  it("insert and SIGINT paths pass explicit reasons", () => {
    expect(appSource).toContain('abort("insert message while running")');
    expect(appSource).toContain('abort("SIGINT")');
  });

  it("the global keyboard handler defers to the submit dialog", () => {
    expect(keyboardSource).toContain("submitDialogOpen");
    expect(keyboardSource).toContain("dialogOwnsKey");
    expect(appSource).toContain("submitDialogOpen: !!pendingSubmitMessage");
  });

  it("cli fatal handlers print the stack as a string, not the Error object", () => {
    expect(cliSource).toContain("err?.stack ?? String(err)");
    expect(cliSource).not.toContain('console.error("\\n[FATAL ERROR]:", err)');
  });
});
