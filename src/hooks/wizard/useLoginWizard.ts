import { useCallback } from "react";
import path from "path";
import fs from "fs/promises";
import { 
  getConfiguredProviders, 
  switchActiveProvider, 
  fetchAndCacheModels, 
  getContextWindowLimit, 
  addProvider,
  getActiveConfigAudit,
  getProviders,
  getCachedModelIds,
  getEffectiveMasterModel,
  getActivePreset,
  getModelInstanceForString,
  getSettings,
  removeProvider,
  setAllTierModels
} from "../../core/config.js";
import { getDefaultModel } from "../../core/slash-commands.js";
import { loginWithChatGPT } from "../../core/chatgptAuth.js";
import { loginWithAntigravity } from "../../core/antigravityAuth.js";
import type { Agent } from "../../core/agent.js";
import type { ChatLine } from "../../core/slash-commands.js";
import { resolveProviderType, buildProviderOptions, getModelOptions, resolveTestModel, resolveTestModelAsync, fetchModelsFromEndpoint, checkEndpointCompatibility, fetchModelsForProvider, getFallbackModels, PROVIDER_TEMPLATE_LABELS, PROVIDER_DEFAULT_BASE_URLS, providerUsesOAuthLogin, pickOAuthTestModel, oauthProviderLabel } from "../../core/loginWizardLogic.js";
import {
  handleDeleteProviderStep14,
  handleDeleteProviderStep15,
  handleEditProviderStep17,
  handleEditProviderStep18,
  handleEditProviderStep19,
} from "./loginWizardProviderCrud.js";

interface LoginWizardContext {
  setActiveWizard: React.Dispatch<React.SetStateAction<any>>;
  setWizardOptions: React.Dispatch<React.SetStateAction<string[]>>;
  setWizardSelectedIndex: React.Dispatch<React.SetStateAction<number>>;
  addLine: (line: ChatLine) => void;
  setInput: React.Dispatch<React.SetStateAction<string>>;
  setIsProcessing: React.Dispatch<React.SetStateAction<boolean>>;
  setContextLimit: React.Dispatch<React.SetStateAction<number>>;
  setActiveModel: React.Dispatch<React.SetStateAction<string>>;
  agentRef: React.MutableRefObject<Agent | null>;
  /** Run one real agent turn (the provider test message) through the chat pipeline. */
  runChatTurn: (message: string, displayContent: string) => Promise<{ ok: boolean; error?: string }>;
  setWizardIsLoadingModels: React.Dispatch<React.SetStateAction<boolean>>;
}

