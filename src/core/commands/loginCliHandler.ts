import {
  getConfiguredProviders,
  switchActiveProvider,
  addProvider,
  getProviders,
  removeProvider,
  closeHistoryDb,
  setAllTierModels
} from "../config.js";
import { CHATGPT_BASE_URL, fetchChatGPTModels, loginWithChatGPT } from "../chatgptAuth.js";
import { ANTIGRAVITY_BASE_URL, fetchAntigravityModels, loginWithAntigravity } from "../antigravityAuth.js";
import { pickChatGPTTestModel, pickOAuthTestModel } from "../loginWizardLogic.js";

const TERMINAL_SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

/**
 * Animated braille spinner on stdout (same frames as the TUI WizardSpinner).
 * Each tick rewrites the current line (CR + clear-line), so it works in a
 * plain terminal. stop() clears the line and halts updates; safe to repeat.
 */
export function createTerminalSpinner(text: string): { stop: () => void } {
  let frame = 0;
  let stopped = false;
  const render = () => {
    process.stdout.write(`\r\x1b[K${TERMINAL_SPINNER_FRAMES[frame]} ${text}`);
  };
  render();
  const timer = setInterval(() => {
    frame = (frame + 1) % TERMINAL_SPINNER_FRAMES.length;
    render();
  }, 80);
  return {
    stop: () => {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
      process.stdout.write("\r\x1b[K");
    },
  };
}

async function runChatGPTLoginCli(): Promise<never> {
  let spinner = createTerminalSpinner("Opening your browser for ChatGPT login...");
  try {
    await loginWithChatGPT({
      onAuthorizeUrl: (url) => {
        spinner.stop();
        console.log(`\nIf your browser did not open, complete the ChatGPT login here:\n${url.toString()}`);
        spinner = createTerminalSpinner("Waiting for ChatGPT login in your browser...");
      },
    });
    spinner.stop();
    addProvider({
      id: "chatgpt",
      name: "ChatGPT",
      provider: "chatgpt",
      apiKey: "",
      baseUrl: CHATGPT_BASE_URL,
    });
    switchActiveProvider("chatgpt");
    const liveModels = await fetchChatGPTModels().catch(() => [] as string[]);
    try { setAllTierModels("single", pickChatGPTTestModel(liveModels), "chatgpt"); } catch {}
    console.log("✅ ChatGPT login successful. Provider 'chatgpt' configured and activated.");
    try { closeHistoryDb(); } catch {}
    process.exit(0);
  } catch (err: any) {
    spinner.stop();
    console.error(`❌ ChatGPT login failed: ${err.message}`);
    try { closeHistoryDb(); } catch {}
    process.exit(1);
  }
}

async function runAntigravityLoginCli(): Promise<never> {
  let spinner = createTerminalSpinner("Opening your browser for Antigravity login...");
  try {
    await loginWithAntigravity({
      onAuthorizeUrl: (url) => {
        spinner.stop();
        console.log(`\nIf your browser did not open, complete the Antigravity login here:\n${url.toString()}`);
        spinner = createTerminalSpinner("Waiting for Antigravity login in your browser...");
      },
    });
    spinner.stop();
    addProvider({
      id: "antigravity",
      name: "Antigravity",
      provider: "antigravity",
      apiKey: "",
      baseUrl: ANTIGRAVITY_BASE_URL,
    });
    switchActiveProvider("antigravity");
    const liveModels = await fetchAntigravityModels().catch(() => [] as string[]);
    try { setAllTierModels("single", pickOAuthTestModel("antigravity", liveModels), "antigravity"); } catch {}
    console.log("✅ Antigravity login successful. Provider 'antigravity' configured and activated.");
    try { closeHistoryDb(); } catch {}
    process.exit(0);
  } catch (err: any) {
    spinner.stop();
    console.error(`❌ Antigravity login failed: ${err.message}`);
    try { closeHistoryDb(); } catch {}
    process.exit(1);
  }
}

