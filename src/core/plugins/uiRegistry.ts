/**
 * Declarative UI contributions.
 *
 * Plugins describe panels as data (`slot`, `title`, `view`), never as React or
 * HTML. A client (T-Line settings panel, CLI dashboard) may render the view
 * without executing plugin code in the renderer.
 */

import type { PluginManifest } from "./manifest.js";

export interface PluginUiView {
  pluginId: string;
  id: string;
  slot: string;
  title: string;
  view: Record<string, unknown>;
}

class PluginUiRegistry {
  private views = new Map<string, PluginUiView[]>();

  register(manifest: PluginManifest): PluginUiView[] {
    const registered = manifest.ui.map((contribution) => ({
      pluginId: manifest.id,
      id: contribution.id,
      slot: contribution.slot,
      title: contribution.title,
      view: contribution.view,
    }));
    if (registered.length) this.views.set(manifest.id, registered);
    return registered;
  }

  list(pluginId?: string): PluginUiView[] {
    if (pluginId) return this.views.get(pluginId) || [];
    return [...this.views.values()].flat();
  }

  reset(): void {
    this.views.clear();
  }
}

export const pluginUiRegistry = new PluginUiRegistry();
