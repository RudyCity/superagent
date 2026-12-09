import { describe, expect, it, beforeAll, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import {
  MCP_TOOL_CLASSIFICATION,
  getDefaultSafeTools,
  generateMcpBearerToken,
  createMcpAuditLogger,
  describeUnauthorizedRequest,
  startMcpHttpServer,
  MCP_HTTP_PATH,
  type McpHttpServerHandle,
} from "../src/core/mcp/mcpHttpTransport.js";

import { registerProject, removeProject } from "../src/core/project/projectRegistry.js";
import { grantProjectAccess } from "../src/core/project/projectAccessPolicy.js";
import { setYoloMode } from "../src/core/permissions.js";

describe("mcpHttpTransport", () => {
  it("exposes claimed client labels only through opaque in-memory session snapshots", async () => {
    const token=generateMcpBearerToken();
    const handle=await startMcpHttpServer({port:0,bearerToken:token,allowDangerous:false});
    const url=`http://127.0.0.1:${handle.port}${MCP_HTTP_PATH}`;
    try {
      const res=await fetch(url,{method:"POST",
        headers:{Authorization:"Bearer "+token,"Content-Type":"application/json",
          Accept:"application/json, text/event-stream"},
        body:JSON.stringify({jsonrpc:"2.0",id:1,method:"initialize",
          params:{protocolVersion:"2024-11-05",capabilities:{},
            clientInfo:{name:"Claimed ChatGPT",version:"1"}}}),
      });
      await res.text();
      const sid=res.headers.get("mcp-session-id");
      expect(sid).toBeTruthy();
      const view=handle.getConnectedAgentSessions();
      expect(view).toHaveLength(1);
      expect(view[0]).toMatchObject({claimedClientName:"Claimed ChatGPT",
        authMode:"static-bearer",state:"idle"});
      expect(JSON.stringify(view)).not.toContain(sid!);
      expect(JSON.stringify(view)).not.toContain(token);
      const closed=await fetch(url,{method:"DELETE",
        headers:{Authorization:"Bearer "+token,"mcp-session-id":sid!}});
      expect(closed.status).toBe(200);
      await closed.text();
      expect(handle.getConnectedAgentSessions()).toEqual([]);
    } finally {await handle.close();}
  });

  it("generates 64-char hex bearer tokens", () => {
    const a = generateMcpBearerToken();
    const b = generateMcpBearerToken();
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(b).toMatch(/^[0-9a-f]{64}$/);
    expect(a).not.toBe(b);
  });

  it("describes rejected probes without leaking the credential", () => {
    const req = (authorization?: string) =>
      ({ headers: authorization === undefined ? {} : { authorization } }) as any;
    expect(describeUnauthorizedRequest(req())).toEqual({ authHeader: "absent" });
    expect(describeUnauthorizedRequest(req("Basic abc"))).toEqual({ authHeader: "other" });
    const bearer = describeUnauthorizedRequest(req("bearer secret-token-value"));
    expect(bearer.authHeader).toBe("bearer");
    expect(bearer.credentialHashPrefix).toMatch(/^[a-f0-9]{12}$/);
    expect(JSON.stringify(bearer)).not.toContain("secret-token-value");
  });

  it("classifies exec_command as dangerous and read_file as safe", () => {
    expect(MCP_TOOL_CLASSIFICATION["superagent_exec_command"]).toBe("dangerous");
    expect(MCP_TOOL_CLASSIFICATION["superagent_write_file"]).toBe("dangerous");
    expect(MCP_TOOL_CLASSIFICATION["superagent_read_file"]).toBe("safe");
    expect(MCP_TOOL_CLASSIFICATION["superagent_list_active"]).toBe("safe");
  });

  it("default safe tools contain batch reads and exclude disabled single-file endpoints and dangerous tools", () => {
    const safe = getDefaultSafeTools();
    expect(safe).toContain("superagent_read_files");
    expect(safe).not.toContain("superagent_read_file");
    expect(safe).not.toContain("superagent_exec_command");
    expect(safe).not.toContain("superagent_write_file");
    expect(safe).not.toContain("superagent_write_files");
    expect(safe).toContain("superagent_list_projects");
    expect(safe).toContain("superagent_get_project");
    expect(safe).toContain("superagent_list_workspace_chains");
    expect(safe).not.toContain("superagent_register_project");
    expect(safe).not.toContain("superagent_manage_workspace_chain");
    expect(safe).not.toContain("superagent_cross_workspace_exec");
    expect(safe.length).toBeGreaterThan(10);
  });

  it("audit logger appends request/project context and normalized errors without leaking tokens", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-audit-"));
    const logPath = path.join(dir, "audit.log");
    const log = createMcpAuditLogger(logPath);
    expect(() => log({
      tool: "superagent_read_files",
      args: { projectId: "project-a", token: "secret-token" },
      ok: false,
      error: "Error includes sensitive token=secret-token",
      errorCode: "capability_denied",
      durationMs: 12,
      sessionHash: "session-hash",
      correlationId: "request-correlation",
      principalHash: "principal-hash",
      projectId: "project-a",
      providerKind: "ssh",
      requiredCapability: "read",
      authorizationDecision: "denied",
    })).not.toThrow();
    const lines = fs.readFileSync(logPath, "utf8").trim().split(String.fromCharCode(10));
    expect(lines).toHaveLength(1);
    const entry = JSON.parse(lines[0]);
    expect(entry).toMatchObject({
      tool: "superagent_read_files",
      ok: false,
      error: "capability_denied",
      errorCode: "capability_denied",
      sessionHash: "session-hash",
      correlationId: "request-correlation",
      principalHash: "principal-hash",
      projectId: "project-a",
      providerKind: "ssh",
      requiredCapability: "read",
      authorizationDecision: "denied",
      durationMs: 12,
    });
    expect(entry.ts).toBeDefined();
    expect(JSON.stringify(entry)).not.toContain("secret-token");
  });

  it("rotates the audit JSONL by size, retaining parseable numbered archives", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-audit-rotation-"));
    const logPath = path.join(dir, "audit.log");
    const log = createMcpAuditLogger(logPath, { maxBytes: 420, maxArchives: 20 });
    for (let index = 0; index < 12; index += 1) {
      log({
        tool: "superagent_read_files",
        args: { projectId: `project-${index}`, filePaths: ["src/index.ts"] },
        ok: true,
        correlationId: `correlation-${index}`,
        projectId: `project-${index}`,
        providerKind: "local",
      });
    }
    const logFiles = fs.readdirSync(dir).filter((name) => /^audit\.log(?:\.\d+)?$/.test(name));
    expect(logFiles.length).toBeGreaterThan(1);
    const records = logFiles.flatMap((name) => fs.readFileSync(path.join(dir, name), "utf8").trim().split(String.fromCharCode(10)))
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    expect(records).toHaveLength(12);
    expect(new Set(records.map((record) => record.correlationId)).size).toBe(12);
    for (const name of logFiles) {
      expect(fs.statSync(path.join(dir, name)).size).toBeLessThanOrEqual(420);
    }
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  });

  describe("HTTP auth + allowlist (integration)", () => {
    let handle: McpHttpServerHandle;
    let token: string;
    let auditPath: string;

    beforeAll(async () => {
      token = generateMcpBearerToken();
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-http-"));
      auditPath = path.join(dir, "audit.log");
      handle = await startMcpHttpServer({ port: 0, bearerToken: token, allowDangerous: false, toolExposure: "full", auditLogPath: auditPath });
    }, 30000);

    afterAll(async () => {
      await handle.close();
    });

    let sessionId: string | undefined;
    // MCP servers may answer with SSE (text/event-stream) or plain JSON.
    const parseMcpBody = async (res: Response): Promise<any> => {
      const text = await res.text();
      const ctype = res.headers.get("content-type") || "";
      if (ctype.includes("application/json")) return JSON.parse(text);
      for (const line of text.split("\n")) {
        const t = line.trim();
        if (t.startsWith("data:")) return JSON.parse(t.slice(5).trim());
      }
      throw new Error("no JSON payload in MCP response: " + text.slice(0, 200));
    };
    const post = async (body: unknown, auth?: string) => {
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      };
      if (auth) headers["Authorization"] = `Bearer ${auth}`;
      if (sessionId) headers["mcp-session-id"] = sessionId;
      const res = await fetch(`http://127.0.0.1:${handle.port}${MCP_HTTP_PATH}`, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
      });
      const sid = res.headers.get("mcp-session-id");
      if (sid) sessionId = sid;
      return res;
    };
    const rpc = (id: number, method: string, params: unknown = {}) => ({ jsonrpc: "2.0", id, method, params });
    const initParams = {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "test", version: "1.0" },
    };

    it("rejects requests without a bearer token (401)", async () => {
      const res = await post(rpc(1, "initialize", initParams));
      expect(res.status).toBe(401);
    });

    it("answers an unauthenticated HEAD probe with a bearer challenge and no body", async () => {
      const res = await fetch(`http://127.0.0.1:${handle.port}${MCP_HTTP_PATH}`, {
        method: "HEAD",
      });
      expect(res.status).toBe(401);
      expect(res.headers.get("www-authenticate")).toContain("Bearer");
      expect(await res.text()).toBe("");
      expect(res.headers.get("mcp-session-id")).toBeNull();
    });

    it("answers an authenticated HEAD probe without creating an MCP session", async () => {
      const res = await fetch(`http://127.0.0.1:${handle.port}${MCP_HTTP_PATH}`, {
        method: "HEAD",
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(res.status).toBe(204);
      expect(await res.text()).toBe("");
      expect(res.headers.get("mcp-session-id")).toBeNull();
    });

    it("rejects requests with a wrong bearer token (401)", async () => {
      const res = await post(rpc(1, "ping", {}), "wrong-token");
      expect(res.status).toBe(401);
    });

    it("lists tools independently of chat YOLO; authorization remains grant-gated", async () => {
      const init = await post(rpc(1, "initialize", initParams), token);
      expect(init.status).toBe(200);
      const initJson: any = await parseMcpBody(init);
      expect(initJson.result?.serverInfo?.name).toBe("superagent-mcp-server");
      // One conversation descriptor, advertised under MCP's additive namespace.
      const conversation = initJson.result?.capabilities?.experimental?.superagentConversation;
      expect(conversation?.version).toBe(1);
      expect(conversation?.delivery).toBe("sse");
      expect(conversation?.turnStates).toEqual(expect.arrayContaining(["queued", "cancelled"]));
      expect(conversation?.events).not.toContain("text_delta");
      await post({ jsonrpc: "2.0", method: "notifications/initialized" }, token);
      const list = await post(rpc(2, "tools/list"), token);
      expect(list.status).toBe(200);
      const listJson: any = await parseMcpBody(list);
      const names: string[] = (listJson.result?.tools || []).map((t: any) => t.name);
      expect(names).toContain("superagent_read_files");
      expect(names).not.toContain("superagent_read_file");
      expect(names).toContain("superagent_exec_command");
      expect(names).not.toContain("superagent_write_file");
      expect(names).toContain("superagent_write_files");
    });

    it("blocks unapproved dangerous tool calls even when they are discoverable", async () => {
      const call = await post(rpc(3, "tools/call", {
        name: "superagent_exec_command",
        arguments: { command: "echo hacked" },
      }), token);
      expect(call.status).toBe(200);
      const body: any = await parseMcpBody(call);
      expect(body.error).toBeDefined();
    });

    it("writes audit log entries", async () => {
      const content = fs.readFileSync(auditPath, "utf8").trim();
      expect(content.length).toBeGreaterThan(0);
      const lines = content.split("\n").map((l) => JSON.parse(l));
      const blocked = lines.find((e) => e.tool === "superagent_exec_command");
      expect(blocked).toBeDefined();
      expect(blocked.ok).toBe(false);
    });
  });

  describe("dangerous mode lists all tools", () => {
    let handle: McpHttpServerHandle;
    let token: string;

    beforeAll(async () => {
      setYoloMode(true);
      token = generateMcpBearerToken();
      handle = await startMcpHttpServer({ port: 0, bearerToken: token, allowDangerous: true, toolExposure: "full" });
    }, 30000);

    afterAll(async () => {
      await handle.close();
      setYoloMode(false);
    });

    it("includes exec_command when opted in", async () => {
      const baseHeaders: Record<string, string> = {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${token}`,
      };
      const url = `http://127.0.0.1:${handle.port}${MCP_HTTP_PATH}`;
      const initRes = await fetch(url, { method: "POST", headers: baseHeaders,
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize",
          params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "t", version: "1" } } }) });
      const sid = initRes.headers.get("mcp-session-id");
      const headers = sid ? { ...baseHeaders, "mcp-session-id": sid } : baseHeaders;
      const list = await fetch(url, {
        method: "POST", headers,
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
      });
      const text = await list.text();
      let body: any;
      const ctype = list.headers.get("content-type") || "";
      if (ctype.includes("application/json")) body = JSON.parse(text);
      else {
        for (const line of text.split("\n")) {
          const t = line.trim();
          if (t.startsWith("data:")) { body = JSON.parse(t.slice(5).trim()); break; }
        }
      }
      const names: string[] = (body?.result?.tools || []).map((t: any) => t.name);
      expect(names).toContain("superagent_exec_command");
      expect(names).toContain("superagent_read_files");
      expect(names).toContain("superagent_write_files");
      expect(names).not.toContain("superagent_read_file");
      expect(names).not.toContain("superagent_write_file");
    });
  });
});

