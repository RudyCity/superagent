import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "fs";
import path from "path";
import {
  listPersistedSubagentTranscripts,
  parseTranscriptMeta,
  persistSubagentTranscript,
  prunePersistedSubagentTranscripts,
  readPersistedSubagentTranscript,
  readPersistedTranscriptMeta,
  serializeTranscriptMeta,
  subagentTranscriptDir,
  subagentTranscriptPath,
} from "../src/utils/subagentTranscriptFile.js";
import { collectSubagentRows } from "../src/utils/subagentRows.js";

function makeInstance(overrides: Record<string, unknown> = {}) {
  return {
    id: "meta1",
    typeName: "coder",
    role: "coder",
    status: "completed",
    prompt: "Implement it",
    logs: ["│ did the work\n"],
    result: "changed 2 files",
    ...overrides,
  };
}

function cleanDir(ids: string[]) {
  for (const id of ids) {
    try {
      fs.rmSync(subagentTranscriptPath(id), { force: true });
    } catch {
      /* ignore */
    }
  }
}

describe("subagent transcript file", () => {
  beforeEach(() => {
    cleanDir(["meta1", "legacy1", "old1", "old2", "old3"]);
  });
  afterEach(() => {
    cleanDir(["meta1", "legacy1", "old1", "old2", "old3"]);
  });

  it("writes a metadata header that round-trips", () => {
    persistSubagentTranscript(makeInstance());
    const raw = fs.readFileSync(subagentTranscriptPath("meta1"), "utf-8");
    expect(raw.startsWith("#meta ")).toBe(true);

    const meta = readPersistedTranscriptMeta("meta1");
    expect(meta?.id).toBe("meta1");
    expect(meta?.typeName).toBe("coder");
    expect(meta?.role).toBe("coder");
    expect(meta?.status).toBe("completed");
  });

  it("hides the metadata line from the rendered transcript", () => {
    persistSubagentTranscript(makeInstance());
    const lines = readPersistedSubagentTranscript("meta1") ?? [];
    expect(lines[0]).not.toContain("#meta");
    expect(lines.join("\n")).toContain("did the work");
  });

  it("still reads a legacy transcript without a header", () => {
    const file = subagentTranscriptPath("legacy1");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "PROCESS\n│ legacy output\n", "utf-8");
    expect(readPersistedTranscriptMeta("legacy1")).toBeUndefined();
    expect((readPersistedSubagentTranscript("legacy1") ?? []).join("\n")).toContain("legacy output");
  });

  it("lists transcripts newest first with their metadata", () => {
    persistSubagentTranscript(makeInstance({ id: "meta1" }));
    const listed = listPersistedSubagentTranscripts(50);
    const entry = listed.find((item) => item.id === "meta1");
    expect(entry).toBeDefined();
    expect(entry?.meta?.typeName).toBe("coder");
  });

  it("scopes transcripts to the chat session that spawned them", () => {
    persistSubagentTranscript(makeInstance({ id: "meta1", parentSessionId: "sess_a" }));
    persistSubagentTranscript(makeInstance({ id: "old1", parentSessionId: "sess_b" }));

    expect(readPersistedTranscriptMeta("meta1")?.sessionId).toBe("sess_a");
    expect(listPersistedSubagentTranscripts(50, "sess_a").map((item) => item.id)).toEqual(["meta1"]);
    expect(listPersistedSubagentTranscripts(50, "sess_b").map((item) => item.id)).toEqual(["old1"]);
    expect(listPersistedSubagentTranscripts(50, "sess_unknown")).toHaveLength(0);
  });

  it("keeps legacy transcripts without a session id out of every session list", () => {
    const file = subagentTranscriptPath("legacy1");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "PROCESS\n│ legacy output\n", "utf-8");

    expect(listPersistedSubagentTranscripts(50, "sess_a")).toHaveLength(0);
    expect(listPersistedSubagentTranscripts(50).map((item) => item.id)).toContain("legacy1");
  });

  it("prunes by file count but never deletes JSON reports", () => {
    persistSubagentTranscript(makeInstance({ id: "old1" }));
    persistSubagentTranscript(makeInstance({ id: "old2" }));
    persistSubagentTranscript(makeInstance({ id: "old3" }));
    const reportFile = path.join(subagentTranscriptDir(), "old1_report.json");
    fs.writeFileSync(reportFile, "{}", "utf-8");

    const removed = prunePersistedSubagentTranscripts({ maxFiles: 1 });
    expect(removed).toBeGreaterThanOrEqual(2);
    expect(fs.existsSync(reportFile)).toBe(true);
    expect(listPersistedSubagentTranscripts(50).filter((i) => i.id.startsWith("old"))).toHaveLength(1);
    fs.rmSync(reportFile, { force: true });
  });

  it("rejects a malformed metadata line instead of throwing", () => {
    expect(parseTranscriptMeta("#meta {not json")).toBeUndefined();
    expect(parseTranscriptMeta("#meta {\"id\":123}")).toBeUndefined();
    expect(parseTranscriptMeta("plain line")).toBeUndefined();
    expect(parseTranscriptMeta(serializeTranscriptMeta({ id: "x" }))?.id).toBe("x");
  });
});

describe("disk rows carry metadata", () => {
  it("uses the transcript header instead of a generic label", () => {
    const rows = collectSubagentRows([], [
      { id: "meta9", meta: { typeName: "reviewer", role: "reviewer", status: "completed" } },
    ]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: "meta9",
      typeName: "reviewer",
      role: "reviewer",
      statusLabel: "completed",
      status: "persisted",
      glyph: "▤",
      hasLog: true,
      fromDisk: true,
      isActive: false,
    });
  });

  it("marks an in-memory worker when a transcript exists, without duplicating it", () => {
    const rows = collectSubagentRows(
      [["live1", { typeName: "coder", role: "coder", status: "running" }]],
      ["live1", "disk1"]
    );
    expect(rows.map((row) => row.id)).toEqual(["live1", "disk1"]);
    expect(rows[0].hasLog).toBe(true);
    expect(rows[0].fromDisk).toBe(false);
    expect(rows[1].fromDisk).toBe(true);
  });
});
