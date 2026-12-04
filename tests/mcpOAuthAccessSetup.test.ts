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
  ACCESS_SETUP_MAX_GRANTS,
  ACCESS_SETUP_MAX_RULE_ROOTS,
  createAccessSetupTicket,
  getAccessSetupTicketCount,
  readAccessSetupTicket,
  resetAccessSetupTickets,
  type AccessSetupApplyInput,
  type McpOAuthAccessSetupProvider,
} from "../src/core/mcp/mcpOAuthAccessSetup.js";
import { accessSetupPage } from "../src/core/mcp/mcpOAuthAccessSetupPage.js";
import { MCP_OAUTH_PAGE_STYLES } from "../src/core/mcp/mcpOAuthPageAssets.js";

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

describe("access setup selection limits", () => {
  function bulkProvider(count: number) {
    const applied: AccessSetupApplyInput[] = [];
    return {
      applied,
      provider: {
        listProjects: () => Array.from({ length: count }, (_, index) => ({
          projectId: `p${index}`,
          name: `Project ${index}`,
          type: "local",
          target: `D:\\dev\\p${index}`,
        })),
        describeActiveRules: () => ({ defaultEffect: "deny" as const, ruleCount: 0, coveredRoots: [] }),
        apply: (input: AccessSetupApplyInput) => {
          applied.push(input);
          return { grants: input.grants, ruleRequests: input.ruleRoots.length };
        },
      } satisfies McpOAuthAccessSetupProvider,
    };
  }

  async function submitAll(count: number) {
    const store = new McpOAuthStore();
    store.registerClient(CLIENT_ID, [REDIRECT_URI]);
    const { provider, applied } = bulkProvider(count);
    const { config } = makeConfig(store, { provider });
    const { ticket } = await openSetupStep(config);
    const parts = [`ticket=${ticket}`, "decision=apply"];
    for (let index = 0; index < count; index += 1) {
      parts.push(`project=p${index}`, `cap:p${index}=read`);
    }
    const finish = await handleOAuthRoute(postReq("/oauth/authorize/setup", parts.join("&")), config);
    return { finish, applied };
  }

  it("grants every project when the registry holds more than sixteen", async () => {
    // Regression: an 18-project registry made "Select all" fail with
    // "Too many projects selected at once." because the cap was 16.
    const { finish, applied } = await submitAll(18);
    expect(finish.statusCode).toBe(302);
    expect(applied).toHaveLength(1);
    expect(applied[0].grants).toHaveLength(18);
  });

  it("still bounds one authorization and says how many were selected", async () => {
    const store = new McpOAuthStore();
    store.registerClient(CLIENT_ID, [REDIRECT_URI]);
    const { provider } = bulkProvider(ACCESS_SETUP_MAX_GRANTS + 1);
    const { config } = makeConfig(store, { provider });
    const { ticket } = await openSetupStep(config);
    const parts = [`ticket=${ticket}`, "decision=apply"];
    for (let index = 0; index <= ACCESS_SETUP_MAX_GRANTS; index += 1) {
      parts.push(`project=p${index}`, `cap:p${index}=read`);
    }
    const finish = await handleOAuthRoute(postReq("/oauth/authorize/setup", parts.join("&")), config);
    expect(finish.statusCode).toBe(400);
    expect(finish.body).toContain(`You selected ${ACCESS_SETUP_MAX_GRANTS + 1} projects`);
    expect(finish.body).toContain(`at most ${ACCESS_SETUP_MAX_GRANTS}`);
  });

  it("keeps the limit above a realistic registry so Select all never dead-ends", () => {
    expect(ACCESS_SETUP_MAX_GRANTS).toBeGreaterThanOrEqual(64);
    expect(ACCESS_SETUP_MAX_RULE_ROOTS).toBeGreaterThanOrEqual(64);
  });

  it("rejects an over-limit rule queue instead of silently truncating it", async () => {
    const { createDefaultAccessSetupProvider } = await import("../src/core/mcp/mcpOAuthAccessSetup.js");
    const provider = createDefaultAccessSetupProvider();
    const roots = Array.from({ length: ACCESS_SETUP_MAX_RULE_ROOTS + 1 }, (_, index) => `D:\\dev\\p${index}`);
    expect(() => provider.apply({ clientId: "client", grants: [], ruleRoots: roots }))
      .toThrow(/at most \d+ are supported/);
  });
});

