// Floating "Save session" button on Grok Imagine post pages.
import { parsePostUrl, resolveConversationId, fetchSession, isGalleryApiUrl, NotLoggedInError } from '../lib/grok-api.js';
import { enqueueJob, getJob, updateJob, jobKey } from '../lib/jobs.js';
import { describeJob } from '../lib/status.js';

const storage = chrome.storage.local;
const TONE_COLORS = { idle: '#1d9bf0', busy: '#4b5563', ok: '#16a34a', warn: '#d97706', error: '#dc2626' };
const ONLY_OPEN_PANEL = new Set(['queued', 'running', 'paused', 'waiting-permission']);

let current = null; // { href, post, conversationId }
let button = null;

// This script can be put into the same page more than once: the side panel and background.js inject it
// again when the copy already there stopped working (extension updated or reloaded). The newest copy
// takes over; older ones go quiet.
const INSTANCE = `${Date.now()}-${Math.random()}`;
document.documentElement.dataset.grokArchiver = INSTANCE;
const isNewest = () => document.documentElement.dataset.grokArchiver === INSTANCE;

function ensureButton() {
  if (button) return button;
  // Left behind by a copy of this script from before the extension was updated or reloaded.
  for (const old of document.querySelectorAll('#grok-archiver-save')) old.remove();
  button = document.createElement('button');
  button.type = 'button';
  button.id = 'grok-archiver-save';
  Object.assign(button.style, {
    position: 'fixed', top: '12px', left: '50%', transform: 'translateX(-50%)', zIndex: '2147483647',
    padding: '8px 16px', borderRadius: '999px', border: 'none', color: '#fff',
    font: '600 13px system-ui, sans-serif', cursor: 'pointer', boxShadow: '0 2px 8px rgba(0,0,0,.25)',
  });
  button.addEventListener('click', onClick);
  document.documentElement.appendChild(button);
  return button;
}

function show(text, tone) {
  const b = ensureButton();
  b.hidden = false;
  b.textContent = text;
  b.style.background = TONE_COLORS[tone] || TONE_COLORS.idle;
}

function hide() {
  if (button) button.hidden = true;
}

async function renderFor(conversationId) {
  const job = conversationId ? await getJob(storage, conversationId) : null;
  const d = describeJob(job);
  show(d.text, d.tone);
}

async function onClick() {
  if (!current) return;
  // First, while the click still counts as a user gesture.
  const panelOpened = chrome.runtime.sendMessage({ type: 'open-panel' }).then((r) => r && r.opened, () => false);
  await save(panelOpened);
}

// panelOpened: boolean, or a promise of one.
async function save(panelOpened) {
  if (!current) return;
  const target = current;
  const existing = target.conversationId ? await getJob(storage, target.conversationId) : null;

  if (existing && existing.status === 'index-locked') {
    await updateJob(storage, target.conversationId, { status: 'queued', message: '' });
  } else if (!existing || !ONLY_OPEN_PANEL.has(existing.status)) {
    show('Reading session…', 'busy');
    try {
      const resolved = await resolveConversationId(target.post);
      const { payload, rawText } = await fetchSession(resolved);
      target.conversationId = (payload && payload.conversationId) || resolved;
      await enqueueJob(storage, {
        conversationId: target.conversationId, rawText, sourceUrl: target.href, fetchedAt: new Date().toISOString(),
      });
    } catch (e) {
      show(e instanceof NotLoggedInError ? 'Log in to Grok first' : `Could not read session: ${e.message}`, 'error');
      return;
    }
  }

  if (current === target) await renderFor(target.conversationId);
  const opened = await panelOpened;
  if (!opened && current === target) show('Queued — click the Archiver toolbar icon to start', 'warn');
}

function onUrlChange() {
  if (!isNewest()) {
    clearInterval(urlPoll);
    if (button) button.remove();
    return;
  }
  const post = parsePostUrl(location.href);
  if (!post) {
    current = null;
    hide();
    return;
  }
  if (current && current.href === location.href) return;
  current = { href: location.href, post, conversationId: post.conversationId };
  renderFor(current.conversationId);
}

// Keyboard shortcut, relayed by background.js after it opened the panel.
chrome.runtime.onMessage.addListener((msg) => {
  if (!msg || msg.type !== 'save-session' || !isNewest()) return;
  onUrlChange(); // don't wait for the poll if Grok just navigated
  save(msg.panelOpened);
});

// "Save all sessions" runs in the side panel but reads Grok through this tab, so the user's login applies.
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.type !== 'grok-fetch' || !isNewest()) return false;
  if (!isGalleryApiUrl(msg.url)) {
    sendResponse({ error: 'Not a Grok gallery address' });
    return false;
  }
  fetch(msg.url, { credentials: 'include', headers: { Accept: 'application/json' } })
    .then(async (res) => sendResponse({ status: res.status, text: await res.text() }))
    .catch((e) => sendResponse({ error: e.message }));
  return true; // answer comes later
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && current && current.conversationId && changes[jobKey(current.conversationId)]) {
    renderFor(current.conversationId);
  }
});

const urlPoll = setInterval(onUrlChange, 500);
onUrlChange();
