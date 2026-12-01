import fs from "fs/promises";
import fsSync from "fs";
import path from "path";
import { execa } from "execa";
import { SlashCommand, SlashCommandContext } from "./types.js";
import { registry } from "./registry.js";
import { resolveWindowsShell, formatCommandForPowerShell, tryStatSync } from "../tools/helpers.js";
import { getActiveQuestionHandler, setActiveDevHookGlobal } from "../tools/state.js";
import { getAvailableHooks, getActiveHooksForProject, saveActiveHooksForProject } from "../tools/dynamicHooks.js";

/** Canonical plugin root. `internal-hooks/` remains a read-only legacy root. */
const PLUGIN_ROOT = "plugins";

function resolveManifestPath(dir: string): string | null {
  for (const fileName of ["plugin.json", "hook.json"]) {
    const candidate = path.join(dir, fileName);
    if (fsSync.existsSync(candidate)) return candidate;
  }
  return null;
}

/** Human-readable "Exposes:" suffix shared by the dev listing and `/plugin list`. */
function describeExposedFeatures(hookDir: string): string {
  const configPath = resolveManifestPath(hookDir);
  if (!configPath) return "";
  try {
    const config = JSON.parse(fsSync.readFileSync(configPath, "utf-8"));
    const contributes = config.contributes || {};
    const hasTool = Array.isArray(contributes.tools)
      ? contributes.tools.length > 0
      : !!config.name && !!config.description;
    const slashCmds = contributes.commands || config.slash_commands || config.slashCommands || [];
    const eventHooks = contributes.events || config.event_hooks || config.hooks || [];
    const promptSlots = Array.isArray(contributes.prompts) ? contributes.prompts.length : 0;
    const features: string[] = [];
    if (hasTool) features.push("Tool AI");
    if (slashCmds.length > 0) features.push(`Slash Commands (${slashCmds.map((c: any) => `/${c.name}`).join(", ")})`);
    if (eventHooks.length > 0) features.push(`Event Hooks (${eventHooks.map((e: any) => e.event).join(", ")})`);
    if (promptSlots > 0) features.push(`Prompt Slots (${promptSlots})`);
    // One syscall per path via `tryStatSync` instead of `existsSync + statSync`.
    if (
      tryStatSync(path.join(hookDir, ".agents", "skills"))?.isDirectory() ||
      tryStatSync(path.join(hookDir, "skills"))?.isDirectory()
    ) {
      features.push("Dynamic Skills");
    }
    return features.length > 0 ? ` [Exposes: ${features.join(", ")}]` : " [No features exposed]";
  } catch {
    return "";
  }
}

