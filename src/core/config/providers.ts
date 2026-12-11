import { getProviders, loadModelConfig, getActivePreset, setActivePreset, mutateModelConfig, hasCurrentAgentContext, TierModelConfig, getSettings } from "./jsonConfig.js";
import { PROVIDER_TEMPLATE_LABELS } from "../loginWizardLogic.js";

export interface ConfiguredProvider {
  id: string;
  name: string;
  type: string;
  apiKey: string;
  baseUrl?: string;
  isActive: boolean;
  hasValidKey: boolean;
}

export function getConfiguredProviders(): ConfiguredProvider[] {
  const providers = getProviders();
  const config = loadModelConfig();

  const activePreset = getActivePreset<any>("single");
  const tierConfig = activePreset.models.superagent;
  const activeProfileId = tierConfig?.providerProfileId || "";

  // Return all user-configured providers, excluding unconfigured default placeholders
  // (e.g. default-anthropic with empty apiKey and empty baseUrl).
  // Profiles created by the user (even with empty keys, e.g. local endpoints) are preserved.
  const list = providers
    .filter((p) => !(p.id.startsWith("default-") && (!p.apiKey || p.apiKey.trim() === "") && (!p.baseUrl || p.baseUrl.trim() === "")))
    .map((p) => {
      const hasValidKey = !!(p.apiKey && p.apiKey.trim() !== "");
      return {
        id: p.id,
        name: p.name,
        type: p.provider,
        apiKey: p.apiKey,
        baseUrl: p.baseUrl,
        isActive: p.id === activeProfileId,
        hasValidKey,
      };
    });

  // Sort: usable providers first (valid key), active provider pinned to top,
  // then by insertion order. This keeps the wizard UI focused on working options.
  const insertionIndex = new Map(providers.map((p, i) => [p.id, i]));
  list.sort((a, b) => {
    if (a.isActive !== b.isActive) return a.isActive ? -1 : 1;
    const aUsable = a.hasValidKey || isProviderSelfContained(a);
    const bUsable = b.hasValidKey || isProviderSelfContained(b);
    if (aUsable !== bUsable) return aUsable ? -1 : 1;
    return (insertionIndex.get(a.id) ?? 0) - (insertionIndex.get(b.id) ?? 0);
  });

  return list;
}

/**
 * Determine if a provider is self-contained and does not strictly require an API key
 * (e.g. custom endpoints, Ollama, LM Studio, or local servers).
 */
export function isProviderSelfContained(profile?: { provider?: string; baseUrl?: string } | null): boolean {
  if (!profile) return false;
  const pType = (profile.provider || "").toLowerCase();
  if (pType === "custom" || pType === "ollama" || pType === "lmstudio" || pType === "chatgpt" || pType === "antigravity") return true;
  if (profile.baseUrl && (profile.baseUrl.includes("localhost") || profile.baseUrl.includes("127.0.0.1"))) return true;
  return false;
}

/**
 * Switch the active provider profile on all tiers of the active preset.
 * @param name Provider id or name to activate
 * @param options Optional; pass `{ persist: false }` for a session-only switch (no disk write)
 */
