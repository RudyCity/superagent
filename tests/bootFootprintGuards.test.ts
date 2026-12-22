import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { shouldEagerStartVisionProcess } from "../src/core/runtime/visionDaemonWake.js";

/**
 * Guards for the Core boot footprint work:
 *
 *  - the Python/Torch Vision daemon (~365MB resident) must not be spawned at
 *    boot unless explicitly opted in, because every consumer already wakes it
 *    through `ensureVisionDaemon()`;
 *  - `ssh2` / `ssh2-sftp-client` must stay out of the boot module graph (ssh2
 *    eagerly builds a 16MB poly1305 WASM buffer on import).
 *
 * Both invariants are easy to reintroduce by adding one ordinary static
 * import, so they are asserted against the sources.
 */

const repoRoot = process.cwd();

function read(...segments: string[]): string {
  return fs.readFileSync(path.join(repoRoot, ...segments), "utf8");
}

function importLines(source: string): string[] {
  return source
    .split(/\r?\n/)
    .filter((line) => /^\s*(import|export)\b.*\bfrom\s+["']/.test(line) || /^\s*import\s+["']/.test(line));
}

describe("vision daemon boot policy", () => {
  it("is lazy by default and only eager on an explicit opt-in", () => {
    expect(shouldEagerStartVisionProcess({})).toBe(false);
    expect(shouldEagerStartVisionProcess({ SUPERAGENT_VISION_EAGER: "" })).toBe(false);
    expect(shouldEagerStartVisionProcess({ SUPERAGENT_VISION_EAGER: "0" })).toBe(false);
    expect(shouldEagerStartVisionProcess({ SUPERAGENT_VISION_EAGER: "no" })).toBe(false);
    expect(shouldEagerStartVisionProcess({ SUPERAGENT_VISION_EAGER: "1" })).toBe(true);
    expect(shouldEagerStartVisionProcess({ SUPERAGENT_VISION_EAGER: "TRUE" })).toBe(true);
    expect(shouldEagerStartVisionProcess({ SUPERAGENT_VISION_EAGER: " on " })).toBe(true);
  });

  it("never spawns the vision daemon on the boot path", () => {
    // The TS server.ts boot spawn is gone with the native Core flip:
    // neither coreBoot nor the --server entry may reference the vision
    // script at boot; consumers wake it lazily via ensureVisionDaemon().
    expect(read("src", "core", "runtime", "coreBoot.ts")).not.toContain("vision_server.py");
    expect(read("src", "cli.tsx")).not.toContain("vision_server.py");
  });
});

describe("ssh2 stays out of the boot module graph", () => {
  it("WorkspaceChainManager imports ssh2 as a type and sftp dynamically", () => {
    const source = read("src", "core", "workspace", "WorkspaceChainManager.ts");
    const statics = importLines(source);
    expect(statics.some((line) => /^import\s+type\s+\{[^}]*Client[^}]*\}\s+from\s+"ssh2"/.test(line))).toBe(true);
    expect(statics.some((line) => /from\s+"ssh2"(.js)?"/.test(line) && !/^import\s+type\b/.test(line))).toBe(false);
    expect(statics.some((line) => /from\s+"ssh2-sftp-client"/.test(line))).toBe(false);
    expect(source).toContain('import("ssh2-sftp-client")');
    expect(source).toContain('import("../ssh/sshConfig.js")');
    // The SSH config helpers are no longer reachable without an SSH connect.
    expect(statics.some((line) => /from\s+"\.\.\/ssh\/sshConfig\.js"/.test(line))).toBe(false);
  });

  it("standalone SSH project tools resolve SshProxyService lazily", () => {
    const source = read("src", "core", "mcp", "tools", "standaloneSshProjectTools.ts");
    const statics = importLines(source);
    expect(statics.some((line) => /^import\s+type\s+\{[^}]*SshProxyService[^}]*\}/.test(line))).toBe(true);
    expect(statics.some((line) => /from\s+"\.\.\/\.\.\/ssh\/sshProxy\.js"/.test(line) && !/^import\s+type\b/.test(line))).toBe(false);
    expect(source).toContain('import("../../ssh/sshProxy.js")');
  });
});
