import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  assertSafeRecursiveDelete,
  FS_GUARD_AUDIT_PATH,
  isFsDeleteGuardInstalled,
} from "./helpers/fsGuard.js";

const repoRoot = path.resolve(process.cwd());

describe("recursive delete guard", () => {
  it("allows cleanup inside a temp directory", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "superagent-guard-"));
    expect(() => assertSafeRecursiveDelete(dir)).not.toThrow();
    fs.rmSync(dir, { recursive: true, force: true });
    expect(fs.existsSync(dir)).toBe(false);
  });

  it("refuses the repository root", () => {
    expect(() => assertSafeRecursiveDelete(repoRoot)).toThrow(/contains the repository/i);
  });

  it("refuses the repository .git directory", () => {
    expect(() => assertSafeRecursiveDelete(path.join(repoRoot, ".git"))).toThrow(/git metadata/i);
  });

  it("refuses the volume root", () => {
    expect(() => assertSafeRecursiveDelete(path.parse(repoRoot).root)).toThrow(/volume root/i);
  });

  it("refuses an ancestor of the repository", () => {
    expect(() => assertSafeRecursiveDelete(path.dirname(repoRoot))).toThrow(/contains the repository/i);
  });

  it("refuses an empty path", () => {
    expect(() => assertSafeRecursiveDelete("")).toThrow(/empty path/i);
  });

  it("refuses a junction or symlink alias that resolves to the repository", () => {
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), "superagent-guard-alias-"));
    const alias = path.join(parent, "repo-alias");
    fs.symlinkSync(repoRoot, alias, process.platform === "win32" ? "junction" : "dir");
    try {
      expect(() => assertSafeRecursiveDelete(alias)).toThrow(/contains the repository/i);
    } finally {
      try {
        if (process.platform === "win32") fs.rmdirSync(alias);
        else fs.unlinkSync(alias);
      } catch {
        // The alias points at the repository; never recurse into it during cleanup.
      }
      fs.rmSync(parent, { recursive: true, force: true });
    }
  });

  it("is installed by the shared test setup", () => {
    expect(isFsDeleteGuardInstalled()).toBe(true);
  });
});

describe("installed guard covers every in-process recursive delete helper", () => {
  it("blocks recursive fs.rmSync with an empty target", () => {
    expect(() => fs.rmSync("", { recursive: true })).toThrow(/empty path/i);
  });

  it("blocks recursive fs.rm (callback API)", () => {
    expect(() => fs.rm("", { recursive: true }, () => undefined)).toThrow(/empty path/i);
  });

  it("blocks recursive fs.rmdirSync", () => {
    expect(() => fs.rmdirSync("", { recursive: true })).toThrow(/empty path/i);
  });

  it("blocks recursive fs.promises.rm and fs.promises.rmdir", async () => {
    await expect(fs.promises.rm("", { recursive: true })).rejects.toThrow(/empty path/i);
    await expect(fs.promises.rmdir("", { recursive: true })).rejects.toThrow(/empty path/i);
  });

  it("leaves ordinary temp cleanup through the wrappers intact", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "superagent-guard-wrapper-"));
    fs.writeFileSync(path.join(dir, "file.txt"), "x");
    fs.rmSync(dir, { recursive: true, force: true });
    expect(fs.existsSync(dir)).toBe(false);
  });

  it("records refused attempts, with a stack, in the audit log", () => {
    expect(() => assertSafeRecursiveDelete(path.join(repoRoot, ".git"))).toThrow(/git metadata/i);
    const lines = fs.readFileSync(FS_GUARD_AUDIT_PATH, "utf8").trim().split("\n");
    const entry = JSON.parse(lines[lines.length - 1]!);
    expect(String(entry.target).toLowerCase()).toContain(".git");
    expect(entry.reason).toMatch(/git metadata/i);
    expect(entry.stack).toMatch(/fsGuard/);
  });
});
