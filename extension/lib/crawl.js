// "Save all sessions": walk the account's whole Imagine gallery and feed the job queue a few sessions
// at a time. Runs in the side panel. All progress lives in storage, so it survives closing the panel.
import { fetchConversationPage, fetchSession, NotLoggedInError, GrokHttpError } from './grok-api.js';
import { parseSession, GrokFormatError } from './parse.js';
import { listJobs, enqueueJob, removeJob, updateJob, ACTIVE_STATUSES } from './jobs.js';
import { sessionSuffix } from './naming.js';
import { SCHEMA_VERSION, PARSER_VERSION } from './format.js';
import { readText } from './archive-fs.js';
import { NoGrokTabError } from './tab-fetch.js';

export const CRAWL_KEY = 'crawl';
export const MAX_AHEAD = 2; // sessions read from Grok but not saved yet; keeps storage and request rate low
export const REQUEST_GAP_MS = 1500; // pause after every request to grok.com (plus up to 1 s of jitter)
export const IDLE_MS = 3000;
export const BACKOFF_BASE_MS = 30000;
export const BACKOFF_MAX_MS = 600000;
export const MAX_SESSION_FAILURES = 3; // refusals of one session before it is passed over
export const MAX_UNREADABLE_RUN = 5; // unreadable sessions in a row: Grok's format probably changed
export const MAX_ERROR_RUN = 5; // sessions in a row with failed downloads: something is wrong, stop
export const MAX_EMPTY_PAGES = 3;
export const MAX_LIST_RESTARTS = 2;
export const MAX_UNREADABLE_LISTED = 300;
export const INDEX_RETRY_MS = 60000;

// One writer at a time for the crawl record, across the panel's loop and its buttons (and other panels).
let chain = Promise.resolve();
function withStateLock(fn) {
  const locks = globalThis.navigator && globalThis.navigator.locks;
  if (locks) return locks.request('grok-archiver-crawl-state', fn);
  const run = chain.then(fn, fn);
  chain = run.catch(() => {});
  return run;
}

async function readCrawl(storage) {
  const r = await storage.get(CRAWL_KEY);
  return r[CRAWL_KEY] || null;
}

export const getCrawl = readCrawl;

// recheck: also re-read sessions that are already fully saved (finds videos upscaled since).
export function startCrawl(storage, { recheck = false } = {}, now = Date.now()) {
  return withStateLock(async () => {
    const crawl = {
      runId: `${now}-${Math.random().toString(36).slice(2, 8)}`,
      status: 'running', // running | stopped | done | error
      recheck: Boolean(recheck),
      pageToken: null, // next list page to read; null = first page
      seenTokens: [], // list pages already read, to notice Grok sending us in a circle
      exhausted: false, // true once the last list page has been read
      buffer: [], // sessions from the current page that still need a decision
      pages: 0, emptyPages: 0, restarts: 0,
      queued: 0, saved: 0, withErrors: 0, skipped: 0, updated: 0, unreadable: 0,
      unreadableList: [], // { conversationId, reason } for sessions that were passed over
      sessionFailures: { id: '', count: 0 }, // refusals of the session at the front of the buffer
      unreadableRun: 0, errorRun: 0, backoffs: 0, resumeAt: 0,
      indexStale: false, indexRetryAt: 0, indexMessage: '',
      message: '', startedAt: now, updatedAt: now,
    };
    await storage.set({ [CRAWL_KEY]: crawl });
    return crawl;
  });
}

// Applies a patch unless a new crawl was started meanwhile. Re-reads under the lock, so a Stop click
// made while a request was in flight is kept. `patch` may be a function of the current record.
function commit(storage, runId, patch, now) {
  return withStateLock(async () => {
    const current = await readCrawl(storage);
    if (!current || current.runId !== runId) return current;
    const next = { ...current, ...(typeof patch === 'function' ? patch(current) : patch), updatedAt: now };
    await storage.set({ [CRAWL_KEY]: next });
    return next;
  });
}

export async function stopCrawl(storage, now = Date.now()) {
  const c = await readCrawl(storage);
  if (!c) return c;
  return commit(storage, c.runId, (cur) => (cur.status === 'running' ? { status: 'stopped', message: '' } : {}), now);
}

