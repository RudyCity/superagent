const BASE_URL = "http://localhost:7888";
const MAX_SAVED_WORKSPACES = 100;

let eventSource = null;
let currentAgentMessageElement = null;
let currentReasoningElement = null;
let currentActiveToolElement = null;
let taskPollInterval = null;
let agentJobStartTime = null;
let streamStartTime = null;
let streamCharCount = 0;

let pendingPermissionId = null;
let pendingPermissionSessionId = null;
let pendingQuestionId = null;
let selectedQuestionOption = null;
let currentIsMultiSelect = false;
let currentQuestionIsArray = false;
let apiToken = "";
let currentMode = "single";
let workspaceDropdownOpen = false;
window.isWaitingForAgentStart = false;
window.currentSessionId = null;


let extensionClientId = "";
let extensionWindowId = "";
const extensionSource = "sidepanel";
window.extensionProfileName = "";

// Config state
let serverPresets = null;
let serverActivePresetId = null;
let advancedSettingsOpen = false;
let wasOffline = true;

// Local fetch wrapper to append API token and active workspace path
const originalFetch = window.fetch;
window.fetch = async (url, options = {}) => {
  // Never forward privileged backend headers to another origin.
  const targetUrl = new URL(typeof url === "string" ? url : url.url, window.location.href);
  if (targetUrl.origin !== new URL(BASE_URL).origin) {
    return originalFetch(url, options);
  }
  const headers = new Headers(options.headers || (url instanceof Request ? url.headers : undefined));
  headers.set("X-Client-Mode", "chrome-extension");
  if (apiToken) headers.set("Authorization", `Bearer ${apiToken}`);
  if (window.currentSessionId) headers.set("X-Session-Id", window.currentSessionId);
  const activeWorkspaceText = document.getElementById("active-workspace-text");
  const workspacePath = activeWorkspaceText ? activeWorkspaceText.textContent : "";
  if (workspacePath && workspacePath !== "Not Selected") {
    headers.set("X-Workspace-Path", workspacePath);
  }
  const response = await originalFetch(url, { ...options, headers });
  if (response.status === 401 || response.status === 403) {
    if (typeof handleAuthFailure === "function") handleAuthFailure(response.status);
  }
  return response;
};

// UI Elements
const statusBadge = document.getElementById("connection-status");
const setupScreen = document.getElementById("setup-screen");
const workspaceScreen = document.getElementById("workspace-screen");

const workspacePathInput = document.getElementById("workspace-path");
const apiTokenInput = document.getElementById("api-token");
const rememberTokenInput = document.getElementById("remember-token");
const btnInit = document.getElementById("btn-init");
const btnBrowse = document.getElementById("btn-browse");
const recentWorkspacesContainer = document.getElementById("recent-workspaces-container");
const recentWorkspacesList = document.getElementById("recent-workspaces-list");

const activeWorkspaceText = document.getElementById("active-workspace-text");
const activeModeText = document.getElementById("active-mode-text");

const chatMessages = document.getElementById("chat-messages");
const chatInput = document.getElementById("chat-input");
const btnSend = document.getElementById("btn-send");
const processingIndicator = document.getElementById("processing-indicator");
const processingText = document.getElementById("processing-text");

const chatTasksContainer = document.getElementById("chat-tasks-container");
const chatTasksList = document.getElementById("chat-tasks-list");
const chatAgentsSection = document.getElementById("chat-agents-section");
const chatAgentsList = document.getElementById("chat-agents-list");

const permissionOverlay = document.getElementById("permission-overlay");
const permissionTool = document.getElementById("permission-tool");
const permissionDesc = document.getElementById("permission-desc");
const btnApproveOnce = document.getElementById("btn-approve-once");
const btnApproveSession = document.getElementById("btn-approve-session");
const btnDenyPermission = document.getElementById("btn-deny-permission");

const questionOverlay = document.getElementById("question-overlay");
const questionTitle = document.getElementById("question-title");
const questionOptionsContainer = document.getElementById("question-options-container");
const questionCustomContainer = document.getElementById("question-custom-container");
const questionCustomInput = document.getElementById("question-custom-input");
const btnSubmitAnswer = document.getElementById("btn-submit-answer");

const planOverlay = document.getElementById("plan-overlay");
const btnApprovePlan = document.getElementById("btn-approve-plan");
const btnRejectPlan = document.getElementById("btn-reject-plan");


const btnNewChat = document.getElementById("btn-new-chat");
const chatHistoryList = document.getElementById("chat-history-list");

const btnSwitchWorkspace = document.getElementById("btn-switch-workspace");
const workspaceDropdown = document.getElementById("workspace-dropdown");
const savedWorkspacesList = document.getElementById("saved-workspaces-list");
const btnNewWorkspace = document.getElementById("btn-new-workspace");

const btnHeaderSettings = document.getElementById("btn-header-settings");
const settingsOverlay = document.getElementById("settings-overlay");
const btnCloseSettings = document.getElementById("btn-close-settings");
const btnSaveSettings = document.getElementById("btn-save-settings");
const btnShutdownServer = document.getElementById("btn-shutdown-server");

const tabWorkspace = document.getElementById("tab-workspace");
const tabHistory = document.getElementById("tab-history");
const tabMacros = document.getElementById("tab-macros");
const tabVision = document.getElementById("tab-vision");
const tabAdvisor = document.getElementById("tab-advisor");

const viewWorkspace = document.getElementById("view-workspace");
const viewChat = document.getElementById("view-chat");
const viewHistory = document.getElementById("view-history");
const viewMacros = document.getElementById("view-macros");
const viewVision = document.getElementById("view-vision");
const viewAdvisor = document.getElementById("view-advisor");

const btnRefreshHistory = document.getElementById("btn-refresh-history-sidebar");
const modelPresetSelect = document.getElementById("model-preset");
const settingDisableStreaming = document.getElementById("setting-disable-streaming");
const settingConcurrency = document.getElementById("setting-concurrency");
const settingMaxIterations = document.getElementById("setting-max-iterations");
const settingRpm = document.getElementById("setting-rpm");

