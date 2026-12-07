/**
 * Plugin-contributed model providers.
 *
 * A provider contribution is a config recipe: an OpenAI-compatible base URL,
 * the credentials it reads, and optional static headers. No plugin code runs to
 * create a model, so inference stays inside the Core process.
 */

import type { PluginManifest, PluginRunSpec } from "../plugins/manifest.js";

export interface PluginProviderDefinition {
  id: string;
  label: string;
  description: string;
  baseUrl?: string;
  envKeys: string[];
  headers: Record<string, string>;
  pluginId: string;
  dir: string;
  manifest: PluginManifest;
  run?: PluginRunSpec;
}

export type RegistryResult = { ok: true } | { ok: false; error: string };

class PluginProviderRegistry {
  private providers = new Map<string, PluginProviderDefinition>();

  register(definition: PluginProviderDefinition): RegistryResult {
    const existing = this.providers.get(definition.id);
    if (existing) {
      return { ok: false, error: `provider "${definition.id}" is already contributed by "${existing.pluginId}"` };
    }
    if (!definition.baseUrl) {
      return { ok: false, error: `provider "${definition.id}" needs a baseUrl` };
    }
    this.providers.set(definition.id, definition);
    return { ok: true };
  }

  get(id: string): PluginProviderDefinition | undefined {
    return this.providers.get(id);
  }

  list(): PluginProviderDefinition[] {
    return [...this.providers.values()];
  }

  ids(): string[] {
    return [...this.providers.keys()];
  }

  reset(): void {
    this.providers.clear();
  }
}

export const pluginProviderRegistry = new PluginProviderRegistry();