export function switchActiveProvider(name: string, options?: { persist?: boolean }): boolean {
  const config = loadModelConfig();
  const provider = config.providers.find(
    (p) => p.id === name || p.name.toLowerCase() === name.toLowerCase()
  );
  if (!provider) {
    console.warn(
      `[WARNING] switchActiveProvider: Provider "${name}" not found in providers array. ` +
      `Available: [${config.providers.map(p => p.id).join(", ")}]. ` +
      `The preset tiers may reference a non-existent provider. ` +
      `Run /login add to create this provider profile.`
    );
    return false;
  }

  const tierUpdate = { providerProfileId: provider.id };

  if (options?.persist === false || hasCurrentAgentContext()) {
    const preset = getActivePreset<any>("single");
    if (preset?.models) {
      if (preset.models.superagent) {
        preset.models.superagent = { ...preset.models.superagent, ...tierUpdate };
      }
      if (preset.models.subagentDefault) {
        preset.models.subagentDefault = { ...preset.models.subagentDefault, ...tierUpdate };
      }
      if (preset.models.subagentDetails) {
        for (const key of Object.keys(preset.models.subagentDetails)) {
          if (preset.models.subagentDetails[key]) {
            preset.models.subagentDetails[key] = { ...preset.models.subagentDetails[key], ...tierUpdate };
          }
        }
      }
      setActivePreset("single", preset);
    }
    return true;
  }

  // Reload latest config and patch providerProfileId fields inside the active preset.
  mutateModelConfig((freshConfig) => {
    const activeId = freshConfig.activePresetId?.single;
    const presetsList = freshConfig.presets?.single as any[] | undefined;
    const activePreset = presetsList?.find((p) => p.id === activeId) || presetsList?.[0];
    if (!activePreset?.models) return;

    if (activePreset.models.superagent) {
      activePreset.models.superagent = { ...activePreset.models.superagent, ...tierUpdate };
    }
    if (activePreset.models.subagentDefault) {
      activePreset.models.subagentDefault = { ...activePreset.models.subagentDefault, ...tierUpdate };
    }
    if (activePreset.models.subagentDetails) {
      for (const key of Object.keys(activePreset.models.subagentDetails)) {
        if (activePreset.models.subagentDetails[key]) {
          activePreset.models.subagentDetails[key] = { ...activePreset.models.subagentDetails[key], ...tierUpdate };
        }
      }
    }
  });
  return true;
}

export function getProviderOptionsList(list: ConfiguredProvider[]): string[] {
  const options = list.map(
    (p) =>
      `${p.name} (${p.type}${p.baseUrl ? ` - ${p.baseUrl}` : ""})${
        p.isActive ? " [Active]" : ""
      }`
  );
  return [...options, ...PROVIDER_TEMPLATE_LABELS, "< Back"];
}

/**
 * Get the active provider type name from JSON config.
 * Returns null when no provider with a valid API key is available.
 * Callers MUST handle the null case instead of receiving a silent "openai" fallback.
 */
export function getActiveProviderName(): string | null {
  const list = getConfiguredProviders();
  const isUsable = (p: ConfiguredProvider) => p.hasValidKey || isProviderSelfContained(p);
  // Prefer the explicitly-active provider IF it is usable (valid key or custom baseUrl).
  const active = list.find((p) => p.isActive && isUsable(p));
  if (active) return active.type;
  // Fall back to the first provider with a valid key or custom baseUrl.
  const firstUsable = list.find(isUsable);
  return firstUsable ? firstUsable.type : (list.find((p) => p.isActive)?.type ?? null);
}

/**
 * Resolve a raw model value to "provider:model" format.
 * Reads fallback from JSON config, not env var.
 */
export function getResolvedModelWithProvider(rawVal: string, isDefault: boolean, fallbackModel?: string): string {
  const defaultFromConfig = fallbackModel || getEffectiveMasterModel("auto") || "gpt-4o";
  const mStr = (rawVal || (isDefault ? defaultFromConfig : "")).trim();
  if (!mStr) return "(not set)";
  if (mStr.includes(":")) return mStr;
  const activeProvider = getActiveProviderName();
  if (!activeProvider) {
    return `${mStr} (no active provider with valid API key — run /login)`;
  }
  return `${activeProvider}:${mStr}`;
}

/**
 * Mask an API key for safe display over the HTTP API.
 * Produces a stable, detectable sentinel (e.g. "sk-abcd...wxyz") so clients
 * round-tripping config edits never overwrite real keys with masked values.
 */
export function maskApiKey(apiKey: string | null | undefined): string {
  if (!apiKey) return "";
  return apiKey.length > 8 ? `${apiKey.slice(0, 6)}...${apiKey.slice(-4)}` : "*".repeat(apiKey.length);
}

/**
 * Detect whether a value is an already-masked API key produced by maskApiKey().
 */
