/**
 * ChatGPT (OpenAI) OAuth login — Codex-style authorization-code + PKCE flow.
 *
 * Lets a user sign in with their ChatGPT account instead of an API key.
 * The resulting access token is used against the ChatGPT backend
 * (`https://chatgpt.com/backend-api/codex`) via the Responses API, the same
 * transport the Muse uses. Tokens are persisted to
 * `<configDir>/chatgpt-auth.json` and refreshed transparently at request
 * time (see {@link createChatGPTFetch}).
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createHash, randomBytes } from "node:crypto";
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

export const CHATGPT_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
export const CHATGPT_AUTHORIZE_URL = "https://auth.openai.com/oauth/authorize";
export const CHATGPT_TOKEN_URL = "https://auth.openai.com/oauth/token";
export const CHATGPT_BASE_URL = "https://chatgpt.com/backend-api/codex";
export const CHATGPT_REDIRECT_PORT = 1455;
export const CHATGPT_REDIRECT_URI = `http://localhost:${CHATGPT_REDIRECT_PORT}/auth/callback`;
export const CHATGPT_OAUTH_SCOPE = "openid profile email offline_access";
const DEFAULT_LOGIN_TIMEOUT_MS = 5 * 60 * 1000;
const REFRESH_SKEW_MS = 60 * 1000;

export interface ChatGPTSession {
  accessToken: string;
  refreshToken?: string;
  idToken?: string;
  accountId?: string;
  email?: string;
  /** Epoch ms at which the access token expires. */
  expiresAt: number;
}

type FetchFn = typeof fetch;

// ---------------------------------------------------------------------------
// PKCE helpers
// ---------------------------------------------------------------------------

