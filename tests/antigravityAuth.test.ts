import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

// Isolate session/cache files from the developer's real config dir:
// saveFreshSession() below must never touch ~/.superagent-r.
const originalConfigDir = process.env.SUPERAGENT_CONFIG_DIR;
const testConfigDir = fs.mkdtempSync(path.join(os.tmpdir(), "sa-antigravity-auth-test-"));
process.env.SUPERAGENT_CONFIG_DIR = testConfigDir;

beforeAll(() => {
  process.env.SUPERAGENT_CONFIG_DIR = testConfigDir;
});
import {
  ANTIGRAVITY_DEFAULT_PROJECT_ID,
  ANTIGRAVITY_REDIRECT_URI,
  ANTIGRAVITY_SKIP_SIGNATURE,
  ANTIGRAVITY_SYSTEM_INSTRUCTION,
  antigravitySignatureSessionKey,
  buildAuthorizeUrl,
  cacheAntigravitySignature,
  clearAntigravitySession,
  clearAntigravitySignatureCache,
  createAntigravityFetch,
  exchangeCodeForTokens,
  fetchAntigravityModels,
  getCachedAntigravitySignature,
  getLastAntigravityThinking,
  getValidAntigravityAccessToken,
  loadAntigravitySession,
  loginWithAntigravity,
  refreshAntigravitySession,
  resolveAntigravityConversationKey,
  resolveAntigravityProject,
  sanitizeAntigravityThinking,
  saveAntigravitySession,
  setLastAntigravityThinking,
} from "../src/core/antigravityAuth.js";
import {
  getPromptCacheSnapshot,
  resetPromptCacheTelemetry,
} from "../src/core/telemetry/promptCacheTelemetry.js";

afterAll(() => {
  clearAntigravitySession();
  clearAntigravitySignatureCache();
  if (originalConfigDir === undefined) delete process.env.SUPERAGENT_CONFIG_DIR;
  else process.env.SUPERAGENT_CONFIG_DIR = originalConfigDir;
  const resolved = path.resolve(testConfigDir);
  if (resolved.startsWith(path.resolve(os.tmpdir()))) {
    try { fs.rmSync(resolved, { recursive: true, force: true }); } catch {}
  }
});

