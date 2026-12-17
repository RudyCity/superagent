import { afterAll, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
  buildAuthorizeUrl,
  clearChatGPTSession,
  createChatGPTFetch,
  decodeJwtPayload,
  exchangeCodeForTokens,
  extractChatGPTAccountId,
  fetchChatGPTModelCatalog,
  fetchChatGPTModels,
  generateCodeChallenge,
  generateCodeVerifier,
  generateState,
  getValidChatGPTAccessToken,
  loginWithChatGPT,
  refreshChatGPTSession,
  saveChatGPTSession,
  type ChatGPTSession,
} from "../src/core/chatgptAuth.js";
import { fetchModelsForProvider, getFallbackModels, resolveTestModel } from "../src/core/loginWizardLogic.js";

function b64url(input: string): string {
  return Buffer.from(input, "utf-8")
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

function makeJwt(payload: Record<string, unknown>): string {
  return `${b64url(JSON.stringify({ alg: "none" }))}.${b64url(JSON.stringify(payload))}.sig`;
}

function tokenResponseJson(overrides: Record<string, unknown> = {}) {
  const exp = Math.floor(Date.now() / 1000) + 3600;
  return {
    access_token: makeJwt({ exp, sub: "user-1" }),
    refresh_token: "rt-1",
    id_token: makeJwt({
      email: "user@example.com",
      exp,
      "https://api.openai.com/auth": { chatgpt_account_id: "acct-123" },
    }),
    expires_in: 3600,
    ...overrides,
  };
}

afterAll(() => {
  clearChatGPTSession();
});

describe("ChatGPT OAuth PKCE helpers", () => {
  it("generates a verifier and derives the RFC 7636 S256 challenge", () => {
    const verifier = generateCodeVerifier();
    expect(verifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
    // RFC 7636 Appendix B test vector
    expect(generateCodeChallenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk")).toBe(
      "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
    );
    expect(generateState()).toMatch(/^[A-Za-z0-9_-]+$/);
  });

  it("builds the authorize URL with PKCE S256 params", () => {
    const url = buildAuthorizeUrl({ codeChallenge: "challenge-1", state: "state-1" });
    expect(url.origin + url.pathname).toContain("auth.openai.com");
    expect(url.searchParams.get("response_type")).toBe("code");
    expect(url.searchParams.get("code_challenge")).toBe("challenge-1");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("state")).toBe("state-1");
    expect(url.searchParams.get("redirect_uri")).toContain("localhost:1455");
    expect(url.searchParams.get("scope")).toContain("openid");
  });
});

describe("ChatGPT JWT helpers", () => {
  it("decodes payloads and extracts the account id from nested and flat claims", () => {
    const nested = makeJwt({ "https://api.openai.com/auth": { chatgpt_account_id: "acct-nested" } });
    expect(decodeJwtPayload(nested)?.sub).toBeUndefined();
    expect(extractChatGPTAccountId(nested)).toBe("acct-nested");
    expect(extractChatGPTAccountId(makeJwt({ chatgpt_account_id: "acct-flat" }))).toBe("acct-flat");
    expect(extractChatGPTAccountId("not-a-jwt")).toBeUndefined();
    expect(extractChatGPTAccountId(undefined)).toBeUndefined();
    expect(decodeJwtPayload("garbage")).toBeNull();
  });
});

describe("ChatGPT token exchange / refresh", () => {
  it("exchanges a code for tokens and derives account id + email", async () => {
    let capturedBody = "";
    const fetchFn = (async (_url: any, init: any) => {
      capturedBody = String(init?.body ?? "");
      return { ok: true, status: 200, json: async () => tokenResponseJson() };
    }) as any;

    const session = await exchangeCodeForTokens("code-1", "verifier-1", undefined, fetchFn);
    expect(capturedBody).toContain("grant_type=authorization_code");
    expect(capturedBody).toContain("code=code-1");
    expect(capturedBody).toContain("code_verifier=verifier-1");
    expect(session.accountId).toBe("acct-123");
    expect(session.email).toBe("user@example.com");
    expect(session.refreshToken).toBe("rt-1");
    expect(session.expiresAt).toBeGreaterThan(Date.now());
  });

  it("refreshes an expired session and preserves the refresh token when omitted", async () => {
    const old: ChatGPTSession = {
      accessToken: "old-token",
      refreshToken: "rt-old",
      accountId: "acct-123",
      email: "user@example.com",
      expiresAt: Date.now() - 1000,
    };
    const fetchFn = (async (_url: any, init: any) => {
      const body = String(init?.body ?? "");
      expect(body).toContain("grant_type=refresh_token");
      expect(body).toContain("refresh_token=rt-old");
      const json = tokenResponseJson();
      delete (json as any).refresh_token;
      return { ok: true, status: 200, json: async () => json };
    }) as any;

    const refreshed = await refreshChatGPTSession(old, fetchFn);
    expect(refreshed.accessToken).not.toBe("old-token");
    expect(refreshed.refreshToken).toBe("rt-old");
  });

  it("returns the cached access token without refreshing when still valid", async () => {
    saveChatGPTSession({
      accessToken: "cached-token",
      refreshToken: "rt-1",
      accountId: "acct-123",
      expiresAt: Date.now() + 3600_000,
    });
    const fetchFn = (async () => {
      throw new Error("fetch must not be called for a fresh token");
    }) as any;
    await expect(getValidChatGPTAccessToken(fetchFn)).resolves.toBe("cached-token");
  });

  it("createChatGPTFetch injects Authorization + account headers", async () => {
    saveChatGPTSession({
      accessToken: "cached-token",
      refreshToken: "rt-1",
      accountId: "acct-123",
      expiresAt: Date.now() + 3600_000,
    });
    let seenHeaders: Headers | undefined;
    const inner = (async (_input: any, init: any) => {
      seenHeaders = init?.headers as Headers;
      return { ok: true };
    }) as any;
    await createChatGPTFetch(inner)("https://chatgpt.com/backend-api/codex/responses", { method: "POST" });
    expect(seenHeaders?.get("Authorization")).toBe("Bearer cached-token");
    expect(seenHeaders?.get("ChatGPT-Account-Id")).toBe("acct-123");
    expect(seenHeaders?.get("originator")).toBe("superagent");
  });

  it("createChatGPTFetch forces store:false on Responses JSON bodies (Codex backend requirement)", async () => {
    saveChatGPTSession({
      accessToken: "cached-token",
      refreshToken: "rt-1",
      accountId: "acct-123",
      expiresAt: Date.now() + 3600_000,
    });
    let seenBody: any;
    const inner = (async (_input: any, init: any) => {
      seenBody = init?.body;
      return { ok: true };
    }) as any;
    const payload = JSON.stringify({ model: "gpt-6-luna", input: "hi", max_output_tokens: 10, temperature: 0, top_p: 1 });
    await createChatGPTFetch(inner)("https://chatgpt.com/backend-api/codex/responses", { method: "POST", body: payload });
    const parsed = JSON.parse(seenBody);
    expect(parsed.store).toBe(false);
    expect(parsed.model).toBe("gpt-6-luna");
    expect(parsed.temperature).toBeUndefined();
    expect(parsed.top_p).toBeUndefined();
    expect(parsed.max_output_tokens).toBe(16);
  });

  it("createChatGPTFetch drops strict:true from function tools and closes object schemas (Codex backend strict-schema rejection)", async () => {
    saveChatGPTSession({
      accessToken: "cached-token",
      refreshToken: "rt-1",
      accountId: "acct-123",
      expiresAt: Date.now() + 3600_000,
    });
    let seenBody: any;
    const inner = (async (_input: any, init: any) => {
      seenBody = init?.body;
      return { ok: true };
    }) as any;
    const payload = JSON.stringify({
      model: "gpt-6-luna",
      input: "hi",
      tools: [{
        type: "function",
        name: "apply_patch",
        strict: true,
        parameters: {
          type: "object",
          properties: {
            patches: {
              type: "array",
              items: {
                type: "object",
                properties: { filePath: { type: "string" }, patchContent: { type: "string" } },
                required: ["filePath", "patchContent"],
              },
            },
          },
          required: ["patches"],
        },
      }],
    });
    await createChatGPTFetch(inner)("https://chatgpt.com/backend-api/codex/responses", { method: "POST", body: payload });
    const parsed = JSON.parse(seenBody);
    expect(parsed.tools[0].strict).toBeUndefined();
    expect(parsed.tools[0].parameters.additionalProperties).toBe(false);
    expect(parsed.tools[0].parameters.properties.patches.items.additionalProperties).toBe(false);
  });

  it("createChatGPTFetch forces stream:true on Responses bodies and aggregates SSE back to JSON for non-streaming callers", async () => {
    saveChatGPTSession({
      accessToken: "cached-token",
      refreshToken: "rt-1",
      accountId: "acct-123",
      expiresAt: Date.now() + 3600_000,
    });
    let seenBody: any;
    const completedResponse = {
      id: "resp_1",
      object: "response",
      model: "gpt-6-luna",
      status: "completed",
      output: [{ type: "message", content: [{ type: "output_text", text: "OK" }] }],
      output_text: "OK",
      usage: { input_tokens: 3, output_tokens: 1, total_tokens: 4 },
    };
    const sse = [
      `data: ${JSON.stringify({ type: "response.created", response: { id: "resp_1" } })}`,
      `data: ${JSON.stringify({ type: "response.output_text.delta", delta: "OK" })}`,
      `data: ${JSON.stringify({ type: "response.completed", response: completedResponse })}`,
      "data: [DONE]",
      "",
    ].join("\n");
    const inner = (async (_input: any, init: any) => {
      seenBody = init?.body;
      return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
    }) as any;
    const payload = JSON.stringify({ model: "gpt-6-luna", input: "hi", max_output_tokens: 10 });
    const res = await createChatGPTFetch(inner)("https://chatgpt.com/backend-api/codex/responses", { method: "POST", body: payload });
    const sent = JSON.parse(seenBody);
    expect(sent.store).toBe(false);
    expect(sent.stream).toBe(true);
    const json = await res.json();
    expect(json.output_text).toBe("OK");
    expect(json.id).toBe("resp_1");
  });

  it("createChatGPTFetch passes streaming responses through untouched for stream:true callers", async () => {
    saveChatGPTSession({
      accessToken: "cached-token",
      refreshToken: "rt-1",
      accountId: "acct-123",
      expiresAt: Date.now() + 3600_000,
    });
    const sse = `data: ${JSON.stringify({ type: "response.output_text.delta", delta: "OK" })}\n\n`;
    const inner = (async () => new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } })) as any;
    const payload = JSON.stringify({ model: "gpt-6-luna", input: "hi", stream: true });
    const res = await createChatGPTFetch(inner)("https://chatgpt.com/backend-api/codex/responses", { method: "POST", body: payload });
    expect(await res.text()).toBe(sse);
  });

  it("createChatGPTFetch leaves non-Responses bodies untouched", async () => {
    saveChatGPTSession({
      accessToken: "cached-token",
      refreshToken: "rt-1",
      accountId: "acct-123",
      expiresAt: Date.now() + 3600_000,
    });
    let seenBody: any;
    const inner = (async (_input: any, init: any) => {
      seenBody = init?.body;
      return { ok: true };
    }) as any;
    await createChatGPTFetch(inner)("https://chatgpt.com/backend-api/codex/models?client_version=1.0.0", { method: "GET" });
    expect(seenBody).toBeUndefined();
  });
});

