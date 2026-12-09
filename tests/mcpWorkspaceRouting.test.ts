/**
 * mcpWorkspaceRouting.test.ts - MCP tools must route to the requested workspace.
 *
 * Covers T1/T2 from docs/plans/2026-10-13-mcp-multi-project-fix-plan.md:
 * run_task / invoke / interrupt send x-workspace-path, and an explicit server
 * rejection never falls back to local (guard-bypassing) execution.
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import fs from "node:fs/promises";
import http from "http";
import os from "os";
import path from "path";
import { EventEmitter } from "events";
import { callServerApi } from "../src/core/mcp/tools/processTools.js";
import {
  getMcpWorkspacePath,
  resolveMcpChildWorkspacePath,
  resolveMcpWorkspace,
  runWithMcpWorkspace,
} from "../src/core/mcp/tools/workspaceContext.js";
import { handleInterrupt } from "../src/core/mcp/tools/processTools.js";

interface Captured {
  options: any;
  body: string;
}

function mockHttp(status: number, payload: unknown, captured: Captured[]) {
  return vi.spyOn(http, "request").mockImplementation(((options: any, cb: any) => {
    const entry: Captured = { options, body: "" };
    captured.push(entry);
    const req: any = new EventEmitter();
    req.write = (chunk: string) => {
      entry.body += chunk;
    };
    req.destroy = () => {};
    req.end = () => {
      const res: any = new EventEmitter();
      res.statusCode = status;
      res.setEncoding = () => {};
      cb(res);
      res.emit("data", JSON.stringify(payload));
      res.emit("end");
    };
    return req;
  }) as any);
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("callServerApi workspace routing", () => {
  it("sends x-workspace-path only when a workspace is given", async () => {
    const calls: Captured[] = [];
    mockHttp(200, { ok: true }, calls);

    await callServerApi("/api/chat", "POST", { message: "hi" }, 1000, { workspace: "D:\\proj\\b" });
    await callServerApi("/api/chat", "POST", { message: "hi" }, 1000);

    expect(calls[0].options.headers["x-workspace-path"]).toBe("D:\\proj\\b");
    expect(calls[1].options.headers["x-workspace-path"]).toBeUndefined();
  });

  it("moves non-ASCII workspace paths to the query string", async () => {
    const calls: Captured[] = [];
    mockHttp(200, {}, calls);

    await callServerApi("/api/chat", "POST", {}, 1000, { workspace: "D:\\proyek\\café" });

    expect(calls[0].options.headers["x-workspace-path"]).toBeUndefined();
    expect(calls[0].options.path).toContain("workspace=" + encodeURIComponent("D:\\proyek\\café"));
  });
});

describe("resolveMcpWorkspace", () => {
  it("normalizes explicit local paths and keeps ssh targets verbatim", () => {
    expect(resolveMcpWorkspace("some/rel")).toEqual({ path: path.resolve("some/rel"), explicit: true });
    expect(resolveMcpWorkspace("ssh://host/repo")).toEqual({ path: "ssh://host/repo", explicit: true });
  });

  it("reports explicit:false when no workspace is given", () => {
    expect(resolveMcpWorkspace(undefined).explicit).toBe(false);
    expect(resolveMcpWorkspace("   ").explicit).toBe(false);
  });
});

describe("resolveMcpChildWorkspacePath", () => {
  it("preserves an explicit child cwd beneath the authorized workspace", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "mcp-child-workspace-"));
    try {
      const apps = path.join(root, "apps");
      await fs.mkdir(apps);
      expect(resolveMcpChildWorkspacePath(root, "apps")).toBe(await fs.realpath(apps));
      expect(resolveMcpChildWorkspacePath(root, apps)).toBe(await fs.realpath(apps));
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("rejects a child cwd that escapes the authorized workspace", async () => {
    const parent = await fs.mkdtemp(path.join(os.tmpdir(), "mcp-child-workspace-escape-"));
    try {
      const root = path.join(parent, "root");
      await fs.mkdir(root);
      expect(() => resolveMcpChildWorkspacePath(root, "../outside")).toThrow(/outside the authorized workspace/i);
    } finally {
      await fs.rm(parent, { recursive: true, force: true });
    }
  });
});

describe("dormant headless run path", () => {
  it("is absent, so no MCP caller can reach a blanket-approve agent loop", async () => {
    // The removed `handleRunTask` passed `async () => true` as the permission
    // handler. Nothing importable may offer that path again without an explicit
    // operator policy, so the module must not export it.
    const executionTools: Record<string, unknown> =
      await import("../src/core/mcp/tools/executionTools.js");
    expect(executionTools.handleRunTask).toBeUndefined();
  });
});

describe("handleInterrupt", () => {
  it("scopes the server abort to the given workspace", async () => {
    const calls: Captured[] = [];
    mockHttp(200, { success: true }, calls);

    await handleInterrupt({ target: "master", workspace: "D:\\proj\\a" });

    expect(calls[0].options.headers["x-workspace-path"]).toBe(path.resolve("D:\\proj\\a"));
    expect(JSON.parse(calls[0].body).all).toBeUndefined();
  });

  it("only requests a global abort with an explicit all:true", async () => {
    const calls: Captured[] = [];
    mockHttp(200, { success: true }, calls);

    await handleInterrupt({ target: "master", all: true, workspace: "D:\\proj\\a" });

    expect(calls[0].options.headers["x-workspace-path"]).toBeUndefined();
    expect(JSON.parse(calls[0].body).all).toBe(true);
  });
});

describe("MCP workspace async context", () => {
  it("isolates concurrent tool workspace contexts without process.chdir", async () => {
    const initialCwd = process.cwd();
    const [a, b] = await Promise.all([
      runWithMcpWorkspace("D:/project-a", async () => {
        await new Promise(resolve => setTimeout(resolve, 10));
        return { cwd: getMcpWorkspacePath(), resolved: resolveMcpWorkspace().path };
      }),
      runWithMcpWorkspace("D:/project-b", async () => {
        await new Promise(resolve => setTimeout(resolve, 1));
        return { cwd: getMcpWorkspacePath(), resolved: resolveMcpWorkspace().path };
      }),
    ]);

    expect(a).toEqual({ cwd: "D:/project-a", resolved: "D:/project-a" });
    expect(b).toEqual({ cwd: "D:/project-b", resolved: "D:/project-b" });
    expect(process.cwd()).toBe(initialCwd);
  });
});
