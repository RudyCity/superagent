/**
 * Public plugin runtime contract.
 *
 * A plugin entrypoint that is loaded in-process (bundled/user trust only)
 * exports `activate`, optionally `dispose`, and a handler used for its
 * contributions. Subprocess plugins keep the stdin/stdout JSON envelope.
 */

import type { PluginKind } from "./manifest.js";

export interface Disposable {
  dispose(): void | Promise<void>;
}

export type PluginLogLevel = "info" | "warn" | "error";

export interface PluginEnvelope {
  api: 1;
  plugin: string;
  contribution: { type: PluginKind; id: string };
  args: Record<string, unknown>;
  context: { cwd: string; workspace: string };
  config: Record<string, unknown>;
}

export interface PluginRuntimeContext {
  pluginId: string;
  dir: string;
  config: Readonly<Record<string, unknown>>;
  log: (level: PluginLogLevel, message: string) => void;
  signal?: AbortSignal;
}

export interface PluginModule {
  activate?(ctx: PluginRuntimeContext): void | Promise<void>;
  handle?(envelope: PluginEnvelope): unknown | Promise<unknown>;
  dispose?(): void | Promise<void>;
}