export function isMaskedApiKey(value: string | null | undefined): boolean {
  if (!value) return false;
  if (/^\*+$/.test(value)) return true;
  return /^[A-Za-z0-9_-]{1,6}\.\.\.[A-Za-z0-9_-]{4}$/.test(value) && value.includes("...");
}

/**
 * Format provider list for wizard profile picker (with masked API key + [Active]).
 */
export function formatProviderForPicker(list: ConfiguredProvider[]): string[] {
  return list.map((p) => {
    const apiKey = p.apiKey || "";
    const maskedKey = apiKey
      ? (apiKey.length > 8 ? `${apiKey.slice(0, 6)}...${apiKey.slice(-4)}` : "...")
      : "(no key)";
    const activeLabel = p.isActive ? " [Active]" : "";
    return `${p.name} (key: ${maskedKey})${activeLabel}`;
  });
}

/**
 * Format provider list for log display (with masked API key, base URL, [Active]).
 */
export function formatProviderForLog(list: ConfiguredProvider[]): string {
  return list
    .map((p) => {
      const masked = p.apiKey
        ? (p.apiKey.length <= 8 ? "*".repeat(p.apiKey.length) : `${p.apiKey.slice(0, 4)}...${p.apiKey.slice(-4)}`)
        : "None";
      const baseStr = p.baseUrl ? ` (Base URL: ${p.baseUrl})` : "";
      const activeLabel = p.isActive ? " [Active]" : "";
      return `  - ${p.name} [${p.type}] (API Key: ${masked})${baseStr}${activeLabel}`;
    })
    .join("\n");
}

// ─── Model Tier Helpers (JSON-only, no env var) ─────────────────────────────

/**
 * Execution mode selector retained for call-site backward compatibility with
 * the single-agent model utilities. The multi-agent mode was retired, so
 * "single" is the only supported value and "auto" resolves to it.
 */
type ModelMode = "single";

/**
 * Get the effective primary model name from JSON config.
 * Single-agent mode uses the superagent tier as its main model.
 * Falls back to "gpt-4o" if nothing is set.
 */
export function getEffectiveMasterModel(mode: ModelMode | "auto" = "auto"): string {
  const preset = getActivePreset<any>("single");
  return preset.models.superagent?.model || "gpt-4o";
}

/**
 * Get a specific tier's model configuration object from JSON config.
 * @param mode "single" | "auto" (kept for call-site compatibility; single only)
 * @param tier Tier name
 * @returns The TierModelConfig object, or undefined if not configured
 */
export function getTierModelConfig(mode: ModelMode | "auto", tier: string): TierModelConfig | undefined {
  const preset = getActivePreset<any>("single");
  const key = tier.toLowerCase();

  const pick = (...configs: (any | undefined)[]): any =>
    configs.find((c) => c?.model);

  let tierConfig: any;

  if (key === "superagent") {
    tierConfig = preset.models.superagent;
  } else if (key === "subagent") {
    tierConfig = pick(
      preset.models.subagentDefault,
      preset.models.superagent
    );
  } else {
    tierConfig = pick(
      preset.models.subagentDetails?.[key],
      preset.models.subagentDefault,
      preset.models.superagent
    );
  }

  return tierConfig;
}

/**
 * Get a specific tier's model from JSON config.
 * @param mode "single" | "auto" (kept for call-site compatibility; single only)
 * @param tier Tier name: "superagent", "subagent", "researcher", "coder", "reviewer", or any subagent name
 * @returns The model string, or "" if not set
 */
export function getTierModel(mode: ModelMode | "auto", tier: string): string {
  const preset = getActivePreset<any>("single");
  const key = tier.toLowerCase();

  if (key === "superagent") {
    return preset.models.superagent?.model || "";
  }
  if (key === "subagent") {
    // subagentDefault → superagent
    return (
      preset.models.subagentDefault?.model ||
      preset.models.superagent?.model ||
      ""
    );
  }
  // Named subagent (researcher, coder, reviewer, etc.)
  // Fallback chain: subagentDetails[name] → subagentDefault → superagent
  return (
    preset.models.subagentDetails?.[key]?.model ||
    preset.models.subagentDefault?.model ||
    preset.models.superagent?.model ||
    ""
  );
}