// Initialize View
document.addEventListener("DOMContentLoaded", () => {
  // Sidebar Draggable Resizer Logic
  const leftSidebarElement = document.getElementById("left-sidebar");
  const resizerElement = document.getElementById("sidebar-resizer");

  if (leftSidebarElement && resizerElement) {
    chrome.storage.local.get(["leftSidebarWidth"], (res) => {
      if (res.leftSidebarWidth) {
        leftSidebarElement.style.width = res.leftSidebarWidth + "px";
      }
    });

    let isResizing = false;

    resizerElement.addEventListener("mousedown", () => {
      isResizing = true;
      document.body.classList.add("select-none");
      document.body.style.cursor = "col-resize";
    });

    document.addEventListener("mousemove", (e) => {
      if (!isResizing) return;
      const activityBarWidth = 48;
      const newWidth = Math.max(120, Math.min(380, e.clientX - activityBarWidth));
      leftSidebarElement.style.width = newWidth + "px";
    });

    document.addEventListener("mouseup", () => {
      if (isResizing) {
        isResizing = false;
        document.body.classList.remove("select-none");
        document.body.style.cursor = "";
        const currentWidth = parseInt(leftSidebarElement.style.width, 10);
        if (currentWidth) {
          chrome.storage.local.set({ leftSidebarWidth: currentWidth });
        }
      }
    });
  }



  chrome.storage.session.get(["apiToken"], (sessionResult) => {
    if (sessionResult.apiToken) {
      apiToken = sessionResult.apiToken;
      apiTokenInput.value = apiToken;
    }
    chrome.storage.local.get(["rememberToken", "savedApiToken", "lastMode", "chatAutoScroll", "chatMessageLimit", "maxExplorerFiles", "extensionProfileName"], (result) => {
      if (rememberTokenInput) rememberTokenInput.checked = result.rememberToken === true;
      if (!apiToken && result.rememberToken && result.savedApiToken) {
        apiToken = result.savedApiToken;
        apiTokenInput.value = apiToken;
        chrome.storage.session.set({ apiToken });
      }
      currentMode = "single";
      const radio = document.querySelector('input[name="agent-mode"][value="single"]');
      if (radio) radio.checked = true;

      // Initialize auto scroll & limit settings
      window.chatAutoScroll = result.chatAutoScroll !== false;
      window.chatMessageLimit = result.chatMessageLimit || 100;
      window.maxExplorerFiles = result.maxExplorerFiles || 500;
      window.extensionProfileName = result.extensionProfileName || "";

      const autoScrollCheckbox = document.getElementById("chat-auto-scroll");
      if (autoScrollCheckbox) {
        autoScrollCheckbox.checked = window.chatAutoScroll;
        autoScrollCheckbox.addEventListener("change", (e) => {
          window.chatAutoScroll = e.target.checked;
          chrome.storage.local.set({ chatAutoScroll: e.target.checked });
        });
      }

      const msgLimitInput = document.getElementById("setting-msg-limit");
      if (msgLimitInput) msgLimitInput.value = window.chatMessageLimit;

      const filesLimitInput = document.getElementById("setting-files-limit");
      if (filesLimitInput) filesLimitInput.value = window.maxExplorerFiles;

      const profileNameInput = document.getElementById("setting-profile-name");
      if (profileNameInput) profileNameInput.value = window.extensionProfileName;

      // The panel opens straight into chat: probe the core, restore the token
      // and resume the last session without asking the user to press anything.
      void bootSidepanel();
    });
  });

  // Event-driven status monitoring replaces the old one-second poll.
  startStatusMonitor();



  // Initialize Preset Select Event Listeners
  const quickPresetSelect = document.getElementById("quick-preset-select");
  if (quickPresetSelect) {
    quickPresetSelect.addEventListener("change", (e) => {
      if (typeof changeActivePreset === "function") {
        changeActivePreset(e.target.value);
      }
    });
  }

  const inputPresetSelect = document.getElementById("input-preset-select");
  if (inputPresetSelect) {
    inputPresetSelect.addEventListener("change", (e) => {
      if (typeof changeActivePreset === "function") {
        changeActivePreset(e.target.value);
      }
    });
  }



  // Buttons Event Listeners
  btnInit.addEventListener("click", connectWithToken);
  const btnRetryConnect = document.getElementById("btn-retry-connect");
  if (btnRetryConnect) {
    btnRetryConnect.addEventListener("click", () => { void bootSidepanel(true); });
  }
  const btnToggleToken = document.getElementById("btn-toggle-token");
  if (btnToggleToken) {
    btnToggleToken.addEventListener("click", () => {
      const panel = document.getElementById("token-panel");
      if (panel) panel.classList.toggle("hidden");
    });
  }
  btnBrowse.addEventListener("click", browseWorkspaceFolder);
  btnSend.addEventListener("click", () => {
    if (btnSend.dataset.state === "stop") {
      abortExecution();
    } else {
      sendChatMessage();
    }
  });
  chatInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      if (btnSend.dataset.state !== "stop") {
        sendChatMessage();
      }
    }
  });

  btnApproveOnce.addEventListener("click", () => resolvePermission(true));
  btnApproveSession.addEventListener("click", () => resolvePermission("session"));
  btnDenyPermission.addEventListener("click", () => resolvePermission(false));
  btnSubmitAnswer.addEventListener("click", submitAnswer);
  btnApprovePlan.addEventListener("click", () => resolvePlanApproval("approve"));
  btnRejectPlan.addEventListener("click", () => resolvePlanApproval("reject"));

  if (btnShutdownServer) {
    btnShutdownServer.addEventListener("click", async () => {
      if (!confirm("Are you sure you want to stop the Superagent backend server?")) return;
      try {
        btnShutdownServer.disabled = true;
        btnShutdownServer.textContent = "Stopping...";
        const res = await fetch(`${BASE_URL}/api/shutdown`, { method: "POST" });
        if (res.ok) {
          alert("Superagent backend server is shutting down.");
          if (settingsOverlay) settingsOverlay.classList.remove("active");
          setConnectionStatus(false);
        } else {
          alert("Failed to stop server.");
        }
      } catch (err) {
        // Server likely shut down already
        setConnectionStatus(false);
        if (settingsOverlay) settingsOverlay.classList.remove("active");
      } finally {
        btnShutdownServer.disabled = false;
        btnShutdownServer.textContent = "⏹ Stop Server";
      }
    });
  }

  // Persistent tasks header expand/collapse listener
  const tasksHeader = document.getElementById("persistent-tasks-header");
  if (tasksHeader) {
    tasksHeader.addEventListener("click", () => {
      const content = document.getElementById("persistent-tasks-content");
      const chevron = document.getElementById("persistent-tasks-chevron");
      if (content && chevron) {
        const isHidden = content.classList.contains("hidden");
        content.classList.toggle("hidden", !isHidden);
        chevron.textContent = isHidden ? "▼" : "▶";
      }
    });
  }

  // Global link click interceptor to open local file:// links in default editor via server
  document.addEventListener("click", async (e) => {
    const link = e.target.closest("a");
    if (!link) return;

    const href = link.getAttribute("href");
    if (!href) return;

    if (href.startsWith("file:///")) {
      e.preventDefault();
      let filepath = decodeURIComponent(href.replace("file:///", ""));
      const hasDriveLetter = /^[a-zA-Z]:/.test(filepath);
      if (!hasDriveLetter && !filepath.startsWith("/")) {
        filepath = "/" + filepath;
      }

      try {
        const res = await fetch(`${BASE_URL}/api/workspace/file/open`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ filepath })
        });
        if (!res.ok) {
          const data = await res.json().catch(() => ({}));
          console.error("Failed to open file:", data.error || "Unknown error");
        }
      } catch (err) {
        console.error("Error opening file:", err);
      }
    }
  });

 
  // Summary modal listeners
  const btnCloseSummary = document.getElementById("btn-close-summary");
  const btnDismissSummary = document.getElementById("btn-dismiss-summary");
  const summaryOverlay = document.getElementById("summary-overlay");

  if (btnCloseSummary) {
    btnCloseSummary.addEventListener("click", () => {
      summaryOverlay.classList.remove("active");
    });
  }
  if (btnDismissSummary) {
    btnDismissSummary.addEventListener("click", () => {
      summaryOverlay.classList.remove("active");
    });
  }


  // Add Workspace modal listeners
  const btnShowAddWorkspace = document.getElementById("btn-show-add-workspace");
  const btnCloseAddWorkspace = document.getElementById("btn-close-add-workspace");
  const btnCancelAddWorkspace = document.getElementById("btn-cancel-add-workspace");
  const addWorkspaceOverlay = document.getElementById("add-workspace-overlay");
  const btnEmptyStateAdd = document.getElementById("btn-empty-state-add");

  if (btnShowAddWorkspace && addWorkspaceOverlay) {
    btnShowAddWorkspace.addEventListener("click", () => {
      addWorkspaceOverlay.classList.add("active");
      if (workspacePathInput) workspacePathInput.focus();
    });
  }

  if (btnEmptyStateAdd && addWorkspaceOverlay) {
    btnEmptyStateAdd.addEventListener("click", () => {
      addWorkspaceOverlay.classList.add("active");
      if (workspacePathInput) workspacePathInput.focus();
    });
  }

  if (btnCloseAddWorkspace && addWorkspaceOverlay) {
    btnCloseAddWorkspace.addEventListener("click", () => {
      addWorkspaceOverlay.classList.remove("active");
    });
  }

  if (btnCancelAddWorkspace && addWorkspaceOverlay) {
    btnCancelAddWorkspace.addEventListener("click", () => {
      addWorkspaceOverlay.classList.remove("active");
    });
  }

  // Workspace Left Sidebar Buttons
  const btnAddWorkspace = document.getElementById("btn-add-workspace");
  if (btnAddWorkspace) {
    btnAddWorkspace.addEventListener("click", () => {
      const workspacePath = workspacePathInput.value.trim();
      if (!workspacePath) {
        alert("Please provide a valid workspace path.");
        return;
      }
      connectToWorkspace(workspacePath);
    });
  }

  if (btnNewChat) {
    btnNewChat.addEventListener("click", startNewChatSession);
  }

  if (workspacePathInput) {
    workspacePathInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        const workspacePath = workspacePathInput.value.trim();
        if (workspacePath) {
          connectToWorkspace(workspacePath);
        }
      }
    });
  }

  // Settings Modal Toggle
  if (btnHeaderSettings) {
    btnHeaderSettings.addEventListener("click", (e) => {
      e.stopPropagation();
      settingsOverlay.classList.add("active");
      // Lazy-load the catalogue and compaction log only when the modal opens.
      if (window.SidepanelConfig && typeof window.SidepanelConfig.reload === "function") {
        void window.SidepanelConfig.reload();
      }
      if (window.SidepanelContext && typeof window.SidepanelContext.refresh === "function") {
        void window.SidepanelContext.refresh();
      }
    });
  }

  if (btnCloseSettings) {
    btnCloseSettings.addEventListener("click", () => {
      settingsOverlay.classList.remove("active");
    });
  }

  if (btnSaveSettings) {
    btnSaveSettings.addEventListener("click", async () => {
      const selectedPresetId = modelPresetSelect.value;
      const maxIterations = parseInt(settingMaxIterations.value, 10) || 50;
      const rateLimitRpm = parseInt(settingRpm.value, 10) || 60;
      const disableStreaming = settingDisableStreaming.checked;
      const concurrencyLimit = parseInt(settingConcurrency.value, 10) || 0;

      const configUpdate = {
        settings: {
          maxIterations,
          rateLimitRpm,
          disableStreaming,
          concurrencyLimit
        }
      };
      
      const modeRadio = document.querySelector('input[name="agent-mode"]:checked');
      const mode = modeRadio ? modeRadio.value : "single";
      const activeMode = currentMode || mode;

      if (selectedPresetId) {
        configUpdate.activePresetId = {
          [activeMode]: selectedPresetId
        };
      }
      
      try {
        btnSaveSettings.disabled = true;
        btnSaveSettings.textContent = "Saving...";
        const res = await fetch(`${BASE_URL}/api/config`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(configUpdate)
        });
        if (res.ok) {
          settingsOverlay.classList.remove("active");
          
          // Save local client-side limits and auto-scroll settings
          const chatMsgLimitInput = document.getElementById("setting-msg-limit");
          const filesLimitInput = document.getElementById("setting-files-limit");
          const autoScrollCheckbox = document.getElementById("chat-auto-scroll");
          const profileNameInput = document.getElementById("setting-profile-name");

          const chatMessageLimit = chatMsgLimitInput ? (parseInt(chatMsgLimitInput.value, 10) || 100) : 100;
          const maxExplorerFiles = filesLimitInput ? (parseInt(filesLimitInput.value, 10) || 500) : 500;
          const chatAutoScroll = autoScrollCheckbox ? autoScrollCheckbox.checked : true;
          const extensionProfileName = profileNameInput ? profileNameInput.value.trim() : "";

          window.chatMessageLimit = chatMessageLimit;
          window.maxExplorerFiles = maxExplorerFiles;
          window.chatAutoScroll = chatAutoScroll;
          window.extensionProfileName = extensionProfileName;

          chrome.storage.local.set({
            chatMessageLimit,
            maxExplorerFiles,
            chatAutoScroll,
            extensionProfileName
          });

          // Notify server immediately of name change
          if (extensionClientId && extensionWindowId) {
            fetch(`${BASE_URL}/api/browser/update-instance`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                clientId: extensionClientId,
                windowId: extensionWindowId,
                profileName: extensionProfileName,
                tabTitle: currentActiveTab ? currentActiveTab.title : "",
                tabUrl: currentActiveTab ? currentActiveTab.url : ""
              })
            }).catch(() => {});
          }

          // Refresh configuration and sync any newly trusted directories
          fetchServerConfig(true);
          if (typeof pollWorkspaceFiles === "function") {
            pollWorkspaceFiles();
          }
        } else {
          alert("Failed to save settings to server.");
        }
      } catch (err) {
        alert("Failed to save settings: " + err.message);
      } finally {
        btnSaveSettings.disabled = false;
        btnSaveSettings.textContent = "Save & Apply";
      }
    });
  }

  // Orchestration Mode Radio Change
  document.querySelectorAll('input[name="agent-mode"]').forEach(radio => {
    radio.addEventListener("change", (e) => {
      currentMode = e.target.value;
      updatePresetsDropdown();
      if (typeof loadChatHistorySessions === "function") {
        loadChatHistorySessions();
      }
    });
  });

  // Tab Navigation Listeners
  if (tabWorkspace) tabWorkspace.addEventListener("click", () => handleSidebarTabClick("workspace"));
  if (tabHistory) tabHistory.addEventListener("click", () => handleSidebarTabClick("history"));
  if (tabMacros) tabMacros.addEventListener("click", () => handleSidebarTabClick("macros"));
  if (tabVision) tabVision.addEventListener("click", () => handleSidebarTabClick("vision"));
if (tabAdvisor) tabAdvisor.addEventListener("click", () => handleSidebarTabClick("advisor"));


  // Document Refresh Listeners
  if (btnRefreshHistory) btnRefreshHistory.addEventListener("click", loadChatHistorySessions);

  // Initialize UI Vision panel controller
  if (typeof initVisionPanel === "function") {
    initVisionPanel();
  }

});

