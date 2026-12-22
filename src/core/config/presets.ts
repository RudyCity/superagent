import fs from "fs";
import path from "path";
import { getRootConfigDir, ensureGlobalConfigDir } from "./paths.js";
import { switchActiveProvider } from "./providers.js";
import { loadModelConfig, getActivePreset, savePreset, deletePreset, setActivePresetId, setActivePreset, hasCurrentAgentContext } from "./jsonConfig.js";
import type { ProviderProfile } from "./jsonConfig.js";

/**
 * Preset section selector. The retired multi-agent mode has no preset section
 * anymore; "single" is the only valid value and remains explicit so existing
 * call sites keep their shape.
 */
export type PresetMode = "single";

/**
 * Preset storage has one section since the multi-agent mode retired. A legacy
 * caller that still passes a mode string ("multi") resolves to that section
 * instead of indexing one that no longer exists.
 */
function presetSection(_mode?: PresetMode | string): PresetMode {
  return "single";
}

export interface ModelPreset {
  name: string;
  description: string;
  models: Record<string, string>;
  rememberLLMConsolidation?: boolean;
  /** Optional dedicated `profile@model` override for `remember_consolidate`. */
  rememberLLMConsolidationModel?: string;
}

/**
 * On-disk `model-presets.json` structure.
 * BACKWARD COMPATIBILITY: older files also carry a `multi` array. It is
 * accepted but ignored (multi-agent mode retired); it is never written back
 * unless another migration rewrites the file.
 */
export interface ModelPresetsFile {
  single: ModelPreset[];
}

export function getCustomPresetsPath(): string {
  return path.join(getRootConfigDir(), "model-presets.json");
}

export const BUILT_IN_PRESETS: ModelPreset[] = [];

const EMPTY_FILE: ModelPresetsFile = { single: [] };

/** mtime+size based cache so repeated reads in hot UI paths skip disk I/O + JSON parse. */
let presetsFileCache: { path: string; mtimeMs: number; size: number; data: ModelPresetsFile } | null = null;

/**
 * Read the model-presets.json file.
 * - Handles new format: { single: [...] } (a legacy `multi` array is ignored).
 * - Auto-migrates old format: [...] (flat array) into the new structure.
 *   All migrated presets land in the single-mode section; legacy MODEL_MULTI_*
 *   keys inside them stay readable through the conversion fallbacks below.
 */
function readPresetsFile(): ModelPresetsFile {
  const customPath = getCustomPresetsPath();
  if (!fs.existsSync(customPath)) {
    presetsFileCache = null;
    return { ...EMPTY_FILE, single: [] };
  }

  try {
    let stat = fs.statSync(customPath);
    if (
      presetsFileCache &&
      presetsFileCache.path === customPath &&
      presetsFileCache.mtimeMs === stat.mtimeMs &&
      presetsFileCache.size === stat.size
    ) {
      return presetsFileCache.data;
    }

    let wroteBack = false;
    const data = JSON.parse(fs.readFileSync(customPath, "utf-8"));

    // New format: { single: [...] } (legacy `multi` array ignored)
    if (data && typeof data === "object" && !Array.isArray(data)) {
      const single = Array.isArray(data.single) ? data.single : [];
      const result = {
        single: single.map(cleanPreset),
      };
      // Migrate legacy bare keys in presets to canonical keys
      const migrated = migratePresetKeys(result);
      if (migrated) {
        ensureGlobalConfigDir();
        fs.writeFileSync(customPath, JSON.stringify(result, null, 2), "utf-8");
        wroteBack = true;
      }
      if (wroteBack) stat = fs.statSync(customPath);
      presetsFileCache = { path: customPath, mtimeMs: stat.mtimeMs, size: stat.size, data: result };
      return result;
    }

    // Old format: [...] (flat array) — migrate
    if (Array.isArray(data)) {
      const result: ModelPresetsFile = { single: [] };
      for (const p of data) {
        if (p && typeof p === "object" && typeof p.name === "string" && p.models && typeof p.models === "object") {
          const clean: ModelPreset = {
            name: p.name.toLowerCase(),
            description: p.description || "Custom model preset.",
            models: p.models,
          };
          result.single.push(clean);
        }
      }
      // Migrate legacy bare keys too
      migratePresetKeys(result);
      // Write migrated file back
      ensureGlobalConfigDir();
      fs.writeFileSync(customPath, JSON.stringify(result, null, 2), "utf-8");
      stat = fs.statSync(customPath);
      presetsFileCache = { path: customPath, mtimeMs: stat.mtimeMs, size: stat.size, data: result };
      return result;
    }
  } catch {
    // Ignore corruption — invalidate any stale cache entry
    presetsFileCache = null;
  }

  return { single: [] };
}

