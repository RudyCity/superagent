import { 
  getModelPresets, 
  applyModelPreset, 
  saveModelPreset, 
  deleteModelPreset, 
  BUILT_IN_PRESETS,
  getEffectiveMasterModel,
  getContextWindowLimit,
  getAllTierModels,
  getTierModelWithProvider,
  getConfiguredProviders,
} from "../../core/config.js";
import { getDefaultModel } from "../../core/slash-commands.js";
import type { PresetMode } from "../../core/config.js";
import { resolveProfileFromPicker, fetchModelsForProvider, getFallbackModels, resolveProviderTemplateChoice, MODEL_OVERRIDE_TEMPLATE_LABELS } from "../../core/loginWizardLogic.js";

const REMEMBER_LLM_CONSOLIDATION_OPTIONS = [
  "1. Enabled (use active Superagent model)",
  "2. Choose dedicated model...",
  "3. Disabled (extractive only)",
  "< Back",
];

type ConsolidationMode = "active" | "custom" | "disabled";

function consolidationStateFromData(data: Record<string, string>): { enabled: boolean; model: string } {
  return {
    enabled: data.presetRememberLLMConsolidation !== "false",
    model: (data.presetRememberLLMConsolidationModel || "").trim(),
  };
}

function formatConsolidationSummary(data: Record<string, string>): string {
  const { enabled, model } = consolidationStateFromData(data);
  if (!enabled) return "DISABLED (extractive)";
  return model ? `ENABLED (${model})` : "ENABLED (active Superagent model)";
}

function rememberLLMConsolidationModeFromChoice(value: string): ConsolidationMode | null {
  const lower = value.trim().toLowerCase();
  if (lower.startsWith("1") || lower === "on" || lower === "yes" || lower === "active" || lower === "enabled" || lower === "true") return "active";
  if (lower.startsWith("2") || lower.includes("dedicated") || lower.includes("custom") || lower === "model") return "custom";
  if (lower.startsWith("3") || lower === "off" || lower === "no" || lower === "disabled" || lower === "false") return "disabled";
  return null;
}

interface ModelWizardContext {
  setActiveWizard: React.Dispatch<React.SetStateAction<any>>;
  setWizardOptions: React.Dispatch<React.SetStateAction<string[]>>;
  setWizardAllOptions?: React.Dispatch<React.SetStateAction<string[]>>;
  setWizardSelectedIndex: React.Dispatch<React.SetStateAction<number>>;
  addLine: (line: any) => void;
  setInput: React.Dispatch<React.SetStateAction<string>>;
  setContextLimit: React.Dispatch<React.SetStateAction<number>>;
  setActiveModel: React.Dispatch<React.SetStateAction<string>>;
  setWizardIsLoadingModels: React.Dispatch<React.SetStateAction<boolean>>;
  wizardSelectedIndex: number;
  wizardOptions: string[];
  wizardIsLoadingModels: boolean;
  agentRef?: React.MutableRefObject<any>;
}

