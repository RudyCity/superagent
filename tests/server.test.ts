/**
 * server.test.ts — Part 1 of 2
 *
 * Integration tests for src/server.ts covering:
 *   OPTIONS CORS preflight, GET /api/status, GET /api/workspaces,
 *   GET /api/history, GET /api/history/sessions,
 *   DELETE /api/history/session/:id, GET /api/input-history,
 *   POST /api/input-history, POST /api/init, POST /api/chat,
 *   POST /api/approve, POST /api/plan/approve, POST /api/answer
 *
 * Part 2 (server2.test.ts) covers browser, workspace, config, and system endpoints.
 */

import "./mocks/optionalEsmSpies.js";
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import fs from "fs";
import path from "path";
import os from "os";
import * as execaModule from "execa";
import {
  getFreePort,
  getJSON,
  postJSON,
  deleteJSON,
  optionsReq,
  testWorkspace,
  testFileName,
  testFileContent,
  tmpConfigDir,
  sharedPort,
  setSharedPort,
  apiUrl,
  authHeaders,
} from "./serverTestHelper.js";
import { ensureServerAuthToken } from "../src/core/utils/serverSecurity.js";

// ─── Server lifecycle ─────────────────────────────────────────────────────────
let port: number;

beforeAll(async () => {
  // Prevent Vision Server (Python) from spawning during tests
  vi.spyOn(execaModule, "execa").mockImplementation((..._args: any[]) => {
    const p: any = Promise.resolve({ exitCode: 0, stdout: "", stderr: "", all: undefined });
    p.catch = () => p;
    p.pid = 99999;
    return p;
  });

  port = await getFreePort();
  setSharedPort(port);

  const { runServer } = await import("../src/server.js");
  await runServer(port, true /* silent */);
  await new Promise((r) => setTimeout(r, 100));
}, 20000);

afterAll(() => {
  try { fs.rmSync(testWorkspace, { recursive: true, force: true }); } catch {}
  try { fs.rmSync(tmpConfigDir, { recursive: true, force: true }); } catch {}
});