function base64UrlEncode(buffer: Buffer): string {
  return buffer
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

export function generateCodeVerifier(): string {
  return base64UrlEncode(randomBytes(32));
}

export function generateCodeChallenge(verifier: string): string {
  return base64UrlEncode(createHash("sha256").update(verifier).digest());
}

export function generateState(): string {
  return base64UrlEncode(randomBytes(16));
}

export function buildAuthorizeUrl(opts: {
  codeChallenge: string;
  state: string;
  redirectUri?: string;
}): URL {
  const url = new URL(CHATGPT_AUTHORIZE_URL);
  url.searchParams.set("client_id", CHATGPT_CLIENT_ID);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("redirect_uri", opts.redirectUri || CHATGPT_REDIRECT_URI);
  url.searchParams.set("scope", CHATGPT_OAUTH_SCOPE);
  url.searchParams.set("code_challenge", opts.codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("state", opts.state);
  url.searchParams.set("id_token_add_organizations", "true");
  url.searchParams.set("codex_cli_simplified_flow", "true");
  return url;
}

// ---------------------------------------------------------------------------
// JWT helpers (decode only — signature verification happens server-side)
// ---------------------------------------------------------------------------

export function decodeJwtPayload(token: string): Record<string, any> | null {
  try {
    const part = token.split(".")[1];
    if (!part) return null;
    const base64 = part.replace(/-/g, "+").replace(/_/g, "/");
    const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, "=");
    return JSON.parse(Buffer.from(padded, "base64").toString("utf-8"));
  } catch {
    return null;
  }
}

export function extractChatGPTAccountId(token: string | undefined): string | undefined {
  if (!token) return undefined;
  const payload = decodeJwtPayload(token);
  if (!payload) return undefined;
  const authClaim = payload["https://api.openai.com/auth"];
  const accountId =
    (authClaim && typeof authClaim === "object" ? authClaim.chatgpt_account_id : undefined) ??
    payload.chatgpt_account_id;
  return typeof accountId === "string" && accountId ? accountId : undefined;
}

function buildSessionFromTokenResponse(
  json: any,
  previous?: ChatGPTSession | null
): ChatGPTSession {
  const accessToken: string = json.access_token;
  const idToken: string | undefined = json.id_token || previous?.idToken;
  const accountId =
    extractChatGPTAccountId(idToken) ||
    extractChatGPTAccountId(accessToken) ||
    previous?.accountId;
  const idPayload = idToken ? decodeJwtPayload(idToken) : null;
  const accessPayload = decodeJwtPayload(accessToken);
  let expiresAt = Date.now() + ((json.expires_in as number) || 3600) * 1000;
  if (accessPayload && typeof accessPayload.exp === "number") {
    expiresAt = accessPayload.exp * 1000;
  }
  return {
    accessToken,
    refreshToken: json.refresh_token || previous?.refreshToken,
    idToken,
    accountId,
    email:
      (idPayload && typeof idPayload.email === "string" ? idPayload.email : undefined) ||
      previous?.email,
    expiresAt,
  };
}

// ---------------------------------------------------------------------------
// Session persistence
// ---------------------------------------------------------------------------

export function getChatGPTAuthPath(): string {
  return path.join(getRootConfigDir(), "chatgpt-auth.json");
}

export function loadChatGPTSession(): ChatGPTSession | null {
  try {
    const raw = fs.readFileSync(getChatGPTAuthPath(), "utf-8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed.accessToken !== "string" || !parsed.accessToken) return null;
    return parsed as ChatGPTSession;
  } catch {
    return null;
  }
}

export function saveChatGPTSession(session: ChatGPTSession): void {
  const filePath = getChatGPTAuthPath();
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(session, null, 2), { mode: 0o600 });
}

export function clearChatGPTSession(): void {
  try {
    fs.unlinkSync(getChatGPTAuthPath());
  } catch {}
}

export function isChatGPTLoggedIn(): boolean {
  return loadChatGPTSession() !== null;
}

// ---------------------------------------------------------------------------
// Token exchange / refresh
// ---------------------------------------------------------------------------

async function postTokenRequest(
  body: URLSearchParams,
  fetchFn: FetchFn
): Promise<any> {
  const res = await fetchFn(CHATGPT_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: body.toString(),
  });
  const json: any = await res.json().catch(() => ({}));
  if (!res.ok || !json.access_token) {
    const detail = json.error_description || json.error || `HTTP ${res.status}`;
    throw new Error(`ChatGPT token request failed: ${detail}`);
  }
  return json;
}

export async function exchangeCodeForTokens(
  code: string,
  codeVerifier: string,
  redirectUri: string = CHATGPT_REDIRECT_URI,
  fetchFn: FetchFn = fetch
): Promise<ChatGPTSession> {
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    client_id: CHATGPT_CLIENT_ID,
    code,
    redirect_uri: redirectUri,
    code_verifier: codeVerifier,
  });
  const json = await postTokenRequest(body, fetchFn);
  const session = buildSessionFromTokenResponse(json);
  saveChatGPTSession(session);
  return session;
}

export async function refreshChatGPTSession(
  session: ChatGPTSession,
  fetchFn: FetchFn = fetch
): Promise<ChatGPTSession> {
  if (!session.refreshToken) {
    throw new Error("ChatGPT session has no refresh token. Please log in again.");
  }
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    client_id: CHATGPT_CLIENT_ID,
    refresh_token: session.refreshToken,
  });
  const json = await postTokenRequest(body, fetchFn);
  const refreshed = buildSessionFromTokenResponse(json, session);
  saveChatGPTSession(refreshed);
  return refreshed;
}

/**
 * Returns a currently-valid access token, refreshing it first when it is
 * expired (or about to expire). Throws when there is no saved session.
 */
export async function getValidChatGPTAccessToken(
  fetchFn: FetchFn = fetch
): Promise<string> {
  const session = loadChatGPTSession();
  if (!session) {
    throw new Error(
      "Not logged in with ChatGPT. Run /login and choose ChatGPT (OAuth), or `superagent login chatgpt`."
    );
  }
  if (session.expiresAt - Date.now() > REFRESH_SKEW_MS) {
    return session.accessToken;
  }
  if (session.refreshToken) {
    const refreshed = await refreshChatGPTSession(session, fetchFn);
    return refreshed.accessToken;
  }
  return session.accessToken;
}

