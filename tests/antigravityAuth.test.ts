import { afterAll, describe, expect, it } from "vitest";
import {
  ANTIGRAVITY_DEFAULT_PROJECT_ID,
  ANTIGRAVITY_REDIRECT_URI,
  ANTIGRAVITY_SYSTEM_INSTRUCTION,
  buildAuthorizeUrl,
  clearAntigravitySession,
  createAntigravityFetch,
  exchangeCodeForTokens,
  fetchAntigravityModels,
  getValidAntigravityAccessToken,
  loadAntigravitySession,
  refreshAntigravitySession,
  resolveAntigravityProject,
  saveAntigravitySession,
} from "../src/core/antigravityAuth.js";

afterAll(() => {
  clearAntigravitySession();
});

function saveFreshSession(overrides: Record<string, unknown> = {}) {
  saveAntigravitySession({
    accessToken: "cached-token",
    refreshToken: "rt-1",
    email: "user@example.com",
    projectId: "proj-1",
    expiresAt: Date.now() + 3600_000,
    ...(overrides as any),
  });
}

describe("Antigravity authorize URL", () => {
  it("builds a Google OAuth URL with PKCE, offline access and consent", () => {
    const url = buildAuthorizeUrl({ codeChallenge: "challenge-abc", state: "state-xyz" });
    expect(url.origin + url.pathname).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    expect(url.searchParams.get("response_type")).toBe("code");
    expect(url.searchParams.get("redirect_uri")).toBe(ANTIGRAVITY_REDIRECT_URI);
    expect(url.searchParams.get("code_challenge")).toBe("challenge-abc");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("state")).toBe("state-xyz");
    expect(url.searchParams.get("access_type")).toBe("offline");
    expect(url.searchParams.get("prompt")).toBe("consent");
    expect(url.searchParams.get("scope")).toContain("https://www.googleapis.com/auth/cloud-platform");
    expect(url.searchParams.get("client_id")).toContain(".apps.googleusercontent.com");
  });
});

describe("Antigravity token exchange + project resolution", () => {
  function routingFetch(routes: Record<string, (url: string, init: any) => any>) {
    return (async (input: any, init: any) => {
      const url = String(input);
      for (const [needle, handler] of Object.entries(routes)) {
        if (url.includes(needle)) return handler(url, init);
      }
      throw new Error(`unexpected fetch ${url}`);
    }) as any;
  }

  const tokenOk = {
    ok: true,
    status: 200,
    json: async () => ({ access_token: "acc-1", refresh_token: "ref-1", expires_in: 3600 }),
  };

  it("exchanges code with verifier + client credentials and reads userinfo email", async () => {
    let tokenBody = "";
    const fetchFn = routingFetch({
      "oauth2.googleapis.com/token": async (_u, init) => {
        tokenBody = String(init.body);
        return tokenOk;
      },
      "userinfo": async () => ({ ok: true, status: 200, json: async () => ({ email: "me@example.com" }) }),
    });

    const tokens = await exchangeCodeForTokens("code-1", "verifier-1", undefined, fetchFn);
    expect(tokens.accessToken).toBe("acc-1");
    expect(tokens.refreshToken).toBe("ref-1");
    expect(tokens.email).toBe("me@example.com");
    const params = new URLSearchParams(tokenBody);
    expect(params.get("grant_type")).toBe("authorization_code");
    expect(params.get("code")).toBe("code-1");
    expect(params.get("code_verifier")).toBe("verifier-1");
    expect(params.get("redirect_uri")).toBe(ANTIGRAVITY_REDIRECT_URI);
    expect(params.get("client_id")).toBeTruthy();
    expect(params.get("client_secret")).toBeTruthy();
  });

  it("resolveAntigravityProject returns the managed project from loadCodeAssist", async () => {
    const fetchFn = routingFetch({
      "loadCodeAssist": async (_u, init) => {
        expect(String(init.headers?.["User-Agent"] || init.headers?.get?.("User-Agent") || "")).toContain("antigravity/hub/");
        return {
          ok: true,
          status: 200,
          json: async () => ({
            cloudaicompanionProject: { id: "managed-1" },
            allowedTiers: [{ id: "free-tier", isDefault: true }],
          }),
        };
      },
    });
    await expect(resolveAntigravityProject("acc-1", fetchFn)).resolves.toBe("managed-1");
  });

  it("resolveAntigravityProject onboards when loadCodeAssist has no project", async () => {
    const fetchFn = routingFetch({
      "loadCodeAssist": async () => ({
        ok: true,
        status: 200,
        json: async () => ({ allowedTiers: [{ id: "free-tier", isDefault: true }] }),
      }),
      "onboardUser": async (_u, init) => {
        const body = JSON.parse(String(init.body));
        expect(body.tier_id).toBe("free-tier");
        return {
          ok: true,
          status: 200,
          json: async () => ({ done: true, response: { cloudaicompanionProject: "onboarded-1" } }),
        };
      },
    });
    await expect(resolveAntigravityProject("acc-1", fetchFn)).resolves.toBe("onboarded-1");
  });

  it("resolveAntigravityProject falls back to the default project when both calls fail", async () => {
    const fetchFn = routingFetch({
      "loadCodeAssist": async () => ({ ok: false, status: 500, text: async () => "boom", json: async () => ({}) }),
      "onboardUser": async () => ({ ok: false, status: 500, text: async () => "boom", json: async () => ({}) }),
    });
    await expect(resolveAntigravityProject("acc-1", fetchFn)).resolves.toBe(ANTIGRAVITY_DEFAULT_PROJECT_ID);
  });

  it("refresh exchanges the refresh token and persists rotated tokens", async () => {
    saveAntigravitySession({
      accessToken: "stale",
      refreshToken: "rt-old",
      projectId: "proj-1",
      expiresAt: Date.now() - 1000,
    });
    const fetchFn = routingFetch({
      "oauth2.googleapis.com/token": async () => ({
        ok: true,
        status: 200,
        json: async () => ({ access_token: "acc-2", refresh_token: "rt-new", expires_in: 3600 }),
      }),
    });
    const session = loadAntigravitySession();
    const refreshed = await refreshAntigravitySession(session!, fetchFn);
    expect(refreshed.accessToken).toBe("acc-2");
    expect(refreshed.refreshToken).toBe("rt-new");
    expect(refreshed.projectId).toBe("proj-1");
    expect(loadAntigravitySession()?.accessToken).toBe("acc-2");
  });

  it("getValidAntigravityAccessToken returns the cached token when fresh", async () => {
    saveFreshSession();
    const fetchFn = (async () => { throw new Error("fetch must not be called for a fresh token"); }) as any;
    await expect(getValidAntigravityAccessToken(fetchFn)).resolves.toBe("cached-token");
  });
});