/**
 * Migrate legacy bare MODEL_* keys in preset models to canonical MODEL_MULTI_* keys.
 * Returns true if any migration happened.
 */
function migratePresetKeys(presets: ModelPresetsFile): boolean {
  const KEY_MAP: Record<string, string> = {
    MODEL_DEPTH_0: "MODEL_MULTI_MASTER",
    MODEL_DEPT0: "MODEL_MULTI_MASTER",
    MODEL_DEPTH_1: "MODEL_MULTI_SUPERAGENT",
    MODEL_DEPT1: "MODEL_MULTI_SUPERAGENT",
    MODEL_DEPTH_2: "MODEL_MULTI_SUBAGENT",
    MODEL_DEPT2: "MODEL_MULTI_SUBAGENT",
    MODEL_MASTER: "MODEL_MULTI_MASTER",
    MODEL_SUPERAGENT: "MODEL_MULTI_SUPERAGENT",
    MODEL_SUBAGENT: "MODEL_MULTI_SUBAGENT",
    MODEL_SUBAGENT_RESEARCHER: "MODEL_MULTI_SUBAGENT_RESEARCHER",
    MODEL_SUBAGENT_CODER: "MODEL_MULTI_SUBAGENT_CODER",
    MODEL_SUBAGENT_REVIEWER: "MODEL_MULTI_SUBAGENT_REVIEWER",
    MODEL_RESEARCHER: "MODEL_MULTI_SUBAGENT_RESEARCHER",
    MODEL_CODER: "MODEL_MULTI_SUBAGENT_CODER",
    MODEL_REVIEWER: "MODEL_MULTI_SUBAGENT_REVIEWER",
    MODEL_MULTI_DEPTH_0: "MODEL_MULTI_MASTER",
    MODEL_MULTI_DEPT0: "MODEL_MULTI_MASTER",
    MODEL_MULTI_DEPTH_1: "MODEL_MULTI_SUPERAGENT",
    MODEL_MULTI_DEPT1: "MODEL_MULTI_SUPERAGENT",
    MODEL_MULTI_DEPTH_2: "MODEL_MULTI_SUBAGENT",
    MODEL_MULTI_DEPT2: "MODEL_MULTI_SUBAGENT",
    MODEL_MULTI_RESEARCHER: "MODEL_MULTI_SUBAGENT_RESEARCHER",
    MODEL_MULTI_CODER: "MODEL_MULTI_SUBAGENT_CODER",
    MODEL_MULTI_REVIEWER: "MODEL_MULTI_SUBAGENT_REVIEWER",
    MODEL_SINGLE_DEPTH_2: "MODEL_SINGLE_SUBAGENT",
    MODEL_SINGLE_RESEARCHER: "MODEL_SINGLE_SUBAGENT_RESEARCHER",
    MODEL_SINGLE_CODER: "MODEL_SINGLE_SUBAGENT_CODER",
    MODEL_SINGLE_REVIEWER: "MODEL_SINGLE_SUBAGENT_REVIEWER",
  };

  let migrated = false;
  const allPresets = [...presets.single];
  for (const preset of allPresets) {
    if (!preset.models) continue;
    for (const [oldKey, newKey] of Object.entries(KEY_MAP)) {
      if (preset.models[oldKey] !== undefined) {
        // Only set canonical key if not already present
        if (preset.models[newKey] === undefined) {
          preset.models[newKey] = preset.models[oldKey];
        }
        delete preset.models[oldKey];
        migrated = true;
      }
    }
  }
  return migrated;
}

function cleanPreset(p: any): ModelPreset {
  const preset: ModelPreset = {
    name: (typeof p.name === "string" ? p.name : "").toLowerCase(),
    description: p.description || "Custom model preset.",
    models: p.models && typeof p.models === "object" ? p.models : {},
  };
  if (typeof p.rememberLLMConsolidation === "boolean") {
    preset.rememberLLMConsolidation = p.rememberLLMConsolidation;
  }
  if (typeof p.rememberLLMConsolidationModel === "string" && p.rememberLLMConsolidationModel.trim() !== "") {
    preset.rememberLLMConsolidationModel = p.rememberLLMConsolidationModel.trim();
  }
  return preset;
}

