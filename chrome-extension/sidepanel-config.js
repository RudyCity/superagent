// Model catalogue and preset controls for the SidePanel settings modal.
// Wraps the existing core endpoints:
//   GET  /api/config                  -> providers, activePresetId
//   GET  /api/config/provider-models  -> live or built-in model list
//   POST /api/config/active-preset    -> switch the active preset
//   POST /api/config/preset           -> create/replace a preset

window.SidepanelConfig = (function () {
  let providers = [];
  let activeProviderId = "";
  let loading = false;

  function el(id) {
    return document.getElementById(id);
  }

  function setStatus(text) {
    const target = el("model-catalog-status");
    if (target) target.textContent = text;
  }

  function fillSelect(select, items, selectedValue) {
    if (!select) return;
    select.textContent = "";
    items.forEach(function (item) {
      const option = document.createElement("option");
      option.value = item.value;
      option.textContent = item.label;
      select.appendChild(option);
    });
    if (selectedValue) select.value = selectedValue;
  }

  async function loadProviders() {
    if (loading) return;
    loading = true;
    try {
      const res = await fetch(BASE_URL + "/api/config");
      if (!res.ok) throw new Error("HTTP " + res.status);
      const data = await res.json();
      providers = Array.isArray(data.providers) ? data.providers : [];
      activeProviderId = data.activeProviderProfileId ||
        (providers[0] && (providers[0].id || providers[0].name)) || "";
      fillSelect(
        el("model-provider-select"),
        providers.map(function (provider) {
          const id = provider.id || provider.name || "";
          const kind = provider.provider || provider.type || "custom";
          return { value: id, label: (provider.name || id) + " (" + kind + ")" };
        }),
        activeProviderId
      );
      await loadModels(activeProviderId);
    } catch (err) {
      setStatus("Could not load providers: " + err.message);
    } finally {
      loading = false;
    }
  }

  async function loadModels(providerId) {
    setStatus("Loading models...");
    try {
      const query = providerId ? "?providerId=" + encodeURIComponent(providerId) : "";
      const res = await fetch(BASE_URL + "/api/config/provider-models" + query);
      if (!res.ok) throw new Error("HTTP " + res.status);
      const data = await res.json();
      const models = Array.isArray(data.models) ? data.models : [];
      fillSelect(
        el("model-catalog-select"),
        models.map(function (model) { return { value: model, label: model }; }),
        models[0]
      );
      const notes = [models.length + " model(s)"];
      notes.push(data.isRealFetched ? "live from provider" : "built-in defaults");
      if (data.fetchError) notes.push("fetch error: " + data.fetchError);
      setStatus(notes.join(" · "));
    } catch (err) {
      setStatus("Model catalogue unavailable: " + err.message);
    }
  }

  async function applyPreset() {
    const presetSelect = el("model-preset");
    const presetId = presetSelect ? presetSelect.value : "";
    if (!presetId) {
      setStatus("Pick a preset in the list above first.");
      return;
    }
    try {
      const res = await fetch(BASE_URL + "/api/config/active-preset", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ presetId: presetId }),
      });
      const data = await res.json().catch(function () { return {}; });
      if (!res.ok) throw new Error(data.error || "HTTP " + res.status);
      const applied = data.activePresetId && data.activePresetId.single ? data.activePresetId.single : presetId;
      setStatus("Active preset: " + applied);
      if (typeof fetchServerConfig === "function") await fetchServerConfig(true);
    } catch (err) {
      setStatus("Apply failed: " + err.message);
    }
  }

  async function createPreset() {
    const nameInput = el("new-preset-name");
    const modelSelect = el("model-catalog-select");
    const providerSelect = el("model-provider-select");
    const name = nameInput ? nameInput.value.trim() : "";
    const model = modelSelect ? modelSelect.value : "";
    const providerProfileId = providerSelect ? providerSelect.value : "";
    if (!name) {
      setStatus("Preset name is required.");
      return;
    }
    if (!model) {
      setStatus("Pick a model from the catalogue first.");
      return;
    }
    try {
      const res = await fetch(BASE_URL + "/api/config/preset", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          preset: {
            name: name,
            description: "Created from the sidepanel model catalogue (" + model + ").",
            models: { superagent: { model: model, providerProfileId: providerProfileId } },
          },
        }),
      });
      const data = await res.json().catch(function () { return {}; });
      if (!res.ok) throw new Error(data.error || "HTTP " + res.status);
      setStatus('Preset "' + name + '" saved. Activate it from the preset list.');
      if (nameInput) nameInput.value = "";
      if (typeof fetchServerConfig === "function") await fetchServerConfig(true);
    } catch (err) {
      setStatus("Save failed: " + err.message);
    }
  }

  function init() {
    const providerSelect = el("model-provider-select");
    if (providerSelect) {
      providerSelect.addEventListener("change", function () {
        void loadModels(providerSelect.value);
      });
    }
    const refreshBtn = el("btn-refresh-models");
    if (refreshBtn) {
      refreshBtn.addEventListener("click", function () {
        void loadModels(providerSelect ? providerSelect.value : "");
      });
    }
    const applyBtn = el("btn-apply-preset");
    if (applyBtn) applyBtn.addEventListener("click", applyPreset);
    const createBtn = el("btn-create-preset");
    if (createBtn) createBtn.addEventListener("click", createPreset);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }

  return {
    reload: loadProviders,
    refreshModels: function () {
      return loadModels(providerSelectValue());
    },
  };

  function providerSelectValue() {
    const select = el("model-provider-select");
    return select ? select.value : "";
  }
})();