describe("antigravityAuth source encoding", () => {
  it("contains real check/cross marks and no double-encoded mojibake", async () => {
    const fs = await import("node:fs");
    for (const file of ["src/core/antigravityAuth.ts", "src/core/antigravityThinking.ts"]) {
      const text = fs.readFileSync(file, "utf8");
      expect(text).not.toContain("\u00e2\u0153\u2026");
      expect(text).not.toContain("\u00e2\u009d\u0152");
      expect(text).not.toContain("\u00e2\u20ac\u201d");
    }
    const auth = fs.readFileSync("src/core/antigravityAuth.ts", "utf8");
    expect(auth).toContain("\u2705 Antigravity login successful");
    expect(auth).toContain("\u274c Antigravity login failed");
    expect(auth).toContain('"Content-Type": "text/html; charset=utf-8"');
  });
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

describe("Antigravity thinking signature cache", () => {
  it("round-trips signatures and last-thinking per session key", () => {
    clearAntigravitySignatureCache();
    const key = "claude-sonnet-4-6:proj-1:seed-abc";
    expect(getCachedAntigravitySignature(key, "plan text")).toBeUndefined();
    cacheAntigravitySignature(key, "plan text", "sig-" + "x".repeat(60));
    expect(getCachedAntigravitySignature(key, "plan text")).toBe("sig-" + "x".repeat(60));
    expect(getCachedAntigravitySignature(key, "other text")).toBeUndefined();
    expect(getLastAntigravityThinking(key)).toBe("plan text");
    setLastAntigravityThinking(key, "later plan");
    expect(getLastAntigravityThinking(key)).toBe("later plan");
  });

  it("persists signatures to disk across module reloads (restart recovery)", async () => {
    clearAntigravitySignatureCache();
    const key = "claude-sonnet-4-6:proj-1:seed-persist";
    cacheAntigravitySignature(key, "durable plan", "sig-" + "y".repeat(60));
    setLastAntigravityThinking(key, "durable plan");

    vi.resetModules();
    const fresh = await import("../src/core/antigravityAuth.js");
    expect(fresh.getCachedAntigravitySignature(key, "durable plan")).toBe("sig-" + "y".repeat(60));
    expect(fresh.getLastAntigravityThinking(key)).toBe("durable plan");
    fresh.clearAntigravitySignatureCache();
  });

  it("resolveAntigravityConversationKey prefers explicit ids, then deterministic seed", () => {
    expect(resolveAntigravityConversationKey({ sessionId: "sess-9", contents: [] })).toBe("sess-9");
    const payload = {
      systemInstruction: { parts: [{ text: "SYS" }] },
      contents: [{ role: "user", parts: [{ text: "first question" }] }],
    };
    const a = resolveAntigravityConversationKey(payload);
    const b = resolveAntigravityConversationKey(payload);
    expect(a).toBe(b);
    expect(a).toMatch(/^seed-/);
  });
});

describe("sanitizeAntigravityThinking", () => {
  const SESSION = "claude-sonnet-4-6:proj-1:seed-test";

  function basePayload(parts: any[]) {
    return {
      contents: [
        { role: "user", parts: [{ text: "do it" }] },
        { role: "model", parts },
      ],
      generationConfig: { thinkingConfig: { includeThoughts: true } },
    };
  }

  it("claude unsigned thinking + tool call: sentinel on thinking and first functionCall only", () => {
    clearAntigravitySignatureCache();
    const payload = basePayload([
      { thought: true, text: "plan" },
      { functionCall: { name: "f", args: {} } },
      { functionCall: { name: "g", args: {} } },
    ]);
    sanitizeAntigravityThinking(payload, "claude-sonnet-4-6-thinking", SESSION);
    const parts = (payload.contents[1] as any).parts;
    const thinking = parts.find((p: any) => p.thought === true);
    expect(thinking.thoughtSignature).toBe(ANTIGRAVITY_SKIP_SIGNATURE);
    const calls = parts.filter((p: any) => p.functionCall);
    expect(calls[0].thoughtSignature).toBe(ANTIGRAVITY_SKIP_SIGNATURE);
    expect(calls[0].thought_signature).toBe(ANTIGRAVITY_SKIP_SIGNATURE);
    expect(calls[1].thoughtSignature).toBeUndefined();
    expect(calls[1].thought_signature).toBeUndefined();
  });

  it("claude cached signature is restored instead of the sentinel", () => {
    clearAntigravitySignatureCache();
    const real = "real-" + "z".repeat(60);
    cacheAntigravitySignature(SESSION, "plan", real);
    const payload = basePayload([
      { thought: true, text: "plan" },
      { functionCall: { name: "f", args: {} } },
    ]);
    sanitizeAntigravityThinking(payload, "claude-sonnet-4-6-thinking", SESSION);
    const thinking = (payload.contents[1] as any).parts.find((p: any) => p.thought === true);
    expect(thinking.thoughtSignature).toBe(real);
  });

  it("claude tool call without thinking injects last cached thinking with sentinel", () => {
    clearAntigravitySignatureCache();
    setLastAntigravityThinking(SESSION, "earlier plan");
    const payload = basePayload([{ functionCall: { name: "f", args: {} } }]);
    sanitizeAntigravityThinking(payload, "claude-sonnet-4-6-thinking", SESSION);
    const parts = (payload.contents[1] as any).parts;
    expect(parts[0].thought).toBe(true);
    expect(parts[0].text).toBe("earlier plan");
    expect(parts[0].thoughtSignature).toBe(ANTIGRAVITY_SKIP_SIGNATURE);
    expect(parts[1].functionCall.name).toBe("f");
  });

  it("clamps tiny maxOutputTokens budgets that thinking tokens would starve", () => {
    clearAntigravitySignatureCache();
    const payload = basePayload([{ text: "hi" }]);
    (payload as any).generationConfig.maxOutputTokens = 10;
    sanitizeAntigravityThinking(payload, "gemini-4-hydrogen-high", SESSION);
    expect((payload as any).generationConfig.maxOutputTokens).toBe(64);
  });

  it("gemini target strips claude signature fields but keeps thoughtSignature", () => {
    clearAntigravitySignatureCache();
    const payload = basePayload([
      { thought: true, text: "t", thoughtSignature: "g".repeat(60), signature: "c".repeat(60) },
    ]);
    sanitizeAntigravityThinking(payload, "gemini-3-pro", SESSION);
    const part = (payload.contents[1] as any).parts[0];
    expect(part.thoughtSignature).toBe("g".repeat(60));
    expect(part.signature).toBeUndefined();
  });

  it("tool loop without thinking at turn start gets closed with synthetic messages", () => {
    clearAntigravitySignatureCache();
    const payload: any = {
      contents: [
        { role: "user", parts: [{ text: "do it" }] },
        { role: "model", parts: [{ functionCall: { name: "f", args: {} } }] },
        { role: "user", parts: [{ functionResponse: { name: "f", response: { ok: true } } }] },
      ],
      generationConfig: { thinkingConfig: { includeThoughts: true } },
    };
    sanitizeAntigravityThinking(payload, "claude-sonnet-4-6-thinking", SESSION);
    const tail = payload.contents.slice(-2);
    expect(tail[0].role).toBe("model");
    expect(tail[0].parts[0].text).toBe("[Tool execution completed.]");
    expect(tail[1].role).toBe("user");
    expect(tail[1].parts[0].text).toBe("[Continue]");
  });
});

describe("Antigravity response signature capture", () => {
  const SIG = "sig-" + "q".repeat(60);

  it("captures thought signatures from streaming SSE responses without altering the body", async () => {
    saveFreshSession();
    clearAntigravitySignatureCache();
    const sdkBody = {
      contents: [{ role: "user", parts: [{ text: "hello plan" }] }],
      generationConfig: { thinkingConfig: { includeThoughts: true } },
    };
    const sse = [
      `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ thought: true, text: "deep plan", thoughtSignature: SIG }] } }] })}`,
      `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: "answer" }] } }] })}`,
      "",
    ].join("\n");
    const inner = (async () => new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } })) as any;
    const res = await createAntigravityFetch(inner)(
      "https://generativelanguage.googleapis.com/v1beta/models/claude-sonnet-4-6-thinking:streamGenerateContent?alt=sse",
      { method: "POST", headers: {}, body: JSON.stringify(sdkBody) },
    );
    const body = await res.text();
    expect(body).toContain("answer");
    const convKey = resolveAntigravityConversationKey(sdkBody);
    const sessionKey = antigravitySignatureSessionKey("claude-sonnet-4-6-thinking", "proj-1", convKey);
    expect(getCachedAntigravitySignature(sessionKey, "deep plan")).toBe(SIG);
    expect(getLastAntigravityThinking(sessionKey)).toBe("deep plan");
  });

  it("unwraps the v1internal {response} envelope for non-streaming JSON", async () => {
    saveFreshSession();
    const inner = (async () => new Response(
      JSON.stringify({
        response: {
          candidates: [{ content: { parts: [{ text: "answer" }] }, finishReason: "STOP" }],
          usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 1, totalTokenCount: 4 },
          modelVersion: "gemini-3-pro",
        },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    )) as any;
    const res = await createAntigravityFetch(inner)(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-3-pro:generateContent",
      { method: "POST", headers: {}, body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hi" }] }] }) },
    );
    const json = await res.json();
    expect(json.candidates[0].content.parts[0].text).toBe("answer");
    expect(json.response).toBeUndefined();
  });

  it("unwraps the v1internal {response} envelope per SSE chunk while streaming", async () => {
    saveFreshSession();
    const sse = [
      `data: ${JSON.stringify({ response: { candidates: [{ content: { parts: [{ text: "OK" }] } }] } })}`,
      "",
      `data: ${JSON.stringify({ response: { candidates: [{ content: { parts: [] }, finishReason: "STOP" }] } })}`,
      "",
    ].join("\n");
    const inner = (async () => new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } })) as any;
    const res = await createAntigravityFetch(inner)(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-3-pro:streamGenerateContent?alt=sse",
      { method: "POST", headers: {}, body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hi" }] }] }) },
    );
    const text = await res.text();
    const dataLines = text.split("\n").filter((l) => l.startsWith("data:"));
    expect(dataLines.length).toBe(2);
    const first = JSON.parse(dataLines[0].slice(5).trim());
    expect(first.candidates[0].content.parts[0].text).toBe("OK");
    expect(first.response).toBeUndefined();
  });

  it("captures thought signatures from non-streaming JSON responses", async () => {
    saveFreshSession();
    clearAntigravitySignatureCache();
    const sdkBody = { contents: [{ role: "user", parts: [{ text: "json hello" }] }] };
    const inner = (async () => new Response(
      JSON.stringify({ candidates: [{ content: { parts: [{ thought: true, text: "json plan", thoughtSignature: SIG }, { text: "answer" }] } }] }),
      { status: 200, headers: { "content-type": "application/json" } },
    )) as any;
    const res = await createAntigravityFetch(inner)(
      "https://generativelanguage.googleapis.com/v1beta/models/claude-sonnet-4-6-thinking:generateContent",
      { method: "POST", headers: {}, body: JSON.stringify(sdkBody) },
    );
    const json = await res.json();
    expect(json.candidates[0].content.parts[1].text).toBe("answer");
    const convKey = resolveAntigravityConversationKey(sdkBody);
    const sessionKey = antigravitySignatureSessionKey("claude-sonnet-4-6-thinking", "proj-1", convKey);
    expect(getCachedAntigravitySignature(sessionKey, "json plan")).toBe(SIG);
  });

  it("records cachedContentTokenCount from non-streaming enveloped usage into prompt-cache telemetry", async () => {
    saveFreshSession();
    resetPromptCacheTelemetry();
    const inner = (async () => new Response(
      JSON.stringify({
        response: {
          candidates: [{ content: { parts: [{ text: "answer" }] }, finishReason: "STOP" }],
          usageMetadata: { promptTokenCount: 4918, candidatesTokenCount: 3, totalTokenCount: 4937, cachedContentTokenCount: 2869 },
          modelVersion: "gemini-4-hydrogen-medium",
        },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    )) as any;
    const res = await createAntigravityFetch(inner)(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-4-hydrogen-medium:generateContent",
      { method: "POST", headers: {}, body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hi" }] }] }) },
    );
    await res.json();
    expect(getPromptCacheSnapshot()).toEqual({ cachedPromptTokens: 2869, cacheReported: true });
  });

  it("leaves prompt-cache telemetry untouched when the backend omits cachedContentTokenCount", async () => {
    saveFreshSession();
    resetPromptCacheTelemetry();
    const inner = (async () => new Response(
      JSON.stringify({
        response: {
          candidates: [{ content: { parts: [{ text: "answer" }] }, finishReason: "STOP" }],
          usageMetadata: { promptTokenCount: 4918, candidatesTokenCount: 3, totalTokenCount: 4937 },
          modelVersion: "gemini-4-hydrogen-medium",
        },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    )) as any;
    const res = await createAntigravityFetch(inner)(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-4-hydrogen-medium:generateContent",
      { method: "POST", headers: {}, body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hi" }] }] }) },
    );
    await res.json();
    expect(getPromptCacheSnapshot()).toEqual({ cachedPromptTokens: 0, cacheReported: false });
  });

  it("records streaming cached tokens once, using the final chunk value", async () => {
    saveFreshSession();
    resetPromptCacheTelemetry();
    const sse = [
      `data: ${JSON.stringify({ response: { candidates: [{ content: { parts: [{ text: "OK" }] } }], usageMetadata: { promptTokenCount: 100, cachedContentTokenCount: 10 } } })}`,
      `data: ${JSON.stringify({ response: { candidates: [{ content: { parts: [] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 100, cachedContentTokenCount: 42 } } })}`,
      "",
    ].join("\n");
    const inner = (async () => new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } })) as any;
    const res = await createAntigravityFetch(inner)(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-4-hydrogen-medium:streamGenerateContent?alt=sse",
      { method: "POST", headers: {}, body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hi" }] }] }) },
    );
    await res.text();
    expect(getPromptCacheSnapshot()).toEqual({ cachedPromptTokens: 42, cacheReported: true });
  });
});

describe("Antigravity tool schema normalization", () => {
  function collectKeys(node: any, out: Set<string> = new Set()): Set<string> {
    if (!node || typeof node !== "object") return out;
    if (Array.isArray(node)) { node.forEach((n) => collectKeys(n, out)); return out; }
    for (const [k, v] of Object.entries(node)) {
      out.add(k);
      collectKeys(v, out);
    }
    return out;
  }

  it("rewrites object-form tools to array form and strips unsupported schema keywords", async () => {
    saveFreshSession();
    let seenBody = "";
    const inner = (async (_input: any, init: any) => {
      seenBody = String(init?.body ?? "");
      return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: "ok" }] } }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as any;
    const sdkBody = {
      contents: [{ role: "user", parts: [{ text: "hi" }] }],
      tools: {
        functionDeclarations: [
          {
            name: "apply_patch",
            description: "Apply patches",
            parameters: {
              type: "object",
              additionalProperties: false,
              required: ["patches", "bogus-field"],
              properties: {
                patches: {
                  type: "array",
                  minItems: 1,
                  maxItems: 50,
                  format: "array",
                  items: {
                    type: "object",
                    required: ["filePath", "patchContent"],
                    properties: {
                      filePath: { type: "string", minLength: 1 },
                      patchContent: { type: "string" },
                    },
                  },
                },
              },
            },
          },
          { name: "empty_tool", description: "no args", parameters: { type: "object" } },
        ],
      },
    };
    await createAntigravityFetch(inner)(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-4-hydrogen-high:generateContent",
      { method: "POST", headers: {}, body: JSON.stringify(sdkBody) },
    );
    const wrapped = JSON.parse(seenBody);
    const tools = wrapped.request.tools;
    expect(Array.isArray(tools)).toBe(true);
    const decls = tools[0].functionDeclarations;
    expect(decls.map((d: any) => d.name)).toEqual(["apply_patch", "empty_tool"]);
    const params = decls[0].parameters;
    expect(params.required).toEqual(["patches"]);
    const keys = collectKeys(params);
    for (const banned of ["minItems", "maxItems", "minLength", "format", "additionalProperties"]) {
      expect(keys.has(banned), banned).toBe(false);
    }
    expect(params.properties.patches.items.type).toBe("object");
    const emptyParams = decls[1].parameters;
    expect(Object.keys(emptyParams.properties)).toEqual(["_placeholder"]);
    expect(emptyParams.required).toEqual(["_placeholder"]);
  });

  it("force-refreshes the token and replays the request once on 401", async () => {
    saveFreshSession({ refreshToken: "rt-old" });
    const calls: Array<{ url: string; auth: string | null }> = [];
    let targetCalls = 0;
    const inner = (async (input: any, init: any) => {
      const url = String(input);
      const auth = new Headers(init?.headers || undefined).get("Authorization");
      calls.push({ url, auth });
      if (url.includes("oauth2.googleapis.com/token")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ access_token: "fresh-token", expires_in: 3600 }),
        };
      }
      targetCalls++;
      if (targetCalls === 1) {
        return new Response(JSON.stringify({ error: { message: "invalid credentials" } }), {
          status: 401,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: "ok" }] } }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as any;
    const res = await createAntigravityFetch(inner)(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-3-pro:generateContent",
      { method: "POST", headers: {}, body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hi" }] }] }) },
    );
    expect(res.status).toBe(200);
    expect(targetCalls).toBe(2);
    const targetAuths = calls.filter((c) => c.url.includes("daily-cloudcode-pa")).map((c) => c.auth);
    expect(targetAuths).toEqual(["Bearer cached-token", "Bearer fresh-token"]);
    expect(loadAntigravitySession()?.accessToken).toBe("fresh-token");
  });

  it("adds items to array schemas that lack them (backend VALIDATED requirement)", async () => {
    saveFreshSession();
    let seenBody = "";
    const inner = (async (_input: any, init: any) => {
      seenBody = String(init?.body ?? "");
      return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: "ok" }] } }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as any;
    const sdkBody = {
      contents: [{ role: "user", parts: [{ text: "hi" }] }],
      tools: {
        functionDeclarations: [
          {
            name: "cli_bridge",
            description: "bridge",
            parameters: {
              type: "object",
              required: ["action"],
              properties: {
                action: { type: "string" },
                candidates: { type: "array", description: "candidate specs" },
                reviewers: { type: "array", description: "reviewer specs" },
              },
            },
          },
        ],
      },
    };
    await createAntigravityFetch(inner)(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-3-pro:generateContent",
      { method: "POST", headers: {}, body: JSON.stringify(sdkBody) },
    );
    const wrapped = JSON.parse(seenBody);
    const props = wrapped.request.tools[0].functionDeclarations[0].parameters.properties;
    expect(props.candidates.items).toBeTruthy();
    expect(props.reviewers.items).toBeTruthy();
    expect(props.candidates.items.type).toBe("object");
  });

  it("preserves non-function tool entries untouched after declarations", async () => {
    saveFreshSession();
    let seenBody = "";
    const inner = (async (_input: any, init: any) => {
      seenBody = String(init?.body ?? "");
      return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: "ok" }] } }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as any;
    const sdkBody = {
      contents: [{ role: "user", parts: [{ text: "hi" }] }],
      tools: [
        { functionDeclarations: [{ name: "f", description: "d", parameters: { type: "object", properties: { a: { type: "string" } } } }] },
        { googleSearch: {} },
      ],
    };
    await createAntigravityFetch(inner)(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-3-pro:generateContent",
      { method: "POST", headers: {}, body: JSON.stringify(sdkBody) },
    );
    const wrapped = JSON.parse(seenBody);
    expect(wrapped.request.tools).toHaveLength(2);
    expect(wrapped.request.tools[1]).toEqual({ googleSearch: {} });
  });
});

