/**
 * tests/mcpTeamHttpRoundtrip.test.ts
 *
 * REAL HTTP coverage for the Team Coordination Layer MCP tools, which were
 * previously only tested in-process (tests/mcpTeamTools.test.ts calls handler
 * functions directly).
 *
 * REAL: every call below is an independent stateless POST (no `initialize`, no
 * `mcp-session-id`) to a real listener bound to 127.0.0.1 on port 0 (OS-picked
 * free port) with the production bearer auth, so mcpHttpTransport takes its
 * stateless branch and builds a fresh MCP server per request. The helper
 * asserts no `mcp-session-id` header is ever returned.
 *
 * IN-PROCESS: the listener dispatches into this process's durable SQLite team
 * store by design; the property under test is that two SEPARATE HTTP requests
 * authenticate as the SAME actor. Test 2 seeds its board through the store so
 * the safe-only case stays read-only. Everything (config dir, project registry,
 * project-access policy, team DB, transport audit log) is redirected to a
 * per-test temp dir via SUPERAGENT_CONFIG_DIR — no real profile is touched.
 *
 * Proves: (1) `superagent_team_status` succeeds over HTTP and returns a board;
 * (2) `team_create` records `createdBy`, a later request reads that same
 * `createdBy`, and a lead-only mutation in yet another request succeeds —
 * impossible if the actor changed; a different credential gets a different
 * `mcp:<hash>` actor; (3) safe-only (`lockSafeTools`) rejects a dangerous team
 * tool while still serving the safe board read, and the same dangerous tool
 * works on an `allowDangerous: true` listener (test 1).
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  MCP_HTTP_PATH,
  generateMcpBearerToken,
  startMcpHttpServer,
  type McpHttpServerHandle,
} from "../src/core/mcp/mcpHttpTransport.js";
import { clearModelConfigCache } from "../src/core/config/jsonConfig.js";
import { grantProjectAccess } from "../src/core/project/projectAccessPolicy.js";
import { registerProject, removeProject } from "../src/core/project/projectRegistry.js";
import { createTeam, listTeams, resetTeamStoreForTests } from "../src/core/team/teamStore.js";

const PROJECT_ID = "mcp-team-http-fixture";
const AUDIT_FILE = "mcp-audit.log";

let configDir: string;
let previousConfigDir: string | undefined;
let handles: McpHttpServerHandle[] = [];

type JsonRpcPayload = {
  id?: number;
  result?: { content?: Array<{ type?: string; text?: string }>; tools?: Array<{ name?: string }> };
  error?: { code?: number; message?: string };
};
type AuditEntry = { tool?: string; sessionHash?: string; ok?: boolean };

function sha256Hex(value: string): string {
  return crypto.createHash("sha256").update(value, "utf8").digest("hex");
}

/** The transport's static-bearer identity for a bearer credential. */
function bearerIdentity(token: string) {
  return { mode: "static-bearer" as const, subject: "bearer", credentialHash: sha256Hex(token) };
}

const auditPath = () => path.join(configDir, AUDIT_FILE);

function readAuditEntries(): AuditEntry[] {
  const file = auditPath();
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, "utf8").split("\n").filter((line) => line.trim())
    .flatMap((line) => {
      try { return [JSON.parse(line) as AuditEntry]; } catch { return []; }
    });
}

/** Starts a real loopback listener and records it for teardown. */
async function startTestServer(
  token: string,
  options: { allowDangerous: boolean; lockSafeTools?: boolean },
): Promise<McpHttpServerHandle> {
  const handle = await startMcpHttpServer({
    port: 0,
    bearerToken: token,
    allowDangerous: options.allowDangerous,
    ...(options.lockSafeTools === undefined ? {} : { lockSafeTools: options.lockSafeTools }),
    toolExposure: "full",
    // Never write the transport audit log into the operator's real profile.
    auditLogPath: auditPath(),
  });
  handles.push(handle);
  return handle;
}

