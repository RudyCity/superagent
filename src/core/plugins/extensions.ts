/**
 * Domain extension registration for plugin manifests.
 *
 * The host calls this after a plugin's tool/command/event/prompt contributions
 * are registered. Providers, channels, HTTP routes and UI views live in their
 * own registries so the owning domain decides how to consume them.
 *
 * Registration is two-phase: every contribution is validated against the live
 * registries first, and nothing is committed unless all of them pass. A plugin
 * is never left half-registered when the host quarantines it.
 */

import type { ManifestIssue, PluginManifest } from "./manifest.js";
import { pluginProviderRegistry } from "../config/pluginProviders.js";
import { pluginChannelRegistry } from "../gateway/pluginChannels.js";
import { pluginHttpRegistry, pluginRoutePrefix } from "./httpRoutes.js";
import { pluginUiRegistry } from "./uiRegistry.js";

export interface PluginExtensionTarget {
  id: string;
  dirName: string;
  dir: string;
  manifest: PluginManifest;
}

export interface PluginExtensionRegistration {
  providerIds: string[];
  channelIds: string[];
  httpIds: string[];
  uiIds: string[];
  issues: ManifestIssue[];
}

function routeKey(method: string, pluginId: string, routePath: string): string {
  return `${method} ${pluginRoutePrefix(pluginId, routePath)}`;
}

export function registerPluginExtensions(manifest: PluginManifest): PluginExtensionRegistration {
  const registration: PluginExtensionRegistration = {
    providerIds: [],
    channelIds: [],
    httpIds: [],
    uiIds: [],
    issues: [],
  };
  const errors: ManifestIssue[] = [];
  const fail = (code: string, message: string) => errors.push({ severity: "error", code, message });

  // Phase 1: validate every contribution without touching a registry.
  const providerIds = new Set<string>();
  for (const provider of manifest.providers) {
    if (providerIds.has(provider.id) || pluginProviderRegistry.get(provider.id)) {
      fail("provider_rejected", `provider "${provider.id}" is already contributed`);
    }
    providerIds.add(provider.id);
  }

  const channelIds = new Set<string>();
  for (const channel of manifest.channels) {
    if (channelIds.has(channel.id) || pluginChannelRegistry.get(channel.id)) {
      fail("channel_rejected", `channel "${channel.id}" is already contributed`);
    }
    channelIds.add(channel.id);
  }

  const existingRoutes = new Set(
    pluginHttpRegistry.list().map((definition) => routeKey(definition.method, definition.pluginId, definition.path)),
  );
  const routeKeys = new Set<string>();
  for (const route of manifest.http) {
    const key = routeKey(route.method, manifest.id, route.path);
    if (routeKeys.has(key) || existingRoutes.has(key)) {
      fail("http_route_rejected", `route "${key}" is already contributed`);
    }
    routeKeys.add(key);
  }

  if (errors.length > 0) {
    registration.issues.push(...errors);
    return registration;
  }

  // Phase 2: commit. Collisions were ruled out above.
  for (const provider of manifest.providers) {
    const result = pluginProviderRegistry.register({
      id: provider.id,
      label: provider.label,
      description: provider.description,
      baseUrl: provider.baseUrl,
      envKeys: provider.envKeys,
      headers: provider.headers,
      pluginId: manifest.id,
      dir: manifest.dir,
      manifest,
      run: provider.run,
    });
    if (result.ok) registration.providerIds.push(provider.id);
    else registration.issues.push({ severity: "error", code: "provider_rejected", message: result.error });
  }

  for (const channel of manifest.channels) {
    const result = pluginChannelRegistry.register({
      id: channel.id,
      label: channel.label,
      allowAll: channel.allowAll,
      allowedUserIds: channel.allowedUserIds,
      pluginId: manifest.id,
      dir: manifest.dir,
      manifest,
      run: channel.run,
    });
    if (result.ok) registration.channelIds.push(channel.id);
    else registration.issues.push({ severity: "error", code: "channel_rejected", message: result.error });
  }

  for (const route of manifest.http) {
    const result = pluginHttpRegistry.register(
      {
        id: route.id,
        method: route.method,
        path: route.path,
        auth: route.auth,
        verify: route.verify,
        allowUnsignedLoopback: route.allowUnsignedLoopback,
        configKeys: route.configKeys,
        maxBodyBytes: route.maxBodyBytes,
        pluginId: manifest.id,
        dir: manifest.dir,
        manifest,
        run: route.run,
      },
      registration.issues,
    );
    if (result.ok) registration.httpIds.push(route.id);
    else registration.issues.push({ severity: "error", code: "http_route_rejected", message: result.error });
  }

  for (const view of pluginUiRegistry.register(manifest)) {
    registration.uiIds.push(view.id);
  }

  return registration;
}

export function resetPluginExtensions(): void {
  pluginProviderRegistry.reset();
  pluginChannelRegistry.reset();
  pluginHttpRegistry.reset();
  pluginUiRegistry.reset();
}
