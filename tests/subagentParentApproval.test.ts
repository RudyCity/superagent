import "./mocks/optionalEsmSpies.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execSync } from "node:child_process";
import {
  validateToolCallAgainstFileScope,
} from "../src/core/agent/fileScopeGuard.js";
import {
  createParentApprovalHandler,
  handleParentApprovalRequest,
  PARENT_APPROVAL_OPTION_APPROVE_ALL,
  PARENT_APPROVAL_OPTION_DENY,
  PARENT_APPROVAL_OPTION_PATHS_ONLY,
  type ParentApprovalRequest,
} from "../src/core/agent/parentApproval.js";
import { ToolExecutor } from "../src/core/agent/ToolExecutor.js";
import { Agent } from "../src/core/agent.js";
import { readTool } from "../src/core/tools/systemTools.js";
import { runCommandTool } from "../src/core/tools/shellTools.js";
import { requestParentApprovalTool } from "../src/core/tools/parentApprovalTool.js";
import { TurnLoop } from "../src/core/agent/loop/TurnLoop.js";
import * as aiModule from "ai";
import * as configModule from "../src/core/config.js";
import { setFullYoloMode, setYoloMode } from "../src/core/permissions.js";

function restoreYoloOff(): void {
  setFullYoloMode(false);
  setYoloMode(false);
}

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "superagent-parent-approval-"));
const ws = path.join(tmpRoot, "workspace");
fs.mkdirSync(path.join(ws, "src", "auth"), { recursive: true });
fs.mkdirSync(path.join(ws, "src", "other"), { recursive: true });
fs.writeFileSync(path.join(ws, "package.json"), JSON.stringify({ name: "incident-fixture" }));
fs.writeFileSync(path.join(ws, "tsconfig.json"), JSON.stringify({ compilerOptions: {} }));
fs.writeFileSync(path.join(ws, "src", "auth", "login.ts"), "export const login = true;\n");
fs.writeFileSync(path.join(ws, ".env"), "SECRET=hunter2\n");
execSync("git init -q", { cwd: ws });

function mockSubagent(overrides: Record<string, unknown> = {}): any {
  return {
    tier: "subagent",
    delegationDepth: 1,
    subagentType: "researcher",
    agentId: "sub-test-1",
    fileScope: Object.freeze(["src/auth/**"]),
    workingDirectory: ws,
    worktreePath: ws,
    grantedFileScope: [],
    grantedTools: [],
    grantedShellPatterns: [],
    parentApprovalRequestCount: 0,
    parentApprovalDecisionCache: new Map(),
    writeToLogFile: vi.fn(),
    ...overrides,
  };
}

const approveAll = vi.fn(async (req: ParentApprovalRequest) => ({
  decision: "approved" as const,
  grantedPaths: req.requestedPaths,
  grantedTools: req.requestedTools,
  grantedShellPatterns: req.requestedShellPatterns,
  reason: "test approval",
}));

function readCall(p: string) {
  return { id: `read-${p}`, name: "read", args: { filePaths: [p] } };
}

function validateWithGrants(agent: any, tc: { id: string; name: string; args: Record<string, unknown> }) {
  return validateToolCallAgainstFileScope(agent.fileScope, tc as any, ws, {
    grantedPaths: agent.grantedFileScope ?? [],
    grantedShellPatterns: agent.grantedShellPatterns ?? [],
  });
}