describe("Antigravity model catalog", () => {
  it("fetchAntigravityModels returns picker order from agentModelSorts, filtering disabled", async () => {
    saveFreshSession();
    const fetchFn = (async (input: any, init: any) => {
      const url = String(input);
      expect(url).toContain("daily-cloudcode-pa.googleapis.com");
      expect(url).toContain("v1internal:fetchAvailableModels");
      const headers = new Headers(init?.headers || undefined);
      expect(headers.get("Authorization")).toBe("Bearer cached-token");
      expect(headers.get("User-Agent")).toContain("antigravity/hub/");
      expect(JSON.parse(String(init.body)).project).toBe("proj-1");
      return {
        ok: true,
        status: 200,
        json: async () => ({
          models: {
            "b-model": { displayName: "B", disabled: true },
            "a-model": { displayName: "A" },
            "c-model": { displayName: "C" },
          },
          agentModelSorts: [{ groups: [{ modelIds: ["c-model", "a-model", "b-model"] }] }],
        }),
      };
    }) as any;

    await expect(fetchAntigravityModels(fetchFn)).resolves.toEqual(["c-model", "a-model"]);
  });

  it("fetchAntigravityModels without sorts returns enabled model keys in order", async () => {
    saveFreshSession();
    const fetchFn = (async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        models: {
          "m1": {},
          "m2": { disabled: true },
          "m3": {},
        },
      }),
    })) as any;
    await expect(fetchAntigravityModels(fetchFn)).resolves.toEqual(["m1", "m3"]);
  });
});

describe("createAntigravityFetch transform", () => {
  it("rewrites Google provider requests to v1internal with auth, hub UA, wrapper body and system prepend", async () => {
    saveFreshSession();
    let seenUrl = "";
    let seenInit: any;
    const inner = (async (input: any, init: any) => {
      seenUrl = String(input);
      seenInit = init;
      return { ok: true, status: 200, json: async () => ({}) };
    }) as any;

    const sdkBody = {
      contents: [{ role: "user", parts: [{ text: "hello" }] }],
      systemInstruction: { parts: [{ text: "SYS-PROMPT" }] },
      generationConfig: { candidateCount: 1 },
    };
    await createAntigravityFetch(inner)(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-3-pro:streamGenerateContent?alt=sse&key=dummy",
      {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": "dummy", "x-goog-user-project": "zzz" },
        body: JSON.stringify(sdkBody),
      },
    );

    expect(seenUrl).toBe("https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse");
    const headers = new Headers(seenInit.headers);
    expect(headers.get("Authorization")).toBe("Bearer cached-token");
    expect(headers.get("User-Agent")).toContain("antigravity/hub/");
    expect(headers.get("x-goog-api-key")).toBeNull();
    expect(headers.get("x-goog-user-project")).toBeNull();

    const wrapped = JSON.parse(seenInit.body);
    expect(wrapped.project).toBe("proj-1");
    expect(wrapped.model).toBe("gemini-3-pro");
    expect(wrapped.requestType).toBe("agent");
    expect(wrapped.userAgent).toBe("antigravity");
    expect(wrapped.requestId).toMatch(/^agent-/);
    expect(wrapped.request.contents).toEqual(sdkBody.contents);
    expect(typeof wrapped.request.sessionId).toBe("string");
    expect(wrapped.request.sessionId.length).toBeGreaterThan(0);
    const sysText = wrapped.request.systemInstruction.parts[0].text;
    expect(sysText).toContain(ANTIGRAVITY_SYSTEM_INSTRUCTION);
    expect(sysText).toContain("SYS-PROMPT");
  });

  it("preserves the non-streaming generateContent action without alt=sse", async () => {
    saveFreshSession();
    let seenUrl = "";
    const inner = (async (input: any) => { seenUrl = String(input); return { ok: true, status: 200, json: async () => ({}) }; }) as any;
    await createAntigravityFetch(inner)(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-3-flash:generateContent",
      { method: "POST", headers: {}, body: JSON.stringify({ contents: [] }) },
    );
    expect(seenUrl).toBe("https://daily-cloudcode-pa.googleapis.com/v1internal:generateContent");
  });

  it("passes non-Google URLs through untouched", async () => {
    saveFreshSession();
    let seenUrl = "";
    let seenInit: any;
    const inner = (async (input: any, init: any) => { seenUrl = String(input); seenInit = init; return { ok: true }; }) as any;
    await createAntigravityFetch(inner)("https://example.com/other", { method: "GET", headers: { "x-a": "1" } });
    expect(seenUrl).toBe("https://example.com/other");
    expect(new Headers(seenInit.headers).get("Authorization")).toBeNull();
  });
});
