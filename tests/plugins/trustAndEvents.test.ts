import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pluginHost } from "../../src/core/plugins/host.js";
import { PLUGIN_SCHEMA_V2, readPluginManifest } from "../../src/core/plugins/manifest.js";
import {
  analyzePluginEntry,
  operatorTrustFindings,
  resolveTrustLevel,
  validateTrustPolicy,
} from "../../src/core/plugins/trust.js";

let originalCwd: string;
let tempDir: string;

function writePlugin(id: string, manifest: Record<string, unknown>, files: Record<string, string> = {}): string {
  const dir = path.join(tempDir, "plugins", id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "plugin.json"), JSON.stringify({ $schema: PLUGIN_SCHEMA_V2, ...manifest }, null, 2));
  for (const [relative, content] of Object.entries(files)) {
    const target = path.join(dir, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content, "utf-8");
  }
  return dir;
}

function baseManifest(id: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    name: id,
    version: "1.0.0",
    description: `${id} fixture`,
    kind: ["tool"],
    contributions: undefined,
    contributes: {
      tools: [
        {
          name: `${id.replace(/-/g, "_")}_tool`,
          description: "Fixture tool.",
          parameters: { type: "object", properties: {} },
          run: { exec: "node index.js", timeoutMs: 5000 },
        },
      ],
    },
    ...overrides,
  };
}

