const DEFAULT_SETTINGS = {
  baseUrl: "http://localhost:7888",
  rememberToken: true,
  theme: "system"
};

const broadcast = (message) => {
  chrome.runtime.sendMessage(message).catch(() => {
    // The side panel is usually closed; a missing receiver is expected.
  });
};

chrome.sidePanel
  .setPanelBehavior({ openPanelOnActionClick: true })
  .catch((error) => console.error("[BACKGROUND] side panel behavior failed", error));

chrome.runtime.onInstalled.addListener(async () => {
  const stored = await chrome.storage.local.get(Object.keys(DEFAULT_SETTINGS));
  const missing = Object.fromEntries(
    Object.entries(DEFAULT_SETTINGS).filter(([key]) => stored[key] === undefined)
  );
  if (Object.keys(missing).length > 0) await chrome.storage.local.set(missing);
});

chrome.action.onClicked.addListener(async (tab) => {
  if (!tab.windowId) return;
  try {
    await chrome.sidePanel.open({ windowId: tab.windowId });
  } catch (error) {
    console.error("[BACKGROUND] side panel open failed", error);
  }
});

chrome.webNavigation.onCompleted.addListener((details) => {
  if (details.frameId !== 0) return;
  broadcast({
    type: "PAGE_NAVIGATION_COMPLETE",
    tabId: details.tabId,
    url: details.url
  });
}, { url: [{ schemes: ["http", "https"] }] });

chrome.tabs.onActivated.addListener(async ({ tabId, windowId }) => {
  try {
    const tab = await chrome.tabs.get(tabId);
    broadcast({ type: "ACTIVE_TAB_UPDATE", windowId, tabId, url: tab.url, title: tab.title });
  } catch {
    // The tab can disappear between activation and lookup.
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  broadcast({ type: "TAB_CLOSED", tabId });
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type !== "GET_ACTIVE_TAB") return undefined;
  chrome.tabs
    .query({ active: true, lastFocusedWindow: true })
    .then(([tab]) => sendResponse(tab ? {
      tabId: tab.id,
      windowId: tab.windowId,
      url: tab.url,
      title: tab.title,
      favIconUrl: tab.favIconUrl
    } : null))
    .catch(() => sendResponse(null));
  return true;
});
