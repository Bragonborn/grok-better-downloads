// Content scripts cannot be ES modules; load the real code as one (listed in web_accessible_resources).
// The side panel injects this file again into a tab whose copy stopped working (the extension was updated or
// reloaded while the tab stayed open). The query makes that second run load the code afresh, not from cache.
import(chrome.runtime.getURL('content/button.js') + '?run=' + Date.now()).catch((e) => console.error('[Grok Archiver]', e));
