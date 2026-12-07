/**
 * In-process plugin module loader.
 *
 * Modules are imported once per plugin directory and cached until the host is
 * disposed. `activate` runs once before the first handler call; `dispose` runs
 * when the host reloads or shuts down.
 */

import fs from "fs";
import path from "path";
import { pathToFileURL } from "url";
import type { PluginEnvelope, PluginModule, PluginRuntimeContext } from "./sdk.js";
import type { PluginManifest } from "./manifest.js";
import { resolvePluginConfig } from "./pluginConfig.js";

interface LoadedPluginModule {
  module: PluginModule;
  activated: boolean;
}

const moduleCache = new Map<string, Promise<LoadedPluginModule>>();

/** Entry file declared by the manifest, confined to the plugin directory. */
export function resolvePluginEntry(manifest: PluginManifest): string | null {
  const entry = manifest.engine.entry || "index.js";
  const root = path.resolve(manifest.dir);
  const resolved = path.resolve(manifest.dir, entry);
  if (resolved !== root && !resolved.startsWith(root + path.sep)) return null;
  if (!fs.existsSync(resolved)) return null;
  return resolved;
}

function buildContext(manifest: PluginManifest): PluginRuntimeContext {
  return {
    pluginId: manifest.id,
    dir: manifest.dir,
    config: resolvePluginConfig(manifest),
    log: (level, message) => {
      const line = `[Plugin:${manifest.id}] ${level.toUpperCase()} ${message}`;
      if (level === "error") console.error(line);
      else if (level === "warn") console.warn(line);
      else console.log(line);
    },
  };
}

export async function loadPluginModule(manifest: PluginManifest): Promise<LoadedPluginModule> {
  const cached = moduleCache.get(manifest.dir);
  if (cached) return cached;

  const loading = (async () => {
    const entry = resolvePluginEntry(manifest);
    if (!entry) throw new Error(`plugin "${manifest.id}" has no importable entrypoint`);
    const imported = await import(pathToFileURL(entry).href);
    const module = ((imported as { default?: PluginModule }).default ?? imported) as PluginModule;
    if (typeof module !== "object" || module === null) {
      throw new Error(`plugin "${manifest.id}" did not export a module object`);
    }
    const loaded: LoadedPluginModule = { module, activated: false };
    if (typeof module.activate === "function") {
      await module.activate(buildContext(manifest));
    }
    loaded.activated = true;
    return loaded;
  })();

  moduleCache.set(manifest.dir, loading);
  try {
    return await loading;
  } catch (error) {
    moduleCache.delete(manifest.dir);
    throw error;
  }
}

/**
 * Call one contribution handler. `exportName` may name a handler directly;
 * otherwise the module's `handle` export, then the module itself if callable.
 */
export async function callPluginHandler(
  manifest: PluginManifest,
  exportName: string | undefined,
  envelope: PluginEnvelope,
): Promise<unknown> {
  const loaded = await loadPluginModule(manifest);
  const candidate = exportName
    ? (loaded.module as unknown as Record<string, unknown>)[exportName]
    : loaded.module.handle;
  const handler = typeof candidate === "function"
    ? (candidate as (value: PluginEnvelope) => unknown)
    : typeof loaded.module.handle === "function"
      ? loaded.module.handle
      : undefined;
  if (!handler) {
    throw new Error(`plugin "${manifest.id}" exports no callable handler for "${exportName || "default"}"`);
  }
  return handler(envelope);
}

/** Serialize a handler result the way the subprocess boundary would. */
export function formatHandlerResult(result: unknown): string {
  if (result === undefined || result === null) return "";
  if (typeof result === "string") return result;
  if (typeof result === "object" && "stdout" in (result as Record<string, unknown>)) {
    const stdout = (result as { stdout?: unknown }).stdout;
    return typeof stdout === "string" ? stdout : JSON.stringify(result);
  }
  return JSON.stringify(result);
}

/** Dispose every loaded module and clear the cache. Safe to call repeatedly. */
export async function disposePluginModules(): Promise<void> {
  const entries = [...moduleCache.values()];
  moduleCache.clear();
  for (const entry of entries) {
    try {
      const loaded = await entry;
      if (typeof loaded.module.dispose === "function") await loaded.module.dispose();
    } catch {
      // A broken module must not block the remaining disposals.
    }
  }
}

/** Test seam: drop cache without calling dispose. */
export function resetPluginModules(): void {
  moduleCache.clear();
}