// Check Server Status
async function checkServerStatus() {
  try {
    const res = await fetch(`${BASE_URL}/api/status`);
    const data = await res.json();
    if (data.status === "online") {
      // Recover automatically after the core restarts or the token is fixed.
      if (setupScreen.classList.contains("active") && !bootInFlight) {
        void bootSidepanel();
      }
      if (wasOffline) {
        wasOffline = false;
        fetchServerConfig(true); // sync workspaces when server comes back online
      }

      // Auto populate the workspace path while the connection panel is showing
      if (setupScreen.classList.contains("active") && workspacePathInput && !workspacePathInput.value && data.workspace && data.workspace !== "Not Selected") {
        workspacePathInput.value = data.workspace;
      }

      // Keep the hidden mode selector pinned to single while the connection panel shows
      if (setupScreen.classList.contains("active")) {
        const radio = document.querySelector('input[name="agent-mode"][value="single"]');
        if (radio) radio.checked = true;
        currentMode = "single";
      }

      const streamDown = window.__sseHealthy === false;
      if (data.agentRunning) {
        setConnectionStatus(true, "Running");
        statusBadge.className = "status-badge status-running";
        
        // Sync spinner and button state if not already in stop/running state
        const sendBtnEl = document.getElementById("btn-send");
        if (sendBtnEl && sendBtnEl.dataset.state !== "stop") {
          showSpinner("Agent is executing...");
        }
      } else {
        setConnectionStatus(true, streamDown ? "Online (stream down)" : "Online");
        if (streamDown && statusBadge) {
          statusBadge.title = "The event stream is reconnecting; live replies may be delayed.";
        }
        
        // Reset spinner and button state if it was in stop/running state
        const sendBtnEl = document.getElementById("btn-send");
        if (sendBtnEl && sendBtnEl.dataset.state === "stop" && !window.isWaitingForAgentStart) {
          hideSpinner();
        }
      }


      // Auto sync workspace and load active chat history on extension open / connect
      if (data.workspace || data.sessionId) {
        let stateChanged = false;

        // Never silently switch to a different server session while this panel
        // has a selected chat; a missing session is resolved by explicit user action.
        if (data.sessionId && !window.currentSessionId) {
          window.currentSessionId = data.sessionId;
          stateChanged = true;
        }

        if (data.workspace && activeWorkspaceText.textContent !== data.workspace &&
            !window.currentSessionId) {
          activeWorkspaceText.textContent = data.workspace;
          activeWorkspaceText.title = data.workspace;
          stateChanged = true;
          if (typeof renderWorkspaceListOnly === "function") {
            renderWorkspaceListOnly();
          }
        }

        if (workspaceScreen.className.indexOf("active") === -1) {
          if (data.mode) activeModeText.textContent = data.mode;
          setupScreen.classList.remove("active");
          workspaceScreen.classList.add("active");
          setHeaderVisible(true);
          setupSSE();
          startPolling();
          stateChanged = true;
        }

        const chatMsgsEl = document.getElementById("chat-messages");
        const isChatEmpty = chatMsgsEl && chatMsgsEl.querySelectorAll(".msg").length === 0;

        if (stateChanged || isChatEmpty) {
          if (typeof loadChatHistory === "function") {
            await loadChatHistory(window.currentSessionId);
          }
          if (typeof loadChatHistorySessions === "function") {
            loadChatHistorySessions();
          }
          if (typeof renderWorkspaceListOnly === "function") {
            renderWorkspaceListOnly();
          }
          if (typeof pollMonitorData === "function") {
            pollMonitorData();
          }
          if (typeof pollWorkspaceFiles === "function") {
            pollWorkspaceFiles();
          }
        }
      }

      // Handle CLI session mode toggle
      const cliBanner = document.getElementById("cli-mode-banner");
      if (data.isCliSession) {
        if (cliBanner) cliBanner.classList.remove("hidden");
        if (workspaceScreen) workspaceScreen.classList.add("cli-active");
      } else {
        if (cliBanner) cliBanner.classList.add("hidden");
        if (workspaceScreen) workspaceScreen.classList.remove("cli-active");
      }

      // Show plan approval overlay if server reports agent is in PLANNING_PENDING
      if (data.planState === "PLANNING_PENDING") {
        showPlanOverlay();
      } else if (planOverlay && planOverlay.classList.contains("active") && data.planState !== "PLANNING_PENDING") {
        planOverlay.classList.remove("active");
      }
      
      if (typeof window.updateWorkspaceRequiredUI === "function") {
        window.updateWorkspaceRequiredUI();
      }
    }
  } catch {
    wasOffline = true;
    statusBadge.textContent = "Offline";
    statusBadge.className = "status-badge status-offline";

    if (workspaceScreen.classList.contains("active")) {
      workspaceScreen.classList.remove("active");
      setupScreen.classList.add("active");
      setHeaderVisible(false);
      stopPolling();
      if (eventSource) {
        eventSource.close();
        eventSource = null;
      }
    }
    
    if (typeof window.updateWorkspaceRequiredUI === "function") {
      window.updateWorkspaceRequiredUI();
    }
  }
}

// Central connection-state helper. Keeps the badge, the offline flag and the
// setup-screen fallback in one place for REST, SSE and shutdown paths.
function setConnectionStatus(isOnline, detail) {
  if (!statusBadge) return;
  if (isOnline) {
    wasOffline = false;
    statusBadge.textContent = detail || "Online";
    statusBadge.className = "status-badge status-online";
    statusBadge.title = "";
    return;
  }
  wasOffline = true;
  statusBadge.textContent = detail || "Offline";
  statusBadge.className = "status-badge status-offline";
}

let lastAuthFailureAt = 0;
// A rejected token must not look like a dead core: say it explicitly, point at
// the token strip, and throttle so retries cannot spam the chat with messages.
function handleAuthFailure(httpStatus) {
  setConnectionStatus(false, "Unauthorized");
  if (statusBadge) {
    statusBadge.className = "status-badge status-offline status-unauthorized";
    statusBadge.title = `The Core rejected the API token (HTTP ${httpStatus || 401}). The panel retries with the local core token; if the CONNECT strip stays visible, paste the token from ~/.superagent-r/server-info-7888.json.`;
  }
  const now = Date.now();
  if (now - lastAuthFailureAt < 30000) return;
  lastAuthFailureAt = now;
  if (!window.__bootstrapping) {
    appendMessage("system", `Authentication failed (HTTP ${httpStatus || 401}). The panel is retrying with the local core token; paste it manually only if the CONNECT strip stays visible.`);
  }
  // Heal without a reload: re-read the local token (a new core generation
  // rotates it) and reconnect once it differs from what we had stored.
  void (async () => {
    if (await refreshLocalToken()) void bootSidepanel(true);
  })();
}

// Event-driven status monitoring. The authenticated SSE stream already reports
// drops (onerror) and recoveries (onopen), so the old one-second poll mostly
// burned idle requests. The timer is only a safety net: it runs slower when the
// stream is healthy and faster while the core looks unreachable, and never
// while the panel is hidden.
const STATUS_CHECK_CONNECTED_MS = 20000;
const STATUS_CHECK_DISCONNECTED_MS = 5000;
let statusCheckTimer = null;

function scheduleStatusCheck(delay) {
  if (statusCheckTimer) clearTimeout(statusCheckTimer);
  statusCheckTimer = setTimeout(async () => {
    statusCheckTimer = null;
    if (!document.hidden) {
      try {
        await checkServerStatus();
      } catch (_) {
        // checkServerStatus already renders the offline state.
      }
    }
    const disconnected = document.hidden ? false : (window.__sseHealthy === false || wasOffline);
    scheduleStatusCheck(disconnected ? STATUS_CHECK_DISCONNECTED_MS : STATUS_CHECK_CONNECTED_MS);
  }, delay);
}

function startStatusMonitor() {
  scheduleStatusCheck(4000);
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) return;
    scheduleStatusCheck(0);
    if (typeof pollChecklistAndAgents === "function") void pollChecklistAndAgents();
    if (typeof pollMonitorData === "function") pollMonitorData();
    if (typeof pollWorkspaceFiles === "function") pollWorkspaceFiles();
  });
}

// [browseWorkspaceFolder moved to sidepanel-ui.js]

// ── Auto-bootstrap: connect once, then open straight into chat ─────────────
// The panel no longer asks for a mode, a resume flag or a token up front: it
// probes the core, restores the remembered token, resumes the last session and
// shows the chat. The token field appears only when the credential is rejected.

let bootInFlight = null;
let lastBootAttemptAt = 0;

async function connectWithToken() {
  const token = apiTokenInput ? apiTokenInput.value.trim() : "";
  const remember = rememberTokenInput ? rememberTokenInput.checked === true : false;
  apiToken = token;
  chrome.storage.session.set({ apiToken: token });
  chrome.storage.local.set({ rememberToken: remember });
  if (remember) chrome.storage.local.set({ savedApiToken: token });
  else chrome.storage.local.remove(["savedApiToken", "lastApiToken"]);
  if (btnInit) {
    btnInit.disabled = true;
    btnInit.textContent = "CONNECTING...";
  }
  try {
    await bootSidepanel(true);
  } finally {
    if (btnInit) {
      btnInit.disabled = false;
      btnInit.textContent = "CONNECT";
    }
  }
}

async function probeCoreStatus() {
  try {
    const res = await fetch(`${BASE_URL}/api/status`);
    if (res.status === 401 || res.status === 403) return { unauthorized: true, httpStatus: res.status };
    if (!res.ok) return null;
    return { data: await res.json().catch(() => null) };
  } catch (_) {
    return null;
  }
}

function showConnectionPanel(reason, httpStatus) {
  if (setupScreen) setupScreen.classList.add("active");
  if (workspaceScreen) workspaceScreen.classList.remove("active");
  setHeaderVisible(false);
  const hint = document.getElementById("connection-hint");
  const panel = document.getElementById("token-panel");
  if (reason === "unauthorized") {
    if (hint) hint.textContent = `The Core still rejects this panel (HTTP ${httpStatus || 401}). It retries automatically; reload the extension if this strip stays visible.`;
    // The token strip stays collapsed: local Cores authorize the extension
    // itself, so a manual secret is only a last-resort fallback.
    if (panel) panel.classList.add("hidden");
    const toggle = document.getElementById("btn-toggle-token");
    if (toggle) toggle.classList.remove("hidden");
    void diagnoseLocalAuth();
  } else {
    if (hint) hint.textContent = `Superagent core is not reachable at ${BASE_URL}. Start it, and this panel connects automatically.`;
    if (panel) panel.classList.add("hidden");
    const toggle = document.getElementById("btn-toggle-token");
    if (toggle) toggle.classList.add("hidden");
  }
  setConnectionStatus(false, reason === "unauthorized" ? "Unauthorized" : "Offline");
}

