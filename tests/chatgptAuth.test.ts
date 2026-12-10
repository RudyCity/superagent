import { afterAll, describe, expect, it } from "vitest";
import {
  buildAuthorizeUrl,
  clearChatGPTSession,
  createChatGPTFetch,
  decodeJwtPayload,
  exchangeCodeForTokens,
  extractChatGPTAccountId,
  generateCodeChallenge,
  generateCodeVerifier,
  generateState,
  getValidChatGPTAccessToken,
  refreshChatGPTSession,
  saveChatGPTSession,
  type ChatGPTSession,
} from "../src/core/chatgptAuth.js";
import { fetchModelsForProvider, resolveTestModel } from "../src/core/loginWizardLogic.js";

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
});

describe("ChatGPT provider wiring", () => {
  it("uses gpt-5-codex as the test model and serves static fallback models", async () => {
    expect(resolveTestModel("chatgpt")).toBe("gpt-5-codex");
    const models = await fetchModelsForProvider("chatgpt", "", "");
    expect(models).toContain("gpt-5-codex");
  });
});
