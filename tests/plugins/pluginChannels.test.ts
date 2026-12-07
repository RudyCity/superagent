import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { GatewayManager } from "../../src/core/gateway/gatewayManager.js";
import {
  createPluginChannelAdapter,
  pluginChannelRegistry,
  RESERVED_CHANNEL_IDS,
  type PluginChannelDefinition,
} from "../../src/core/gateway/pluginChannels.js";
import { resetPluginModules } from "../../src/core/plugins/inProcess.js";
import { PLUGIN_SCHEMA_V2, readPluginManifest, type PluginManifest } from "../../src/core/plugins/manifest.js";

const HANDLER_SOURCE = [
  'import { appendFileSync } from "node:fs";',
  "",
  "export async function handle(envelope) {",
  '  appendFileSync(new URL("./calls.jsonl", import.meta.url), JSON.stringify(envelope) + "\\n");',
  '  if (envelope.args?.action === "send" && envelope.args?.text === "delivery-fails") {',
  '    return { error: "transport down" };',
  "  }",
  "  return { ok: true };",
  "}",
  "",
].join("\n");

let tempDir: string;

function writeChannelPlugin(dirName: string, channel: Record<string, unknown> = {}): PluginManifest {
  const dir = path.join(tempDir, "plugins", dirName);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "plugin.json"),
    JSON.stringify(
      {
        $schema: PLUGIN_SCHEMA_V2,
        id: dirName,
        name: dirName,
        version: "1.0.0",
        description: "Gateway channel fixture.",
        kind: ["channel"],
        engine: { entry: "index.mjs" },
        contributes: {
          channels: [
            {
              id: "acme",
              label: "Acme Chat",
              allowAll: true,
              run: { import: "handle" },
              ...channel,
            },
          ],
        },
      },
      null,
      2,
    ),
    "utf-8",
  );
  fs.writeFileSync(path.join(dir, "index.mjs"), HANDLER_SOURCE, "utf-8");

  const result = readPluginManifest(dir, dirName);
  const errors = result.issues.filter((issue) => issue.severity === "error");
  if (!result.manifest || errors.length) {
    throw new Error(`fixture manifest invalid: ${errors.map((issue) => issue.message).join("; ")}`);
  }
  return result.manifest;
}

function definitionFor(
  manifest: PluginManifest,
  overrides: Partial<PluginChannelDefinition> = {},
): PluginChannelDefinition {
  const channel = manifest.channels[0];
  return {
    id: channel.id,
    label: channel.label,
    allowAll: channel.allowAll,
    allowedUserIds: channel.allowedUserIds,
    pluginId: manifest.id,
    dir: manifest.dir,
    manifest,
    run: channel.run,
    ...overrides,
  };
}

function readCalls(dir: string): Array<Record<string, any>> {
  const file = path.join(dir, "calls.jsonl");
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, "utf-8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "superagent-plugin-channels-"));
  pluginChannelRegistry.reset();
  resetPluginModules();
});

afterEach(() => {
  pluginChannelRegistry.reset();
  resetPluginModules();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe("plugin channel registry", () => {
  it("rejects channel ids reserved for built-in channels", () => {
    const manifest = writeChannelPlugin("acme-gateway");
    for (const reserved of RESERVED_CHANNEL_IDS) {
      const result = pluginChannelRegistry.register(definitionFor(manifest, { id: reserved }));
      expect(result.ok).toBe(false);
      expect(!result.ok && result.error).toContain("reserved");
    }
    expect(pluginChannelRegistry.list()).toHaveLength(0);
  });

  it("rejects a channel id already contributed by another plugin", () => {
    const first = writeChannelPlugin("acme-gateway");
    const second = writeChannelPlugin("other-gateway");

    expect(pluginChannelRegistry.register(definitionFor(first)).ok).toBe(true);

    const duplicate = pluginChannelRegistry.register(definitionFor(second));
    expect(duplicate.ok).toBe(false);
    expect(!duplicate.ok && duplicate.error).toContain('already contributed by "acme-gateway"');
    expect(pluginChannelRegistry.list().map((entry) => entry.id)).toEqual(["acme"]);
  });
});

describe("plugin channel adapter", () => {
  it("sends replies through the in-process plugin handler", async () => {
    const manifest = writeChannelPlugin("acme-gateway");
    const definition = definitionFor(manifest);
    pluginChannelRegistry.register(definition);

    await createPluginChannelAdapter(definition).sendReply("user-42", "hello from gateway");

    const calls = readCalls(manifest.dir);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      api: 1,
      plugin: "acme-gateway",
      contribution: { type: "channel", id: "acme" },
      args: { action: "send", recipientId: "user-42", text: "hello from gateway" },
    });
  });

  it("surfaces a handler error as a send failure", async () => {
    const manifest = writeChannelPlugin("acme-gateway");
    const adapter = createPluginChannelAdapter(definitionFor(manifest));

    await expect(adapter.sendReply("user-42", "delivery-fails")).rejects.toThrow(/failed to send/);
  });

  it("enforces allowAll and allowedUserIds", () => {
    const manifest = writeChannelPlugin("acme-gateway");
    const definition = definitionFor(manifest);

    const open = createPluginChannelAdapter(definition);
    expect(open.isUserAllowed("stranger")).toBe(true);

    const restricted = createPluginChannelAdapter({
      ...definition,
      allowAll: false,
      allowedUserIds: ["staff-1", "staff-2"],
    });
    expect(restricted.isUserAllowed("staff-1")).toBe(true);
    expect(restricted.isUserAllowed("stranger")).toBe(false);
  });
});

describe("gateway manager plugin channels", () => {
  it("authorizes senders and dispatches replies through the plugin channel", async () => {
    const manifest = writeChannelPlugin("acme-gateway", { allowAll: false, allowedUserIds: ["allowed-user"] });
    pluginChannelRegistry.register(definitionFor(manifest));
    const manager = new GatewayManager(path.join(tempDir, "manager"));

    const denied = await manager.processInbound(
      { channel: "acme", channelMessageId: "msg_denied", senderId: "blocked-user", text: "secret" },
      async () => "should not run",
    );
    expect(denied.status).toBe("error");
    expect(denied.text).toContain("Access denied");
    expect(denied.text).toContain("Acme Chat");

    const outbound = await manager.processInbound(
      { channel: "acme", channelMessageId: "msg_ok", senderId: "allowed-user", text: "ping" },
      async () => "pong",
    );
    expect(outbound.status).toBe("success");
    expect(outbound.text).toBe("pong");

    const sends = readCalls(manifest.dir).filter((call) => call.args?.action === "send");
    expect(sends).toHaveLength(1);
    expect(sends[0].args).toMatchObject({ recipientId: "allowed-user", text: "pong" });
  });

  it("resolves plugin adapters by id and fails clearly for unknown channels", async () => {
    const manifest = writeChannelPlugin("acme-gateway");
    pluginChannelRegistry.register(definitionFor(manifest));
    const manager = new GatewayManager(path.join(tempDir, "manager"));

    expect(manager.getAdapter("acme").id).toBe("acme");
    expect(() => manager.getAdapter("not-a-channel")).toThrow(/not registered/);

    let runnerCalled = false;
    const outbound = await manager.processInbound(
      { channel: "not-a-channel", channelMessageId: "msg_unknown", senderId: "user-1", text: "hi" },
      async () => {
        runnerCalled = true;
        return "should not run";
      },
    );
    expect(runnerCalled).toBe(false);
    expect(outbound.status).toBe("error");
    expect(outbound.text).toContain('Gateway channel "not-a-channel" is not registered.');
  });
});