// The header only makes sense once a core is answering: it carries the mode,
// preset and workspace selectors. Hide it while the connection panel is shown.
function setHeaderVisible(visible) {
  const header = document.getElementById("app-header");
  if (!header) return;
  header.classList.toggle("hidden", !visible);
}

// The Core writes its bearer token to ~/.superagent-r/server-info-<port>.json,
// which a browser extension cannot read. A local-only endpoint hands the token
// to a Chrome extension origin over loopback, so local users never paste it.
async function fetchLocalCoreToken() {
  try {
    const res = await fetch(`${BASE_URL}/api/auth/extension-token`, {
      method: "GET",
      headers: { "X-Client-Mode": "chrome-extension" }
    });
    if (!res.ok) return "";
    const data = await res.json().catch(() => null);
    return data && typeof data.token === "string" ? data.token : "";
  } catch (_) {
    return "";
  }
}

// One console line per failure keeps the next debugging round factual instead
// of guessed: it shows the exact HTTP status the browser saw.
async function diagnoseLocalAuth() {
  try {
    const res = await fetch(`${BASE_URL}/api/auth/extension-token`, {
      method: "GET",
      headers: { "X-Client-Mode": "chrome-extension" }
    });
    const body = await res.text().catch(() => "");
    console.warn("[auth] extension-token bootstrap ->", res.status, body.slice(0, 160));
  } catch (err) {
    console.warn("[auth] extension-token bootstrap failed ->", err && err.message ? err.message : String(err));
  }
}

// Discovery is idempotent and cached in memory: a stale stored token from an
// earlier core generation must never block a fresh local token from being read.
let tokenRefreshInFlight = null;
async function refreshLocalToken() {
  if (tokenRefreshInFlight) return tokenRefreshInFlight;
  tokenRefreshInFlight = (async () => {
    const discovered = await fetchLocalCoreToken();
    if (!discovered) return false;
    if (discovered === apiToken) return false;
    // A new core generation rotates the token; replace whatever we remembered.
    apiToken = discovered;
    chrome.storage.session.set({ apiToken: discovered });
    if (apiTokenInput) apiTokenInput.value = discovered;
    return true;
  })();
  try {
    return await tokenRefreshInFlight;
  } finally {
    tokenRefreshInFlight = null;
  }
}

async function bootSidepanel(force) {
  if (bootInFlight && !force) return bootInFlight;
  if (!force && Date.now() - lastBootAttemptAt < 3000) return false;
  lastBootAttemptAt = Date.now();
  window.__bootstrapping = true;
  bootInFlight = (async () => {
    let probe = await probeCoreStatus();
    // Always try the local bootstrap on failure, even when a token is stored:
    // the stored one may belong to a previous core process.
    if (!probe || probe.unauthorized) {
      if (await refreshLocalToken()) probe = await probeCoreStatus();
    }
    if (!probe) {
      showConnectionPanel("offline");
      return false;
    }
    if (probe.unauthorized) {
      showConnectionPanel("unauthorized", probe.httpStatus);
      return false;
    }
    await enterSidepanel(probe.data);
    return true;
  })();
  try {
    return await bootInFlight;
  } finally {
    bootInFlight = null;
    window.__bootstrapping = false;
  }
}

async function enterSidepanel(statusData) {
  currentMode = "single";
  const modeRadio = document.querySelector('input[name="agent-mode"][value="single"]');
  if (modeRadio) modeRadio.checked = true;
  if (activeModeText) activeModeText.textContent = "single";

  let targetWorkspace = statusData && statusData.workspace && statusData.workspace !== "Not Selected"
    ? statusData.workspace
    : "";
  if (!targetWorkspace) {
    const stored = await new Promise((resolve) => chrome.storage.local.get(["lastWorkspacePath"], resolve));
    targetWorkspace = stored && stored.lastWorkspacePath ? stored.lastWorkspacePath : "";
  }

  if (setupScreen) setupScreen.classList.remove("active");
  if (workspaceScreen) workspaceScreen.classList.add("active");
  setHeaderVisible(true);

  if (!targetWorkspace) {
    activeWorkspaceText.textContent = "Not Selected";
    activeWorkspaceText.title = "Not Selected";
    if (typeof renderWorkspaceListOnly === "function") await renderWorkspaceListOnly();
    if (typeof window.updateWorkspaceRequiredUI === "function") window.updateWorkspaceRequiredUI();
    clearChatMessages();
    appendMessage("system", "Connected to the core. Pick a workspace in the header to start chatting.");
    return;
  }

  activeWorkspaceText.textContent = targetWorkspace;
  activeWorkspaceText.title = targetWorkspace;
  const started = await initSidepanelSession(targetWorkspace);
  if (!started) return;

  setupSSE();
  startPolling();
  await checkServerStatus();
  if (typeof fetchServerConfig === "function") await fetchServerConfig(true);
  if (typeof loadChatHistory === "function") await loadChatHistory(window.currentSessionId);
  if (typeof loadChatHistorySessions === "function") loadChatHistorySessions();
  if (typeof renderWorkspaceListOnly === "function") await renderWorkspaceListOnly();
  if (typeof pollMonitorData === "function") pollMonitorData();
  if (typeof pollWorkspaceFiles === "function") pollWorkspaceFiles();
}

async function initSidepanelSession(workspace) {
  try {
    const res = await fetch(`${BASE_URL}/api/init`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mode: "single", workspace, resume: true, clientMode: "chrome-extension" })
    });
    const data = await res.json().catch(() => null);
    if (res.ok && data && data.success) {
      window.currentSessionId = data.sessionId || window.currentSessionId || null;
      chrome.storage.local.set({ lastWorkspacePath: workspace });
      return true;
    }
    appendMessage("system", `Could not start a session: ${(data && data.error) || "HTTP " + res.status}`);
    return false;
  } catch (err) {
    appendMessage("system", "Could not start a session: " + err.message);
    return false;
  }
}

// Connect to a Workspace inside the workspace view
async function connectToWorkspace(workspacePath) {
  if (!workspacePath) return;

  const btnAddWorkspace = document.getElementById("btn-add-workspace");
  if (btnAddWorkspace) {
    btnAddWorkspace.disabled = true;
    btnAddWorkspace.textContent = "CONNECTING...";
  }

  try {
    const resume = document.getElementById("resume-session").checked;
    const mode = currentMode;

    const res = await fetch(`${BASE_URL}/api/init`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mode, workspace: workspacePath, resume, clientMode: "chrome-extension" })
    });
    const data = await res.json();

    if (data.success) {
      window.currentSessionId = data.sessionId || null;
      activeWorkspaceText.textContent = workspacePath;

      activeWorkspaceText.title = workspacePath;
      
      // Hide the add workspace modal
      const addWorkspaceOverlay = document.getElementById("add-workspace-overlay");
      if (addWorkspaceOverlay) {
        addWorkspaceOverlay.classList.remove("active");
      }
      if (workspacePathInput) {
        workspacePathInput.value = "";
      }
      
      if (typeof window.updateWorkspaceRequiredUI === "function") {
        window.updateWorkspaceRequiredUI();
      }
      
      // Save new last workspace path
      chrome.storage.local.set({ lastWorkspacePath: workspacePath });
      await saveWorkspace(workspacePath);
      await renderWorkspaceListOnly();

      clearChatMessages();
      await loadChatHistory();
      if (chatMessages.querySelectorAll(".msg").length === 0) {
        appendMessage("system", `Connected to workspace: ${workspacePath}`);
        appendMessage("system", `Mode: ${mode}`);
      }

      stopPolling();
      if (eventSource) {
        eventSource.close();
        eventSource = null;
      }
      setupSSE();
      startPolling();

      if (typeof pollMonitorData === "function") {
        pollMonitorData();
      }
      if (typeof pollWorkspaceFiles === "function") {
        pollWorkspaceFiles();
      }
    } else {
      alert("Error initializing workspace session: " + data.error);
    }
  } catch (err) {
    alert("Failed to connect to workspace: " + err.message);
  } finally {
    if (btnAddWorkspace) {
      btnAddWorkspace.disabled = false;
      btnAddWorkspace.textContent = "+ Add Workspace";
    }
  }
}

// [fetchServerConfig and updatePresetsDropdown moved to sidepanel-ui.js]

// Setup EventSource (SSE)
function setupSSE() {
  if (eventSource) {
    eventSource.close();
  }

  const proceedConnect = () => {
    if (!window.currentSessionId) return;
    const params = new URLSearchParams();
    // Authenticated fetch sends the bearer credential in a header, not the URL.
    if (extensionClientId) params.set("clientId", extensionClientId);
    if (extensionWindowId) params.set("windowId", extensionWindowId);
    if (window.extensionProfileName) params.set("profileName", window.extensionProfileName);
    if (window.currentSessionId) params.set("sessionId", window.currentSessionId);
    const selectedWorkspace = activeWorkspaceText?.textContent?.trim();
    if (selectedWorkspace && selectedWorkspace !== "Not Selected") params.set("workspace", selectedWorkspace);
    params.set("source", extensionSource);
    
    if (currentActiveTab) {
      params.set("tabTitle", currentActiveTab.title || "");
      params.set("tabUrl", currentActiveTab.url || "");
    }

    const sseUrl = `${BASE_URL}/api/events?${params.toString()}`;
    eventSource = createAuthorizedEventStream(sseUrl);

    eventSource.onopen = (connection) => {
      window.__sseHealthy = true;
      // Reconcile only after a dropped connection or core hot-restart.
      if (!connection?.reconnected) return;
      const selectedSessionId = window.currentSessionId;
      void checkServerStatus().then(async () => {
        if (selectedSessionId !== window.currentSessionId) return;
        const status = await fetch(`${BASE_URL}/api/status`).then(r => r.ok ? r.json() : null).catch(() => null);
        if (status && !status.agentRunning && !window.chatSubmitPending &&
            selectedSessionId === window.currentSessionId) {
          window.isWaitingForAgentStart = false;
          hideSpinner();
          if (typeof loadChatHistory === "function") await loadChatHistory(selectedSessionId);
        }
      }).catch(() => {});
    };
    eventSource.onmessage = (event) => {
      try {
        const data = JSON.parse(event.data);
        handleSSEEvent(data);
      } catch (err) {
        console.error("[SSE Error]", err);
      }
    };

    eventSource.onerror = (err) => {
      window.__sseHealthy = false;
      console.error("[SSE Connection Error]", err);
      const message = String(err && err.message ? err.message : err || "");
      const authMatch = message.match(/HTTP (401|403)/);
      if (authMatch) {
        handleAuthFailure(Number(authMatch[1]));
      } else {
        setConnectionStatus(false, "Offline");
        if (statusBadge) statusBadge.title = "The event stream is disconnected; the sidepanel is retrying.";
      }
      if (typeof window.unlockTab === "function") window.unlockTab();
      // Retry soon; the adaptive monitor backs off again once the stream heals.
      if (typeof scheduleStatusCheck === "function") scheduleStatusCheck(1000);
    };
  };

  const getClientIdAndConnect = () => {
    if (typeof chrome !== "undefined" && chrome.storage && !extensionClientId) {
      chrome.storage.local.get(["extensionClientId"], (result) => {
        if (result.extensionClientId) {
          extensionClientId = result.extensionClientId;
        } else {
          extensionClientId = typeof crypto.randomUUID === "function"
            ? crypto.randomUUID()
            : Math.random().toString(36).substring(2, 15) + Math.random().toString(36).substring(2, 15);
          chrome.storage.local.set({ extensionClientId });
        }
        proceedConnect();
      });
    } else {
      proceedConnect();
    }
  };

  if (typeof chrome !== "undefined" && chrome.windows && !extensionWindowId) {
    chrome.windows.getCurrent((win) => {
      extensionWindowId = win ? String(win.id) : "";
      getClientIdAndConnect();
    });
  } else {
    getClientIdAndConnect();
  }
}