describe("ChatGPT provider wiring", () => {
  it("test model tracks the first fallback model, and the fallback list is served when the endpoint is unavailable", async () => {
    expect(resolveTestModel("chatgpt", "")).toBe(getFallbackModels("chatgpt")[0]);
    const models = await fetchModelsForProvider("chatgpt", "", "");
    expect(models).toEqual(getFallbackModels("chatgpt"));
    expect(models).not.toContain("gpt-5-codex");
  });
});

describe("ChatGPT models endpoint", () => {
  function saveTokenSession() {
    saveChatGPTSession({
      accessToken: "cached-token",
      refreshToken: "rt-1",
      accountId: "acct-123",
      expiresAt: Date.now() + 3600_000,
    });
  }

  function catalogFetch(models: any[], capture?: { url?: string }) {
    return (async (input: any) => {
      if (capture) capture.url = String(input);
      return {
        ok: true,
        status: 200,
        json: async () => ({ models }),
      };
    }) as any;
  }

  it("fetchChatGPTModels returns list-visible supported slugs sorted by priority, with client_version param", async () => {
    saveTokenSession();
    const capture: { url?: string } = {};
    const fetchFn = catalogFetch([
      { slug: "b-hidden", visibility: "hide", supported_in_api: true, priority: 1 },
      { slug: "a-list", visibility: "list", supported_in_api: true, priority: 3 },
      { slug: "c-list", visibility: "list", supported_in_api: true, priority: 2 },
      { slug: "d-unsupported", visibility: "list", supported_in_api: false, priority: 0 },
    ], capture);

    await expect(fetchChatGPTModels(fetchFn)).resolves.toEqual(["c-list", "a-list"]);
    expect(capture.url).toContain("/backend-api/codex/models?");
    expect(capture.url).toContain("client_version=");
  });

  it("fetchChatGPTModels falls back to all supported models when none are list-visible", async () => {
    saveTokenSession();
    const fetchFn = catalogFetch([
      { slug: "b-hidden", visibility: "hide", supported_in_api: true, priority: 2 },
      { slug: "a-hidden", visibility: "hide", supported_in_api: true, priority: 1 },
      { slug: "off", visibility: "hide", supported_in_api: false, priority: 0 },
    ]);

    await expect(fetchChatGPTModels(fetchFn)).resolves.toEqual(["a-hidden", "b-hidden"]);
  });

  it("fetchChatGPTModelCatalog carries context_window through", async () => {
    saveTokenSession();
    const fetchFn = catalogFetch([
      { slug: "gpt-6-luna", visibility: "list", supported_in_api: true, priority: 2, context_window: 272000 },
    ]);

    const catalog = await fetchChatGPTModelCatalog(fetchFn);
    expect(catalog).toHaveLength(1);
    expect(catalog[0].slug).toBe("gpt-6-luna");
    expect(catalog[0].contextWindow).toBe(272000);
  });

  it("fetchChatGPTModels rejects on HTTP error so callers can fall back", async () => {
    saveTokenSession();
    const fetchFn = (async () => ({
      ok: false,
      status: 400,
      json: async () => ({ error: { message: "bad request" } }),
    })) as any;

    await expect(fetchChatGPTModels(fetchFn)).rejects.toThrow(/HTTP 400/);
  });
});

