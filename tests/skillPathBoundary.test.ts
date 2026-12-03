import { describe, it, expect, afterAll } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { resolveFilePathFromArgs } from "../src/core/tools/pathHelpers.js";

// A registered skill (package-root .agents/skills) represents a file that
// use_skill can read from any cwd. Read tools must resolve it; write tools must not.
const repoRoot = process.cwd();
const skillPath = path.join(repoRoot, ".agents", "skills", "plugin-authoring", "SKILL.md");

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "skill-path-boundary-"));
const previousCwd = process.cwd();

afterAll(() => {
  process.chdir(previousCwd);
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe("registered skill paths and the workspace boundary", () => {
  it.skipIf(!fs.existsSync(skillPath))("rejects a cross-checkout skill path for write callers", () => {
    process.chdir(tempDir);
    expect(() => resolveFilePathFromArgs({ filePath: skillPath }, tempDir)).toThrow(
      /violates workspace boundary/,
    );
  });

  it.skipIf(!fs.existsSync(skillPath))("allows a registered skill path for read-only callers", () => {
    process.chdir(tempDir);
    expect(
      resolveFilePathFromArgs({ filePath: skillPath }, tempDir, { allowRegisteredSkillPaths: true }),
    ).toBe(skillPath);
  });

  it.skipIf(!fs.existsSync(skillPath))("still rejects unregistered files outside the workspace", () => {
    process.chdir(tempDir);
    expect(() =>
      resolveFilePathFromArgs(
        { filePath: path.join(os.tmpdir(), "outside-workspace.md") },
        tempDir,
        { allowRegisteredSkillPaths: true },
      ),
    ).toThrow(/violates workspace boundary/);
  });
});