// [Tool label/detail helpers moved to sidepanel-ui.js]

// Handle Incoming SSE Events
function handleSSEEvent(data) {
  if (data.sessionId && window.currentSessionId && data.sessionId !== window.currentSessionId) {
    return;
  }
  const currentWsPath = activeWorkspaceText ? activeWorkspaceText.textContent : "";
  if (data.workspace && currentWsPath && currentWsPath !== "Not Selected" && data.workspace.toLowerCase() !== currentWsPath.toLowerCase()) {
    return;
  }
  if (data.type === "chat_replay_gap") {
    void loadChatHistory(window.currentSessionId);
    void checkServerStatus();
    return;
  }
  if (data.type === "chat_turn_status") {
    if (data.turnId === window.currentTurnId) {
      if (data.state === "queued") showSpinner("Queued...");
      else if (data.state === "running") showSpinner("Thinking...");
      else if (["completed", "failed", "cancelled", "interrupted"].includes(data.state)) {
        window.isWaitingForAgentStart = false;
        hideSpinner();
        if (data.state !== "completed") {
          appendMessage("system", "Chat turn: " + data.state);
        }
      }
    }
    return;
  }
  if (data.type === "error") {
    // Top-level failure frames (missing preset, rejected send, lost approval)
    // must end the waiting state; otherwise the spinner never stops.
    window.isWaitingForAgentStart = false;
    hideSpinner();
    appendMessage("system", `Error: ${data.message || data.error || "The server reported an error."}`);
    if (typeof window.unlockTab === "function") window.unlockTab();
    return;
  }
  if (data.type === "status") {
    if (data.agentRunning === false || data.status === "aborted") {
      window.isWaitingForAgentStart = false;
      hideSpinner();
      if (typeof window.unlockTab === "function") window.unlockTab();
    }
    return;
  }
  if (data.type === "subagents_update") {
    if (typeof pollChecklistAndAgents === "function") void pollChecklistAndAgents();
    return;
  }
  if (data.type === "agent_event") {
    window.isWaitingForAgentStart = false;
    if (typeof window.lockCurrentTab === "function") window.lockCurrentTab();
    const e = data.event;
    switch (e.type) {
      case "text":
        if (processingText && processingText.textContent !== "Generating response...") {
          showSpinner("Generating response...");
        }
        if (!agentJobStartTime) agentJobStartTime = Date.now();
        if (!currentAgentMessageElement) {
          currentAgentMessageElement = appendMessage("agent", "");
        }
        // Append text chunk and format as markdown incrementally
        const contentSpan = currentAgentMessageElement.querySelector(".msg-content-text") || currentAgentMessageElement.querySelector(".msg-content");
        if (contentSpan) {
          const rawText = (currentAgentMessageElement.dataset.rawMarkdown || "") + e.content;
          currentAgentMessageElement.dataset.rawMarkdown = rawText;
          contentSpan.innerHTML = formatMarkdown(rawText);
        }

        if (!streamStartTime) streamStartTime = Date.now();
        streamCharCount += e.content.length;
        const elapsed = (Date.now() - streamStartTime) / 1000;
        if (elapsed > 0.1) {
          const estimatedTokens = streamCharCount / 4;
          const speed = estimatedTokens / elapsed;
          const speedText = document.getElementById("meta-speed-text");
          if (speedText) {
            speedText.textContent = `${speed.toFixed(1)} t/s`;
          }
        }

        scrollToBottom();
        break;

      case "reasoning":
        if (processingText && processingText.textContent !== "Thinking...") {
          showSpinner("Thinking...");
        }
        if (!currentAgentMessageElement) {
          currentAgentMessageElement = appendMessage("agent", "");
        }
        let reasoningDiv = currentAgentMessageElement.querySelector(".reasoning-block");
        if (!reasoningDiv) {
          reasoningDiv = document.createElement("div");
          reasoningDiv.className = "reasoning-block";
          const label = document.createElement("div");
          label.className = "msg-header";
          label.textContent = "Reasoning";
          reasoningDiv.appendChild(label);
          
          const textSpan = document.createElement("span");
          textSpan.className = "reasoning-text";
          reasoningDiv.appendChild(textSpan);
          
          const contentDiv = currentAgentMessageElement.querySelector(".msg-content");
          contentDiv.insertBefore(reasoningDiv, contentDiv.firstChild);
        }
        const reasoningSpan = reasoningDiv.querySelector(".reasoning-text");
        reasoningSpan.textContent += e.content;
        scrollToBottom();
        break;

      case "tool_start":
        if (!agentJobStartTime) agentJobStartTime = Date.now();
        showSpinner(getToolLabel(e.toolCall, e.description));
        if (!currentAgentMessageElement) {
          currentAgentMessageElement = appendMessage("agent", "");
        }

        currentActiveToolElement = document.createElement("div");
        currentActiveToolElement.className = "tool-block";

        {
          const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

          // Format args as preview for expanded section
          let argsText = "";
          try {
            const args = e.toolCall.args || {};
            const argsStr = JSON.stringify(args, null, 2);
            argsText = argsStr.length > 400 ? argsStr.slice(0, 400) + "..." : argsStr;
          } catch (_) {}

          let argsSummary = "";
          if (e.toolCall.args) {
            const parts = Object.entries(e.toolCall.args).map(([key, val]) => {
              let valStr = typeof val === "object" ? JSON.stringify(val) : String(val);
              if (valStr.length > 30) valStr = valStr.slice(0, 27) + "...";
              return `${key}: ${valStr}`;
            });
            argsSummary = parts.join(", ");
          }

          currentActiveToolElement.innerHTML = `
            <div class="tool-row flex items-center justify-between gap-2 cursor-pointer py-1 px-1.5 rounded bg-vscode-inner hover:bg-vscode-hover border border-vscode-dim select-none">
              <div class="tool-row-left flex items-center gap-1.5 overflow-hidden text-ellipsis whitespace-nowrap">
                <span class="tool-row-icon text-vscode-muted text-[10px]">🛠</span>
                <span class="tool-row-name font-mono font-bold text-vscode-bright">${esc(e.toolCall.name)}</span>
                <span class="tool-row-args font-mono text-vscode-muted text-[9px]">(${esc(argsSummary)})</span>
              </div>
              <div class="tool-row-right flex items-center gap-1.5 shrink-0">
                <span class="tool-row-status font-mono text-[9px] text-vscode-blue font-bold">running...</span>
                <span class="tool-row-chevron font-mono text-[9px] text-vscode-muted">⌄</span>
              </div>
            </div>
            <div class="tool-expand hidden">
              ${argsText ? `<pre class="tool-args block p-1.5 bg-vscode-sidebar border border-vscode-dim rounded text-[9.5px] font-mono text-vscode-muted max-h-[120px] overflow-y-auto mt-1">${esc(argsText)}</pre>` : ""}
              <div class="tool-result-area mt-1"></div>
            </div>
          `;

          // Toggle expand on row click
          const tb = currentActiveToolElement;
          tb.querySelector(".tool-row").addEventListener("click", () => {
            const exp = tb.querySelector(".tool-expand");
            const chev = tb.querySelector(".tool-row-chevron");
            const isHidden = exp.classList.contains("hidden");
            exp.classList.toggle("hidden", !isHidden);
            chev.textContent = isHidden ? "⌄" : "›";
          });
        }

        currentAgentMessageElement.querySelector(".msg-content").appendChild(currentActiveToolElement);
        scrollToBottom();
        break;

      case "tool_end":
        if (processingText) {
          processingText.textContent = "Thinking...";
        }
        if (currentActiveToolElement) {
          const isErr = e.toolResult && e.toolResult.isError;
          const statusEl = currentActiveToolElement.querySelector(".tool-row-status");
          
          if (isErr) {
            const label = currentActiveToolElement.querySelector(".tool-row-name");
            if (label) label.classList.add("tool-row-label-error");
            if (statusEl) {
              statusEl.textContent = "✗ failed";
              statusEl.className = "tool-row-status font-mono text-[9px] text-red-error font-bold";
            }
          } else {
            if (statusEl) {
              statusEl.textContent = "✓ done";
              statusEl.className = "tool-row-status font-mono text-[9px] text-green-success font-bold";
            }
          }

          // Inline result suffix (e.g. diff stat for edits)
          const inlineSuffix = buildResultSuffix(e.toolCall, e.toolResult);
          if (inlineSuffix) {
            const rowLabel = currentActiveToolElement.querySelector(".tool-row-left");
            const suffixSpan = document.createElement("span");
            suffixSpan.className = "tool-row-suffix shrink-0 font-mono text-[9px] text-vscode-muted ml-1";
            suffixSpan.textContent = inlineSuffix;
            rowLabel.appendChild(suffixSpan);
          }

          // Populate expanded result area
          const resultArea = currentActiveToolElement.querySelector(".tool-result-area");
          if (resultArea && e.toolResult) {
            const name = e.toolCall ? e.toolCall.name : "";
            if (!isErr && (name === "replace_file_content" || name === "multi_replace_file_content")) {
              renderDiffInResultArea(e.toolCall, resultArea);
            } else {
              const resultText = e.toolResult.result || "";
              if (resultText) {
                if (resultText.length > 500) {
                  resultArea.textContent = resultText.slice(0, 500) + "\n... (truncated)";
                  const expandBtn = document.createElement("button");
                  expandBtn.className = "btn-expand-result";
                  expandBtn.textContent = "Expand Full Result";
                  expandBtn.addEventListener("click", (evt) => {
                    evt.stopPropagation();
                    resultArea.textContent = resultText;
                    expandBtn.remove();
                  });
                  resultArea.appendChild(document.createElement("br"));
                  resultArea.appendChild(expandBtn);
                } else {
                  resultArea.textContent = resultText;
                }
                resultArea.classList.remove("hidden");
                if (isErr) resultArea.classList.add("tool-result-error");
              }
            }
          }

          // Copy the FULL result even when the preview above was truncated.
          if (resultArea && e.toolResult && e.toolResult.result) {
            const copyResultBtn = document.createElement("button");
            copyResultBtn.className = "tool-copy-btn";
            copyResultBtn.type = "button";
            copyResultBtn.textContent = "Copy result";
            copyResultBtn.style.cssText = "margin-top:4px;font-size:9px;padding:1px 6px;border:1px solid var(--color-vscode-dim,#3c3c3c);border-radius:2px;background:transparent;color:inherit;cursor:pointer;";
            copyResultBtn.addEventListener("click", (evt) => {
              evt.stopPropagation();
              if (typeof copyToClipboard === "function") copyToClipboard(e.toolResult.result, copyResultBtn);
            });
            resultArea.appendChild(copyResultBtn);
          }

          currentActiveToolElement = null;
        }
        break;

      case "system":
        appendMessage("system", e.content);
        break;

      case "error":
        hideSpinner();
        appendMessage("system", `Error: ${e.message}`);
        if (typeof window.unlockTab === "function") window.unlockTab();
        break;

      case "done":
        hideSpinner();
        if (typeof window.unlockTab === "function") window.unlockTab();
        if (currentAgentMessageElement) {
          const contentSpan = currentAgentMessageElement.querySelector(".msg-content-text");
          if (contentSpan) {
            const rawMarkdown = currentAgentMessageElement.dataset.rawMarkdown || contentSpan.textContent;
            currentAgentMessageElement.dataset.rawMarkdown = rawMarkdown;
            contentSpan.innerHTML = formatMarkdown(rawMarkdown);
          }
          // Inject "Finished in Xm Xs" badge + summary footer
          appendJobFinishFooter(currentAgentMessageElement, agentJobStartTime);
        }
        currentAgentMessageElement = null;
        currentReasoningElement = null;
        currentActiveToolElement = null;
        agentJobStartTime = null;
        break;
        
      case "token_usage":
        {
          const speedText = document.getElementById("meta-speed-text");
          window.__lastTokenUsage = {
            promptTokens: e.promptTokens || 0,
            completionTokens: e.completionTokens || 0,
            durationMs: e.durationMs || 0,
          };
          if (speedText) {
            const completion = e.completionTokens || 0;
            const duration = e.durationMs ? e.durationMs / 1000 : 0;
            if (duration > 0.1) {
              const speed = completion / duration;
              speedText.textContent = `${speed.toFixed(1)} t/s (${completion} t, ${duration.toFixed(1)}s)`;
            } else {
              speedText.textContent = `${completion} t`;
            }
          }
          if (window.SidepanelContext && typeof window.SidepanelContext.onTokenUsage === "function") {
            window.SidepanelContext.onTokenUsage(window.__lastTokenUsage);
          }
        }
        break;
    }
  }

  // Handle Active Tool Progress (Streaming Output)
  else if (data.type === "tool_progress") {
    if (currentActiveToolElement) {
      const resultArea = currentActiveToolElement.querySelector(".tool-result-area");
      if (resultArea) {
        const preview = data.content.length > 600 
          ? data.content.slice(data.content.length - 600) + "\n... (streaming)" 
          : data.content;
        resultArea.textContent = preview;
      }
      scrollToBottom();
    }
  }

  // Handle Permission Request
  else if (data.type === "permission_required") {
    pendingPermissionId = data.permissionId;
    pendingPermissionSessionId = data.sessionId || window.currentSessionId || null;
    permissionTool.textContent = data.toolCall.name;
    permissionDesc.textContent = data.description;
    permissionOverlay.classList.add("active");
  }

  // Handle Question Request — inline in chat, no modal
  else if (data.type === "question_required") {
    pendingQuestionId = data.questionId;
    appendInlineQuestion(
      data.questionId,
      data.question,
      data.options,
      data.isMultiSelect,
      data.sessionId || window.currentSessionId || null,
      data.inputType,
      data.initialCheckedIndices
    );
  }

  // Handle Plan Approval Required
  else if (data.type === "plan_approval_required") {
    if (data.planState === "PLANNING_PENDING") {
      showPlanOverlay();
    } else {
      // planState is IDLE or APPROVED — hide the overlay if visible
      planOverlay.classList.remove("active");
    }
  }

  // Handle Browser Control Request
  else if (data.type === "browser_control_required") {
    executeBrowserControl(data.controlId, data.action, data.target, data.value, data.controlToken);
  }
}