export async function handlePresetStep(
  step: number,
  value: string,
  data: Record<string, string>,
  ctx: ModelWizardContext,
  extra: {
    presetMode: PresetMode;
    modeLabel: string;
    now: number;
    syncContextManagerModel: (modelName: string, limit: number) => void;
    getPresetOptionsList: (
      models: Record<string, string>,
      consolidation?: { enabled?: boolean; model?: string },
    ) => string[];
    getStep1Options: () => string[];
    getProfilePickerOptions: (providerType: string) => string[];
    cleanFetchUrl: (url: string | undefined) => string;
  }
): Promise<boolean> {
  const presetSteps = [4, 20, 21, 22, 23, 24, 25, 26, 30, 31, 32, 33, 34, 35, 36, 40, 41, 61, 62];
  if (!presetSteps.includes(step)) {
    return false;
  }

  const {
    setActiveWizard,
    setWizardOptions,
    setWizardAllOptions,
    setWizardSelectedIndex,
    addLine,
    setInput,
    setContextLimit,
    setActiveModel,
    setWizardIsLoadingModels,
    wizardOptions,
  } = ctx;

  const {
    presetMode,
    modeLabel,
    now,
    syncContextManagerModel,
    getPresetOptionsList,
    getStep1Options,
    getProfilePickerOptions,
    cleanFetchUrl,
  } = extra;

  if (step === 4) {
    if (value === "< Back") {
      setActiveWizard({
        type: "model",
        step: 1,
        data: {},
      });
      setWizardOptions(getStep1Options());
      setWizardSelectedIndex(0);
      setInput("");
      return true;
    }
    const presetChoice = value;
    const presetName = presetChoice.split(" - ")[0].trim();
    try {
      applyModelPreset(presetName, presetMode, false);
      const nextActiveModel = getEffectiveMasterModel(presetMode) || getDefaultModel();
      const limit = getContextWindowLimit(nextActiveModel);
      setContextLimit(limit);
      setActiveModel(nextActiveModel);
      syncContextManagerModel(nextActiveModel, limit);

      let updatedList = `\n\nUpdated Models:\n`;
      const singleModel = getTierModelWithProvider("single", "superagent") || getEffectiveMasterModel("single") || getDefaultModel();
      const subagentModel = getTierModelWithProvider("single", "subagent") || "(use default)";
      updatedList += `  Single Agent Model: ${singleModel}\n` +
        `  Subagent (depth 2): ${subagentModel}`;

      const allModels = getAllTierModels("single");
      for (const [key, val] of Object.entries(allModels)) {
        if (key.startsWith("subagent_") && val && val !== "(use default)") {
          const name = key.replace("subagent_", "");
          if (!updatedList.includes(`Subagent "${name}":`)) {
            updatedList += `\n  Subagent "${name}": ${val}`;
          }
        }
      }

      addLine({
        type: "system",
        content: `Model preset "${presetName}" applied successfully!${updatedList}`,
        timestamp: now,
      });
    } catch (err: any) {
      addLine({
        type: "error",
        content: `Failed to apply model preset: ${err.message}`,
        timestamp: now,
      });
    }
    setActiveWizard(null);
    setWizardOptions([]);
    setWizardSelectedIndex(0);
    setWizardIsLoadingModels(false);
  } else if (step === 20) {
    const name = value.trim();
    if (name.toLowerCase() === "< back" || name.toLowerCase() === "back") {
      setActiveWizard({
        type: "model",
        step: 1,
        data: {},
      });
      setWizardOptions(getStep1Options());
      setWizardSelectedIndex(0);
      setInput("");
      return true;
    }
    if (!name) {
      addLine({
        type: "error",
        content: "Preset name cannot be empty.",
        timestamp: now,
      });
      return true;
    }
    if (BUILT_IN_PRESETS.some(bp => bp.name === name.toLowerCase())) {
      addLine({
        type: "error",
        content: `Cannot overwrite built-in preset "${name}".`,
        timestamp: now,
      });
      return true;
    }
    setActiveWizard({
      type: "model",
      step: 21,
      data: { ...data, presetName: name },
    });
    setWizardOptions([]);
    setWizardSelectedIndex(0);
    setInput("");
  } else if (step === 21) {
    const desc = value.trim();
    if (desc.toLowerCase() === "< back" || desc.toLowerCase() === "back") {
      setActiveWizard({
        type: "model",
        step: 20,
        data: { ...data },
      });
      setWizardOptions([]);
      setWizardSelectedIndex(0);
      setInput("");
      return true;
    }
    const nextData = {
      ...data,
      presetDescription: desc,
      presetModels: JSON.stringify({}),
      presetRememberLLMConsolidation: "true",
      presetRememberLLMConsolidationModel: "",
    };
    setActiveWizard({
      type: "model",
      step: 22,
      data: nextData,
    });
    setWizardOptions(getPresetOptionsList({}, consolidationStateFromData(nextData)));
    setWizardSelectedIndex(0);
    setInput("");
  } else if (step === 26 || step === 36) {
    const backStep = step === 26 ? 22 : 32;
    const models: Record<string, string> = data.presetModels ? JSON.parse(data.presetModels) : {};
    if (value.toLowerCase() === "< back" || value.toLowerCase() === "back") {
      setActiveWizard({
        type: "model",
        step: backStep,
        data: { ...data },
      });
      setWizardOptions(getPresetOptionsList(models, consolidationStateFromData(data)));
      setWizardSelectedIndex(0);
      setInput("");
      return true;
    }
    const mode = rememberLLMConsolidationModeFromChoice(value);
    if (mode === null) {
      addLine({
        type: "error",
        content: "Invalid choice. Select 1 (Active model), 2 (Dedicated model), or 3 (Disabled).",
        timestamp: now,
      });
      return true;
    }
    if (mode === "custom") {
      const providerStep = step === 26 ? 23 : 33;
      setActiveWizard({
        type: "model",
        step: providerStep,
        data: {
          ...data,
          tier: "consolidation",
          presetRememberLLMConsolidation: "true",
        },
      });
      setWizardOptions([...MODEL_OVERRIDE_TEMPLATE_LABELS]);
      setWizardSelectedIndex(0);
      setInput("");
      return true;
    }
    const nextData =
      mode === "active"
        ? { ...data, presetRememberLLMConsolidation: "true", presetRememberLLMConsolidationModel: "" }
        : { ...data, presetRememberLLMConsolidation: "false" };
    setActiveWizard({
      type: "model",
      step: backStep,
      data: nextData,
    });
    setWizardOptions(getPresetOptionsList(models, consolidationStateFromData(nextData)));
    setWizardSelectedIndex(0);
    setInput("");
  } else if (step === 22 || step === 32) {
    const models: Record<string, string> = data.presetModels ? JSON.parse(data.presetModels) : {};
    if (value === "< Back") {
      const nextStep = step === 22 ? 21 : 31;
      setActiveWizard({
        type: "model",
        step: nextStep,
        data: { ...data },
      });
      setWizardOptions([]);
      setWizardSelectedIndex(0);
      setInput(data.presetDescription || "");
      return true;
    }
    if (value.includes("Remember LLM Consolidation")) {
      const consolStep = step === 22 ? 26 : 36;
      setActiveWizard({
        type: "model",
        step: consolStep,
        data: { ...data },
      });
      setWizardOptions([...REMEMBER_LLM_CONSOLIDATION_OPTIONS]);
      setWizardSelectedIndex(0);
      setInput("");
      return true;
    }
    if (value.includes("Save Preset")) {
      const presetName = data.presetName || "";
      const presetDescription = data.presetDescription || "";
      try {
        const { enabled: rememberLlmConsolidation, model: rememberLlmConsolidationModel } = consolidationStateFromData(data);
        const savedPath = saveModelPreset(
          presetName,
          presetDescription,
          models,
          presetMode,
          rememberLlmConsolidation,
          rememberLlmConsolidationModel
        );

        applyModelPreset(presetName, presetMode, true);
        const nextActiveModel = getEffectiveMasterModel(presetMode) || getDefaultModel();
        const limit = getContextWindowLimit(nextActiveModel);
        setContextLimit(limit);
        setActiveModel(nextActiveModel);
        syncContextManagerModel(nextActiveModel, limit);

        let updatedList = `\n\nUpdated Models:\n`;
        const singleModel = getTierModelWithProvider("single", "superagent") || getEffectiveMasterModel("single") || getDefaultModel();
        const subagentModel = getTierModelWithProvider("single", "subagent") || "(use default)";
        updatedList += `  Single Agent Model: ${singleModel}\n` +
          `  Subagent (depth 2): ${subagentModel}`;
        updatedList += `\n  Remember LLM consolidation: ${formatConsolidationSummary(data)}`;

        const allModels = getAllTierModels("single");
        for (const [key, val] of Object.entries(allModels)) {
          if (key.startsWith("subagent_") && val && val !== "(use default)") {
            const name = key.replace("subagent_", "");
            if (!updatedList.includes(`Subagent "${name}":`)) {
              updatedList += `\n  Subagent "${name}": ${val}`;
            }
          }
        }

        addLine({
          type: "system",
          content: `Model preset "${presetName}" saved & applied successfully!\nSaved to: ${savedPath}${updatedList}`,
          timestamp: now,
        });
      } catch (err: any) {
        addLine({
          type: "error",
          content: `Failed to save/apply model preset: ${err.message}`,
          timestamp: now,
        });
      }
      setActiveWizard(null);
      setWizardOptions([]);
      setWizardSelectedIndex(0);
      return true;
    }

    if (value.includes("Cancel")) {
      addLine({
        type: "system",
        content: `Preset configuration cancelled.`,
        timestamp: now,
      });
      setActiveWizard(null);
      setWizardOptions([]);
      setWizardSelectedIndex(0);
      return true;
    }

    let tier = "";
    if (value.includes("depth 2")) tier = "subagent";
    else if (value.includes("researcher")) tier = "researcher";
    else if (value.includes("coder")) tier = "coder";
    else if (value.includes("reviewer")) tier = "reviewer";
    else if (value.includes("classifier")) tier = "classifier";
    else if (value.includes("advisor")) tier = "advisor";
    else if (value.includes("Default Model")) tier = "default";
    else if (value.includes("Single Agent")) tier = "single";

    if (!tier) return true;

    const nextStep = step === 22 ? 23 : 33;
    setActiveWizard({
      type: "model",
      step: nextStep,
      data: { ...data, tier },
    });

    setWizardOptions([...MODEL_OVERRIDE_TEMPLATE_LABELS]);
    setWizardSelectedIndex(0);
    setInput("");
  } else if (step === 23 || step === 33) {
    if (value === "< Back") {
      const nextStep = step === 23 ? 22 : 32;
      setActiveWizard({
        type: "model",
        step: nextStep,
        data: { ...data },
      });
      const models: Record<string, string> = data.presetModels ? JSON.parse(data.presetModels) : {};
      setWizardOptions(getPresetOptionsList(models, consolidationStateFromData(data)));
      setWizardSelectedIndex(0);
      setInput("");
      return true;
    }

    // "Not Set" is an unnumbered action in MODEL_OVERRIDE_TEMPLATE_LABELS;
    // legacy numeric shortcuts removed to avoid colliding with provider keys.
    if (value.toLowerCase().includes("not set")) {
      const tier = data.tier || "";
      const presetModels: Record<string, string> = data.presetModels ? JSON.parse(data.presetModels) : {};
      let nextData: Record<string, string> = { ...data };
      if (tier === "consolidation") {
        nextData = { ...nextData, presetRememberLLMConsolidationModel: "" };
      } else if (tier === "subagent") {
        delete presetModels.MODEL_SINGLE_SUBAGENT;
      } else if (tier === "researcher") {
        delete presetModels.MODEL_SINGLE_SUBAGENT_RESEARCHER;
      } else if (tier === "coder") {
        delete presetModels.MODEL_SINGLE_SUBAGENT_CODER;
      } else if (tier === "reviewer") {
        delete presetModels.MODEL_SINGLE_SUBAGENT_REVIEWER;
      } else if (tier === "classifier") {
        delete presetModels.MODEL_SINGLE_SUBAGENT_CLASSIFIER;
      } else if (tier === "advisor") {
        delete presetModels.MODEL_SINGLE_SUBAGENT_ADVISOR;
      } else if (tier === "superagent") {
        delete presetModels.MODEL_SINGLE_SUPERAGENT;
        delete presetModels.MODEL_SINGLE_SUPERAGENT_VISION;
      } else if (tier === "single") {
        delete presetModels.MODEL_SINGLE;
        delete presetModels.MODEL;
      }

      const nextStep = step === 23 ? 22 : 32;
      nextData.presetModels = JSON.stringify(presetModels);
      setActiveWizard({
        type: "model",
        step: nextStep,
        data: nextData,
      });

      setWizardOptions(getPresetOptionsList(presetModels, consolidationStateFromData(nextData)));
      setWizardSelectedIndex(0);
      setInput("");
      return true;
    }

    const choice = value.toLowerCase();
    // Resolve via shared template list (single source of truth). The override
    // wizard shows the same provider list, so numeric keys map 1:1.
    const providerType = resolveProviderTemplateChoice(value) ?? "";
    if (!providerType) {
      addLine({
        type: "error",
        content: "Invalid provider type choice.",
        timestamp: now,
      });
      return true;
    }

    const nextStep = step === 23 ? 25 : 35;
    setActiveWizard({
      type: "model",
      step: nextStep,
      data: { ...data, providerType },
    });

    const profileOptions = getProfilePickerOptions(providerType);

    const opts = [
      ...profileOptions,
      `+ Configure a new ${providerType} profile`,
      "< Back"
    ];
    setWizardOptions(opts);
    setWizardAllOptions?.(opts);
    setWizardSelectedIndex(0);
    setInput("");
  } else if (step === 25 || step === 35) {
    if (value === "< Back") {
      const nextStep = step === 25 ? 23 : 33;
      setActiveWizard({
        type: "model",
        step: nextStep,
        data: { ...data },
      });
      setWizardOptions([...MODEL_OVERRIDE_TEMPLATE_LABELS]);
      setWizardSelectedIndex(0);
      setInput("");
      return true;
    }

    const providerType = data.providerType;
    if (value.startsWith("+ Configure a new")) {
      const nextModelStep = step === 25 ? 24 : 34;
      setActiveWizard({
        type: "model",
        step: 6,
        data: { ...data, isPreset: "true", returnStep: String(nextModelStep) },
      });
      setWizardOptions([]);
      setWizardSelectedIndex(0);
      setInput("");
      addLine({
        type: "system",
        content: `Configure new profile for Preset. Please enter a profile name (alphanumeric, e.g. ${providerType}_preset):`,
        timestamp: now,
      });
      return true;
    }

    const found = resolveProfileFromPicker(value, providerType, getConfiguredProviders());
    const profileName = found ? found.name : value.replace(/^\d+\.\s*/, "").split(" (key:")[0].trim();
    const resolvedApiKey = found?.apiKey || "";
    const resolvedBaseUrl = found?.baseUrl || "";

    const nextStep = step === 25 ? 24 : 34;
    setActiveWizard({
      type: "model",
      step: nextStep,
      data: { ...data, provider: profileName },
    });

    const fallbackModels = getFallbackModels(providerType as any);
    const initialOpts = [...fallbackModels, "+ Custom Model (Input manually)", "< Back"];
    setWizardOptions(initialOpts);
    setWizardAllOptions?.(initialOpts);
    setWizardSelectedIndex(0);
    setInput("");

    setWizardIsLoadingModels(true);
    fetchModelsForProvider(providerType, resolvedApiKey, resolvedBaseUrl)
      .then((fetched) => {
        if (fetched.length > 0) {
          const opts = [...fetched, "+ Custom Model (Input manually)", "< Back"];
          setWizardOptions(opts);
          setWizardAllOptions?.(opts);
        }
      })
      .catch(() => {})
      .finally(() => setWizardIsLoadingModels(false));
    setWizardAllOptions?.(initialOpts);
    setWizardSelectedIndex(0);
    setInput("");
  } else if (step === 24 || step === 34) {
    if (value === "< Back") {
      const nextStep = step === 24 ? 25 : 35;
      setActiveWizard({
        type: "model",
        step: nextStep,
        data: { ...data },
      });
      const providerType = data.providerType;
      const profileOptions = getProfilePickerOptions(providerType);
      const opts = [
        ...profileOptions,
        `+ Configure a new ${providerType} profile`,
        "< Back"
      ];
      setWizardOptions(opts);
      setWizardAllOptions?.(opts);
      setWizardSelectedIndex(0);
      setInput("");
      return true;
    }

    if (value === "+ Custom Model (Input manually)") {
      const currentOptions = wizardOptions;
      setActiveWizard({
        type: "model",
        step: 16,
        data: { ...data, isPreset: "true", prevStep: String(step), modelOptions: JSON.stringify(currentOptions) },
      });
      setWizardOptions([]);
      setWizardSelectedIndex(0);
      setInput("");
      addLine({
        type: "system",
        content: "Please enter the custom model ID manually (e.g., meta-llama/llama-3-70b-instruct):",
        timestamp: now,
      });
      return true;
    }

    const modelName = value;
    const profileName = data.provider || "";
    const tier = data.tier || "";
    
    const finalModelName = `${profileName.toLowerCase()}@${modelName}`;
    const presetModels: Record<string, string> = data.presetModels ? JSON.parse(data.presetModels) : {};
    if (tier === "consolidation") {
      const nextStep = step === 24 ? 22 : 32;
      const nextData = {
        ...data,
        presetRememberLLMConsolidation: "true",
        presetRememberLLMConsolidationModel: finalModelName,
      };
      setActiveWizard({
        type: "model",
        step: nextStep,
        data: nextData,
      });
      setWizardOptions(getPresetOptionsList(presetModels, consolidationStateFromData(nextData)));
      setWizardSelectedIndex(0);
      setInput("");
      return true;
    }
    const currentOptions = wizardOptions;

    setActiveWizard({
      type: "model",
      step: step === 24 ? 61 : 62,
      data: {
        ...data,
        tempFinalModelName: finalModelName,
        tempTier: tier,
        tempPresetModels: JSON.stringify(presetModels),
        tempStep: String(step),
        modelOptions: JSON.stringify(currentOptions),
      },
    });

    const opts = ["1. Yes", "2. No", "< Back"];
    setWizardOptions(opts);
    if (setWizardAllOptions) setWizardAllOptions(opts);
    setWizardSelectedIndex(0);
    setInput("");
    addLine({
      type: "system",
      content: `Does the model "${modelName}" support vision/image inputs?`,
      timestamp: now,
    });
  } else if (step === 30) {
    if (value === "< Back") {
      setActiveWizard({
        type: "model",
        step: 1,
        data: {},
      });
      setWizardOptions(getStep1Options());
      setWizardSelectedIndex(0);
      setInput("");
      return true;
    }
    const choice = value;
    const name = choice.split(" - ")[0].trim();
    const presets = getModelPresets(presetMode);
    const preset = presets.find(p => p.name.toLowerCase() === name.toLowerCase());
    const models = preset ? preset.models : {};
    const desc = preset ? preset.description : "";
    setActiveWizard({
      type: "model",
      step: 31,
      data: {
        ...data,
        presetName: name,
        presetDescription: desc,
        presetModels: JSON.stringify(models),
        presetRememberLLMConsolidation: preset?.rememberLLMConsolidation === false ? "false" : "true",
        presetRememberLLMConsolidationModel: preset?.rememberLLMConsolidationModel || "",
      },
    });
    setWizardOptions([]);
    setWizardSelectedIndex(0);
    setInput("");
  } else if (step === 31) {
    const desc = value.trim();
    if (desc.toLowerCase() === "< back" || desc.toLowerCase() === "back") {
      setActiveWizard({
        type: "model",
        step: 30,
        data: { ...data },
      });
      const presets = getModelPresets(presetMode);
      const customPresets = presets.filter(p => !BUILT_IN_PRESETS.some(bp => bp.name === p.name));
      const opts = [...customPresets.map(p => `${p.name} - ${p.description}`), "< Back"];
      setWizardOptions(opts);
      setWizardAllOptions?.(opts);
      setWizardSelectedIndex(0);
      setInput("");
      return true;
    }
    const updatedDesc = desc || data.presetDescription || "";
    const models: Record<string, string> = data.presetModels ? JSON.parse(data.presetModels) : {};
    const nextData = { ...data, presetDescription: updatedDesc };
    
    setActiveWizard({
      type: "model",
      step: 32,
      data: nextData
    });

    setWizardOptions(getPresetOptionsList(models, consolidationStateFromData(nextData)));
    setWizardSelectedIndex(0);
    setInput("");
  } else if (step === 40) {
    if (value === "< Back") {
      setActiveWizard({
        type: "model",
        step: 1,
        data: {},
      });
      setWizardOptions(getStep1Options());
      setWizardSelectedIndex(0);
      setInput("");
      return true;
    }
    const choice = value;
    const name = choice.split(" - ")[0].trim();
    setActiveWizard({
      type: "model",
      step: 41,
      data: { ...data, presetName: name },
    });
    setWizardOptions(["1. Yes, delete it", "2. No, cancel"]);
    setWizardSelectedIndex(0);
    setInput("");
  } else if (step === 41) {
    if (value === "< Back") {
      setActiveWizard({
        type: "model",
        step: 40,
        data: { ...data },
      });
      const presets = getModelPresets(presetMode);
      const customPresets = presets.filter(p => !BUILT_IN_PRESETS.some(bp => bp.name === p.name));
      const opts = [...customPresets.map(p => `${p.name} - ${p.description}`), "< Back"];
      setWizardOptions(opts);
      setWizardAllOptions?.(opts);
      setWizardSelectedIndex(0);
      setInput("");
      return true;
    }
    const choice = value;
    const name = data.presetName || "";
    const doDelete = choice.includes("Yes") || choice.includes("delete");
    if (doDelete) {
      try {
        const savedPath = deleteModelPreset(name, presetMode);
        addLine({
          type: "system",
          content: `Model preset "${name}" deleted successfully!\nSaved to: ${savedPath}`,
          timestamp: now,
        });
      } catch (err: any) {
        addLine({
          type: "error",
          content: `Failed to delete model preset: ${err.message}`,
          timestamp: now,
        });
      }
    } else {
      addLine({
        type: "system",
        content: `Deletion of model preset "${name}" cancelled.`,
        timestamp: now,
      });
    }
    setActiveWizard(null);
    setWizardOptions([]);
    setWizardSelectedIndex(0);
  } else if (step === 61 || step === 62) {
    if (value === "< Back") {
      const prevStep = step === 61 ? 24 : 34;
      setActiveWizard({
        type: "model",
        step: prevStep,
        data: { ...data },
      });
      const opts = data.modelOptions ? JSON.parse(data.modelOptions) : [];
      setWizardOptions(opts);
      if (setWizardAllOptions) setWizardAllOptions(opts);
      setWizardSelectedIndex(0);
      setInput("");
      return true;
    }

    const lowerVal = value.toLowerCase().trim();
    const supportsVision =
      lowerVal === "1. yes" ||
      lowerVal === "yes" ||
      lowerVal === "y" ||
      lowerVal === "ya" ||
      lowerVal === "true" ||
      lowerVal === "1" ||
      lowerVal.startsWith("1.");
    const finalModelName = data.tempFinalModelName;
    const tier = data.tempTier;
    const presetModels: Record<string, string> = data.tempPresetModels ? JSON.parse(data.tempPresetModels) : {};

    if (tier === "subagent") {
      presetModels.MODEL_SINGLE_SUBAGENT = finalModelName;
      presetModels.MODEL_SINGLE_SUBAGENT_VISION = String(supportsVision);
    } else if (tier === "researcher") {
      presetModels.MODEL_SINGLE_SUBAGENT_RESEARCHER = finalModelName;
      presetModels.MODEL_SINGLE_SUBAGENT_RESEARCHER_VISION = String(supportsVision);
    } else if (tier === "coder") {
      presetModels.MODEL_SINGLE_SUBAGENT_CODER = finalModelName;
      presetModels.MODEL_SINGLE_SUBAGENT_CODER_VISION = String(supportsVision);
    } else if (tier === "reviewer") {
      presetModels.MODEL_SINGLE_SUBAGENT_REVIEWER = finalModelName;
      presetModels.MODEL_SINGLE_SUBAGENT_REVIEWER_VISION = String(supportsVision);
    } else if (tier === "classifier") {
      presetModels.MODEL_SINGLE_SUBAGENT_CLASSIFIER = finalModelName;
      presetModels.MODEL_SINGLE_SUBAGENT_CLASSIFIER_VISION = String(supportsVision);
    } else if (tier === "advisor") {
      presetModels.MODEL_SINGLE_SUBAGENT_ADVISOR = finalModelName;
      presetModels.MODEL_SINGLE_SUBAGENT_ADVISOR_VISION = String(supportsVision);
    } else if (tier === "default") {
      presetModels.MODEL = finalModelName;
      presetModels.MODEL_VISION = String(supportsVision);
      presetModels.MODEL_SINGLE_SUPERAGENT = finalModelName;
      presetModels.MODEL_SINGLE_SUPERAGENT_VISION = String(supportsVision);
    } else if (tier === "single") {
      presetModels.MODEL_SINGLE_SUPERAGENT = finalModelName;
      presetModels.MODEL_SINGLE_SUPERAGENT_VISION = String(supportsVision);
      presetModels.MODEL_SINGLE = finalModelName;
      presetModels.MODEL_SINGLE_VISION = String(supportsVision);
      presetModels.MODEL = finalModelName;
      presetModels.MODEL_VISION = String(supportsVision);
    }

    const nextStep = step === 61 ? 22 : 32;
    setActiveWizard({
      type: "model",
      step: nextStep,
      data: { ...data, presetModels: JSON.stringify(presetModels) },
    });

    setWizardOptions(getPresetOptionsList(presetModels, consolidationStateFromData(data)));
    setWizardSelectedIndex(0);
    setInput("");
  }

  return true;
}
