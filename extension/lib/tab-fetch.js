// fetch() for the side panel that goes through an open grok.com tab (answered by content/button.js).

export class NoGrokTabError extends Error {
  constructor() {
    super('Open grok.com in a tab and keep it open (reload the tab if it is already open)');
    this.name = 'NoGrokTabError';
  }
}

class TabTimeoutError extends Error {}

function withTimeout(promise, ms) {
  let timer;
  const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new TabTimeoutError()), ms); });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

// tabs: chrome.tabs. Returns just enough of a Response for grok-api.js.
export function makeTabFetch(tabs, { timeoutMs = 60000 } = {}) {
  const kept = new Set();
  return async function tabFetch(url) {
    const open = (await tabs.query({ url: 'https://grok.com/*' })).filter((t) => !t.discarded);
    let timedOut = false;
    for (const tab of open) {
      let reply;
      try {
        reply = await withTimeout(tabs.sendMessage(tab.id, { type: 'grok-fetch', url }), timeoutMs);
      } catch (e) {
        if (e instanceof TabTimeoutError) timedOut = true;
        continue; // tab opened before the extension was (re)loaded, or it went away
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
    if (timedOut) throw new Error('The grok.com tab did not answer in time');
    throw new NoGrokTabError();
  };
}
