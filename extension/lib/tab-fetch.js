// fetch() for the side panel that goes through an open grok.com tab (answered by content/button.js).

export class NoGrokTabError extends Error {
  constructor() {
    super('Open grok.com in a tab and keep it open (reload the tab if it is already open)');
    this.name = 'NoGrokTabError';
  }
}

const timeout = (ms) => new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), ms));

// tabs: chrome.tabs. Returns just enough of a Response for grok-api.js.
export function makeTabFetch(tabs, { timeoutMs = 60000 } = {}) {
  return async function tabFetch(url) {
    const open = (await tabs.query({ url: 'https://grok.com/*' })).filter((t) => !t.discarded);
    for (const tab of open) {
      let reply;
      try {
        reply = await Promise.race([tabs.sendMessage(tab.id, { type: 'grok-fetch', url }), timeout(timeoutMs)]);
      } catch {
        continue; // tab opened before the extension was (re)loaded, or it went away
      }
      if (!reply) continue;
      if (reply.error) throw new Error(reply.error);
      const { status, text } = reply;
      return { status, ok: status >= 200 && status < 300, text: async () => text };
    }
    throw new NoGrokTabError();
  };
}
