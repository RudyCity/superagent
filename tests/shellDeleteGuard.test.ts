import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { assessShellDeleteCommand } from "../src/core/tools/shellDeleteGuard.js";
import { runCommandTool } from "../src/core/tools/shellTools.js";

let root = "";

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "sa-shell-guard-"));
  fs.mkdirSync(path.join(root, ".git"));
  fs.mkdirSync(path.join(root, "node_modules"));
  fs.mkdirSync(path.join(root, "dist"));
  process.env.SUPERAGENT_CONFIG_DIR = path.join(root, "config");
});

afterEach(() => {
  delete process.env.SUPERAGENT_CONFIG_DIR;
  try {
    fs.rmSync(root, { recursive: true, force: true });
  } catch {
    // Windows may still hold a handle on the temp folder.
  }
});

const assess = (command: string, cwd = root) =>
  assessShellDeleteCommand(command, { cwd, workspaceRoot: root });

describe("shell delete preflight", () => {
  it("allows ordinary commands and deletes inside the workspace", () => {
    expect(assess("git status").action).toBe("allow");
    expect(assess("bun run build").action).toBe("allow");
    expect(assess("rm -rf node_modules").action).toBe("allow");
    expect(assess("Remove-Item -Recurse -Force dist").action).toBe("allow");
    expect(assess(`rm -rf "${path.join(root, "node_modules")}"`).action).toBe("allow");
  });

  it("blocks recursive deletes that resolve to the workspace root", () => {
    expect(assess(`rm -rf "${root}"`)).toMatchObject({ action: "block" });
    expect(assess("rm -rf .")).toMatchObject({ action: "block" });
    expect(assess(`Remove-Item -Recurse -Force "${root}"`)).toMatchObject({ action: "block" });
    expect(assess(`rmdir /s /q "${root}"`)).toMatchObject({ action: "block" });
  });

  it("blocks the repository git metadata and volume root", () => {
    expect(assess(`rm -rf "${path.join(root, ".git")}"`)).toMatchObject({ action: "block" });
    expect(assess(`Remove-Item -Recurse "${path.join(root, ".git")}"`)).toMatchObject({ action: "block" });
    expect(assess(`rm -rf "${path.parse(root).root}"`)).toMatchObject({ action: "block" });
  });

  it("blocks an ancestor of the workspace even when the cwd is a subdirectory", () => {
    const nested = path.join(root, "dist");
    expect(assess(`rm -rf "${root}"`, nested)).toMatchObject({ action: "block" });
    expect(assess("rm -rf ..", nested)).toMatchObject({ action: "block" });
  });

  it("blocks wildcard deletes whose literal base contains the workspace", () => {
    expect(assess(`rm -rf "${path.join(root, "*")}"`)).toMatchObject({ action: "block" });
    expect(assess(`Remove-Item -Recurse "${path.join(root, "*")}"`)).toMatchObject({ action: "block" });
  });

  it("blocks a destructive segment chained after a harmless command", () => {
    expect(assess(`echo ok; rm -rf "${root}"`)).toMatchObject({ action: "block" });
    expect(assess(`git status && Remove-Item -Recurse -Force "${root}"`)).toMatchObject({ action: "block" });
  });

  it("audits dynamic targets instead of guessing", () => {
    expect(assess("rm -rf $TARGET_DIR")).toMatchObject({ action: "audit" });
    expect(assess("Remove-Item -Recurse -Force $env:TEMP")).toMatchObject({ action: "audit" });
  });

  it("writes a block entry to the audit log", () => {
    expect(assess(`rm -rf "${root}"`).action).toBe("block");
    const auditPath = path.join(root, "config", "logs", "shell-delete-audit.jsonl");
    const entry = JSON.parse(fs.readFileSync(auditPath, "utf8").trim().split("\n").pop()!);
    expect(entry.action).toBe("block");
    expect(String(entry.reason)).toMatch(/workspace/i);
  });

  it("refuses the command through the run_command tool before execution", async () => {
    const marker = path.join(root, "marker.txt");
    fs.writeFileSync(marker, "still here");
    const result = await runCommandTool.execute({ command: `Remove-Item -Recurse -Force "${root}"` }, root);
    expect(result).toMatch(/Blocked destructive command/i);
    expect(fs.existsSync(marker)).toBe(true);
    expect(fs.existsSync(root)).toBe(true);
  });
});
