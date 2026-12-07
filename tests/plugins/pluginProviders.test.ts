import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const { createOpenAIMock } = vi.hoisted(() => ({ createOpenAIMock: vi.fn() }));

vi.mock("@ai-sdk/openai", () => ({ createOpenAI: createOpenAIMock }));

import {
  pluginProviderRegistry,
  type PluginProviderDefinition,
} from "../../src/core/config/pluginProviders.js";
import {
  getModelInstanceForString,
  listPluginProviders,
  resolvePluginProviderConfig,
} from "../../src/core/config/models.js";
import { addProvider, clearModelConfigCache } from "../../src/core/config/jsonConfig.js";

function definition(overrides: Partial<PluginProviderDefinition> = {}): PluginProviderDefinition {
  return {
    id: "acme-llm",
    label: "Acme LLM",
    description: "Acme's OpenAI-compatible endpoint",
    baseUrl: "https://api.acme-llm.test/v1",
    envKeys: [],
    headers: {},
    pluginId: "acme-plugin",
    dir: "/plugins/acme",
    manifest: { id: "acme-plugin" } as unknown as PluginProviderDefinition["manifest"],
    ...overrides,
  };
}

function modelStub(modelName: string, options: any) {
  return { provider: "openai.chat", modelId: modelName, options };
}

describe("plugin-contributed model providers", () => {
  let configDir: string;

  beforeEach(() => {
    // A fresh config dir per test keeps stale model-config backups (and the
    // encrypted keys they carry) from leaking between tests.
    configDir = fs.mkdtempSync(path.join(os.tmpdir(), "superagent-plugin-providers-"));
    process.env.SUPERAGENT_CONFIG_DIR = configDir;
    pluginProviderRegistry.reset();
    clearModelConfigCache();
    delete process.env.ACME_LLM_KEY;
    createOpenAIMock.mockReset();
    createOpenAIMock.mockImplementation((options: any) => {
      const factory = ((modelName: string) => modelStub(modelName, options)) as any;
      factory.chat = (modelName: string) => modelStub(modelName, options);
      return factory;
    });
  });

  afterEach(() => {
    pluginProviderRegistry.reset();
    clearModelConfigCache();
    fs.rmSync(configDir, { recursive: true, force: true });
    delete process.env.ACME_LLM_KEY;
  });

  describe("registry", () => {
    it("registers a provider and serves it back by id", () => {
      expect(pluginProviderRegistry.register(definition())).toEqual({ ok: true });

      const stored = pluginProviderRegistry.get("acme-llm");
      expect(stored?.baseUrl).toBe("https://api.acme-llm.test/v1");
      expect(stored?.pluginId).toBe("acme-plugin");
      expect(pluginProviderRegistry.ids()).toEqual(["acme-llm"]);
    });

    it("rejects a duplicate contribution and names the owning plugin", () => {
      pluginProviderRegistry.register(definition());

      const duplicate = pluginProviderRegistry.register(definition({ pluginId: "other-plugin" }));
      expect(duplicate.ok).toBe(false);
      if (!duplicate.ok) expect(duplicate.error).toContain("acme-plugin");
      expect(pluginProviderRegistry.list()).toHaveLength(1);
    });

    it("rejects a contribution without a baseUrl", () => {
      const result = pluginProviderRegistry.register(definition({ baseUrl: undefined }));
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toContain("baseUrl");
      expect(pluginProviderRegistry.ids()).toEqual([]);
    });
  });

  describe("listPluginProviders", () => {
    it("lists contributed providers without exposing credentials", () => {
      pluginProviderRegistry.register(definition());
      expect(listPluginProviders()).toEqual([
        {
          id: "acme-llm",
          label: "Acme LLM",
          description: "Acme's OpenAI-compatible endpoint",
          baseUrl: "https://api.acme-llm.test/v1",
          pluginId: "acme-plugin",
        },
      ]);
      expect(listPluginProviders()[0]).not.toHaveProperty("apiKey");
    });
  });

  describe("resolvePluginProviderConfig", () => {
    it("returns the contributed baseUrl and a copy of the static headers", () => {
      pluginProviderRegistry.register(
        definition({ baseUrl: "api.acme-llm.test/v1", headers: { "X-Acme-Tenant": "core" } })
      );

      const resolved = resolvePluginProviderConfig("acme-llm", { apiKey: "sk-active" });
      expect(resolved).toMatchObject({
        id: "acme-llm",
        label: "Acme LLM",
        baseUrl: "https://api.acme-llm.test/v1",
        apiKey: "sk-active",
        pluginId: "acme-plugin",
      });
      expect(resolved?.headers).toEqual({ "X-Acme-Tenant": "core" });

      resolved!.headers["X-Acme-Tenant"] = "mutated";
      expect(pluginProviderRegistry.get("acme-llm")?.headers["X-Acme-Tenant"]).toBe("core");
    });

    it("prefers the model-config.json profile key over the active config", () => {
      pluginProviderRegistry.register(definition());
      addProvider({ id: "acme-llm", name: "Acme LLM", provider: "custom", apiKey: "sk-from-config" });
      clearModelConfigCache();

      expect(resolvePluginProviderConfig("acme-llm", { apiKey: "sk-active" })?.apiKey).toBe("sk-from-config");
    });

    it("never reads credentials from the environment", () => {
      pluginProviderRegistry.register(definition({ envKeys: ["ACME_LLM_KEY"] }));
      process.env.ACME_LLM_KEY = "sk-from-env";

      expect(resolvePluginProviderConfig("acme-llm")?.apiKey).toBe("");
    });

    it("returns null for an unknown provider id", () => {
      expect(resolvePluginProviderConfig("missing-provider", { apiKey: "sk" })).toBeNull();
    });
  });

  describe("model creation", () => {
    it("builds an OpenAI-compatible model from the contributed provider before the built-in chain", () => {
      pluginProviderRegistry.register(definition({ headers: { "X-Acme-Tenant": "core" } }));
      addProvider({ id: "acme-llm", name: "Acme LLM", provider: "custom", apiKey: "sk-from-config" });
      clearModelConfigCache();

      const instance = getModelInstanceForString("acme-llm@acme-7b");
      expect(instance.provider).toBe("openai.chat");
      expect(instance.modelId).toBe("acme-7b");

      expect(createOpenAIMock).toHaveBeenCalledTimes(1);
      const options = createOpenAIMock.mock.calls[0][0];
      expect(options.baseURL).toBe("https://api.acme-llm.test/v1");
      expect(options.apiKey).toBe("sk-from-config");
      expect(options.headers["X-Acme-Tenant"]).toBe("core");
    });

    it("keeps the definition baseUrl even when a profile reuses the provider id", () => {
      pluginProviderRegistry.register(definition());
      addProvider({
        id: "acme-llm",
        name: "Acme LLM",
        provider: "custom",
        apiKey: "sk-from-config",
        baseUrl: "https://stale.example/v1",
      });
      clearModelConfigCache();

      const instance = getModelInstanceForString("acme-llm:acme-7b");
      expect(instance.modelId).toBe("acme-7b");

      const options = createOpenAIMock.mock.calls[0][0];
      expect(options.baseURL).toBe("https://api.acme-llm.test/v1");
      expect(options.apiKey).toBe("sk-from-config");
    });

    it("leaves model strings for built-in providers on the existing path", () => {
      pluginProviderRegistry.register(definition());

      getModelInstanceForString("openai@gpt-4o");

      const options = createOpenAIMock.mock.calls[0][0];
      expect(options.baseURL).toBeUndefined();
    });
  });
});