function writePresetsFile(data: ModelPresetsFile): void {
  const customPath = getCustomPresetsPath();
  ensureGlobalConfigDir();
  // Atomic write: write to .tmp first, then rename to prevent corruption
  // if the process is killed (Ctrl+C, crash) during the write.
  const tmpPath = customPath + ".tmp";
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), "utf-8");
  // Retry for Windows EPERM (antivirus, indexer, etc.)
  for (let attempt = 0; attempt <= 3; attempt++) {
    try {
      fs.renameSync(tmpPath, customPath);
      break;
    } catch (err: any) {
      if (attempt < 3 && (err?.code === "EPERM" || err?.code === "EBUSY")) {
        const end = Date.now() + (attempt + 1) * 50;
        while (Date.now() < end) { /* busy wait */ }
        continue;
      }
      // Clean up temp file on final failure
      try { fs.unlinkSync(tmpPath); } catch {}
      throw err;
    }
  }
  // Refresh cache so the next read reflects the freshly written data
  try {
    const stat = fs.statSync(customPath);
    presetsFileCache = { path: customPath, mtimeMs: stat.mtimeMs, size: stat.size, data };
  } catch {}
}

/**
 * Get all model presets for the single-agent mode.
 * - mode is optional; only "single" exists since the multi-agent mode retired.
 */
export function getModelPresets(mode?: PresetMode): (ModelPreset & { mode?: PresetMode })[] {
  const fileData = readPresetsFile();

  if (mode) {
    const section = presetSection(mode);
    return fileData[section].map(p => ({ ...p, mode: section }));
  }

  // Return single-mode presets with the mode tag for display
  return fileData.single.map(p => ({ ...p, mode: "single" as PresetMode }));
}

/**
 * Save a model preset into model-presets.json.
 * - mode is optional; single-agent is the only section.
 */
export function saveModelPreset(
  name: string,
  description: string,
  models?: Record<string, string>,
  mode?: PresetMode,
  rememberLLMConsolidation?: boolean,
  rememberLLMConsolidationModel?: string,
): string {
  const presetName = name.toLowerCase().trim();
  if (!presetName) {
    throw new Error("Preset name cannot be empty");
  }
  if (BUILT_IN_PRESETS.some(bp => bp.name === presetName)) {
    throw new Error(`Cannot overwrite built-in preset "${name}"`);
  }

  const targetMode: PresetMode = presetSection(mode);

  let modelsToSave: Record<string, string> = models || {};
  let inheritedRememberLLMConsolidation: boolean | undefined;
  let inheritedRememberLLMConsolidationModel: string | undefined;

  if (!models) {
    // Read from active preset in JSON config instead of env vars
    const activePreset = getActivePreset<any>(targetMode);
    if (typeof activePreset?.rememberLLMConsolidation === "boolean") {
      inheritedRememberLLMConsolidation = activePreset.rememberLLMConsolidation;
    }
    const activeConsolModel = activePreset?.rememberLLMConsolidationModel;
    if (activeConsolModel && typeof activeConsolModel === "object" && typeof activeConsolModel.model === "string" && activeConsolModel.model.trim() !== "") {
      inheritedRememberLLMConsolidationModel = activeConsolModel.providerProfileId
        ? `${activeConsolModel.providerProfileId}@${activeConsolModel.model.trim()}`
        : activeConsolModel.model.trim();
    }
    if (activePreset?.models) {
      const m = activePreset.models;
      if (m.superagent?.model) {
        modelsToSave.MODEL_SINGLE_SUPERAGENT = `${m.superagent.providerProfileId}@${m.superagent.model}`;
        if (m.superagent.supportsVision !== undefined) modelsToSave.MODEL_SINGLE_SUPERAGENT_VISION = String(m.superagent.supportsVision);
      }
      if (m.subagentDefault?.model) {
        modelsToSave.MODEL_SINGLE_SUBAGENT = `${m.subagentDefault.providerProfileId}@${m.subagentDefault.model}`;
        if (m.subagentDefault.supportsVision !== undefined) modelsToSave.MODEL_SINGLE_SUBAGENT_VISION = String(m.subagentDefault.supportsVision);
      }
      if (m.subagentDetails) {
        for (const [type, cfg] of Object.entries(m.subagentDetails)) {
          if (cfg && typeof cfg === "object" && "model" in cfg) {
            const c = cfg as any;
            const key = `MODEL_SINGLE_SUBAGENT_${type.toUpperCase()}`;
            modelsToSave[key] = `${c.providerProfileId}@${c.model}`;
            if (c.supportsVision !== undefined) modelsToSave[`${key}_VISION`] = String(c.supportsVision);
          }
        }
      }
    }
  }

  if (Object.keys(modelsToSave).length === 0) {
    throw new Error("No model configuration settings found to save.");
  }

  const fileData = readPresetsFile();
  const section = fileData[targetMode];

  const existingIdx = section.findIndex(p => p.name === presetName);
  const resolvedConsolidationModel =
    typeof rememberLLMConsolidationModel === "string"
      ? rememberLLMConsolidationModel.trim()
      : existingIdx !== -1 && typeof section[existingIdx].rememberLLMConsolidationModel === "string"
        ? section[existingIdx].rememberLLMConsolidationModel.trim()
        : typeof inheritedRememberLLMConsolidationModel === "string"
          ? inheritedRememberLLMConsolidationModel.trim()
          : "";
  const newPreset: ModelPreset = {
    name: presetName,
    description: description || "Custom model preset.",
    models: modelsToSave,
    ...(typeof rememberLLMConsolidation === "boolean"
      ? { rememberLLMConsolidation }
      : existingIdx !== -1 && typeof section[existingIdx].rememberLLMConsolidation === "boolean"
        ? { rememberLLMConsolidation: section[existingIdx].rememberLLMConsolidation }
        : typeof inheritedRememberLLMConsolidation === "boolean"
          ? { rememberLLMConsolidation: inheritedRememberLLMConsolidation }
          : {}),
    ...(resolvedConsolidationModel ? { rememberLLMConsolidationModel: resolvedConsolidationModel } : {}),
  };

  if (existingIdx !== -1) {
    section[existingIdx] = newPreset;
  } else {
    section.push(newPreset);
  }

  writePresetsFile(fileData);
  try {
    const jsonPreset = convertModelPresetToJSON(newPreset, targetMode);
    savePreset(targetMode, jsonPreset);
  } catch {}
  return getCustomPresetsPath();
}

