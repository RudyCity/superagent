import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "fs";
import path from "path";
import os from "os";
import { fileURLToPath } from "url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// logCliSync is the synchronous logger used from process-exit paths. The
// async logCli queue can lose its last lines when the process dies, which is
// exactly when an exit record matters (a CLI window closing without a trace).
describe("logCliSync (synchronous exit-path logger)", () => {
  let tmpDir: string;
  let prevConfigDir: string | undefined;

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "superagent-logsync-"));
    prevConfigDir = process.env.SUPERAGENT_CONFIG_DIR;
    process.env.SUPERAGENT_CONFIG_DIR = tmpDir;
    // paths.ts caches nothing, but unifiedLogger resolves the dir per call,
    // so setting the env before import is enough.
    const mod = await import("../src/core/utils/unifiedLogger.js");
    mod.logCliSync("Superagent CLI exiting", {
      pid: 4242,
      code: 130,
      reason: "SIGINT (second Ctrl+C within 2s)",
      uptimeSec: 7,
      argv: ["--resume"],
    });
  });

  afterAll(() => {
    if (prevConfigDir === undefined) delete process.env.SUPERAGENT_CONFIG_DIR;
    else process.env.SUPERAGENT_CONFIG_DIR = prevConfigDir;
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  });

  it("writes the exit record synchronously to cli-debug.log", () => {
    const content = fs.readFileSync(path.join(tmpDir, "logs", "cli-debug.log"), "utf-8");
    expect(content).toContain("[CLI] Superagent CLI exiting");
    expect(content).toContain('"pid":4242');
    expect(content).toContain('"code":130');
    expect(content).toContain("SIGINT (second Ctrl+C within 2s)");
    expect(content).toContain('"uptimeSec":7');
  });

  it("mirrors the record to e2e-unified.log and superagent.log like logCli", () => {
    for (const name of ["e2e-unified.log", "superagent.log"]) {
      const content = fs.readFileSync(path.join(tmpDir, name), "utf-8");
      expect(content).toContain("[CLI] Superagent CLI exiting");
    }
  });

  it("never throws, even with an unwritable config dir", async () => {
    const mod = await import("../src/core/utils/unifiedLogger.js");
    const prev = process.env.SUPERAGENT_CONFIG_DIR;
    // A path whose parent is a file cannot be created as a directory.
    const blocker = path.join(tmpDir, "blocker-file");
    fs.writeFileSync(blocker, "x");
    process.env.SUPERAGENT_CONFIG_DIR = path.join(blocker, "child");
    try {
      expect(() => mod.logCliSync("must not throw", { a: 1 })).not.toThrow();
    } finally {
      process.env.SUPERAGENT_CONFIG_DIR = prev;
    }
  });
});

describe("cliMain exit wiring", () => {
  const cliMain = fs.readFileSync(path.join(root, "src", "cliMain.tsx"), "utf-8");

  it("records every exit synchronously from the exit handler", () => {
    expect(cliMain).toContain('process.on("exit", () => {');
    expect(cliMain).toContain('logCliSync("Superagent CLI exiting"');
    expect(cliMain).toContain("reason: exitReason");
  });

  it("attributes signal and fatal exits before calling process.exit", () => {
    expect(cliMain).toContain('exitReason = "SIGINT (second Ctrl+C within 2s)"');
    expect(cliMain).toContain('exitReason = "SIGINT (non-TTY stdin)"');
    expect(cliMain).toContain('exitReason = "SIGTERM"');
    expect(cliMain).toContain('exitReason = "SIGHUP (terminal closed)"');
    expect(cliMain).toContain('exitReason = "uncaughtException"');
    expect(cliMain).toContain('exitReason = "unhandledRejection"');
    expect(cliMain).toContain('exitReason = "Ink app exited normally (waitUntilExit)"');
  });

  it("prints the resume hint on every exit path, not only normal Ink exit", () => {
    expect(cliMain).toContain("function printResumeHintOnce()");
    expect(cliMain).toContain("function buildResumeHint()");
    expect(cliMain).toContain("resumeHintPrinted");
    expect(cliMain).toContain("You can resume this session later");
    expect(cliMain).toContain("Specifically for this session");
    // The synchronous exit handler prints it, so SIGHUP/SIGTERM/fatal/
    // unknown-drain exits show the hint too — not just waitUntilExit.
    const exitHandler = cliMain.slice(
      cliMain.indexOf('process.on("exit"'),
      cliMain.indexOf('process.on("SIGINT"'),
    );
    expect(exitHandler).toContain("printResumeHintOnce()");
    // Normal Ink exit delegates to the same helper (guarded against doubles).
    // Normalize CRLF (Windows checkout) so the assertion is line-ending agnostic.
    const normalized = cliMain.replace(/\r\n/g, "\n");
    expect(normalized).toContain("waitUntilExit().then(() => {\n        printResumeHintOnce();");
  });

  it("uses the synchronous logger for fatal errors so the record survives exit", () => {
    expect(cliMain).toContain('logCliSync("FATAL ERROR uncaughtException"');
    expect(cliMain).toContain('logCliSync("FATAL ERROR unhandledRejection"');
  });
});

describe("server exit wiring", () => {
  const server = fs.readFileSync(path.join(root, "src", "server.ts"), "utf-8");

  it("records every server exit synchronously from runServer", () => {
    expect(server).toContain('process.on("exit", logServerExitSync)');
    expect(server).toContain("function logServerExitSync()");
    expect(server).toContain('logCliSync("Superagent Server exiting"');
    expect(server).toContain("logToSuperAgentServerFile(`SuperAgent Server exiting");
  });

  it("attributes signal, fatal, and duplicate-port exits before process.exit", () => {
    expect(server).toContain('serverExitReason = "SIGINT"');
    expect(server).toContain('serverExitReason = "SIGTERM"');
    expect(server).toContain('serverExitReason = "uncaughtException"');
    expect(server).toContain('serverExitReason = "unhandledRejection"');
    expect(server).toContain('serverExitReason = "duplicate server instance (port already in use)"');
  });
});
