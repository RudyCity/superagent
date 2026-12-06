import { describe, expect, it } from "vitest";
import { formatReadTruncationNotice } from "../src/core/tools/readTruncation.js";

describe("read truncation notice", () => {
  it("states the next exact read call instead of only a line count", () => {
    const notice = formatReadTruncationNotice({
      displayPath: "src/core/memoryLifecycle.ts",
      shownLines: 100,
      totalLines: 232,
      nextOffset: 101,
      limit: 100,
    });

    expect(notice).toContain("showing 100 of 232 lines");
    expect(notice).toContain('"src/core/memoryLifecycle.ts"');
    expect(notice).toContain("offset: 101");
    expect(notice).toContain("limit: 100");
    expect(notice).toContain("do NOT re-request the same range");
  });

  it("JSON-quotes Windows paths so the suggested call stays parseable", () => {
    const notice = formatReadTruncationNotice({
      displayPath: "D:/work/repo/src/app.ts",
      shownLines: 20,
      totalLines: 80,
      nextOffset: 21,
    });

    expect(notice).toContain('"D:/work/repo/src/app.ts"');
    expect(notice).toContain("offset: 21");
  });

  it("falls back to sane offsets for malformed input", () => {
    const notice = formatReadTruncationNotice({
      displayPath: "a.ts",
      shownLines: Number.NaN,
      totalLines: Number.NaN,
      nextOffset: 0,
    });

    expect(notice).toContain("showing 0 of 0 lines");
    expect(notice).toContain("offset: 1");
  });
});
