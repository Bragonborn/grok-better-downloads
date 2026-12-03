import { parsePostUrl } from './lib/grok-api.js';

// Toolbar icon opens the side panel; the content script can ask for it on Save.
chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});

// After an install, update or reload, grok.com tabs that are already open have no working page script:
// the Save button on them is dead and the side panel cannot read the gallery through them. Put a fresh
// one in, so nobody has to reload their tabs.
chrome.runtime.onInstalled.addListener(async () => {
  try {
    for (const tab of await chrome.tabs.query({ url: 'https://grok.com/*' })) {
      if (!tab.discarded) chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['content/loader.js'] }).catch(() => {});
    }
  } catch {
    // the side panel does the same when it needs a tab
  }
});

// Keyboard shortcut (default Alt+S, change at chrome://extensions/shortcuts) does what the page's Save button does.
chrome.commands.onCommand.addListener((command, tab) => {
  if (command !== 'save-session' || !tab || !parsePostUrl(tab.url || '')) return;
  // Opened synchronously inside the listener to keep the user gesture.
  chrome.sidePanel.open({ windowId: tab.windowId })
    .then(() => true, () => false)
    .then((panelOpened) => chrome.tabs.sendMessage(tab.id, { type: 'save-session', panelOpened }))
    .catch(() => {}); // content script not loaded yet
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg && msg.type === 'open-panel' && sender.tab) {
    // Called synchronously inside the listener to keep the user gesture.
    chrome.sidePanel.open({ windowId: sender.tab.windowId })
      .then(() => sendResponse({ opened: true }))
      .catch((e) => sendResponse({ opened: false, error: e.message }));
    return true;
  }
  return false;
});