describe("access setup page design contract", () => {
  const projects = [
    { projectId: "superagent", name: "SuperAgent", type: "local", target: PROJECT_ROOT },
    { projectId: "t-line", name: "T-Line", type: "local", target: "D:\\dev\\t-line" },
  ];
  const render = (extra: Record<string, unknown> = {}) => accessSetupPage({
    ticket: "setup_deadbeef",
    clientId: "chatgpt-design",
    connectionName: "ChatGPT - Laptop",
    projects,
    rules: { defaultEffect: "deny", ruleCount: 4, coveredRoots: ["D:\\dev\\t-line"] },
    ...extra,
  } as Parameters<typeof accessSetupPage>[0]);

  it("resolves every color to a declared page token", () => {
    const html = render();
    const style = html.slice(html.indexOf("<style>"), html.indexOf("</style>"));
    const declared = new Set([...style.matchAll(/(--[a-z0-9-]+)\s*:/gi)].map(match => match[1]));
    // `--i` is the per-card stagger index set inline on each card, not a color token.
    const used = new Set([...style.matchAll(/var\((--[a-z0-9-]+)/gi)].map(match => match[1]).filter(token => token !== "--i"));
    expect([...used].filter(token => !declared.has(token))).toEqual([]);
    const sharedHex = (MCP_OAUTH_PAGE_STYLES.match(/#[0-9a-f]{3,8}\b/gi) || []).length;
    const renderedHex = (style.match(/#[0-9a-f]{3,8}\b/gi) || []).length;
    expect(renderedHex).toBe(sharedHex);
  });

  it("renders componentized controls instead of raw native inputs", () => {
    const html = render();
    expect(html).not.toContain("<select");
    expect(html).not.toContain("<input type=\"checkbox\">");
    expect((html.match(/class="sr-only" type="checkbox"/g) || []).length).toBeGreaterThanOrEqual(9);
    expect(html).toContain('class="chip"');
    expect(html).toContain('class="switch"');
    expect(html).toContain('class="check"');
  });

  it("keeps all three actions at one optical height and bound to the form", () => {
    const html = render();
    // The bulk toolbar adds buttons too, so scope the assertion to the action bar.
    const footer = html.slice(html.indexOf('<footer class="setup-actions">'));
    const buttons = [...footer.matchAll(/<button[^>]*>/g)].map(match => match[0]);
    expect(buttons).toHaveLength(3);
    for (const button of buttons) expect(button).toContain('form="setup-form"');
    expect(html).toMatch(/\.setup-actions \.btn \{[^}]*height: 40px/);
  });

  it("uses uniform perimeters instead of thick asymmetric left borders", () => {
    expect(render()).not.toMatch(/border-left:\s*\d*[2-9]px/);
  });

  it("fills an odd trailing card instead of leaving an empty grid cell", () => {
    const html = render();
    expect(html).toMatch(/\.project-grid > \.project-card:last-child:nth-child\(odd\) \{[\s\S]*?grid-column: 1 \/ -1/);
    expect(html).toMatch(/grid-auto-rows: 1fr/);
  });

  it("ships an opt-in bulk selector that never submits the form", () => {
    const html = render();
    expect(html).toContain('id="bulk-bar" hidden');
    expect((html.match(/class="bulk-btn bulk-cap"/g) || []).length).toBe(7);
    const bulkButtons = [...html.matchAll(/<button[^>]*data-bulk="[^"]*"[^>]*>/g)].map(match => match[0]);
    expect(bulkButtons.length).toBe(11);
    for (const button of bulkButtons) expect(button).toContain('type="button"');
    expect(html).toContain('aria-live="polite"');
  });

  it("offers read-only and full capability presets", () => {
    const html = render();
    expect(html).toContain('data-bulk="preset:read"');
    expect(html).toContain('data-bulk="preset:full"');
    expect(html).toMatch(/read: \['read', 'planning'\]/);
    expect(html).toMatch(/full: \['read', 'write', 'execute', 'git', 'worktree', 'planning', 'chain'\]/);
    // A preset must never widen access silently: it only rewrites checkbox state.
    expect(html).not.toMatch(/preset:[\s\S]{0,400}fetch\(/);
  });

  it("keeps the form usable when the page script never runs", () => {
    const html = render();
    // The bar is hidden by the attribute and the page CSS must not resurrect it.
    expect(html).toMatch(/\.bulk-bar\[hidden\] \{ display: none; \}/);
    // Revealing it is the script's only chance; the form itself carries no JS dependency.
    expect(html).toContain("bar.hidden = false;");
    expect(html).toContain('action="/oauth/authorize/setup"');
  });

  it("keeps small text on WCAG AA tokens", () => {
    // --text-dim measures 3.53:1 on the card surface; every small label must use
    // --text-muted (6.55:1) or a stronger token instead.
    const html = render();
    for (const selector of [".project-path", ".section-head p", ".ribbon-key", ".rule-row"]) {
      const block = new RegExp(selector.replace(".", "\\.") + " \\{[^}]*\\}");
      const match = html.match(block);
      expect(match, `${selector} block missing`).not.toBeNull();
      expect(match![0]).not.toContain("var(--text-dim)");
    }
  });

  it("surfaces the error above the form and keeps selection state visible", () => {
    const html = render({ error: "Unknown project 'x'." });
    expect(html).toContain('role="alert"');
    expect(html).toContain("Unknown project");
    expect(html.indexOf('class="setup-error"')).toBeLessThan(html.indexOf('class="project-grid"'));
    expect(html).toContain(":has(input[name=\"project\"]:checked)");
    expect(html).not.toContain("Lorem ipsum");
  });


});
