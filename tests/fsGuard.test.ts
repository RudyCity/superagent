import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  assertSafeRecursiveDelete,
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

  it("is installed by the shared test setup", () => {
    expect(isFsDeleteGuardInstalled()).toBe(true);
  });
});
