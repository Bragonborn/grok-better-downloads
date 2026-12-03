// "Save all sessions": walk the account's whole Imagine gallery and feed the job queue a few sessions
// at a time. Runs in the side panel. All progress lives in storage, so it survives closing the panel.
import { fetchConversationPage, fetchSession, NotLoggedInError, GrokHttpError } from './grok-api.js';
import { parseSession, GrokFormatError } from './parse.js';
import { listJobs, enqueueJob, removeJob, ACTIVE_STATUSES } from './jobs.js';
import { sessionSuffix } from './naming.js';
import { SCHEMA_VERSION } from './format.js';
import { readText } from './archive-fs.js';
import { NoGrokTabError } from './tab-fetch.js';

export const CRAWL_KEY = 'crawl';
export const MAX_AHEAD = 2; // sessions read from Grok but not saved yet; keeps storage and request rate low
export const REQUEST_GAP_MS = 1500; // pause after every request to grok.com (plus up to 1 s of jitter)
export const IDLE_MS = 3000;
export const BACKOFF_BASE_MS = 30000;
export const BACKOFF_MAX_MS = 600000;
export const MAX_FAILURES = 4; // failed requests in a row before giving up
export const MAX_UNREADABLE_RUN = 5; // unreadable sessions in a row: Grok's format probably changed

export async function getCrawl(storage) {
  const r = await storage.get(CRAWL_KEY);
  return r[CRAWL_KEY] || null;
}

// recheck: also re-read sessions that are already fully saved (finds videos upscaled since).
export async function startCrawl(storage, { recheck = false } = {}, now = Date.now()) {
  const crawl = {
    runId: `${now}-${Math.random().toString(36).slice(2, 8)}`,
    status: 'running', // running | stopped | done | error
    recheck: Boolean(recheck),
    pageToken: null, // next list page to read; null = first page
    exhausted: false, // true once the last list page has been read
    buffer: [], // sessions from the current page that still need a decision
    pages: 0, queued: 0, saved: 0, skipped: 0, unreadable: 0,
    failures: 0, unreadableRun: 0, backoffs: 0, resumeAt: 0,
    message: '', startedAt: now, updatedAt: now,
  };
  await storage.set({ [CRAWL_KEY]: crawl });
  return crawl;
}

// Applies a patch unless a new crawl was started meanwhile. Re-reads first, so a Stop click made
// while a request was in flight is not overwritten.
async function commit(storage, runId, patch, now) {
  const current = await getCrawl(storage);
  if (!current || current.runId !== runId) return current;
  const next = { ...current, ...patch, updatedAt: now };
  await storage.set({ [CRAWL_KEY]: next });
  return next;
}

export async function stopCrawl(storage, now = Date.now()) {
  const c = await getCrawl(storage);
  return c && c.status === 'running' ? commit(storage, c.runId, { status: 'stopped', message: '' }, now) : c;
}

export async function resumeCrawl(storage, now = Date.now()) {
  const c = await getCrawl(storage);
  if (!c || (c.status !== 'stopped' && c.status !== 'error')) return c;
  return commit(storage, c.runId, { status: 'running', failures: 0, unreadableRun: 0, backoffs: 0, resumeAt: 0, message: '' }, now);
}

// True when the archived copy is complete and Grok has not changed the session since it was read.
export function isSessionCurrent(session, conv) {
  if (!session || session.conversationId !== conv.conversationId) return false;
  if ((session.schemaVersion || 0) < SCHEMA_VERSION || !Array.isArray(session.items)) return false; // older copies lack fields
  if (conv.modifyTime && !session.modifyTime) return false; // saved from a post page: title and dates not recorded yet
  if (session.items.some((i) => i.status !== 'saved' && i.status !== 'unavailable')) return false;
  const fetched = Date.parse(session.sourceFetchedAt || '');
  if (!Number.isFinite(fetched)) return false;
  const modified = Date.parse(conv.modifyTime || '');
  return !Number.isFinite(modified) || modified <= fetched;
}

// Returns isArchived(conv) for one archive folder. The folder list is read once, on first use.
export function makeArchiveLookup(root) {
  let folders = null;
  return async function isArchived(conv) {
    if (!folders) {
      folders = new Map();
      for await (const [name, handle] of root.entries()) {
        if (handle.kind === 'directory' && !name.startsWith('_')) folders.set(name.slice(-8), handle);
      }
    }
    const dir = folders.get(sessionSuffix(conv.conversationId));
    if (!dir) return false;
    try {
      return isSessionCurrent(JSON.parse((await readText(dir, 'session.json')) || 'null'), conv);
    } catch {
      return false;
    }
  };
}

function linkFor(parsed) {
  const last = parsed.items[parsed.items.length - 1];
  return last ? `https://grok.com/imagine/post/${last.assetId}?conversation=${parsed.conversationId}` : '';
}

