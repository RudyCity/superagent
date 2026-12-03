/* Model catalogue, runtime settings and preset controls for the side panel.

   Talks to the Core configuration surface:
     GET  /api/config                   - settings, providers, presets
     POST /api/config                   - runtime settings
     GET  /api/config/provider-models   - live or built-in model catalogue
     POST /api/config/active-preset     - switch the active preset
     POST /api/config/preset            - create a preset
     POST /api/shutdown                 - stop the Core

   Public surface:
     window.SidepanelConfig.init()
     window.SidepanelConfig.fetchServerConfig(force)
     window.SidepanelConfig.saveSettings()
     window.SidepanelConfig.refreshModels()
     window.SidepanelConfig.applyPreset()
     window.SidepanelConfig.createPreset()
     window.SidepanelConfig.shutdownServer() */

window.SidepanelConfig = (function () {
  "use strict";

  var DEFAULT_SETTINGS = {
    maxIterations: 500,
    rateLimitRpm: 60,
    disableStreaming: false,
    concurrencyLimit: 0
  };
  var MIN_ITERATIONS = 1;
  var MAX_ITERATIONS = 500;
  var MAX_RPM = 100000;
  var CONFIG_FRESH_MS = 5000;

  var state = {
    initialized: false,
    loaded: false,
    loading: false,
    loadPromise: null,
    lastLoadAt: 0,
    saving: false,
    applying: false,
    creating: false,
    shuttingDown: false,
    modelsRequestId: 0,
    providers: [],
    presets: [],
    activePresetId: "",
    activeProviderId: "",
    settings: {},
    models: [],
    modelProviderId: "",
    selectedModel: ""
  };

  function byId(id) {
    return document.getElementById(id);
  }

  function errorText(error) {
    if (!error) return "unknown error";
    if (typeof error === "string") return error;
    if (error.message) return String(error.message);
    return String(error);
  }

  function toast(message, kind) {
    var text = message == null ? "" : String(message);
    if (window.SA && typeof window.SA.toast === "function") {
      window.SA.toast(text, kind || "info");
      return;
    }
    if (window.SidepanelToast && typeof window.SidepanelToast.show === "function") {
      window.SidepanelToast.show(text, kind || "info");
      return;
    }
    console.warn("[sidepanel] toast", kind || "info", text);
  }

  function getApi() {
    var api = window.SA;
    if (!api || typeof api.apiFetch !== "function") return null;
    return api;
  }

  async function readJson(response) {
    if (!response || typeof response.json !== "function") return null;
    try {
      return await response.json();
    } catch (error) {
      return null;
    }
  }

  function failureMessage(data, response) {
    if (data && typeof data === "object") {
      if (data.error) return String(data.error);
      if (data.message) return String(data.message);
    }
    if (response && typeof response.status === "number") return "HTTP " + response.status;
    return "request failed";
  }

  function setStatus(message) {
    var target = byId("model-catalog-status");
    if (!target) return;
    var text = message == null ? "" : String(message);
    if (target.textContent !== text) target.textContent = text;
  }

  function setButtonBusy(button, busy, busyLabel) {
    if (!button) return;
    if (busy) {
      button.dataset.idleLabel = button.textContent;
      button.disabled = true;
      if (busyLabel) button.textContent = busyLabel;
      return;
    }
    button.disabled = false;
    if (button.dataset.idleLabel !== undefined) {
      button.textContent = button.dataset.idleLabel;
      delete button.dataset.idleLabel;
    }
  }

  function refreshSelect(target) {
    var api = window.SidepanelSelect;
    if (!api || typeof api.refresh !== "function") return;
    try {
      api.refresh(target);
    } catch (error) {
      console.warn("[config] select refresh failed", error);
    }
  }

  function refreshSelects() {
    window.SidepanelSelect?.refresh();
  }

  function fillSelect(select, items, preferred) {
    if (!select) return "";
    while (select.firstChild) select.removeChild(select.firstChild);
    var entries = Array.isArray(items) && items.length ? items : [{ value: "", label: "None available" }];
    var preferredValue = preferred === undefined || preferred === null ? "" : String(preferred);
    var matched = false;

    for (var i = 0; i < entries.length; i += 1) {
      var raw = entries[i];
      var item = raw && typeof raw === "object" ? raw : { value: raw, label: String(raw) };
      var value = item.value === undefined || item.value === null ? "" : String(item.value);
      var option = document.createElement("option");
      option.value = value;
      option.textContent = item.label === undefined || item.label === null ? value : String(item.label);
      if (item.title) option.title = String(item.title);
      if (item.disabled) option.disabled = true;
      select.appendChild(option);
      if (value === preferredValue) matched = true;
    }

    var firstValue = select.options.length ? select.options[0].value : "";
    select.value = matched ? preferredValue : firstValue;
    return select.value;
  }

  function modelNameForPreset(preset) {
    if (!preset || typeof preset !== "object") return "";
    var models = preset.models;
    if (!models || typeof models !== "object") return "";
    var direct = models.superagent || models.master;
    if (direct && typeof direct === "object" && direct.model) return String(direct.model);
    var keys = Object.keys(models);
    for (var i = 0; i < keys.length; i += 1) {
      var tier = models[keys[i]];
      if (tier && typeof tier === "object" && tier.model) return String(tier.model);
    }
    return "";
  }

  function presetItems(presets) {
    var items = [];
    (presets || []).forEach(function (preset) {
      if (!preset || typeof preset !== "object") return;
      var id = preset.id || preset.name;
      if (!id) return;
      var name = preset.name ? String(preset.name) : String(id);
      var model = modelNameForPreset(preset);
      items.push({
        value: String(id),
        label: model ? name + " (" + model + ")" : name,
        title: preset.description ? String(preset.description) : name
      });
    });
    return items;
  }

  function providerItems(providers) {
    var items = [];
    (providers || []).forEach(function (provider) {
      if (!provider || typeof provider !== "object") return;
      var id = provider.id || provider.name;
      if (!id) return;
      var name = provider.name ? String(provider.name) : String(id);
      var kind = provider.provider || provider.type || "custom";
      items.push({ value: String(id), label: name + " (" + String(kind) + ")", title: name });
    });
    return items;
  }

  function compactPath(path) {
    var value = String(path == null ? "" : path);
    var parts = value.split(/[\\/]+/).filter(function (part) {
      return part !== "";
    });
    if (parts.length <= 2) return value;
    return "\u2026/" + parts.slice(-2).join("/");
  }

  function populatePresetSelects(presets, activePresetId) {
    var items = presetItems(presets);
    var preferred = activePresetId ? String(activePresetId) : items.length ? items[0].value : "";
    fillSelect(byId("model-preset"), items, preferred);
    fillSelect(byId("quick-preset-select"), items, preferred);
    fillSelect(byId("input-preset-select"), items, preferred);
  }

  function populateProviderSelect(providers, activeProviderId) {
    var items = providerItems(providers);
    var preferred = activeProviderId ? String(activeProviderId) : items.length ? items[0].value : "";
    var selected = fillSelect(byId("model-provider-select"), items, preferred);
    state.activeProviderId = selected || "";
  }

  function populateWorkspaceSelect(directories) {
    var select = byId("quick-workspace-select");
    if (!select) return;
    var items = [];
    (directories || []).forEach(function (directory) {
      if (typeof directory !== "string" || !directory.trim()) return;
      items.push({ value: directory, label: compactPath(directory), title: directory });
    });
    var workspace = window.SA && typeof window.SA.workspace === "string" ? window.SA.workspace : "";
    var hasWorkspace = items.some(function (item) {
      return item.value === workspace;
    });
    fillSelect(select, items.length ? items : [{ value: "", label: "No workspaces yet" }],
      hasWorkspace ? workspace : items.length ? items[0].value : "");
  }

  function applyConcurrency(value) {
    var select = byId("setting-concurrency");
    if (!select) return;
    var limit = Number(value);
    if (!Number.isFinite(limit) || limit < 0) limit = DEFAULT_SETTINGS.concurrencyLimit;
    limit = Math.floor(limit);

    var autoOption = null;
    for (var i = 0; i < select.options.length; i += 1) {
      if (select.options[i].value === "0") {
        autoOption = select.options[i];
        break;
      }
    }
    if (!autoOption) {
      autoOption = document.createElement("option");
      autoOption.value = "0";
      autoOption.textContent = "Auto (unlimited)";
      select.insertBefore(autoOption, select.firstChild);
    }
    if (limit > 0) {
      var present = false;
      for (var j = 0; j < select.options.length; j += 1) {
        if (select.options[j].value === String(limit)) {
          present = true;
          break;
        }
      }
      if (!present) {
        var custom = document.createElement("option");
        custom.value = String(limit);
        custom.textContent = String(limit);
        select.appendChild(custom);
      }
    }
    select.value = String(limit);
  }

  function applyRuntimeSettings(settings) {
    var source = settings && typeof settings === "object" ? settings : {};

    var maxInput = byId("setting-max-iterations");
    if (maxInput && document.activeElement !== maxInput) {
      var maxIterations = Number(source.maxIterations);
      maxInput.value = String(Number.isFinite(maxIterations) && maxIterations > 0
        ? Math.floor(maxIterations)
        : DEFAULT_SETTINGS.maxIterations);
    }

    var rpmInput = byId("setting-rpm");
    if (rpmInput && document.activeElement !== rpmInput) {
      var rpm = Number(source.rateLimitRpm);
      rpmInput.value = String(Number.isFinite(rpm) && rpm >= 0 ? Math.floor(rpm) : DEFAULT_SETTINGS.rateLimitRpm);
    }

    var streamingInput = byId("setting-disable-streaming");
    if (streamingInput) streamingInput.checked = Boolean(source.disableStreaming);

    applyConcurrency(source.concurrencyLimit);
    refreshSelect("setting-concurrency");
  }

  function currentProviderId() {
    var select = byId("model-provider-select");
    if (select && select.value) return select.value;
    return state.activeProviderId || "";
  }

  function presetLabel(presetId) {
    var found = null;
    (state.presets || []).forEach(function (preset) {
      if (found || !preset || typeof preset !== "object") return;
      var id = preset.id || preset.name;
      if (id && String(id) === String(presetId)) found = preset;
    });
    if (found && found.name) return String(found.name);
    return String(presetId || "");
  }

  async function loadProviderModels(providerId) {
    var api = getApi();
    var id = typeof providerId === "string" ? providerId : currentProviderId();
    if (!api) {
      setStatus("Core connection is not ready");
      return null;
    }

    state.modelsRequestId += 1;
    var requestId = state.modelsRequestId;
    setStatus("Loading models\u2026");

    try {
      var path = "/api/config/provider-models" + (id ? "?providerId=" + encodeURIComponent(id) : "");
      var response = await api.apiFetch(path);
      var data = await readJson(response);
      if (requestId !== state.modelsRequestId) return null;
      if (!response.ok) {
        setStatus("Catalogue unavailable: " + failureMessage(data, response));
        return null;
      }

      var models = [];
      if (data && Array.isArray(data.models)) {
        data.models.forEach(function (model) {
          if (typeof model === "string" && model.trim()) models.push(model);
        });
      }

      state.models = models;
      state.modelProviderId = id || "";
      var select = byId("model-catalog-select");
      var previous = select && select.value ? select.value : state.selectedModel;
      var preferred = models.indexOf(previous) >= 0 ? previous : models.length ? models[0] : "";
      fillSelect(select, models.map(function (model) {
        return { value: model, label: model };
      }), preferred);
      state.selectedModel = select ? select.value : preferred;
      refreshSelect("model-catalog-select");

      var failure = data && data.error ? String(data.error) : "";
      if (failure) {
        setStatus("Catalogue error: " + failure);
      } else {
        setStatus(models.length + " models \u00b7 " +
          (data && data.isRealFetched ? "live catalogue" : "built-in catalogue"));
      }
      return models;
    } catch (error) {
      if (requestId === state.modelsRequestId) {
        setStatus("Catalogue request failed: " + errorText(error));
      }
      return null;
    }
  }

  async function loadServerConfig() {
    var api = getApi();
    if (!api) {
      setStatus("Core connection is not ready");
      return null;
    }

    var response = await api.apiFetch("/api/config");
    var data = await readJson(response);
    if (!response.ok) {
      setStatus("Config unavailable: " + failureMessage(data, response));
      return null;
    }

    var snapshot = data && typeof data === "object" ? data : {};
    var settings = snapshot.settings && typeof snapshot.settings === "object" ? snapshot.settings : {};
    var providers = Array.isArray(snapshot.providers) ? snapshot.providers : [];
    var presets = snapshot.presets && Array.isArray(snapshot.presets.single) ? snapshot.presets.single : [];
    var activePresetId = snapshot.activePresetId && typeof snapshot.activePresetId.single === "string"
      ? snapshot.activePresetId.single
      : "";
    var activeProviderId = typeof snapshot.activeProviderProfileId === "string"
      ? snapshot.activeProviderProfileId
      : "";

    state.settings = settings;
    state.providers = providers;
    state.presets = presets;
    state.activePresetId = activePresetId;
    state.activeProviderId = activeProviderId;

    populatePresetSelects(presets, activePresetId);
    populateProviderSelect(providers, activeProviderId);
    populateWorkspaceSelect(Array.isArray(snapshot.trustedDirectories) ? snapshot.trustedDirectories : []);
    applyRuntimeSettings(settings);
    refreshSelects();

    state.loaded = true;
    state.lastLoadAt = Date.now();

    var providerId = currentProviderId();
    if (providerId && (state.modelProviderId !== providerId || state.models.length === 0)) {
      void loadProviderModels(providerId);
    } else if (!providerId) {
      setStatus("No providers configured");
    }
    return settings;
  }

  function fetchServerConfig(force) {
    if (state.loading) return state.loadPromise || Promise.resolve(state.settings);
    var now = Date.now();
    if (!force && state.loaded && now - state.lastLoadAt < CONFIG_FRESH_MS) {
      return Promise.resolve(state.settings);
    }
    state.loading = true;
    state.loadPromise = loadServerConfig()
      .catch(function (error) {
        setStatus("Config unavailable: " + errorText(error));
        if (force) toast("Config refresh failed: " + errorText(error), "error");
        return null;
      })
      .then(function (result) {
        state.loading = false;
        state.loadPromise = null;
        return result;
      });
    return state.loadPromise;
  }

  function normalizeSettingInput(id) {
    if (id === "setting-concurrency") {
      refreshSelect(id);
      return;
    }
    var input = byId(id);
    if (!input) return;
    var value = Number(input.value);
    if (!Number.isFinite(value)) {
      input.value = String(id === "setting-max-iterations" ? MIN_ITERATIONS : 0);
      return;
    }
    var minimum = id === "setting-max-iterations" ? MIN_ITERATIONS : 0;
    var maximum = id === "setting-max-iterations" ? MAX_ITERATIONS : MAX_RPM;
    input.value = String(Math.max(minimum, Math.min(maximum, Math.floor(value))));
  }

  function collectSettings() {
    var fallback = state.settings && typeof state.settings === "object" ? state.settings : {};
    var maxInput = byId("setting-max-iterations");
    var rpmInput = byId("setting-rpm");
    var streamingInput = byId("setting-disable-streaming");
    var concurrencyInput = byId("setting-concurrency");

    var maxIterations = maxInput ? Number(maxInput.value) : NaN;
    if (!Number.isFinite(maxIterations) || maxIterations < MIN_ITERATIONS) maxIterations = Number(fallback.maxIterations);
    if (!Number.isFinite(maxIterations) || maxIterations < MIN_ITERATIONS) maxIterations = DEFAULT_SETTINGS.maxIterations;
    maxIterations = Math.min(MAX_ITERATIONS, Math.floor(maxIterations));

    var rateLimitRpm = rpmInput ? Number(rpmInput.value) : NaN;
    if (!Number.isFinite(rateLimitRpm) || rateLimitRpm < 0) rateLimitRpm = Number(fallback.rateLimitRpm);
    if (!Number.isFinite(rateLimitRpm) || rateLimitRpm < 0) rateLimitRpm = DEFAULT_SETTINGS.rateLimitRpm;
    rateLimitRpm = Math.min(MAX_RPM, Math.floor(rateLimitRpm));

    var concurrencyLimit = concurrencyInput ? Number(concurrencyInput.value) : NaN;
    if (!Number.isFinite(concurrencyLimit) || concurrencyLimit < 0) concurrencyLimit = Number(fallback.concurrencyLimit);
    if (!Number.isFinite(concurrencyLimit) || concurrencyLimit < 0) concurrencyLimit = DEFAULT_SETTINGS.concurrencyLimit;
    concurrencyLimit = Math.floor(concurrencyLimit);

    return {
      maxIterations: maxIterations,
      rateLimitRpm: rateLimitRpm,
      disableStreaming: streamingInput ? Boolean(streamingInput.checked) : Boolean(fallback.disableStreaming),
      concurrencyLimit: concurrencyLimit
    };
  }

  async function saveSettings() {
    if (state.saving) return;
    var api = getApi();
    if (!api) {
      toast("Core connection is not ready", "warning");
      return;
    }

    var button = byId("btn-save-settings");
    var settings = collectSettings();
    state.saving = true;
    setButtonBusy(button, true, "Saving\u2026");

    try {
      var response = await api.apiFetch("/api/config", {
        method: "POST",
        body: JSON.stringify({ settings: settings })
      });
      var data = await readJson(response);
      if (!response.ok) throw new Error(failureMessage(data, response));
      state.settings = Object.assign({}, state.settings, settings);
      state.lastLoadAt = 0;
      toast("Settings saved", "success");
      void fetchServerConfig(true);
    } catch (error) {
      toast("Settings not saved: " + errorText(error), "error");
    } finally {
      state.saving = false;
      setButtonBusy(button, false);
    }
  }

  async function refreshModels() {
    var providerId = currentProviderId();
    if (!providerId) {
      setStatus("No providers configured");
      return null;
    }
    return loadProviderModels(providerId);
  }

  async function applyPreset() {
    if (state.applying) return;
    var api = getApi();
    if (!api) {
      toast("Core connection is not ready", "warning");
      return;
    }

    var select = byId("model-preset");
    var presetId = select ? select.value : "";
    if (!presetId) {
      toast("Pick a preset before applying", "warning");
      return;
    }

    var button = byId("btn-apply-preset");
    state.applying = true;
    setButtonBusy(button, true, "Applying\u2026");

    try {
      var response = await api.apiFetch("/api/config/active-preset", {
        method: "POST",
        body: JSON.stringify({ presetId: presetId })
      });
      var data = await readJson(response);
      if (!response.ok) throw new Error(failureMessage(data, response));
      var applied = data && data.activePresetId && data.activePresetId.single
        ? String(data.activePresetId.single)
        : String(presetId);
      state.activePresetId = applied;
      toast("Active preset: " + presetLabel(applied), "success");
      await fetchServerConfig(true);
    } catch (error) {
      toast("Preset not applied: " + errorText(error), "error");
    } finally {
      state.applying = false;
      setButtonBusy(button, false);
    }
  }

  async function createPreset() {
    if (state.creating) return;
    var nameInput = byId("new-preset-name");
    var modelSelect = byId("model-catalog-select");
    var providerSelect = byId("model-provider-select");
    var name = nameInput && nameInput.value ? nameInput.value.trim() : "";

    if (!name) {
      toast("Enter a preset name first", "warning");
      if (nameInput) {
        nameInput.setAttribute("aria-invalid", "true");
        nameInput.focus();
      }
      return;
    }
    var model = modelSelect ? modelSelect.value : "";
    if (!model) {
      toast("Pick a model before creating a preset", "warning");
      return;
    }

    var api = getApi();
    if (!api) {
      toast("Core connection is not ready", "warning");
      return;
    }

    var providerProfileId = providerSelect ? providerSelect.value : "";
    var button = byId("btn-create-preset");
    state.creating = true;
    setButtonBusy(button, true, "Creating\u2026");

    try {
      var description = "Created from the side panel model catalogue" +
        (providerProfileId ? " (" + providerProfileId + ")" : "") + ".";
      var payload = {
        preset: {
          name: name,
          description: description,
          models: {
            superagent: {
              model: model,
              providerProfileId: providerProfileId
            }
          }
        }
      };
      var response = await api.apiFetch("/api/config/preset", {
        method: "POST",
        body: JSON.stringify(payload)
      });
      var data = await readJson(response);
      if (!response.ok) throw new Error(failureMessage(data, response));
      toast('Preset "' + name + '" saved', "success");
      if (nameInput) {
        nameInput.value = "";
        nameInput.removeAttribute("aria-invalid");
      }
      await fetchServerConfig(true);
    } catch (error) {
      toast("Preset not saved: " + errorText(error), "error");
    } finally {
      state.creating = false;
      setButtonBusy(button, false);
    }
  }

  async function shutdownServer() {
    if (state.shuttingDown) return;
    var api = getApi();
    if (!api) {
      toast("Core connection is not ready", "warning");
      return;
    }

    var button = byId("btn-shutdown-server");
    state.shuttingDown = true;
    setButtonBusy(button, true, "Stopping\u2026");

    try {
      var response = await api.apiFetch("/api/shutdown", { method: "POST" });
      if (response.status !== 200) {
        var data = await readJson(response);
        throw new Error(failureMessage(data, response));
      }
      toast("Core stopping\u2026", "warning");
    } catch (error) {
      toast("Core did not stop: " + errorText(error), "error");
    } finally {
      state.shuttingDown = false;
      setButtonBusy(button, false);
    }
  }

  function onTab(name) {
    if (name !== "chat") return;
    if (!state.loaded) {
      void fetchServerConfig(false);
      return;
    }
    refreshSelects();
  }

  function listen(id, eventName, handler) {
    var element = byId(id);
    if (!element) return;
    element.addEventListener(eventName, handler);
  }

  function init() {
    if (!state.initialized) {
      state.initialized = true;

      listen("btn-save-settings", "click", function () {
        void saveSettings();
      });
      listen("btn-refresh-models", "click", function () {
        void refreshModels();
      });
      listen("btn-apply-preset", "click", function () {
        void applyPreset();
      });
      listen("btn-create-preset", "click", function () {
        void createPreset();
      });
      listen("btn-shutdown-server", "click", function () {
        void shutdownServer();
      });

      var providerSelect = byId("model-provider-select");
      if (providerSelect) {
        providerSelect.addEventListener("change", function () {
          state.activeProviderId = providerSelect.value;
          void loadProviderModels(providerSelect.value);
        });
      }

      var presetSelect = byId("model-preset");
      if (presetSelect) {
        presetSelect.addEventListener("change", function () {
          state.activePresetId = presetSelect.value;
        });
      }

      var catalogSelect = byId("model-catalog-select");
      if (catalogSelect) {
        catalogSelect.addEventListener("change", function () {
          state.selectedModel = catalogSelect.value;
        });
      }

      var nameInput = byId("new-preset-name");
      if (nameInput) {
        nameInput.addEventListener("keydown", function (event) {
          if (event.key === "Enter") {
            event.preventDefault();
            void createPreset();
          }
        });
        nameInput.addEventListener("input", function () {
          nameInput.removeAttribute("aria-invalid");
        });
      }

      ["setting-max-iterations", "setting-rpm", "setting-concurrency", "setting-disable-streaming"].forEach(function (id) {
        var input = byId(id);
        if (!input) return;
        input.addEventListener("change", function () {
          normalizeSettingInput(id);
        });
      });

      if (window.SA && typeof window.SA.on === "function") window.SA.on("tab", onTab);
    }

    void fetchServerConfig(false);
    return state;
  }

  return {
    init: init,
    fetchServerConfig: fetchServerConfig,
    saveSettings: saveSettings,
    refreshModels: refreshModels,
    applyPreset: applyPreset,
    createPreset: createPreset,
    shutdownServer: shutdownServer
  };
})();