describe("Antigravity browser login callback listener", () => {
  /** Binds a real HTTP server so the fixed callback port is genuinely occupied. */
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

  /** Token + userinfo + project stubs: no network, deterministic session. */
  const stubFetch = (async (input: any) => {
    const url = String(input);
    if (url.includes("oauth2.googleapis.com/token")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ access_token: "ag-token", refresh_token: "ag-rt", expires_in: 3600 }),
      };
    }
    if (url.includes("userinfo")) {
      return { ok: true, status: 200, json: async () => ({ email: "user@example.com" }) };
    }
    // Project discovery is best-effort; a failure falls back to the default id.
    return { ok: false, status: 500, json: async () => ({}) };
  }) as any;

  it("waits out a port that is still closing and completes the browser callback", async () => {
    const blocker = await occupyPort(0);
    let authorize: URL | undefined;
    const loginPromise = loginWithAntigravity({
      port: blocker.port,
      timeoutMs: 8000,
      openBrowser: () => {},
      onAuthorizeUrl: (url) => {
        authorize = url;
      },
      fetchFn: stubFetch,
    });
    // The first bind attempt loses to the blocker; release it inside the retry window.
    setTimeout(() => void blocker.server.close(), 150);

    await waitFor(() => Boolean(authorize));
    const state = authorize!.searchParams.get("state")!;
    const res = await fetch(
      `http://127.0.0.1:${blocker.port}/oauth-callback?code=auth-code&state=${state}`
    );
    expect(res.status).toBe(200);

    const session = await loginPromise;
    expect(session.accessToken).toBe("ag-token");
    expect(session.projectId).toBe(ANTIGRAVITY_DEFAULT_PROJECT_ID);
  });

  it("names the occupying application when the port is taken for good", async () => {
    const blocker = await occupyPort(0);
    try {
      let authorize: URL | undefined;
      const error = await loginWithAntigravity({
        port: blocker.port,
        timeoutMs: 8000,
        openBrowser: () => {},
        onAuthorizeUrl: (url) => {
          authorize = url;
        },
        fetchFn: stubFetch,
      }).then(
        () => null,
        (err: Error) => err
      );

      expect(error).toBeInstanceOf(Error);
      expect(error!.message).toContain(String(blocker.port));
      expect(error!.message).toMatch(/another application that answers HTTP requests/);
      expect(error!.message).toContain("accounts.google.com");
      expect(authorize).toBeUndefined();
    } finally {
      await closeServer(blocker.server);
    }
  });

  it("supersedes a pending login so a retry is not blocked by this process's own listener", async () => {
    const port = await freePort();
    let firstAuthorize: URL | undefined;
    const first = loginWithAntigravity({
      port,
      timeoutMs: 8000,
      openBrowser: () => {},
      onAuthorizeUrl: (url) => {
        firstAuthorize = url;
      },
      fetchFn: stubFetch,
    });
    await waitFor(() => Boolean(firstAuthorize));

    let secondAuthorize: URL | undefined;
    const second = loginWithAntigravity({
      port,
      timeoutMs: 8000,
      openBrowser: () => {},
      onAuthorizeUrl: (url) => {
        secondAuthorize = url;
      },
      fetchFn: stubFetch,
    });

    await expect(first).rejects.toThrow(/newer login attempt/);
    await waitFor(() => Boolean(secondAuthorize));

    const state = secondAuthorize!.searchParams.get("state")!;
    const res = await fetch(`http://127.0.0.1:${port}/oauth-callback?code=auth-code&state=${state}`);
    expect(res.status).toBe(200);
    await expect(second).resolves.toMatchObject({ accessToken: "ag-token" });
  });
});