function parsePresetModelRef(val: string): { providerProfileId: string; model: string } | undefined {
  const trimmed = val.trim();
  if (!trimmed) return undefined;
  const atIndex = trimmed.indexOf("@");
  if (atIndex > 0) {
    return { providerProfileId: trimmed.substring(0, atIndex), model: trimmed.substring(atIndex + 1) };
  }
  // Backward compatibility: legacy presets used `:` as the separator.
  const colonIndex = trimmed.indexOf(":");
  if (colonIndex > 0 && !trimmed.substring(0, colonIndex).includes("/")) {
    return { providerProfileId: trimmed.substring(0, colonIndex), model: trimmed.substring(colonIndex + 1) };
  }
  return { providerProfileId: "", model: trimmed };
}

/**
 * Convert a CLI ModelPreset (from model-presets.json with flat MODEL_* keys)
 * into a structured JSONModelPreset object suitable for model-config.json and UI consumption.
 */
export function convertModelPresetToStructured(preset: ModelPreset, mode: PresetMode): any {
  const parseModel = (val: string, keyName?: string) => {
    const parsed = parsePresetModelRef(val);
    if (!parsed) return undefined;
    const res: any = { ...parsed };
    if (keyName && preset.models[`${keyName}_VISION`] !== undefined) {
      res.supportsVision = preset.models[`${keyName}_VISION`] === "true";
    }
    return res;
  };

  const singleMainKey = preset.models.MODEL_SINGLE_SUPERAGENT
    ? "MODEL_SINGLE_SUPERAGENT"
    : preset.models.MODEL_SINGLE
    ? "MODEL_SINGLE"
    : preset.models.MODEL
    ? "MODEL"
    : "";
  const singleMain = singleMainKey ? preset.models[singleMainKey] : "";
  const superagentKey = singleMain ? singleMainKey : "MODEL_MULTI_SUPERAGENT";
  const superagentVal = singleMain || preset.models.MODEL_MULTI_SUPERAGENT || "";

  const subagentDefaultKey = preset.models.MODEL_SINGLE_SUBAGENT
    ? "MODEL_SINGLE_SUBAGENT"
    : "MODEL_MULTI_SUBAGENT";
  const subagentDefaultVal = preset.models.MODEL_SINGLE_SUBAGENT || preset.models.MODEL_MULTI_SUBAGENT || "";

  const newPreset: any = {
    superagent: parseModel(superagentVal, superagentKey),
    subagentDefault: parseModel(subagentDefaultVal, subagentDefaultKey),
    subagentDetails: {},
    ...preset.models,
  };

  // Parse subagent-specific overrides
  for (const [key, val] of Object.entries(preset.models)) {
    if (key.startsWith("MODEL_MULTI_SUBAGENT_") || key.startsWith("MODEL_SINGLE_SUBAGENT_")) {
      if (key.endsWith("_VISION")) continue;
      const type = key.replace(/^MODEL_(MULTI|SINGLE)_SUBAGENT_/, "").toLowerCase();
      newPreset.subagentDetails[type] = parseModel(val, key);
    }
  }

  return newPreset;
}