export async function resumeCrawl(storage, now = Date.now()) {
  const c = await readCrawl(storage);
  if (!c) return c;
  return commit(storage, c.runId, (cur) => (cur.status === 'stopped' || cur.status === 'error'
    ? { status: 'running', unreadableRun: 0, errorRun: 0, backoffs: 0, resumeAt: 0, message: '' }
    : {}), now);
}

// True when the archived copy is complete and Grok's session list shows no change since it was read.
// Compares Grok's own change time as recorded at the time, so the local clock does not matter.
export function isSessionCurrent(session, conv) {
  if (!session || session.conversationId !== conv.conversationId) return false;
  if ((session.schemaVersion || 0) < SCHEMA_VERSION || !Array.isArray(session.items)) return false; // older copies lack fields
  if (session.items.some((i) => i.status !== 'saved' && i.status !== 'unavailable')) return false;
  return (session.modifyTime || '') === (conv.modifyTime || '');
}

// Saved by an older parse.js that did not read everything Grok sent: read it again from grok-response.json.
export const parsedWithOlderParser = (session) => ((session.savedWith && session.savedWith.parser) || 1) < PARSER_VERSION;

export const DISK_STEP_MS = 300; // between sessions re-read from disk: no request to Grok, so no need for the gap

// Returns isArchived(conv) for one archive folder. The folder list is read once, on first use.
// Answers true (saved and current), false (read it from Grok), or { rawText, fetchedAt, sourceUrl } when the
// saved copy is current but was read by an older parse.js: then it is read again from disk.
export function makeArchiveLookup(root) {
  let folders = null;
  return async function isArchived(conv) {
    if (!folders) {
      const found = new Map(); // by what follows the last "_": the id's last 8 characters, or the whole id
      for await (const [name, handle] of root.entries()) {
        if (handle.kind === 'directory' && !name.startsWith('_')) found.set(name.slice(name.lastIndexOf('_') + 1), handle);
      }
      folders = found; // only once the whole folder was listed
    }
    for (const dir of [folders.get(conv.conversationId), folders.get(sessionSuffix(conv.conversationId))]) {
      if (!dir) continue;
      let session;
      try {
        session = JSON.parse((await readText(dir, 'session.json')) || 'null');
      } catch {
        continue; // unreadable session.json: treat as not archived
      }
      if (!isSessionCurrent(session, conv)) continue;
      if (!parsedWithOlderParser(session)) return true;
      const rawText = await readText(dir, 'grok-response.json');
      if (rawText) return { rawText, fetchedAt: session.sourceFetchedAt || null, sourceUrl: session.sourceUrl || '' };
    }
    return false;
  };
}

function linkFor(parsed) {
  const last = parsed.items[parsed.items.length - 1];
  return last ? `https://grok.com/imagine/post/${last.assetId}?conversation=${parsed.conversationId}` : '';
}

const seconds = (ms) => `${Math.round(ms / 1000)} s`;