export const internalHooksCommand: SlashCommand = {
  name: "internal-hooks",
  aliases: ["ih"],
  description: "Initialize, run a local development loop, or toggle active status for custom plugins (tools, commands, events).",
  async execute(args, ctx) {
    const now = Date.now();
    const parts = args.trim().split(/\s+/).filter(Boolean);
    const subCommand = parts[0]?.toLowerCase();
    const hookName = parts[1];

    if (!subCommand || (subCommand !== "init" && subCommand !== "dev" && subCommand !== "active" && subCommand !== "list")) {
      ctx.addLine({
        type: "error",
        content: "Usage:\n  /plugin init <name>  - Scaffold a new plugin project\n  /plugin dev <name>   - Set workspace focus to plugin development and run dev loop\n  /plugin list         - List all discovered plugins and their status\n  /plugin active       - Interactively select which plugins to activate\n  (/ih remains a legacy alias)",
        timestamp: now,
      });
      return;
    }

    if (subCommand === "dev" && !hookName) {
      const hooks = getAvailableHooks();
      if (hooks.length === 0) {
        ctx.addLine({
          type: "system",
          content: "No plugins found. Use `/plugin init <name>` to create one first.",
          timestamp: now,
        });
        return;
      }

      let content = "Available plugins for development:\n\n";
      for (const hook of hooks) {
        const status = hook.active ? "🟢 Active" : "🔴 Inactive";
        const details = describeExposedFeatures(path.join(process.cwd(), PLUGIN_ROOT, hook.dirName));
        content += `- **${hook.name}** (in \`${PLUGIN_ROOT}/${hook.dirName}\`)\n  State: ${status}${details}\n\n`;
      }
      content += "To start development, run:\n  `/ih dev <namahook>`";
      ctx.addLine({
        type: "system",
        content: content.trim(),
        timestamp: Date.now(),
      });
      return;
    }

    if (subCommand === "init" && !hookName) {
      ctx.addLine({
        type: "error",
        content: `Error: Missing hook name. Usage: /ih init <namahook>`,
        timestamp: now,
      });
      return;
    }

    if (subCommand !== "active" && subCommand !== "list" && !/^[a-zA-Z0-9_-]+$/.test(hookName)) {
      ctx.addLine({
        type: "error",
        content: "Error: Hook name must contain only alphanumeric characters, hyphens, and underscores.",
        timestamp: now,
      });
      return;
    }

    const hookDir = hookName ? path.join(process.cwd(), PLUGIN_ROOT, hookName) : "";

    if (subCommand === "init") {
      ctx.addLine({
        type: "system",
        content: `Initializing plugin "${hookName}" project workspace...`,
        timestamp: now,
      });

      try {
        await fs.mkdir(hookDir, { recursive: true });

        const pluginJson = {
          $schema: "superagent.plugin/2",
          id: hookName,
          name: hookName,
          version: "1.0.0",
          description: `Custom plugin tool for ${hookName}.`,
          kind: ["tool"],
          engine: { superagent: ">=1.14.0", runtime: "bun", entry: "index.js" },
          permissions: { fs: { read: ["workspace"], write: [] }, net: false, exec: [], env: { read: [] } },
          contributes: {
            tools: [
              {
                name: hookName,
                description: `Custom plugin tool for ${hookName}.`,
                parameters: {
                  type: "object",
                  properties: {
                    exampleParam: {
                      type: "string",
                      description: "An example parameter description.",
                    },
                  },
                  required: ["exampleParam"],
                },
                tier: "primary",
                risk: "read",
                run: { exec: "bun index.js", timeoutMs: 60000 },
              },
            ],
          },
        };

        const packageJson = {
          name: `${hookName}-hook`,
          version: "1.0.0",
          type: "module",
          scripts: {
            dev: "bun index.js"
          }
        };

        const indexJs = `import fs from "fs";

// Read args from stdin
const input = fs.readFileSync(0, "utf-8");
let args = {};
if (input.trim()) {
  try {
    args = JSON.parse(input);
  } catch (err) {
    console.error("Failed to parse JSON input:", err.message);
    process.exit(1);
  }
}

console.log("Hook executed successfully!");
console.log("Arguments:", JSON.stringify(args, null, 2));
console.log("Hook Directory:", process.env.SUPERAGENT_HOOK_DIR);
console.log("Active Workspace CWD:", process.cwd());
`;

        const testPayloadJson = {
          exampleParam: "hello world"
        };

        const todayDate = new Date().toISOString().split("T")[0];

        const readmeMd = `# ${hookName}

Custom plugin for ${hookName}.

## Description
[Describe what this plugin contributes and how the AI agent should use it.]

## File Structure
- \`plugin.json\`: Manifest v2 — tools, commands, events, prompt slots, permissions.
- \`package.json\`: Script triggers and dependency management.
- \`index.js\`: Script execution entrypoint.
- \`test-payload.json\`: Stdin payload for testing command \`/plugin dev ${hookName}\` locally.
- \`README.md\`: Documentation for the plugin.
- \`CHANGELOG.md\`: Version and change history logs.

## Usage
Run \`/plugin dev ${hookName}\` inside the main project directory to test this plugin locally.
`;

        const changelogMd = `# Changelog

All notable changes to the \`${hookName}\` plugin will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.0.0] - ${todayDate}

### Added
- Initial release of the \`${hookName}\` plugin.
`;

        await fs.writeFile(path.join(hookDir, "plugin.json"), JSON.stringify(pluginJson, null, 2), "utf-8");
        await fs.writeFile(path.join(hookDir, "package.json"), JSON.stringify(packageJson, null, 2), "utf-8");
        await fs.writeFile(path.join(hookDir, "index.js"), indexJs, "utf-8");
        await fs.writeFile(path.join(hookDir, "test-payload.json"), JSON.stringify(testPayloadJson, null, 2), "utf-8");
        await fs.writeFile(path.join(hookDir, "README.md"), readmeMd, "utf-8");
        await fs.writeFile(path.join(hookDir, "CHANGELOG.md"), changelogMd, "utf-8");

        // Git initialize inside hook directory
        let gitInitSuccess = false;
        try {
          await execa("git", ["init"], { cwd: hookDir, windowsHide: true });
          gitInitSuccess = true;
        } catch (gitErr: any) {
          ctx.addLine({
            type: "system",
            content: `⚠ Warning: Failed to initialize Git repository in ${PLUGIN_ROOT}/${hookName}: ${gitErr.message}`,
            timestamp: Date.now(),
          });
        }

        // Run bun install inside hook directory to bootstrap dependencies (skip in Vitest to save test run time)
        let npmInstallSuccess = false;
        if (!process.env.VITEST) {
          try {
            ctx.addLine({
              type: "system",
              content: "Running bun install to bootstrap dependencies...",
              timestamp: Date.now(),
            });
            await execa("bun", ["install"], { cwd: hookDir, windowsHide: true });
            npmInstallSuccess = true;
          } catch (npmErr: any) {
            ctx.addLine({
              type: "system",
              content: `⚠ Warning: Failed to run bun install in ${PLUGIN_ROOT}/${hookName}: ${npmErr.message}`,
              timestamp: Date.now(),
            });
          }
        } else {
          npmInstallSuccess = true;
        }

        // Auto-activate the new hook if there's already a configured list
        const activeHooks = getActiveHooksForProject(process.cwd());
        if (activeHooks !== null) {
          if (!activeHooks.includes(hookName)) {
            activeHooks.push(hookName);
            saveActiveHooksForProject(process.cwd(), activeHooks);
          }
        }

        // Trigger dynamic tools reload so the new hook is loaded immediately
        try {
          const { refreshDynamicHooks } = await import("../tools/index.js");
          refreshDynamicHooks();
        } catch (reloadErr) {
          console.error("Failed to hot-reload dynamic hooks:", reloadErr);
        }

        ctx.addLine({
          type: "system",
          content: `✓ Successfully initialized plugin project workspace!\nCreated directory: ${PLUGIN_ROOT}/${hookName}/\nFiles created:\n  - plugin.json (Manifest v2: tools, commands, events, prompt slots, permissions)\n  - package.json (Sub-project settings)\n  - index.js (Execution script entrypoint)\n  - test-payload.json (Mock inputs for dev testing)\n  - README.md (Plugin documentation)\n  - CHANGELOG.md (Plugin release notes)\n\n${gitInitSuccess ? "✓ Initialized clean Git repository in plugin directory.\n" : ""}${npmInstallSuccess && !process.env.VITEST ? "✓ Installed project dependencies.\n" : ""}You can now edit these files and run "/plugin dev ${hookName}" to test it!`,
          timestamp: Date.now(),
        });
      } catch (err: any) {
        ctx.addLine({
          type: "error",
          content: `Failed to initialize hook: ${err.message}`,
          timestamp: Date.now(),
        });
      }
      return;
    }

    if (subCommand === "dev") {
      const isClearKeyword = ["off", "stop", "clear", "none"].includes(hookName.toLowerCase());
      // 1 syscall per path instead of 2 (existsSync + statSync).
      const hookExists = !!tryStatSync(hookDir)?.isDirectory() && !!resolveManifestPath(hookDir);

      if (isClearKeyword && !hookExists) {
        if (ctx.setActiveDevHook) {
          ctx.setActiveDevHook(null);
        }
        setActiveDevHookGlobal(null);
        ctx.addLine({
          type: "system",
          content: `✓ Cleared active plugin development workspace focus.`,
          timestamp: now,
          });
          return;
      }

      if (!hookExists) {
        ctx.addLine({
          type: "error",
          content: `Error: Plugin "${hookName}" does not exist. Run "/plugin init ${hookName}" to create it first.`,
          timestamp: now,
        });
        return;
      }

      if (ctx.setActiveDevHook) {
        ctx.setActiveDevHook(hookName);
      }
      setActiveDevHookGlobal(hookName);

      // Auto-activate the hook being developed if it's not already active
      const activeHooks = getActiveHooksForProject(process.cwd());
      if (activeHooks !== null) {
        if (!activeHooks.includes(hookName)) {
          activeHooks.push(hookName);
          saveActiveHooksForProject(process.cwd(), activeHooks);

          // Trigger dynamic tools reload so the hook is loaded immediately
          try {
            const { refreshDynamicHooks } = await import("../tools/index.js");
            refreshDynamicHooks();
          } catch (reloadErr) {
            console.error("Failed to hot-reload dynamic hooks:", reloadErr);
          }
        }
      }

      ctx.addLine({
        type: "system",
        content: `✓ Workspace focus set to plugin "${hookName}" for development.`,
        timestamp: now,
      });
      return;
    }

    if (subCommand === "list") {
      const hooks = getAvailableHooks();
      if (hooks.length === 0) {
        ctx.addLine({
          type: "system",
          content: "No plugins found. Use `/plugin init <name>` to create one first.",
          timestamp: now,
        });
        return;
      }

      let content = "Discovered Plugins:\n\n";
      for (const hook of hooks) {
        const status = hook.active ? "🟢 Active" : "🔴 Inactive";
        const details = describeExposedFeatures(path.join(process.cwd(), PLUGIN_ROOT, hook.dirName));
        content += `- **${hook.name}** (in \`${PLUGIN_ROOT}/${hook.dirName}\`)\n  State: ${status}${details}\n\n`;
      }
      ctx.addLine({
        type: "system",
        content: content.trim(),
        timestamp: Date.now(),
      });
      return;
    }

    if (subCommand === "active") {
      const hooks = getAvailableHooks();
      if (hooks.length === 0) {
        ctx.addLine({
          type: "system",
          content: "No plugins found. Use `/plugin init <name>` to create one first.",
          timestamp: now,
        });
        return;
      }

      const handler = getActiveQuestionHandler();
      if (!handler) {
        ctx.addLine({
          type: "error",
          content: "Error: No active question handler found to display the selection dialog.",
          timestamp: now,
        });
        return;
      }

      // Format options: "<dirName> - <description>"
      const options = hooks.map(h => {
        const desc = h.description ? ` - ${h.description}` : "";
        return `${h.dirName}${desc}`;
      });

      // Find indices of active hooks
      const initialCheckedIndices: number[] = [];
      hooks.forEach((h, idx) => {
        if (h.active) {
          initialCheckedIndices.push(idx);
        }
      });

      try {
        ctx.addLine({
          type: "system",
          content: "Opening active hooks selection dialog...",
          timestamp: Date.now(),
        });

        const answer = await handler(
          "Select which plugins you want to activate (Space to check/uncheck, Enter to submit):",
          options,
          true,
          initialCheckedIndices
        );

        if (answer === "__CANCEL__") {
          ctx.addLine({
            type: "system",
            content: "Active hooks selection cancelled.",
            timestamp: Date.now(),
          });
          return;
        }

        // Parse response
        const selectedOptions = typeof answer === "string" 
          ? answer.split(", ").map(x => x.trim()).filter(Boolean)
          : (Array.isArray(answer) ? answer.map(x => String(x).trim()) : []);

        const activeHooksToSave: string[] = [];
        for (const opt of selectedOptions) {
          const match = hooks.find(h => {
            const desc = h.description ? ` - ${h.description}` : "";
            return `${h.dirName}${desc}` === opt;
          });
          if (match) {
            activeHooksToSave.push(match.dirName);
          }
        }

        // Save selection
        saveActiveHooksForProject(process.cwd(), activeHooksToSave);

        // Trigger dynamic tools reload
        try {
          const { refreshDynamicHooks } = await import("../tools/index.js");
          refreshDynamicHooks();
        } catch (reloadErr) {
          console.error("Failed to hot-reload dynamic hooks:", reloadErr);
        }

        ctx.addLine({
          type: "system",
          content: `✓ Successfully updated active hooks!\nActive hooks: ${activeHooksToSave.length > 0 ? activeHooksToSave.join(", ") : "none"}`,
          timestamp: Date.now(),
        });
      } catch (err: any) {
        ctx.addLine({
          type: "error",
          content: `Failed to select active hooks: ${err.message}`,
          timestamp: Date.now(),
        });
      }
      return;
    }
  }
};

// Register command
registry.register(internalHooksCommand);
