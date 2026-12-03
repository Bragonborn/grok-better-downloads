// fetch() for the side panel that goes through an open grok.com tab, so the user's login applies.
// First it asks the page script (content/button.js). If that is not there or not answering, it runs the
// request in the tab directly, which needs no page script at all. Failing that it opens grok.com in a
// background tab. It never reloads a tab the user has open.

export class NoGrokTabError extends Error {
  constructor(message = 'Open grok.com in a tab and keep it open') {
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

// Runs inside the grok.com tab (chrome.scripting copies it there), so it must not use anything from this file.
export async function fetchInPage(url) {
  try {
    const res = await fetch(url, { credentials: 'include', headers: { Accept: 'application/json' } });
    return { status: res.status, text: await res.text() };
  } catch (e) {
    return { error: String((e && e.message) || e) };
  }
}

// tabs: chrome.tabs. scripting: chrome.scripting. Returns just enough of a Response for grok-api.js.
export function makeTabFetch(tabs, {
  scripting = null, timeoutMs = 60000, now = () => Date.now(),
} = {}) {
  const kept = new Set();
  const reinjected = new Set();
  let opened = 0;
  let openedAt = -Infinity;

  function toResponse(reply, tab) {
    if (!kept.has(tab.id) && tabs.update) {
      // Chrome's Memory Saver would otherwise put a background tab to sleep during a long run.
      kept.add(tab.id);
      try { Promise.resolve(tabs.update(tab.id, { autoDiscardable: false })).catch(() => {}); } catch { /* not vital */ }
    }
    if (reply.error) throw new Error(reply.error);
    const { status, text } = reply;
    return { status, ok: status >= 200 && status < 300, text: async () => text };
  }

  // Asks the page script in each tab in turn. Returns a Response, or null when none answered.
  async function ask(url, open, seen) {
    for (const tab of open) {
      let reply;
      try {
        reply = await withTimeout(tabs.sendMessage(tab.id, { type: 'grok-fetch', url }), timeoutMs);
      } catch (e) {
        if (e instanceof TabTimeoutError) seen.timedOut = true;
        continue; // no page script in this tab, or the tab went away
      }
      if (reply) return toResponse(reply, tab);
    }
    return null;
  }

  // Runs the request in each tab in turn, without the page script. Returns a Response or null.
  async function direct(url, open, seen) {
    for (const tab of open) {
      let reply;
      try {
        const frames = await withTimeout(scripting.executeScript({ target: { tabId: tab.id }, func: fetchInPage, args: [url] }), timeoutMs);
        reply = frames && frames[0] && frames[0].result;
      } catch (e) {
        if (e instanceof TabTimeoutError) seen.timedOut = true;
        else seen.why = String((e && e.message) || e); // a tab we may not touch (error page, still loading)
        continue;
      }
      if (!reply) continue;
      if (!reinjected.has(tab.id)) {
        // Not needed for reading the gallery; it brings the Save button back in that tab.
        reinjected.add(tab.id);
        try { Promise.resolve(scripting.executeScript({ target: { tabId: tab.id }, files: [PAGE_SCRIPT] })).catch(() => {}); } catch { /* not vital */ }
      }
      return toResponse(reply, tab);
    }
    return null;
  }

  return async function tabFetch(url) {
    const seen = { timedOut: false };
    const awake = (await tabs.query({ url: GROK_TABS })).filter((t) => !t.discarded);
    let res = await ask(url, awake, seen);
    // No page script answered (after an extension update the one in an open tab is dead, and on some
    // setups it does not start at all): do the request in the tab ourselves.
    if (!res && scripting) res = await direct(url, awake, seen);
    if (res) return res;
    if (seen.timedOut) throw new Error('The grok.com tab did not answer in time');

    // Still nobody: open grok.com ourselves. The next attempt, a few seconds on, will find that tab.
    if (tabs.create && opened < MAX_TABS_OPENED && now() - openedAt >= OPEN_AGAIN_MS) {
      opened++;
      openedAt = now();
      await tabs.create({ url: OPEN_URL, active: false });
      throw new NoGrokTabError('Opening grok.com in a background tab to read your gallery. Keep that tab open.');
    }
    if (now() - openedAt < OPEN_AGAIN_MS) throw new NoGrokTabError('Waiting for the grok.com tab to load…');
    throw new NoGrokTabError(`Could not reach grok.com through any tab${seen.why ? ` (Chrome says: ${seen.why})` : ''}. Open grok.com and check that you are logged in.`);
  };
}