export function convertModelPresetToJSON(preset: ModelPreset, mode: PresetMode) {
  const targetName = preset.name.toLowerCase().trim();
  const parsedConsolidationModel =
    typeof preset.rememberLLMConsolidationModel === "string"
      ? parsePresetModelRef(preset.rememberLLMConsolidationModel)
      : undefined;
  return {
    id: targetName,
    name: preset.name,
    description: preset.description || "",
    ...(typeof preset.rememberLLMConsolidation === "boolean"
      ? { rememberLLMConsolidation: preset.rememberLLMConsolidation }
      : {}),
    ...(parsedConsolidationModel && parsedConsolidationModel.model
      ? { rememberLLMConsolidationModel: parsedConsolidationModel }
      : {}),
    models: convertModelPresetToStructured(preset, mode),
  };
}

/**
 * Persist the per-preset LLM consolidation switch into model-presets.json when
 * the active preset also has a custom entry there.
 */
export function setCustomPresetRememberLLMConsolidation(name: string, enabled: boolean, mode?: PresetMode): boolean {
  const presetName = name.toLowerCase().trim();
  if (!presetName) return false;
  const targetMode = presetSection(mode);
  const fileData = readPresetsFile();
  const index = fileData[targetMode].findIndex(p => p.name === presetName);
  if (index === -1) return false;
  fileData[targetMode][index] = {
    ...fileData[targetMode][index],
    rememberLLMConsolidation: enabled,
  };
  writePresetsFile(fileData);
  return true;
}

/**
 * Synchronize presets defined in model-presets.json into model-config.json.
 * Resolves drift between CLI presets and on-disk config.
 */
export function syncPresetsToModelConfig(): void {
  try {
    const fileData = readPresetsFile();
    for (const preset of fileData.single || []) {
      if (!preset || !preset.name) continue;
      const jsonPreset = convertModelPresetToJSON(preset, "single");
      savePreset("single", jsonPreset);
    }
  } catch {}
}

/**
 * Apply a model preset by name from the single-agent preset section.
 * - mode is optional; only "single" exists since the multi-agent mode retired.
 */
