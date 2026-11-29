import fs from "fs";
import path from "path";
import os from "os";
import crypto from "crypto";
import { getRootConfigDir } from "../config/paths.js";
import {
  deleteRemoteAgentSecret,
  inspectRemoteAgentSecret,
  loadRemoteAgentSecret,
  storeRemoteAgentSecret,
} from "./remoteAgentSecretStore.js";

export type RemoteAgentTransport = "telegram" | "websocket" | "https";
export type MuseWsMode = "server" | "client";

export interface RemoteAgentConfig {
  botToken?: string;
  /** Secret reference used when the Telegram token is stored outside remote-agent.json. */
  botTokenSecretRef?: string;
  groupId?: string | number;
  museBotId?: string | number;
  defaultWorkspace?: string;
  workspaces?: string[];
  asRunner?: boolean;
  systemPrompt?: string;
  /** Explicit opt-in. "off" is the safe default. */
  museAutoStartMode?: "off" | "telegram" | "websocket";
  // WebSocket & Cloudflare Tunnel parameters
  transport?: RemoteAgentTransport;
  wsPort?: number;
  wsHost?: string;
  wsToken?: string;
  wsPath?: string;
  cfAccessClientId?: string;
  cfAccessClientSecret?: string;
  wsMode?: MuseWsMode;
  wsRemoteUrl?: string;
  // Token refresh and rotation parameters
  previousWsToken?: string;
  tokenRotatedAt?: number;
  tokenGracePeriodMs?: number;
  tokenTtlSeconds?: number;
  autoTokenRefresh?: boolean;
}

const DEFAULT_CONFIG: RemoteAgentConfig = {};

export function getRemoteAgentConfigPath(customPath?: string): string {
  if (customPath) return customPath;
  try {
    return path.join(getRootConfigDir(), "remote-agent.json");
  } catch {
    return path.join(os.homedir(), ".superagent-r", "remote-agent.json");
  }
}

type RemoteAgentConfigCacheEntry = {
  path: string;
  mtimeMs: number;
  size: number;
  raw: RemoteAgentConfig;
  hydrated?: RemoteAgentConfig;
  secretsMtimeMs?: number;
};

let remoteAgentConfigCache: RemoteAgentConfigCacheEntry | null = null;

/** Drop the parsed-config cache (used by writers and by tests). */
export function clearRemoteAgentConfigCache(): void {
  remoteAgentConfigCache = null;
}

function safeStat(filePath: string): { mtimeMs: number; size: number } | null {
  try {
    const stat = fs.statSync(filePath);
    return { mtimeMs: stat.mtimeMs, size: stat.size };
  } catch {
    return null;
  }
}

/**
 * Load the remote-agent configuration.
 *
 * `hydrateSecrets: false` returns the config exactly as persisted, without
 * resolving `botTokenSecretRef`. That matters on the interactive render path:
 * resolving the reference on Windows spawns PowerShell synchronously for DPAPI
 * decryption (measured 0.6-3.0 s per call), and `isMuseRunnerActive()` runs
 * three times per App render. Activity checks therefore never hydrate.
 *
 * The parsed document is cached by mtime+size, and the hydrated variant is
 * additionally keyed by the secret file's mtime, so repeated calls cost one
 * `statSync` instead of a file read plus a PowerShell spawn.
 */
