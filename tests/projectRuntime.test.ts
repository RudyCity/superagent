import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { detectProjectRuntime, formatProjectRuntimeHint } from "../src/core/agent/projectRuntime.js";

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "runtime-detect-"));
});

afterEach(() => {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
});

function writePkg(pkg: Record<string, unknown>): void {
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify(pkg));
}

describe("detectProjectRuntime", () => {
  it("returns null when there is no package.json", () => {
    expect(detectProjectRuntime(dir)).toBeNull();
  });

  it("detects bun from a bun.lock lockfile", () => {
    writePkg({ name: "x" });
    fs.writeFileSync(path.join(dir, "bun.lock"), "");
    const info = detectProjectRuntime(dir);
    expect(info?.runtime).toBe("bun");
    expect(info?.packageManager).toBe("bun");
    expect(info?.scriptRunner).toBe("bun run");
  });

  it("detects bun from a bun.lockb lockfile", () => {
    writePkg({ name: "x" });
    fs.writeFileSync(path.join(dir, "bun.lockb"), "");
    expect(detectProjectRuntime(dir)?.runtime).toBe("bun");
  });

  it("detects bun from an engines.bun requirement even without a lockfile", () => {
    writePkg({ name: "x", engines: { bun: ">=1.4.2" } });
    const info = detectProjectRuntime(dir);
    expect(info?.runtime).toBe("bun");
    expect(info?.scriptRunner).toBe("bun run");
  });

  it("detects npm from package-lock.json", () => {
    writePkg({ name: "x" });
    fs.writeFileSync(path.join(dir, "package-lock.json"), "{}");
    const info = detectProjectRuntime(dir);
    expect(info?.runtime).toBe("node");
    expect(info?.packageManager).toBe("npm");
    expect(info?.scriptRunner).toBe("npm run");
  });

  it("detects pnpm from pnpm-lock.yaml", () => {
    writePkg({ name: "x" });
    fs.writeFileSync(path.join(dir, "pnpm-lock.yaml"), "");
    const info = detectProjectRuntime(dir);
    expect(info?.packageManager).toBe("pnpm");
    expect(info?.scriptRunner).toBe("pnpm run");
  });

  it("detects yarn from yarn.lock", () => {
    writePkg({ name: "x" });
    fs.writeFileSync(path.join(dir, "yarn.lock"), "");
    const info = detectProjectRuntime(dir);
    expect(info?.packageManager).toBe("yarn");
    expect(info?.scriptRunner).toBe("yarn");
  });

  it("prefers the lockfile over a conflicting packageManager field", () => {
    writePkg({ name: "x", packageManager: "npm@10.0.0" });
    fs.writeFileSync(path.join(dir, "bun.lock"), "");
    expect(detectProjectRuntime(dir)?.packageManager).toBe("bun");
  });

  it("reports the project test command when a test script exists", () => {
    writePkg({ name: "x", scripts: { test: "vitest run" } });
    fs.writeFileSync(path.join(dir, "bun.lock"), "");
    expect(detectProjectRuntime(dir)?.testCommand).toBe("bun run test");
  });

  it("omits the test command when no test script exists", () => {
    writePkg({ name: "x", scripts: { build: "tsc" } });
    fs.writeFileSync(path.join(dir, "bun.lock"), "");
    expect(detectProjectRuntime(dir)?.testCommand).toBeUndefined();
  });

  it("survives a malformed package.json", () => {
    fs.writeFileSync(path.join(dir, "package.json"), "{ not json");
    fs.writeFileSync(path.join(dir, "bun.lock"), "");
    const info = detectProjectRuntime(dir);
    expect(info?.runtime).toBe("bun");
  });
});

describe("formatProjectRuntimeHint", () => {
  it("returns an empty string when nothing is detectable", () => {
    expect(formatProjectRuntimeHint(dir)).toBe("");
  });

  it("renders runtime, package manager and test command", () => {
    writePkg({ name: "x", scripts: { test: "vitest run" } });
    fs.writeFileSync(path.join(dir, "bun.lock"), "");
    const hint = formatProjectRuntimeHint(dir);
    expect(hint).toContain("Project runtime: bun");
    expect(hint).toContain("package manager: bun");
    expect(hint).toContain("tests: `bun run test`");
  });

  it("omits the test segment when there is no test script", () => {
    writePkg({ name: "x" });
    fs.writeFileSync(path.join(dir, "package-lock.json"), "{}");
    const hint = formatProjectRuntimeHint(dir);
    expect(hint).toContain("Project runtime: node");
    expect(hint).not.toContain("tests:");
  });
});
