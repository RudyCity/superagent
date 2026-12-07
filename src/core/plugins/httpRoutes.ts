/**
 * Plugin-contributed HTTP routes.
 *
 * Routes are mounted under `/api/plugin/<pluginId>/<path>` so a plugin can never
 * claim a Core path. The owner of the HTTP server imports `pluginHttpRegistry`
 * and dispatches a match before its built-in routing table.
 */

import type { ManifestIssue, PluginManifest, PluginRunSpec } from "./manifest.js";
import type { PluginEnvelope } from "./sdk.js";
import { callPluginHandler, formatHandlerResult } from "./inProcess.js";
import { resolvePluginConfig } from "./pluginConfig.js";
import { getPluginConfig } from "./pluginConfig.js";

export type PluginRouteAuth = "operator" | "public";

export interface PluginHttpRouteDefinition {
  id: string;
  method: string;
  path: string;
  auth: PluginRouteAuth;
  /** `core` enforces the SuperAgent webhook HMAC; `plugin` delegates to the handler. */
  verify: "core" | "plugin";
  allowUnsignedLoopback: boolean;
  /** Operator config keys this handler may see; empty = manifest defaults only. */
  configKeys: string[];
  maxBodyBytes: number;
  pluginId: string;
  dir: string;
  manifest: PluginManifest;
  run: PluginRunSpec;
}

export interface PluginHttpMatch {
  definition: PluginHttpRouteDefinition;
  relativePath: string;
}

export type RegisterResult = { ok: true } | { ok: false; error: string };

export function pluginRoutePrefix(pluginId: string, routePath: string): string {
  const suffix = routePath.replace(/^\/+/, "");
  return suffix ? `/api/plugin/${pluginId}/${suffix}` : `/api/plugin/${pluginId}`;
}

class PluginHttpRouteRegistry {
  /**
   * Published generation. This is the only map `match()` ever reads, so a
   * request never observes a half-built route table.
   */
  private active = new Map<string, PluginHttpRouteDefinition>();
  /**
   * Generation being assembled inside an update transaction. While it exists,
   * `register()` and `list()` observe it; nothing dispatches from it.
   */
  private staging: Map<string, PluginHttpRouteDefinition> | undefined;

  private get working(): Map<string, PluginHttpRouteDefinition> {
    return this.staging ?? this.active;
  }

  /**
   * Open an update transaction. The published generation keeps serving requests
   * for the whole reload; `endUpdate()` publishes the staged one atomically.
   * A nested call reuses the open transaction (only the outermost
   * `endUpdate()` publishes), because reload is synchronous and non-reentrant.
   */
  beginUpdate(): void {
    if (this.staging) return;
    this.staging = new Map(this.active);
  }

  /**
   * Close the transaction opened by `beginUpdate()`.
   *
   * `commit` (default) atomically swaps the staged generation into place.
   * `commit = false` discards the staged generation and leaves the previous one
   * live, so a reload that throws never empties the route table. A call without
   * an open transaction is a no-op.
   */
  endUpdate(commit = true): void {
    const staged = this.staging;
    if (!staged) return;
    this.staging = undefined;
    if (commit) this.active = staged;
  }

  register(definition: PluginHttpRouteDefinition, issues: ManifestIssue[]): RegisterResult {
    if (definition.auth === "public" && definition.method !== "POST") {
      return { ok: false, error: `route "${definition.path}" may only be public for POST webhooks` };
    }
    if (definition.auth !== "operator" && definition.auth !== "public") {
      return { ok: false, error: `route "${definition.path}" has an unknown auth mode` };
    }
    if (definition.verify === "plugin" && definition.auth !== "public") {
      return { ok: false, error: `route "${definition.path}" uses verify:"plugin" but is not public` };
    }
    const key = `${definition.method} ${pluginRoutePrefix(definition.pluginId, definition.path)}`;
    const working = this.working;
    const existing = working.get(key);
    if (existing) {
      return { ok: false, error: `route "${key}" is already contributed by "${existing.pluginId}"` };
    }
    working.set(key, definition);
    issues.push({ severity: "warning", code: "http_route_exposed", message: `route ${key} is exposed by plugin "${definition.pluginId}"` });
    return { ok: true };
  }

  match(method: string, pathname: string): PluginHttpMatch | undefined {
    const candidates = [...this.active.values()]
      .filter((definition) => definition.method === method)
      .sort(
        (left, right) =>
          pluginRoutePrefix(right.pluginId, right.path).length - pluginRoutePrefix(left.pluginId, left.path).length,
      );
    for (const definition of candidates) {
      const prefix = pluginRoutePrefix(definition.pluginId, definition.path);
      if (pathname === prefix || pathname.startsWith(`${prefix}/`)) {
        return { definition, relativePath: pathname.slice(prefix.length) || "/" };
      }
    }
    return undefined;
  }

  /**
   * The currently registered set. Inside an update transaction that is the
   * generation under construction: extension validation runs within the reload
   * transaction and must see exactly the routes registered so far, otherwise
   * re-registering a plugin's own old routes would look like a collision.
   * Request dispatch never uses this view — `match()` reads the published set.
   */
  list(): PluginHttpRouteDefinition[] {
    return [...this.working.values()];
  }

  reset(): void {
    // Inside a transaction this clears the staged generation only, so the routes
    // that are still serving requests survive until `endUpdate()`.
    this.working.clear();
  }
}

export interface PluginHttpRequest {
  method: string;
  query: Record<string, string>;
  body: unknown;
  rawBody: string;
  headers: Record<string, string | string[] | undefined>;
}

/**
 * HTTP envelopes carry manifest defaults plus only the operator config keys the
 * route declares. An unauthenticated webhook must not receive the plugin's full
 * operator configuration (which may hold vendor secrets) before verification.
 */
function pickHttpConfig(definition: PluginHttpRouteDefinition): Record<string, unknown> {
  const defaults = definition.manifest.config?.defaults || {};
  const configKeys = definition.configKeys || [];
  if (configKeys.length === 0) return { ...defaults };
  const overrides = getPluginConfig(definition.pluginId);
  const picked: Record<string, unknown> = {};
  for (const key of configKeys) {
    if (Object.hasOwn(overrides, key)) picked[key] = overrides[key];
  }
  return { ...defaults, ...picked };
}

export async function invokePluginHttpRoute(
  match: PluginHttpMatch,
  request: PluginHttpRequest,
): Promise<{ status: number; body: unknown }> {
  const definition = match.definition;
  const envelope: PluginEnvelope = {
    api: 1,
    plugin: definition.pluginId,
    contribution: { type: "http", id: definition.id },
    args: {
      method: request.method,
      path: match.relativePath,
      query: request.query,
      body: request.body,
      rawBody: request.rawBody,
      headers: request.headers,
    },
    context: { cwd: process.cwd(), workspace: process.cwd() },
    config: pickHttpConfig(definition),
  };
  const result = await callPluginHandler(definition.manifest, definition.run.import, envelope);
  if (result && typeof result === "object") {
    const shaped = result as { status?: unknown; body?: unknown; headers?: unknown };
    const status = typeof shaped.status === "number" ? shaped.status : 200;
    return { status, body: "body" in shaped ? shaped.body : result };
  }
  const text = formatHandlerResult(result);
  return { status: 200, body: text };
}

export const pluginHttpRegistry = new PluginHttpRouteRegistry();