// [Inline question helpers and answer submission moved to sidepanel-ui.js]

// Resolve Tool Permission
async function resolvePermission(approval) {
  const permissionId = pendingPermissionId;
  const sessionId = pendingPermissionSessionId;
  try {
    const res = await fetch(`${BASE_URL}/api/approve`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ permissionId, approval, sessionId })
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      appendMessage("system", `Approval not applied (HTTP ${res.status}): ${body.error || "the request may have expired."}`);
    }
  } catch (err) {
    appendMessage("system", "Error sending approval: " + err.message);
  } finally {
    // A stale permission (404/403/409) must never leave a modal that cannot close.
    permissionOverlay.classList.remove("active");
    pendingPermissionId = null;
    pendingPermissionSessionId = null;
  }
}

// Show Plan Approval Overlay
function showPlanOverlay() {
  if (planOverlay && !planOverlay.classList.contains("active")) {
    planOverlay.classList.add("active");
    loadPlanDetails();
  }
}

async function loadPlanDetails() {
  const planDetailsContainer = document.getElementById("plan-details-content");
  if (!planDetailsContainer) return;
  planDetailsContainer.innerHTML = '<div style="text-align: center; color: var(--text-vscode-muted); font-size: 10px; padding: 15px 0;">Loading implementation plan...</div>';
  try {
    const res = await fetch(`${BASE_URL}/api/documents`);
    const data = await res.json().catch(() => null);
    if (res.ok && data && data.plan) {
      if (typeof renderDocument === "function") {
        renderDocument(planDetailsContainer, data.plan, "No implementation plan content found.");
      } else {
        planDetailsContainer.textContent = data.plan;
      }
    } else {
      planDetailsContainer.innerHTML = '<div style="text-align: center; color: var(--text-vscode-muted); font-size: 10px; padding: 15px 0;">No implementation plan found.</div>';
    }
  } catch (err) {
    console.error("Failed to fetch plan documents:", err);
    planDetailsContainer.innerHTML = '<div style="text-align: center; color: var(--text-vscode-muted); font-size: 10px; padding: 15px 0;">Error loading plan.</div>';
  }
}

// Resolve Plan Approval
async function resolvePlanApproval(action) {
  try {
    const res = await fetch(`${BASE_URL}/api/plan/approve`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action })
    });
    if (res.ok) {
      planOverlay.classList.remove("active");
    } else {
      const data = await res.json().catch(() => ({}));
      alert("Error: " + (data.error || "Failed to send plan action."));
    }
  } catch (err) {
    alert("Error sending plan action: " + err.message);
  }
}