describe("handleParentApprovalRequest (child-side sanitization + fail-closed)", () => {
  it("denies when no parent callback is connected", async () => {
    const agent = mockSubagent();
    const result = await handleParentApprovalRequest(agent, {
      reason: "need package.json",
      requestedPaths: ["package.json"],
      riskTier: "read",
    });
    expect(result.decision).toBe("denied");
    expect(result.grantedPaths).toEqual([]);
    expect(result.message).toContain("No parent approval channel");
  });

  it("denies for the main agent even if a callback is set", async () => {
    const agent = mockSubagent({ tier: "single", delegationDepth: 0, onParentApprovalRequest: approveAll });
    const result = await handleParentApprovalRequest(agent, {
      reason: "need package.json",
      requestedPaths: ["package.json"],
      riskTier: "read",
    });
    expect(result.decision).toBe("denied");
    expect(approveAll).not.toHaveBeenCalled();
  });

  it("timeout resolves to decision=timeout with no grants", async () => {
    const agent = mockSubagent({
      parentApprovalTimeoutMs: 30,
      onParentApprovalRequest: () => new Promise(() => {}),
    });
    const result = await handleParentApprovalRequest(agent, {
      reason: "need package.json",
      requestedPaths: ["package.json"],
      riskTier: "read",
    });
    expect(result.decision).toBe("timeout");
    expect(result.grantedPaths).toEqual([]);
    expect(agent.grantedFileScope).toEqual([]);
  });

  it("pre-aborted signal denies without asking the parent", async () => {
    const callback = vi.fn(async () => ({ decision: "approved" as const, grantedPaths: ["package.json"] }));
    const agent = mockSubagent({ onParentApprovalRequest: callback });
    const controller = new AbortController();
    controller.abort();
    const result = await handleParentApprovalRequest(
      agent,
      { reason: "need package.json", requestedPaths: ["package.json"], riskTier: "read" },
      controller.signal
    );
    expect(result.decision).toBe("denied");
    expect(callback).not.toHaveBeenCalled();
  });

  it("handler throwing denies (fail-closed)", async () => {
    const agent = mockSubagent({
      onParentApprovalRequest: async () => {
        throw new Error("parent exploded");
      },
    });
    const result = await handleParentApprovalRequest(agent, {
      reason: "need package.json",
      requestedPaths: ["package.json"],
      riskTier: "read",
    });
    expect(result.decision).toBe("denied");
    expect(agent.grantedFileScope).toEqual([]);
  });

  it("a denied request does not arm the continuation guard", async () => {
    const agent = mockSubagent({
      onParentApprovalRequest: async () => ({ decision: "denied" as const, reason: "no" }),
    });
    const result = await handleParentApprovalRequest(agent, {
      reason: "need package.json",
      requestedPaths: ["package.json"],
      riskTier: "read",
    });
    expect(result.decision).toBe("denied");
    expect(agent.pendingParentApprovalContinuation ?? null).toBeNull();
  });

  it("approved grants union with the original scope without mutating it", async () => {
    const agent = mockSubagent({ onParentApprovalRequest: approveAll });
    const originalScope = agent.fileScope;
    const result = await handleParentApprovalRequest(agent, {
      reason: "verify build config",
      requestedPaths: ["package.json"],
      riskTier: "read",
    });
    expect(result.decision).toBe("approved");
    expect(result.grantedPaths).toEqual(["package.json"]);
    // Immutable spawn scope untouched (same frozen array, same contents).
    expect(agent.fileScope).toBe(originalScope);
    expect([...agent.fileScope]).toEqual(["src/auth/**"]);
    expect(agent.grantedFileScope).toEqual(["package.json"]);
    // Fresh approval arms the loop continuation guard so a text-only stop
    // right after the grant nudges the subagent back into its task.
    expect(agent.pendingParentApprovalContinuation?.grantedPaths).toEqual(["package.json"]);
    expect(agent.pendingParentApprovalContinuation?.nudgesLeft).toBeGreaterThan(0);
    expect(validateWithGrants(agent, readCall("package.json")).allowed).toBe(true);
    expect(validateWithGrants(agent, readCall("tsconfig.json")).allowed).toBe(false);
    expect(validateWithGrants(agent, readCall("src/auth/login.ts")).allowed).toBe(true);
  });

  it("partial approval opens only the approved subset", async () => {
    const agent = mockSubagent({
      onParentApprovalRequest: async () => ({
        decision: "approved" as const,
        grantedPaths: ["package.json"],
      }),
    });
    const result = await handleParentApprovalRequest(agent, {
      reason: "verify build config",
      requestedPaths: ["package.json", "tsconfig.json"],
      riskTier: "read",
    });
    expect(result.decision).toBe("approved");
    expect(result.grantedPaths).toEqual(["package.json"]);
    expect(validateWithGrants(agent, readCall("tsconfig.json")).allowed).toBe(false);
  });

  it("parent cannot grant items that were never (validly) requested", async () => {
    const agent = mockSubagent({
      onParentApprovalRequest: async () => ({
        decision: "approved" as const,
        grantedPaths: ["package.json", "src/other/secret.ts", ".env"],
      }),
    });
    const result = await handleParentApprovalRequest(agent, {
      reason: "verify build config",
      requestedPaths: ["package.json"],
      riskTier: "read",
    });
    expect(result.decision).toBe("approved");
    expect(result.grantedPaths).toEqual(["package.json"]);
    expect(agent.grantedFileScope).toEqual(["package.json"]);
  });

  it("sensitive and outside-workspace requests are denied without asking the parent; valid remainder proceeds", async () => {
    const callback = vi.fn(async (req: ParentApprovalRequest) => ({
      decision: "approved" as const,
      grantedPaths: req.requestedPaths,
    }));
    const agent = mockSubagent({ onParentApprovalRequest: callback });

    const onlyBad = await handleParentApprovalRequest(agent, {
      reason: "read secrets please",
      requestedPaths: [".env"],
      riskTier: "read",
    });
    expect(onlyBad.decision).toBe("denied");
    expect(callback).not.toHaveBeenCalled();

    const mixed = await handleParentApprovalRequest(agent, {
      reason: "verify build config",
      requestedPaths: [".env", "../outside.txt", "package.json"],
      riskTier: "read",
    });
    expect(mixed.decision).toBe("approved");
    expect(mixed.grantedPaths).toEqual(["package.json"]);
    expect(callback).toHaveBeenCalledTimes(1);
    const asked = callback.mock.calls[0][0] as ParentApprovalRequest;
    expect(asked.requestedPaths).toEqual(["package.json"]);
    expect(validateWithGrants(agent, readCall(".env")).allowed).toBe(false);
  });

  it("root-recursive wildcards are stripped before asking", async () => {
    const agent = mockSubagent({ onParentApprovalRequest: approveAll });
    const result = await handleParentApprovalRequest(agent, {
      reason: "read everything",
      requestedPaths: ["**"],
      riskTier: "read",
    });
    expect(result.decision).toBe("denied");
    expect(result.message).toContain("root-recursive");
  });

  it("honest-tier guard strips mismatched tools and never-grantable tools", async () => {
    const agent = mockSubagent({ onParentApprovalRequest: approveAll });
    const result = await handleParentApprovalRequest(agent, {
      reason: "inspect only",
      requestedPaths: ["package.json"],
      requestedTools: ["run_command", "write_to_file", "invoke_subagent", "request_parent_approval"],
      riskTier: "read",
    });
    // run_command (shell) and write_to_file (modifying) are stripped under a
    // "read" declaration; orchestration/self tools are never grantable. The
    // path grant still proceeds on its own.
    expect(result.decision).toBe("approved");
    expect(result.grantedTools).toEqual([]);
    expect(result.grantedPaths).toEqual(["package.json"]);
    expect(agent.grantedTools).toEqual([]);
  });

  it("rate limit: 3 forwarded requests pass, the 4th is denied without asking", async () => {
    const callback = vi.fn(async (req: ParentApprovalRequest) => ({
      decision: "approved" as const,
      grantedPaths: req.requestedPaths,
    }));
    const agent = mockSubagent({ onParentApprovalRequest: callback });
    for (const p of ["package.json", "tsconfig.json", "src/auth/login.ts"]) {
      const r = await handleParentApprovalRequest(agent, {
        reason: `need ${p}`,
        requestedPaths: [p],
        riskTier: "read",
      });
      expect(r.decision).toBe("approved");
    }
    const fourth = await handleParentApprovalRequest(agent, {
      reason: "need one more",
      requestedPaths: ["README.md"],
      riskTier: "read",
    });
    expect(fourth.decision).toBe("denied");
    expect(fourth.message).toContain("rate limit");
    expect(callback).toHaveBeenCalledTimes(3);
  });

  it("identical requests are deduped: parent asked once, no extra rate-limit cost", async () => {
    const callback = vi.fn(async (req: ParentApprovalRequest) => ({
      decision: "approved" as const,
      grantedPaths: req.requestedPaths,
    }));
    const agent = mockSubagent({ onParentApprovalRequest: callback });
    const args = { reason: "need it", requestedPaths: ["package.json"], riskTier: "read" };
    const first = await handleParentApprovalRequest(agent, args);
    const second = await handleParentApprovalRequest(agent, args);
    expect(first.decision).toBe("approved");
    expect(second.decision).toBe("approved");
    expect(second.message).toContain("deduplicated");
    expect(callback).toHaveBeenCalledTimes(1);
    expect(agent.parentApprovalRequestCount).toBe(1);
  });

  it("shell grants: pattern-matched commands pass, others and -enc/$() stay rejected", async () => {
    const agent = mockSubagent({ onParentApprovalRequest: approveAll });
    const result = await handleParentApprovalRequest(agent, {
      reason: "inventory GPU and tracked files",
      requestedPaths: ["package.json"],
      requestedTools: ["run_command"],
      requestedShellPatterns: ["git ls-files", "nvidia-smi --query-gpu"],
      riskTier: "shell",
    });
    expect(result.decision).toBe("approved");
    expect(result.grantedShellPatterns).toEqual(["git ls-files", "nvidia-smi --query-gpu"]);
    expect(agent.grantedTools).toEqual(["run_command"]);

    const shellCall = (command: string) => ({
      id: `shell-${command}`,
      name: "run_command",
      args: { command },
    });
    expect(validateWithGrants(agent, shellCall("git ls-files")).allowed).toBe(true);
    expect(validateWithGrants(agent, shellCall("git ls-files --others")).allowed).toBe(true);
    expect(validateWithGrants(agent, shellCall("nvidia-smi --query-gpu=name")).allowed).toBe(true);
    // Outside the granted patterns: still rejected even though paths are inert.
    expect(validateWithGrants(agent, shellCall("git status")).allowed).toBe(false);
    expect(validateWithGrants(agent, shellCall("rm -rf src/auth")).allowed).toBe(false);
  });

  it("a granted -enc or substitution pattern cannot bypass validateShellCommandString", async () => {
    // Hostile/buggy parent approves everything it was asked for; the child
    // pre-filter strips metacharacter patterns, and execution-time string
    // validation rejects them regardless.
    const agent = mockSubagent({ onParentApprovalRequest: approveAll });
    const result = await handleParentApprovalRequest(agent, {
      reason: "run encoded probe",
      requestedTools: ["run_command"],
      requestedShellPatterns: ["powershell -EncodedCommand aW52b2tl", "echo $(whoami)"],
      riskTier: "shell",
    });
    // The tool grant itself is legitimate; both patterns are stripped, so no
    // encoded/substitution command can ever ride on this approval.
    expect(result.decision).toBe("approved");
    expect(result.grantedTools).toEqual(["run_command"]);
    expect(result.grantedShellPatterns).toEqual([]);
    expect(agent.grantedShellPatterns).toEqual([]);

    const hostile = mockSubagent({
      grantedShellPatterns: ["powershell -EncodedCommand aW52b2tl"],
    });
    const encCheck = validateWithGrants(hostile, {
      id: "enc-1",
      name: "run_command",
      args: { command: "powershell -EncodedCommand aW52b2tl" },
    });
    expect(encCheck.allowed).toBe(false);
    expect(encCheck.reason).toMatch(/Encoded shell commands/);
  });
});