describe("ChatGPT browser login callback listener", () => {
  /** Binds a real HTTP server so the port is genuinely occupied (never a mock). */
  function occupyPort(port: number): Promise<{ server: Server; port: number }> {
    return new Promise((resolve, reject) => {
      const server = createServer((_req, res) => res.end("occupied by another app"));
      server.once("error", reject);
      server.listen(port, "127.0.0.1", () => {
        resolve({ server, port: (server.address() as AddressInfo).port });
      });
    });
  }

  async function closeServer(server: Server): Promise<void> {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  async function freePort(): Promise<number> {
    const { server, port } = await occupyPort(0);
    await closeServer(server);
    return port;
  }

  async function waitFor(predicate: () => boolean, timeoutMs = 6000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (predicate()) return;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error("timed out waiting for the login callback listener");
  }

  /** Token endpoint stub: no network, deterministic session payload. */
  const tokenFetch = (() => ({ ok: true, status: 200, json: async () => tokenResponseJson() })) as any;

  it("waits out a port that is still closing and completes the browser callback", async () => {
    const blocker = await occupyPort(0);
    let authorize: URL | undefined;
    const loginPromise = loginWithChatGPT({
      port: blocker.port,
      timeoutMs: 8000,
      openBrowser: () => {},
      onAuthorizeUrl: (url) => {
        authorize = url;
      },
      fetchFn: tokenFetch,
    });
    // The first bind attempt loses to the blocker; release it inside the retry window.
    setTimeout(() => void blocker.server.close(), 150);

    await waitFor(() => Boolean(authorize));
    const state = authorize!.searchParams.get("state")!;
    const res = await fetch(
      `http://127.0.0.1:${blocker.port}/auth/callback?code=auth-code&state=${state}`
    );
    expect(res.status).toBe(200);

    const session = await loginPromise;
    expect(session.accessToken).toBeTruthy();
    expect(session.accountId).toBe("acct-123");
  });

  it("names the occupying application when the port is taken for good", async () => {
    const blocker = await occupyPort(0);
    try {
      let authorize: URL | undefined;
      const error = await loginWithChatGPT({
        port: blocker.port,
        timeoutMs: 8000,
        openBrowser: () => {},
        onAuthorizeUrl: (url) => {
          authorize = url;
        },
        fetchFn: tokenFetch,
      }).then(
        () => null,
        (err: Error) => err
      );

      expect(error).toBeInstanceOf(Error);
      expect(error!.message).toContain(String(blocker.port));
      expect(error!.message).toMatch(/another application that answers HTTP requests/);
      expect(error!.message).toContain("auth.openai.com");
      // The listener never came up, so no sign-in URL should be advertised as live.
      expect(authorize).toBeUndefined();
    } finally {
      await closeServer(blocker.server);
    }
  });

  it("supersedes a pending login so a retry is not blocked by this process's own listener", async () => {
    const port = await freePort();
    let firstAuthorize: URL | undefined;
    const first = loginWithChatGPT({
      port,
      timeoutMs: 8000,
      openBrowser: () => {},
      onAuthorizeUrl: (url) => {
        firstAuthorize = url;
      },
      fetchFn: tokenFetch,
    });
    await waitFor(() => Boolean(firstAuthorize));

    let secondAuthorize: URL | undefined;
    const second = loginWithChatGPT({
      port,
      timeoutMs: 8000,
      openBrowser: () => {},
      onAuthorizeUrl: (url) => {
        secondAuthorize = url;
      },
      fetchFn: tokenFetch,
    });

    await expect(first).rejects.toThrow(/newer login attempt/);
    await waitFor(() => Boolean(secondAuthorize));

    const state = secondAuthorize!.searchParams.get("state")!;
    const res = await fetch(`http://127.0.0.1:${port}/auth/callback?code=auth-code&state=${state}`);
    expect(res.status).toBe(200);
    await expect(second).resolves.toMatchObject({ accountId: "acct-123" });
  });
});