// ---------------------------------------------------------------------------
// Interactive browser login (authorization-code flow on localhost)
// ---------------------------------------------------------------------------

export interface ChatGPTLoginOptions {
  timeoutMs?: number;
  port?: number;
  fetchFn?: FetchFn;
  openBrowser?: (url: URL) => Promise<void> | void;
  onAuthorizeUrl?: (url: URL) => void;
}

const SUCCESS_HTML = `<!doctype html><html><head><meta charset="utf-8"><title>SuperAgent</title></head><body style="font-family:system-ui,sans-serif;text-align:center;padding:48px 16px"><h1>✅ ChatGPT login successful</h1><p>You can close this tab and return to SuperAgent.</p></body></html>`;
const FAILURE_HTML = `<!doctype html><html><head><meta charset="utf-8"><title>SuperAgent</title></head><body style="font-family:system-ui,sans-serif;text-align:center;padding:48px 16px"><h1>❌ ChatGPT login failed</h1><p>Return to SuperAgent and try again.</p></body></html>`;

export async function loginWithChatGPT(
  options: ChatGPTLoginOptions = {}
): Promise<ChatGPTSession> {
  const port = options.port ?? CHATGPT_REDIRECT_PORT;
  const redirectUri = `http://localhost:${port}/auth/callback`;
  const fetchFn = options.fetchFn ?? fetch;
  const verifier = generateCodeVerifier();
  const challenge = generateCodeChallenge(verifier);
  const state = generateState();
  const authorizeUrl = buildAuthorizeUrl({ codeChallenge: challenge, state, redirectUri });

  // A waiting attempt must give up the port before this one tries to bind it.
  cancelPendingLogin(port, new Error("ChatGPT login was cancelled by a newer login attempt."));

  return new Promise<ChatGPTSession>((resolve, reject) => {
    let settled = false;
    let server: Server | null = null;
    let stopListening: (() => void) | null = null;
    let handle: { cancel: (reason: Error) => void } | null = null;

    const finish = (err: Error | null, session?: ChatGPTSession) => {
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
      // If keep-alive sockets delay close(), settle anyway after a grace period.
      setTimeout(settle, 500).unref?.();
    };

    handle = { cancel: (reason: Error) => finish(reason) };
    registerPendingLogin(port, handle.cancel);

    const timer = setTimeout(() => {
      finish(new Error("ChatGPT login timed out waiting for the browser callback."));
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
      if (url.pathname !== "/auth/callback") {
        res.writeHead(404).end("Not found");
        return;
      }
      const error = url.searchParams.get("error");
      const code = url.searchParams.get("code");
      const returnedState = url.searchParams.get("state");
      if (error) {
        res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" }).end(FAILURE_HTML);
        finish(new Error(`ChatGPT login was cancelled or denied (${error}).`));
        return;
      }
      if (!code || returnedState !== state) {
        res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" }).end(FAILURE_HTML);
        finish(new Error("ChatGPT login failed: invalid callback (missing code or state mismatch)."));
        return;
      }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(SUCCESS_HTML);
      exchangeCodeForTokens(code, verifier, redirectUri, fetchFn).then(
        (session) => finish(null, session),
        (err) => finish(err instanceof Error ? err : new Error(String(err)))
      );
    });

    stopListening = startLoginCallbackListener({
      server,
      port,
      redirectUri,
      authorizeUrl,
      loginLabel: "ChatGPT",
      onListening,
      onFailure: (error) => finish(error),
    });
  });
}

// ---------------------------------------------------------------------------
// Live model catalog (Codex backend GET /models)
// ---------------------------------------------------------------------------