describe("createParentApprovalHandler (parent side)", () => {
  const baseRequest: ParentApprovalRequest = {
    requestId: "par_test",
    subagentId: "sub-1",
    agentId: "sub-1",
    typeName: "coder",
    delegationDepth: 1,
    teamId: "t-team",
    taskId: "t1",
    reason: "edit shared module",
    requestedPaths: ["src/shared/util.ts", "src/mine/util.ts"],
    requestedTools: [],
    requestedShellPatterns: [],
    riskTier: "write",
    workspaceRoot: ws,
  };

  it("teamScopeLock: write paths conflicting with another task are removed before asking", async () => {
    const handler = createParentApprovalHandler({
      parentAgent: { onQuestion: vi.fn(async () => PARENT_APPROVAL_OPTION_APPROVE_ALL) },
      subagentId: "sub-1",
      role: "coder",
      typeName: "coder",
      teamId: "t-team",
      taskId: "t1",
      resolveTeamOccupiedScopes: () => [{ taskId: "t2", scope: ["src/shared/**"] }],
    });
    const decision = await handler(baseRequest);
    expect(decision.decision).toBe("approved");
    expect(decision.grantedPaths).toEqual(["src/mine/util.ts"]);
    expect(decision.reason).toContain("teamScopeLock");
  });

  it("user prompt subset choice maps to a partial grant", async () => {
    const handler = createParentApprovalHandler({
      parentAgent: { onQuestion: vi.fn(async () => PARENT_APPROVAL_OPTION_PATHS_ONLY) },
      subagentId: "sub-1",
      role: "researcher",
      typeName: "researcher",
    });
    const decision = await handler({
      ...baseRequest,
      requestedTools: ["run_command"],
      requestedShellPatterns: ["git ls-files"],
      riskTier: "shell",
    });
    expect(decision.decision).toBe("approved");
    expect(decision.grantedPaths).toEqual(baseRequest.requestedPaths);
    expect(decision.grantedTools).toEqual([]);
    expect(decision.grantedShellPatterns).toEqual([]);
  });

  it("master fallback is deny-first: helper failure mode (options[0]) denies", async () => {
    const handler = createParentApprovalHandler({
      parentAgent: {
        onQuestion: vi.fn(async () => {
          throw new Error("no UI");
        }),
        // Mirrors answerQuestionAsMaster: on internal failure it returns options[0].
        answerQuestionAsMaster: vi.fn(async (_q: string, options: string[]) => options[0]),
      },
      subagentId: "sub-1",
      role: "researcher",
      typeName: "researcher",
    });
    const decision = await handler({ ...baseRequest, riskTier: "read" });
    expect(decision.decision).toBe("denied");
    expect(decision.grantedPaths ?? []).toEqual([]);
  });

  it("no decider available denies", async () => {
    const handler = createParentApprovalHandler({
      parentAgent: null,
      subagentId: "sub-1",
      role: "researcher",
      typeName: "researcher",
    });
    const decision = await handler(baseRequest);
    expect(decision.decision).toBe("denied");
  });

  it("main Full YOLO: auto-approves without prompting (human decider untouched)", async () => {
    setFullYoloMode(true);
    try {
      const onQuestion = vi.fn(async () => PARENT_APPROVAL_OPTION_DENY);
      const handler = createParentApprovalHandler({
        parentAgent: { onQuestion },
        subagentId: "sub-1",
        role: "coder",
        typeName: "coder",
        teamId: "t-team",
        taskId: "t1",
      });
      const decision = await handler(baseRequest);
      expect(decision.decision).toBe("approved");
      expect(decision.grantedPaths).toEqual(baseRequest.requestedPaths);
      expect(decision.reason).toContain("Full YOLO");
      expect(onQuestion).not.toHaveBeenCalled();
    } finally {
      restoreYoloOff();
    }
  });

  it("main Full YOLO: teamScopeLock removals still win over auto-approve", async () => {
    setFullYoloMode(true);
    try {
      const onQuestion = vi.fn(async () => PARENT_APPROVAL_OPTION_DENY);
      const handler = createParentApprovalHandler({
        parentAgent: { onQuestion },
        subagentId: "sub-1",
        role: "coder",
        typeName: "coder",
        teamId: "t-team",
        taskId: "t1",
        resolveTeamOccupiedScopes: () => [{ taskId: "t2", scope: ["src/shared/**"] }],
      });
      const decision = await handler(baseRequest);
      expect(decision.decision).toBe("approved");
      expect(decision.grantedPaths).toEqual(["src/mine/util.ts"]);
      expect(onQuestion).not.toHaveBeenCalled();
    } finally {
      restoreYoloOff();
    }
  });

  it("parent with disableAmbientYoloMode never auto-approves under Full YOLO (asks human)", async () => {
    setFullYoloMode(true);
    try {
      const onQuestion = vi.fn(async () => PARENT_APPROVAL_OPTION_DENY);
      const handler = createParentApprovalHandler({
        parentAgent: { onQuestion, disableAmbientYoloMode: true },
        subagentId: "sub-1",
        role: "coder",
        typeName: "coder",
      });
      const decision = await handler(baseRequest);
      expect(decision.decision).toBe("denied");
      expect(onQuestion).toHaveBeenCalledTimes(1);
    } finally {
      restoreYoloOff();
    }
  });

  it("main Scoped YOLO: paths-only request auto-approved without prompting", async () => {
    setYoloMode(true);
    try {
      const onQuestion = vi.fn(async () => PARENT_APPROVAL_OPTION_DENY);
      const handler = createParentApprovalHandler({
        parentAgent: { onQuestion },
        subagentId: "sub-1",
        role: "coder",
        typeName: "coder",
        teamId: "t-team",
        taskId: "t1",
      });
      const decision = await handler(baseRequest);
      expect(decision.decision).toBe("approved");
      expect(decision.grantedPaths).toEqual(baseRequest.requestedPaths);
      expect(decision.reason).toContain("Scoped YOLO");
      expect(onQuestion).not.toHaveBeenCalled();
    } finally {
      restoreYoloOff();
    }
  });

  it("main Scoped YOLO: shell request still asks the human", async () => {
    setYoloMode(true);
    try {
      const onQuestion = vi.fn(async () => PARENT_APPROVAL_OPTION_DENY);
      const handler = createParentApprovalHandler({
        parentAgent: { onQuestion },
        subagentId: "sub-1",
        role: "coder",
        typeName: "coder",
        teamId: "t-team",
        taskId: "t1",
      });
      const decision = await handler({ ...baseRequest, requestedShellPatterns: ["git status"], riskTier: "shell" });
      expect(decision.decision).toBe("denied");
      expect(onQuestion).toHaveBeenCalledTimes(1);
    } finally {
      restoreYoloOff();
    }
  });
});