export function loadRemoteAgentConfig(
  customPath?: string,
  options: { hydrateSecrets?: boolean } = {}
): RemoteAgentConfig {
  const hydrate = options.hydrateSecrets !== false;
  const filePath = getRemoteAgentConfigPath(customPath);
  const stat = safeStat(filePath);

  if (!stat) {
    return { ...DEFAULT_CONFIG };
  }

  let entry = remoteAgentConfigCache;
  if (!entry || entry.path !== filePath || entry.mtimeMs !== stat.mtimeMs || entry.size !== stat.size) {
    let parsed: RemoteAgentConfig = {};
    try {
      const raw = fs.readFileSync(filePath, "utf-8");
      parsed = JSON.parse(raw) as RemoteAgentConfig;
    } catch {
      // Invalid JSON: behave like the original loader (empty config).
      return { ...DEFAULT_CONFIG };
    }
    entry = { path: filePath, mtimeMs: stat.mtimeMs, size: stat.size, raw: { ...DEFAULT_CONFIG, ...parsed } };
    remoteAgentConfigCache = entry;
  }

  if (!hydrate) {
    return { ...entry.raw };
  }

  const secretsPath = path.join(getRootConfigDir(), "remote-agent-secrets.json");
  const secretsMtimeMs = safeStat(secretsPath)?.mtimeMs ?? -1;
  if (!entry.hydrated || entry.secretsMtimeMs !== secretsMtimeMs) {
    const loaded: RemoteAgentConfig = { ...entry.raw };
    if (!loaded.botToken && loaded.botTokenSecretRef) {
      try {
        loaded.botToken = loadRemoteAgentSecret(loaded.botTokenSecretRef);
      } catch {
        // Fail closed: a secret reference that cannot be decrypted does not
        // fall back to any guessed credential.
        loaded.botToken = undefined;
      }
    }
    entry.hydrated = loaded;
    entry.secretsMtimeMs = secretsMtimeMs;
  }

  return { ...entry.hydrated };
}

