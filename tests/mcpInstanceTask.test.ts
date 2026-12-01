import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "fs";
import path from "path";
import os from "os";
import {
  getCurrentTaskFromChecklist,
  ChecklistTask,
} from "../src/core/taskChecklist.js";
import { createSuperagentMcpServer } from "../src/core/mcp/superagentMcpServer.js";
import { registerProject, removeProject } from "../src/core/project/projectRegistry.js";
import { grantProjectAccess } from "../src/core/project/projectAccessPolicy.js";
import { subagentInstances } from "../src/core/tools/state.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { setFullYoloMode, setYoloMode } from "../src/core/permissions.js";

describe("Instance Current Task Tracking via MCP", () => {
  let testDir: string;
  let priorConfigDir: string | undefined;
  const identity = { mode: "oauth" as const, subject: "instance-task-fixture",
    scopes: ["mcp:tools", "mcp:tools:write"] };
  function createTaskMcpServer(options: Parameters<typeof createSuperagentMcpServer>[0] = {}) {
    return createSuperagentMcpServer({
      workspace: testDir, authMode: "oauth", getIdentity: () => identity, ...options,
    });
  }

  beforeEach(() => {
    setFullYoloMode(true);
    priorConfigDir = process.env.SUPERAGENT_CONFIG_DIR;
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), "superagent-instance-task-test-"));
    process.env.SUPERAGENT_CONFIG_DIR = testDir;
    registerProject({ id: "instance-task-fixture", name: "Instance Task Fixture", type: "local", root: testDir });
    // Simulate an existing human-approved MCP planning grant in this isolated fixture.
    // Chat YOLO on its own never authorizes MCP project access.
    grantProjectAccess(identity, "instance-task-fixture", ["read", "planning"]);
    subagentInstances.clear();
  });

  afterEach(() => {
    setFullYoloMode(false);
    setYoloMode(false);
    subagentInstances.clear();
    removeProject("instance-task-fixture");
    if (priorConfigDir === undefined) delete process.env.SUPERAGENT_CONFIG_DIR;
    else process.env.SUPERAGENT_CONFIG_DIR = priorConfigDir;
    try {
      fs.rmSync(testDir, { recursive: true, force: true });
    } catch {}
  });

  describe("getCurrentTaskFromChecklist", () => {
    it("returns in_progress task when [/] is present", () => {
      const tasks: ChecklistTask[] = [
        { status: "x", text: "Task 1: Setup project" },
        { status: "/", text: "Task 2: Implement core feature" },
        { status: " ", text: "Task 3: Write tests" },
      ];

      const info = getCurrentTaskFromChecklist(tasks);
      expect(info.status).toBe("in_progress");
      expect(info.task).toBe("Task 2: Implement core feature");
      expect(info.index).toBe(2);
      expect(info.total).toBe(3);
      expect(info.completed).toBe(1);
      expect(info.inProgress).toBe(1);
      expect(info.pending).toBe(1);
      expect(info.percentage).toBe(33);
    });

    it("returns first pending task when no [/] is present", () => {
      const tasks: ChecklistTask[] = [
        { status: "x", text: "Task 1: Initial schema" },
        { status: " ", text: "Task 2: Build API router" },
        { status: " ", text: "Task 3: Integration tests" },
      ];

      const info = getCurrentTaskFromChecklist(tasks);
      expect(info.status).toBe("pending");
      expect(info.task).toBe("Task 2: Build API router");
      expect(info.index).toBe(2);
      expect(info.completed).toBe(1);
      expect(info.percentage).toBe(33);
    });

    it("returns completed status when all tasks are done [x]", () => {
      const tasks: ChecklistTask[] = [
        { status: "x", text: "Task 1: Done" },
        { status: "x", text: "Task 2: Also done" },
      ];

      const info = getCurrentTaskFromChecklist(tasks);
      expect(info.status).toBe("completed");
      expect(info.task).toBe("All tasks completed");
      expect(info.completed).toBe(2);
      expect(info.percentage).toBe(100);
    });

    it("returns empty info for empty checklist", () => {
      const info = getCurrentTaskFromChecklist([]);
      expect(info.status).toBe("none");
      expect(info.task).toBe("");
      expect(info.total).toBe(0);
      expect(info.percentage).toBe(0);
    });
  });

  describe("MCP Tools: superagent_get_current_task", () => {
    it("is registered in ListToolsRequestSchema", async () => {
      // Verify direct per-tool exposure without overriding the global
      // gateway-first default for actual MCP transports.
      const server = createTaskMcpServer({ toolExposure: "full" });
      const listHandler = (server as any)._requestHandlers.get(ListToolsRequestSchema.shape.method.value);
      const res = await listHandler({ method: "tools/list", params: {} });
      const toolNames = res.tools.map((t: any) => t.name);

      expect(toolNames).toContain("superagent_get_current_task");
      expect(toolNames).toContain("superagent_get_plan_and_tasks");
    });



    it("retrieves current atomic task for a Subagent instance", async () => {
      const server = createTaskMcpServer();
      const callHandler = (server as any)._requestHandlers.get(CallToolRequestSchema.shape.method.value);

      subagentInstances.set("sub-research-99", {
        id: "sub-research-99",
        typeName: "researcher",
        role: "Codebase Explorer",
        status: "running",
        prompt: "Investigate how tokens are tracked in ContextManager",
        logs: [],
      } as any);

      const res = await callHandler({
        method: "tools/call",
        params: {
          name: "superagent_get_current_task",
          arguments: { instanceId: "sub-research-99" },
        },
      });

      expect(res.isError).toBeFalsy();
      const text = res.content[0].text;
      expect(text).toContain("=== Current Instance Task [SUBAGENT: sub-research-99] ===");
      expect(text).toContain("Role: Codebase Explorer");
      expect(text).toContain("Active Task: Investigate how tokens are tracked in ContextManager");
      expect(text).toContain("Task State: IN_PROGRESS");
    });

    it("returns clear error for non-existent instance ID", async () => {
      const server = createTaskMcpServer();
      const callHandler = (server as any)._requestHandlers.get(CallToolRequestSchema.shape.method.value);

      const res = await callHandler({
        method: "tools/call",
        params: {
          name: "superagent_get_current_task",
          arguments: { instanceId: "ghost-instance-404" },
        },
      });

      expect(res.isError).toBe(true);
      expect(res.content[0].text).toContain('No active Superagent, Subagent, or process found with ID "ghost-instance-404"');
    });

    it("works through alias superagent_get_instance_task", async () => {
      const server = createTaskMcpServer();
      const callHandler = (server as any)._requestHandlers.get(CallToolRequestSchema.shape.method.value);

      subagentInstances.set("sub-coder-1", {
        id: "sub-coder-1",
        typeName: "coder",
        role: "Bug Fixer",
        status: "running",
        prompt: "Fix race condition in background tasks",
        logs: [],
      } as any);

      const res = await callHandler({
        method: "tools/call",
        params: {
          name: "superagent_get_instance_task",
          arguments: { instanceId: "sub-coder-1", currentOnly: true },
        },
      });

      expect(res.isError).toBeFalsy();
      expect(res.content[0].text).toBe("Fix race condition in background tasks");
    });
  });


  describe("MCP Tools: superagent_get_status & superagent_update_tasks & superagent_manage", () => {


    it("superagent_manage is not exposed after the 3-tier retirement", async () => {
      const server = createTaskMcpServer();
      const listHandler = (server as any)._requestHandlers.get(ListToolsRequestSchema.shape.method.value);
      const callHandler = (server as any)._requestHandlers.get(CallToolRequestSchema.shape.method.value);

      const listed = await listHandler({ method: "tools/list", params: {} });
      expect(listed.tools.map((tool: any) => tool.name)).not.toContain("superagent_manage");

      // The tool is no longer defined at all, so the server answers an error
      // instead of executing it (it used to be defined-but-disabled).
      const rejected = await callHandler({
        method: "tools/call",
        params: {
          name: "superagent_manage",
          arguments: {
            action: "current_task",
            superagentIds: ["agent-manage-1"],
            currentOnly: true,
          },
        },
      });
      expect(rejected.isError).toBe(true);
    });
  });

  describe("Cross-Process Task Resolution via Process Journal & History", () => {
    it("resolves active process session task file across processes", async () => {
      const taskFile = path.join(testDir, "sess_proc_test_task.md");
      fs.writeFileSync(
        taskFile,
        "# Tasks\n\n- [x] Phase 1 done\n- [/] Phase 2: Live cross-process debugging\n- [ ] Phase 3 pending\n"
      );

      const { resolveInstanceCurrentTask } = await import("../src/core/mcp/tools/taskResolver.js");
      const { getRootConfigDir } = await import("../src/core/config/paths.js");
      const journalPath = path.join(getRootConfigDir(), "active-processes.json");

      // Save active process entry simulating external running CLI session
      const entry = {
        pid: process.pid,
        mode: "single",
        workingDirectory: testDir,
        startedAt: Date.now() - 5000,
        lastHeartbeat: Date.now(),
        isAgentRunning: true,
        currentTask: "User initial prompt",
        sessionId: "sess_proc_test",
        taskFilePath: taskFile,
      };
      fs.mkdirSync(path.dirname(journalPath), { recursive: true });
      fs.writeFileSync(journalPath, JSON.stringify([entry]), "utf-8");

      try {
        const resolution = await resolveInstanceCurrentTask({ id: String(process.pid) });
        expect(resolution.found).toBe(true);
        expect(resolution.type).toBe("process");
        expect(resolution.currentTask).toBe("Phase 2: Live cross-process debugging");
        expect(resolution.currentTaskStatus).toBe("in_progress");
        expect(resolution.currentTaskIndex).toBe(2);
        expect(resolution.totalTasks).toBe(3);
        expect(resolution.completedTasks).toBe(1);
        expect(resolution.progress).toBe("1/3 (33%)");
      } finally {
        try { fs.unlinkSync(journalPath); } catch {}
      }
    });

    it("resolves Superagents listed in activeSuperagents of process journal", async () => {
      const saWorktree = path.join(testDir, "sa_worktree");
      fs.mkdirSync(saWorktree, { recursive: true });
      const saTaskFile = path.join(saWorktree, "_task.md");
      fs.writeFileSync(
        saTaskFile,
        "# Tasks\n\n- [/] Superagent isolated feature implementation\n"
      );

      const { resolveInstanceCurrentTask } = await import("../src/core/mcp/tools/taskResolver.js");
      const { getRootConfigDir } = await import("../src/core/config/paths.js");
      const journalPath = path.join(getRootConfigDir(), "active-processes.json");

      const entry = {
        pid: process.pid,
        mode: "multi",
        workingDirectory: testDir,
        startedAt: Date.now() - 5000,
        lastHeartbeat: Date.now(),
        isAgentRunning: true,
        currentTask: "Multi-agent feature orchestrator",
        sessionId: "sess_multi_test",
        activeSuperagents: [
          {
            id: "sa_cross_proc_sa1",
            role: "coder",
            branch: "feature/cross-proc",
            status: "running",
            task: "Implement feature in worktree",
            worktreePath: saWorktree,
            taskFilePath: saTaskFile,
          },
        ],
      };
      fs.mkdirSync(path.dirname(journalPath), { recursive: true });
      fs.writeFileSync(journalPath, JSON.stringify([entry]), "utf-8");

      try {
        const resolution = await resolveInstanceCurrentTask({ instanceId: "sa_cross_proc_sa1" });
        expect(resolution.found).toBe(true);
        expect(resolution.type).toBe("superagent");
        expect(resolution.role).toBe("coder");
        expect(resolution.currentTask).toBe("Superagent isolated feature implementation");
        expect(resolution.currentTaskStatus).toBe("in_progress");

        // superagent_get_plan_and_tasks auto-discovers this running superagent
        const server = createTaskMcpServer();
        const callHandler = (server as any)._requestHandlers.get(CallToolRequestSchema.shape.method.value);
        const planRes = await callHandler({
          method: "tools/call",
          params: {
            name: "superagent_get_plan_and_tasks",
            arguments: { superagentId: "sa_cross_proc_sa1" },
          },
        });
        expect(planRes.isError).toBeFalsy();
        expect(planRes.content[0].text).toContain("Superagent isolated feature implementation");
      } finally {
        try { fs.unlinkSync(journalPath); } catch {}
      }
    });

    it("auto-discovers running process and returns current task when no args provided", async () => {
      const taskFile = path.join(testDir, "sess_autodiscover_task.md");
      fs.writeFileSync(
        taskFile,
        "# Tasks\n\n- [/] Auto-discovered background task\n"
      );

      const { resolveInstanceCurrentTask } = await import("../src/core/mcp/tools/taskResolver.js");
      const { getRootConfigDir } = await import("../src/core/config/paths.js");
      const journalPath = path.join(getRootConfigDir(), "active-processes.json");

      const entry = {
        pid: process.pid,
        mode: "single",
        workingDirectory: testDir,
        startedAt: Date.now() - 5000,
        lastHeartbeat: Date.now(),
        isAgentRunning: true,
        currentTask: "Original user request",
        sessionId: "sess_autodiscover",
        taskFilePath: taskFile,
      };
      fs.mkdirSync(path.dirname(journalPath), { recursive: true });
      fs.writeFileSync(journalPath, JSON.stringify([entry]), "utf-8");

      try {
        const resolution = await resolveInstanceCurrentTask({});
        expect(resolution.found).toBe(true);
        expect(resolution.currentTask).toBe("Auto-discovered background task");
        expect(resolution.currentTaskStatus).toBe("in_progress");
      } finally {
        try { fs.unlinkSync(journalPath); } catch {}
      }
    });
  });
});