describe("ToolExecutor integration: incident scenario w6m4oea/4f5c98j", () => {
  function makeResearcher(onParentApprovalRequest?: any) {
    const agent: any = new Agent(
      vi.fn(),
      vi.fn(async () => true),
      vi.fn(async () => PARENT_APPROVAL_OPTION_DENY),
      "test prompt",
      [readTool, requestParentApprovalTool],
      ws
    );
    agent.tier = "subagent";
    agent.delegationDepth = 1;
    agent.subagentType = "researcher";
    agent.agentId = "sub-integration";
    agent.fileScope = Object.freeze(["src/auth/**"]);
    agent.disableAmbientYoloMode = true;
    if (onParentApprovalRequest) agent.onParentApprovalRequest = onParentApprovalRequest;
    return agent;
  }

  const run = (agent: any, calls: any[]) =>
    ToolExecutor.executeTools(agent, calls, [], [], false, "system prompt");

  it("blocked read carries a structured hint; approve via parent; retry succeeds without scope mutation", async () => {
    const agent = makeResearcher(approveAll);

    const blocked = await run(agent, [readCall("package.json")]);
    expect(blocked[0].isError).toBe(true);
    expect(blocked[0].result).toContain("Access denied by delegated fileScope");
    expect(blocked[0].result).toContain("request_parent_approval");
    expect(blocked[0].result).toContain("par_");

    const approval = await run(agent, [
      {
        id: "req-1",
        name: "request_parent_approval",
        args: {
          reason: "verify build config (package.json) for CPU analysis",
          requestedPaths: ["package.json"],
          riskTier: "read",
        },
      },
    ]);
    const decision = JSON.parse(String(approval[0].result));
    expect(decision.decision).toBe("approved");
    expect(decision.grantedPaths).toEqual(["package.json"]);
    expect([...agent.fileScope]).toEqual(["src/auth/**"]);

    const retried = await run(agent, [readCall("package.json")]);
    expect(retried[0].isError).not.toBe(true);
    expect(String(retried[0].result)).toContain("incident-fixture");
  });

  it("parent deny keeps the read blocked", async () => {
    const agent = makeResearcher(async () => ({ decision: "denied" as const, reason: "out of task scope" }));
    const approval = await run(agent, [
      {
        id: "req-deny",
        name: "request_parent_approval",
        args: { reason: "verify build config", requestedPaths: ["package.json"], riskTier: "read" },
      },
    ]);
    const decision = JSON.parse(String(approval[0].result));
    expect(decision.decision).toBe("denied");
    const retried = await run(agent, [readCall("package.json")]);
    expect(retried[0].isError).toBe(true);
    expect(String(retried[0].result)).toContain("Access denied by delegated fileScope");
  });

  it("unanswered parent request times out and the read stays blocked", async () => {
    const agent = makeResearcher(() => new Promise(() => {}));
    agent.parentApprovalTimeoutMs = 30;
    const approval = await run(agent, [
      {
        id: "req-timeout",
        name: "request_parent_approval",
        args: { reason: "verify build config", requestedPaths: ["package.json"], riskTier: "read" },
      },
    ]);
    const decision = JSON.parse(String(approval[0].result));
    expect(decision.decision).toBe("timeout");
    const retried = await run(agent, [readCall("package.json")]);
    expect(retried[0].isError).toBe(true);
  });

  it("granted run_command joins the authorized catalog mid-session and runs only the granted pattern", async () => {
    const agent = makeResearcher(approveAll);

    const before = await agent.getActiveTools();
    expect(before.some((t: any) => t.name === "run_command")).toBe(false);

    const approval = await run(agent, [
      {
        id: "req-shell",
        name: "request_parent_approval",
        args: {
          reason: "list tracked files for disk analysis",
          requestedTools: ["run_command"],
          requestedShellPatterns: ["git ls-files"],
          riskTier: "shell",
        },
      },
    ]);
    const decision = JSON.parse(String(approval[0].result));
    expect(decision.decision).toBe("approved");
    expect(decision.grantedTools).toEqual(["run_command"]);

    const after = await agent.getActiveTools();
    expect(after.some((t: any) => t.name === "run_command")).toBe(true);

    const ran = await run(agent, [
      { id: "shell-1", name: "run_command", args: { command: "git ls-files" } },
    ]);
    expect(String(ran[0].result)).not.toContain("not available for this agent");
    expect(String(ran[0].result)).not.toContain("Access denied by delegated fileScope");

    const outsidePattern = await run(agent, [
      { id: "shell-2", name: "run_command", args: { command: "git status" } },
    ]);
    expect(outsidePattern[0].isError).toBe(true);
    expect(String(outsidePattern[0].result)).toContain("does not match any parent-granted shell pattern");
  });

  it("tool visibility: main agent and callback-less subagent never see request_parent_approval", async () => {
    const mainAgent: any = new Agent(
      vi.fn(),
      vi.fn(async () => true),
      vi.fn(async () => ""),
      "prompt",
      [readTool, requestParentApprovalTool],
      ws
    );
    mainAgent.tier = "single";
    mainAgent.delegationDepth = 0;
    const mainTools = await mainAgent.getActiveTools();
    expect(mainTools.some((t: any) => t.name === "request_parent_approval")).toBe(false);

    const headless = makeResearcher(undefined);
    const headlessTools = await headless.getActiveTools();
    expect(headlessTools.some((t: any) => t.name === "request_parent_approval")).toBe(false);

    const connected = makeResearcher(approveAll);
    const connectedTools = await connected.getActiveTools();
    expect(connectedTools.some((t: any) => t.name === "request_parent_approval")).toBe(true);
  });
});