export function saveRemoteAgentConfig(config: RemoteAgentConfig, customPath?: string): void {
  const filePath = getRemoteAgentConfigPath(customPath);
  try {
    const dir = path.dirname(filePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
    // Never re-persist a hydrated secret into remote-agent.json.
    const persisted: RemoteAgentConfig = { ...config };
    if (persisted.botTokenSecretRef) delete persisted.botToken;
    fs.writeFileSync(filePath, JSON.stringify(persisted, null, 2), {encoding:"utf-8",mode:0o600});
    try { fs.chmodSync(filePath, 0o600); } catch {}
    remoteAgentConfigCache = null;
  } catch (err: any) {
    throw new Error(`Failed to save remote agent config: ${err.message}`);
  }
}

export function updateRemoteAgentConfig(
  patch: Partial<RemoteAgentConfig>,
  customPath?: string
): RemoteAgentConfig {
  const existing = loadRemoteAgentConfig(customPath);
  const updated: RemoteAgentConfig = {
    ...existing,
    ...patch,
  };

  // Main Muse/Telegram config writes use secure storage automatically.
  // Custom per-owner configs keep their own isolated credential semantics.
  if (!customPath && Object.prototype.hasOwnProperty.call(patch, "botToken")) {
    const nextToken=patch.botToken;
    if (typeof nextToken==="string" && nextToken.trim()) {
      storeRemoteAgentSecret(MUSE_TELEGRAM_SECRET_REF,nextToken);
      updated.botToken=undefined;
      updated.botTokenSecretRef=MUSE_TELEGRAM_SECRET_REF;
    } else {
      try { deleteRemoteAgentSecret(existing.botTokenSecretRef || MUSE_TELEGRAM_SECRET_REF); } catch {}
      updated.botToken=undefined;
      updated.botTokenSecretRef=undefined;
    }
  }

  saveRemoteAgentConfig(updated, customPath);
  return customPath ? updated : loadRemoteAgentConfig(customPath);
}

export const MUSE_TELEGRAM_SECRET_REF = "muse.telegram.bot-token";

export function setMuseTelegramBotTokenSecure(
  token: string | undefined,
  customPath?: string
): RemoteAgentConfig {
  const existing = loadRemoteAgentConfig(customPath);
  if (!token) {
    try { deleteRemoteAgentSecret(existing.botTokenSecretRef || MUSE_TELEGRAM_SECRET_REF); } catch {}
    const updated: RemoteAgentConfig = {
      ...existing,
      botToken: undefined,
      botTokenSecretRef: undefined,
    };
    saveRemoteAgentConfig(updated, customPath);
    return updated;
  }
  storeRemoteAgentSecret(MUSE_TELEGRAM_SECRET_REF, token);
  const updated: RemoteAgentConfig = {
    ...existing,
    botToken: undefined,
    botTokenSecretRef: MUSE_TELEGRAM_SECRET_REF,
  };
  saveRemoteAgentConfig(updated, customPath);
  return loadRemoteAgentConfig(customPath);
}

export function migrateMuseTelegramBotTokenToSecureStorage(customPath?: string) {
  const config=loadRemoteAgentConfig(customPath);
  if (config.botTokenSecretRef) {
    return inspectRemoteAgentSecret(config.botTokenSecretRef);
  }
  if (!config.botToken) return inspectRemoteAgentSecret(MUSE_TELEGRAM_SECRET_REF);
  setMuseTelegramBotTokenSecure(config.botToken, customPath);
  return inspectRemoteAgentSecret(MUSE_TELEGRAM_SECRET_REF);
}

export function getMuseTelegramSecretStorage(customPath?: string) {
  const config=loadRemoteAgentConfig(customPath);
  if (config.botTokenSecretRef) return inspectRemoteAgentSecret(config.botTokenSecretRef);
  return {
    configured:Boolean(config.botToken),
    storage:config.botToken ? "legacy-plaintext" : "none",
    platformProtected:false,
  };
}

export function getMuseRuntimeConfigRevision(config: RemoteAgentConfig = loadRemoteAgentConfig()): string {
  const canonical={
    botToken:config.botToken||"",
    groupId:config.groupId===undefined?"":String(config.groupId),
    museBotId:config.museBotId===undefined?"":String(config.museBotId),
    workspaces:getWatchedWorkspaces(config),
    defaultWorkspace:config.defaultWorkspace||"",
    transport:config.transport||"telegram",
    wsPort:config.wsPort||9225,
    wsHost:config.wsHost||"127.0.0.1",
    wsPath:config.wsPath||"/muse",
    wsMode:config.wsMode||"server",
    wsRemoteUrl:config.wsRemoteUrl||"",
  };
  return crypto.createHash("sha256").update(JSON.stringify(canonical)).digest("hex").slice(0,16);
}

/**
 * Masks a bot token or secret so it can be safely displayed in the UI or CLI.
 * Never prints the raw token or secret.
 */
export function maskToken(token?: string): string {
  if (!token || typeof token !== "string" || token.trim() === "") {
    return "(not configured)";
  }
  const trimmed = token.trim();
  if (trimmed.length <= 8) {
    return "********";
  }
  return trimmed.slice(0, 4) + "..." + trimmed.slice(-4);
}

export function maskSecret(secret?: string): string {
  return maskToken(secret);
}

/**
 * Generates a cryptographically secure random bearer token for WebSocket authentication.
 */
export function generateSecureWsToken(): string {
  return crypto.randomBytes(32).toString("base64url");
}

export const DEFAULT_TOKEN_GRACE_PERIOD_MS = 5 * 60 * 1000; // 5 minutes

/**
 * Rotates the WebSocket Bearer token, preserving the previous token for a grace period
 * to allow seamless handover without breaking active reconnecting clients.
 */
export function rotateWsToken(
  customPath?: string,
  gracePeriodMs: number = DEFAULT_TOKEN_GRACE_PERIOD_MS
): { newToken: string; previousToken?: string } {
  const existing = loadRemoteAgentConfig(customPath);
  const previousToken = existing.wsToken;
  const newToken = generateSecureWsToken();
  const now = Date.now();

  updateRemoteAgentConfig(
    {
      wsToken: newToken,
      previousWsToken: previousToken,
      tokenRotatedAt: now,
      tokenGracePeriodMs: gracePeriodMs,
      transport: "websocket",
    },
    customPath
  );

  return { newToken, previousToken };
}

/**
 * Checks if Muse WebSocket transport is configured and active.
 */
export function isMuseWsActive(customPath?: string): boolean {
  const cfg = loadRemoteAgentConfig(customPath);
  if (cfg.transport !== "websocket") return false;
  if (cfg.wsMode === "client") {
    return Boolean(cfg.wsRemoteUrl && (cfg.wsToken || cfg.cfAccessClientId));
  }
  return Boolean(cfg.wsToken || cfg.cfAccessClientId || cfg.wsPort);
}

/**
 * Checks if Muse is active as the default runner for chat prompts.
 * Requires asRunner to be true and either Telegram or WebSocket properly configured.
 */
export function isMuseRunnerActive(customPath?: string): boolean {
  // Called from the App render path three times per frame: never hydrate the
  // DPAPI secret here (resolving it spawns PowerShell synchronously).
  const cfg = loadRemoteAgentConfig(customPath, { hydrateSecrets: false });
  if (!cfg.asRunner) return false;
  if (cfg.transport === "websocket") {
    return isMuseWsActive(customPath);
  }
  // Presence of a secret reference means the token is configured even though
  // it is not decrypted on this path.
  return Boolean((cfg.botToken || cfg.botTokenSecretRef) && cfg.groupId && cfg.museBotId);
}

/**
 * Returns an array of normalized absolute paths for all configured watched workspaces.
 * Falls back to defaultWorkspace or fallbackWorkspace or process.cwd().
 */
export function getWatchedWorkspaces(
  config?: RemoteAgentConfig,
  fallbackWorkspace?: string
): string[] {
  const cfg = config || loadRemoteAgentConfig();
  const rawList: string[] = [];

  if (Array.isArray(cfg.workspaces) && cfg.workspaces.length > 0) {
    rawList.push(...cfg.workspaces);
  }
  if (cfg.defaultWorkspace && !rawList.includes(cfg.defaultWorkspace)) {
    rawList.unshift(cfg.defaultWorkspace);
  }
  if (rawList.length === 0) {
    rawList.push(fallbackWorkspace || process.cwd());
  }

  const seen = new Set<string>();
  const normalized: string[] = [];

  for (const item of rawList) {
    if (typeof item === "string" && item.trim()) {
      const resolved = path.resolve(item.trim());
      const key = process.platform === "win32" ? resolved.toLowerCase() : resolved;
      if (!seen.has(key)) {
        seen.add(key);
        normalized.push(resolved);
      }
    }
  }

  return normalized.length > 0 ? normalized : [path.resolve(process.cwd())];
}

/**
 * Adds a workspace path to the configured watched workspaces.
 */
export function addWatchedWorkspace(
  workspacePath: string,
  customPath?: string
): RemoteAgentConfig {
  const existing = loadRemoteAgentConfig(customPath);
  const currentList = Array.isArray(existing.workspaces) ? [...existing.workspaces] : [];
  const resolved = path.resolve(workspacePath.trim());

  const exists = currentList.some((w) => {
    const r = path.resolve(w);
    return process.platform === "win32"
      ? r.toLowerCase() === resolved.toLowerCase()
      : r === resolved;
  });

  if (!exists) {
    currentList.push(resolved);
  }

  return updateRemoteAgentConfig(
    {
      workspaces: currentList,
      defaultWorkspace: existing.defaultWorkspace || resolved,
    },
    customPath
  );
}

/**
 * Removes a workspace path from the configured watched workspaces.
 */
export function removeWatchedWorkspace(
  workspacePath: string,
  customPath?: string
): RemoteAgentConfig {
  const existing = loadRemoteAgentConfig(customPath);
  const currentList = Array.isArray(existing.workspaces) ? [...existing.workspaces] : [];
  const resolved = path.resolve(workspacePath.trim());

  const filtered = currentList.filter((w) => {
    const r = path.resolve(w);
    return process.platform === "win32"
      ? r.toLowerCase() !== resolved.toLowerCase()
      : r !== resolved;
  });

  let newDefault = existing.defaultWorkspace;
  if (newDefault) {
    const defResolved = path.resolve(newDefault);
    const defMatches = process.platform === "win32"
      ? defResolved.toLowerCase() === resolved.toLowerCase()
      : defResolved === resolved;
    if (defMatches) {
      newDefault = filtered.length > 0 ? filtered[0] : undefined;
    }
  }

  return updateRemoteAgentConfig(
    {
      workspaces: filtered,
      defaultWorkspace: newDefault,
    },
    customPath
  );
}

/**
 * Sets the full list of watched workspaces.
 */
export function setWatchedWorkspaces(
  workspaces: string[],
  customPath?: string
): RemoteAgentConfig {
  const normalized = workspaces.map((w) => path.resolve(w.trim()));
  const first = normalized[0];
  return updateRemoteAgentConfig(
    {
      workspaces: normalized,
      defaultWorkspace: first,
    },
    customPath
  );
}