export function printLoginHelp(): void {
  console.log(`
Usage: superagent login <command> [options]

Commands:
  list, ls                                List configured provider profiles
  add <provider> <api_key> [base_url]     Add or update a provider profile
  add <api_key>                           Add with auto-detected provider
  add chatgpt                             Log in with ChatGPT via OAuth (opens browser)
  chatgpt                                 Alias for 'add chatgpt'
  add antigravity                         Log in with Antigravity via OAuth (opens browser)
  antigravity                             Alias for 'add antigravity'
  add custom <base_url> <api_key>         Add custom OpenAI/Anthropic endpoint
  use, switch <provider_id>               Switch active provider profile
  remove, rm <provider_id>                Remove a provider profile

Supported provider types:
  openrouter, openai, anthropic, gemini, custom, custom-anthropic, opencode,
  deepseek, xai, mistral, groq, azure, zai, kimi, cerebras, together,
  fireworks, ollama, lmstudio, tokenrouter, commandcode, zenmux, kilo

Examples:
  superagent login list
  superagent login add openrouter sk-or-v1-...
  superagent login add anthropic sk-ant-...
  superagent login add custom http://localhost:11434/v1 sk-ollama
  superagent login use openrouter
  superagent login remove old-profile
`);
}

export async function handleLoginCliCommand(args: string[]): Promise<void> {
  const subcommand = args[0]?.toLowerCase();

  if (!subcommand || subcommand === "help" || subcommand === "--help" || subcommand === "-h") {
    printLoginHelp();
    try { closeHistoryDb(); } catch {}
    process.exit(0);
  }

  if (subcommand === "list" || subcommand === "ls") {
    const providers = getConfiguredProviders();
    if (providers.length === 0) {
      console.log("No providers configured yet. Use 'superagent login add <provider> <api_key>' to configure one.");
      try { closeHistoryDb(); } catch {}
      process.exit(0);
    }

    console.log(`\n📋 Configured Providers (${providers.length} total):\n`);
    console.log(
      `${"ID".padEnd(20)} ${"Type".padEnd(16)} ${"Active".padEnd(8)} ${"API Key".padEnd(16)} ${"Base URL"}`
    );
    console.log("-".repeat(85));

    for (const p of providers) {
      const masked = p.apiKey
        ? (p.apiKey.length <= 8 ? "*".repeat(p.apiKey.length) : `${p.apiKey.slice(0, 4)}...${p.apiKey.slice(-4)}`)
        : "(none)";
      const activeMark = p.isActive ? "✓" : "";
      const baseStr = p.baseUrl || "-";
      console.log(
        `${p.id.padEnd(20)} ${(p.type || p.name).padEnd(16)} ${activeMark.padEnd(8)} ${masked.padEnd(16)} ${baseStr}`
      );
    }
    console.log("");
    try { closeHistoryDb(); } catch {}
    process.exit(0);
  }

  if (subcommand === "use" || subcommand === "switch") {
    const targetId = args[1]?.toLowerCase();
    if (!targetId) {
      console.error("Error: Please provide a provider ID. Usage: superagent login use <provider_id>");
      try { closeHistoryDb(); } catch {}
      process.exit(1);
    }

    const providers = getProviders();
    const target = providers.find(p => p.id.toLowerCase() === targetId);
    if (!target) {
      console.error(`Error: Provider "${targetId}" not found. Run 'superagent login list' to see configured providers.`);
      try { closeHistoryDb(); } catch {}
      process.exit(1);
    }

    try {
      switchActiveProvider(target.id);
      console.log(`✅ Switched active provider to: ${target.id} (${target.provider || target.name})`);
      try { closeHistoryDb(); } catch {}
      process.exit(0);
    } catch (err: any) {
      console.error(`❌ Failed to switch provider: ${err.message}`);
      try { closeHistoryDb(); } catch {}
      process.exit(1);
    }
  }

  if (subcommand === "remove" || subcommand === "rm" || subcommand === "delete") {
    const targetId = args[1]?.toLowerCase();
    if (!targetId) {
      console.error("Error: Please provide a provider ID. Usage: superagent login remove <provider_id>");
      try { closeHistoryDb(); } catch {}
      process.exit(1);
    }

    const providers = getProviders();
    const target = providers.find(p => p.id.toLowerCase() === targetId);
    if (!target) {
      console.error(`Error: Provider "${targetId}" not found.`);
      try { closeHistoryDb(); } catch {}
      process.exit(1);
    }

    try {
      removeProvider(target.id);
      console.log(`✅ Successfully removed provider profile: ${target.id}`);
      try { closeHistoryDb(); } catch {}
      process.exit(0);
    } catch (err: any) {
      console.error(`❌ Failed to remove provider: ${err.message}`);
      try { closeHistoryDb(); } catch {}
      process.exit(1);
    }
  }

  if (subcommand === "chatgpt") {
    await runChatGPTLoginCli();
  }

  if (subcommand === "antigravity") {
    await runAntigravityLoginCli();
  }

  if (subcommand === "add") {
    const subArgs = args.slice(1);
    if (subArgs.length === 0) {
      console.error("Error: 'superagent login add' requires arguments.");
      console.error("Usage: superagent login add <provider> <api_key> [base_url]");
      console.error("       superagent login add custom <base_url> <api_key>");
      console.error("       superagent login add <api_key>");
      try { closeHistoryDb(); } catch {}
      process.exit(1);
    }

    let provider = "";
    let apiKey = "";
    let baseUrl = "";

    if (subArgs[0].toLowerCase() === "chatgpt") {
      await runChatGPTLoginCli();
    }

    if (subArgs[0].toLowerCase() === "antigravity") {
      await runAntigravityLoginCli();
    }

    if (subArgs[0].toLowerCase() === "custom") {
      if (subArgs.length < 3) {
        console.error("Error: 'superagent login add custom' requires <base_url> and <api_key>");
        console.error("Usage: superagent login add custom <base_url> <api_key>");
        try { closeHistoryDb(); } catch {}
        process.exit(1);
      }
      provider = "custom";
      baseUrl = subArgs[1];
      apiKey = subArgs[2];
    } else if (subArgs.length >= 2) {
      provider = subArgs[0].toLowerCase();
      apiKey = subArgs[1];
      if (subArgs.length >= 3) {
        baseUrl = subArgs[2];
      }
    } else {
      apiKey = subArgs[0];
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

    const defaultBaseUrl = provider === "openrouter"
      ? "https://openrouter.ai/api/v1"
      : provider === "opencode"
      ? "https://opencode.ai/zen/v1"
      : provider === "kilo"
      ? "https://api.kilo.ai/api/gateway"
      : undefined;

    try {
      addProvider({
        id: profileId,
        name: provider,
        provider: provider,
        apiKey: apiKey,
        baseUrl: baseUrl || defaultBaseUrl,
      });

      switchActiveProvider(profileId);

      let defaultModel = "gpt-4o";
      if (provider === "openrouter") defaultModel = "google/gemini-2.5-flash";
      else if (provider === "anthropic") defaultModel = "claude-3-5-sonnet-20241022";
      else if (provider === "gemini") defaultModel = "gemini-2.5-flash";
      else if (provider === "opencode") defaultModel = "x-preview-f-free";
      else if (provider === "kilo") defaultModel = "openai/gpt-4o-mini";

      try {
        setAllTierModels("single", defaultModel, profileId);
      } catch {}

      const resolvedBase = baseUrl || defaultBaseUrl;
      const baseInfo = resolvedBase ? ` (Base URL: ${resolvedBase})` : "";
      console.log(`✅ Successfully configured and activated provider: ${profileId} (${provider})${baseInfo}`);
      try { closeHistoryDb(); } catch {}
      process.exit(0);
    } catch (err: any) {
      console.error(`❌ Failed to configure provider: ${err.message}`);
      try { closeHistoryDb(); } catch {}
      process.exit(1);
    }
  }

  console.error(`Unknown login subcommand: "${subcommand}".`);
  printLoginHelp();
  try { closeHistoryDb(); } catch {}
  process.exit(1);
}
