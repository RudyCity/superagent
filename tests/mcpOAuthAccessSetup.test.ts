/**
 * mcpOAuthAccessSetup.test.ts - post-consent project access setup for MCP OAuth.
 *
 * Verifies that the one-time bootstrap code opens an intermediate access-setup
 * step, that grants are bound to the pending client id rather than to any form
 * field, that setup tickets are single-use and expiring, and that the legacy
 * immediate redirect stays available when the setup step is not requested.
 */
import { describe, it, expect, beforeEach } from "vitest";
import crypto from "node:crypto";
import type http from "node:http";
import { Readable } from "node:stream";
import { McpOAuthStore, randomToken } from "../src/core/mcp/mcpOAuthStore.js";
import {
  handleOAuthRoute,
  type McpOAuthRoutesConfig,
} from "../src/core/mcp/mcpOAuthRoutes.js";
import { sha256Hex } from "../src/core/mcp/mcpAuth.js";
import {
  ACCESS_SETUP_TTL_MS,
  createAccessSetupTicket,
  getAccessSetupTicketCount,
  readAccessSetupTicket,
  resetAccessSetupTickets,
  type AccessSetupApplyInput,
  type McpOAuthAccessSetupProvider,
} from "../src/core/mcp/mcpOAuthAccessSetup.js";

const BASE = "https://example.trycloudflare.com";
const CLIENT_ID = "chatgpt-setup-test";
const REDIRECT_URI = "https://chatgpt.example/oauth/callback";
const BOOTSTRAP = "single-use-bootstrap-secret";
const PROJECT_ROOT = "D:\\dev\\superagent";

function getReq(path: string): http.IncomingMessage {
  return { method: "GET", url: path, headers: {} } as unknown as http.IncomingMessage;
}

function postReq(path: string, body: string): http.IncomingMessage {
  const stream = new Readable({
    read() {
      this.push(body);
      this.push(null);
    },
  }) as unknown as http.IncomingMessage;
  stream.method = "POST";
  stream.url = path;
  stream.headers = { "content-type": "application/x-www-form-urlencoded" };
  return stream;
}

function pkceChallenge(): string {
  return crypto.createHash("sha256").update(randomToken(32), "utf8").digest("base64url");
}

function makeProvider() {
  const applied: AccessSetupApplyInput[] = [];
  const provider: McpOAuthAccessSetupProvider = {
    listProjects: () => [
      { projectId: "superagent", name: "SuperAgent", type: "local", target: PROJECT_ROOT },
      { projectId: "t-line", name: "T-Line", type: "local", target: "D:\\dev\\t-line" },
    ],
    describeActiveRules: () => ({ defaultEffect: "deny", ruleCount: 0, coveredRoots: [] }),
    apply: (input) => {
      applied.push(input);
      return { grants: input.grants, ruleRequests: input.ruleRoots.length };
    },
  };
  return { provider, applied };
}

function makeConfig(
  store: McpOAuthStore,
  options: { provider?: McpOAuthAccessSetupProvider } = {},
) {
  const consumed: string[] = [];
  const config: McpOAuthRoutesConfig = {
    store,
    publicBaseUrl: BASE,
    bootstrapCodeHash: sha256Hex(BOOTSTRAP),
    consumeBootstrapCode: (hash: string) => { consumed.push(hash); },
    ...(options.provider ? { accessSetup: options.provider } : {}),
  };
  return { config, consumed };
}

async function consentPage(config: McpOAuthRoutesConfig) {
  const authUrl =
    `/oauth/authorize?client_id=${CLIENT_ID}&redirect_uri=${encodeURIComponent(REDIRECT_URI)}` +
    `&code_challenge=${pkceChallenge()}&code_challenge_method=S256&state=st1&scope=mcp%3Atools`;
  const page = await handleOAuthRoute(getReq(authUrl), config);
  expect(page.statusCode).toBe(200);
  const requestId = /name="request_id" value="([^"]+)"/.exec(page.body)?.[1];
  expect(requestId).toBeTruthy();
  return { page, requestId: requestId as string };
}

