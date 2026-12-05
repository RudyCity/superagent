import { describe, expect, it, beforeEach, vi } from "vitest";
import { readTool, writeTool } from "../src/core/tools/systemTools.js";
import * as sharedMemoryModule from "../src/core/storage/sharedMemory.js";

beforeEach(() => {
  vi.spyOn(sharedMemoryModule, "checkFileLock").mockReturnValue({ locked: false });
});

const cwd = process.cwd();

describe("workspace boundary guards", () => {
  it("prevents read access outside workspace root", async () => {
    const result = await readTool.execute({ filePaths: ["../../etc/passwd"] }, cwd);
    expect(result).toContain("violates workspace boundary");
  });

  it("prevents write access outside workspace root", async () => {
    const result = await writeTool.execute({ filePath: "../../etc/passwd", content: "x" }, cwd);
    expect(result).toContain("violates workspace boundary");
  });
});
