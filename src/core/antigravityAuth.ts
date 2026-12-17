/**
 * Antigravity (Google) OAuth login — authorization-code + PKCE flow against
 * the Antigravity desktop-app OAuth client, then Cloud Code Assist
 * `v1internal` APIs on the daily host (`daily-cloudcode-pa.googleapis.com`):
 * `loadCodeAssist` / `onboardUser` for the managed project,
 * `fetchAvailableModels` for the account model catalog, and
 * `streamGenerateContent` / `generateContent` wrapped in the
 * `{project, model, request}` envelope the Hub sends.
 *
 * Protocol constants and flow shape follow the public MIT-licensed
 * implementations that authenticate against the same backend
 * (opencode-antigravity-auth). The embedded client secret is the public
 * installed-app secret shipped with the Antigravity desktop app; Google
 * documents installed-app secrets as not truly secret.
 *
 * Sessions persist to `<configDir>/antigravity-auth.json` (mode 0600) and
 * refresh transparently. The AI SDK Google provider is pointed at the
 * standard Generative Language API URLs and `createAntigravityFetch`
 * rewrites those requests to `v1internal` form with a fresh bearer token,
 * the Hub User-Agent, and the wrapped body.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { getRootConfigDir } from "./config/paths.js";
import {
  cancelPendingLogin,
  registerPendingLogin,
  startLoginCallbackListener,
  unregisterPendingLogin,
} from "./loginCallbackListener.js";
import { openSystemBrowser } from "./mcp/remoteMcpOAuthProvider.js";
import { generateCodeChallenge, generateCodeVerifier, generateState } from "./chatgptAuth.js";
import {
  antigravitySignatureSessionKey,
  captureAntigravitySignatures,
  resolveAntigravityConversationKey,
  sanitizeAntigravityThinking,
} from "./antigravityThinking.js";

export {
  ANTIGRAVITY_SKIP_SIGNATURE,
  antigravitySignatureSessionKey,
  cacheAntigravitySignature,
  clearAntigravitySignatureCache,
  getCachedAntigravitySignature,
  getLastAntigravityThinking,
  resolveAntigravityConversationKey,
  sanitizeAntigravityThinking,
  setLastAntigravityThinking,
} from "./antigravityThinking.js";

// ---------------------------------------------------------------------------
// Constants (public installed-app OAuth client + Cloud Code hosts)
// ---------------------------------------------------------------------------

export const ANTIGRAVITY_CLIENT_ID =
  "1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com";
export const ANTIGRAVITY_CLIENT_SECRET = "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";

export const ANTIGRAVITY_SCOPES: readonly string[] = [
  "https://www.googleapis.com/auth/cloud-platform",
  "https://www.googleapis.com/auth/userinfo.email",
  "https://www.googleapis.com/auth/userinfo.profile",
  "https://www.googleapis.com/auth/cclog",
  "https://www.googleapis.com/auth/experimentsandconfigs",
];

export const ANTIGRAVITY_REDIRECT_PORT = 51121;
export const ANTIGRAVITY_REDIRECT_URI = `http://localhost:${ANTIGRAVITY_REDIRECT_PORT}/oauth-callback`;
export const ANTIGRAVITY_AUTHORIZE_URL = "https://accounts.google.com/o/oauth2/v2/auth";
export const ANTIGRAVITY_TOKEN_URL = "https://oauth2.googleapis.com/token";
export const ANTIGRAVITY_USERINFO_URL = "https://www.googleapis.com/oauth2/v1/userinfo?alt=json";

/** Daily Cloud Code host serving consumer Antigravity Hub entitlements. */
export const ANTIGRAVITY_ENDPOINT_DAILY = "https://daily-cloudcode-pa.googleapis.com";
/** Base URL stored on antigravity provider profiles. */
export const ANTIGRAVITY_BASE_URL = ANTIGRAVITY_ENDPOINT_DAILY;

/** Hardcoded project used when the account returns no managed project. */
export const ANTIGRAVITY_DEFAULT_PROJECT_ID = "rising-fact-p41fc";