/** Query value the Codex backend requires on GET /models (client version gate). */
export const CHATGPT_MODELS_CLIENT_VERSION = "1.0.0";

export interface ChatGPTModelInfo {
  slug: string;
  displayName?: string;
  /** Codex visibility: "list" models are user-selectable, "hide" are internal. */
  visibility?: string;
  supportedInApi: boolean;
  priority: number;
  contextWindow?: number;
}

/**
 * Fetch the account's model catalog from the Codex backend
 * (`GET {CHATGPT_BASE_URL}/models?client_version=…`, OAuth-authenticated).
 * The supported set is plan/account-specific — callers must not hardcode
 * model slugs for ChatGPT accounts. Throws on HTTP/network failure so
 * callers can fall back explicitly.
 */
export async function fetchChatGPTModelCatalog(
  fetchFn: FetchFn = fetch,
): Promise<ChatGPTModelInfo[]> {
  const authedFetch = createChatGPTFetch(fetchFn);
  const url = `${CHATGPT_BASE_URL}/models?client_version=${encodeURIComponent(CHATGPT_MODELS_CLIENT_VERSION)}`;
  const res = await authedFetch(url, { method: "GET" });
  if (!res.ok) {
    throw new Error(`ChatGPT models endpoint returned HTTP ${res.status}.`);
  }
  const json = (await res.json()) as any;
  const arr: any[] = Array.isArray(json?.models)
    ? json.models
    : Array.isArray(json?.data)
      ? json.data
      : [];
  return arr
    .map((m: any): ChatGPTModelInfo | null => {
      const slug = typeof m?.slug === "string" ? m.slug : typeof m?.id === "string" ? m.id : null;
      if (!slug) return null;
      return {
        slug,
        displayName: typeof m?.display_name === "string" ? m.display_name : undefined,
        visibility: typeof m?.visibility === "string" ? m.visibility : undefined,
        supportedInApi: m?.supported_in_api !== false,
        priority: typeof m?.priority === "number" ? m.priority : Number.MAX_SAFE_INTEGER,
        contextWindow: typeof m?.context_window === "number" ? m.context_window : undefined,
      };
    })
    .filter((m): m is ChatGPTModelInfo => m !== null)
    .sort((a, b) => a.priority - b.priority);
}

/**
 * User-selectable model slugs for this ChatGPT account, in picker order:
 * API-supported models with visibility "list" first (by priority); when the
 * account exposes none as listed, all API-supported models by priority.
 */
export async function fetchChatGPTModels(fetchFn: FetchFn = fetch): Promise<string[]> {
  const catalog = await fetchChatGPTModelCatalog(fetchFn);
  const listed = catalog.filter((m) => m.supportedInApi && m.visibility === "list");
  const pool = listed.length > 0 ? listed : catalog.filter((m) => m.supportedInApi);
  return pool.map((m) => m.slug);
}

// ---------------------------------------------------------------------------
// Fetch wrapper for the AI SDK (injects a fresh token + account headers)
// ---------------------------------------------------------------------------

