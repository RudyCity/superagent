import crypto from "crypto";
import path from "path";
import fs from "fs";
import os from "os";
import type http from "http";

const ALLOWED_ORIGIN_PATTERN = /^(?:https?:\/\/((localhost|127\.0\.0\.1)(:\d+)?|[a-zA-Z0-9-]+\.trycloudflare\.com)|chrome-extension:\/\/[a-p]{32})$/i;

export function resolveCorsOrigin(origin: string | string[] | undefined): string | undefined {
  const value = Array.isArray(origin) ? origin[0] : origin;
  return value && ALLOWED_ORIGIN_PATTERN.test(value) ? value : undefined;
}

export function buildCorsHeaders(req: http.IncomingMessage): Record<string, string> {
  const headers: Record<string, string> = {
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS, DELETE",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, x-workspace-path, x-auth-token, x-client-mode, x-session-id",
    "Vary": "Origin"
  };
  const allowOrigin = resolveCorsOrigin(req.headers.origin as string | undefined);
  if (allowOrigin) {
    headers["Access-Control-Allow-Origin"] = allowOrigin;
  }
  return headers;
}

let serverAuthToken = "";

/**
 * A same-machine Chrome extension origin may drive the local Core without the
 * long-lived bearer token. The browser cannot read the Core's server-info file,
 * and asking the user to copy a rotating 48-hex secret is not a security gain:
 * a web page cannot reach this path (its CORS preflight is rejected), and any
 * installed extension already runs with local privileges.
 *
 * This only ever applies to a loopback socket, a chrome-extension:// origin and
 * an explicit extension client mode; everything else still needs the token.
 */
/**
 * Optional operator allowlist of Chrome extension IDs. When set, an extension
 * origin that is not listed can neither bootstrap the bearer token nor use the
 * extension auth exemption. Unset keeps the historical local behaviour.
 */
function extensionAllowlist(): Set<string> {
  return new Set(
    String(process.env.SUPERAGENT_EXTENSION_ALLOWLIST || "")
      .split(/[\s,;]+/)
      .map((id) => id.trim().toLowerCase())
      .filter(Boolean)
  );
}

function extensionIdFromOrigin(origin: string): string | null {
  const match = /^chrome-extension:\/\/([a-p]{32})$/i.exec(origin);
  return match ? match[1].toLowerCase() : null;
}

export function isAllowedExtensionOrigin(origin: string | undefined): boolean {
  const id = extensionIdFromOrigin(String(origin || ""));
  if (!id) return false;
  const allowlist = extensionAllowlist();
  return allowlist.size === 0 || allowlist.has(id);
}

export function isLocalExtensionRequest(req: http.IncomingMessage): boolean {
  const remote = req.socket?.remoteAddress || "";
  const isLoopback = remote === "127.0.0.1" || remote === "::1" || remote === "::ffff:127.0.0.1";
  if (!isLoopback) return false;
  const origin = String(req.headers.origin || "");
  if (!isAllowedExtensionOrigin(origin)) return false;
  return String(req.headers["x-client-mode"] || "").toLowerCase().includes("chrome");
}

/** True for a filesystem root such as `C:\` or `/`; never a valid trusted workspace. */
export function isFilesystemRootPath(target: string): boolean {
  const resolved = path.resolve(target);
  return path.parse(resolved).root === resolved;
}

export function ensureServerAuthToken(): string {
  if (!serverAuthToken) {
    // Only explicitly supervised workers inherit the stable bearer token.
    // An updated worker generation must not invalidate existing clients.
    const injected = process.env.SUPERAGENT_CORE_WORKER === "1"
      ? process.env.SUPERAGENT_SERVER_AUTH_TOKEN
      : undefined;
    serverAuthToken = injected && /^[a-f0-9]{48}$/.test(injected)
      ? injected
      : crypto.randomBytes(24).toString("hex");
  }
  return serverAuthToken;
}

export function getServerAuthToken(port?: number): string {
  if (port) {
    try {
      const portServerInfoPath = path.join(os.homedir(), ".superagent-r", `server-info-${port}.json`);
      if (fs.existsSync(portServerInfoPath)) {
        const data = JSON.parse(fs.readFileSync(portServerInfoPath, "utf-8"));
        if (data?.authToken) {
          return data.authToken;
        }
      }
    } catch {}
  }
  if (serverAuthToken) return serverAuthToken;
  try {
    const serverInfoPath = path.join(os.homedir(), ".superagent-r", "server-info.json");
    if (fs.existsSync(serverInfoPath)) {
      const data = JSON.parse(fs.readFileSync(serverInfoPath, "utf-8"));
      if (data?.authToken) {
        if (!port || data.port === port) {
          serverAuthToken = data.authToken;
          return serverAuthToken;
        }
      }
    }
  } catch {}
  return ensureServerAuthToken();
}

function tokenMatches(supplied: string): boolean {
  if (!supplied || !serverAuthToken) return false;
  const a = Buffer.from(supplied);
  const b = Buffer.from(serverAuthToken);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export function isRequestAuthorized(req: http.IncomingMessage, parsedUrl?: URL): boolean {
  if (isLocalExtensionRequest(req)) return true;
  const authHeader = (req.headers["authorization"] as string) || "";
  const bearer = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
  const headerToken = ((req.headers["x-auth-token"] as string) || "").trim();
  let queryToken = "";
  if (!bearer && !headerToken) {
    const url = parsedUrl || new URL(req.url || "", `http://${req.headers.host || "localhost"}`);
    queryToken = (url.searchParams.get("token") || "").trim();
  }
  return tokenMatches(bearer) || tokenMatches(headerToken) || tokenMatches(queryToken);
}

function normalizeForCompare(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export function isPathInside(base: string, target: string): boolean {
  const rel = path.relative(normalizeForCompare(base), normalizeForCompare(target));
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

export function isPathInsideOrEqual(base: string, target: string): boolean {
  return normalizeForCompare(base) === normalizeForCompare(target) || isPathInside(base, target);
}