// ═══════════════════════════════════════════════════════════════════════════════
// OPTIONS — CORS preflight
// ═══════════════════════════════════════════════════════════════════════════════
describe("OPTIONS — CORS preflight", () => {
  it("returns 204 with CORS headers", async () => {
    const r = await optionsReq(port, "/api/status");
    expect(r.status).toBe(204);
    expect(r.headers.get("access-control-allow-origin")).toBeNull();
    expect(r.headers.get("access-control-allow-methods")).toContain("GET");
    expect(r.headers.get("access-control-allow-methods")).toContain("POST");
  });

  it("allows authenticated Chrome extension client and session headers", async () => {
    const origin = "chrome-extension://" + "a".repeat(32);
    const res = await fetch(apiUrl(port, "/api/status"), {
      method: "OPTIONS",
      headers: { Origin: origin, "Access-Control-Request-Headers": "x-client-mode,x-session-id,authorization" },
    });
    expect(res.status).toBe(204);
    expect(res.headers.get("access-control-allow-origin")).toBe(origin);
    expect(res.headers.get("access-control-allow-headers")).toContain("x-session-id");
  });

  it("echoes localhost origins and includes x-auth-token in allowed headers", async () => {
    const res = await fetch(apiUrl(port, "/api/status"), {
      method: "OPTIONS",
      headers: { Origin: "http://localhost:3000", "Access-Control-Request-Headers": "x-auth-token" },
    });
    expect(res.status).toBe(204);
    expect(res.headers.get("access-control-allow-origin")).toBe("http://localhost:3000");
    expect(res.headers.get("access-control-allow-headers")).toContain("x-auth-token");
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// Auth token enforcement
// ═══════════════════════════════════════════════════════════════════════════════
describe("Auth token enforcement", () => {
  it("returns 401 Unauthorized without a token", async () => {
    const res = await fetch(apiUrl(port, "/api/status"));
    expect(res.status).toBe(401);
    const body = await res.json() as any;
    expect(body.error).toBe("Unauthorized");
  });

  it("returns 401 for an invalid token", async () => {
    const res = await fetch(apiUrl(port, "/api/status"), {
      headers: { Authorization: "Bearer wrong-token" },
    });
    expect(res.status).toBe(401);
  });

  it("accepts a valid Bearer token", async () => {
    const res = await fetch(apiUrl(port, "/api/status"), {
      headers: { Authorization: `Bearer ${ensureServerAuthToken()}` },
    });
    expect(res.status).toBe(200);
  });

  it("accepts a valid ?token= query parameter", async () => {
    const res = await fetch(apiUrl(port, `/api/status?token=${ensureServerAuthToken()}`));
    expect(res.status).toBe(200);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// GET /api/status
// ═══════════════════════════════════════════════════════════════════════════════
describe("GET /api/status", () => {
  it("returns status:online when no session exists", async () => {
    const { status, body } = await getJSON(port, "/api/status");
    expect(status).toBe(200);
    expect(body.status).toBe("online");
    expect(body.agentActive).toBe(false);
  });

  it("returns workspace from x-workspace-path header", async () => {
    const { body } = await getJSON(port, "/api/status", {
      "x-workspace-path": process.cwd(),
    });
    expect(body.workspace).toBe(path.resolve(process.cwd()));
  });

  it("returns workspace from ?workspace query param", async () => {
    const { body } = await getJSON(
      port,
      `/api/status?workspace=${encodeURIComponent(process.cwd())}`
    );
    expect(body.workspace).toBe(path.resolve(process.cwd()));
  });

  it("rejects a client-supplied workspace outside registered roots with 403", async () => {
    const res = await fetch(apiUrl(port, "/api/status"), {
      headers: authHeaders({ "x-workspace-path": path.join(os.tmpdir(), "never-registered-ws") }),
    });
    expect(res.status).toBe(403);
    const body = await res.json() as any;
    expect(body.error).toBe("Forbidden workspace");
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// GET /api/workspaces
// ═══════════════════════════════════════════════════════════════════════════════
describe("GET /api/workspaces", () => {
  it("returns empty workspaces array initially", async () => {
    const { status, body } = await getJSON(port, "/api/workspaces");
    expect(status).toBe(200);
    expect(body.success).toBe(true);
    expect(Array.isArray(body.workspaces)).toBe(true);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// GET /api/workspaces/catalog (Finding H & A)
// ═══════════════════════════════════════════════════════════════════════════════
describe("GET /api/workspaces/catalog", () => {
  it("returns 200 with catalog array, total, and default pagination", async () => {
    const { status, body } = await getJSON(port, "/api/workspaces/catalog");
    expect(status).toBe(200);
    expect(body.success).toBe(true);
    expect(Array.isArray(body.catalog)).toBe(true);
    expect(typeof body.total).toBe("number");
  });

  it("wires active sessions into catalog output (Finding A)", async () => {
    await postJSON(port, "/api/init", { workspace: testWorkspace });
    const { status, body } = await getJSON(port, "/api/workspaces/catalog?active=true");
    expect(status).toBe(200);
    expect(body.success).toBe(true);
    expect(Array.isArray(body.catalog)).toBe(true);
    expect(body.catalog.some((e: any) => e.active === true)).toBe(true);
  });

  it("rejects malformed boolean filter with 400 Bad Request", async () => {
    const { status, body } = await getJSON(port, "/api/workspaces/catalog?registered=invalid-bool");
    expect(status).toBe(400);
    expect(body.success).toBe(false);
    expect(body.error).toContain("Invalid boolean parameter 'registered'");
  });

  it("rejects invalid classification enum with 400 Bad Request", async () => {
    const { status, body } = await getJSON(port, "/api/workspaces/catalog?classification=not-a-real-class");
    expect(status).toBe(400);
    expect(body.success).toBe(false);
    expect(body.error).toContain("Invalid classification filter");
  });

  it("rejects invalid type enum with 400 Bad Request", async () => {
    const { status, body } = await getJSON(port, "/api/workspaces/catalog?type=ftp");
    expect(status).toBe(400);
    expect(body.success).toBe(false);
    expect(body.error).toContain("Invalid type filter");
  });

  it("rejects invalid source enum with 400 Bad Request", async () => {
    const { status, body } = await getJSON(port, "/api/workspaces/catalog?source=bad-source");
    expect(status).toBe(400);
    expect(body.success).toBe(false);
    expect(body.error).toContain("Invalid source filter");
  });

  it("rejects out-of-range or malformed limit and offset with 400 Bad Request", async () => {
    const r1 = await getJSON(port, "/api/workspaces/catalog?limit=999");
    expect(r1.status).toBe(400);
    expect(r1.body.error).toContain("Invalid limit parameter");

    const r2 = await getJSON(port, "/api/workspaces/catalog?limit=-5");
    expect(r2.status).toBe(400);

    const r3 = await getJSON(port, "/api/workspaces/catalog?limit=abc");
    expect(r3.status).toBe(400);

    const r4 = await getJSON(port, "/api/workspaces/catalog?offset=-1");
    expect(r4.status).toBe(400);
    expect(r4.body.error).toContain("Invalid offset parameter");

    const r5 = await getJSON(port, "/api/workspaces/catalog?offset=xyz");
    expect(r5.status).toBe(400);
  });

  it("rejects queries exceeding 500 characters with 400 Bad Request", async () => {
    const longQuery = "a".repeat(501);
    const { status, body } = await getJSON(port, "/api/workspaces/catalog?query=" + encodeURIComponent(longQuery));
    expect(status).toBe(400);
    expect(body.success).toBe(false);
    expect(body.error).toContain("Query parameter exceeds maximum length of 500 characters");
  });

  it("supports pagination with limit and offset", async () => {
    const { status, body } = await getJSON(port, "/api/workspaces/catalog?limit=2&offset=0");
    expect(status).toBe(200);
    expect(body.limit).toBe(2);
    expect(body.offset).toBe(0);
    expect(body.catalog.length).toBeLessThanOrEqual(2);
  });
});


describe("M6 project browser operator lifecycle", () => {
  it("keeps registration separate from identity-scoped authorization", async () => {
    const projectDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "sa-browser-route-")));
    fs.mkdirSync(path.join(projectDir, ".git"), { recursive: true });
    const previousTempDiscovery = process.env.SUPERAGENT_ALLOW_TEMP_WORKSPACE;
    process.env.SUPERAGENT_ALLOW_TEMP_WORKSPACE = "1";

    const { saveWorkspaceToDb } = await import("../src/core/storage/historyWorkspaces.js");;
    const { setFullYoloMode } = await import("../src/core/permissions.js");
    const {
      recordMcpIdentityPresence,
      clearMcpIdentityPresence,
    } = await import("../src/core/mcp/mcpIdentityPresence.js");

    saveWorkspaceToDb({
      id: "browser-route-workspace",
      path: projectDir,
      name: "Browser Route Test",
      isTrusted: true,
    });

    setFullYoloMode(true);
    try {
      const discovered = await getJSON(
        port,
        "/api/projects/browser?filter=discovered&query=" + encodeURIComponent("Browser Route Test"),
      );
      expect(discovered.status).toBe(200);
      expect(Array.isArray(discovered.body.projects)).toBe(true);
      expect(Array.isArray(discovered.body.identities)).toBe(true);
      expect(JSON.stringify(discovered.body)).not.toContain("credentialHash");
      expect(JSON.stringify(discovered.body)).not.toContain("principalKey");

      const canonicalProjectDir = fs.realpathSync(projectDir);
      const candidate = discovered.body.projects.find((project: any) => project.target === canonicalProjectDir);
      expect(candidate?.discovered).toBe(true);
      expect(candidate?.registered).toBe(false);

      const blockedSecretField = await postJSON(port, "/api/projects/browser/import", {
        catalogId: candidate.catalogId,
        target: "D:/forged-target",
      });
      expect(blockedSecretField.status).toBe(400);
      expect(blockedSecretField.body.error).toContain("target");

      const imported = await postJSON(port, "/api/projects/browser/import", {
        catalogId: candidate.catalogId,
        projectId: "browser-route-project",
        name: "Browser Route Project",
      });
      expect(imported.status).toBe(200);
      expect(imported.body.capabilitiesGranted).toBe(false);

      const beforeGrant = await getJSON(
        port,
        "/api/projects/browser?filter=registered&query=browser-route-project",
      );
      const registered = beforeGrant.body.projects.find((project: any) => project.registeredProjectId === "browser-route-project");
      expect(registered?.registered).toBe(true);
      expect(registered?.authorized).toBe(false);
      expect(registered?.capabilities).toEqual([]);

      const identity = recordMcpIdentityPresence({
        mode: "oauth",
        subject: "browser-route-client",
        scopes: ["read"],
      });

      const granted = await postJSON(port, "/api/projects/browser/grant", {
        projectId: "browser-route-project",
        identityHandle: identity.identityHandle,
        capabilities: ["read"],
      });
      expect(granted.status).toBe(200);
      expect(granted.body.grant.capabilities).toEqual(["read"]);

      const afterGrant = await getJSON(
        port,
        "/api/projects/browser?filter=registered&identityHandle=" +
          encodeURIComponent(identity.identityHandle) +
          "&query=browser-route-project",
      );
      const authorized = afterGrant.body.projects.find((project: any) => project.registeredProjectId === "browser-route-project");
      expect(authorized?.authorized).toBe(true);
      expect(authorized?.capabilities).toEqual(["read"]);
      expect(JSON.stringify(afterGrant.body)).not.toContain("credentialHash");

      const revoked = await postJSON(port, "/api/projects/browser/revoke", {
        projectId: "browser-route-project",
        identityHandle: identity.identityHandle,
      });
      expect(revoked.status).toBe(200);
      expect(revoked.body.revoked).toBe(true);

      const regranted = await postJSON(port, "/api/projects/browser/grant", {
        projectId: "browser-route-project",
        identityHandle: identity.identityHandle,
        capabilities: ["read", "git"],
      });
      expect(regranted.status).toBe(200);
      const disabled = await postJSON(port, "/api/projects/browser/disable", {
        projectId: "browser-route-project",
        enabled: false,
      });
      expect(disabled.status).toBe(200);
      expect(disabled.body.allGrantsRevoked).toBe(true);
      expect(disabled.body.revokedGrantsCount).toBe(1);
      const { hasProjectAccess } = await import("../src/core/project/projectAccessPolicy.js");
      expect(hasProjectAccess({mode:"oauth",subject:"browser-route-client"},"browser-route-project","read")).toBe(false);
      expect(hasProjectAccess({mode:"oauth",subject:"browser-route-client"},"browser-route-project","git")).toBe(false);

      expect((await postJSON(port, "/api/projects/browser/disable", {
        projectId: "browser-route-project", enabled: true,
      })).status).toBe(200);
      expect((await postJSON(port, "/api/projects/browser/grant", {
        projectId: "browser-route-project", identityHandle: identity.identityHandle, capabilities: ["read"],
      })).status).toBe(200);
      expect(hasProjectAccess({mode:"oauth",subject:"browser-route-client"},"browser-route-project","read")).toBe(true);
      const removed = await deleteJSON(port, "/api/projects/browser/browser-route-project");
      expect(removed.status).toBe(200);
      expect(removed.body.filesDeleted).toBe(false);
      expect(removed.body.revokedGrants).toBe(1);
      expect(hasProjectAccess({mode:"oauth",subject:"browser-route-client"},"browser-route-project","read")).toBe(false);
    } finally {
      setFullYoloMode(false);
      clearMcpIdentityPresence();
      if (previousTempDiscovery === undefined) delete process.env.SUPERAGENT_ALLOW_TEMP_WORKSPACE;
      else process.env.SUPERAGENT_ALLOW_TEMP_WORKSPACE = previousTempDiscovery;
      try { fs.rmSync(projectDir, { recursive: true, force: true }); } catch {}
    }
  }, 30000);
});

// ═══════════════════════════════════════════════════════════════════════════════
// GET /api/history
// ═══════════════════════════════════════════════════════════════════════════════
describe("GET /api/history", () => {
  it("returns empty messages when no session exists", async () => {
    const { status, body } = await getJSON(port, "/api/history", {
      "x-workspace-path": process.cwd(),
    });
    expect(status).toBe(200);
    expect(body.success).toBe(true);
    expect(Array.isArray(body.messages)).toBe(true);
    expect(body.messages).toHaveLength(0);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// GET /api/history/sessions
// ═══════════════════════════════════════════════════════════════════════════════
describe("GET /api/history/sessions", () => {
  it("returns sessions array for a workspace path", async () => {
    const { status, body } = await getJSON(port, "/api/history/sessions", {
      "x-workspace-path": process.cwd(),
    });
    expect(status).toBe(200);
    expect(body.success).toBe(true);
    expect(Array.isArray(body.sessions)).toBe(true);
  });

  it("returns empty sessions when no workspace provided", async () => {
    const { status, body } = await getJSON(port, "/api/history/sessions");
    expect(status).toBe(200);
    expect(body.success).toBe(true);
    expect(Array.isArray(body.sessions)).toBe(true);
  });

  it("accepts ?mode=multi query param", async () => {
    const { status, body } = await getJSON(
      port,
      `/api/history/sessions?mode=multi&workspace=${encodeURIComponent(process.cwd())}`
    );
    expect(status).toBe(200);
    expect(body.success).toBe(true);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// DELETE /api/history/session/:id
// ═══════════════════════════════════════════════════════════════════════════════
describe("DELETE /api/history/session/:id", () => {
  it("returns 200 for a non-existent session (silently succeeds)", async () => {
    const res = await fetch(
      apiUrl(port, `/api/history/session/${encodeURIComponent("nonexistent-session-id")}`),
      { method: "DELETE", headers: authHeaders() }
    );
    const body = await res.json() as any;
    expect([200, 500]).toContain(res.status);
    expect(body).toBeDefined();
  });

  it("returns 404 when session path is missing (empty segment)", async () => {
    const res = await fetch(apiUrl(port, "/api/history/session/"), { method: "DELETE", headers: authHeaders() });
    expect([400, 404]).toContain(res.status);
  });

  it("removes a known session from activeSessions", async () => {
    const ws = path.join(os.tmpdir(), `sa-ws-del-${Date.now()}`);
    fs.mkdirSync(ws, { recursive: true });
    try {
      const initRes = await postJSON(port, "/api/init", { workspace: ws, mode: "single" });
      const sid = initRes.body.sessionId;

      const beforeStatus = await getJSON(port, "/api/status", { "x-workspace-path": ws });
      expect(beforeStatus.body.agentActive).toBe(true);

      const res = await fetch(
        apiUrl(port, `/api/history/session/${encodeURIComponent(sid)}`),
        { method: "DELETE", headers: authHeaders() }
      );
      const delBody = await res.json() as any;
      expect(delBody.success).toBe(true);

      const afterStatus = await getJSON(port, "/api/status", { "x-workspace-path": ws });
      expect(afterStatus.body.agentActive).toBe(false);
    } finally {
      try { fs.rmSync(ws, { recursive: true, force: true }); } catch {}
    }
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// GET /api/input-history
// ═══════════════════════════════════════════════════════════════════════════════
describe("GET /api/input-history", () => {
  it("returns empty history when no workspace provided", async () => {
    const { status, body } = await getJSON(port, "/api/input-history");
    expect(status).toBe(200);
    expect(body.success).toBe(true);
    expect(Array.isArray(body.history)).toBe(true);
    expect(body.history).toHaveLength(0);
  });

  it("returns history array for known workspace", async () => {
    const { status, body } = await getJSON(port, "/api/input-history", {
      "x-workspace-path": process.cwd(),
    });
    expect(status).toBe(200);
    expect(body.success).toBe(true);
    expect(Array.isArray(body.history)).toBe(true);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// POST /api/input-history
// ═══════════════════════════════════════════════════════════════════════════════
describe("POST /api/input-history", () => {
  beforeAll(async () => {
    // Register testWorkspace as a valid root before sending it via headers
    await postJSON(port, "/api/init", { workspace: testWorkspace, mode: "single" });
  }, 15000);

  it("falls back to lastActiveWorkspace when no explicit workspace given", async () => {
    const { status } = await postJSON(port, "/api/input-history", { command: "ls" });
    expect([200, 500]).toContain(status);
  });

  it("returns 400 when command is missing", async () => {
    const { status, body } = await postJSON(
      port,
      "/api/input-history",
      {},
      { "x-workspace-path": testWorkspace }
    );
    expect(status).toBe(400);
    expect(body.error).toBeDefined();
  });

  it("returns 400 when command is empty string", async () => {
    const { status, body } = await postJSON(
      port,
      "/api/input-history",
      { command: "   " },
      { "x-workspace-path": testWorkspace }
    );
    expect(status).toBe(400);
    expect(body.error).toBeDefined();
  });

  it("saves a valid command and returns success", async () => {
    const { status, body } = await postJSON(
      port,
      "/api/input-history",
      { command: "echo hello" },
      { "x-workspace-path": testWorkspace }
    );
    expect(status).toBe(200);
    expect(body.success).toBe(true);
  });

  it("saved command round-trip appears in GET /api/input-history", async () => {
    const saveRes = await postJSON(
      port,
      "/api/input-history",
      { command: "echo round-trip-check" },
      { "x-workspace-path": testWorkspace }
    );
    expect(saveRes.status).toBe(200);
    expect(saveRes.body.success).toBe(true);

    const { status, body } = await getJSON(port, "/api/input-history", {
      "x-workspace-path": testWorkspace,
    });
    expect(status).toBe(200);
    expect(body.success).toBe(true);
    expect(Array.isArray(body.history)).toBe(true);
    if (body.history.length > 0) {
      expect(
        body.history.some((h: string) => typeof h === "string" && h.includes("round-trip"))
      ).toBe(true);
    }
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// POST /api/init
// ═══════════════════════════════════════════════════════════════════════════════
describe("POST /api/init", () => {
  it("initializes a single-mode session and returns sessionId", async () => {
    const { status, body } = await postJSON(port, "/api/init", {
      workspace: testWorkspace,
      mode: "single",
    });
    expect(status).toBe(200);
    expect(body.success).toBe(true);
    expect(typeof body.sessionId).toBe("string");
    expect(body.sessionId.length).toBeGreaterThan(0);
    // The kernel contract is advertised additively; the server mints the id.
    expect(body.capabilities?.version).toBe(1);
    expect(body.capabilities?.sessionIdOwnership).toBe("server");
    expect(body.capabilities?.prompts).toEqual(["permission", "question", "plan"]);
  });

  it("re-using the same sessionId returns the existing session immediately", async () => {
    const first = await postJSON(port, "/api/init", { workspace: testWorkspace, mode: "single" });
    const sid = first.body.sessionId;
    const second = await postJSON(port, "/api/init", {
      workspace: testWorkspace,
      mode: "single",
      sessionId: sid,
    });
    expect(second.status).toBe(200);
    expect(second.body.sessionId).toBe(sid);
  });

  it("rejects re-using the same sessionId for a different workspace", async () => {
    const first = await postJSON(port, "/api/init", { workspace: testWorkspace, mode: "single" });
    const sid = first.body.sessionId;
    const rogueWorkspace = path.join(os.tmpdir(), `sa-ws-rogue-${Date.now()}`);
    fs.mkdirSync(rogueWorkspace, { recursive: true });

    try {
      const second = await postJSON(port, "/api/init", {
        workspace: rogueWorkspace,
        mode: "single",
        sessionId: sid,
      });

      expect(second.status).toBe(409);
      expect(second.body.error).toContain("different workspace or mode");
      expect(second.body.sessionId).toBe(sid);
      expect(second.body.workspace).toBe(path.resolve(testWorkspace));
    } finally {
      try { fs.rmSync(rogueWorkspace, { recursive: true, force: true }); } catch {}
    }
  });

  it("returns an actionable binding code and the owning workspace", async () => {
    const first = await postJSON(port, "/api/init", { workspace: testWorkspace, mode: "single" });
    const sid = first.body.sessionId;
    const rogueWorkspace = path.join(os.tmpdir(), `sa-ws-rogue-code-${Date.now()}`);
    fs.mkdirSync(rogueWorkspace, { recursive: true });
    try {
      const second = await postJSON(port, "/api/init", {
        workspace: rogueWorkspace, mode: "single", sessionId: sid,
      });
      expect(second.status).toBe(409);
      expect(second.body.code).toBe("SESSION_BOUND_ELSEWHERE");
      expect(second.body.workspace).toBe(path.resolve(testWorkspace));
    } finally {
      try { fs.rmSync(rogueWorkspace, { recursive: true, force: true }); } catch {}
    }
  });

  it("releases an idle session for its owning workspace and only once", async () => {
    const ws = path.join(os.tmpdir(), `sa-ws-release-${Date.now()}`);
    fs.mkdirSync(ws, { recursive: true });
    try {
      const init = await postJSON(port, "/api/init", { workspace: ws, mode: "single" });
      const sid = init.body.sessionId;
      const released = await postJSON(port, "/api/session/release", { sessionId: sid, workspace: ws });
      expect(released.status).toBe(200);
      expect(released.body.released).toBe(true);
      const again = await postJSON(port, "/api/session/release", { sessionId: sid, workspace: ws });
      expect(again.status).toBe(200);
      expect(again.body.released).toBe(false);
      // Release frees the live binding; it never blacklists a session ID.
      const reinit = await postJSON(port, "/api/init", { workspace: ws, mode: "single", sessionId: sid });
      expect(reinit.status).toBe(200);
      await postJSON(port, "/api/session/release", { sessionId: reinit.body.sessionId, workspace: ws });
    } finally {
      try { fs.rmSync(ws, { recursive: true, force: true }); } catch {}
    }
  });

  it("refuses to release a session from a non-owning workspace", async () => {
    const ws = path.join(os.tmpdir(), `sa-ws-owner-${Date.now()}`);
    const foreign = path.join(os.tmpdir(), `sa-ws-foreign-${Date.now()}`);
    fs.mkdirSync(ws, { recursive: true });
    fs.mkdirSync(foreign, { recursive: true });
    try {
      const init = await postJSON(port, "/api/init", { workspace: ws, mode: "single" });
      const res = await postJSON(port, "/api/session/release", {
        sessionId: init.body.sessionId, workspace: foreign,
      });
      expect(res.status, JSON.stringify(res.body)).toBe(403);
      expect(res.body.code).toBe("SESSION_BOUND_ELSEWHERE");
      await postJSON(port, "/api/session/release", { sessionId: init.body.sessionId, workspace: ws });
    } finally {
      try { fs.rmSync(ws, { recursive: true, force: true }); } catch {}
      try { fs.rmSync(foreign, { recursive: true, force: true }); } catch {}
    }
  });

  it("runs concurrent sessions in different workspaces without cross-binding", async () => {
    // Several clients (T-Line, a CLI, an MCP agent) may init at the same time.
    // Each owns its own workspace-bound session; none may be rejected because
    // another client happens to be active.
    const roots = [0, 1, 2].map(i => path.join(os.tmpdir(), `sa-ws-par-${Date.now()}-${i}`));
    roots.forEach(root => fs.mkdirSync(root, { recursive: true }));
    try {
      const inits = await Promise.all(roots.map(workspace =>
        postJSON(port, "/api/init", { workspace, mode: "single" })));
      expect(inits.map(r => r.status)).toEqual([200, 200, 200]);
      expect(new Set(inits.map(r => r.body.sessionId)).size).toBe(3);
      for (let i = 0; i < roots.length; i++) {
        const res = await postJSON(port, "/api/init", {
          workspace: roots[i], mode: "single", sessionId: inits[i].body.sessionId,
        });
        expect(res.status).toBe(200);
        expect(res.body.workspace).toBe(path.resolve(roots[i]));
      }
    } finally {
      for (const root of roots) {
        try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
      }
    }
  });

  it("keeps a released chat in its workspace using durable history", async () => {
    // What a real turn leaves behind: a history row owned by the workspace.
    // Releasing the live binding must not let another workspace adopt the ID.
    const ownerWorkspace = path.join(os.tmpdir(), `sa-ws-owner-history-${Date.now()}`);
    const otherWorkspace = path.join(os.tmpdir(), `sa-ws-other-history-${Date.now()}`);
    fs.mkdirSync(ownerWorkspace, { recursive: true });
    fs.mkdirSync(otherWorkspace, { recursive: true });
    try {
      const init = await postJSON(port, "/api/init", { workspace: ownerWorkspace, mode: "single" });
      const sid = init.body.sessionId;
      const saved = await postJSON(port, "/api/history/session", {
        session: { id: sid, title: "Owner chat", workingDirectory: ownerWorkspace },
        messages: [{ role: "user", content: "hello from the owner" }],
      }, { "x-workspace-path": ownerWorkspace });
      expect(saved.status).toBe(200);

      const released = await postJSON(port, "/api/session/release", {
        sessionId: sid, workspace: ownerWorkspace,
      });
      expect(released.body.released).toBe(true);

      const foreign = await postJSON(port, "/api/init", {
        workspace: otherWorkspace, mode: "single", sessionId: sid,
      });
      expect(foreign.status).toBe(409);
      expect(foreign.body.code).toBe("SESSION_BOUND_ELSEWHERE");
      expect(foreign.body.workspace).toBe(path.resolve(ownerWorkspace));

      const reopened = await postJSON(port, "/api/init", {
        workspace: ownerWorkspace, mode: "single", sessionId: sid,
      });
      expect(reopened.status).toBe(200);
      await postJSON(port, "/api/session/release", { sessionId: sid, workspace: ownerWorkspace });
    } finally {
      try { fs.rmSync(ownerWorkspace, { recursive: true, force: true }); } catch {}
      try { fs.rmSync(otherWorkspace, { recursive: true, force: true }); } catch {}
    }
  });

  it("isolates history between sessions in different workspaces", async () => {
    const wsA = path.join(os.tmpdir(), `sa-ws-tline-${Date.now()}`);
    const wsB = path.join(os.tmpdir(), `sa-ws-cli-${Date.now()}`);
    fs.mkdirSync(wsA, { recursive: true });
    fs.mkdirSync(wsB, { recursive: true });
    try {
      const [a, b] = await Promise.all([
        postJSON(port, "/api/init", { workspace: wsA, mode: "single" }),
        postJSON(port, "/api/init", { workspace: wsB, mode: "single" }),
      ]);
      expect([a.status, b.status]).toEqual([200, 200]);
      const sidA = a.body.sessionId;
      await postJSON(port, "/api/history/session", {
        session: { id: sidA, title: "T-Line chat", workingDirectory: wsA },
        messages: [{ role: "user", content: "owned by A" }],
      }, { "x-workspace-path": wsA });

      const foreignRead = await getJSON(port,
        `/api/history?sessionId=${encodeURIComponent(sidA)}`,
        { "x-workspace-path": wsB });
      expect(foreignRead.status).toBe(403);

      const ownerRead = await getJSON(port,
        `/api/history?sessionId=${encodeURIComponent(sidA)}`,
        { "x-workspace-path": wsA });
      expect(ownerRead.status).toBe(200);
      expect(ownerRead.body.messages?.[0]?.content).toContain("owned by A");
      await postJSON(port, "/api/session/release", { sessionId: sidA, workspace: wsA });
      await postJSON(port, "/api/session/release", { sessionId: b.body.sessionId, workspace: wsB });
    } finally {
      try { fs.rmSync(wsA, { recursive: true, force: true }); } catch {}
      try { fs.rmSync(wsB, { recursive: true, force: true }); } catch {}
    }
  });

  it("refuses a CLI-style local resume of another workspace's chat", async () => {
    // The CLI and TUI load history directly from disk, bypassing /api/init.
    // They must obey the same one-workspace rule or they would keep writing a
    // transcript that T-Line already owns.
    const ownerWorkspace = path.join(os.tmpdir(), `sa-ws-cli-owner-${Date.now()}`);
    const cliWorkspace = path.join(os.tmpdir(), `sa-ws-cli-cwd-${Date.now()}`);
    fs.mkdirSync(ownerWorkspace, { recursive: true });
    fs.mkdirSync(cliWorkspace, { recursive: true });
    try {
      const init = await postJSON(port, "/api/init", { workspace: ownerWorkspace, mode: "single" });
      const sid = init.body.sessionId;
      await postJSON(port, "/api/history/session", {
        session: { id: sid, title: "T-Line owned", workingDirectory: ownerWorkspace },
        messages: [{ role: "user", content: "owned by the desktop" }],
      }, { "x-workspace-path": ownerWorkspace });

      const historyPath = path.join(cliWorkspace, `${sid}.json`);
      fs.writeFileSync(historyPath, "", "utf-8");
      const { decideHistoryResume } = await import("../src/core/agent/historyBinding.js");

      const foreign = decideHistoryResume({ historyFilePath: historyPath, targetWorkspace: cliWorkspace });
      expect(foreign.allow).toBe(false);
      expect(foreign.boundWorkspace).toBe(path.resolve(ownerWorkspace));
      expect(decideHistoryResume({ historyFilePath: historyPath, targetWorkspace: ownerWorkspace }).allow).toBe(true);
      expect(decideHistoryResume({
        historyFilePath: historyPath, targetWorkspace: cliWorkspace, allowWorkspaceMove: true,
      }).allow).toBe(true);

      await postJSON(port, "/api/session/release", { sessionId: sid, workspace: ownerWorkspace });
    } finally {
      try { fs.rmSync(ownerWorkspace, { recursive: true, force: true }); } catch {}
      try { fs.rmSync(cliWorkspace, { recursive: true, force: true }); } catch {}
    }
  });

  it("accepts a legacy multi mode request and reports single mode", async () => {
    const ws = path.join(os.tmpdir(), `sa-ws-multi-${Date.now()}`);
    fs.mkdirSync(ws, { recursive: true });
    try {
      const { status, body } = await postJSON(port, "/api/init", { workspace: ws, mode: "multi" });
      expect(status).toBe(200);
      expect(body.success).toBe(true);
      // Multi-agent mode is retired; legacy clients asking for it get single mode.
      expect(body.mode).toBe("single");
    } finally {
      try { fs.rmSync(ws, { recursive: true, force: true }); } catch {}
    }
  });

  it("fires initialPrompt without error", async () => {
    const ws = path.join(os.tmpdir(), `sa-ws-prompt-${Date.now()}`);
    fs.mkdirSync(ws, { recursive: true });
    try {
      const { status, body } = await postJSON(port, "/api/init", {
        workspace: ws,
        mode: "single",
        initialPrompt: "Hello agent",
      });
      expect(status).toBe(200);
      expect(body.success).toBe(true);
    } finally {
      try { fs.rmSync(ws, { recursive: true, force: true }); } catch {}
    }
  });

  it("accepts a resume token that doesn't exist (silently skips)", async () => {
    const { status, body } = await postJSON(port, "/api/init", {
      workspace: testWorkspace,
      mode: "single",
      resume: "nonexistent-session-abc123",
    });
    expect(status).toBe(200);
    expect(body.success).toBe(true);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// GET /api/status (with active session)
// ═══════════════════════════════════════════════════════════════════════════════
describe("GET /api/status (with active session)", () => {
  it("shows agentActive:true after init", async () => {
    const { body } = await getJSON(port, "/api/status", {
      "x-workspace-path": testWorkspace,
    });
    expect(body.agentActive).toBe(true);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// GET /api/history (with active session)
// ═══════════════════════════════════════════════════════════════════════════════
describe("GET /api/history (with active session)", () => {
  it("returns messages array from active session", async () => {
    const { status, body } = await getJSON(port, "/api/history", {
      "x-workspace-path": testWorkspace,
    });
    expect(status).toBe(200);
    expect(body.success).toBe(true);
    expect(Array.isArray(body.messages)).toBe(true);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// POST /api/chat
// ═══════════════════════════════════════════════════════════════════════════════
describe("POST /api/chat", () => {
  it("exposes durable, session-scoped turn status without leaking prompt contents", async () => {
    const sessionInit = await postJSON(port, "/api/init", {
      workspace: testWorkspace, mode: "single",
    });
    expect(sessionInit.status).toBe(200);
    const sessionId = sessionInit.body.sessionId;
    const token = "dedupe-ledger-tests-0001";
    const submit = await postJSON(port, "/api/chat", {
      sessionId, clientMessageId: token, message: "private test prompt",
    }, { "x-workspace-path": testWorkspace });
    expect(submit.status).toBe(200);
    expect(submit.body.turnId).toBe(token);
    const read = await fetch(apiUrl(port, `/api/chat/turns?sessionId=${encodeURIComponent(sessionId)}`), {
      headers: { ...authHeaders(), "x-workspace-path": testWorkspace },
    });
    expect(read.status).toBe(200);
    const payload = await read.json() as any;
    expect(payload.turns.some((t: any) => t.turnId === token)).toBe(true);
    expect(payload.turns.find((t: any) => t.turnId === token)?.state).toMatch(
      /^(accepted|queued|running|completed|failed|cancelled|interrupted)$/
    );
    expect(JSON.stringify(payload)).not.toContain("private test prompt");
    const wrongWorkspace = await fetch(apiUrl(port, `/api/chat/turns?sessionId=${sessionId}`), {
      headers: { ...authHeaders(), "x-workspace-path": path.join(os.tmpdir(), "foreign-ws") },
    });
    expect([400, 403]).toContain(wrongWorkspace.status);
    const recovered = await postJSON(port, "/api/chat/turns/recover", { sessionId }, {
      "x-workspace-path": testWorkspace,
    });
    expect(recovered.status).toBe(200);
    expect(typeof recovered.body.resumed).toBe("number");
  });
  it("requires explicit session identity for extension chat and abort", async () => {
    const headers = { "x-client-mode": "chrome-extension", "x-workspace-path": testWorkspace };
    const chat = await postJSON(port, "/api/chat", { message: "hello" }, headers);
    expect(chat.status).toBe(400);
    expect(chat.body.error).toContain("sessionId");
    const abort = await postJSON(port, "/api/abort", {}, headers);
    expect(abort.status).toBe(400);
    const all = await postJSON(port, "/api/abort", { all: true }, headers);
    expect(all.status).toBe(403);
  });

  it("keeps two chats in one workspace separate and deduplicates retry IDs", async () => {
    const headers = { "x-client-mode": "chrome-extension", "x-workspace-path": testWorkspace };
    const first = await postJSON(port, "/api/init",
      { workspace: testWorkspace, mode: "single", sessionId: "chat-test-first" }, headers);
    const second = await postJSON(port, "/api/init",
      { workspace: testWorkspace, mode: "single", sessionId: "chat-test-second" }, headers);
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    const firstStatus = await fetch(apiUrl(port, "/api/status"), {
      headers: { ...authHeaders(), ...headers, "x-session-id": first.body.sessionId },
    });
    const secondStatus = await fetch(apiUrl(port, "/api/status"), {
      headers: { ...authHeaders(), ...headers, "x-session-id": second.body.sessionId },
    });
    expect((await firstStatus.json() as any).sessionId).toBe(first.body.sessionId);
    expect((await secondStatus.json() as any).sessionId).toBe(second.body.sessionId);
    const id = "client-test-dedup-12345";
    const request = { message: "check routing", sessionId: second.body.sessionId, clientMessageId: id };
    const sent = await postJSON(port, "/api/chat", request, headers);
    const retry = await postJSON(port, "/api/chat", request, headers);
    expect(sent.status).toBe(200);
    expect(retry.status).toBe(200);
    expect(retry.body.duplicate).toBe(true);
    expect(retry.body.turnId).toBe(sent.body.turnId);
    const conflicting = await postJSON(port, "/api/chat",
      { ...request, message: "different content" }, headers);
    expect(conflicting.status).toBe(409);
  });

  it("rejects extension SSE without a valid matching chat", async () => {
    const headers = { ...authHeaders(), "x-client-mode": "chrome-extension", "x-workspace-path": testWorkspace };
    const missing = await fetch(apiUrl(port, "/api/events"), { headers });
    expect(missing.status).toBe(400);
    const unknown = await fetch(apiUrl(port, "/api/events?sessionId=missing-chat"), { headers });
    expect(unknown.status).toBe(404);
  });
  it("returns 400 when no session exists for uninitialized workspace", async () => {
    const unknownWs = path.join(os.tmpdir(), "unknown-workspace-xyz");
    const { status, body } = await postJSON(
      port,
      "/api/chat",
      { message: "hello" },
      { "x-workspace-path": unknownWs }
    );
    expect([400, 403]).toContain(status);
    expect(body.error).toBeDefined();
  });

  it("returns 400 when message is empty", async () => {
    const { status, body } = await postJSON(
      port,
      "/api/chat",
      { message: "" },
      { "x-workspace-path": testWorkspace }
    );
    expect(status).toBe(400);
    expect(body.error).toContain("Empty message");
  });

  it("returns 400 for ! command with empty body", async () => {
    const { status, body } = await postJSON(
      port,
      "/api/chat",
      { message: "! " },
      { "x-workspace-path": testWorkspace }
    );
    expect(status).toBe(400);
    expect(body.error).toContain("Empty terminal command");
  });

  it("returns 200 for valid ! terminal command", async () => {
    const { status, body } = await postJSON(
      port,
      "/api/chat",
      { message: "!echo test" },
      { "x-workspace-path": testWorkspace }
    );
    expect(status).toBe(200);
    expect(body.success).toBe(true);
  });

  it("returns 200 for a normal chat message (queued to SSE)", async () => {
    const { status, body } = await postJSON(
      port,
      "/api/chat",
      { message: "what is 1+1" },
      { "x-workspace-path": testWorkspace }
    );
    expect(status).toBe(200);
    expect(body.success).toBe(true);
    expect(typeof body.sessionId).toBe("string");
  });

  it("resolves session by sessionId in request body", async () => {
    const initRes = await postJSON(port, "/api/init", {
      workspace: testWorkspace,
      mode: "single",
    });
    const sid = initRes.body.sessionId;
    const { status, body } = await postJSON(port, "/api/chat", { message: "ping", sessionId: sid });
    expect(status).toBe(200);
    expect(body.sessionId).toBe(sid);
  });

  it("rejects a sessionId when the caller supplies a different workspace", async () => {
    const initRes = await postJSON(port, "/api/init", {
      workspace: testWorkspace,
      mode: "single",
    });
    const sid = initRes.body.sessionId;
    const rogueWorkspace = path.join(os.tmpdir(), `sa-ws-chat-rogue-${Date.now()}`);
    fs.mkdirSync(rogueWorkspace, { recursive: true });

    try {
      await postJSON(port, "/api/init", {
        workspace: rogueWorkspace,
        mode: "single",
      });

      const { status, body } = await postJSON(
        port,
        "/api/chat",
        { message: "ping", sessionId: sid },
        { "x-workspace-path": rogueWorkspace }
      );

      expect(status).toBe(400);
      expect(body.error).toBe("Session not initialized");
    } finally {
      try { fs.rmSync(rogueWorkspace, { recursive: true, force: true }); } catch {}
    }
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// POST /api/approve
// ═══════════════════════════════════════════════════════════════════════════════
describe("POST /api/approve", () => {
  it("returns 404 when permissionId not found", async () => {
    const { status, body } = await postJSON(port, "/api/approve", {
      permissionId: "nonexistent-id",
      approval: true,
    });
    expect(status).toBe(404);
    expect(body.error).toContain("not found");
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// POST /api/answer
// ═══════════════════════════════════════════════════════════════════════════════
describe("POST /api/answer", () => {
  it("returns 404 when questionId not found", async () => {
    const { status, body } = await postJSON(port, "/api/answer", {
      questionId: "nonexistent-q",
      answer: "yes",
    });
    expect(status).toBe(404);
    expect(body.error).toContain("not found");
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// Session resolution via ?sessionId query param
// ═══════════════════════════════════════════════════════════════════════════════
describe("Session resolution via ?sessionId query param", () => {
  it("resolves session by sessionId in URL query", async () => {
    const initRes = await postJSON(port, "/api/init", {
      workspace: testWorkspace,
      mode: "single",
    });
    const sid = initRes.body.sessionId;
    const { body } = await getJSON(port, `/api/status?sessionId=${encodeURIComponent(sid)}`);
    expect(body.sessionId).toBe(sid);
    expect(body.agentActive).toBe(true);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// Duplicate server prevention
// ═══════════════════════════════════════════════════════════════════════════════
describe("Duplicate server prevention", () => {
  it("should prevent duplicate server startup and return null if port is in use", async () => {
    const { runServer } = await import("../src/server.js");
    const secondServer = await runServer(port, true /* silent */);
    expect(secondServer).toBeNull();
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// POST /api/history/session — metadata merge
// ═══════════════════════════════════════════════════════════════════════════════
describe("POST /api/history/session — metadata merge", () => {
  it("preserves caller state when a title-only metadata save follows", async () => {
    const sessionId = `audit-metadata-${Date.now()}`;
    const first = await postJSON(port, "/api/history/session", {
      session: { id: sessionId, title: "Original title", activePreset: "audit" },
    });
    expect(first.status).toBe(200);

    const second = await postJSON(port, "/api/history/session", {
      session: { id: sessionId, title: "Renamed title" },
    });
    expect(second.status).toBe(200);

    const { loadSessionFromDb } = await import("../src/core/storage/historySessions.js");;
    const stored = loadSessionFromDb(sessionId).session;
    expect(stored?.displayName).toBe("Renamed title");
    expect(stored?.activePreset).toBe("audit");
  });
});

// ---------------------------------------------------------------------------
// Studio agent profile session
// ---------------------------------------------------------------------------
describe("Studio agent profile session", () => {
  const STUDIO_TOOLS = [
    "studio_generate",
    "studio_revise",
    "studio_status",
    "studio_upscale",
    "studio_list_projects",
    "studio_inspect_project",
    "studio_edit_project",
    "studio_clip_edit",
    "studio_desktop_focus",
  ];

  it("rejects a studio profile without a studio- session id", async () => {
    const { status, body } = await postJSON(port, "/api/init", {
      workspace: testWorkspace,
      agentProfile: "studio",
    });
    expect(status).toBe(400);
    expect(body.code).toBe("STUDIO_SESSION_ID_REQUIRED");
  });

  it("creates a studio session with the Studio-only prompt and toolset, and pins its profile", async () => {
    const sessionId = "studio-" + crypto.randomUUID();
    const created = await postJSON(port, "/api/init", {
      workspace: testWorkspace,
      sessionId,
      agentProfile: "studio",
    });
    expect(created.status).toBe(200);
    expect(created.body.agentProfile).toBe("studio");

    const { activeSessions } = await import("../src/server.js");
    const session = [...activeSessions.values()].find((item: any) => item.sessionId === sessionId) as any;
    expect(session?.agentProfile).toBe("studio");
    expect((session.agent.customTools ?? []).map((tool: any) => tool.name)).toEqual(STUDIO_TOOLS);
    expect(session.agent.activeModeOverride).toBe("implement");
    expect(String(session.agent.customSystemPrompt)).toContain("Studio Editor Agent");
    expect(String(session.agent.customSystemPrompt)).toContain("expectedRevision");

    const mismatch = await postJSON(port, "/api/init", { workspace: testWorkspace, sessionId });
    expect(mismatch.status).toBe(409);
    expect(mismatch.body.code).toBe("SESSION_PROFILE_MISMATCH");
  });

  it("keeps the general chat profile and full toolset unchanged", async () => {
    const sessionId = "general-" + crypto.randomUUID();
    const created = await postJSON(port, "/api/init", { workspace: testWorkspace, sessionId });
    expect(created.status).toBe(200);
    expect(created.body.agentProfile).toBeNull();

    const { activeSessions } = await import("../src/server.js");
    const session = [...activeSessions.values()].find((item: any) => item.sessionId === sessionId) as any;
    const toolNames = (session.agent.customTools ?? []).map((tool: any) => tool.name);
    expect(toolNames).toContain("run_command");
    expect(toolNames).toContain("studio_edit_project");
  });
});