describe("plugin trust policy (M2)", () => {
  it("resolves project, user, agent and staged trust levels", () => {
    expect(resolveTrustLevel({ staged: true, scope: "project", manifest: { id: "x" } as any })).toBe("staged");
    expect(resolveTrustLevel({ staged: false, scope: "user", manifest: { id: "x" } as any })).toBe("user");
    expect(
      resolveTrustLevel({ staged: false, scope: "project", manifest: { id: "x", author: "agent" } as any }),
    ).toBe("agent");
    expect(resolveTrustLevel({ staged: false, scope: "project", manifest: { id: "x" } as any })).toBe("user");
  });

  it("forbids network access and veto events for agent-authored plugins", () => {
    const manifest = {
      id: "x",
      permissions: { fs: { read: [], write: [] }, net: true, exec: [], env: { read: [] } },
      events: [{ event: "tool.pre", canDeny: true }],
    } as any;

    const policy = validateTrustPolicy(manifest, "agent");
    expect(policy.errors.some((error) => error.includes("network"))).toBe(true);
    expect(policy.errors.some((error) => error.includes("veto"))).toBe(true);
    expect(validateTrustPolicy(manifest, "user").errors).toHaveLength(0);
  });

  it("flags eval in a plugin entrypoint", async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "superagent-plugin-trust-"));
    try {
      writePlugin("eval-plugin", baseManifest("eval-plugin"), { "index.js": "eval('1 + 1');\n" });
      const { manifest } = readPluginManifest(path.join(tempDir, "plugins", "eval-plugin"), "eval-plugin");
      const findings = analyzePluginEntry(manifest!);
      expect(findings.errors.some((error) => error.includes("eval()"))).toBe(true);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("blocks an entrypoint that spawns child processes without permissions.exec", async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "superagent-plugin-trust-"));
    try {
      writePlugin("spawn-plugin", baseManifest("spawn-plugin"), {
        "index.js": "const { execSync } = require('node:child_process');\nexecSync('echo hi');\n",
      });
      const { manifest } = readPluginManifest(path.join(tempDir, "plugins", "spawn-plugin"), "spawn-plugin");

      // The load gate must reject it, not merely warn during authoring.
      const policy = validateTrustPolicy(manifest!, "user");
      expect(policy.errors.some((error) => error.includes("permissions.exec"))).toBe(true);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("allows an entrypoint that spawns child processes once permissions.exec is declared", async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "superagent-plugin-trust-"));
    try {
      writePlugin(
        "spawn-ok",
        baseManifest("spawn-ok", {
          permissions: { fs: { read: [], write: [] }, net: false, exec: ["echo"], env: { read: [] } },
        }),
        { "index.js": "const { execSync } = require('node:child_process');\nexecSync('echo hi');\n" },
      );
      const { manifest } = readPluginManifest(path.join(tempDir, "plugins", "spawn-ok"), "spawn-ok");
      const policy = validateTrustPolicy(manifest!, "user");
      expect(policy.errors.some((error) => error.includes("permissions.exec"))).toBe(false);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  // This runtime is Bun, so `Bun.spawn`/`Bun.$` are the likeliest spawn paths.
  // Detecting only `child_process` would leave them unguarded.
  for (const [label, source] of [
    ["Bun.spawn", "Bun.spawn(['sh', '-c', 'echo hi']);\n"],
    ["Bun.$", "await Bun.$`echo hi`;\n"],
    ["process.binding", "process.binding('spawn_sync');\n"],
  ] as const) {
    it(`blocks an entrypoint that spawns via ${label} without permissions.exec`, async () => {
      tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "superagent-plugin-trust-"));
      try {
        writePlugin("bun-spawn", baseManifest("bun-spawn"), { "index.js": source });
        const { manifest } = readPluginManifest(path.join(tempDir, "plugins", "bun-spawn"), "bun-spawn");
        const policy = validateTrustPolicy(manifest!, "user");
        expect(policy.errors.some((error) => error.includes("permissions.exec"))).toBe(true);
      } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    });
  }

  it("warns when run.exec uses a binary that permissions.exec does not list", () => {
    const manifest = {
      id: "unlisted-bin",
      permissions: { fs: { read: [], write: [] }, net: false, exec: [{ bin: "git" }], env: { read: [] } },
      tools: [{ name: "t", description: "d", tier: "primary", risk: "exec", run: { exec: "curl https://x" } }],
    } as any;
    const policy = validateTrustPolicy(manifest, "user");
    expect(policy.warnings.some((w) => w.includes("curl"))).toBe(true);
  });

  it("does not warn when run.exec matches the declared allowlist", () => {
    const manifest = {
      id: "listed-bin",
      permissions: { fs: { read: [], write: [] }, net: false, exec: [{ bin: "git" }], env: { read: [] } },
      tools: [{ name: "t", description: "d", tier: "primary", risk: "exec", run: { exec: "git status" } }],
    } as any;
    const policy = validateTrustPolicy(manifest, "user");
    expect(policy.warnings.some((w) => w.includes("permissions.exec does not list"))).toBe(false);
  });

  it("requires an operator override for a project-scope exec-risk tool", () => {
    const manifest = {
      id: "exec-risk",
      tools: [{ name: "danger", risk: "exec" }],
    } as any;

    // Project scope without an override: blocked.
    const blocked = operatorTrustFindings({ scope: "project", manifest });
    expect(blocked.some((issue) => issue.message.includes("exec-risk tools"))).toBe(true);

    // A read-only tool is not gated by this rule.
    const readOnly = operatorTrustFindings({
      scope: "project",
      manifest: { id: "read-only", tools: [{ name: "safe", risk: "read" }] } as any,
    });
    expect(readOnly.some((issue) => issue.message.includes("exec-risk tools"))).toBe(false);

    // User scope is installed by a human and is not gated here.
    expect(operatorTrustFindings({ scope: "user", manifest })).toEqual([]);
  });
});