export function createChatGPTFetch(fetchFn: FetchFn = fetch): FetchFn {
  return (async (input: any, init?: any) => {
    const accessToken = await getValidChatGPTAccessToken(fetchFn);
    const session = loadChatGPTSession();
    const headers = new Headers((init && init.headers) || undefined);
    headers.set("Authorization", `Bearer ${accessToken}`);
    if (session?.accountId) headers.set("ChatGPT-Account-Id", session.accountId);
    headers.set("originator", "superagent");
    headers.set("OpenAI-Beta", "responses=experimental");
    // The Codex backend is streaming-only: it rejects Responses requests
    // without store:false ("Store must be set to false") and stream:true
    // ("Stream must be set to true"); the AI SDK leaves both unset unless
    // the caller streams. Force both on JSON Responses bodies, and for
    // non-streaming callers aggregate the SSE stream back into the final
    // Responses JSON (the response.completed event carries the full object).
    let body = init?.body;
    let rewroteBody = false;
    let callerWantsStream = false;
    if (typeof body === "string" && body) {
      try {
        const parsed = JSON.parse(body);
        if (
          parsed &&
          typeof parsed === "object" &&
          !Array.isArray(parsed) &&
          ("input" in parsed || "model" in parsed)
        ) {
          callerWantsStream = parsed.stream === true;
          parsed.store = false;
          parsed.stream = true;
          // Codex backend rejects sampling params the AI SDK sends by default.
          delete parsed.temperature;
          delete parsed.top_p;
          // The AI SDK sends strict:true on every function tool by default.
          // Strict schemas require additionalProperties:false on every object
          // level, which SuperAgent's loose tool schemas (optional props,
          // minItems, …) don't satisfy, so the backend rejects the request
          // ("additionalProperties must be false for a strict schema").
          // Opt out of strict and close plain object schemas defensively.
          const visitSchema = (schema: any): void => {
            if (!schema || typeof schema !== "object" || Array.isArray(schema)) return;
            if (schema.type === "object" && schema.properties && typeof schema.properties === "object" && schema.additionalProperties === undefined) {
              schema.additionalProperties = false;
            }
            if (schema.properties && typeof schema.properties === "object") Object.values(schema.properties).forEach(visitSchema);
            if (schema.items) visitSchema(schema.items);
            if (schema.additionalProperties && typeof schema.additionalProperties === "object") visitSchema(schema.additionalProperties);
            for (const key of ["allOf", "anyOf", "oneOf"] as const) {
              const subs = schema[key];
              if (Array.isArray(subs)) subs.forEach(visitSchema);
            }
            if (schema.not) visitSchema(schema.not);
            for (const key of ["$defs", "definitions"] as const) {
              const defs = schema[key];
              if (defs && typeof defs === "object") Object.values(defs).forEach(visitSchema);
            }
          };
          if (Array.isArray(parsed.tools)) {
            for (const tool of parsed.tools) {
              if (!tool || typeof tool !== "object") continue;
              delete tool.strict;
              if (tool.function && typeof tool.function === "object") delete tool.function.strict;
              visitSchema(tool.parameters ?? tool.function?.parameters);
            }
          }
          if (parsed.text?.format && typeof parsed.text.format === "object") delete parsed.text.format.strict;
          // ...and enforces a minimum output-token budget.
          if (typeof parsed.max_output_tokens === "number" && parsed.max_output_tokens < 16) {
            parsed.max_output_tokens = 16;
          }
          body = JSON.stringify(parsed);
          rewroteBody = true;
        }
      } catch {
        // Non-JSON body: leave untouched.
      }
    }
    const res = await fetchFn(input, { ...(init || {}), headers, body });
    if (!rewroteBody || callerWantsStream || !res || !res.ok || typeof res.text !== "function") {
      return res;
    }
    const sseText = await res.text();
    let completed: any;
    let deltaText = "";
    for (const line of sseText.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("data:")) continue;
      const data = trimmed.slice(5).trim();
      if (!data || data === "[DONE]") continue;
      try {
        const event = JSON.parse(data);
        if (event?.type === "response.completed" && event.response) {
          completed = event.response;
        } else if (event?.type === "response.output_text.delta" && typeof event.delta === "string") {
          deltaText += event.delta;
        }
      } catch {
        // ignore malformed SSE lines
      }
    }
    if (completed) {
      return new Response(JSON.stringify(completed), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response(
      JSON.stringify({
        error: {
          message: deltaText
            ? `ChatGPT stream ended without a completed response (partial text: ${deltaText.slice(0, 200)})`
            : "ChatGPT stream ended without a completed response.",
          type: "server_error",
        },
      }),
      { status: 502, headers: { "content-type": "application/json" } },
    );
  }) as FetchFn;
}