export function applyModelPreset(name: string, mode?: PresetMode, persist: boolean = false): void {
  const targetMode: PresetMode = presetSection(mode);
  const fileData = readPresetsFile();
  const targetName = name.toLowerCase().trim();

  let preset = fileData[targetMode].find(p => p.name.toLowerCase() === targetName);
  if (!preset) {
    // Fallback: check model-config.json
    const config = loadModelConfig();
    const configPreset = config.presets?.[targetMode]?.find(
      (p: any) => p.id?.toLowerCase() === targetName || p.name?.toLowerCase() === targetName
    );
    if (configPreset) {
      if (persist && !hasCurrentAgentContext()) {
        savePreset(targetMode, configPreset);
        setActivePresetId(targetMode, targetName);
      } else {
        setActivePreset(targetMode, configPreset);
      }
      return;
    }
    throw new Error(`Model preset "${name}" not found in ${targetMode}-agent presets.`);
  }

  // Wrap into proper JSONModelPreset structure and apply to model-config.json
  const jsonPreset = convertModelPresetToJSON(preset, targetMode);
  const shouldPersist = (persist ?? false) && !hasCurrentAgentContext();
  if (shouldPersist) {
    savePreset(targetMode, jsonPreset);
    setActivePresetId(targetMode, targetName);
  } else {
    setActivePreset(targetMode, jsonPreset);
  }

  // Switch active provider if model has a provider prefix.
  // Only persist=true may write to disk: switchActiveProvider mutates
  // model-config.json, which would leak a session-only apply to other
  // terminals/processes. Session presets already carry providerProfileId
  // per tier (see convertModelPresetToStructured), so runtime resolution
  // in this session is unaffected; for persist=false we only check
  // existence (read-only) to preserve the missing-provider warning.
  const mainModel = preset.models.MODEL_SINGLE_SUPERAGENT || preset.models.MODEL_MULTI_SUPERAGENT || "";
  if (mainModel) {
    const providerId = mainModel.includes("@") ? mainModel.split("@")[0].toLowerCase() : mainModel.includes(":") ? mainModel.split(":")[0].toLowerCase() : "";
    if (providerId) {
      const switched = shouldPersist
        ? switchActiveProvider(providerId)
        : loadModelConfig().providers.some((p: ProviderProfile) => p.id === providerId);
      if (!switched) {
        // Provider not found — collect all referenced provider IDs for a helpful warning
        const referencedIds = new Set<string>();
        for (const val of Object.values(preset.models)) {
          if (typeof val === "string" && val.includes("@")) {
            referencedIds.add(val.split("@")[0]);
          }
        }
        const config = loadModelConfig();
        const existingIds = config.providers.map((p: ProviderProfile) => p.id);
        const missingIds = [...referencedIds].filter(id => !existingIds.includes(id));
        if (missingIds.length > 0) {
          console.warn(
            `\n╔═══[ ⚠️  MISSING PROVIDER PROFILE${missingIds.length > 1 ? "S" : ""} ]═══════════════════════════════════\n` +
            `│ Preset "${preset.name}" references provider profile(s) that do not exist:\n` +
            missingIds.map(id => `│   • "${id}"`).join("\n") + "\n" +
            `│\n` +
            `│ Existing profiles: [${existingIds.join(", ")}]\n` +
            `│\n` +
            `│ The preset tiers were saved, but the API key is missing.\n` +
            `│ To fix this, run:\n` +
            missingIds.map(id => `│   /login add <your_api_key>    (then select profile name "${id}")`).join("\n") + "\n" +
            `╚═══════════════════════════════════════════════════════════\n`
          );
        }
      }
    }
  }
}

/**
 * Delete a model preset by name from a specific mode section.
 */
export function deleteModelPreset(name: string, mode?: PresetMode): string {
  const presetName = name.toLowerCase().trim();
  if (!presetName) {
    throw new Error("Preset name cannot be empty");
  }
  if (BUILT_IN_PRESETS.some(bp => bp.name === presetName)) {
    throw new Error(`Cannot delete built-in preset "${name}"`);
  }

  const targetMode: PresetMode = presetSection(mode);
  const fileData = readPresetsFile();
  const section = fileData[targetMode];

  const existingIdx = section.findIndex(p => p.name === presetName);
  if (existingIdx === -1) {
    throw new Error(`Model preset "${name}" not found in ${targetMode}-agent presets.`);
  }

  section.splice(existingIdx, 1);
  writePresetsFile(fileData);
  try {
    deletePreset(targetMode, presetName);
  } catch {}
  return getCustomPresetsPath();
}

/**
 * Update a model preset by name in a specific mode section.
 */
export function updateModelPreset(name: string, description: string, models?: Record<string, string>, mode?: PresetMode): string {
  const presetName = name.toLowerCase().trim();
  if (!presetName) {
    throw new Error("Preset name cannot be empty");
  }
  if (BUILT_IN_PRESETS.some(bp => bp.name === presetName)) {
    throw new Error(`Cannot edit built-in preset "${name}"`);
  }

  const targetMode: PresetMode = presetSection(mode);
  const fileData = readPresetsFile();
  const section = fileData[targetMode];

  const existingIdx = section.findIndex(p => p.name === presetName);
  if (existingIdx === -1) {
    throw new Error(`Model preset "${name}" not found in ${targetMode}-agent presets.`);
  }

  section[existingIdx] = {
    ...section[existingIdx],
    name: presetName,
    description: description || section[existingIdx].description,
    models: models || section[existingIdx].models,
  };

  writePresetsFile(fileData);
  try {
    const jsonPreset = convertModelPresetToJSON(section[existingIdx], targetMode);
    savePreset(targetMode, jsonPreset);
  } catch {}
  return getCustomPresetsPath();
}
