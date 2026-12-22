/**
 * ripgrepSearchReliability.test.ts - Windows CRLF parsing, rg error surfacing,
 * argument hardening, and result pagination for ripgrep_search.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import os from "os";
import path from "path";
import { execa } from "execa";
import * as androidSetup from "../src/core/androidSetup.js";

vi.mock("execa", () => ({
  execa: vi.fn(),
}));
import { ripgrepSearchTool } from "../src/core/tools/fileReadTools.js";
import { workspaceChainManager } from "../src/core/workspace/WorkspaceChainManager.js";

type Call = { cmd: string; args: string[] };

const setup = (respond: (call: Call) => { exitCode: number; stdout?: string; stderr?: string }) => {
  const calls: Call[] = [];
  vi.mocked(execa).mockImplementation(((cmd: string, args: string[]) => {
    const call = { cmd, args: args ?? [] };
    calls.push(call);
    return Promise.resolve({ exitCode: 0, stdout: "", stderr: "", ...respond(call) });
  }) as any);
  return calls;
};

describe("ripgrep_search reliability", () => {
  const cwd = path.join(os.tmpdir(), "sa-rg-reliability");
  const mixedPath = (rel: string) => `${cwd.replace(/\\/g, "/")}\\${rel.replace(/\//g, "\\")}`;

  beforeEach(() => {
    vi.spyOn(workspaceChainManager, "isChainActive").mockReturnValue(false);
    vi.spyOn(workspaceChainManager, "getActiveChain").mockReturnValue(null);
    vi.spyOn(androidSetup, "ensureRgInstalled").mockResolvedValue(undefined as any);
    vi.spyOn(androidSetup, "isRgInstalledGlobally").mockResolvedValue(true);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("parses CRLF (Windows) matches into workspace-relative vimgrep lines", async () => {
    setup(() => ({
      exitCode: 0,
      stdout: [
        `${mixedPath("src/a.ts")}:3:7:hello from crlf`,
        `${mixedPath("src/b.ts")}:4:2:hello from lf`,
        "",
      ].join("\r\n").slice(0, -2) + "\n",
    }));

    const out = String(await ripgrepSearchTool.execute({ pattern: "hello" }, cwd));

    expect(out).toContain("src/a.ts:3:7:hello from crlf");
    expect(out).toContain("src/b.ts:4:2:hello from lf");
    expect(out).not.toContain("\\r");
    expect(out).not.toContain(cwd);
  });

  it("surfaces ripgrep exit-code errors instead of reporting no matches", async () => {
    setup(() => ({ exitCode: 2, stderr: "rg: regex parse error: unclosed character class" }));

    const out = String(await ripgrepSearchTool.execute({ pattern: "[" }, cwd));

    expect(out).toContain("ripgrep error");
    expect(out).toContain("regex parse error");
    expect(out).not.toBe("No matches found.");
  });

  it("still reports a genuine empty result", async () => {
    setup(() => ({ exitCode: 1 }));
    const out = String(await ripgrepSearchTool.execute({ pattern: "absent" }, cwd));
    expect(out).toBe("No matches found.");
  });

  it("rejects an empty or missing pattern without running rg", async () => {
    const calls = setup(() => ({ exitCode: 0 }));

    for (const args of [{}, { pattern: "" }, { pattern: "   " }]) {
      const out = String(await ripgrepSearchTool.execute(args, cwd));
      expect(out).toContain("pattern is required");
    }
    expect(calls).toHaveLength(0);
  });

  it("passes patterns that start with '-' after the -- separator", async () => {
    const calls = setup(() => ({ exitCode: 1 }));
    await ripgrepSearchTool.execute({ pattern: "-foo" }, cwd);

    expect(calls).toHaveLength(1);
    const { args } = calls[0];
    const separator = args.indexOf("--");
    expect(separator).toBeGreaterThan(-1);
    expect(args[separator + 1]).toBe("-foo");
  });

  it("pages long result sets with a next-offset hint", async () => {
    const lines = Array.from({ length: 150 }, (_, i) =>
      `${mixedPath(`src/f${String(i).padStart(3, "0")}.ts`)}:1:1:hit ${i}`,
    );
    setup(() => ({ exitCode: 0, stdout: lines.join("\n") }));

    const first = String(await ripgrepSearchTool.execute({ pattern: "hit" }, cwd));
    expect(first.split("\n").filter((line) => line.includes(":1:1:hit"))).toHaveLength(100);
    expect(first).toContain("Next offset=100");

    const second = String(await ripgrepSearchTool.execute({ pattern: "hit", offset: 100 }, cwd));
    expect(second.split("\n").filter((line) => line.includes(":1:1:hit"))).toHaveLength(50);
    expect(second).not.toContain("Next offset=");

    const clamped = String(await ripgrepSearchTool.execute({ pattern: "hit", limit: 999 }, cwd));
    expect(clamped.split("\n").filter((line) => line.includes(":1:1:hit"))).toHaveLength(150);
  });
});
