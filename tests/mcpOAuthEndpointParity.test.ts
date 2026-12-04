/**
 * mcpOAuthEndpointParity.test.ts - guards the ingress/tunnel allowlist against
 * drift from the OAuth route table.
 *
 * Background: `POST /oauth/authorize/setup` worked in-process but returned 404
 * through the public tunnel because `isPermittedMcpIngressPath` still allowed
 * only the exact `/oauth/authorize` path. Every OAuth endpoint must therefore be
 * permitted by the ingress AND actually answered by the handler; a route that is
 * missing from either side fails here instead of in a browser.
 */
import { describe, it, expect, beforeEach } from "vitest";
import type http from "node:http";
import { Readable } from "node:stream";
import { McpOAuthStore } from "../src/core/mcp/mcpOAuthStore.js";
import { handleOAuthRoute, type McpOAuthRoutesConfig } from "../src/core/mcp/mcpOAuthRoutes.js";
import { sha256Hex } from "../src/core/mcp/mcpAuth.js";
import {
  MCP_OAUTH_ENDPOINTS,
  MCP_OAUTH_PAIRING_PATHS,
  isMcpOAuthEndpoint,
  isMcpOAuthPairingPath,
} from "../src/core/mcp/mcpOAuthEndpoints.js";
import { isPermittedMcpIngressPath } from "../src/core/runtime/mcpIngressStage.js";

const BOOTSTRAP = "parity-bootstrap-code";

function request(method: "GET" | "POST", url: string): http.IncomingMessage {
  if (method === "GET") {
    return { method, url, headers: {} } as unknown as http.IncomingMessage;
  }
  const stream = new Readable({ read() { this.push(""); this.push(null); } }) as unknown as http.IncomingMessage;
  stream.method = method;
  stream.url = url;
  stream.headers = { "content-type": "application/x-www-form-urlencoded" };
  return stream;
}

function makeConfig(): McpOAuthRoutesConfig {
  return {
    store: new McpOAuthStore(),
    publicBaseUrl: "https://example.trycloudflare.com",
    bootstrapCodeHash: sha256Hex(BOOTSTRAP),
  };
}

describe("OAuth endpoint/ingress parity", () => {
  beforeEach(() => {
    // Each endpoint check needs a fresh store; the handler never mutates global state.
  });

  it("permits every OAuth endpoint through the private ingress", () => {
    for (const endpoint of MCP_OAUTH_ENDPOINTS) {
      expect(
        isPermittedMcpIngressPath(endpoint.method, endpoint.path),
        `${endpoint.method} ${endpoint.path} must be reachable through the tunnel`,
      ).toBe(true);
    }
  });

  it("answers every OAuth endpoint in the handler instead of returning 404", async () => {
    for (const endpoint of MCP_OAUTH_ENDPOINTS) {
      const result = await handleOAuthRoute(request(endpoint.method, endpoint.path), makeConfig());
      expect(result.handled, `${endpoint.method} ${endpoint.path} is not handled`).toBe(true);
      expect(result.statusCode, `${endpoint.method} ${endpoint.path} answered 404`).not.toBe(404);
    }
  });

  it("keeps the access setup step routable end to end", async () => {
    const setup = MCP_OAUTH_ENDPOINTS.filter(endpoint => endpoint.path === "/oauth/authorize/setup");
    expect(setup).toEqual([{ method: "POST", path: "/oauth/authorize/setup" }]);
    expect(isPermittedMcpIngressPath("POST", "/oauth/authorize/setup")).toBe(true);
    expect(isMcpOAuthEndpoint("POST", "/oauth/authorize/setup")).toBe(true);
    // The GET verb is not part of the flow and must stay refused.
    expect(isPermittedMcpIngressPath("GET", "/oauth/authorize/setup")).toBe(false);
    expect(isPermittedMcpIngressPath("POST", "/oauth/authorize/setup/extra")).toBe(false);
  });

  it("routes the whole authorization flow to the current backend generation", () => {
    for (const path of MCP_OAUTH_PAIRING_PATHS) {
      expect(isMcpOAuthPairingPath(path), path).toBe(true);
      expect(isPermittedMcpIngressPath("GET", path) || isPermittedMcpIngressPath("POST", path), path).toBe(true);
    }
    expect(isMcpOAuthPairingPath("/oauth/token")).toBe(false);
    expect(isMcpOAuthPairingPath("/mcp")).toBe(false);
  });
});