// One step of the crawl: at most one request to Grok. Returns how many ms to wait before the next step.
// handled: ids already dealt with in this run (kept by the caller), so a session listed twice is read once.
// rebuildIndex: writes index.csv from the session.json files; called once the crawl is no longer running.
export async function crawlTick({
  storage, fetchImpl, isArchived, handled = new Set(), rebuildIndex = null, now = () => Date.now(), random = Math.random,
}) {
  let c = await readCrawl(storage);
  if (!c) return IDLE_MS;
  const save = async (patch) => (c = (await commit(storage, c.runId, patch, now())) || c);
  const gap = () => REQUEST_GAP_MS + Math.floor(random() * 1000);

  // Sessions the crawl queued leave the list when they finish: their state is on disk. Ones with failed
  // files are found again by "Retry failed files in archive" and by the next run.
  const jobs = await listJobs(storage);
  const ended = jobs.filter((j) => j.source === 'crawl').sort((a, b) => a.updatedAt - b.updatedAt);
  let { saved, withErrors, errorRun } = c;
  let updated = c.updated || 0;
  for (const j of ended) {
    if (j.status === 'saved' && j.fromDisk) { await removeJob(storage, j.conversationId); updated++; }
    else if (j.status === 'saved') { await removeJob(storage, j.conversationId); saved++; errorRun = 0; }
    if (j.status === 'saved-with-errors') { await removeJob(storage, j.conversationId); withErrors++; errorRun++; }
    if (j.status === 'failed' && !j.crawlCounted) { await updateJob(storage, j.conversationId, { crawlCounted: true }, now()); errorRun++; }
  }
  if (saved !== c.saved || withErrors !== c.withErrors || errorRun !== c.errorRun || updated !== (c.updated || 0)) await save({ saved, withErrors, errorRun, updated });

  const active = jobs.filter((j) => ACTIVE_STATUSES.has(j.status));
  if (c.status !== 'running') {
    // index.csv is not touched per session during a crawl (far too slow for a large archive): write it once now.
    if (c.indexStale && rebuildIndex && !active.some((j) => j.source === 'crawl') && c.indexRetryAt <= now()) {
      try {
        await rebuildIndex();
        await save({ indexStale: false, indexMessage: '' });
      } catch {
        await save({ indexRetryAt: now() + INDEX_RETRY_MS, indexMessage: 'Could not write index.csv. Close it if it is open in another program.' });
      }
    }
    return IDLE_MS;
  }
  if (c.errorRun >= MAX_ERROR_RUN) {
    await save({ status: 'error', message: `The last ${c.errorRun} sessions had files that could not be downloaded. Check the connection and disk, then click Resume.` });
    return IDLE_MS;
  }
  if (c.resumeAt > now()) return Math.min(c.resumeAt - now(), IDLE_MS);
  if (active.length >= MAX_AHEAD) return active.every((j) => j.fromDisk) ? DISK_STEP_MS : IDLE_MS; // the downloader sets the pace

  const passOver = (conv, reason) => {
    handled.add(conv.conversationId);
    return save((cur) => ({
      buffer: cur.buffer.slice(1), unreadable: cur.unreadable + 1, unreadableRun: cur.unreadableRun + 1,
      unreadableList: [...cur.unreadableList, { conversationId: conv.conversationId, reason }].slice(-MAX_UNREADABLE_LISTED),
      sessionFailures: { id: '', count: 0 }, message: '',
    }));
  };

  let conv = null; // set while a single session is being read
  try {
    if (c.buffer.length === 0) {
      if (c.exhausted) {
        if (active.some((j) => j.source === 'crawl')) return IDLE_MS;
        await save({ status: 'done', message: '' });
        return 0;
      }
      const page = await fetchConversationPage(c.pageToken, fetchImpl);
      const seenTokens = [...c.seenTokens, c.pageToken || ''];
      const emptyPages = page.conversations.length ? 0 : c.emptyPages + 1;
      // The list ends when Grok gives no further page, sends us back to one already read, or keeps sending empty ones.
      const next = page.nextPageToken && !seenTokens.includes(page.nextPageToken) && emptyPages < MAX_EMPTY_PAGES ? page.nextPageToken : null;
      await save({
        buffer: page.conversations, pageToken: next, exhausted: !next, seenTokens, emptyPages,
        pages: c.pages + 1, backoffs: 0, message: '',
      });
      return gap();
    }

    // Decide without any request where possible: already queued, already dealt with in this run,
    // or already archived and unchanged.
    const activeIds = new Set(active.map((j) => j.conversationId));
    let skipped = 0;
    let i = 0;
    let onDisk = null; // saved and current, but to be read again by the newer parse.js
    try {
      for (; i < c.buffer.length; i++) {
        const id = c.buffer[i].conversationId;
        if (activeIds.has(id) || handled.has(id)) continue;
        const state = c.recheck ? false : await isArchived(c.buffer[i]);
        if (state === true) { skipped++; handled.add(id); continue; }
        if (state) onDisk = state;
        break;
      }
    } catch (e) { // the archive folder, not Grok
      await save({ message: `Could not read the archive folder (${(e && e.message) || e}). Trying again.` });
      return IDLE_MS;
    }
    if (i > 0) await save({ buffer: c.buffer.slice(i), skipped: c.skipped + skipped });
    if (c.buffer.length === 0) return 0;

    conv = c.buffer[0];
    if (onDisk) {
      let parsedAgain = null;
      try {
        parsedAgain = parseSession(JSON.parse(onDisk.rawText), conv.conversationId, onDisk.sourceUrl);
      } catch {
        parsedAgain = null; // the saved copy cannot be read by this parse.js: read it from Grok below
      }
      if (parsedAgain) {
        await enqueueJob(storage, {
          conversationId: parsedAgain.conversationId, rawText: onDisk.rawText, sourceUrl: onDisk.sourceUrl || linkFor(parsedAgain),
          fetchedAt: onDisk.fetchedAt, source: 'crawl', fromDisk: true,
          info: { title: conv.title || '', starred: conv.starred ?? null, createTime: conv.createTime || '', modifyTime: conv.modifyTime || '' },
        }, now());
        handled.add(conv.conversationId);
        await save({ buffer: c.buffer.slice(1), indexStale: true, message: '' });
        return DISK_STEP_MS;
      }
    }
    const { payload, rawText } = await fetchSession(conv.conversationId, fetchImpl);
    let parsed = null;
    let problem = '';
    try {
      parsed = parseSession(payload, conv.conversationId, '');
    } catch (e) {
      problem = (e && e.message) || String(e); // any shape we cannot read, not only the ones parse.js names
    }
    if (!parsed) {
      if (c.unreadableRun + 1 >= MAX_UNREADABLE_RUN) {
        await save({ status: 'error', message: `Several sessions in a row could not be read (${problem}). Grok may have changed its data format.` });
        return IDLE_MS;
      }
      await passOver(conv, problem);
      return gap();
    }
    await enqueueJob(storage, {
      conversationId: parsed.conversationId, rawText, sourceUrl: linkFor(parsed),
      fetchedAt: new Date(now()).toISOString(), source: 'crawl',
      info: { title: conv.title || '', starred: conv.starred ?? null, createTime: conv.createTime || '', modifyTime: conv.modifyTime || '' },
    }, now());
    handled.add(conv.conversationId);
    await save({
      buffer: c.buffer.slice(1), queued: c.queued + 1, indexStale: true,
      unreadableRun: 0, backoffs: 0, sessionFailures: { id: '', count: 0 }, message: '',
    });
    return gap();
  } catch (e) {
    const text = (e && e.message) || String(e);
    if (e instanceof NoGrokTabError) {
      await save({ message: text });
      return IDLE_MS;
    }
    const http = e instanceof GrokHttpError ? e.status : 0;
    const answered = http > 0 || e instanceof NotLoggedInError; // Grok replied, as opposed to no connection

    if (conv && http === 404) { // deleted since the list was read
      await passOver(conv, 'Deleted on Grok');
      return gap();
    }
    // A session Grok keeps refusing must not hold up everything behind it. But a refusal can also mean that
    // Grok is down or the login expired, so first see whether the session list still answers.
    if (conv && answered && http !== 429) {
      let grokWorks = false;
      try {
        await fetchConversationPage(null, fetchImpl);
        grokWorks = true;
      } catch {
        grokWorks = false; // not this session's fault: handled below as a general problem
      }
      if (grokWorks) {
        const count = (c.sessionFailures.id === conv.conversationId ? c.sessionFailures.count : 0) + 1;
        if (count >= MAX_SESSION_FAILURES) await passOver(conv, text);
        else await save({ sessionFailures: { id: conv.conversationId, count }, message: '' });
        return gap() * 2;
      }
    }
    if (e instanceof NotLoggedInError) {
      await save({ status: 'error', message: 'Grok asked for a login or a browser check. Open grok.com, make sure it loads, then click Resume.' });
      return IDLE_MS;
    }
    if (e instanceof GrokFormatError) {
      await save({ status: 'error', message: `Grok's session list could not be read (${text}). Grok may have changed its data format.` });
      return IDLE_MS;
    }
    if (http >= 400 && http < 500 && http !== 429 && !conv) {
      if (c.pageToken && c.restarts < MAX_LIST_RESTARTS) { // our place in the list is no longer accepted
        await save({ pageToken: null, seenTokens: [], exhausted: false, emptyPages: 0, restarts: c.restarts + 1,
          message: 'Grok no longer accepted the place in the list. Starting again from the newest session; saved ones are skipped.' });
        return gap();
      }
      await save({ status: 'error', message: `Grok refused the session list (${text}). Click Resume to try again.` });
      return IDLE_MS;
    }
    // Rate limit, server trouble or no connection: wait, longer each time, for as long as it takes.
    const backoffs = c.backoffs + 1;
    const wait = Math.min(BACKOFF_BASE_MS * 2 ** (backoffs - 1), BACKOFF_MAX_MS);
    const why = http === 429 || http === 503 ? 'Grok is rate limiting' : `Could not reach Grok (${text})`;
    await save({ backoffs, resumeAt: now() + wait, message: `${why}. Trying again in ${seconds(wait)}.` });
    return IDLE_MS;
  }
}
