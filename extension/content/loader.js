// Content scripts cannot be ES modules; load the real code as one (listed in web_accessible_resources).
import(chrome.runtime.getURL('content/button.js')).catch((e) => console.error('[Grok Archiver]', e));
