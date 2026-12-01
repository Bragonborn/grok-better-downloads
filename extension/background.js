import { parsePostUrl } from './lib/grok-api.js';

// Toolbar icon opens the side panel; the content script can ask for it on Save.
chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});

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