describe("parent approval continuation guard (loop keeps the granted subagent working)", () => {
  const contHome = path.join(os.tmpdir(), `superagent-parent-approval-cont-${process.pid}`);
  let streamTextSpy: any;

  function mockTextStream(text: string) {
    return {
      fullStream: (async function* () {
        yield { type: "text-delta", textDelta: text };
      })(),
      usage: Promise.resolve({ promptTokens: 10, completionTokens: 10 }),
    } as any;
  }

  function mockToolCallStream(toolName: string, args: Record<string, unknown>) {
    return {
      fullStream: (async function* () {
        yield { type: "tool-call", toolCallId: "call-cont-1", toolName, args };
      })(),
      usage: Promise.resolve({ promptTokens: 10, completionTokens: 10 }),
    } as any;
  }

  beforeEach(() => {
    vi.spyOn(os, "homedir").mockReturnValue(contHome);
    vi.spyOn(configModule, "getConfig").mockReturnValue({
      provider: "openai",
      model: "gpt-4",
      apiKey: "fake-key",
      disableStreaming: false,
      workingDirectory: ws,
      systemPrompt: "Base Agent Prompt Content",
    } as any);
    streamTextSpy = vi.spyOn(aiModule, "streamText");
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(contHome, { recursive: true, force: true });
  });

  async function makeApprovedResearcher() {
    const agent: any = new Agent(
      vi.fn(),
      vi.fn(async () => true),
      vi.fn(async () => ""),
      "test prompt",
      [readTool, requestParentApprovalTool],
      ws
    );
    agent.tier = "subagent";
    agent.delegationDepth = 1;
    agent.subagentType = "researcher";
    agent.agentId = "sub-cont";
    agent.fileScope = Object.freeze(["src/auth/**"]);
    agent.disableAmbientYoloMode = true;
    agent.onParentApprovalRequest = async (req: ParentApprovalRequest) => ({
      decision: "approved" as const,
      grantedPaths: req.requestedPaths,
      grantedTools: req.requestedTools,
      grantedShellPatterns: req.requestedShellPatterns,
    });
    agent.conversation.addUserMessage("Verify the build configuration and report your findings");
    const approval = await handleParentApprovalRequest(agent, {
      reason: "verify build config",
      requestedPaths: ["package.json"],
      riskTier: "read",
    });
    expect(approval.decision).toBe("approved");
    return agent;
  }

  it("text-only stop right after approval is nudged back into the task (bounded)", async () => {
    const agent = await makeApprovedResearcher();
    expect(agent.pendingParentApprovalContinuation?.grantedPaths).toEqual(["package.json"]);
    const budget = agent.pendingParentApprovalContinuation.nudgesLeft;
    expect(budget).toBeGreaterThan(0);

    // The model tries to end its turn with a blocked-style report instead of
    // using the granted access. Without the guard this breaks the turn and
    // the granted work is stranded.
    // mockImplementation (not mockReturnValue): every iteration needs a fresh
    // single-use stream generator.
    streamTextSpy.mockImplementation(() =>
      mockTextStream("The earlier read was blocked, so I cannot continue with this task.")
    );
    const first = await TurnLoop.processIteration(agent, 1, 50);
    expect(first.shouldBreak).toBe(false);
    expect(agent.pendingParentApprovalContinuation.nudgesLeft).toBe(budget - 1);
    const messages = agent.conversation.getMessages();
    const last = messages[messages.length - 1];
    expect(last.role).toBe("system");
    expect(String(last.content)).toContain("Continue your assigned task NOW");
    expect(String(last.content)).toContain("package.json");

    // Still text-only: nudged again while budget remains, then finally stops.
    let result = first;
    for (let n = 0; n < budget; n++) {
      result = await TurnLoop.processIteration(agent, 2 + n, 50);
    }
    expect(result.shouldBreak).toBe(true);
    agent.dispose();
  });

  it("resuming with a tool call clears the pending continuation", async () => {
    const agent = await makeApprovedResearcher();
    expect(agent.pendingParentApprovalContinuation).not.toBeNull();

    streamTextSpy.mockReturnValue(mockToolCallStream("read", { filePaths: ["package.json"] }));
    const executeSpy = vi
      .spyOn(ToolExecutor, "executeTools")
      .mockResolvedValue([
        { toolCallId: "call-cont-1", name: "read", result: "{\"name\":\"incident-fixture\"}", isError: false } as any,
      ]);

    await TurnLoop.processIteration(agent, 1, 50);
    expect(executeSpy).toHaveBeenCalled();
    expect(agent.pendingParentApprovalContinuation).toBeNull();
    agent.dispose();
  });
});