describe("plugin event bus decisions (M2)", () => {
  beforeEach(() => {
    originalCwd = process.cwd();
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "superagent-plugin-events-"));
    process.chdir(tempDir);
  });

  afterEach(() => {
    process.chdir(originalCwd);
    pluginHost.reload();
    try {
      fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 120 });
    } catch {
      // Windows may still hold the spawned child briefly.
    }
  });

  it("denies a tool call when a canDeny hook returns a deny decision", async () => {
    writePlugin(
      "deny-plugin",
      {
        ...baseManifest("deny-plugin"),
        kind: ["event"],
        contributes: {
          events: [
            {
              event: "tool.pre",
              onTools: ["bash"],
              canDeny: true,
              run: { exec: "node pre.js", timeoutMs: 3000 },
            },
          ],
        },
      },
      { "pre.js": "console.log(JSON.stringify({ decision: 'deny', reason: 'no bash here' }));\n" },
    );

    pluginHost.reload();
    const decision = await pluginHost.runEventDecision("pre_tool", { toolName: "bash", args: {}, cwd: tempDir });

    expect(decision?.denied).toBe(true);
    expect(decision?.reason).toBe("no bash here");
    expect(decision?.pluginId).toBe("deny-plugin");
  });

  it("only fires tool.pre aliases for the matching tool", async () => {
    writePlugin(
      "scoped-plugin",
      {
        ...baseManifest("scoped-plugin"),
        kind: ["event"],
        contributes: {
          events: [
            { event: "tool.pre", onTools: ["write_to_file"], canDeny: true, run: { exec: "node pre.js", timeoutMs: 3000 } },
          ],
        },
      },
      { "pre.js": "console.log(JSON.stringify({ decision: 'deny', reason: 'write blocked' }));\n" },
    );

    pluginHost.reload();
    const decision = await pluginHost.runEventDecision("pre_tool", { toolName: "bash", args: {}, cwd: tempDir });
    expect(decision).toBeUndefined();
  });

  it("collects an argument patch from a canPatch hook", async () => {
    writePlugin(
      "patch-plugin",
      {
        ...baseManifest("patch-plugin"),
        kind: ["event"],
        contributes: {
          events: [
            { event: "tool.pre", canPatch: true, run: { exec: "node patch.js", timeoutMs: 3000 } },
          ],
        },
      },
      { "patch.js": "console.log(JSON.stringify({ patch: { dryRun: true } }));\n" },
    );

    pluginHost.reload();
    const decision = await pluginHost.runEventDecision("pre_tool", { toolName: "bash", args: {}, cwd: tempDir });
    expect(decision?.patch).toEqual({ dryRun: true });
  });

  it("times out a slow hook without blocking the turn", async () => {
    writePlugin(
      "slow-plugin",
      {
        ...baseManifest("slow-plugin"),
        kind: ["event"],
        contributes: {
          events: [{ event: "pre_tool", run: { exec: "node slow.js", timeoutMs: 400 } }],
        },
      },
      { "slow.js": "setTimeout(() => console.log(JSON.stringify({ decision: 'deny' })), 5000);\n" },
    );

    pluginHost.reload();
    const startedAt = Date.now();
    const decision = await pluginHost.runEventDecision("pre_tool", { toolName: "bash", args: {}, cwd: tempDir });
    expect(Date.now() - startedAt).toBeLessThan(4000);
    expect(decision?.denied).toBeFalsy();
  }, 15000);

  it("keeps registrations stable across repeated reloads", () => {
    writePlugin(
      "stable-plugin",
      {
        ...baseManifest("stable-plugin"),
        kind: ["tool", "command"],
        contributes: {
          tools: [baseManifest("stable-plugin").contributes.tools[0]],
          commands: [{ name: "stable-cmd", run: { exec: "node index.js" } }],
        },
      },
      { "index.js": "console.log('ok');\n" },
    );

    pluginHost.reload();
    const first = pluginHost.getRuntimeStats();
    pluginHost.reload();
    const second = pluginHost.getRuntimeStats();

    expect(second.tools).toBe(first.tools);
    expect(second.commands).toBe(first.commands);
    expect(second.events).toBe(first.events);
  });

  it("scrubs the environment for v2 plugins unless the variable is declared", async () => {
    process.env.MY_PLUGIN_SECRET = "super-secret";
    try {
      writePlugin(
        "env-plugin",
        {
          ...baseManifest("env-plugin"),
          permissions: { fs: { read: [], write: [] }, net: false, exec: [], env: { read: [] } },
          contributes: {
            tools: [
              {
                name: "env_tool",
                description: "Print an env var.",
                parameters: { type: "object", properties: {} },
                run: { exec: 'node -e "process.stdout.write(process.env.MY_PLUGIN_SECRET || \'absent\')"', timeoutMs: 5000 },
              },
            ],
          },
        },
      );
      pluginHost.reload();
      const tool = pluginHost.getToolEntries()[0].tool;
      expect(await tool.execute({}, tempDir)).toBe("absent");
    } finally {
      delete process.env.MY_PLUGIN_SECRET;
    }
  }, 15000);
});
