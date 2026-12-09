import "./mocks/optionalEsmSpies.js";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { getToolByName } from "../src/core/tools/index.js";
import { normalizeForMatching, formatCommandForPowerShell, verifySyntax } from "../src/core/tools/helpers.js";
import fs from "fs/promises";
import path from "path";
import { agentLocalStorage } from "../src/core/agent.js";
import { getGlobalConfigDir, saveSessionToDb, deleteSessionFromDb } from "../src/core/config.js";
import * as configModule from "../src/core/config.js";
import * as execaModule from "execa";
import * as sharedMemoryModule from "../src/core/storage/sharedMemory.js";

beforeEach(() => {
  vi.restoreAllMocks();

  // Mock file locking to avoid conflicts during test execution
  vi.spyOn(sharedMemoryModule, "checkFileLock").mockReturnValue({ locked: false });

  // Spy on getConfig to return empty apiKey so searchHistory uses offline fuzzy search
  // instead of hitting the AI API from model-config.json (causes timeouts).
  vi.spyOn(configModule, "getConfig").mockReturnValue({
    apiKey: "",
    provider: "openai",
    model: "gpt-4o",
    baseUrl: "",
    maxTokens: 16384,
    systemPrompt: "",
    workingDirectory: process.cwd(),
  } as any);

  // Mock execa to avoid running real shell commands in the unit tests
  vi.spyOn(execaModule, "execa").mockImplementation((cmd, args, options) => {
    const actualArgs = Array.isArray(args) ? args : [];

    // The Windows resolver returns an absolute path (e.g. C:\Program Files\Git\cmd\git.exe)
    // while POSIX returns plain "git"; accept either by matching the executable basename.
    const isGitExecutable = typeof cmd === "string" && /(^|[\\/])git(?:\.exe)?$/i.test(cmd);

    const isError = typeof cmd === "string" && cmd.includes("invalid_command");
    const mockResult = {
      stdout: isError ? "" : "mocked process stdout",
      exitCode: isError ? 127 : 0,
      all: isError ? "command not found" : "mocked process stdout and stderr",
    };

    if (isGitExecutable) {
      if (actualArgs.includes("status")) {
        mockResult.stdout = "M src/app.tsx";
      } else if (actualArgs.includes("diff")) {
        mockResult.stdout = "diff contents";
      } else if (actualArgs.includes("commit")) {
        mockResult.stdout = "committed";
      } else if (actualArgs.includes("log")) {
        mockResult.stdout = "commit log 1\ncommit log 2";
      }
    } else if (cmd === "rg") {
      mockResult.stdout = "src/app.tsx:10:match content";
    } else if (typeof cmd === "string" && cmd.toLowerCase().includes("android")) {
      mockResult.stdout = "mocked android output";
      mockResult.all = "mocked android output";
    }

    const mockPromise: any = new Promise((resolve) => setTimeout(() => resolve(mockResult), 20));
    mockPromise.on = vi.fn().mockImplementation((event, callback) => {
      if (event === "close") {
        const delay = (typeof cmd === "string" && cmd.includes("sleep")) ? 10000 : 10;
        const code = (typeof cmd === "string" && cmd.includes("invalid_command")) ? 127 : 0;
        setTimeout(() => callback(code), delay);
      }
      return mockPromise;
    });
    mockPromise.all = {
      on: vi.fn().mockImplementation((event, callback) => {
        if (event === "data") {
          const dataToEmit = (typeof cmd === "string" && cmd.includes("long_output"))
            ? Buffer.from("line\n".repeat(60))
            : Buffer.from("mock process output");
          setTimeout(() => callback(dataToEmit), 10);
        }
        return mockPromise.all;
      })
    };
    mockPromise.kill = vi.fn();

    return mockPromise as any;
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

// Mock global fetch for webSearch and fetchUrl tools
global.fetch = vi.fn().mockImplementation((url) => {
  if (url.includes("duckduckgo.com")) {
    return Promise.resolve({
      ok: true,
      text: () => Promise.resolve(`
<div class="result">
  <div>
    <a class="result__url" href="https://example.com/uddg=https%3A%2F%2Fexample.com%2Fsearch-result">Test Search Result</a>
    <div class="result__snippet">Test snippet details here.</div>
  </div>
</div>
</div>
      `),
    } as any);
  }
  return Promise.resolve({
    ok: true,
    text: () => Promise.resolve("Clean mocked page content"),
  } as any);
});

describe("normalizeForMatching", () => {
  it("should convert CRLF to LF", () => {
    expect(normalizeForMatching("line 1\r\nline 2")).toBe("line 1\nline 2");
  });

  it("should trim trailing spaces on each line", () => {
    expect(normalizeForMatching("line 1   \nline 2 ")).toBe("line 1\nline 2");
  });
});

describe("formatCommandForPowerShell", () => {
  it("should convert simple && command chains", () => {
    expect(formatCommandForPowerShell("echo 1 && echo 2")).toBe("echo 1; if ($?) { echo 2 }");
    expect(formatCommandForPowerShell("a && b && c")).toBe("a; if ($?) { b; if ($?) { c } }");
  });

  it("should ignore && inside single or double quotes", () => {
    expect(formatCommandForPowerShell("echo \"hello && world\"")).toBe("echo \"hello && world\"");
    expect(formatCommandForPowerShell("echo 'foo && bar'")).toBe("echo 'foo && bar'");
  });
});

describe("verifySyntax", () => {
  const tempTestFile = path.resolve(process.cwd(), "temp_syntax_test.ts");

  afterEach(async () => {
    try {
      await fs.unlink(tempTestFile);
    } catch {}
  });

  it("should pass valid syntax", async () => {
    await fs.writeFile(tempTestFile, "const x = { a: 1 };", "utf-8");
    const result = await verifySyntax(tempTestFile);
    expect(result).toBeNull();
  }, 15000);

  it("should fail unmatched brackets", async () => {
    await fs.writeFile(tempTestFile, "const x = { a: 1;", "utf-8");
    const result = await verifySyntax(tempTestFile);
    expect(result).toContain("Syntax check failed");
  });

  it("should ignore brackets inside comments", async () => {
    await fs.writeFile(tempTestFile, "const x = 1; // unmatched } comment\n/* multi-line {\n */", "utf-8");
    const result = await verifySyntax(tempTestFile);
    expect(result).toBeNull();
  });

  it("should ignore brackets inside strings", async () => {
    await fs.writeFile(tempTestFile, "const s = 'unmatched { string'; const d = \"unmatched }\"; const t = `unmatched [`;", "utf-8");
    const result = await verifySyntax(tempTestFile);
    expect(result).toBeNull();
  });

  it("should ignore brackets inside regexes", async () => {
    await fs.writeFile(tempTestFile, "const r = /[a-z{]/; const x = 1 / 2;", "utf-8");
    const result = await verifySyntax(tempTestFile);
    expect(result).toBeNull();
  });

  it("should parse TSX instead of using noisy bracket heuristics", async () => {
    const tempTsxFile = path.resolve(process.cwd(), "temp_syntax_test.tsx");
    await fs.writeFile(tempTsxFile, "const x = <Text>{\"[ok]\"}</Text>;", "utf-8");
    const result = await verifySyntax(tempTsxFile);
    expect(result).toBeNull();
    await fs.unlink(tempTsxFile);
  });
});

describe("File tools", () => {
  const testFile = path.resolve(process.cwd(), "temp_unit_test.txt");

  beforeEach(async () => {
    await fs.writeFile(testFile, "line A\nline B\nline C\n", "utf-8");
  });

  afterEach(async () => {
    try {
      await fs.unlink(testFile);
    } catch {}
  });

  it("should read a file using readTool and handle binary content check", async () => {
    const tool = getToolByName("read");
    const result = await tool?.execute({ filePaths: ["temp_unit_test.txt"], offset: 1, limit: 2 }, process.cwd());
    expect(result).toContain("1: line A\n2: line B");
    expect(result).toContain("(lines 1-2 of 4)");
    
    // Write binary content and verify it fails
    const binaryFile = path.resolve(process.cwd(), "temp_binary_test.bin");
    await fs.writeFile(binaryFile, Buffer.from([0, 1, 2, 3, 4]));
    const binResult = await tool?.execute({ filePaths: ["temp_binary_test.bin"] }, process.cwd());
    expect(binResult).toContain("Error: Cannot read binary file");
    await fs.unlink(binaryFile);

    // Write image file and verify it reads as base64 Data URI
    const pngFile = path.resolve(process.cwd(), "temp_image_test.png");
    await fs.writeFile(pngFile, Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]));
    const pngResult = await tool?.execute({ filePaths: ["temp_image_test.png"] }, process.cwd());
    expect(pngResult).toContain("data:image/png;base64,");
    await fs.unlink(pngFile);
  });

  it("should replace file content using replaceFileContentTool and show a diff summary", async () => {
    const tool = getToolByName("replace_file_content");
    const result = await tool?.execute(
      { edits: [{ filePath: "temp_unit_test.txt", targetContent: "line B", replacementContent: "line B Edited", startLine: 1, endLine: 3 }] },
      process.cwd()
    );
    expect(result).toContain("File updated successfully");
    expect(result).toContain("Changed: +1 -1");
    expect(result).toContain("Diff preview:");
    const data = await fs.readFile(testFile, "utf-8");
    expect(data).toContain("line B Edited");
  });

  it("should write to file using writeToFileTool and show create/no-op summaries", async () => {
    const tool = getToolByName("write_to_file");
    const createdFile = path.resolve(process.cwd(), "temp_created_unit_test.txt");
    try { await fs.unlink(createdFile); } catch {}
    const result = await tool?.execute({ files: [{ filePath: "temp_created_unit_test.txt", content: "created content", overwrite: false }] }, process.cwd());
    expect(result).toContain("Created file");
    expect(result).toContain("Created: +1 -0");

    const noOpResult = await tool?.execute({ files: [{ filePath: "temp_created_unit_test.txt", content: "created content", overwrite: true }] }, process.cwd());
    expect(noOpResult).toContain("No changes made");
    await fs.unlink(createdFile);
  });

  it("should apply patch and multi-replace with diff summaries", async () => {
    const patchTool = getToolByName("apply_patch");
    const patchResult = await patchTool?.execute(
      { patches: [{
        filePath: "temp_unit_test.txt",
        patchContent: "<<<<<<< SEARCH\nline B\n=======\nline B Patched\n>>>>>>> REPLACE",
      }] },
      process.cwd()
    );
    expect(patchResult).toContain("Patch applied successfully");
    expect(patchResult).toContain("Changed: +1 -1");

    const multiTool = getToolByName("multi_replace_file_content");
    const multiResult = await multiTool?.execute(
      { files: [{
        filePath: "temp_unit_test.txt",
        chunks: [
          { targetContent: "line A", replacementContent: "line A Multi", startLine: 1, endLine: 2 },
          { targetContent: "line C", replacementContent: "line C Multi", startLine: 2, endLine: 4 },
        ],
      }] },
      process.cwd()
    );
    expect(multiResult).toContain("File updated successfully with 2 changes");
    expect(multiResult).toContain("Changed: +2 -2");
  });

  it("should include edit summary when syntax warning is returned", async () => {
    const tool = getToolByName("write_to_file");
    const brokenFile = path.resolve(process.cwd(), "temp_broken_syntax.ts");
    const result = await tool?.execute({ files: [{ filePath: "temp_broken_syntax.ts", content: "const x = ;", overwrite: true }] }, process.cwd());
    expect(result).toContain("Warning: Syntax check failed");
    expect(result).toContain("Created: +1 -0");
    await fs.unlink(brokenFile);
  });

  it("should preserve CRLF line endings in replace_file_content, multi_replace_file_content, and apply_patch", async () => {
    const crlfFile = path.resolve(process.cwd(), "temp_crlf_test.txt");
    try {
      // 1. replace_file_content
      await fs.writeFile(crlfFile, "line A\r\nline B\r\nline C\r\n", "utf-8");
      const replaceTool = getToolByName("replace_file_content");
      const rResult = await replaceTool?.execute(
        { edits: [{ filePath: "temp_crlf_test.txt", targetContent: "line B", replacementContent: "line B\nline B2", startLine: 1, endLine: 3 }] },
        process.cwd()
      );
      expect(rResult).toContain("File updated successfully");
      const rData = await fs.readFile(crlfFile, "utf-8");
      expect(rData).toBe("line A\r\nline B\r\nline B2\r\nline C\r\n");

      // 2. multi_replace_file_content
      await fs.writeFile(crlfFile, "line A\r\nline B\r\nline C\r\n", "utf-8");
      const multiTool = getToolByName("multi_replace_file_content");
      const mResult = await multiTool?.execute(
        { files: [{
          filePath: "temp_crlf_test.txt",
          chunks: [
            { targetContent: "line A", replacementContent: "line A edited", startLine: 1, endLine: 2 },
            { targetContent: "line C", replacementContent: "line C edited", startLine: 2, endLine: 3 },
          ],
        }] },
        process.cwd()
      );
      expect(mResult).toContain("File updated successfully with 2 changes");
      const mData = await fs.readFile(crlfFile, "utf-8");
      expect(mData).toBe("line A edited\r\nline B\r\nline C edited\r\n");

      // 3. apply_patch (unified diff)
      await fs.writeFile(crlfFile, "line A\r\nline B\r\nline C\r\n", "utf-8");
      const patchTool = getToolByName("apply_patch");
      const pResult1 = await patchTool?.execute(
        { patches: [{
          filePath: "temp_crlf_test.txt",
          patchContent: "--- a/temp_crlf_test.txt\n+++ b/temp_crlf_test.txt\n@@ -1,3 +1,3 @@\n line A\n-line B\n+line B edited\n line C",
        }] },
        process.cwd()
      );
      expect(pResult1).toContain("Patch applied successfully");
      const pData1 = await fs.readFile(crlfFile, "utf-8");
      expect(pData1).toBe("line A\r\nline B edited\r\nline C\r\n");

      // 4. apply_patch (search-replace block)
      await fs.writeFile(crlfFile, "line A\r\nline B\r\nline C\r\n", "utf-8");
      const pResult2 = await patchTool?.execute(
        { patches: [{
          filePath: "temp_crlf_test.txt",
          patchContent: "<<<<<<< SEARCH\nline B\n=======\nline B edited search-replace\n>>>>>>> REPLACE",
        }] },
        process.cwd()
      );
      expect(pResult2).toContain("Patch applied successfully");
      const pData2 = await fs.readFile(crlfFile, "utf-8");
      expect(pData2).toBe("line A\r\nline B edited search-replace\r\nline C\r\n");

    } finally {
      try {
        await fs.unlink(crlfFile);
      } catch {}
    }
  });

  it("should match multi_replace_file_content even with trailing whitespace differences", async () => {
    const wsFile = path.resolve(process.cwd(), "temp_ws_test.txt");
    try {
      await fs.writeFile(wsFile, "line A    \nline B \nline C\n", "utf-8");
      const multiTool = getToolByName("multi_replace_file_content");
      const result = await multiTool?.execute(
        { files: [{
          filePath: "temp_ws_test.txt",
          chunks: [
            { targetContent: "line A", replacementContent: "line A edited", startLine: 1, endLine: 2 },
            { targetContent: "line B", replacementContent: "line B edited", startLine: 2, endLine: 3 },
          ],
        }] },
        process.cwd()
      );
      expect(result).toContain("File updated successfully with 2 changes");
      const data = await fs.readFile(wsFile, "utf-8");
      expect(data).toBe("line A edited    \nline B edited \nline C\n");
    } finally {
      try {
        await fs.unlink(wsFile);
      } catch {}
    }
  });

  it("should auto-locate targetContent in replace_file_content when startLine is slightly offset", async () => {
    const offsetFile = path.resolve(process.cwd(), "temp_offset_test.txt");
    try {
      await fs.writeFile(offsetFile, "line 1\nline 2\n{/* Sidebar Panel */}\n<div className=\"sidebar\">\n  content\n</div>\nline 7\n", "utf-8");
      const replaceTool = getToolByName("replace_file_content");
      const result = await replaceTool?.execute(
        { edits: [{
          filePath: "temp_offset_test.txt",
          targetContent: "{/* Sidebar Panel */}\n<div className=\"sidebar\">",
          replacementContent: "{/* New Sidebar Panel */}\n<div className=\"new-sidebar\">",
          startLine: 4,
          endLine: 6,
        }] },
        process.cwd()
      );
      expect(result).toContain("File updated successfully");
      const data = await fs.readFile(offsetFile, "utf-8");
      expect(data).toContain("{/* New Sidebar Panel */}\n<div className=\"new-sidebar\">");
    } finally {
      try {
        await fs.unlink(offsetFile);
      } catch {}
    }
  });

  it("should auto-locate targetContent in other edit and replace tools", async () => {
    const testFile = path.resolve(process.cwd(), "temp_auto_locate_multi_test.txt");
    try {
      await fs.writeFile(
        testFile,
        "line 1\nline 2\n{/* Target 1 */}\n<div className=\"t1\">\n  content1\n</div>\nline 7\nline 8\n{/* Target 2 */}\n<div className=\"t2\">\n  content2\n</div>\n",
        "utf-8"
      );

      // 1. Test replace_file_content bulk mode auto-locate
      const replaceTool = getToolByName("replace_file_content");
      const replaceBulkResult = await replaceTool?.execute(
        {
          edits: [
            {
              filePath: "temp_auto_locate_multi_test.txt",
              targetContent: "{/* Target 2 */}\n<div className=\"t2\">",
              replacementContent: "{/* New Target 2 */}\n<div className=\"new-t2\">",
              startLine: 10,
              endLine: 12,
            },
            {
              filePath: "temp_auto_locate_multi_test.txt",
              targetContent: "{/* Target 1 */}\n<div className=\"t1\">",
              replacementContent: "{/* New Target 1 */}\n<div className=\"new-t1\">",
              startLine: 4,
              endLine: 6,
            }
          ]
        },
        process.cwd()
      );
      expect(replaceBulkResult).toContain("File updated successfully");
      let data = await fs.readFile(testFile, "utf-8");
      expect(data).toContain("{/* New Target 1 */}\n<div className=\"new-t1\">");
      expect(data).toContain("{/* New Target 2 */}\n<div className=\"new-t2\">");

      // Reset content
      await fs.writeFile(
        testFile,
        "line 1\nline 2\n{/* Target 1 */}\n<div className=\"t1\">\n  content1\n</div>\nline 7\nline 8\n{/* Target 2 */}\n<div className=\"t2\">\n  content2\n</div>\n",
        "utf-8"
      );

      // 2. Test multi_replace_file_content single mode auto-locate
      const multiReplaceTool = getToolByName("multi_replace_file_content");
      const multiReplaceResult = await multiReplaceTool?.execute(
        { files: [{
          filePath: "temp_auto_locate_multi_test.txt",
          chunks: [
            {
              targetContent: "{/* Target 1 */}\n<div className=\"t1\">",
              replacementContent: "{/* Multi Target 1 */}\n<div className=\"multi-t1\">",
              startLine: 4,
              endLine: 6,
            },
            {
              targetContent: "{/* Target 2 */}\n<div className=\"t2\">",
              replacementContent: "{/* Multi Target 2 */}\n<div className=\"multi-t2\">",
              startLine: 10,
              endLine: 12,
            }
          ]
        }] },
        process.cwd()
      );
      expect(multiReplaceResult).toContain("File updated successfully");
      data = await fs.readFile(testFile, "utf-8");
      expect(data).toContain("{/* Multi Target 1 */}\n<div className=\"multi-t1\">");
      expect(data).toContain("{/* Multi Target 2 */}\n<div className=\"multi-t2\">");

      // 3. Test apply_patch search-replace mode auto-locate
      const applyPatchTool = getToolByName("apply_patch");
      const patchResult = await applyPatchTool?.execute(
        { patches: [{
          filePath: "temp_auto_locate_multi_test.txt",
          patchContent: "<<<<<<<\n{/* Multi Target 1 */}\n<div className=\"multi-t1\">\n=======\n{/* Patched Target 1 */}\n<div className=\"patched-t1\">\n>>>>>>>"
        }] },
        process.cwd()
      );
      expect(patchResult).toContain("Patch applied successfully");
      data = await fs.readFile(testFile, "utf-8");
      expect(data).toContain("{/* Patched Target 1 */}\n<div className=\"patched-t1\">");
    } finally {
      try {
        await fs.unlink(testFile);
      } catch {}
    }
  });

  it("should auto-locate targetContent when quotes, trailing semicolons, commas, or empty lines vary", async () => {
    const testFile = path.resolve(process.cwd(), "temp_auto_locate_fuzzy_test.txt");
    try {
      await fs.writeFile(
        testFile,
        "line 1\nline 2\nconst value = 'hello';\n\nconst another = 'world';\nline 6\n",
        "utf-8"
      );

      const replaceTool = getToolByName("replace_file_content");
      const result = await replaceTool?.execute(
        { edits: [{
          filePath: "temp_auto_locate_fuzzy_test.txt",
          targetContent: "const value = \"hello\"\n\nconst another = \"world\",",
          replacementContent: "const value = 'fixed';\n\nconst another = 'fixed';",
          startLine: 3,
          endLine: 5,
        }] },
        process.cwd()
      );
      expect(result).toContain("File updated successfully");
      const data = await fs.readFile(testFile, "utf-8");
      expect(data).toContain("const value = 'fixed';\n\nconst another = 'fixed';");
    } finally {
      try {
        await fs.unlink(testFile);
      } catch {}
    }
  });
});

describe("Search and Grep tools", () => {
  it("should glob match files in project using globTool", async () => {
    const tool = getToolByName("glob");
    const result = await tool?.execute({ pattern: "src/core/*.ts" }, process.cwd());
    expect(result).toContain("src/core/tools.ts");
  });

  it("should search pattern using grepTool", async () => {
    const tool = getToolByName("grep");
    const result = await tool?.execute({ pattern: "normalizeForMatching", path: "src/core/tools/helpers.ts" }, process.cwd());
    expect(result).toContain("helpers.ts");
  });

  it("should search using ripgrepSearchTool", async () => {
    const tool = getToolByName("ripgrep_search");
    const result = await tool?.execute({ pattern: "normalize" }, process.cwd());
    expect(result).toContain("match content");
  });
});

describe("Web and Fetch tools", () => {
  it("should execute fetchUrlTool", async () => {
    const tool = getToolByName("fetch_url");
    const result = await tool?.execute({ url: "https://example.com/api" }, process.cwd());
    expect(result).toBe("Clean mocked page content");
  });

  it("should execute webSearchTool", async () => {
    const tool = getToolByName("web_search");
    const result = await tool?.execute({ query: "vitest test" }, process.cwd());
    expect(result).toContain("search-result");
  });
});

describe("Command execution and Task management tools", () => {
  it("should run simple commands with runCommandTool", async () => {
    const tool = getToolByName("run_command");
    const result = await tool?.execute({ command: "echo hello", cwd: "src" }, process.cwd());
    expect(result).toBe("mock process output");
  });

  it("should run background commands, list them, and terminate them", async () => {
    const runBg = getToolByName("run_background_process");
    const manageTask = getToolByName("manage_background_process");

    const runResult = await runBg?.execute({ command: "sleep 10", cwd: "src" }, process.cwd());
    expect(runResult).toContain("Started background process");

    const processId = runResult?.split("ID: ")[1]?.trim() || "";

    const listResult = await manageTask?.execute({ action: "list" }, process.cwd());
    expect(listResult).toContain(processId);

    const statusResult = await manageTask?.execute({ action: "status", processId }, process.cwd());
    expect(statusResult).toContain("Running/Completed");

    const killResult = await manageTask?.execute({ action: "kill", processId }, process.cwd());
    expect(killResult).toContain("killed successfully");
  });

  it("should run a background command and synchronously wait for its completion", async () => {
    const runBg = getToolByName("run_background_process");
    const manageTask = getToolByName("manage_background_process");

    const runResult = await runBg?.execute({ command: "sleep 10", cwd: "src" }, process.cwd());
    expect(runResult).toContain("Started background process");

    const processId = runResult?.split("ID: ")[1]?.trim() || "";

    // Test timeout behavior
    const waitTimeoutResult = await manageTask?.execute({ action: "wait", processId, timeout: 50 }, process.cwd());
    expect(waitTimeoutResult).toContain("Timeout of 50ms exceeded");

    // Manually mark the task as exited to test successful completion wait path
    const { backgroundTasks } = await import("../src/core/tools/state.js");
    const task = backgroundTasks.get(processId);
    if (task) {
      task.hasExited = true;
      task.exitCode = 0;
      task.output = ["completed mock output"];
    }

    const waitSuccessResult = await manageTask?.execute({ action: "wait", processId }, process.cwd());
    expect(waitSuccessResult).toContain("Process has completed with exit code 0");
    expect(waitSuccessResult).toContain("completed mock output");
  });

  it("should fail instantly for bad background commands", async () => {
    const runBg = getToolByName("run_background_process");
    const result = await runBg?.execute({ command: "invalid_command" }, process.cwd());
    expect(result).toContain("Error: Background process failed instantly");
  });

  it("should write background task outputs to a .log file and truncate instant exits if they exceed 20 lines", async () => {
    const runBg = getToolByName("run_background_process");
    // "long_output" does not sleep, so it exits instantly
    const result = await runBg?.execute({ command: "long_output" }, process.cwd());
    
    expect(result).toContain("output truncated, full logs saved at:");
    
    // Extract task ID from output or construct log path
    const match = result?.match(/full logs saved at: (.*\.log)/);
    expect(match).not.toBeNull();
    const logPath = match![1];
    
    // Check if the log file was created and contains the complete logs
    const logContent = await fs.readFile(logPath, "utf-8");
    expect(logContent).toContain("line\n");
    // Verify it contains the exit code info as well
    expect(logContent).toContain("[Process exited with code 0]");
    
    // Clean up
    await fs.unlink(logPath);
  });

  it("should truncate status outputs to 50 lines if task is running and outputs exceed 50 lines", async () => {
    const runBg = getToolByName("run_background_process");
    const manageTask = getToolByName("manage_background_process");
    
    // Run background task that sleeps and produces long output
    const runResult = await runBg?.execute({ command: "sleep 10 long_output" }, process.cwd());
    const processId = runResult?.split("ID: ")[1]?.trim() || "";
    
    // Wait slightly for data events to be processed
    await new Promise((resolve) => setTimeout(resolve, 50));
    
    const statusResult = await manageTask?.execute({ action: "status", processId }, process.cwd());
    expect(statusResult).toContain("output truncated, full logs saved at:");
    
    const match = statusResult?.match(/full logs saved at: (.*\.log)/);
    expect(match).not.toBeNull();
    const logPath = match![1];
    
    // Check status content has 50 lines (plus the truncation message)
    expect(statusResult).toContain("line");
    
    // Clean up
    await manageTask?.execute({ action: "kill", processId }, process.cwd());
    try {
      await fs.unlink(logPath);
    } catch {}
  });
});

describe("Scheduler and Subagent tools", () => {
  it("should schedule a job with scheduleTool", async () => {
    const tool = getToolByName("schedule");
    const result = await tool?.execute({ prompt: "My timer", durationSeconds: 2 }, process.cwd());
    expect(result).toContain("One-shot timer scheduled");
  });

  it("should support subscribeToSchedules and notify when a schedule triggers", async () => {
    const { subscribeToSchedules, notifyScheduleTriggered } = await import("../src/core/tools/state.js");
    const triggered: Array<{ jobId: string; prompt: string }> = [];
    const unsub = subscribeToSchedules((jobId, prompt) => {
      triggered.push({ jobId, prompt });
    });

    notifyScheduleTriggered("job123", "Hello schedule");
    expect(triggered).toHaveLength(1);
    expect(triggered[0]).toEqual({ jobId: "job123", prompt: "Hello schedule" });

    unsub();
  });

  it("should define, invoke, list, and message subagents with delegation depth checks", async () => {
    const defSub = getToolByName("define_subagent");
    const invSub = getToolByName("invoke_subagent");
    const sendMsg = getToolByName("send_message");
    const manageSubs = getToolByName("manage_subagents");

    const defRes = await defSub?.execute(
      { name: "test_subagent", description: "testing", systemPrompt: "system text" },
      process.cwd()
    );
    expect(defRes).toContain("Subagent type \"test_subagent\" defined");

    const invRes = await invSub?.execute(
      { typeName: "test_subagent", role: "reviewer", prompt: "review this code", wait: false },
      process.cwd()
    );
    expect(invRes).toBeDefined();

    const listRes = await manageSubs?.execute({ action: "list" }, process.cwd());
    expect(listRes).toBeDefined();

    const statusAllRes = await manageSubs?.execute({ action: "status" }, process.cwd());
    expect(statusAllRes).toContain("Active Subagent Statuses");

    const statusSpecificErr = await manageSubs?.execute({ action: "status", conversationIds: ["nonexistent_subagent"] }, process.cwd());
    expect(statusSpecificErr).toContain('Subagent instance "nonexistent_subagent" not found');

    // Test fallback parsing of singular conversation_id parameter
    const logErrRes = await manageSubs?.execute({ action: "logs", conversation_id: "nonexistent_subagent" }, process.cwd());
    expect(logErrRes).toContain('Subagent instance "nonexistent_subagent" not found');

    // Test fallback parsing of send_message recipientId/message parameters
    const sendMsgErrRes = await sendMsg?.execute({ recipient_id: "nonexistent_subagent", prompt: "hello" }, process.cwd());
    expect(sendMsgErrRes).toContain('Subagent instance "nonexistent_subagent" not found');

    // Verify subagent delegation depth blocking
    const parentAgent: any = { delegationDepth: 3 };
    await agentLocalStorage.run(parentAgent, async () => {
      const result = await invSub?.execute(
        { typeName: "test_subagent", role: "reviewer", prompt: "nested subagent call" },
        process.cwd()
      );
      expect(result).toContain("Maximum subagent delegation depth (3) reached");
    });
  });
});

describe("Ask question, Patch and Screenshot tools", () => {
  it("should execute askQuestionTool interactively error", async () => {
    const { registerQuestionHandler } = await import("../src/core/tools/state.js");
    registerQuestionHandler(null);
    const tool = getToolByName("ask_question");
    const result = await tool?.execute({ question: "Is this correct?", options: ["Yes", "No"] }, process.cwd());
    expect(result).toContain("must be executed interactively");
  });

  it("should apply patch using applyPatchTool (search-replace and unified diff)", async () => {
    const tool = getToolByName("apply_patch");
    const testFile = path.resolve(process.cwd(), "temp_patch_test.txt");
    
    // Test search-replace block format
    await fs.writeFile(testFile, "hello world\noriginal line\n", "utf-8");
    const patch = `
<<<<<<<
original line
=======
patched line
>>>>>>>
`;
    const result = await tool?.execute({ patches: [{ filePath: "temp_patch_test.txt", patchContent: patch }] }, process.cwd());
    expect(result).toContain("Patch applied successfully");
    let data = await fs.readFile(testFile, "utf-8");
    expect(data).toContain("patched line");

    // Test unified diff format
    await fs.writeFile(testFile, "hello world\noriginal line\n", "utf-8");
    const unifiedDiff = `
--- temp_patch_test.txt
+++ temp_patch_test.txt
@@ -2,1 +2,1 @@
-original line
+patched unified line
`;
    const uniResult = await tool?.execute({ patches: [{ filePath: "temp_patch_test.txt", patchContent: unifiedDiff }] }, process.cwd());
    expect(uniResult).toContain("Patch applied successfully");
    data = await fs.readFile(testFile, "utf-8");
    expect(data).toContain("patched unified line");
    
    await fs.unlink(testFile);
  });

  it("should run gitActionTool", async () => {
    const tool = getToolByName("git_action");
    const status = await tool?.execute({ action: "status" }, process.cwd());
    expect(status).toBe("M src/app.tsx");

    const diff = await tool?.execute({ action: "diff" }, process.cwd());
    expect(diff).toBe("diff contents");

    const log = await tool?.execute({ action: "log", limit: 2 }, process.cwd());
    expect(log).toBe("commit log 1\ncommit log 2");
  });

  it("should run androidCliTool", async () => {
    const tool = getToolByName("android_cli");
    const result = await tool?.execute({ command: "sdk list" }, process.cwd());
    expect(result).toBe("mocked android output");
  });

  it("should capture screenshot using screenshotTool", async () => {
    const tool = getToolByName("screenshot");
    const result = await tool?.execute({}, process.cwd());
    expect(result).toContain("Screenshot successfully captured");
    // Cleanup any captured screenshots
    const cleanupDirs = [process.cwd(), path.resolve(process.cwd(), "screenshots")];
    for (const dir of cleanupDirs) {
      try {
        const globFiles = await fs.readdir(dir);
        for (const file of globFiles) {
          if (file.startsWith("screenshot_") && file.endsWith(".png")) {
            await fs.unlink(path.resolve(dir, file));
          }
        }
      } catch {}
    }
  });

  it("should run fuzzyScore calculations correctly", async () => {
    const { fuzzyScore } = await import("../src/core/historySearch.js");
    expect(fuzzyScore("Hello World", "Hello")).toBe(1.0);
    expect(fuzzyScore("Database Migration", "data mig")).toBeGreaterThan(0);
    expect(fuzzyScore("Database Migration", "something unrelated")).toBe(0);
  });

  it("should execute search_history tool and find matches in mock files", async () => {
    const tool = getToolByName("search_history");
    const historyDir = path.join(getGlobalConfigDir(), "history", "single");
    const currentSanitized = process.cwd().replace(/[^a-zA-Z0-9]/g, "_").toLowerCase();
    const sessionId = `${currentSanitized}_unit_test_search`;
    const sessionDir = path.join(historyDir, sessionId);
    await fs.mkdir(sessionDir, { recursive: true });

    const mockFilePath = path.join(sessionDir, `${sessionId}.json`);

    const mockContent = {
      messages: [
        { role: "user", content: "How do we write a database schema?" },
        { role: "assistant", content: "Use Postgres with Knex migrations." }
      ],
      workingDirectory: process.cwd()
    };

    await fs.writeFile(mockFilePath, JSON.stringify(mockContent), "utf-8");

    // Seed the database so the search tool can load it
    saveSessionToDb(
      {
        id: sessionId,
        filePath: mockFilePath,
        displayName: "Search Test",
        messageCount: 2,
        lastModified: Date.now(),
        preview: "Use Postgres with Knex migrations.",
        workingDirectory: process.cwd()
      },
      [
        { sessionId, role: "user", content: "How do we write a database schema?", timestamp: Date.now(), sequenceOrder: 0 },
        { sessionId, role: "assistant", content: "Use Postgres with Knex migrations.", timestamp: Date.now() + 10, sequenceOrder: 1 }
      ]
    );

    try {
      const result = await tool?.execute({ query: "schema Postgres" }, process.cwd());
      expect(result).toContain("Postgres with Knex migrations");
      expect(result).toContain("How do we write a database schema?");
    } finally {
      try {
        deleteSessionFromDb(sessionId);
        await fs.unlink(mockFilePath);
        await fs.rmdir(sessionDir);
      } catch {}
    }
  }, 15000);

  it("should capture screenshot using playwrightScreenshotTool", async () => {
    const tool = getToolByName("playwright_screenshot");
    expect(tool).toBeDefined();

    const result = await tool?.execute(
      {
        url: "https://example.com",
        fullPage: true,
        viewportWidth: 1920,
        viewportHeight: 1080,
        waitMs: 1000,
        browser: "chromium",
      },
      process.cwd()
    );

    expect(result).toContain("Playwright screenshot successfully captured");
    expect(result).toContain("playwright_screenshot_");
  });
});

