import { afterAll, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const configDir = fs.mkdtempSync(path.join(os.tmpdir(), "superagent-kernel-seam-"));
process.env.SUPERAGENT_CONFIG_DIR = configDir;

const kernel = await import("../src/core/conversation/index.js");
const { closeHistoryDb } = await import("../src/core/storage/historyCore.js");;

afterAll(() => {
  try { closeHistoryDb(); } catch {}
  try { fs.rmSync(configDir, { recursive: true, force: true }); } catch {}
});

describe("conversation kernel seam", () => {
  it("exposes the turn/session primitives hosts import", () => {
    for (const name of [
      "acceptChatTurn", "changeChatTurnState", "cancelChatSessionTurns",
      "getChatTurn", "listChatTurns", "recoverInterruptedChatTurns",
      "resumeRecoverableChatTurns", "appendChatEvent", "replayChatEvents",
      "startSessionTurnWorker", "stopSessionTurnWorker",
    ]) {
      expect(typeof (kernel as Record<string, unknown>)[name], name).toBe("function");
    }
  });

  it("runs the documented turn state machine through the seam", () => {
    const turn = kernel.acceptChatTurn({
      turnId: "seam-turn", sessionId: "seam-session", workspace: "D:/seam",
      clientMode: "chrome-extension", message: "hello",
    });
    expect(turn.turn.state).toBe("accepted");

    expect(kernel.changeChatTurnState("seam-turn", "running")).toBe(true);
    expect(kernel.getChatTurn("seam-turn")?.state).toBe("running");

    const cancelled = kernel.cancelChatSessionTurns("seam-session");
    expect(cancelled).toContain("seam-turn");
    expect(kernel.getChatTurn("seam-turn")?.state).toBe("cancelled");
  });
});