/**
 * Hub User-Agent. The version is pinned to a known Hub release at or above
 * the backend minimum; update together when the Hub ships newer releases.
 */
export function getAntigravityUserAgent(): string {
  return "antigravity/hub/2.24.0 (aidev_client; os_type=darwin; arch=arm64; cl=1000335682)";
}

const ONBOARD_USER_AGENT_SUFFIX = "google-api-nodejs-client/10.3.0";
const ONBOARD_GOOG_API_CLIENT = "gl-node/22.21.1";

export const ANTIGRAVITY_SYSTEM_INSTRUCTION = `You are Antigravity, a powerful agentic AI coding assistant designed by the Google DeepMind team working on Advanced Agentic Coding.
You are pair programming with a USER to solve their coding task. The task may require creating a new codebase, modifying or debugging an existing codebase, or simply answering a question.
**Absolute paths only**
**Proactiveness**`;

const DEFAULT_LOGIN_TIMEOUT_MS = 5 * 60 * 1000;
const REFRESH_SKEW_MS = 60 * 1000;
const LOAD_TIMEOUT_MS = 10_000;
const ONBOARD_TIMEOUT_MS = 30_000;
const ONBOARD_ATTEMPTS = 10;
const ONBOARD_DELAY_MS = 3_000;

type FetchFn = typeof fetch;

// ---------------------------------------------------------------------------
// Session persistence
// ---------------------------------------------------------------------------

export interface AntigravitySession {
  accessToken: string;
  refreshToken?: string;
  email?: string;
  /** Managed Cloud Code project id (loadCodeAssist/onboardUser/default). */
  projectId?: string;
  /** Epoch ms at which the access token expires. */
  expiresAt: number;
}

export function getAntigravityAuthPath(): string {
  return path.join(getRootConfigDir(), "antigravity-auth.json");
}

export function loadAntigravitySession(): AntigravitySession | null {
  try {
    const raw = fs.readFileSync(getAntigravityAuthPath(), "utf-8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed.accessToken !== "string" || !parsed.accessToken) return null;
    return parsed as AntigravitySession;
  } catch {
    return null;
  }
}

export function saveAntigravitySession(session: AntigravitySession): void {
  const filePath = getAntigravityAuthPath();
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(session, null, 2), { mode: 0o600 });
}

export function clearAntigravitySession(): void {
  try {
    fs.unlinkSync(getAntigravityAuthPath());
  } catch {}
}

export function isAntigravityLoggedIn(): boolean {
  return loadAntigravitySession() !== null;
}

// ---------------------------------------------------------------------------
// Authorize URL
// ---------------------------------------------------------------------------

export function buildAuthorizeUrl(opts: {
  codeChallenge: string;
  state: string;
  redirectUri?: string;
}): URL {
  const url = new URL(ANTIGRAVITY_AUTHORIZE_URL);
  url.searchParams.set("client_id", ANTIGRAVITY_CLIENT_ID);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("redirect_uri", opts.redirectUri ?? ANTIGRAVITY_REDIRECT_URI);
  url.searchParams.set("scope", ANTIGRAVITY_SCOPES.join(" "));
  url.searchParams.set("code_challenge", opts.codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("state", opts.state);
  url.searchParams.set("access_type", "offline");
  url.searchParams.set("prompt", "consent");
  return url;
}

// ---------------------------------------------------------------------------
// Token exchange / refresh
// ---------------------------------------------------------------------------

async function postTokenRequest(body: URLSearchParams, fetchFn: FetchFn): Promise<any> {
  const res = await fetchFn(ANTIGRAVITY_TOKEN_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8",
      Accept: "*/*",
    },
    body: body.toString(),
    signal: AbortSignal.timeout(30_000),
  });
  const json: any = await res.json().catch(() => ({}));
  if (!res.ok || !json.access_token) {
    const detail = json.error_description || json.error || `HTTP ${res.status}`;
    throw new Error(`Antigravity token request failed: ${detail}`);
  }
  return json;
}

export interface AntigravityTokenSet {
  accessToken: string;
  refreshToken?: string;
  expiresAt: number;
  email?: string;
}

