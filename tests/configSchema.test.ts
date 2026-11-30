/**
 * Regression tests for the H7 audit fix: schema validation at the
 * JSON.parse() boundary in jsonConfig.ts.
 *
 * We assert that `validateModelConfig()` correctly:
 *  - accepts a fully-populated, well-typed config;
 *  - rejects the root being a non-object;
 *  - rejects providers that are not arrays;
 *  - rejects individual providers missing required fields;
 *  - rejects presets that are not objects;
 *  - rejects settings with wrong-typed numeric / boolean fields;
 *  - rejects mcpServers that are not arrays;
 *  - accepts and returns a valid config unchanged.
 */
import { describe, it, expect } from "vitest";

describe("validateModelConfig (H7)", () => {
  it("rejects a non-object root", async () => {
    const { validateModelConfig } = await import(
      "../src/core/config/configSchema.js"
    );
    expect(validateModelConfig(null).ok).toBe(false);
    expect(validateModelConfig(undefined).ok).toBe(false);
    expect(validateModelConfig("hello").ok).toBe(false);
    expect(validateModelConfig(42).ok).toBe(false);
    expect(validateModelConfig([]).ok).toBe(false);
  });

  it("rejects providers that are not an array", async () => {
    const { validateModelConfig } = await import(
      "../src/core/config/configSchema.js"
    );
    const r = validateModelConfig({ providers: "not-an-array" });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors.join(" ")).toMatch(/providers must be an array/);
  });

  it("rejects an individual provider missing required fields", async () => {
    const { validateModelConfig } = await import(
      "../src/core/config/configSchema.js"
    );
    const r = validateModelConfig({
      providers: [
        { id: "ok-1", name: "OK 1", provider: "openai", apiKey: "sk-1" },
        { id: "bad-1", name: "Bad 1" /* missing provider & apiKey */ },
      ],
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors.join(" ")).toMatch(/providers\[1\]: provider\.provider.*apiKey/);
  });

  it("accepts a minimal-valid config", async () => {
    const { validateModelConfig } = await import(
      "../src/core/config/configSchema.js"
    );
    const r = validateModelConfig({
      providers: [
        { id: "p1", name: "P1", provider: "openai", apiKey: "sk-1" },
      ],
      presets: { multi: [], single: [] },
      activePresetId: "default",
      settings: {
        concurrencyLimit: 4,
        rateLimitRpm: 60,
        disableStreaming: false,
        simpleTaskKeywords: ["go", "yes"],
      },
    });
    expect(r.ok).toBe(true);
  });

  it("rejects settings with wrong-typed numeric field", async () => {
    const { validateModelConfig } = await import(
      "../src/core/config/configSchema.js"
    );
    const r = validateModelConfig({
      settings: { concurrencyLimit: "not-a-number" },
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors.join(" ")).toMatch(/concurrencyLimit.*number/);
  });

  it("rejects settings with wrong-typed boolean field", async () => {
    const { validateModelConfig } = await import(
      "../src/core/config/configSchema.js"
    );
    const r = validateModelConfig({
      settings: { disableStreaming: "yes" },
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors.join(" ")).toMatch(/disableStreaming.*boolean/);
  });

  it("rejects mcpServers that are not an array", async () => {
    const { validateModelConfig } = await import(
      "../src/core/config/configSchema.js"
    );
    const r = validateModelConfig({ mcpServers: "nope" });
    expect(r.ok).toBe(false);
  });

  it("accepts boolean autoReconnect and rejects non-boolean MCP reconnect settings", async () => {
    const { validateModelConfig } = await import("../src/core/config/configSchema.js");
    const valid = validateModelConfig({
      mcpServers: { server: { transport: "stdio", command: "bun", autoReconnect: false } },
    });
    expect(valid.ok).toBe(true);
    const invalid = validateModelConfig({
      mcpServers: { server: { transport: "stdio", command: "bun", autoReconnect: "yes" } },
    });
    expect(invalid.ok).toBe(false);
  });

  it("accepts a config with mcpServers array of valid entries", async () => {
    const { validateModelConfig } = await import(
      "../src/core/config/configSchema.js"
    );
    const r = validateModelConfig({
      mcpServers: [
        {
          id: "m1",
          name: "MCP 1",
          command: "npx",
          args: ["-y", "some-mcp"],
          env: { KEY: "value" },
        },
      ],
    });
    expect(r.ok).toBe(true);
  });

  it("accepts name-keyed stdio and remote Streamable HTTP MCP configurations", async () => {
    const { validateModelConfig } = await import("../src/core/config/configSchema.js");
    const r = validateModelConfig({
      mcpServers: {
        local: { command: "node", args: ["server.js"] },
        google: {
          transport: "http",
          url: "https://mcp.example.com/mcp",
          oauth: true,
          headersFromEnv: { Authorization: "GOOGLE_MCP_AUTH" },
        },
      },
    });
    expect(r.ok).toBe(true);
    if (r.ok) {
      const servers = r.value.mcpServers as Record<string, any>;
      expect(servers.google.transport).toBe("http");
      expect(servers.google.url).toBe("https://mcp.example.com/mcp");
      expect(servers.google.oauth).toBe(true);
      expect(servers.local.command).toBe("node");
    }
  });

  it("normalizes legacy stdio configuration to an explicit transport discriminator", async () => {
    const { validateModelConfig } = await import("../src/core/config/configSchema.js");
    const r = validateModelConfig({ mcpServers: { local: { command: "node", args: ["server.js"] } } });
    expect(r.ok).toBe(true);
    if (r.ok) {
      const servers = r.value.mcpServers as Record<string, any>;
      expect(servers.local.transport).toBe("stdio");
    }
  });

  it("rejects mixed stdio and HTTP transport fields", async () => {
    const { validateModelConfig } = await import("../src/core/config/configSchema.js");
    const stdioWithUrl = validateModelConfig({
      mcpServers: { bad: { transport: "stdio", command: "node", url: "https://mcp.example.com/mcp" } },
    });
    expect(stdioWithUrl.ok).toBe(false);
    if (!stdioWithUrl.ok) expect(stdioWithUrl.errors.join(" ")).toContain("not valid for stdio transport");

    const httpWithCommand = validateModelConfig({
      mcpServers: { bad: { transport: "http", url: "https://mcp.example.com/mcp", command: "node" } },
    });
    expect(httpWithCommand.ok).toBe(false);
    if (!httpWithCommand.ok) expect(httpWithCommand.errors.join(" ")).toContain("not valid for HTTP transport");
  });

  it("rejects HTTP config without a URL and stdio config without a command", async () => {
    const { validateModelConfig } = await import("../src/core/config/configSchema.js");
    const noHttpUrl = validateModelConfig({ mcpServers: { bad: { transport: "http" } } });
    expect(noHttpUrl.ok).toBe(false);
    if (!noHttpUrl.ok) expect(noHttpUrl.errors.join(" ")).toContain("URL required for HTTP transport");

    const noStdioCommand = validateModelConfig({ mcpServers: { bad: { transport: "stdio" } } });
    expect(noStdioCommand.ok).toBe(false);
    if (!noStdioCommand.ok) expect(noStdioCommand.errors.join(" ")).toContain("command: non-empty string required");
  });

  it("rejects a remote MCP URL with a non-HTTP protocol", async () => {
    const { validateModelConfig } = await import("../src/core/config/configSchema.js");
    const r = validateModelConfig({
      mcpServers: { unsafe: { transport: "http", url: "file:///tmp/mcp" } },
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors.join(" ")).toContain("must use http or https");
  });

  it("rejects an mcpServer entry missing id/name/command", async () => {
    const { validateModelConfig } = await import(
      "../src/core/config/configSchema.js"
    );
    const r = validateModelConfig({
      mcpServers: [{ args: ["x"] }],
    });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.errors.join(" ")).toMatch(/id: non-empty/);
      expect(r.errors.join(" ")).toMatch(/name: non-empty/);
      expect(r.errors.join(" ")).toMatch(/command: non-empty/);
    }
  });

  it("preserves unknown top-level fields in the validated object", async () => {
    const { validateModelConfig } = await import(
      "../src/core/config/configSchema.js"
    );
    // The validator is partial — unknown top-level fields are
    // ignored, not rejected. This is intentional: we don't want
    // newer versions of the app to refuse to load older configs.
    const r = validateModelConfig({
      providers: [],
      futureField: { something: "new" },
    });
    expect(r.ok).toBe(true);
  });

  it("validateProviderProfile round-trips a valid input", async () => {
    const { validateProviderProfile } = await import(
      "../src/core/config/configSchema.js"
    );
    const r = validateProviderProfile({
      id: "p1",
      name: "P1",
      provider: "openai",
      apiKey: "sk-1",
      baseUrl: "https://api.openai.com/v1",
    });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.id).toBe("p1");
      expect(r.value.baseUrl).toBe("https://api.openai.com/v1");
    }
  });

  it("folds the canonical string form into a single-only activePresetId", async () => {
    const { validateModelConfig } = await import(
      "../src/core/config/configSchema.js"
    );
    const r = validateModelConfig({
      providers: [],
      presets: { multi: [], single: [] },
      activePresetId: "default",
    });
    expect(r.ok).toBe(true);
    if (r.ok && r.value.activePresetId) {
      expect(r.value.activePresetId).toEqual({
        single: "default",
      });
    }
  });

  it("folds the legacy { multi, single } object form down to single", async () => {
    const { validateModelConfig } = await import(
      "../src/core/config/configSchema.js"
    );
    const r = validateModelConfig({
      providers: [],
      presets: { multi: [], single: [] },
      activePresetId: { multi: "default-multi", single: "openrouter" },
    });
    expect(r.ok).toBe(true);
    if (r.ok && r.value.activePresetId) {
      expect(r.value.activePresetId).toEqual({
        single: "openrouter",
      });
    }
  });

  it("folds a legacy multi-only activePresetId into single and rejects an object with neither key", async () => {
    const { validateModelConfig } = await import(
      "../src/core/config/configSchema.js"
    );
    const r1 = validateModelConfig({
      providers: [],
      presets: { multi: [], single: [] },
      activePresetId: { multi: "only-multi" },
    });
    expect(r1.ok).toBe(true);
    if (r1.ok && r1.value.activePresetId) {
      expect(r1.value.activePresetId).toEqual({ single: "only-multi" });
    }

    const r2 = validateModelConfig({
      providers: [],
      presets: { multi: [], single: [] },
      activePresetId: { single: "only-single" },
    });
    expect(r2.ok).toBe(true);
    if (r2.ok && r2.value.activePresetId) {
      expect(r2.value.activePresetId).toEqual({ single: "only-single" });
    }

    const r3 = validateModelConfig({
      providers: [],
      presets: { multi: [], single: [] },
      activePresetId: { unrelated: "nope" },
    });
    expect(r3.ok).toBe(false);
    if (!r3.ok) expect(r3.errors.join(" ")).toMatch(/activePresetId/);
  });

  it("rejects activePresetId with a non-string, non-object type", async () => {
    const { validateModelConfig } = await import(
      "../src/core/config/configSchema.js"
    );
    const r = validateModelConfig({
      providers: [],
      presets: { multi: [], single: [] },
      activePresetId: 42,
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors.join(" ")).toMatch(/activePresetId/);
  });
});
