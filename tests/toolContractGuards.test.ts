/**
 * toolContractGuards.test.ts - tool contract invariants: invalid input must
 * return an error string (never throw or silently search a placeholder),
 * paging bounds must be clamped, and network tools must validate their input
 * before touching the network.
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import os from "os";
import path from "path";
import fs from "fs";
import { globTool, readTool } from "../src/core/tools/fileReadTools.js";
import { webSearchTool, fetchUrlTool } from "../src/core/tools/networkTools.js";
import { resolveConflictTool } from "../src/core/tools/lockTools.js";
import { scheduleTool } from "../src/core/tools/interactionTools.js";
import { useSkillTool } from "../src/core/tools/otherTools.js";
import {
  applyPatchTool,
  multiReplaceFileContentTool,
  replaceFileContentTool,
  writeToFileTool,
} from "../src/core/tools/fileEditTools.js";
import { pluginScaffoldTool } from "../src/core/tools/pluginTools.js";

const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "sa-tool-guards-"));

afterEach(() => {
  vi.restoreAllMocks();
});

describe("tool input contracts", () => {
  it("glob returns an error string instead of throwing on a missing pattern", async () => {
    let result = "";
    await expect((async () => {
      result = String(await globTool.execute({}, cwd));
    })()).resolves.toBeUndefined();
    expect(result).toMatch(/^Error: Glob pattern/);
  });

  it("glob clamps a negative limit instead of slicing from the end", async () => {
    fs.writeFileSync(path.join(cwd, "a.ts"), "export const a = 1;");
    fs.writeFileSync(path.join(cwd, "b.ts"), "export const b = 1;");
    const out = String(await globTool.execute({ pattern: "*.ts", limit: -5 }, cwd));
    expect(out).toContain("a.ts");
    expect(out).toContain("b.ts");
  });

  it("read ignores a negative limit instead of returning nothing", async () => {
    const file = path.join(cwd, "note.txt");
    fs.writeFileSync(file, "first\nsecond\nthird\n");
    const out = String(await readTool.execute({ filePaths: [file], limit: -5 }, cwd));
    expect(out).toContain("first");
    expect(out).toContain("third");
  });
});

describe("network tools validate before fetching", () => {
  it("web_search rejects an empty query without calling fetch", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    for (const args of [{}, { query: "" }, { query: "   " }, { query: 42 }]) {
      const out = String(await webSearchTool.execute(args, cwd));
      expect(out).toMatch(/^Error: .*query/);
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("fetch_url rejects non-http(s) and malformed URLs without calling fetch", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    for (const url of ["file:///etc/passwd", "javascript:alert(1)", "example.com", "", 42]) {
      const out = String(await fetchUrlTool.execute({ url }, cwd));
      expect(out).toMatch(/^Error: 'url' must be an absolute http\(s\) URL/);
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("destructive and stateful tool guards", () => {
  it("resolve_lock_conflict requires a reason for destructive strategies", async () => {
    const out = String(
      await resolveConflictTool.execute({ filePath: "x.ts", resolutionStrategy: "force_override" }, cwd),
    );
    expect(out).toMatch(/^Error: 'reason' is required/);
  });

  it("resolve_lock_conflict defaults its strategy instead of failing on 'undefined'", async () => {
    const out = String(await resolveConflictTool.execute({ filePath: "x.ts" }, cwd));
    expect(out).not.toContain('"undefined"');
    expect(out).toMatch(/merge_adjacent/);
  });

  it("schedule rejects delays Node would clamp to 1 ms", async () => {
    const cases = [
      { prompt: "p", durationSeconds: 0 },
      { prompt: "p", durationSeconds: -5 },
      { prompt: "p", durationSeconds: 3000000 },
      { prompt: "p", cronExpression: "999999999h" },
    ];
    for (const args of cases) {
      const out = String(await scheduleTool.execute(args, cwd));
      expect(out).toMatch(/^Error:/);
    }
  });

  it("use_skill refuses to read arbitrary files that are not SKILL.md", async () => {
    const secret = path.join(cwd, "secret.txt");
    fs.writeFileSync(secret, "top secret");
    const out = String(await useSkillTool.execute({ path: secret }, cwd));
    expect(out).toMatch(/^Error: 'path' must point to a SKILL\.md file/);
  });
});

describe("batch edit tools share the single-file workspace boundary", () => {
  const outside = path.join(os.tmpdir(), `sa-outside-${process.pid}-${Date.now()}`, "escape.txt");

  it("write_to_file rejects batch targets outside the workspace", async () => {
    const out = String(
      await writeToFileTool.execute({ files: [{ filePath: outside, content: "x" }] }, cwd),
    );
    expect(out).toMatch(/^Error: .*violates workspace boundary/);
    expect(fs.existsSync(outside)).toBe(false);
  });

  it("replace_file_content rejects batch targets outside the workspace", async () => {
    const out = String(
      await replaceFileContentTool.execute(
        { edits: [{ filePath: outside, targetContent: "a", replacementContent: "b" }] },
        cwd,
      ),
    );
    expect(out).toMatch(/^Error: .*violates workspace boundary/);
  });

  it("multi_replace_file_content rejects batch targets outside the workspace", async () => {
    const out = String(
      await multiReplaceFileContentTool.execute(
        { files: [{ filePath: outside, chunks: [{ targetContent: "a", replacementContent: "b" }] }] },
        cwd,
      ),
    );
    expect(out).toMatch(/^Error: .*violates workspace boundary/);
  });

  it("apply_patch rejects batch targets outside the workspace", async () => {
    const out = String(
      await applyPatchTool.execute(
        { patches: [{ filePath: outside, patchContent: "@@\n-a\n+b\n" }] },
        cwd,
      ),
    );
    expect(out).toMatch(/^Error: .*violates workspace boundary/);
  });

  it("still writes inside the workspace", async () => {
    const inside = path.join(cwd, "allowed.txt");
    const out = String(
      await writeToFileTool.execute({ files: [{ filePath: inside, content: "ok", overwrite: true }] }, cwd),
    );
    expect(out).toMatch(/Created file|File written/);
    expect(fs.readFileSync(inside, "utf-8")).toBe("ok");
  });
});

describe("plugin tools use the caller's workspace", () => {
  it("scaffolds into the cwd passed by the agent, not the launch directory", async () => {
    const res = String(
      await pluginScaffoldTool.execute({ id: "demo-scaffold", description: "test plugin" }, cwd),
    );
    expect(res).toContain('"ok": true');
    expect(fs.existsSync(path.join(cwd, "plugins", ".staging", "demo-scaffold", "plugin.json"))).toBe(true);
    expect(fs.existsSync(path.join(process.cwd(), "plugins", ".staging", "demo-scaffold"))).toBe(false);
  });
});
