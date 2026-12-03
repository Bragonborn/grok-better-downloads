// fetch() for the side panel that goes through an open grok.com tab (answered by content/button.js).
// If no tab answers it gets one itself: it puts the page script back into open grok.com tabs, and
// failing that opens grok.com in a background tab. It never reloads a tab the user has open.

export class NoGrokTabError extends Error {
  constructor(message = 'Open grok.com in a tab and keep it open (reload the tab if it is already open)') {
    super(message);
    this.name = 'NoGrokTabError';
  }
}

class TabTimeoutError extends Error {}

function withTimeout(promise, ms) {
  let timer;
  const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new TabTimeoutError()), ms); });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

const GROK_TABS = 'https://grok.com/*';
export const PAGE_SCRIPT = 'content/loader.js';
export const OPEN_URL = 'https://grok.com/imagine';
export const MAX_TABS_OPENED = 2; // per panel, so a Grok that never answers cannot fill the window with tabs
export const OPEN_AGAIN_MS = 60000;

// tabs: chrome.tabs. scripting: chrome.scripting. Returns just enough of a Response for grok-api.js.
export function makeTabFetch(tabs, {
  scripting = null, timeoutMs = 60000, settleMs = 1500, now = () => Date.now(),
  wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
} = {}) {
  const kept = new Set();
  let opened = 0;
  let openedAt = -Infinity;

  // Asks each tab in turn. Returns a Response, or null when none answered.
  async function ask(url, open, seen) {
    for (const tab of open) {
      let reply;
      try {
        reply = await withTimeout(tabs.sendMessage(tab.id, { type: 'grok-fetch', url }), timeoutMs);
      } catch (e) {
        if (e instanceof TabTimeoutError) seen.timedOut = true;
        continue; // no page script in this tab, or the tab went away
      }
      if (!reply) continue;
      if (!kept.has(tab.id) && tabs.update) {
        // Chrome's Memory Saver would otherwise put a background tab to sleep during a long run.
        kept.add(tab.id);
        try { Promise.resolve(tabs.update(tab.id, { autoDiscardable: false })).catch(() => {}); } catch { /* not vital */ }
      }
      if (reply.error) throw new Error(reply.error);
      const { status, text } = reply;
      return { status, ok: status >= 200 && status < 300, text: async () => text };
    }
    return null;
  }

  return async function tabFetch(url) {
    const seen = { timedOut: false };
    const awake = (await tabs.query({ url: GROK_TABS })).filter((t) => !t.discarded);
    let res = await ask(url, awake, seen);
    if (res) return res;
    if (seen.timedOut) throw new Error('The grok.com tab did not answer in time');

    // A tab that was open before the extension was installed, updated or reloaded has no working page
    // script. Put a fresh one in and ask again.
    if (scripting && awake.length) {
      let injected = false;
      for (const tab of awake) {
        try {
          await scripting.executeScript({ target: { tabId: tab.id }, files: [PAGE_SCRIPT] });
          injected = true;
        } catch {
          // a tab we may not touch (error page, still loading)
        }
      }
      if (injected) {
        await wait(settleMs); // the page script loads its code asynchronously
        res = await ask(url, awake, seen);
        if (res) return res;
      }
    }

    // Still nobody: open grok.com ourselves. The next attempt, a few seconds on, will find that tab.
    if (tabs.create && opened < MAX_TABS_OPENED && now() - openedAt >= OPEN_AGAIN_MS) {
      opened++;
      openedAt = now();
      await tabs.create({ url: OPEN_URL, active: false });
      throw new NoGrokTabError('Opening grok.com in a background tab to read your gallery. Keep that tab open.');
    }
    if (now() - openedAt < OPEN_AGAIN_MS) throw new NoGrokTabError('Waiting for the grok.com tab to load…');
    throw new NoGrokTabError('Could not reach grok.com through any tab. Open grok.com, check that you are logged in, and reload that tab.');
  };
}