// Send Message
async function sendChatMessage() {
  // Single canonical sender is supplied by sidepanel-input.js (attachments/tags).
  if (typeof window.sendChatMessage === "function") return window.sendChatMessage();
  const text = chatInput.value.trim();
  if (!text) return;

  chatInput.value = "";
  appendMessage("user", text);
  scrollToBottom();
  showSpinner("Thinking...");
  window.isWaitingForAgentStart = true;

  streamStartTime = null;
  streamCharCount = 0;
  const speedText = document.getElementById("meta-speed-text");
  if (speedText) speedText.textContent = "0.0 t/s";

  let finalMessage = text;
  if (currentActiveTab && !text.startsWith("!")) {
    const tabTitle = currentActiveTab.title || "No Title";
    const tabUrl = currentActiveTab.url || "";
    finalMessage = `[Current Active Browser Tab: Title: "${tabTitle}", URL: "${tabUrl}"]\n\n${text}`;
  }

  try {
    const payload = { message: finalMessage };
    if (window.currentSessionId) {
      payload.sessionId = window.currentSessionId;
    }
    const res = await fetch(`${BASE_URL}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    });
    const data = await res.json().catch(() => ({}));
    if (data && data.sessionId) {
      window.currentSessionId = data.sessionId;
    }
    if (!res.ok) {
      window.isWaitingForAgentStart = false;
      appendMessage("system", "Error: " + (data.error || "Failed to deliver prompt."));
      hideSpinner();
    }
  } catch (err) {

    window.isWaitingForAgentStart = false;
    appendMessage("system", "Error: Failed to deliver prompt.");
    hideSpinner();
  }
}

// Abort Execution
async function abortExecution() {
  window.isWaitingForAgentStart = false;
  try {
    if (!window.currentSessionId) throw new Error("No selected chat session");
    const result = await fetch(`${BASE_URL}/api/abort`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId: window.currentSessionId }),
    });
    if (!result.ok) {
      const data = await result.json().catch(() => ({}));
      throw new Error(data.error || "Abort rejected");
    }
    appendMessage("system", "Halt signal sent to this chat session.");
  } catch (err) {
    alert("Failed to send abort command: " + err.message);
  }
}

// ─────────────────────────────────────────────────────────────────────────────

// Poll Active Info
function startPolling() {
  stopPolling();
  pollChecklistAndAgents();
  taskPollInterval = setInterval(pollChecklistAndAgents, 2500);
}

function stopPolling() {
  if (taskPollInterval) {
    clearInterval(taskPollInterval);
    taskPollInterval = null;
  }
}

async function pollChecklistAndAgents() {
  if (document.hidden) return;
  let tasks = [];
  let subagents = [];
  let superagents = [];

  // Poll tasks
  try {
    const resTasks = await fetch(`${BASE_URL}/api/tasks`);
    if (resTasks.ok) {
      const data = await resTasks.json();
      tasks = data.tasks || [];
      renderTasks(tasks);
    }
  } catch {}

  // Poll agent hierarchy instances
  try {
    const resInsts = await fetch(`${BASE_URL}/api/instances`);
    if (resInsts.ok) {
      const data = await resInsts.json();
      subagents = data.subagents || [];
      superagents = data.superagents || [];
      renderAgentsTree(subagents, superagents);
    }
  } catch {}
}
let checklistDecayInterval = null;

// Render task list in the persistent panel above the input area
function renderTasks(tasks) {
  const panel = document.getElementById("persistent-tasks-panel");
  if (!panel) return;

  if (!tasks || tasks.length === 0) {
    panel.classList.add("hidden");
    if (checklistDecayInterval) {
      clearInterval(checklistDecayInterval);
      checklistDecayInterval = null;
    }
    return;
  }

  window.currentTasksList = tasks;
  window.completedTaskTimestamps = window.completedTaskTimestamps || new Map();

  const now = Date.now();
  
  // Record timestamps for completed tasks
  tasks.forEach(t => {
    if (t.status === "x") {
      if (!window.completedTaskTimestamps.has(t.text)) {
        window.completedTaskTimestamps.set(t.text, now);
      }
    } else {
      window.completedTaskTimestamps.delete(t.text);
    }
  });

  // Filter and map tasks with remainingSeconds
  let activeDecayCount = 0;
  const processedTasks = tasks.map(t => {
    if (t.status === "x") {
      const completionTime = window.completedTaskTimestamps.get(t.text) || now;
      const elapsed = now - completionTime;
      const remainingSeconds = Math.max(0, Math.ceil((15000 - elapsed) / 1000));
      if (remainingSeconds > 0) {
        activeDecayCount++;
      }
      return { ...t, remainingSeconds };
    }
    return t;
  }).filter(t => {
    return t.status !== "x" || t.remainingSeconds > 0;
  });

  // Set up 1s refresh interval if there are active decay countdowns
  if (activeDecayCount > 0) {
    if (!checklistDecayInterval) {
      checklistDecayInterval = setInterval(() => {
        renderTasks(window.currentTasksList);
      }, 1000);
    }
  } else {
    if (checklistDecayInterval) {
      clearInterval(checklistDecayInterval);
      checklistDecayInterval = null;
    }
  }

  // If all tasks are completed and expired, the list becomes empty
  if (processedTasks.length === 0) {
    panel.classList.add("hidden");
    return;
  }

  panel.classList.remove("hidden");

  // Auto-expand content panel when tasks update
  const content = document.getElementById("persistent-tasks-content");
  const chevron = document.getElementById("persistent-tasks-chevron");
  
  const serialized = JSON.stringify(processedTasks);
  if (serialized === window.lastSerializedTasks) {
    panel.classList.remove("hidden");
    return;
  }
  window.lastSerializedTasks = serialized;

  if (content) content.classList.remove("hidden");
  if (chevron) chevron.textContent = "▼";

  let completed = 0;
  processedTasks.forEach(t => {
    if (t.status === "x") completed++;
  });

  const countEl = document.getElementById("persistent-tasks-count");
  if (countEl) {
    countEl.textContent = `${completed}/${processedTasks.length}`;
  }

  const listEl = document.getElementById("persistent-tasks-list");
  if (listEl) {
    listEl.innerHTML = "";
    processedTasks.forEach(t => {
      const row = document.createElement("div");
      row.className = "flex items-center gap-1.5 py-[1px] text-[10px] font-sans leading-tight";

      let icon = "○";
      let textClass = "text-vscode-primary";

      if (t.status === "x") {
        icon = "✓";
        textClass = "line-through text-vscode-muted";
      } else if (t.status === "/") {
        icon = "◌";
        textClass = "text-vscode-bright font-medium";
      }

      const iconSpan = document.createElement("span");
      iconSpan.className = `font-mono text-[9px] select-none ${t.status === '/' ? 'animate-spin inline-block text-vscode-blue' : (t.status === 'x' ? 'text-green-success font-bold' : 'text-vscode-muted')}`;
      iconSpan.textContent = icon;

      const textSpan = document.createElement("span");
      textSpan.className = `${textClass} flex-1 overflow-hidden text-ellipsis`;
      if (t.status === "x" && t.remainingSeconds !== undefined) {
        textSpan.textContent = `${t.text} ~ Hide in (${t.remainingSeconds}s)`;
      } else {
        textSpan.textContent = t.text;
      }

      row.appendChild(iconSpan);
      row.appendChild(textSpan);
      listEl.appendChild(row);
    });
  }
  
  scrollToBottom();
}

// Render active subagents/superagents inside the persistent tasks panel
function renderAgentsTree(subagents, superagents) {
  const section = document.getElementById("persistent-agents-section");
  const listEl = document.getElementById("persistent-agents-list");
  if (!section || !listEl) return;

  const hasAgents = (subagents && subagents.length > 0) || (superagents && superagents.length > 0);
  if (!hasAgents) {
    section.classList.add("hidden");
    listEl.innerHTML = "";
    return;
  }

  section.classList.remove("hidden");
  listEl.innerHTML = "";

  superagents.forEach(sa => {
    const chip = document.createElement("div");
    const isCompleted = sa.status === "completed" || sa.status === "done";
    const statusKey = isCompleted ? "done" : (sa.status === "running" ? "running" : (sa.status === "error" ? "error" : "todo"));
    chip.className = `agent-chip chip-super chip-${statusKey}`;
    chip.title = `Superagent: ${sa.role} (${sa.status})`;
    chip.innerHTML = `<span class="chip-icon">◈</span><span class="chip-text">${typeof escapeHtml === "function" ? escapeHtml(String(sa.role == null ? "" : sa.role)) : String(sa.role == null ? "" : sa.role)}</span>`;

    if (isCompleted && sa.result) {
      chip.addEventListener("click", () => {
        showSummaryModal(`Superagent: ${sa.role}`, sa.result);
      });
    }

    listEl.appendChild(chip);
  });

  subagents.forEach(sub => {
    const chip = document.createElement("div");
    const isCompleted = sub.status === "completed" || sub.status === "done";
    const statusKey = isCompleted ? "done" : (sub.status === "running" ? "running" : (sub.status === "error" ? "error" : "todo"));
    chip.className = `agent-chip chip-sub chip-${statusKey}`;
    chip.title = `Subagent: ${sub.typeName} (${sub.status})`;
    chip.innerHTML = `<span class="chip-icon">◆</span><span class="chip-text">${typeof escapeHtml === "function" ? escapeHtml(String(sub.typeName == null ? "" : sub.typeName)) : String(sub.typeName == null ? "" : sub.typeName)}</span>`;

    if (isCompleted && sub.result) {
      chip.addEventListener("click", () => {
        showSummaryModal(`Subagent: ${sub.typeName}`, sub.result);
      });
    }

    listEl.appendChild(chip);
  });

  scrollToBottom();
}

// [Rendering helpers, appendMessage, finishFooter, spinner controls, workspaces rendering moved to sidepanel-ui.js]



// [History rendering handled in sidepanel-history.js]

function updateSetupRecentWorkspaces() {
  renderWorkspaceListOnly();
}

// Tab Switching and Sidebar Navigation Logic
let activeSidebarTab = "history";

function switchSidebarTab(tabId) {
  const leftSidebar = document.getElementById("left-sidebar");
  const sidebarTitle = document.getElementById("left-sidebar-title");
  
  if (leftSidebar) {
    leftSidebar.classList.remove("hidden");
  }
  
  // Reset tab button active states
  if (tabWorkspace) tabWorkspace.classList.remove("active");
  if (tabHistory) tabHistory.classList.remove("active");
  if (tabMacros) tabMacros.classList.remove("active");
  if (tabVision) tabVision.classList.remove("active");
  if (tabAdvisor) tabAdvisor.classList.remove("active");
  
  // Hide all sidebar views
  if (viewWorkspace) viewWorkspace.classList.add("hidden");
  if (viewHistory) viewHistory.classList.add("hidden");
  if (viewMacros) viewMacros.classList.add("hidden");
  if (viewVision) viewVision.classList.add("hidden");
  if (viewAdvisor) viewAdvisor.classList.add("hidden");
  
  if (tabId === "history") {
    if (tabHistory) tabHistory.classList.add("active");
    if (viewHistory) viewHistory.classList.remove("hidden");
    if (sidebarTitle) sidebarTitle.textContent = "Saved Sessions";
    activeSidebarTab = "history";
    loadChatHistorySessions();
  } else if (tabId === "macros") {
    if (tabMacros) tabMacros.classList.add("active");
    if (viewMacros) viewMacros.classList.remove("hidden");
    if (sidebarTitle) sidebarTitle.textContent = "Browser Macros";
    activeSidebarTab = "macros";
    loadBrowserMacrosList();
  } else if (tabId === "vision") {
    if (tabVision) tabVision.classList.add("active");
    if (viewVision) viewVision.classList.remove("hidden");
    if (sidebarTitle) sidebarTitle.textContent = "UI Vision";
    activeSidebarTab = "vision";
  } else if (tabId === "advisor") {
    if (tabAdvisor) tabAdvisor.classList.add("active");
    if (viewAdvisor) viewAdvisor.classList.remove("hidden");
    if (sidebarTitle) sidebarTitle.textContent = "Advisor";
    activeSidebarTab = "advisor";
    loadAdvisorPanel();
  }
}

function handleSidebarTabClick(tabId) {
  const leftSidebar = document.getElementById("left-sidebar");
  const tabButton = tabId === "history" ? tabHistory : tabId === "macros" ? tabMacros : tabId === "advisor" ? tabAdvisor : tabVision;
  
  if (leftSidebar && !leftSidebar.classList.contains("hidden") && activeSidebarTab === tabId) {
    // Toggle off
    leftSidebar.classList.add("hidden");
    if (tabButton) tabButton.classList.remove("active");
  } else {
    switchSidebarTab(tabId);
  }
}

// Legacy switchTab wrapper for backward compatibility
function switchTab(tabId) {
  if (tabId === "chat") {
    const leftSidebar = document.getElementById("left-sidebar");
    if (leftSidebar) {
      leftSidebar.classList.add("hidden");
    }
    if (tabWorkspace) tabWorkspace.classList.remove("active");
    if (tabHistory) tabHistory.classList.remove("active");
    if (tabMacros) tabMacros.classList.remove("active");
    if (tabVision) tabVision.classList.remove("active");
    if (tabAdvisor) tabAdvisor.classList.remove("active");
  } else {
    switchSidebarTab(tabId);
  }
}

// ─── Browser Macros Panel ────────────────────────────────────────────────────
async function loadBrowserMacrosList() {
  const container = document.getElementById("macros-list");
  if (!container || !BASE_URL) return;
  container.innerHTML = `<div class="p-3 text-center text-vscode-muted text-[11px]">Loading...</div>`;
  try {
    const res = await fetch(`${BASE_URL}/api/browser/macros`);
    const macros = await res.json();
    if (!macros || macros.length === 0) {
      container.innerHTML = `<div class="p-3 text-center text-vscode-muted text-[11px]">No macros saved yet.<br>Ask the AI agent to create one with <code>control_browser_macro_save</code>.</div>`;
      return;
    }
    container.innerHTML = "";
    macros.forEach(macro => {
      const card = document.createElement("div");
      card.className = "p-2 rounded border border-vscode-dim bg-vscode-inner flex flex-col gap-1 text-[11px]";
      const esc = (value) => (typeof escapeHtml === "function" ? escapeHtml(String(value == null ? "" : value)) : String(value == null ? "" : value));
      const paramList = macro.params ? Object.entries(macro.params).map(([k, v]) => `<span class="text-vscode-muted">{{${esc(k)}}}</span>: ${esc(v)}`).join(", ") : "";
      card.innerHTML = `
        <div class="flex justify-between items-start gap-1">
          <div>
            <span class="font-semibold text-vscode-light">${esc(macro.name)}</span>
            <span class="ml-2 text-vscode-muted">(${esc(Array.isArray(macro.steps) ? macro.steps.length : 0)} steps)</span>
          </div>
          <button class="btn-macro-delete text-vscode-muted hover:text-red-400 text-[10px] cursor-pointer border-0 bg-transparent" data-name="${esc(macro.name)}" title="Delete macro">✕</button>
        </div>
        <div class="text-vscode-muted leading-relaxed">${esc(macro.description || "")}</div>
        ${paramList ? `<div class="text-vscode-muted text-[10px]">Params: ${paramList}</div>` : ""}
      `;
      card.querySelector(".btn-macro-delete").addEventListener("click", async (e) => {
        const name = e.target.dataset.name;
        if (!confirm(`Delete macro "${name}"?`)) return;
        await fetch(`${BASE_URL}/api/browser/macros`, {
          method: "DELETE",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name })
        });
        loadBrowserMacrosList();
      });
      container.appendChild(card);
    });
  } catch (err) {
    container.innerHTML = `<div class="p-3 text-center text-vscode-muted text-[11px]">Failed to load macros: ${err.message}</div>`;
  }
}

const btnRefreshMacros = document.getElementById("btn-refresh-macros");
if (btnRefreshMacros) btnRefreshMacros.addEventListener("click", loadBrowserMacrosList);

// ─── Advisor Panel ────────────────────────────────────────────────────────────
async function loadAdvisorPanel() {
  const container = document.getElementById("advisor-panel");
  if (!container) return;
  if (!BASE_URL) {
    container.innerHTML = `<div class="p-3 text-center text-vscode-muted text-[11px]">Connect to Core to read advisor status.</div>`;
    return;
  }
  container.innerHTML = `<div class="p-3 text-center text-vscode-muted text-[11px]">Loading...</div>`;
  try {
    const res = await fetch(`${BASE_URL}/api/advisor/status`);
    const payload = await res.json();
    if (!payload || payload.success !== true) {
      throw new Error(payload && payload.error ? payload.error : "unexpected response");
    }
    const config = payload.config || {};
    const metrics = payload.metrics || {};
    const onOff = (value) => (value === false ? "off" : "on");
    const row = (label, value) =>
      `<div class="flex justify-between gap-1"><span class="text-vscode-muted">${escapeHtml(label)}</span><span class="font-mono text-vscode-light">${escapeHtml(value)}</span></div>`;
    const card = (title, rows) =>
      `<div class="p-2 rounded border border-vscode-dim bg-vscode-inner flex flex-col gap-1 text-[11px]">
         <div class="font-semibold text-vscode-light uppercase tracking-wider text-[10px]">${escapeHtml(title)}</div>
         ${rows}
       </div>`;

    const guardRows = [
      row("Enabled", onOff(config.enabled)),
      row("Warn / pause", `${config.warnThreshold ?? "?"} / ${config.pauseThreshold ?? "?"}`),
      row("Error threshold", config.errorThreshold ?? "?"),
      row("Read window", `${config.readRepeatWindow ?? "?"} steps`),
      row("Adaptive scaling", onOff(config.adaptiveScaling)),
      row("Pattern memory", onOff(config.patternMemory)),
    ].join("");

    const metricRows = [
      row("Events", metrics.totalEvents ?? 0),
      row("Warnings", metrics.totalWarnings ?? 0),
      row("Pauses", metrics.totalPauses ?? 0),
      row("Telemetry (soft)", metrics.totalTelemetry ?? 0),
      row("Repeat warns", metrics.repeatedWarnings ?? 0),
    ].join("");

    const topTools = Array.isArray(metrics.topLoopTools) && metrics.topLoopTools.length
      ? card("Top repeated tools", metrics.topLoopTools.map((entry) => row(entry.tool, entry.count)).join(""))
      : "";
    const reasons = metrics.reasonsCount && Object.keys(metrics.reasonsCount).length
      ? card("Warning breakdown", Object.entries(metrics.reasonsCount).map(([reason, count]) => row(reason, count)).join(""))
      : "";

    container.innerHTML = card("Loop guard", guardRows) + card("Session metrics", metricRows) + topTools + reasons;
  } catch (err) {
    container.innerHTML = `<div class="p-3 text-center text-vscode-muted text-[11px]">Failed to load advisor status: ${escapeHtml(err.message)}</div>`;
  }
}

const btnRefreshAdvisor = document.getElementById("btn-refresh-advisor");
if (btnRefreshAdvisor) btnRefreshAdvisor.addEventListener("click", loadAdvisorPanel);

// [Document rendering, markdown parsing, and sessions switcher moved to sidepanel-ui.js and sidepanel-history.js]

window.updateWorkspaceRequiredUI = function() {
  const activeWorkspaceText = document.getElementById("active-workspace-text");
  const isWorkspaceConnected = activeWorkspaceText && activeWorkspaceText.textContent && activeWorkspaceText.textContent !== "Not Selected";
  const emptyState = document.getElementById("workspace-empty-state");
  const chatContent = document.getElementById("chat-content-container");

  if (!isWorkspaceConnected) {
    if (emptyState) {
      emptyState.style.display = "flex";
    }
    if (chatContent) {
      chatContent.style.display = "none";
    }
  } else {
    if (emptyState) {
      emptyState.style.display = "none";
    }
    if (chatContent) {
      chatContent.style.display = "flex";
    }
  }
};

// Active Browser Tab Tracker
let currentActiveTab = null;
let lastSentTitle = null;
let lastSentUrl = null;
let lastSentProfileName = null;

function updateCurrentTabInfo() {
  if (document.hidden) return;
  if (typeof chrome !== "undefined" && chrome.tabs) {
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      const titleSpan = document.getElementById("current-tab-title");
      if (!titleSpan) return;
      if (tabs && tabs.length > 0) {
        currentActiveTab = tabs[0];
        const title = currentActiveTab.title || "No Title";
        const url = currentActiveTab.url || "";
        titleSpan.textContent = `${title} (${url})`;
        titleSpan.title = `${title}\n${url}`;

        const profileName = window.extensionProfileName || "";
        if (title !== lastSentTitle || url !== lastSentUrl || profileName !== lastSentProfileName) {
          lastSentTitle = title;
          lastSentUrl = url;
          lastSentProfileName = profileName;

          if (extensionClientId && extensionWindowId) {
            fetch(`${BASE_URL}/api/browser/update-instance`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                clientId: extensionClientId,
                windowId: extensionWindowId,
                source: extensionSource,
                profileName: profileName,
                tabTitle: title,
                tabUrl: url
              })
            }).catch(() => {});
          }
        }
      } else {
        currentActiveTab = null;
        titleSpan.textContent = "None (No active tab)";
        titleSpan.title = "";

        const profileName = window.extensionProfileName || "";
        if ("" !== lastSentTitle || "" !== lastSentUrl || profileName !== lastSentProfileName) {
          lastSentTitle = "";
          lastSentUrl = "";
          lastSentProfileName = profileName;

          if (extensionClientId && extensionWindowId) {
            fetch(`${BASE_URL}/api/browser/update-instance`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                clientId: extensionClientId,
                windowId: extensionWindowId,
                profileName: profileName,
                tabTitle: "",
                tabUrl: ""
              })
            }).catch(() => {});
          }
        }
      }
    });
  }
}

// Set up listeners for tab changes
if (typeof chrome !== "undefined" && chrome.tabs) {
  chrome.tabs.onActivated.addListener(updateCurrentTabInfo);
  chrome.tabs.onUpdated.addListener(updateCurrentTabInfo);
  chrome.runtime.onMessage.addListener((message) => {
    if (message.type === "PAGE_NAVIGATION_COMPLETE") {
      window.__lastNavigationUrl = message.url;
      const badge = document.getElementById("vision-nav-badge");
      const visionBtn = document.getElementById("tab-vision");
      if (badge) badge.classList.remove("hidden");
      if (visionBtn) visionBtn.title = "Vision — Page changed, re-detect recommended";
    }
  });
  // Also run initially
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", () => {
      setTimeout(updateCurrentTabInfo, 100);
    });
  } else {
    setTimeout(updateCurrentTabInfo, 100);
  }

  // Fallback tab polling
  setInterval(updateCurrentTabInfo, 2000);

  // Re-register SSE instance with fresh windowId
  function reRegisterInstance() {
    if (eventSource) {
      eventSource.close();
      eventSource = null;
    }
    setupSSE();
    // Also update server immediately
    if (extensionClientId && extensionWindowId) {
      fetch(`${BASE_URL}/api/browser/update-instance`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          clientId: extensionClientId,
          windowId: extensionWindowId,
          source: extensionSource,
          profileName: window.extensionProfileName || "",
          tabTitle: currentActiveTab ? currentActiveTab.title : "",
          tabUrl: currentActiveTab ? currentActiveTab.url : ""
        })
      }).catch(() => {});
    }
  }

  // Track window focus changes — update windowId when user switches Chrome window
  if (typeof chrome !== "undefined" && chrome.windows) {
    chrome.windows.onFocusChanged.addListener((windowId) => {
      if (windowId !== chrome.windows.WINDOW_ID_NONE) {
        extensionWindowId = String(windowId);
        reRegisterInstance();
      }
    });
  }
}