async function openSetupStep(config: McpOAuthRoutesConfig) {
  const { requestId } = await consentPage(config);
  const step = await handleOAuthRoute(
    postReq(
      "/oauth/authorize",
      `request_id=${requestId}&bootstrap_code=${BOOTSTRAP}&decision=approve&setup=1`,
    ),
    config,
  );
  expect(step.statusCode).toBe(200);
  const ticket = /name="ticket" value="([^"]+)"/.exec(step.body)?.[1];
  expect(ticket).toBeTruthy();
  return { step, ticket: ticket as string, requestId };
}

describe("MCP OAuth access setup step", () => {
  beforeEach(() => {
    resetAccessSetupTickets();
  });

  it("renders the setup opt-in only when a provider is configured", async () => {
    const store = new McpOAuthStore();
    store.registerClient(CLIENT_ID, [REDIRECT_URI]);
    const { provider } = makeProvider();
    const withProvider = await consentPage(makeConfig(store, { provider }).config);
    expect(withProvider.page.body).toContain('name="setup" value="1"');

    const store2 = new McpOAuthStore();
    store2.registerClient(CLIENT_ID, [REDIRECT_URI]);
    const withoutProvider = await consentPage(makeConfig(store2).config);
    expect(withoutProvider.page.body).not.toContain('name="setup"');
  });

  it("keeps the legacy immediate redirect when the setup field is absent", async () => {
    const store = new McpOAuthStore();
    store.registerClient(CLIENT_ID, [REDIRECT_URI]);
    const { provider, applied } = makeProvider();
    const { config, consumed } = makeConfig(store, { provider });
    const { requestId } = await consentPage(config);
    const approve = await handleOAuthRoute(
      postReq("/oauth/authorize", `request_id=${requestId}&bootstrap_code=${BOOTSTRAP}&decision=approve`),
      config,
    );
    expect(approve.statusCode).toBe(302);
    expect(new URL(approve.headers["Location"]).searchParams.get("code")).toBeTruthy();
    expect(applied).toHaveLength(0);
    expect(consumed).toHaveLength(1);
    expect(getAccessSetupTicketCount()).toBe(0);
  });

  it("shows the setup page after a valid code without consuming it yet", async () => {
    const store = new McpOAuthStore();
    store.registerClient(CLIENT_ID, [REDIRECT_URI]);
    const { provider } = makeProvider();
    const { config, consumed } = makeConfig(store, { provider });
    const { step } = await openSetupStep(config);
    expect(step.headers["Content-Type"]).toContain("text/html");
    expect(step.body).toContain("Project access");
    expect(step.body).toContain("Active rules");
    expect(step.body).toContain("SuperAgent");
    expect(consumed).toHaveLength(0);
    expect(getAccessSetupTicketCount()).toBe(1);
  });

  it("binds grants to the pending client id, never to a form field", async () => {
    const store = new McpOAuthStore();
    store.registerClient(CLIENT_ID, [REDIRECT_URI]);
    const { provider, applied } = makeProvider();
    const { config, consumed } = makeConfig(store, { provider });
    const { ticket } = await openSetupStep(config);
    const body = [
      `ticket=${ticket}`,
      "decision=apply",
      "project=superagent",
      "cap:superagent=read",
      "cap:superagent=write",
      "rule=superagent",
      "client_id=evil-client",
    ].join("&");
    const finish = await handleOAuthRoute(postReq("/oauth/authorize/setup", body), config);
    expect(finish.statusCode).toBe(302);
    expect(new URL(finish.headers["Location"]).searchParams.get("code")).toBeTruthy();
    expect(applied).toHaveLength(1);
    expect(applied[0].clientId).toBe(CLIENT_ID);
    expect(applied[0].grants).toEqual([{ projectId: "superagent", capabilities: ["read", "write"] }]);
    expect(applied[0].ruleRoots).toEqual([PROJECT_ROOT]);
    expect(consumed).toHaveLength(1);
    expect(getAccessSetupTicketCount()).toBe(0);
  });

  it("rejects a forged ticket and refuses to reuse a consumed one", async () => {
    const store = new McpOAuthStore();
    store.registerClient(CLIENT_ID, [REDIRECT_URI]);
    const { provider } = makeProvider();
    const { config } = makeConfig(store, { provider });
    const forged = await handleOAuthRoute(
      postReq("/oauth/authorize/setup", "ticket=setup_deadbeef&decision=skip"),
      config,
    );
    expect(forged.statusCode).toBe(400);

    const { ticket } = await openSetupStep(config);
    const first = await handleOAuthRoute(
      postReq("/oauth/authorize/setup", `ticket=${ticket}&decision=skip`),
      config,
    );
    expect(first.statusCode).toBe(302);
    const replay = await handleOAuthRoute(
      postReq("/oauth/authorize/setup", `ticket=${ticket}&decision=skip`),
      config,
    );
    expect(replay.statusCode).toBe(400);
  });

  it("denies the connection from the setup page without granting anything", async () => {
    const store = new McpOAuthStore();
    store.registerClient(CLIENT_ID, [REDIRECT_URI]);
    const { provider, applied } = makeProvider();
    const { config, consumed } = makeConfig(store, { provider });
    const { ticket } = await openSetupStep(config);
    const denied = await handleOAuthRoute(
      postReq("/oauth/authorize/setup", `ticket=${ticket}&decision=deny&project=superagent&cap:superagent=read`),
      config,
    );
    expect(denied.statusCode).toBe(400);
    expect(applied).toHaveLength(0);
    expect(consumed).toHaveLength(1);
    expect(getAccessSetupTicketCount()).toBe(0);
  });

  it("re-renders the setup step and keeps the ticket when a selection is invalid", async () => {
    const store = new McpOAuthStore();
    store.registerClient(CLIENT_ID, [REDIRECT_URI]);
    const { provider, applied } = makeProvider();
    const { config, consumed } = makeConfig(store, { provider });
    const { ticket } = await openSetupStep(config);
    const invalid = await handleOAuthRoute(
      postReq("/oauth/authorize/setup", `ticket=${ticket}&decision=apply&project=unknown&cap:unknown=read`),
      config,
    );
    expect(invalid.statusCode).toBe(400);
    expect(invalid.body).toContain("Unknown project");
    expect(applied).toHaveLength(0);
    expect(consumed).toHaveLength(0);
    const freshTicket = /name="ticket" value="([^"]+)"/.exec(invalid.body)?.[1];
    expect(freshTicket).toBeTruthy();
  });

  it("expires tickets after the setup TTL", () => {
    const now = 1_700_000_000_000;
    const setup = createAccessSetupTicket(
      { requestId: "req_1", clientId: CLIENT_ID, bootstrapHash: sha256Hex(BOOTSTRAP) },
      now,
    );
    expect(readAccessSetupTicket(setup.ticket, now + 1000)).not.toBeNull();
    expect(readAccessSetupTicket(setup.ticket, now + ACCESS_SETUP_TTL_MS + 1)).toBeNull();
    resetAccessSetupTickets();
  });

  it("keeps one live ticket per pending request", async () => {
    const store = new McpOAuthStore();
    store.registerClient(CLIENT_ID, [REDIRECT_URI]);
    const { provider } = makeProvider();
    const { config } = makeConfig(store, { provider });
    const { requestId } = await consentPage(config);
    const first = await handleOAuthRoute(
      postReq("/oauth/authorize", `request_id=${requestId}&bootstrap_code=${BOOTSTRAP}&decision=approve&setup=1`),
      config,
    );
    const second = await handleOAuthRoute(
      postReq("/oauth/authorize", `request_id=${requestId}&bootstrap_code=${BOOTSTRAP}&decision=approve&setup=1`),
      config,
    );
    const firstTicket = /name="ticket" value="([^"]+)"/.exec(first.body)?.[1];
    const secondTicket = /name="ticket" value="([^"]+)"/.exec(second.body)?.[1];
    expect(firstTicket).toBeTruthy();
    expect(secondTicket).toBeTruthy();
    expect(firstTicket).not.toBe(secondTicket);
    expect(getAccessSetupTicketCount()).toBe(1);
    expect(readAccessSetupTicket(firstTicket as string)).toBeNull();
  });
});