describe("per-session transport isolation", () => {
  let handle: McpHttpServerHandle;
  let token: string;
  const url = () => `http://127.0.0.1:${handle.port}${MCP_HTTP_PATH}`;
  const parseSessionResponse = async (res: Response): Promise<any> => {
    const body = await res.text();
    const contentType = res.headers.get("content-type") || "";
    if (contentType.includes("application/json")) return JSON.parse(body);
    for (const line of body.split(String.fromCharCode(10))) {
      const trimmed = line.trim();
      if (trimmed.startsWith("data:")) return JSON.parse(trimmed.slice(5).trim());
    }
    throw new Error("no JSON payload in MCP response: " + body.slice(0, 200));
  };

  const baseHeaders = (auth: string): Record<string, string> => ({
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    Authorization: `Bearer ${auth}`,
  });

  const initialize = async (auth: string): Promise<{ status: number; sessionId: string | null }> => {
    const res = await fetch(url(), {
      method: "POST",
      headers: baseHeaders(auth),
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "t", version: "1" } },
      }),
    });
    await res.text().catch(() => {});
    return { status: res.status, sessionId: res.headers.get("mcp-session-id") };
  };

  beforeAll(async () => {
    token = generateMcpBearerToken();
    handle = await startMcpHttpServer({ port: 0, bearerToken: token, allowDangerous: false });
  }, 30000);

  afterAll(async () => {
    await handle.close();
  });

  it("creates two simultaneous sessions with distinct IDs", async () => {
    const a = await initialize(token);
    const b = await initialize(token);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect(a.sessionId).toBeTruthy();
    expect(b.sessionId).toBeTruthy();
    expect(a.sessionId).not.toBe(b.sessionId);
  });

  it("rejects a different credential trying to reuse an initialized session ID", async () => {
    const initialized = await initialize(token);
    expect(initialized.status).toBe(200);
    expect(initialized.sessionId).toBeTruthy();

    const mismatched = await fetch(url(), {
      method: "POST",
      headers: { ...baseHeaders(generateMcpBearerToken()), "mcp-session-id": initialized.sessionId as string },
      body: JSON.stringify({ jsonrpc: "2.0", id: 22, method: "tools/list", params: {} }),
    });
    expect(mismatched.status).toBe(401);
    await mismatched.text();

    const originalCredential = await fetch(url(), {
      method: "POST",
      headers: { ...baseHeaders(token), "mcp-session-id": initialized.sessionId as string },
      body: JSON.stringify({ jsonrpc: "2.0", id: 23, method: "tools/list", params: {} }),
    });
    expect(originalCredential.status).toBe(200);
    await originalCredential.text();
  });

  it("rejects requests with an unknown session ID", async () => {
    const res = await fetch(url(), {
      method: "POST",
      headers: { ...baseHeaders(token), "mcp-session-id": "does-not-exist" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
    });
    expect(res.status).toBe(404);
    await res.text();
  });

  it("rejects non-initialize requests without a session ID", async () => {
    const res = await fetch(url(), { method: "GET", headers: baseHeaders(token) });
    expect(res.status).toBe(400);
    await res.text();
  });

  it("persists workspace switches for one initialized session without changing another session", async () => {
    const prevConfig = process.env.SUPERAGENT_CONFIG_DIR;
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "mcp-session-workspaces-")));
    const configDir = path.join(root, "config");
    const projectA = path.join(root, "project-a");
    const projectB = path.join(root, "project-b");
    fs.mkdirSync(configDir, { recursive: true });
    fs.mkdirSync(projectA, { recursive: true });
    fs.mkdirSync(projectB, { recursive: true });
    process.env.SUPERAGENT_CONFIG_DIR = configDir;
    setYoloMode(true);
    const testHandle = await startMcpHttpServer({ port: 0, bearerToken: token, allowDangerous: true });
    const testUrl = `http://127.0.0.1:${testHandle.port}${MCP_HTTP_PATH}`;
    const projectIdDefault = `session-cwd-${process.pid}-${Date.now()}`;
    const projectIdA = `session-a-${process.pid}-${Date.now()}`;
    const projectIdB = `session-b-${process.pid}-${Date.now()}`;
    registerProject({ id: projectIdDefault, name: "Session CWD", type: "local", root: process.cwd() });
    registerProject({ id: projectIdA, name: "Session Workspace A", type: "local", root: projectA });
    registerProject({ id: projectIdB, name: "Session Workspace B", type: "local", root: projectB });
    const bearerIdentity = { mode: "static-bearer" as const, subject: "bearer",
      credentialHash: crypto.createHash("sha256").update(token).digest("hex") };
    grantProjectAccess(bearerIdentity, projectIdDefault, ["read"]);
    grantProjectAccess(bearerIdentity, projectIdA, ["read"]);
    grantProjectAccess(bearerIdentity, projectIdB, ["read"]);

    const initSession = async (): Promise<string> => {
      const res = await fetch(testUrl, {
        method: "POST",
        headers: baseHeaders(token),
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "workspace-test", version: "1" } },
        }),
      });
      await res.text();
      expect(res.status).toBe(200);
      const sessionId = res.headers.get("mcp-session-id");
      expect(sessionId).toBeTruthy();
      return sessionId!;
    };

    const call = async (sessionId: string, id: number, name: string, args: Record<string, unknown> = {}) => {
      const res = await fetch(testUrl, {
        method: "POST",
        headers: { ...baseHeaders(token), "mcp-session-id": sessionId },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id,
          method: "tools/call",
          params: { name, arguments: args },
        }),
      });
      expect(res.status).toBe(200);
      return parseSessionResponse(res);
    };

    const readWorkspace = async (sessionId: string, id: number): Promise<string> => {
      const result: any = await call(sessionId, id, "superagent_get_workspace");
      return result.result.content[0].text;
    };

    try {
      const sessionA = await initSession();
      const sessionB = await initSession();
      const switched: any = await call(sessionA, 2, "superagent_switch_workspace", { workspacePath: projectA });
      expect(switched.result?.content?.[0]?.text).toContain(projectA);
      expect(await readWorkspace(sessionA, 3)).toContain(projectA);
      expect(await readWorkspace(sessionB, 4)).toContain(process.cwd());

      const explicitOnly: any = await call(sessionA, 5, "superagent_get_workspace", { workspace: projectB });
      expect(explicitOnly.result?.content?.[0]?.text).toContain(projectB);
      expect(await readWorkspace(sessionA, 6)).toContain(projectA);

      const [concurrentA, concurrentB] = await Promise.all([
        readWorkspace(sessionA, 7),
        readWorkspace(sessionB, 8),
      ]);
      expect(concurrentA).toContain(projectA);
      expect(concurrentA).not.toContain(projectB);
      expect(concurrentB).toContain(process.cwd());
      expect(concurrentB).not.toContain(projectA);
    } finally {
      removeProject(projectIdDefault);
      removeProject(projectIdA);
      removeProject(projectIdB);
      await testHandle.close();
      if (prevConfig === undefined) delete process.env.SUPERAGENT_CONFIG_DIR;
      else process.env.SUPERAGENT_CONFIG_DIR = prevConfig;
      fs.rmSync(root, { recursive: true, force: true });
      setYoloMode(false);
    }
  });

  it("never carries one session's workspace switch into a later session or stateless call", async () => {
    const prevConfig = process.env.SUPERAGENT_CONFIG_DIR;
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "mcp-workspace-leak-")));
    const configDir = path.join(root, "config");
    const projectA = path.join(root, "project-a");
    fs.mkdirSync(configDir, { recursive: true });
    fs.mkdirSync(projectA, { recursive: true });
    process.env.SUPERAGENT_CONFIG_DIR = configDir;
    setYoloMode(true);
    const testHandle = await startMcpHttpServer({ port: 0, bearerToken: token, allowDangerous: true });
    const testUrl = `http://127.0.0.1:${testHandle.port}${MCP_HTTP_PATH}`;
    const projectIdA = `leak-a-${process.pid}-${Date.now()}`;
    const projectIdDefault = `leak-cwd-${process.pid}-${Date.now()}`;
    registerProject({ id: projectIdDefault, name: "Leak CWD", type: "local", root: process.cwd() });
    registerProject({ id: projectIdA, name: "Leak Workspace A", type: "local", root: projectA });
    const bearerIdentity = { mode: "static-bearer" as const, subject: "bearer",
      credentialHash: crypto.createHash("sha256").update(token).digest("hex") };
    grantProjectAccess(bearerIdentity, projectIdDefault, ["read"]);
    grantProjectAccess(bearerIdentity, projectIdA, ["read"]);

    const initSession = async (): Promise<string> => {
      const res = await fetch(testUrl, {
        method: "POST",
        headers: baseHeaders(token),
        body: JSON.stringify({
          jsonrpc: "2.0", id: 1, method: "initialize",
          params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "leak-test", version: "1" } },
        }),
      });
      await res.text();
      expect(res.status).toBe(200);
      const sessionId = res.headers.get("mcp-session-id");
      expect(sessionId).toBeTruthy();
      return sessionId!;
    };
    const call = async (sessionId: string | null, id: number, name: string, args: Record<string, unknown> = {}) => {
      const res = await fetch(testUrl, {
        method: "POST",
        headers: sessionId ? { ...baseHeaders(token), "mcp-session-id": sessionId } : baseHeaders(token),
        body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }),
      });
      expect(res.status).toBe(200);
      return parseSessionResponse(res);
    };
    const readWorkspace = async (sessionId: string | null, id: number): Promise<string> => {
      const result: any = await call(sessionId, id, "superagent_get_workspace");
      return result.result.content[0].text;
    };

    try {
      const sessionA = await initSession();
      const switched: any = await call(sessionA, 2, "superagent_switch_workspace", { workspacePath: projectA });
      expect(switched.result?.content?.[0]?.text).toContain(projectA);

      // A session created after that switch must start at the process workspace,
      // not inherit the credential's previous switch.
      const sessionB = await initSession();
      expect(await readWorkspace(sessionB, 3)).toContain(process.cwd());
      expect(await readWorkspace(sessionB, 4)).not.toContain(projectA);

      // A stateless call has no session scope, so it resolves its own workspace.
      expect(await readWorkspace(null, 5)).toContain(process.cwd());
      expect(await readWorkspace(null, 6)).not.toContain(projectA);
    } finally {
      removeProject(projectIdA);
      removeProject(projectIdDefault);
      await testHandle.close();
      if (prevConfig === undefined) delete process.env.SUPERAGENT_CONFIG_DIR;
      else process.env.SUPERAGENT_CONFIG_DIR = prevConfig;
      fs.rmSync(root, { recursive: true, force: true });
      setYoloMode(false);
    }
  });

  it("accurately reclaims an initialized session after idle expiration without confusing it with a process", async () => {
    const key=generateMcpBearerToken();
    const handle=await startMcpHttpServer({
      port:0,bearerToken:key,allowDangerous:false,sessionIdleTimeoutMs:50,
      sessionMaxLifetimeMs:10_000,
    });
    const endpoint="http://127.0.0.1:"+handle.port+MCP_HTTP_PATH;
    try {
      const response=await fetch(endpoint,{
        method:"POST",headers:baseHeaders(key),
        body:JSON.stringify({jsonrpc:"2.0",id:1,method:"initialize",
          params:{protocolVersion:"2024-11-05",capabilities:{},
            clientInfo:{name:"idle-regression",version:"1"}}}),
      });
      const session=response.headers.get("mcp-session-id");
      await response.text();
      expect(session).toBeTruthy();
      expect(handle.getSessionStats().activeSessions).toBe(1);
      await new Promise(resolve=>setTimeout(resolve,130));
      expect(handle.getSessionStats()).toMatchObject({
        activeSessions:0,inFlightSessions:0,retiringSessions:0,
        removals:{idle_timeout:1},
      });
      const stale=await fetch(endpoint,{method:"POST",headers:{
        ...baseHeaders(key),"mcp-session-id":session!},
        body:JSON.stringify({jsonrpc:"2.0",id:2,method:"tools/list",params:{}}),
      });
      expect(stale.status).toBe(404);
      await stale.text();
    } finally {
      await handle.close();
    }
  });

  it("supports reconnect with the same session ID and DELETE cleanup", async () => {
    const init = await initialize(token);
    expect(init.sessionId).toBeTruthy();
    const headers = { ...baseHeaders(token), "mcp-session-id": init.sessionId as string };
    const list = await fetch(url(), {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
    });
    expect(list.status).toBe(200);
    await list.text();
    const del = await fetch(url(), { method: "DELETE", headers });
    expect(del.status).toBe(200);
    await del.text();
    const gone = await fetch(url(), {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list", params: {} }),
    });
    expect(gone.status).toBe(404);
    await gone.text();
  });

  it("proactively evicts idle sessions to prevent false 429 when capacity is reached", async () => {
    const customToken = generateMcpBearerToken();
    const server = await startMcpHttpServer({
      port: 0,
      bearerToken: customToken,
      allowDangerous: false,
      maxSessions: 2,
      maxSessionsPerPrincipal: 2,
      sessionMinIdleAgeMs: 20,
    });
    const sUrl = `http://127.0.0.1:${server.port}${MCP_HTTP_PATH}`;
    const init = async () => {
      const res = await fetch(sUrl, {
        method: "POST",
        headers: baseHeaders(customToken),
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "1" } },
        }),
      });
      await res.text();
      return res;
    };

    try {
      const res1 = await init();
      expect(res1.status).toBe(200);
      const sid1 = res1.headers.get("mcp-session-id");
      expect(sid1).toBeTruthy();

      await new Promise((r) => setTimeout(r, 25));

      const res2 = await init();
      expect(res2.status).toBe(200);

      // Even though maxSessionsPerPrincipal is 2, adding a 3rd session should evict sid1 and return 200 instead of 429
      const res3 = await init();
      expect(res3.status).toBe(200);
      const sid3 = res3.headers.get("mcp-session-id");
      expect(sid3).toBeTruthy();

      // sid1 should now be gone (404)
      const listOld = await fetch(sUrl, {
        method: "POST",
        headers: { ...baseHeaders(customToken), "mcp-session-id": sid1! },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
      });
      expect(listOld.status).toBe(404);
      await listOld.text();
    } finally {
      await server.close();
    }
  });
});
