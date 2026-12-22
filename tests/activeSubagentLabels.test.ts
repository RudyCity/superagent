import React from "react";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render } from "ink";

vi.unmock("react");
vi.unmock("ink");

const state = vi.hoisted(() => ({
  subagentInstances: new Map(),
  backgroundTasks: new Map(),
}));
vi.mock("../src/core/tools/state.js", () => ({ ...state, isTaskInWorkspace: () => true }));

import { ActiveAgentsList } from "../src/components/active-agents-list.js";

const cleanups: Array<() => void> = [];
beforeEach(() => state.subagentInstances.clear());
afterEach(() => {
  cleanups.splice(0).forEach((cleanup) => cleanup());
  state.subagentInstances.clear();
});

async function output(element: React.ReactElement, columns = 240) {
  const stdout = new PassThrough();
  Object.assign(stdout, { columns, isTTY: false });
  const stdin = new PassThrough();
  const stderr = new PassThrough();
  let text = "";
  stdout.on("data", (chunk) => { text += chunk.toString(); });
  const app = render(element, {
    stdout: stdout as NodeJS.WriteStream,
    stdin: stdin as NodeJS.ReadStream,
    stderr: stderr as NodeJS.WriteStream,
    debug: true,
    exitOnCtrlC: false,
    patchConsole: false,
  });
  cleanups.push(() => {
    app.unmount();
    app.cleanup();
    stdout.destroy();
    stdin.destroy();
    stderr.destroy();
  });
  // The header can flush before the rows; wait for row content too.
  await vi.waitFor(() => {
    expect(text).toContain("SUBAGENTS");
    if (state.subagentInstances.size > 0) expect(text).toContain("Inspect labels");
  }, { timeout: 5000, interval: 50 });
  return text.replace(/\x1b\[[0-9;]*m/g, "");
}

function agent(id: string, typeName: string, status = "running") {
  return { id, typeName, role: "Inspect labels", status, logs: [], prompt: "Review panel" };
}

const views = {
  list: (offset = 0, limit = 5) => React.createElement(ActiveAgentsList, {
    focusMode: "subagents",
    subagentRowsCount: 2, runningTasksCount: 0,
    subagentsScrollOffset: offset, procsScrollOffset: 0,
    maxSubagentsVisible: limit, maxProcsVisible: 5,
    collapsedSections: { subagents: false, procs: false },
  }),
  // The dashboard panel was retired with the 3-tier mode; ActiveAgentsList is
  // the only surviving renderer of subagent labels.
};

for (const [name, view] of Object.entries(views)) {
  describe(`${name} subagent labels`, () => {
    it.each(["researcher", "custom-auditor"])("shows %s type alongside role and action", async (type) => {
      state.subagentInstances.set("a1", agent("a1", type));
      const text = await output(view());
      expect(text).toContain(`a1 | ${type} | Inspect labels (running) |`);
      expect(text).toContain("Review panel");
    });

    it("preserves filtering and scroll selection", async () => {
      state.subagentInstances.set("done", agent("done", "finished-type", "completed"));
      state.subagentInstances.set("a1", agent("a1", "researcher"));
      state.subagentInstances.set("a2", agent("a2", "custom-auditor"));
      const text = await output(view(1, 1));
      expect(text).toContain("a2 | custom-auditor | Inspect labels");
      expect(text).not.toContain("| researcher |");
      expect(text).not.toContain("finished-type");
    });

    it("keeps type visible before a long action on a narrow terminal", async () => {
      state.subagentInstances.set("a1", { ...agent("a1", "coder"), prompt: `${"Review ".repeat(100)}ACTION_END_MARKER` });
      const text = await output(view(), 200);
      expect(text).toContain("coder | Inspect labels (running) |");
      expect(text).not.toContain("ACTION_END_MARKER");
    });
  });
}
