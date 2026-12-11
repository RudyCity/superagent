import { registry } from "./registry.js";
import { SlashCommand, getDefaultModel } from "./types.js";
import {
  getConfiguredProviders,
  switchActiveProvider,
  fetchAndCacheModels,
  getContextWindowLimit,
  addProvider,
  getProviders,
  removeProvider,
  setAllTierModels
} from "../config.js";
import { CHATGPT_BASE_URL, fetchChatGPTModels, loginWithChatGPT } from "../chatgptAuth.js";
import { ANTIGRAVITY_BASE_URL, fetchAntigravityModels, loginWithAntigravity } from "../antigravityAuth.js";
import { pickChatGPTTestModel, pickOAuthTestModel } from "../loginWizardLogic.js";

export const loginCommand: SlashCommand = {
  name: "login",
  description: "Manage and authenticate provider profiles (add, list, remove, edit)",
  async execute(args, ctx) {
    const now = Date.now();
    if (!args) {
      if (ctx.setActiveWizard) {
        ctx.setActiveWizard({
          type: "login",
          step: 1,
          data: {},
        });
        ctx.setWizardOptions?.([
          "1. List Configured Providers",
          "2. Create / Log in to a Provider",
          "3. Delete / Remove a Provider",
          "4. Edit an Existing Provider"
        ]);
        ctx.setWizardSelectedIndex?.(0);
      } else {
        ctx.addLine({
          type: "system",
          content: [
            "Usage:",
            "  /login add <api_key> (auto-detects OpenRouter, Anthropic, OpenAI, Gemini)",
            "  /login add <provider> <api_key> (providers: openrouter, anthropic, openai, gemini, opencode)",
            "  /login add custom <base_url> <api_key>",
            "  /login list",
            "  /login remove <provider_id>",
            "  /login edit <provider_id> <new_api_key>",
            "  /login edit <provider_id> custom <new_base_url> <new_api_key>",
          ].join("\n"),
          timestamp: now,
        });
      }
      return;
    }



    const parts = args.split(/\s+/);
    const actionArg = parts[0].toLowerCase();
    
    let action: "add" | "list" | "remove" | "edit" | null = null;
    let shiftArgs = false;

    if (actionArg === "add") {
      action = "add";
      shiftArgs = true;
    } else if (actionArg === "list") {
      action = "list";
      shiftArgs = true;
    } else if (actionArg === "remove") {
      action = "remove";
      shiftArgs = true;
    } else if (actionArg === "edit") {
      action = "edit";
      shiftArgs = true;
    } else {
      // Backward compatibility fallback
      if (
        ["openrouter", "anthropic", "openai", "custom", "opencode"].includes(actionArg) ||
        actionArg.startsWith("sk-")
      ) {
        action = "add";
        shiftArgs = false;
        ctx.addLine({
          type: "system",
          content: `Warning: Direct use of /login is deprecated. Please use: /login add ${args}`,
          timestamp: now,
        });
      }
    }

    if (!action) {
      ctx.addLine({
        type: "error",
        content: `Error: Invalid subcommand "${parts[0]}". Supported subcommands: add, list, remove, edit`,
        timestamp: now,
      });
      return;
    }

    const subParts = shiftArgs ? parts.slice(1) : parts;

    if (action === "list") {
      const providers = getConfiguredProviders();
      if (providers.length === 0) {
        ctx.addLine({
          type: "system",
          content: "No providers configured yet.",
          timestamp: now,
        });
        return;
      }

      const lines = [
        "Configured Providers:",
        ...providers.map(p => {
          const masked = p.apiKey
            ? (p.apiKey.length <= 8 ? "*".repeat(p.apiKey.length) : `${p.apiKey.slice(0, 4)}...${p.apiKey.slice(-4)}`)
            : "None";
          const baseStr = p.baseUrl ? ` (Base URL: ${p.baseUrl})` : "";
          const activeLabel = p.isActive ? " [Active]" : "";
          return `  - ${p.name} [${p.type}] (API Key: ${masked})${baseStr}${activeLabel}`;
        })
      ];

      ctx.addLine({
        type: "system",
        content: lines.join("\n"),
        timestamp: now,
      });
      return;
    }

    if (action === "remove") {
      if (subParts.length < 1) {
        ctx.addLine({
          type: "error",
          content: "Error: /login remove requires <provider_id>",
          timestamp: now,
        });
        return;
      }

      const targetId = subParts[0].toLowerCase();
      const providers = getProviders();
      const target = providers.find(p => p.id === targetId);

      if (!target) {
        ctx.addLine({
          type: "error",
          content: `Error: Provider with ID "${targetId}" not found.`,
          timestamp: now,
        });
        return;
      }

      try {
        removeProvider(targetId);
        ctx.addLine({
          type: "system",
          content: `Successfully removed provider: ${targetId}`,
          timestamp: now,
        });
      } catch (err: any) {
        ctx.addLine({
          type: "error",
          content: `Failed to remove provider: ${err.message}`,
          timestamp: now,
        });
      }
      return;
    }

    if (action === "edit") {
      if (subParts.length < 2) {
        ctx.addLine({
          type: "error",
          content: "Error: /login edit requires <provider_id> and <new_api_key> or custom <new_base_url> <new_api_key>",
          timestamp: now,
        });
        return;
      }

      const targetId = subParts[0].toLowerCase();
      const providers = getProviders();
      const target = providers.find(p => p.id === targetId);

      if (!target) {
        ctx.addLine({
          type: "error",
          content: `Error: Provider with ID "${targetId}" not found.`,
          timestamp: now,
        });
        return;
      }

      let newApiKey = "";
      let newBaseUrl = target.baseUrl;

      if (subParts[1].toLowerCase() === "custom") {
        if (subParts.length < 4) {
          ctx.addLine({
            type: "error",
            content: "Error: /login edit <provider_id> custom requires <new_base_url> and <new_api_key>",
            timestamp: now,
          });
          return;
        }
        newBaseUrl = subParts[2];
        newApiKey = subParts[3];
      } else {
        newApiKey = subParts[1];
      }

      try {
        addProvider({
          id: target.id,
          name: target.name,
          provider: target.provider,
          apiKey: newApiKey,
          baseUrl: newBaseUrl,
        });

        switchActiveProvider(target.id);

        let defaultModel = "gpt-4o";
        if (target.provider === "openrouter") {
          defaultModel = "google/gemini-2.5-flash";
        } else if (target.provider === "anthropic") {
          defaultModel = "claude-3-5-sonnet-20241022";
        } else if (target.provider === "gemini") {
          defaultModel = "gemini-2.5-flash";
        } else if (target.provider === "opencode") {
          defaultModel = "x-preview-f-free";
        }

        try {
          setAllTierModels("single", defaultModel, target.id);
        } catch {}

        const baseUrlInfo = newBaseUrl ? `\nBase URL: ${newBaseUrl}` : "";

        ctx.addLine({
          type: "system",
          content: `Successfully updated provider profile: ${target.id} (${target.provider})${baseUrlInfo}\nSaved to model-config.json\nNote: Use /model to configure tier-specific models.`,
          timestamp: now,
        });

        if (ctx.setActiveModel) {
          ctx.setActiveModel(defaultModel);
        }

        fetchAndCacheModels()
          .then(() => {
            const limit = getContextWindowLimit(defaultModel);
            if (ctx.setContextLimit) ctx.setContextLimit(limit);
            if (ctx.setActiveModel) ctx.setActiveModel(defaultModel);
          })
          .catch((err) => {
            ctx.addLine({
              type: "error",
              content: `Post-save key validation failed: ${err.message}. The key was saved but the provider did not accept it — recheck the key value.`,
              timestamp: now,
            });
          });
      } catch (err: any) {
        ctx.addLine({
          type: "error",
          content: `Failed to update provider: ${err.message}`,
          timestamp: now,
        });
      }
      return;
    }

    if (action === "add") {
      if (subParts.length < 1) {
        ctx.addLine({
          type: "error",
          content: "Error: /login add requires an API key, provider or custom URL",
          timestamp: now,
        });
        return;
      }

      let provider = "";
      let apiKey = "";
      let baseUrl = "";

      if (subParts[0].toLowerCase() === "chatgpt") {
        try {
          ctx.addLine({
            type: "system",
            content: "Opening your browser for ChatGPT login... waiting for the browser callback",
            timestamp: now,
          });
          await loginWithChatGPT({
            onAuthorizeUrl: (url) => {
              ctx.addLine({
                type: "system",
                content: `If your browser did not open, complete the ChatGPT login here:\n${url.toString()}`,
                timestamp: Date.now(),
              });
            },
          });
          addProvider({
            id: "chatgpt",
            name: "ChatGPT",
            provider: "chatgpt",
            apiKey: "",
            baseUrl: CHATGPT_BASE_URL,
          });
          switchActiveProvider("chatgpt");
          const liveModels = await fetchChatGPTModels().catch(() => [] as string[]);
          const defaultChatGPTModel = pickChatGPTTestModel(liveModels);
          try { setAllTierModels("single", defaultChatGPTModel, "chatgpt"); } catch {}
          ctx.addLine({
            type: "system",
            content: `Successfully configured provider profile: chatgpt (chatgpt)\nBase URL: ${CHATGPT_BASE_URL}\nSaved to model-config.json\nNote: Use /model to configure tier-specific models.`,
            timestamp: now,
          });
          if (ctx.setActiveModel) ctx.setActiveModel(defaultChatGPTModel);
        } catch (err: any) {
          ctx.addLine({
            type: "error",
            content: `ChatGPT login failed: ${err.message}`,
            timestamp: now,
          });
        }
        return;
      }

      if (subParts[0].toLowerCase() === "antigravity") {
        try {
          ctx.addLine({
            type: "system",
            content: "Opening your browser for Antigravity login... waiting for the browser callback",
            timestamp: now,
          });
          await loginWithAntigravity({
            onAuthorizeUrl: (url) => {
              ctx.addLine({
                type: "system",
                content: `If your browser did not open, complete the Antigravity login here:\n${url.toString()}`,
                timestamp: Date.now(),
              });
            },
          });
          addProvider({
            id: "antigravity",
            name: "Antigravity",
            provider: "antigravity",
            apiKey: "",
            baseUrl: ANTIGRAVITY_BASE_URL,
          });
          switchActiveProvider("antigravity");
          const liveModels = await fetchAntigravityModels().catch(() => [] as string[]);
          const defaultAntigravityModel = pickOAuthTestModel("antigravity", liveModels);
          try { setAllTierModels("single", defaultAntigravityModel, "antigravity"); } catch {}
          ctx.addLine({
            type: "system",
            content: `Successfully configured provider profile: antigravity (antigravity)\nBase URL: ${ANTIGRAVITY_BASE_URL}\nSaved to model-config.json\nNote: Use /model to configure tier-specific models.`,
            timestamp: now,
          });
          if (ctx.setActiveModel) ctx.setActiveModel(defaultAntigravityModel);
        } catch (err: any) {
          ctx.addLine({
            type: "error",
            content: `Antigravity login failed: ${err.message}`,
            timestamp: now,
          });
        }
        return;
      }

      if (subParts[0].toLowerCase() === "custom") {
        if (subParts.length < 3) {
          ctx.addLine({
            type: "error",
            content: "Error: /login add custom requires <base_url> and <api_key>",
            timestamp: now,
          });
          return;
        }
        provider = "custom";
        baseUrl = subParts[1];
        apiKey = subParts[2];
      } else if (["openrouter", "anthropic", "openai", "gemini", "opencode", "kilo"].includes(subParts[0].toLowerCase())) {
        if (subParts.length < 2) {
          ctx.addLine({
            type: "error",
            content: `Error: /login add ${subParts[0]} requires <api_key>`,
            timestamp: now,
          });
          return;
        }
        provider = subParts[0].toLowerCase();
        apiKey = subParts[1];
      } else {
        apiKey = subParts[0];
        if (apiKey.startsWith("sk-or-")) {
          provider = "openrouter";
        } else if (apiKey.startsWith("sk-ant-")) {
          provider = "anthropic";
        } else if (apiKey.startsWith("AIza")) {
          provider = "gemini";
        } else {
          provider = "openai";
        }
      }

      const profileId = provider.toLowerCase().replace(/[^a-z0-9_-]/g, "");

      try {
        addProvider({
          id: profileId,
          name: provider,
          provider: provider,
          apiKey: apiKey,
          baseUrl: baseUrl || (provider === "openrouter"
            ? "https://openrouter.ai/api/v1"
            : provider === "opencode"
            ? "https://opencode.ai/zen/v1"
            : provider === "kilo"
            ? "https://api.kilo.ai/api/gateway"
            : undefined),
        });

        // Switch active preset to use this provider
        switchActiveProvider(profileId);

        // Set default model based on provider type
        let defaultModel = "gpt-4o";
        if (provider === "openrouter") {
          defaultModel = "google/gemini-2.5-flash";
        } else if (provider === "anthropic") {
          defaultModel = "claude-3-5-sonnet-20241022";
        } else if (provider === "gemini") {
          defaultModel = "gemini-2.5-flash";
        } else if (provider === "opencode") {
          defaultModel = "x-preview-f-free";
        } else if (provider === "kilo") {
          defaultModel = "openai/gpt-4o-mini";
        }

        try {
          setAllTierModels("single", defaultModel, profileId);
        } catch {}

        const baseUrlInfo = baseUrl ? `\nBase URL: ${baseUrl}` : (provider === "openrouter" ? `\nBase URL: https://openrouter.ai/api/v1` : provider === "opencode" ? `\nBase URL: https://opencode.ai/zen/v1` : provider === "kilo" ? `\nBase URL: https://api.kilo.ai/api/gateway` : "");

        ctx.addLine({
          type: "system",
          content: `Successfully configured provider profile: ${profileId} (${provider})${baseUrlInfo}\nSaved to model-config.json\nNote: Use /model to configure tier-specific models.`,
          timestamp: now,
        });

        if (ctx.setActiveModel) {
          ctx.setActiveModel(defaultModel);
        }

        fetchAndCacheModels()
          .then(() => {
            const limit = getContextWindowLimit(defaultModel);
            if (ctx.setContextLimit) ctx.setContextLimit(limit);
            if (ctx.setActiveModel) ctx.setActiveModel(defaultModel);
          })
          .catch((err) => {
            ctx.addLine({
              type: "error",
              content: `Post-save key validation failed: ${err.message}. The key was saved but the provider did not accept it — recheck the key value.`,
              timestamp: now,
            });
          });
      } catch (err: any) {
        ctx.addLine({
          type: "error",
          content: `Failed to save login credentials: ${err.message}`,
          timestamp: now,
        });
      }
    }
  }
};

registry.register(loginCommand);