/**
 * Exchange an authorization code for tokens (does not persist; the caller
 * resolves the project id and saves the final session).
 */
export async function exchangeCodeForTokens(
  code: string,
  codeVerifier: string,
  redirectUri: string = ANTIGRAVITY_REDIRECT_URI,
  fetchFn: FetchFn = fetch,
): Promise<AntigravityTokenSet> {
  const startedAt = Date.now();
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    client_id: ANTIGRAVITY_CLIENT_ID,
    client_secret: ANTIGRAVITY_CLIENT_SECRET,
    code,
    redirect_uri: redirectUri,
    code_verifier: codeVerifier,
  });
  const json = await postTokenRequest(body, fetchFn);
  let email: string | undefined;
  try {
    const infoRes = await fetchFn(ANTIGRAVITY_USERINFO_URL, {
      headers: { Authorization: `Bearer ${json.access_token}` },
      signal: AbortSignal.timeout(10_000),
    });
    if (infoRes.ok) {
      const info = await infoRes.json().catch(() => ({} as any));
      if (typeof info?.email === "string") email = info.email;
    }
  } catch {
    // userinfo is best-effort
  }
  return {
    accessToken: json.access_token,
    refreshToken: typeof json.refresh_token === "string" ? json.refresh_token : undefined,
    expiresAt: startedAt + (typeof json.expires_in === "number" ? json.expires_in * 1000 : 3600_000),
    email,
  };
}

export async function refreshAntigravitySession(
  session: AntigravitySession,
  fetchFn: FetchFn = fetch,
): Promise<AntigravitySession> {
  if (!session.refreshToken) {
    throw new Error("Antigravity session has no refresh token. Please log in again.");
  }
  const startedAt = Date.now();
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    client_id: ANTIGRAVITY_CLIENT_ID,
    client_secret: ANTIGRAVITY_CLIENT_SECRET,
    refresh_token: session.refreshToken,
  });
  const json = await postTokenRequest(body, fetchFn);
  const refreshed: AntigravitySession = {
    ...session,
    accessToken: json.access_token,
    refreshToken:
      typeof json.refresh_token === "string" && json.refresh_token ? json.refresh_token : session.refreshToken,
    expiresAt: startedAt + (typeof json.expires_in === "number" ? json.expires_in * 1000 : 3600_000),
  };
  saveAntigravitySession(refreshed);
  return refreshed;
}

/**
 * Returns a currently-valid access token, refreshing it first when expired
 * (or about to expire). Throws when there is no saved session.
 */
export async function getValidAntigravityAccessToken(fetchFn: FetchFn = fetch): Promise<string> {
  const session = loadAntigravitySession();
  if (!session) {
    throw new Error(
      "Not logged in with Antigravity. Run /login and choose Antigravity (OAuth), or `superagent login antigravity`.",
    );
  }
  if (session.expiresAt - Date.now() > REFRESH_SKEW_MS) {
    return session.accessToken;
  }
  if (session.refreshToken) {
    const refreshed = await refreshAntigravitySession(session, fetchFn);
    return refreshed.accessToken;
  }
  return session.accessToken;
}

// ---------------------------------------------------------------------------
// Project resolution (loadCodeAssist -> onboardUser -> default project)
// ---------------------------------------------------------------------------

interface LoadCodeAssistPayload {
  cloudaicompanionProject?: string | { id?: string };
  currentTier?: { id?: string };
  allowedTiers?: Array<{ id?: string; isDefault?: boolean }>;
}

function extractProjectId(value: string | { id?: string } | undefined): string | undefined {
  const id = typeof value === "string" ? value : value?.id;
  const trimmed = typeof id === "string" ? id.trim() : "";
  return trimmed || undefined;
}

