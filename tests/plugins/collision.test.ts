import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pluginHost } from "../../src/core/plugins/host.js";
import { PLUGIN_SCHEMA_V2 } from "../../src/core/plugins/manifest.js";
import { pluginProviderRegistry } from "../../src/core/config/pluginProviders.js";
import { pluginChannelRegistry } from "../../src/core/gateway/pluginChannels.js";
import { pluginHttpRegistry } from "../../src/core/plugins/httpRoutes.js";
import { pluginUiRegistry } from "../../src/core/plugins/uiRegistry.js";
import { setTrustOverride } from "../../src/core/plugins/trust.js";
import { clearModelConfigCache } from "../../src/core/config/jsonConfig.js";

let originalCwd: string;
let tempDir: string;
let previousConfigDir: string | undefined;

function writePlugin(dirName: string, manifest: Record<string, unknown>): string {
  const dir = path.join(tempDir, "plugins", dirName);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "plugin.json"), JSON.stringify({ $schema: PLUGIN_SCHEMA_V2, ...manifest }, null, 2));
  return dir;
}

function toolPlugin(id: string, toolName: string): Record<string, unknown> {
  return {
    id,
    name: id,
    version: "1.0.0",
    description: `${id} fixture`,
    kind: ["tool"],
    contributes: {
      tools: [
        {
          name: toolName,
          description: "Fixture tool.",
          parameters: { type: "object", properties: {} },
          run: { exec: "echo ok" },
        },
      ],
    },
  };
}

describe("plugin collision quarantine and runtime surfaces", () => {
  beforeEach(() => {
    originalCwd = process.cwd();
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "superagent-plugin-collision-"));
    previousConfigDir = process.env.SUPERAGENT_CONFIG_DIR;
    process.env.SUPERAGENT_CONFIG_DIR = path.join(tempDir, "config");
    clearModelConfigCache();
    process.chdir(tempDir);
  });

  afterEach(() => {
    process.chdir(originalCwd);
    if (previousConfigDir === undefined) delete process.env.SUPERAGENT_CONFIG_DIR;
    else process.env.SUPERAGENT_CONFIG_DIR = previousConfigDir;
    clearModelConfigCache();
    fs.rmSync(tempDir, { recursive: true, force: true });
    pluginHost.reload();
  });

  it("quarantines both plugins on a same-precedence tool collision", () => {
    writePlugin("dup-a", toolPlugin("dup-a", "duplicate_tool"));
    writePlugin("dup-b", toolPlugin("dup-b", "duplicate_tool"));
    pluginHost.reload();

    const statuses = pluginHost.getStatuses();
    for (const id of ["dup-a", "dup-b"]) {
      const status = statuses.find((candidate) => candidate.id === id);
      expect(status?.status).toBe("quarantined");
      expect(status?.issues.some((issue) => issue.code === "tool_collision")).toBe(true);
    }
    expect(pluginHost.getLoadedToolNames()).not.toContain("duplicate_tool");
    expect(pluginHost.getRuntimeStats().tools).toBe(0);
    expect(pluginHost.getDiagnostics().some((diagnostic) => diagnostic.code === "tool_collision")).toBe(true);
  });

  it("recovers the surviving plugin after the conflicting one is removed", () => {
    writePlugin("dup-a", toolPlugin("dup-a", "duplicate_tool"));
    const doomed = path.join(tempDir, "plugins", "dup-b");
    writePlugin("dup-b", toolPlugin("dup-b", "duplicate_tool"));
    pluginHost.reload();
    expect(pluginHost.getRuntimeStats().tools).toBe(0);

    fs.rmSync(doomed, { recursive: true, force: true });
    pluginHost.reload();

    expect(pluginHost.getLoadedToolNames()).toContain("duplicate_tool");
    const status = pluginHost.getStatuses().find((candidate) => candidate.id === "dup-a");
    expect(status?.status).toBe("loaded");
  });

  it("registers provider, channel, http and ui contributions", () => {
    writePlugin("surface-plugin", {
      id: "surface-plugin",
      name: "surface-plugin",
      version: "1.0.0",
      description: "Runtime surface fixture",
      kind: ["provider", "channel", "http", "ui"],
      permissions: { fs: { read: ["workspace"], write: [] }, net: true, exec: [], env: { read: [] } },
      contributes: {
        providers: [{ id: "grok-local", label: "Grok Local", baseUrl: "https://example.invalid/v1", envKeys: ["GROK_KEY"] }],
        channels: [{ id: "echo-channel", label: "Echo", allowAll: true, run: { import: "handle" } }],
        http: [{ id: "status", method: "GET", path: "status", auth: "operator", run: { import: "handle" } }],
        ui: [{ id: "panel", slot: "settings", title: "Surface", view: { kind: "list", items: [] } }],
      },
    });
    // A project plugin exposing runtime surfaces needs an explicit operator grant.
    setTrustOverride("surface-plugin", "user");
    pluginHost.reload();

    expect(pluginHost.getStatuses().find((candidate) => candidate.id === "surface-plugin")?.status).toBe("loaded");
    expect(pluginProviderRegistry.ids()).toContain("grok-local");
    expect(pluginChannelRegistry.ids()).toContain("echo-channel");
    expect(pluginHttpRegistry.match("GET", "/api/plugin/surface-plugin/status")).toBeDefined();
    expect(pluginUiRegistry.list("surface-plugin")).toHaveLength(1);
    const status = pluginHost.getStatuses().find((candidate) => candidate.id === "surface-plugin");
    expect(status?.providerIds).toEqual(["grok-local"]);
    expect(status?.channelIds).toEqual(["echo-channel"]);
    expect(status?.httpIds).toEqual(["status"]);
    expect(status?.uiIds).toEqual(["panel"]);
  });
});
