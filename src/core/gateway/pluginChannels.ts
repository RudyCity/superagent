/**
 * Plugin-contributed gateway channels.
 *
 * A channel contribution supplies a transport shim that the gateway can call
 * for outbound replies and sender authorization. Built-in channels keep their
 * existing adapters; this registry only owns plugin channels and reserves the
 * built-in identifiers so a plugin can never shadow Telegram/Discord/Slack.
 */

import type { PluginManifest, PluginRunSpec } from "../plugins/manifest.js";
import type { PluginEnvelope } from "../plugins/sdk.js";
import { callPluginHandler, formatHandlerResult } from "../plugins/inProcess.js";
import { resolvePluginConfig } from "../plugins/pluginConfig.js";

export const RESERVED_CHANNEL_IDS = ["telegram", "discord", "slack", "webhook"] as const;

export interface PluginChannelDefinition {
  id: string;
  label: string;
  allowAll: boolean;
  allowedUserIds: string[];
  pluginId: string;
  dir: string;
  manifest: PluginManifest;
  run: PluginRunSpec;
}

export interface PluginChannelAdapter {
  id: string;
  label: string;
  pluginId: string;
  sendReply(recipientId: string, text: string): Promise<void>;
  isUserAllowed(senderId: string): boolean;
  normalize(raw: unknown): Promise<Record<string, unknown> | null>;
  start?(): Promise<void>;
  stop?(): Promise<void>;
}

function envelope(definition: PluginChannelDefinition, action: string, args: Record<string, unknown>): PluginEnvelope {
  return {
    api: 1,
    plugin: definition.pluginId,
    contribution: { type: "channel", id: definition.id },
    args: { action, ...args },
    context: { cwd: process.cwd(), workspace: process.cwd() },
    config: resolvePluginConfig(definition.manifest),
  };
}

export function createPluginChannelAdapter(definition: PluginChannelDefinition): PluginChannelAdapter {
  return {
    id: definition.id,
    label: definition.label,
    pluginId: definition.pluginId,
    async sendReply(recipientId: string, text: string): Promise<void> {
      const result = await callPluginHandler(definition.manifest, definition.run.import, envelope(definition, "send", { recipientId, text }));
      const formatted = formatHandlerResult(result);
      if (formatted.trim().startsWith("{") && /"error"\s*:/.test(formatted)) {
        throw new Error(`plugin channel "${definition.id}" failed to send: ${formatted}`);
      }
    },
    isUserAllowed(senderId: string): boolean {
      if (definition.allowAll) return true;
      return definition.allowedUserIds.includes(senderId);
    },
    async normalize(raw: unknown): Promise<Record<string, unknown> | null> {
      const result = await callPluginHandler(definition.manifest, definition.run.import, envelope(definition, "normalize", { raw }));
      if (!result || typeof result !== "object") return null;
      return result as Record<string, unknown>;
    },
  };
}

class PluginChannelRegistry {
  private definitions = new Map<string, PluginChannelDefinition>();

  register(definition: PluginChannelDefinition): RegistryResult {
    if ((RESERVED_CHANNEL_IDS as readonly string[]).includes(definition.id)) {
      return { ok: false, error: `channel id "${definition.id}" is reserved for a built-in channel` };
    }
    const existing = this.definitions.get(definition.id);
    if (existing) {
      return { ok: false, error: `channel "${definition.id}" is already contributed by "${existing.pluginId}"` };
    }
    this.definitions.set(definition.id, definition);
    return { ok: true };
  }

  get(id: string): PluginChannelDefinition | undefined {
    return this.definitions.get(id);
  }

  list(): PluginChannelDefinition[] {
    return [...this.definitions.values()];
  }

  ids(): string[] {
    return [...this.definitions.keys()];
  }

  adapters(): PluginChannelAdapter[] {
    return this.list().map(createPluginChannelAdapter);
  }

  reset(): void {
    this.definitions.clear();
  }
}

export type RegistryResult = { ok: true } | { ok: false; error: string };

export const pluginChannelRegistry = new PluginChannelRegistry();