/** One raw JSON-RPC POST — exactly what a remote MCP client sends. */
async function postRpc(
  handle: McpHttpServerHandle, token: string, id: number, method: string, params: unknown,
): Promise<{ payload: JsonRpcPayload; sessionHeader: string | null }> {
  const response = await fetch(`http://127.0.0.1:${handle.port}${MCP_HTTP_PATH}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
  expect(response.status).toBe(200);
  const contentType = response.headers.get("content-type");
  const body = await response.text();
  // The SDK answers a stateless POST either as JSON or as one SSE `data:` frame.
  const dataLine = contentType?.includes("application/json")
    ? body
    : body.split("\n").find((line) => line.trim().startsWith("data:"));
  if (!dataLine) throw new Error(`Unexpected MCP HTTP response: ${body.slice(0, 200)}`);
  const payload = JSON.parse(dataLine.trim().replace(/^data:\s*/, "")) as JsonRpcPayload;
  expect(payload.id).toBe(id);
  return { payload, sessionHeader: response.headers.get("mcp-session-id") };
}

async function callTool(
  handle: McpHttpServerHandle, token: string, id: number, name: string,
  args: Record<string, unknown>,
): Promise<{ payload: JsonRpcPayload; text: string; json: any }> {
  const { payload, sessionHeader } = await postRpc(handle, token, id, "tools/call", { name, arguments: args });
  // Stateless: no MCP session may be opened (fresh server per POST).
  expect(sessionHeader, "stateless tools/call must not open an MCP session").toBeNull();
  const text = (payload.result?.content ?? []).find((part) => part.type === "text")?.text ?? "";
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { payload, text, json };
}

beforeEach(() => {
  previousConfigDir = process.env.SUPERAGENT_CONFIG_DIR;
  configDir = fs.mkdtempSync(path.join(os.tmpdir(), "sa-team-mcp-http-"));
  process.env.SUPERAGENT_CONFIG_DIR = configDir;
  clearModelConfigCache();
  resetTeamStoreForTests();
  // The HTTP session workspace is process.cwd(); registering it lets the
  // dangerous team tools pass the Execute-grant project gate.
  registerProject({ id: PROJECT_ID, name: "Team MCP HTTP fixture", type: "local", root: process.cwd() });
});

afterEach(async () => {
  for (const handle of handles) {
    try {
      await handle.close();
    } catch {
      /* listener already closed */
    }
  }
  handles = [];
  resetTeamStoreForTests();
  try {
    removeProject(PROJECT_ID);
  } catch {
    /* registry already empty */
  }
  clearModelConfigCache();
  if (previousConfigDir === undefined) delete process.env.SUPERAGENT_CONFIG_DIR;
  else process.env.SUPERAGENT_CONFIG_DIR = previousConfigDir;
  removeConfigDir();
});

/**
 * Bun's sqlite driver may hold the `teams.db` OS handle until the GC finalizes
 * it, so an immediate recursive delete can fail with EBUSY on Windows even
 * after `resetTeamStoreForTests()`. Force a GC between a bounded number of
 * delete attempts — teardown only, never the assertions.
 */
function removeConfigDir(): void {
  const bunGc = (globalThis as { Bun?: { gc?: (force?: boolean) => void } }).Bun?.gc;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      fs.rmSync(configDir, { recursive: true, force: true, maxRetries: 2, retryDelay: 25 });
      return;
    } catch {
      bunGc?.(true);
    }
  }
}

describe("Team MCP tools over the stateless Streamable HTTP transport", () => {
  it("keeps one credential-derived mcp actor across separate stateless tools/call POSTs", async () => {
    const token = generateMcpBearerToken();
    grantProjectAccess(bearerIdentity(token), PROJECT_ID, ["read", "execute"]);
    const handle = await startTestServer(token, { allowDangerous: true });

    // POST 1 — dangerous tool: mutates the durable board and records the actor.
    const created = await callTool(handle, token, 1, "superagent_team_create", {
      objective: "Prove one MCP actor across stateless HTTP requests",
      acceptance: ["board read back over a second HTTP request"],
    });
    expect(created.payload.error).toBeUndefined();
    expect(created.json?.ok).toBe(true);
    const teamId = created.json.teamId as string;
    const firstActor = created.json.team.createdBy as string;
    expect(teamId).toBeTruthy();
    expect(firstActor).toMatch(/^mcp:[0-9a-f]{16}$/);

    // POST 2 — SAFE tool on a brand-new stateless server instance; reads the
    // board persisted by POST 1 and returns the real board payload.
    const status = await callTool(handle, token, 2, "superagent_team_status", { teamId, detail: "full" });
    expect(status.payload.error).toBeUndefined();
    expect(status.json?.ok).toBe(true);
    expect(status.json.team.id).toBe(teamId);
    expect(status.json.team.status).toBe("open");
    expect(status.json.counts.total).toBe(0);
    // Actor stability, observed from the board itself:
    expect(status.json.team.createdBy).toBe(firstActor);
    expect((status.json.members as Array<{ agentId: string }>).map((m) => m.agentId)).toContain(firstActor);

    // POST 3 — lead-only mutation in ANOTHER stateless request. The lead check
    // rejects any actor != the board's createdBy, so success is direct
    // behavioural proof that the actor survived the request boundary.
    const added = await callTool(handle, token, 3, "superagent_team_task", {
      teamId, action: "add", title: "Land the HTTP roundtrip test",
    });
    expect(added.payload.error).toBeUndefined();
    expect(added.json?.ok).toBe(true);
    expect(added.json.added?.[0]).toMatchObject({ id: "t1", status: "pending" });

    // POST 4 — re-read the board to confirm nothing was tied to one server.
    const after = await callTool(handle, token, 4, "superagent_team_status", { teamId, detail: "board" });
    expect(after.json.team.createdBy).toBe(firstActor);
    expect((after.json.tasks as Array<{ id: string }>).map((task) => task.id)).toContain("t1");

    // The listener's real audit log shows both calls used the same credential
    // (identical non-secret sessionHash, the credential hash prefix).
    const expectedSessionHash = sha256Hex(token).slice(0, 16);
    const entries = readAuditEntries();
    const createEntry = entries.find((entry) => entry.tool === "superagent_team_create" && entry.sessionHash);
    const statusEntry = entries.find((entry) => entry.tool === "superagent_team_status" && entry.sessionHash);
    expect(createEntry?.sessionHash).toBe(expectedSessionHash);
    expect(statusEntry?.sessionHash).toBe(expectedSessionHash);

    // Negative control: a DIFFERENT bearer is a different actor, ruling out a
    // process-global constant masquerading as credential-derived stability.
    const otherToken = generateMcpBearerToken();
    grantProjectAccess(bearerIdentity(otherToken), PROJECT_ID, ["read", "execute"]);
    const otherHandle = await startTestServer(otherToken, { allowDangerous: true });
    const otherCreated = await callTool(otherHandle, otherToken, 5, "superagent_team_create", {
      objective: "Second credential must not inherit the first actor",
    });
    expect(otherCreated.json?.ok).toBe(true);
    expect(otherCreated.json.team.createdBy).toMatch(/^mcp:[0-9a-f]{16}$/);
    expect(otherCreated.json.team.createdBy).not.toBe(firstActor);
  }, 30000);

  it("serves safe team board reads over HTTP but rejects dangerous team tools in safe-only mode", async () => {
    const token = generateMcpBearerToken();
    // Safe tools still pass the default-deny gate only for an identity that has
    // at least one project grant.
    grantProjectAccess(bearerIdentity(token), PROJECT_ID, ["read"]);
    const handle = await startTestServer(token, { allowDangerous: false, lockSafeTools: true });

    // In-process fixture: the durable board this HTTP read will observe.
    const seeded = createTeam({
      objective: "Observe-only board over safe-only HTTP",
      createdBy: "fixture-lead-agent",
      workspace: process.cwd(),
    });

    // Discovery: the safe-only owner advertises read tools, never mutators.
    const listed = await postRpc(handle, token, 1, "tools/list", {});
    const advertised = (listed.payload.result?.tools ?? []).map((tool) => tool.name);
    expect(listed.sessionHeader).toBeNull();
    expect(advertised).toContain("superagent_team_status");
    expect(advertised).not.toContain("superagent_team_create");

    // The safe board read succeeds over the socket and returns a board payload.
    const status = await callTool(handle, token, 2, "superagent_team_status", { teamId: seeded.id, detail: "board" });
    expect(status.payload.error).toBeUndefined();
    expect(status.json?.ok).toBe(true);
    expect(status.json.team.id).toBe(seeded.id);
    expect(status.json.team.status).toBe("open");
    expect(status.json.team.createdBy).toBe("fixture-lead-agent");
    expect(status.json.counts.total).toBe(0);

    // The dangerous mutator is rejected by the safe-only allowlist and has no
    // side effect on the durable board.
    const rejected = await callTool(handle, token, 3, "superagent_team_create", {
      objective: "must never be created by the safe-only owner",
    });
    const rejection = rejected.payload.error?.message ?? rejected.json?.error ?? rejected.text;
    expect(String(rejection)).toMatch(/safe-only|forbidden|not authorized|TOOL_DISABLED|allowlist/i);
    expect(rejected.json?.ok).not.toBe(true);

    const openTeams = listTeams(process.cwd()).filter((team) => team.status === "open");
    expect(openTeams.map((team) => team.id)).toEqual([seeded.id]);
  }, 30000);
});