async function fetchJsonWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  fetchFn: FetchFn,
): Promise<{ ok: boolean; status: number; json: any }> {
  const res = await fetchFn(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  const json = res.ok ? await res.json().catch(() => ({})) : null;
  return { ok: res.ok, status: res.status, json };
}

async function loadCodeAssist(accessToken: string, fetchFn: FetchFn): Promise<LoadCodeAssistPayload | null> {
  try {
    const { ok, json } = await fetchJsonWithTimeout(
      `${ANTIGRAVITY_ENDPOINT_DAILY}/v1internal:loadCodeAssist`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json",
          "User-Agent": getAntigravityUserAgent(),
        },
        body: JSON.stringify({ metadata: { ideType: "ANTIGRAVITY" } }),
      },
      LOAD_TIMEOUT_MS,
      fetchFn,
    );
    return ok ? (json as LoadCodeAssistPayload) : null;
  } catch {
    return null;
  }
}

function defaultTierId(payload: LoadCodeAssistPayload | null): string {
  const allowed = payload?.allowedTiers ?? [];
  for (const tier of allowed) {
    if (tier?.isDefault && tier.id) return tier.id;
  }
  return allowed[0]?.id || payload?.currentTier?.id || "free-tier";
}

async function onboardManagedProject(
  accessToken: string,
  tierId: string,
  fetchFn: FetchFn,
): Promise<string | undefined> {
  const body = JSON.stringify({
    tier_id: tierId,
    metadata: { ide_type: "ANTIGRAVITY", ide_version: "2.24.0", ide_name: "antigravity" },
  });
  for (let attempt = 0; attempt < ONBOARD_ATTEMPTS; attempt++) {
    try {
      const { ok, json } = await fetchJsonWithTimeout(
        `${ANTIGRAVITY_ENDPOINT_DAILY}/v1internal:onboardUser`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${accessToken}`,
            "Content-Type": "application/json",
            Accept: "*/*",
            "User-Agent": `${getAntigravityUserAgent()} ${ONBOARD_USER_AGENT_SUFFIX}`,
            "X-Goog-Api-Client": ONBOARD_GOOG_API_CLIENT,
          },
          body,
        },
        ONBOARD_TIMEOUT_MS,
        fetchFn,
      );
      if (!ok) return undefined;
      if (json?.done) {
        return extractProjectId(json.response?.cloudaicompanionProject);
      }
    } catch {
      return undefined;
    }
    if (attempt < ONBOARD_ATTEMPTS - 1) {
      await new Promise((resolve) => setTimeout(resolve, ONBOARD_DELAY_MS));
    }
  }
  return undefined;
}

/**
 * Resolve the effective Cloud Code project id for an access token:
 * managed project from loadCodeAssist, else onboardUser provisioning,
 * else the hardcoded default project. Never throws.
 */
export async function resolveAntigravityProject(
  accessToken: string,
  fetchFn: FetchFn = fetch,
): Promise<string> {
  try {
    const payload = await loadCodeAssist(accessToken, fetchFn);
    const managed = extractProjectId(payload?.cloudaicompanionProject);
    if (managed) return managed;
    const onboarded = await onboardManagedProject(accessToken, defaultTierId(payload), fetchFn);
    if (onboarded) return onboarded;
  } catch {
    // fall through to the default project
  }
  return ANTIGRAVITY_DEFAULT_PROJECT_ID;
}

/** Session project id, resolving + persisting it on first use when missing. */
export async function ensureAntigravityProject(fetchFn: FetchFn = fetch): Promise<string> {
  const session = loadAntigravitySession();
  if (session?.projectId) return session.projectId;
  const accessToken = await getValidAntigravityAccessToken(fetchFn);
  const projectId = await resolveAntigravityProject(accessToken, fetchFn);
  const current = loadAntigravitySession();
  if (current && !current.projectId) {
    saveAntigravitySession({ ...current, projectId });
  }
  return projectId;
}

// ---------------------------------------------------------------------------
// Model catalog (fetchAvailableModels)
// ---------------------------------------------------------------------------

export interface AntigravityModelInfo {
  id: string;
  displayName?: string;
  /** Context token capacity reported by the catalog, when present. */
  maxTokens?: number;
  disabled?: boolean;
}

/**
 * Fetch the account's model catalog from
 * `POST {daily}/v1internal:fetchAvailableModels`, ordered by the
 * endpoint's agentModelSorts picker groups (disabled models excluded).
 * Throws on HTTP/network failure so callers can fall back explicitly.
 */
export async function fetchAntigravityModelCatalog(
  fetchFn: FetchFn = fetch,
): Promise<AntigravityModelInfo[]> {
  const accessToken = await getValidAntigravityAccessToken(fetchFn);
  const projectId = await ensureAntigravityProject(fetchFn);
  const res = await fetchFn(`${ANTIGRAVITY_ENDPOINT_DAILY}/v1internal:fetchAvailableModels`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
      "User-Agent": getAntigravityUserAgent(),
    },
    body: JSON.stringify({ project: projectId }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) {
    throw new Error(`Antigravity models endpoint returned HTTP ${res.status}.`);
  }
  const json = (await res.json().catch(() => ({}))) as any;
  const modelsMap: Record<string, any> = json?.models && typeof json.models === "object" ? json.models : {};
  const toInfo = (id: string): AntigravityModelInfo => ({
    id,
    displayName: typeof modelsMap[id]?.displayName === "string" ? modelsMap[id].displayName : undefined,
    maxTokens: typeof modelsMap[id]?.maxTokens === "number" ? modelsMap[id].maxTokens : undefined,
    disabled: modelsMap[id]?.disabled === true,
  });
  const ordered: string[] = [];
  const seen = new Set<string>();
  const groups: any[] = Array.isArray(json?.agentModelSorts)
    ? json.agentModelSorts.flatMap((s: any) => (Array.isArray(s?.groups) ? s.groups : []))
    : [];
  for (const group of groups) {
    for (const id of Array.isArray(group?.modelIds) ? group.modelIds : []) {
      if (typeof id === "string" && id in modelsMap && !seen.has(id)) {
        seen.add(id);
        ordered.push(id);
      }
    }
  }
  for (const id of Object.keys(modelsMap)) {
    if (!seen.has(id)) {
      seen.add(id);
      ordered.push(id);
    }
  }
  return ordered.map(toInfo).filter((m) => !m.disabled);
}

/** Picker-ready model slugs for this Antigravity account, live from the endpoint. */
export async function fetchAntigravityModels(fetchFn: FetchFn = fetch): Promise<string[]> {
  const catalog = await fetchAntigravityModelCatalog(fetchFn);
  return catalog.map((m) => m.id);
}

// ---------------------------------------------------------------------------
// Interactive browser login (authorization-code flow on localhost:51121)
// ---------------------------------------------------------------------------

export interface AntigravityLoginOptions {
  timeoutMs?: number;
  port?: number;
  fetchFn?: FetchFn;
  openBrowser?: (url: URL) => Promise<void> | void;
  onAuthorizeUrl?: (url: URL) => void;
}

const SUCCESS_HTML = `<!doctype html><html><head><meta charset="utf-8"><title>SuperAgent</title></head><body style="font-family:system-ui,sans-serif;text-align:center;padding:48px 16px"><h1>✅ Antigravity login successful</h1><p>You can close this tab and return to SuperAgent.</p></body></html>`;
const FAILURE_HTML = `<!doctype html><html><head><meta charset="utf-8"><title>SuperAgent</title></head><body style="font-family:system-ui,sans-serif;text-align:center;padding:48px 16px"><h1>❌ Antigravity login failed</h1><p>Return to SuperAgent and try again.</p></body></html>`;

export async function loginWithAntigravity(
  options: AntigravityLoginOptions = {},
): Promise<AntigravitySession> {
  const port = options.port ?? ANTIGRAVITY_REDIRECT_PORT;
  const redirectUri = `http://localhost:${port}/oauth-callback`;
  const fetchFn = options.fetchFn ?? fetch;
  const verifier = generateCodeVerifier();
  const challenge = generateCodeChallenge(verifier);
  const state = generateState();
  const authorizeUrl = buildAuthorizeUrl({ codeChallenge: challenge, state, redirectUri });

  // A waiting attempt must give up the port before this one tries to bind it.
  cancelPendingLogin(port, new Error("Antigravity login was cancelled by a newer login attempt."));

  return new Promise<AntigravitySession>((resolve, reject) => {
    let settled = false;
    let server: Server | null = null;
    let stopListening: (() => void) | null = null;
    let handle: { cancel: (reason: Error) => void } | null = null;

    const finish = (err: Error | null, session?: AntigravitySession) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      stopListening?.();
      if (handle) unregisterPendingLogin(port, handle.cancel);
      const settle = () => {
        if (err) reject(err);
        else resolve(session!);
      };
      if (!server) {
        settle();
        return;
      }
      server.close(settle);
      setTimeout(settle, 500).unref?.();
    };

    handle = { cancel: (reason: Error) => finish(reason) };
    registerPendingLogin(port, handle.cancel);

    const timer = setTimeout(() => {
      finish(new Error("Antigravity login timed out waiting for the browser callback."));
    }, options.timeoutMs ?? DEFAULT_LOGIN_TIMEOUT_MS);
    timer.unref?.();

    const onListening = async () => {
      try {
        options.onAuthorizeUrl?.(authorizeUrl);
      } catch {}
      try {
        if (options.openBrowser) await options.openBrowser(authorizeUrl);
        else await openSystemBrowser(authorizeUrl);
      } catch {
        // Browser auto-open is best-effort; the URL was surfaced via onAuthorizeUrl.
      }
    };

    server = createServer((req: IncomingMessage, res: ServerResponse) => {
      let url: URL;
      try {
        url = new URL(req.url || "/", `http://localhost:${port}`);
      } catch {
        res.writeHead(400).end("Bad request");
        return;
      }
      if (url.pathname !== "/oauth-callback") {
        res.writeHead(404).end("Not found");
        return;
      }
      const error = url.searchParams.get("error");
      const code = url.searchParams.get("code");
      const returnedState = url.searchParams.get("state");
      if (error) {
        res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" }).end(FAILURE_HTML);
        finish(new Error(`Antigravity login was cancelled or denied (${error}).`));
        return;
      }
      if (!code || returnedState !== state) {
        res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" }).end(FAILURE_HTML);
        finish(new Error("Antigravity login failed: invalid callback (missing code or state mismatch)."));
        return;
      }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(SUCCESS_HTML);
      (async () => {
        const tokens = await exchangeCodeForTokens(code, verifier, redirectUri, fetchFn);
        const projectId = await resolveAntigravityProject(tokens.accessToken, fetchFn);
        const session: AntigravitySession = {
          accessToken: tokens.accessToken,
          refreshToken: tokens.refreshToken,
          email: tokens.email,
          projectId,
          expiresAt: tokens.expiresAt,
        };
        saveAntigravitySession(session);
        return session;
      })().then(
        (session) => finish(null, session),
        (err) => finish(err instanceof Error ? err : new Error(String(err))),
      );
    });

    stopListening = startLoginCallbackListener({
      server,
      port,
      redirectUri,
      authorizeUrl,
      loginLabel: "Antigravity",
      onListening,
      onFailure: (error) => finish(error),
    });
  });
}

// ---------------------------------------------------------------------------
// Fetch transform for the AI SDK Google provider
// ---------------------------------------------------------------------------

function prependSystemInstruction(body: Record<string, any>): void {
  const existing = body.systemInstruction;
  if (existing && typeof existing === "object" && !Array.isArray(existing)) {
    const parts = Array.isArray(existing.parts) ? existing.parts : [];
    const firstText = parts.find((p: any) => p && typeof p === "object" && typeof p.text === "string") as
      | Record<string, any>
      | undefined;
    if (firstText) {
      firstText.text = `${ANTIGRAVITY_SYSTEM_INSTRUCTION}\n\n${firstText.text}`;
    } else {
      existing.parts = [{ text: ANTIGRAVITY_SYSTEM_INSTRUCTION }, ...parts];
    }
    body.systemInstruction = existing;
    return;
  }
  if (typeof existing === "string" && existing.trim()) {
    body.systemInstruction = { parts: [{ text: `${ANTIGRAVITY_SYSTEM_INSTRUCTION}\n\n${existing}` }] };
    return;
  }
  body.systemInstruction = { parts: [{ text: ANTIGRAVITY_SYSTEM_INSTRUCTION }] };
}

/**
 * Fetch wrapper for `@ai-sdk/google`: intercepts Generative Language
 * requests (`/models/{model}:generateContent|streamGenerateContent`),
 * rewrites them to the Cloud Code `v1internal` envelope on the daily
 * host with a refreshed Antigravity bearer token and the Hub
 * User-Agent, and passes the Gemini-shaped response through untouched
 * (the SDK Google provider parses the same chunk/JSON shapes).
 * Non-Google URLs pass through unmodified.
 */
export function createAntigravityFetch(fetchFn: FetchFn = fetch): FetchFn {
  return (async (input: any, init?: any) => {
    const urlStr = typeof input === "string" ? input : input instanceof URL ? input.toString() : String(input?.url ?? input);
    const isGoogleApi =
      urlStr.includes("generativelanguage.googleapis.com") || urlStr.includes("cloudcode-pa.googleapis.com");
    const match = urlStr.match(/\/models\/([^:/?]+):(\w+)/);
    if (!isGoogleApi || !match) {
      return fetchFn(input, init);
    }
    const [, rawModel = "", rawAction = ""] = match;
    const streaming = rawAction === "streamGenerateContent";
    const accessToken = await getValidAntigravityAccessToken(fetchFn);
    const projectId = await ensureAntigravityProject(fetchFn);
    let sessionKey = antigravitySignatureSessionKey(rawModel, projectId, "default");

    const headers = new Headers((init && init.headers) || undefined);
    headers.set("Authorization", `Bearer ${accessToken}`);
    headers.delete("x-goog-api-key");
    headers.delete("x-api-key");
    headers.delete("x-goog-user-project");
    headers.delete("X-Goog-Api-Client");
    headers.delete("Client-Metadata");
    headers.set("User-Agent", getAntigravityUserAgent());
    if (streaming) headers.set("Accept", "text/event-stream");

    let body = init?.body;
    if (typeof body === "string" && body) {
      try {
        const parsed = JSON.parse(body);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          if (typeof parsed.project === "string" && parsed.request && typeof parsed.request === "object") {
            sessionKey = antigravitySignatureSessionKey(
              rawModel,
              projectId,
              resolveAntigravityConversationKey(parsed.request),
            );
            sanitizeAntigravityThinking(parsed.request, rawModel, sessionKey);
            parsed.project = projectId;
            parsed.model = rawModel;
            parsed.request.sessionId = sessionKey;
            body = JSON.stringify(parsed);
          } else {
            sessionKey = antigravitySignatureSessionKey(
              rawModel,
              projectId,
              resolveAntigravityConversationKey(parsed),
            );
            sanitizeAntigravityThinking(parsed, rawModel, sessionKey);
            prependSystemInstruction(parsed);
            parsed.sessionId = sessionKey;
            body = JSON.stringify({
              project: projectId,
              model: rawModel,
              requestType: "agent",
              userAgent: "antigravity",
              requestId: `agent-${randomUUID()}`,
              request: parsed,
            });
          }
        }
      } catch {
        // Non-JSON body: forward as-is under the rewritten URL.
      }
    }

    const target = `${ANTIGRAVITY_ENDPOINT_DAILY}/v1internal:${rawAction}${streaming ? "?alt=sse" : ""}`;
    let response = await fetchFn(target, { ...(init || {}), headers, body });
    // A cached access token can be revoked/rotated before its nominal
    // expiry (another client signing in, server-side invalidation). On
    // 401, force one refresh and replay the identical request once; if
    // refresh itself fails, surface the original 401 untouched.
    if ((response as Response)?.status === 401 && typeof body === "string") {
      try {
        const session = loadAntigravitySession();
        if (session?.refreshToken) {
          const refreshed = await refreshAntigravitySession(session, fetchFn);
          headers.set("Authorization", `Bearer ${refreshed.accessToken}`);
          response = await fetchFn(target, { ...(init || {}), headers, body });
        }
      } catch {
        // Keep the original 401 response for the SDK to surface.
      }
    }
    return captureAntigravitySignatures(response as Response, sessionKey, streaming);
  }) as FetchFn;
}