export function getTierModelWithProvider(mode: ModelMode | "auto", tier: string): string {
  const preset = getActivePreset<any>("single");
  const key = tier.toLowerCase();

  // Pick the first config that has a non-empty model string
  const pick = (...configs: (any | undefined)[]): any =>
    configs.find((c) => c?.model);

  let tierConfig: any;

  if (key === "superagent") {
    tierConfig = preset.models.superagent;
  } else if (key === "subagent") {
    // subagentDefault → superagent
    tierConfig = pick(
      preset.models.subagentDefault,
      preset.models.superagent
    );
  } else {
    // Named subagent — fallback chain: subagentDetails[name] → subagentDefault → superagent
    tierConfig = pick(
      preset.models.subagentDetails?.[key],
      preset.models.subagentDefault,
      preset.models.superagent
    );
  }

  if (!tierConfig?.model) return "";
  if (tierConfig.providerProfileId) {
    return `${tierConfig.providerProfileId}@${tierConfig.model}`;
  }
  return tierConfig.model;
}

/**
 * Set a specific tier's model in JSON config and persist.
 * @param mode "single" | "auto" (kept for call-site compatibility; single only)
 * @param tier Tier name
 * @param modelName The model string to set
 * @param providerProfileId Optional provider profile ID
 * @param supportsVision Optional boolean to indicate if model supports vision
 * @param options Optional; pass `{ persist: false }` for a session-only update (no disk write)
 */
export function setTierModel(
  mode: ModelMode | "auto",
  tier: string,
  modelName: string,
  providerProfileId?: string,
  supportsVision?: boolean,
  options?: { persist?: boolean }
): void {
  const key = tier.toLowerCase();

  let parsedModel = modelName;
  let parsedProviderId = providerProfileId;
  if (modelName && modelName.includes("@")) {
    const parts = modelName.split("@");
    parsedProviderId = parts[0];
    parsedModel = parts[1];
  }

  const update: any = { model: parsedModel };
  if (parsedProviderId) update.providerProfileId = parsedProviderId;
  if (supportsVision !== undefined) update.supportsVision = supportsVision;

  if (options?.persist !== false && !hasCurrentAgentContext()) {
    mutateModelConfig((config) => {
      const activeId = config.activePresetId?.single;
      const presetsList = config.presets?.single as any[] | undefined;
      const preset = presetsList?.find((p) => p.id === activeId) || presetsList?.[0];
      if (!preset?.models) return;

      if (key === "superagent") {
        preset.models.superagent = { ...preset.models.superagent, ...update };
      } else if (key === "subagent") {
        preset.models.subagentDefault = { ...preset.models.subagentDefault, ...update };
      } else {
        if (!preset.models.subagentDetails) preset.models.subagentDetails = {};
        preset.models.subagentDetails[key] = { ...preset.models.subagentDetails[key], ...update };
      }
    });
  }

  const activeSessionPreset = getActivePreset<any>("single");
  if (activeSessionPreset?.models) {
    if (key === "superagent") {
      activeSessionPreset.models.superagent = { ...activeSessionPreset.models.superagent, ...update };
    } else if (key === "subagent") {
      activeSessionPreset.models.subagentDefault = { ...activeSessionPreset.models.subagentDefault, ...update };
    } else {
      if (!activeSessionPreset.models.subagentDetails) activeSessionPreset.models.subagentDetails = {};
      activeSessionPreset.models.subagentDetails[key] = { ...activeSessionPreset.models.subagentDetails[key], ...update };
    }
    setActivePreset("single", activeSessionPreset);
  }
}

/**
 * Set ALL tiers' models at once in JSON config and persist.
 * @param mode "single" | "auto" (kept for call-site compatibility; single only)
 * @param modelName The model string to set
 * @param providerProfileId Optional provider profile ID
 * @param supportsVision Optional boolean to indicate if model supports vision
 * @param options Optional; pass `{ persist: false }` for a session-only update (no disk write)
 */
