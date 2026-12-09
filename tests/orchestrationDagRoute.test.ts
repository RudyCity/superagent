import { describe, it, expect } from "vitest";
import { Readable } from "node:stream";
import path from "node:path";

/**
 * Integration tests for POST /api/orchestration/dag workspace boundary (S10).
 *
 * The handler trusts the server-resolved workspace (resolveWorkspacePath),
 * never a client-supplied payload.workspaceRoot. A foreign workspaceRoot must
 * be rejected with 403, and a missing caller workspace context with 400.
 *
 * handleServerRoute is invoked directly with a mock req/res and a minimal ctx,
 * following the pattern in tests/advisorStatusRoute.test.ts.
 */

const { handleServerRoute } = await import("../src/serverRoutes.js");

type Captured = { status: number; body: any };

function makeReq(body: unknown, headers: Record<string, string> = {}): any {
  const payload = JSON.stringify(body);
  const req: any = Readable.from([Buffer.from(payload)]);
  req.method = "POST";
  req.url = "/api/orchestration/dag";
  req.headers = { "content-type": "application/json", ...headers };
  return req;
}

function makeRes(): { res: any; captured: Captured } {
  const captured: Captured = { status: 0, body: undefined };
  const res: any = {
    writeHead(status: number) {
      captured.status = status;
      return this;
    },
    end(chunk?: string) {
      if (chunk) {
        try {
          captured.body = JSON.parse(chunk);
        } catch {
          captured.body = chunk;
        }
      }
      return this;
    },
    setHeader() {
      return this;
    },
    on() {
      return this;
    },
  };
  return { res, captured };
}

function makeCtx(resolveWorkspacePath: (req: any) => string | null): any {
  return {
    resolveWorkspacePath,
    readBody: async (req: any) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      return Buffer.concat(chunks).toString("utf8");
    },
    sendJSON: (res: any, status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    },
  };
}

async function postDag(
  body: unknown,
  resolveWorkspacePath: (req: any) => string | null,
): Promise<Captured> {
  const req = makeReq(body);
  const { res, captured } = makeRes();
  const url = new URL("http://127.0.0.1:7788/api/orchestration/dag");
  const handled = await handleServerRoute(req, res, "/api/orchestration/dag", url, makeCtx(resolveWorkspacePath));
  expect(handled).toBe(true);
  return captured;
}

const CALLER_WS = "C:/repo/caller-workspace";
const FOREIGN_WS = "C:/repo/foreign-workspace";

describe("POST /api/orchestration/dag workspace boundary (S10)", () => {
  it("rejects a foreign workspaceRoot with 403", async () => {
    const result = await postDag(
      { name: "evil", workspaceRoot: FOREIGN_WS, nodes: [], autoStart: false },
      () => CALLER_WS,
    );
    expect(result.status).toBe(403);
    expect(result.body?.success).toBe(false);
    expect(String(result.body?.error ?? "")).toContain("outside the caller workspace");
  });

  it("rejects when caller workspace context is missing (fail closed, 400)", async () => {
    const result = await postDag(
      { name: "no-ctx", workspaceRoot: FOREIGN_WS, nodes: [], autoStart: false },
      () => null,
    );
    expect(result.status).toBe(400);
    expect(result.body?.success).toBe(false);
    expect(String(result.body?.error ?? "")).toContain("Caller workspace context is required");
  });

  it("accepts a workspaceRoot equal to the caller workspace (201)", async () => {
    const result = await postDag(
      { name: "ok-equal", workspaceRoot: CALLER_WS, nodes: [], autoStart: false },
      () => CALLER_WS,
    );
    expect(result.status).toBe(201);
    expect(result.body?.success).toBe(true);
    expect(result.body?.dag?.workspaceRoot).toBe(path.resolve(CALLER_WS));
  });

  it("accepts a workspaceRoot nested inside the caller workspace (201)", async () => {
    const nested = `${CALLER_WS}/sub/project`;
    const result = await postDag(
      { name: "ok-nested", workspaceRoot: nested, nodes: [], autoStart: false },
      () => CALLER_WS,
    );
    expect(result.status).toBe(201);
    expect(result.body?.dag?.workspaceRoot).toBe(path.resolve(nested));
  });

  it("falls back to the caller workspace when workspaceRoot is omitted (201)", async () => {
    const result = await postDag(
      { name: "ok-omitted", nodes: [], autoStart: false },
      () => CALLER_WS,
    );
    expect(result.status).toBe(201);
    expect(result.body?.dag?.workspaceRoot).toBe(CALLER_WS);
  });
});
