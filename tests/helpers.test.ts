import { describe, expect, test } from "vitest";
import { suggestClosest, formatUnknownActionError } from "../src/core/tools/helpers.js";
import { grepTool } from "../src/core/tools/fileReadTools.js";
import path from "path";

import { getSubagentActionStreams } from "../src/utils/uiHelpers.js";

describe("Tool Helpers Safeguards", () => {
  test("suggestClosest handles undefined, null, or non-string inputs safely", () => {
    expect(suggestClosest(undefined as any, ["list", "add"])).toBeUndefined();
    expect(suggestClosest(null as any, ["list", "add"])).toBeUndefined();
    expect(suggestClosest(123 as any, ["list", "add"])).toBeUndefined();
    expect(suggestClosest("lst", ["list", "add"])).toBe("list");
  });

  test("getSubagentActionStreams extracts clean stream items and alternates first/last line", () => {
    const logs = [
      "│  ├── Description: Step 1 doing audit",
      "│  └── Args: Step 2 writing files",
      "│  └── Tool call complete"
    ];
    const prompt = "Initial Subagent Task";
    const streams = getSubagentActionStreams(logs, prompt);
    expect(streams[0]).toBe("Initial Subagent Task");
    expect(streams[1]).toBe("Tool call complete");
    expect(streams.length).toBe(4);
  });

  test("formatUnknownActionError handles missing action parameter safely", () => {

    const resUndefined = formatUnknownActionError(undefined as any, ["list", "add", "update"]);
    expect(resUndefined).toContain("Error: Action parameter is required.");
    expect(resUndefined).toContain("Use one of: list, add, update.");

    const resNull = formatUnknownActionError(null as any, ["list", "add", "update"]);
    expect(resNull).toContain("Error: Action parameter is required.");

    const resInvalid = formatUnknownActionError("invalid_action", ["list", "add", "update"]);
    expect(resInvalid).toContain("Error: Unknown action \"invalid_action\".");
  });

  test("grepTool supports single file path passed to path parameter", async () => {
    const testFilePath = path.resolve(process.cwd(), "package.json");
    const result = await grepTool.execute({ pattern: "superagent", path: testFilePath }, process.cwd(), undefined as any);
    expect(result).not.toContain("ENOTDIR");
    expect(typeof result).toBe("string");
  });
});