// One step of the crawl: at most one request to Grok. Returns how many ms to wait before the next step.
export async function crawlTick({ storage, fetchImpl, isArchived, now = () => Date.now(), random = Math.random }) {
  let c = await getCrawl(storage);
  if (!c) return IDLE_MS;
  const save = async (patch) => (c = (await commit(storage, c.runId, patch, now())) || c);
  const gap = () => REQUEST_GAP_MS + Math.floor(random() * 1000);

  // Finished sessions leave the list (their files stay on disk); only problems stay visible.
  const jobs = await listJobs(storage);
  const finished = jobs.filter((j) => j.source === 'crawl' && j.status === 'saved');
  for (const j of finished) await removeJob(storage, j.conversationId);
  if (finished.length) await save({ saved: c.saved + finished.length });

  if (c.status !== 'running') return IDLE_MS;
  if (c.resumeAt > now()) return Math.min(c.resumeAt - now(), IDLE_MS);
  const active = jobs.filter((j) => ACTIVE_STATUSES.has(j.status));
  if (active.length >= MAX_AHEAD) return IDLE_MS; // the downloader sets the pace

  let readingSession = false;
  try {
    if (c.buffer.length === 0) {
      if (c.exhausted) {
        if (active.some((j) => j.source === 'crawl')) return IDLE_MS;
        await save({ status: 'done', message: '' });
        return IDLE_MS;
      }
      const page = await fetchConversationPage(c.pageToken, fetchImpl);
      const next = page.nextPageToken !== c.pageToken ? page.nextPageToken : null;
      await save({
        buffer: page.conversations, pageToken: next, exhausted: !next || page.conversations.length === 0,
        pages: c.pages + 1, failures: 0, backoffs: 0, message: '',
      });
      return gap();
    }

    // Decide without any request where possible: already queued, or already archived and unchanged.
    const activeIds = new Set(active.map((j) => j.conversationId));
    let skipped = 0;
    let i = 0;
    for (; i < c.buffer.length; i++) {
      const conv = c.buffer[i];
      if (activeIds.has(conv.conversationId)) continue;
      if (!c.recheck && (await isArchived(conv))) { skipped++; continue; }
      break;
    }
    if (i > 0) await save({ buffer: c.buffer.slice(i), skipped: c.skipped + skipped });
    if (c.buffer.length === 0) return 0;

    const conv = c.buffer[0];
    readingSession = true;
    const { payload, rawText } = await fetchSession(conv.conversationId, fetchImpl);
    let parsed = null;
    try {
      parsed = parseSession(payload, conv.conversationId, '');
    } catch (e) {
      if (!(e instanceof GrokFormatError)) throw e;
    }
    if (!parsed) {
      if (c.unreadableRun + 1 >= MAX_UNREADABLE_RUN) {
        await save({ status: 'error', message: 'Several sessions in a row could not be read. Grok may have changed its data format.' });
        return IDLE_MS;
      }
      await save({ buffer: c.buffer.slice(1), unreadable: c.unreadable + 1, unreadableRun: c.unreadableRun + 1, failures: 0, backoffs: 0, message: '' });
      return gap();
    }
    await enqueueJob(storage, {
      conversationId: parsed.conversationId, rawText, sourceUrl: linkFor(parsed),
      fetchedAt: new Date(now()).toISOString(), source: 'crawl',
      info: { title: conv.title || '', starred: conv.starred ?? null, createTime: conv.createTime || '', modifyTime: conv.modifyTime || '' },
    }, now());
    await save({ buffer: c.buffer.slice(1), queued: c.queued + 1, unreadableRun: 0, failures: 0, backoffs: 0, message: '' });
    return gap();
  } catch (e) {
    if (e instanceof NoGrokTabError) {
      await save({ message: e.message });
      return IDLE_MS;
    }
    if (e instanceof NotLoggedInError) {
      await save({ status: 'error', message: 'Grok asked for a login or a browser check. Open grok.com, make sure it loads, then click Resume.' });
      return IDLE_MS;
    }
    if (e instanceof GrokHttpError && (e.status === 429 || e.status === 503)) {
      const backoffs = c.backoffs + 1;
      const wait = Math.min(BACKOFF_BASE_MS * 2 ** (backoffs - 1), BACKOFF_MAX_MS);
      await save({ backoffs, resumeAt: now() + wait, message: `Grok is rate limiting. Waiting ${Math.round(wait / 1000)} s before continuing.` });
      return IDLE_MS;
    }
    if (readingSession && e instanceof GrokHttpError && e.status === 404) { // session deleted since the list was read
      await save({ buffer: c.buffer.slice(1), unreadable: c.unreadable + 1, failures: 0, message: '' });
      return gap();
    }
    const failures = c.failures + 1;
    const text = (e && e.message) || String(e);
    if (failures >= MAX_FAILURES) {
      await save({ status: 'error', failures, message: `${text}. Click Resume to try again.` });
      return IDLE_MS;
    }
    await save({ failures, message: `Retrying after an error: ${text}` });
    return gap() * 2 ** failures;
  }
}