export function setAllTierModels(
  mode: ModelMode | "auto",
  modelName: string,
  providerProfileId?: string,
  supportsVision?: boolean,
  options?: { persist?: boolean }
): void {
  let parsedModel = modelName;
  let parsedProviderId = providerProfileId;
  if (modelName && modelName.includes("@")) {
    const parts = modelName.split("@");
    parsedProviderId = parts[0];
    parsedModel = parts[1];
  }

  const update: any = { model: parsedModel };
  if (parsedProviderId) update.providerProfileId = parsedProviderId;
  if (supportsVision !== undefined) update.supportsVision = supportsVision;

  if (options?.persist !== false && !hasCurrentAgentContext()) {
    mutateModelConfig((config) => {
      const activeId = config.activePresetId?.single;
      const presetsList = config.presets?.single as any[] | undefined;
      const preset = presetsList?.find((p) => p.id === activeId) || presetsList?.[0];
      if (!preset?.models) return;

      preset.models.superagent = { ...preset.models.superagent, ...update };
      preset.models.subagentDefault = { ...preset.models.subagentDefault, ...update };
      if (preset.models.subagentDetails) {
        for (const key of Object.keys(preset.models.subagentDetails)) {
          preset.models.subagentDetails[key] = { ...preset.models.subagentDetails[key], ...update };
        }
      }
    });
  }

  const activeSessionPreset = getActivePreset<any>("single");
  if (activeSessionPreset?.models) {
    activeSessionPreset.models.superagent = { ...activeSessionPreset.models.superagent, ...update };
    activeSessionPreset.models.subagentDefault = { ...activeSessionPreset.models.subagentDefault, ...update };
    if (activeSessionPreset.models.subagentDetails) {
      for (const key of Object.keys(activeSessionPreset.models.subagentDetails)) {
        activeSessionPreset.models.subagentDetails[key] = { ...activeSessionPreset.models.subagentDetails[key], ...update };
      }
    }
    setActivePreset("single", activeSessionPreset);
  }
}

/**
 * Clear a specific tier's model override (set to empty string).
 */
export function clearTierModel(mode: ModelMode | "auto", tier: string): void {
  setTierModel(mode, tier, "");
}

/**
 * Get all tier models as a display-ready record.
 * Returns keys like: singleAgent, superagent, subagentDefault, and subagentDetails entries.
 */
export function getAllTierModels(mode: ModelMode | "auto"): Record<string, string> {
  const preset = getActivePreset<any>("single");
  const result: Record<string, string> = {};

  result.singleAgent = getTierModelWithProvider("single", "superagent") || "(use default)";
  result.superagent = getTierModelWithProvider("single", "superagent") || "(use default)";
  result.subagentDefault = getTierModelWithProvider("single", "subagent") || "(use default)";

  if (preset.models.subagentDetails) {
    for (const [name, cfg] of Object.entries(preset.models.subagentDetails)) {
      const c = cfg as any;
      if (c?.model) result[`subagent_${name}`] = getTierModelWithProvider("single", name);
    }
  }

  return result;
}

export interface StartupPromptCheckOptions {
  isQuickMode?: boolean;
  isTTY?: boolean;
  autoResume?: boolean | string;
  isSetupArg?: boolean;
}

/**
 * Determine if the first-run API key / provider setup prompt should be displayed.
 * Returns false if:
 * - CLI was explicitly invoked with setup flag (--setup or setup)
 * - quick mode is active or non-interactive TTY or auto-resuming
 * - user has already configured one or more providers
 * - user previously skipped the startup prompt (settings.skipStartupPrompt = true)
 */
export function shouldShowStartupPrompt(options: StartupPromptCheckOptions = {}): boolean {
  if (options.isSetupArg) {
    return false;
  }
  if (options.isQuickMode || (options.isTTY !== undefined && !options.isTTY) || Boolean(options.autoResume)) {
    return false;
  }
  const settings = getSettings();
  if (settings.skipStartupPrompt) {
    return false;
  }
  const providers = getConfiguredProviders();
  return providers.length === 0;
}