export function useLoginWizard(ctx: LoginWizardContext) {
  const {
    setActiveWizard,
    setWizardOptions,
    setWizardSelectedIndex,
    addLine,
    setInput,
    setIsProcessing,
    setContextLimit,
    setActiveModel,
    agentRef,
    runChatTurn,
    setWizardIsLoadingModels,
  } = ctx;

  const handleLoginWizard = useCallback(async (value: string, step: number, data: Record<string, string>) => {
    const now = Date.now();

    // Shared create-profile finalizer, entered from step 5 (API-key providers)
    // or directly from step 3 (OAuth providers such as ChatGPT, which never
    // show an API-key prompt). For OAuth types the browser login runs here
    // and the saved profile intentionally stores an empty key.
    const finalizeProvider = async (apiKeyValue: string, finalizeData: Record<string, string>): Promise<void> => {
      const provider = finalizeData.provider;
      const profileName = finalizeData.name;
      const baseUrl = finalizeData.baseUrl;
      let apiKey = apiKeyValue;

      if (providerUsesOAuthLogin(provider)) {
        const oauthLabel = oauthProviderLabel(provider);
        try {
          addLine({
            type: "system",
            content: `Opening your browser for ${oauthLabel} login...`,
            timestamp: now,
          });
          // Loading step (20) with animated spinner while the browser
          // sign-in is pending; the authorize URL appears once known.
          setActiveWizard({
            type: "login",
            step: 20,
            data: { provider, name: profileName },
          });
          const onAuthorizeUrl = (url: URL) => {
            setActiveWizard({
              type: "login",
              step: 20,
              data: { provider, name: profileName, authUrl: url.toString() },
            });
          };
          if (provider === "antigravity") {
            await loginWithAntigravity({ onAuthorizeUrl });
          } else {
            await loginWithChatGPT({ onAuthorizeUrl });
          }
          apiKey = "";
        } catch (err: any) {
          addLine({
            type: "error",
            content: `${oauthLabel} login failed: ${err.message}`,
            timestamp: now,
          });
          // Back to the profile-name step so Enter retries the OAuth login.
          setActiveWizard({
            type: "login",
            step: 3,
            data: { provider },
          });
          setWizardOptions([]);
          setWizardSelectedIndex(0);
          setInput("");
          return;
        }
      }

      // ollama / lmstudio usually run without auth; allow empty apiKey.
      // Cloud providers require a key (or Azure's resource endpoint API key).
      const isLocal = provider === "ollama" || provider === "lmstudio" || providerUsesOAuthLogin(provider);
      if (!isLocal && !apiKey.trim()) {
        addLine({
          type: "error",
          content: `API key is required for ${provider}. Please paste your key.`,
          timestamp: now,
        });
        return;
      }

      const providerId = profileName.toLowerCase().replace(/[^a-z0-9_-]/g, "");

      try {
        // Save provider to JSON (model-config.json) — NOT to .env
        addProvider({
          id: providerId,
          name: profileName,
          provider: provider === "custom-anthropic" ? "anthropic" : provider,
          apiKey: apiKey,
          baseUrl: baseUrl || (PROVIDER_DEFAULT_BASE_URLS[provider as keyof typeof PROVIDER_DEFAULT_BASE_URLS] ?? undefined),
        });

        // Set this provider as active in preset JSON
        switchActiveProvider(providerId);

        // Invalidate stale tool-call-support probe cache so next run re-probes the new endpoint
        try {
          const { clearToolCallSupportCache } = await import("../../utils/promptBasedToolCalling.js");
          clearToolCallSupportCache();
        } catch {}

        const providerDefaultBase = PROVIDER_DEFAULT_BASE_URLS[provider as keyof typeof PROVIDER_DEFAULT_BASE_URLS] || "";
        const effectiveBaseUrl = baseUrl || providerDefaultBase;
        const baseUrlInfo = baseUrl ? `\nBase URL: ${baseUrl}` : (providerDefaultBase ? `\nBase URL: ${providerDefaultBase}` : "");

        addLine({
          type: "system",
          content: `Successfully configured provider profile: ${profileName} (${provider})${baseUrlInfo}\nSaved to model-config.json`,
          timestamp: now,
        });        // Transition to connection test confirmation (step 7)
        setActiveWizard({
          type: "login",
          step: 7,
          data: {
            providerId,
            providerName: profileName,
            providerType: provider,
            providerApiKey: apiKey,
            providerBaseUrl: effectiveBaseUrl,
            fromList: "false",
          },
        });
        setWizardOptions(["1. Yes, Test Connection", "2. No (Cancel Setup)"]);
        setWizardSelectedIndex(0);
        setInput("");
      } catch (err: any) {
        addLine({
          type: "error",
          content: `Failed to save credentials: ${err.message}`,
          timestamp: now,
        });
        setActiveWizard(null);
        setWizardOptions([]);
        setWizardSelectedIndex(0);
      }
    };

    try {
      if (step === 1) {
      const choice = value.toLowerCase();
      if (choice.includes("create") || choice === "2") {
        setActiveWizard({
          type: "login",
          step: 2,
          data: {},
        });
        setWizardOptions([...PROVIDER_TEMPLATE_LABELS]);
        setWizardSelectedIndex(0);
      } else if (choice.includes("delete") || choice.includes("remove") || choice === "3") {
        const list = getConfiguredProviders();
        if (list.length > 0) {
          setActiveWizard({ type: "login", step: 14, data: {} });
          setWizardOptions(list.map(
            (p, i) => `${i + 1}. ${p.name} [${p.type || "unknown"}]${p.baseUrl ? ` (${p.baseUrl})` : ""}`
          ));
          setWizardSelectedIndex(0);
        } else {
          addLine({
            type: "system",
            content: `No providers configured yet.`,
            timestamp: now,
          });
          setActiveWizard(null);
          setWizardOptions([]);
          setWizardSelectedIndex(0);
        }
      } else if (choice.includes("edit") || choice === "4") {
        const list = getConfiguredProviders();
        if (list.length > 0) {
          setActiveWizard({ type: "login", step: 17, data: {} });
          setWizardOptions(list.map(
            (p, i) => `${i + 1}. ${p.name} [${p.type || "unknown"}]${p.baseUrl ? ` (${p.baseUrl})` : ""}`
          ));
          setWizardSelectedIndex(0);
        } else {
          addLine({
            type: "system",
            content: `No providers configured yet.`,
            timestamp: now,
          });
          setActiveWizard(null);
          setWizardOptions([]);
          setWizardSelectedIndex(0);
        }
      } else {
        const list = getConfiguredProviders();
        if (list.length > 0) {
          setActiveWizard({ type: "login", step: 6, data: {} });
          setWizardOptions(list.map(
            (p, i) => `${i + 1}. ${p.name} [${p.type || "unknown"}]${p.baseUrl ? ` (${p.baseUrl})` : ""}`
          ));
          setWizardSelectedIndex(0);
        } else {
          addLine({
            type: "system",
            content: `No providers configured yet.`,
            timestamp: now,
          });
          setActiveWizard(null);
          setWizardOptions([]);
          setWizardSelectedIndex(0);
        }
      }
    } else if (step === 2) {
      const provider = resolveProviderType(value);
      if (!provider) {
        addLine({
          type: "error",
          content: "Invalid choice. Please select a valid provider number.",
          timestamp: now,
        });
        return;
      }

      addLine({
        type: "system",
        content: `Selected provider type: ${provider}`,
        timestamp: now,
      });

      setActiveWizard({
        type: "login",
        step: 3,
        data: { provider },
      });
      setWizardOptions([]);
      setWizardSelectedIndex(0);
      setInput("");
    } else if (step === 3) {
      const provider = data.provider;
      const nameInput = value.trim().replace(/[^a-zA-Z0-9_-]/g, "");
      const profileName = nameInput || provider;

      // Step 4 collects baseUrl for providers that need user input:
      //   - custom / custom-anthropic: always
      //   - ollama / lmstudio: localhost default but user-overridable
      //   - azure: deployment URL differs per resource
      const needsBaseUrlStep =
        provider === "custom" ||
        provider === "custom-anthropic" ||
        provider === "ollama" ||
        provider === "lmstudio" ||
        provider === "azure";

      if (needsBaseUrlStep) {
        addLine({
          type: "system",
          content: `Config Name: ${profileName}`,
          timestamp: now,
        });
        setActiveWizard({
          type: "login",
          step: 4,
          data: { provider, name: profileName },
        });
        setInput("");
      } else if (providerUsesOAuthLogin(provider)) {
        // ChatGPT authenticates via browser OAuth — skip the API-key step (5)
        // entirely and finalize the profile right after the OAuth login.
        addLine({
          type: "system",
          content: `Config Name: ${profileName}`,
          timestamp: now,
        });
        await finalizeProvider("", { provider, name: profileName });
      } else {
        addLine({
          type: "system",
          content: `Config Name: ${profileName}`,
          timestamp: now,
        });
        setActiveWizard({
          type: "login",
          step: 5,
          data: { provider, name: profileName },
        });
        setInput("");
      }
    } else if (step === 4) {
      const provider = data.provider;
      const profileName = data.name;
      const baseUrl = value.trim();

      // ollama / lmstudio have a sensible localhost default; the user can
      // override if their server runs on a different host/port.
      // Azure has no useful default — require an explicit URL.
      const effectiveBaseUrl =
        baseUrl ||
        (provider === "ollama" || provider === "lmstudio" || provider === "chatgpt"
          ? PROVIDER_DEFAULT_BASE_URLS[provider] || ""
          : "");
      if (!effectiveBaseUrl) {
        addLine({
          type: "error",
          content: `Base URL is required for ${provider}. Please enter the full endpoint URL.`,
          timestamp: now,
        });
        return;
      }

      addLine({
        type: "system",
        content: `Entered Base URL: ${effectiveBaseUrl}`,
        timestamp: now,
      });
      setActiveWizard({
        type: "login",
        step: 5,
        data: { provider, name: profileName, baseUrl: effectiveBaseUrl },
      });
      setInput("");
    } else if (step === 5) {
      await finalizeProvider(value, data);
    } else if (step === 10) {
      const choice = value.toLowerCase();
      if (choice.includes("ask ai") || choice.startsWith("6")) {
        addLine({
          type: "system",
          content: `Selected AI-Assisted Initialization.\nStep 13: Briefly describe what you want to build (e.g. "A simple markdown parser command line tool in TypeScript"):`,
          timestamp: now,
        });
        setActiveWizard({
          type: "login",
          step: 13,
          data: data,
        });
      } else {
        let stack = "TypeScript";
        if (choice.includes("javascript")) stack = "JavaScript";
        else if (choice.includes("python")) stack = "Python";
        else if (choice.includes("rust")) stack = "Rust";
        else if (choice.includes("go")) stack = "Go";

        addLine({
          type: "system",
          content: `Selected Stack: ${stack}\nStep 11: Enter Project Name (or press Enter for default "${path.basename(process.cwd())}"):`,
          timestamp: now,
        });
        setActiveWizard({
          type: "login",
          step: 11,
          data: { ...data, stack },
        });
      }
      setWizardOptions([]);
      setWizardSelectedIndex(0);
      setInput("");
    } else if (step === 11) {
      const projectName = value.trim() || path.basename(process.cwd());
      addLine({
        type: "system",
        content: `Project Name: ${projectName}\nStep 12: Enter a short Project Description:`,
        timestamp: now,
      });
      setActiveWizard({
        type: "login",
        step: 12,
        data: { ...data, projectName },
      });
      setInput("");
    } else if (step === 12) {
      const projectDesc = value.trim() || "A software project.";
      const projectName = data.projectName;
      const projectTech = data.stack;
      const cwd = process.cwd();

      try {
        // Write agents.md
        const agentsPath = path.resolve(cwd, "agents.md");
        const defaultContent = [
          `# Project Specifications (agents.md)`,
          ``,
          `This file contains key information about the project for AI agents to study and align with.`,
          ``,
          `## Project Overview`,
          `- **Name**: ${projectName}`,
          `- **Description**: ${projectDesc}`,
          `- **Technology Stack**: ${projectTech}`,
          ``,
          `## Coding Guidelines`,
          `- On Windows, statement separator for terminal commands is ';' instead of '&&'.`,
          `- Always verify compilation and run tests before committing.`,
          ``,
        ].join("\n");

        await fs.writeFile(agentsPath, defaultContent, "utf-8");
        addLine({ type: "system", content: `📄 Generated agents.md (created: ${projectName}, ${projectTech})`, timestamp: Date.now() });

        // Run audit/git setup summary
        const gitStatusLabel = data.gitStatus === "ACTIVE" ? "✓ ACTIVE" : data.gitStatus === "INITIALIZED" ? "✓ INITIALIZED (new)" : `✗ ${data.gitStatus}`;
        const modelName = getEffectiveMasterModel("auto") || getDefaultModel();
        const limit = getContextWindowLimit(modelName);
        const { allTools } = await import("../../core/tools/index.js");

        const auditLines = [
          "┌───[ ⚙️ SYSTEM AUDIT & AGENT INITIALIZATION ]",
          "│ ",
          "│ [HOST INFO]",
          `│ 🖥️ OS Platform   : ${process.platform}`,
          `│ 📦 Node Version   : ${process.version}`,
          `│ 📂 Workspace      : ${cwd}`,
          "│ ",
          "│ [VERSION CONTROL]",
          `│ 🔀 Git Status     : ${gitStatusLabel}`,
          ...(data.gitBranch ? [`│ 🌿 Branch         : ${data.gitBranch}`] : []),
          ...(data.gitSha ? [`│ 📌 HEAD           : ${data.gitSha}`] : []),
          "│ ",
          "│ [COGNITIVE CORE]",
          getActiveConfigAudit(),
          `│ ✦ Streaming       : ${getSettings().disableStreaming ? "DISABLED" : "ENABLED"}`,
          "│ ",
          "│ [PROJECT METADATA]",
          `│ 📄 Registry File  : CREATED (${agentsPath})`,
          `│ 📂 Project Name   : ${projectName}`,
          `│ 🛠️ Tech Stack      : ${projectTech}`,
          "│ ",
          "│ [SYSTEM TOOLS]",
          `│ 🛠️ Loaded Tools (${allTools.length}): ${allTools.map(t => t.name).join(", ")}`,
          "│ ",
          "└──────────────────────────────────────────────"
        ];
        addLine({ type: "system", content: auditLines.join("\n"), timestamp: Date.now() });
      } catch (err: any) {
        addLine({ type: "error", content: `Failed to complete project initialization: ${err.message}`, timestamp: Date.now() });
      }

      setActiveWizard(null);
      setWizardOptions([]);
      setWizardSelectedIndex(0);
    } else if (step === 13) {
      const goal = value.trim();
      if (!goal) {
        addLine({ type: "error", content: "AI prompt cannot be empty. Initialization cancelled.", timestamp: now });
        setActiveWizard(null);
        return;
      }

      addLine({ type: "system", content: "🤖 Consulting AI to formulate project structure...", timestamp: now });
      setIsProcessing(true);

      try {
        if (!agentRef.current) {
          throw new Error("AI Core is not initialized yet.");
        }

        const prompt = `You are a software architect. Build a specifications file named 'agents.md' for this new project based on the user's goal: "${goal}".
Generate ONLY a raw markdown document that maps precisely to this structure:

# Project Specifications (agents.md)

## Project Overview
- **Name**: [a suitable name for the project]
- **Description**: [one-sentence clear description]
- **Technology Stack**: [a list of key libraries and language, e.g. TypeScript, React, Vite]

## Coding Guidelines
- On Windows, statement separator for terminal commands is ';' instead of '&&'.
- Always verify compilation and run tests before committing.
[Add 2-3 specific custom guidelines for the target stack if helpful]`;

        // Make direct completion request to active provider/model
        const { generateText } = await import("ai");
        const { rateLimiter, concurrencyLimiter } = await import("../../core/rateLimiter.js");
        const modelConfig = (agentRef.current as any).getModel();
        
        let concurrencyAcquired = false;
        let response;
        try {
          if (getSettings().concurrencyLimit === 1) {
            await concurrencyLimiter.acquire();
            concurrencyAcquired = true;
          }
          await rateLimiter.acquire(1);
          response = await generateText({
            model: modelConfig,
            prompt: prompt,
          });
        } finally {
          if (concurrencyAcquired) {
            concurrencyLimiter.release();
          }
        }

        const content = response.text || "";
        const cwd = process.cwd();
        const agentsPath = path.resolve(cwd, "agents.md");
        await fs.writeFile(agentsPath, content, "utf-8");
        addLine({ type: "system", content: `📄 Generated agents.md successfully!`, timestamp: Date.now() });

        // Extract project details dynamically from AI generated content
        let projectName = path.basename(cwd);
        let projectTech = "Unknown";
        const nameMatch = content.match(/-\s*\*\*Name\*\*:\s*(.*)/i);
        if (nameMatch) projectName = nameMatch[1].trim();
        const techMatch = content.match(/-\s*\*\*Technology Stack\*\*:\s*(.*)/i);
        if (techMatch) projectTech = techMatch[1].trim();

        const gitStatusLabel = data.gitStatus === "ACTIVE" ? "✓ ACTIVE" : data.gitStatus === "INITIALIZED" ? "✓ INITIALIZED (new)" : `✗ ${data.gitStatus}`;
        const modelName = getEffectiveMasterModel("auto") || getDefaultModel();
        const limit = getContextWindowLimit(modelName);
        const { allTools } = await import("../../core/tools/index.js");

        const auditLines = [
          "┌───[ ⚙️ SYSTEM AUDIT & AGENT INITIALIZATION ]",
          "│ ",
          "│ [HOST INFO]",
          `│ 🖥️ OS Platform   : ${process.platform}`,
          `│ 📦 Node Version   : ${process.version}`,
          `│ 📂 Workspace      : ${cwd}`,
          "│ ",
          "│ [VERSION CONTROL]",
          `│ 🔀 Git Status     : ${gitStatusLabel}`,
          ...(data.gitBranch ? [`│ 🌿 Branch         : ${data.gitBranch}`] : []),
          ...(data.gitSha ? [`│ 📌 HEAD           : ${data.gitSha}`] : []),
          "│ ",
          "│ [COGNITIVE CORE]",
          getActiveConfigAudit(),
          `│ ✦ Streaming       : ${getSettings().disableStreaming ? "DISABLED" : "ENABLED"}`,
          "│ ",
          "│ [PROJECT METADATA]",
          `│ 📄 Registry File  : CREATED (${agentsPath})`,
          `│ 📂 Project Name   : ${projectName}`,
          `│ 🛠️ Tech Stack      : ${projectTech}`,
          "│ ",
          "│ [SYSTEM TOOLS]",
          `│ 🛠️ Loaded Tools (${allTools.length}): ${allTools.map(t => t.name).join(", ")}`,
          "│ ",
          "└──────────────────────────────────────────────"
        ];
        addLine({ type: "system", content: auditLines.join("\n"), timestamp: Date.now() });

      } catch (aiErr: any) {
        addLine({ type: "error", content: `AI code completion request failed: ${aiErr.message}. Falling back to default project structure.`, timestamp: Date.now() });
        
        // Fallback content write
        const cwd = process.cwd();
        const agentsPath = path.resolve(cwd, "agents.md");
        const fallbackContent = [
          `# Project Specifications (agents.md)`,
          ``,
          `## Project Overview`,
          `- **Name**: ${path.basename(cwd)}`,
          `- **Description**: A new software project.`,
          `- **Technology Stack**: Custom Stack`,
          ``,
          `## Coding Guidelines`,
          `- On Windows, statement separator for terminal commands is ';' instead of '&&'.`,
          `- Always verify compilation and run tests before committing.`,
        ].join("\n");
        await fs.writeFile(agentsPath, fallbackContent, "utf-8");
      } finally {
        setIsProcessing(false);
      }

      setActiveWizard(null);
      setWizardOptions([]);
      setWizardSelectedIndex(0);
    } else if (step === 6) {
      // Step 6: Select provider from list (from /login → List)
      const providers = getConfiguredProviders();
      const idx = parseInt(value, 10) - 1;
      const selectedProvider = providers[idx];
      if (!selectedProvider) {
        addLine({ type: "error", content: "Invalid provider selection.", timestamp: now });
        setActiveWizard(null);
        setWizardOptions([]);
        setWizardSelectedIndex(0);
        return;
      }
      addLine({
        type: "system",
        content: `Provider selected: ${selectedProvider.name} [${selectedProvider.type}]`,
        timestamp: now,
      });
      // Activate the selected provider in ALL preset tiers (both modes)
      try {
        switchActiveProvider(selectedProvider.id);
      } catch (switchErr: any) {
        addLine({
          type: "error",
          content: `Failed to switch active provider: ${switchErr?.message || String(switchErr)}`,
          timestamp: now,
        });
      }
      const selBaseUrl = selectedProvider.baseUrl || "";
      const selApiKey = selectedProvider.apiKey || "";
      const selType = selectedProvider.type || "";
      setActiveWizard({
        type: "login",
        step: 7,
        data: {
          providerId: selectedProvider.id,
          providerName: selectedProvider.name,
          providerType: selType,
          providerApiKey: selApiKey,
          providerBaseUrl: selBaseUrl,
          fromList: "true",
        },
      });
      setWizardOptions(["1. Yes, Test Connection", "2. No (Cancel Setup)"]);
      setWizardSelectedIndex(0);
    } else if (step === 7) {
      // Step 7: Confirm connection test
      const choice = value.toLowerCase();
      const cancelSetup = choice.includes("tidak") || choice.includes("no") || choice === "2" || choice.startsWith("2.");
      
      const pId = data.providerId || "";
      const pName = data.providerName || "";
      const pType = data.providerType || "";
      const pApiKey = data.providerApiKey || "";
      const pBaseUrl = data.providerBaseUrl || "";

      if (cancelSetup) {
        addLine({ type: "system", content: "Provider setup cancelled.", timestamp: now });
        setActiveWizard(null);
        setWizardOptions([]);
        setWizardSelectedIndex(0);
        return;
      }

      // Perform connection test
      addLine({ type: "system", content: `🔄 Testing connection to ${pName}...`, timestamp: now });
      setWizardIsLoadingModels(true);
      let testPassed = false;
      let fetchedModelsList: string[] = [];

      try {
        if (pType === "custom" || pType === "custom-anthropic") {
          // Custom providers: test via models endpoint compatibility
          const endpointCheck = await checkEndpointCompatibility(pBaseUrl, pApiKey);
          if (endpointCheck.ok) {
            testPassed = true;
            fetchedModelsList = endpointCheck.models;
            addLine({
              type: "system",
              content: `✅ Connection successful! Fetched ${fetchedModelsList.length} models from custom endpoint.`,
              timestamp: Date.now(),
            });
          } else {
            addLine({
              type: "error",
              content: `❌ Connection check failed: ${endpointCheck.message || "Unknown endpoint issue"}`,
              timestamp: Date.now(),
            });
          }
        } else {
          // Standard providers: test via dummy message
          const { generateText } = await import("ai");
          let testModelName = resolveTestModel(pType, pBaseUrl);
          if (providerUsesOAuthLogin(pType)) {
            // OAuth accounts reject static slugs (e.g. gpt-5-codex): test
            // with the first model from the account's live catalog and
            // reuse that list for the model picker below.
            const liveModels = await fetchModelsForProvider(pType, pApiKey, pBaseUrl).catch(() => [] as string[]);
            if (liveModels.length > 0) {
              fetchedModelsList = liveModels;
              testModelName = pickOAuthTestModel(pType, liveModels, pBaseUrl);
            }
          }
          const testModel = getModelInstanceForString(testModelName);
          const result = await generateText({
            model: testModel,
            prompt: 'Reply with exactly one word: "OK"',
            // OAuth thinking backends spend budget on thought tokens first;
            // 10 can come back empty even on a healthy connection.
            maxTokens: providerUsesOAuthLogin(pType) ? 64 : 10,
          });
          if (result.text.trim()) {
            testPassed = true;
            addLine({
              type: "system",
              content: `✅ Connection successful! Response: "${result.text.trim()}"`,
              timestamp: Date.now(),
            });
          }
        }
      } catch (err: any) {
        addLine({
          type: "error",
          content: `❌ Connection failed: ${err.message || String(err)}`,
          timestamp: Date.now(),
        });
        if (
          providerUsesOAuthLogin(pType) &&
          /401|invalid authentication|UNAUTHENTICATED|not logged in/i.test(err.message || String(err))
        ) {
          addLine({
            type: "system",
            content: `${oauthProviderLabel(pType)} session is no longer valid. Press Esc, then choose Create / Log in → ${oauthProviderLabel(pType)} (OAuth) to sign in again.`,
            timestamp: Date.now(),
          });
        }
      }

      // Load model options and proceed to step 8
      let directFetched: string[] = [];
      if (fetchedModelsList.length === 0) {
        try {
          directFetched = await fetchModelsForProvider(pType, pApiKey, pBaseUrl);
        } catch (fetchErr: any) {
          addLine({
            type: "system",
            content: `⚠️ Could not fetch live model list from ${pName} (${fetchErr?.message || String(fetchErr)}). Using fallback models.`,
            timestamp: Date.now(),
          });
        }
      }

      try {
        await fetchAndCacheModels();
      } catch {}

      let models: string[];
      if (fetchedModelsList.length > 0) {
        models = fetchedModelsList;
      } else if (directFetched.length > 0) {
        models = directFetched;
      } else if (pType === "custom" || pType === "custom-anthropic" || pBaseUrl) {
        addLine({
          type: "system",
          content: `⚠️ Could not fetch model list from ${pName} endpoint (${pBaseUrl || "custom"}). Please enter your model ID manually below.`,
          timestamp: Date.now(),
        });
        models = getFallbackModels("custom");
      } else {
        models = getModelOptions(pType, getCachedModelIds());
      }

      setWizardIsLoadingModels(false);
      setActiveWizard({ type: "login", step: 8, data });
      setWizardOptions([...models, "+ Custom Model (Input manually)", "❌ Cancel Setup"]);
      setWizardSelectedIndex(0);
    } else if (step === 8) {
      // Step 8: User selects model
      const selectedModel = value.trim();
      if (selectedModel === "❌ Cancel Setup" || selectedModel.toLowerCase() === "cancel" || selectedModel === "/cancel") {
        addLine({
          type: "system",
          content: "Login setup cancelled.",
          timestamp: now,
        });
        setActiveWizard(null);
        setWizardOptions([]);
        setWizardSelectedIndex(0);
        setInput("");
        return;
      }
      if (selectedModel === "+ Custom Model (Input manually)") {
        setActiveWizard({
          type: "login",
          step: 16,
          data: { ...data },
        });
        setWizardOptions([]);
        setWizardSelectedIndex(0);
        setInput("");
        addLine({
          type: "system",
          content: "Please enter the custom model ID manually (e.g., meta-llama/llama-3-70b-instruct):",
          timestamp: now,
        });
        return;
      }
      addLine({
        type: "system",
        content: `Model selected: ${selectedModel}\nNow type a test message to verify the connection works (e.g. "hi"), or type /skip to finish setup.`,
        timestamp: now,
      });
      setActiveWizard({
        type: "login",
        step: 9,
        data: { ...data, selectedModel },
      });
      setWizardOptions([]);
      setWizardSelectedIndex(0);
      setInput("");
    } else if (step === 16) {
      // Step 16: User inputs custom model name manually
      const selectedModel = value.trim();
      if (!selectedModel) {
        addLine({
          type: "error",
          content: "Model ID cannot be empty. Please enter a valid model ID:",
          timestamp: now,
        });
        return;
      }
      addLine({
        type: "system",
        content: `Custom model selected: ${selectedModel}\nNow type a test message to verify the connection works (e.g. "hi"), or type /skip to finish setup.`,
        timestamp: now,
      });
      setActiveWizard({
        type: "login",
        step: 9,
        data: { ...data, selectedModel },
      });
      setWizardOptions([]);
      setWizardSelectedIndex(0);
      setInput("");
    } else if (step === 9) {
      // Step 9: Send the test message as a real session turn so it uses the same
      // engine, streaming, tools, token accounting and SQLite transcript as
      // every later chat message.
      const message = value.trim();
      const providerProfileId = data.providerId || data.providerProfileId || "";
      if (!message || message === "/skip") {
        // Skipping the test still finishes setup: persist the selected model so
        // the next real turn (and the Rust Core, which reads the preset) uses it.
        const selectedModel = data.selectedModel || "";
        if (selectedModel) {
          setAllTierModels("single", selectedModel, providerProfileId || undefined);
          setContextLimit(getContextWindowLimit(selectedModel));
          setActiveModel(getEffectiveMasterModel("single") || selectedModel);
          addLine({ type: "system", content: `Setup complete. Active model: ${selectedModel}`, timestamp: now });
        }
        setActiveWizard(null);
        setWizardOptions([]);
        setWizardSelectedIndex(0);
        return;
      }
      const selectedModel = data.selectedModel || "";
      if (!selectedModel) {
        addLine({ type: "error", content: "No model selected. Please go back and select a model.", timestamp: now });
        setActiveWizard(null);
        setWizardOptions([]);
        setWizardSelectedIndex(0);
        return;
      }

      if (!agentRef.current) {
        addLine({
          type: "system",
          content: "AI Core is still starting. Wait a moment, then press Enter again to send the test message.",
          timestamp: now,
        });
        return;
      }
      if (agentRef.current.isAgentRunning()) {
        addLine({
          type: "system",
          content: "A turn is already running. Wait for it to finish, then press Enter again to send the test message.",
          timestamp: now,
        });
        return;
      }

      // Snapshot the current selection so a failed test does not silently
      // replace a working model with a broken one.
      let previousRole: { model?: string; providerProfileId?: string } | undefined;
      let previousEffective = "";
      try {
        const preset = getActivePreset<any>("single");
        const role = preset?.models?.superagent;
        previousRole = role
          ? { model: role.model, providerProfileId: role.providerProfileId }
          : undefined;
        previousEffective = getEffectiveMasterModel("single") || "";
      } catch {}

      let outcome: { ok: boolean; error?: string };
      try {
        // The turn must use the model under test, so apply the selection first.
        setAllTierModels("single", selectedModel, providerProfileId || undefined);
        setContextLimit(getContextWindowLimit(selectedModel));
        setActiveModel(getEffectiveMasterModel("single") || selectedModel);
        // Close the setup dialog before the turn so the streamed reply, tools
        // and permission prompts are visible in the normal transcript view.
        setActiveWizard(null);
        setWizardOptions([]);
        setWizardSelectedIndex(0);
        outcome = await runChatTurn(message, `❯ [Test to ${selectedModel}]: ${message}`);
      } catch (err: any) {
        outcome = { ok: false, error: err?.message || String(err) };
      }

      if (!outcome.ok) {
        if (previousRole?.model) {
          try {
            setAllTierModels("single", previousRole.model, previousRole.providerProfileId);
            setContextLimit(getContextWindowLimit(previousEffective));
            setActiveModel(getEffectiveMasterModel("single") || previousEffective);
          } catch {}
        }
        const errorMessage = outcome.error || "unknown error";
        const hints: string[] = [];
        const baseUrl = data.providerBaseUrl || "";
        const isOAuthBackend = providerUsesOAuthLogin(data.providerType)
          || /chatgpt\.com|cloudcode-pa\.googleapis\.com/i.test(baseUrl);
        if (!isOAuthBackend && baseUrl && /Invalid JSON response/i.test(errorMessage)) {
          hints.push(`Endpoint ${baseUrl} did not return valid OpenAI-compatible JSON.`);
          hints.push(`Common causes: HTML error page, plain text error, SSE stream, empty body, or incompatible API schema.`);
        }
        addLine({
          type: "system",
          content: `Test message failed: ${errorMessage}${previousRole?.model ? " — previous model restored." : ""}${hints.length ? `\n${hints.join("\n")}` : ""}`,
          timestamp: Date.now(),
        });
      }

      setActiveWizard(null);
      setWizardOptions([]);
      setWizardSelectedIndex(0);
    } else if (step === 14) {
      handleDeleteProviderStep14(value, ctx, now);
    } else if (step === 15) {
      handleDeleteProviderStep15(value, data, ctx, now);
    } else if (step === 17) {
      handleEditProviderStep17(value, ctx, now);
    } else if (step === 18) {
      handleEditProviderStep18(value, data, ctx, now);
    } else if (step === 19) {
      await handleEditProviderStep19(value, data, ctx, now);
    }
  } catch (fatalErr: any) {
    addLine({
      type: "error",
      content: `Login wizard error: ${fatalErr?.message || String(fatalErr)}`,
      timestamp: now,
    });
    setActiveWizard(null);
    setWizardOptions([]);
    setWizardSelectedIndex(0);
    setWizardIsLoadingModels(false);
    setIsProcessing(false);
  }
}, [
    setActiveWizard,
    setWizardOptions,
    setWizardSelectedIndex,
    addLine,
    setInput,
    setIsProcessing,
    setContextLimit,
    setActiveModel,
    agentRef,
    setWizardIsLoadingModels,
  ]);

  return handleLoginWizard;
}
