import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fakeStorage } from './helpers/fake-storage.js';
import { FakeDirectoryHandle } from './helpers/fake-fs.js';
import { listJobs, getJob, getJobData, nextRunnableJob, updateJob } from '../extension/lib/jobs.js';
import { parseCsv } from '../extension/lib/csv.js';
import { rebuildIndex } from '../extension/lib/index-file.js';
import { processJob } from '../extension/lib/worker.js';
import { NoGrokTabError } from '../extension/lib/tab-fetch.js';
import {
  getCrawl, startCrawl, stopCrawl, resumeCrawl, crawlTick, isSessionCurrent, makeArchiveLookup,
  MAX_AHEAD, IDLE_MS, REQUEST_GAP_MS, BACKOFF_BASE_MS, MAX_SESSION_FAILURES, MAX_UNREADABLE_RUN, MAX_ERROR_RUN, MAX_EMPTY_PAGES, INDEX_RETRY_MS, DISK_STEP_MS,
} from '../extension/lib/crawl.js';
import { describeCrawl } from '../extension/lib/status.js';

const cid = (n) => `c0000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const aid = (n) => `a${String(n).padStart(7, '0')}-0000-4000-8000-000000000000`;
const LIST = 'https://grok.com/rest/app-chat/conversations';

// A pretend Grok account: `count` sessions of one small image each, listed `perPage` at a time.
function fakeGrok(count, { perPage = 3, modifyTime = '2026-11-01T00:00:00.000Z' } = {}) {
  const grok = { calls: [], fail: null, sessions: new Map(), modify: new Map() };
  for (let n = 1; n <= count; n++) grok.sessions.set(cid(n), sessionBody(n));
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status });
  grok.fetch = async (href) => {
    grok.calls.push(href);
    const forced = grok.fail && (await grok.fail(href)); // return nothing to let the request through
    if (forced) return forced;
    const url = new URL(href);
    if (url.hostname === 'assets.grok.com') return new Response(new Uint8Array(10), { status: 200, headers: { 'content-length': '10' } });
    if (url.pathname === '/rest/app-chat/conversations' && grok.pages) {
      const page = grok.pages[url.searchParams.get('pageToken') || ''];
      return page ? json({ conversations: page.ids.map((n) => ({ conversationId: cid(n), modifyTime })), nextPageToken: page.next || '' }) : json({}, 400);
    }
    if (url.pathname === '/rest/app-chat/conversations') {
      const ids = [...grok.sessions.keys()];
      const start = Number(url.searchParams.get('pageToken') || 0);
      const next = start + perPage;
      return json({
        conversations: ids.slice(start, next).map((conversationId) => ({
          conversationId, modifyTime: grok.modify.get(conversationId) || modifyTime, createTime: '2026-10-01T00:00:00.000Z', title: `Title of ${conversationId.slice(-2)}`, starred: conversationId === cid(2),
        })),
        nextPageToken: next < ids.length ? String(next) : '',
      });
    }
    const m = url.pathname.match(/conversations\/([^/]+)\/responses$/);
    const body = m && grok.sessions.get(m[1]);
    return body ? json(body) : json({}, 404);
  };
  grok.listCalls = () => grok.calls.filter((u) => u.startsWith(LIST + '?')).length;
  grok.sessionCalls = () => grok.calls.filter((u) => u.includes('/responses')).length;
  return grok;
}

function sessionBody(n, extraAux = {}) {
  return {
    conversationId: cid(n),
    responses: [
      { responseId: 'h', sender: 'human', createTime: '2026-10-01T00:00:00.000Z', message: `prompt ${n}` },
      { responseId: 'a', parentResponseId: 'h', sender: 'assistant', createTime: '2026-10-01T00:00:01.000Z',
        fileAttachmentAssetMetadata: [{
          assetId: aid(n), mimeType: 'video/mp4', sizeBytes: 10, createTime: '2026-10-01T00:00:01.000Z',
          key: `users/u/generated/${aid(n)}/generated_video.mp4`, isDeleted: false, auxKeys: extraAux,
          mediaGenInput: { imageToVideo: { prompt: `prompt ${n}` } },
        }] },
    ],
  };
}

function setup(count, opts) {
  const ctx = { storage: fakeStorage(), root: new FakeDirectoryHandle('archive'), grok: fakeGrok(count, opts), clock: Date.parse('2026-12-03T10:00:00.000Z'), indexWrites: 0 };
  // What the panel does for a new crawl: read the folder list afresh and forget which sessions were handled.
  ctx.start = async (options = {}) => {
    ctx.isArchived = makeArchiveLookup(ctx.root);
    ctx.handled = new Set();
    return startCrawl(ctx.storage, options, ctx.clock);
  };
  ctx.tick = () => crawlTick({
    storage: ctx.storage, fetchImpl: (url) => ctx.grok.fetch(url), isArchived: ctx.isArchived, handled: ctx.handled,
    rebuildIndex: async () => { ctx.indexWrites++; return rebuildIndex(ctx.root); }, now: () => ctx.clock, random: () => 0,
  });
  // The side panel's worker: save every queued session.
  ctx.work = async () => {
    for (let job; (job = await nextRunnableJob(ctx.storage, ctx.clock));) {
      await processJob(job.conversationId, { storage: ctx.storage, root: ctx.root, fetchImpl: (url) => ctx.grok.fetch(url), sleep: async () => {}, now: () => ctx.clock });
    }
  };
  // Runs until the crawl is no longer running, then one more step (which writes index.csv).
  ctx.runToEnd = async (limit = 500) => {
    for (let n = 0; n < limit; n++) {
      await ctx.tick();
      await ctx.work();
      ctx.clock += 5000;
      if ((await getCrawl(ctx.storage)).status !== 'running') { await ctx.tick(); return getCrawl(ctx.storage); }
    }
    throw new Error('crawl did not finish: ' + JSON.stringify({ ...(await getCrawl(ctx.storage)), jobs: await listJobs(ctx.storage) }));
  };
  ctx.sessions = () => [...ctx.root.dirs.values()].filter((d) => d.files.has('session.json')).map((d) => JSON.parse(d.text('session.json')));
  return ctx;
}

test('nothing happens until a crawl is started', async () => {
  const ctx = setup(2);
  assert.equal(await ctx.tick(), IDLE_MS);
  assert.equal(ctx.grok.calls.length, 0);
});

test('walks every page, saves every session and clears finished sessions from the list', async () => {
  const ctx = setup(7);
  await ctx.start();
  await ctx.runToEnd();
  const c = await getCrawl(ctx.storage);
  assert.deepEqual([c.status, c.pages, c.queued, c.saved, c.skipped, c.unreadable], ['done', 3, 7, 7, 0, 0]);
  assert.equal(ctx.root.dirs.size, 7);
  for (const dir of ctx.root.dirs.values()) {
    const names = [...dir.files.keys()].sort();
    assert.match(names[0], /^0001_video_a00000\d\d\.mp4$/);
    assert.deepEqual(names.slice(1), ['grok-response.json', 'session.json']);
    assert.equal(dir.files.get(names[0]).length, 10);
  }
  assert.deepEqual(await listJobs(ctx.storage), []);
  assert.equal(ctx.grok.listCalls(), 3);
  assert.ok(ctx.grok.calls[0].endsWith('/conversations?pageSize=40&kind=CONVERSATION_KIND_IMAGINE'), 'first page has no token');
});

test('makes at most one request per step and waits between requests', async () => {
  const ctx = setup(3);
  await ctx.start();
  assert.equal(await ctx.tick(), REQUEST_GAP_MS);
  assert.equal(ctx.grok.calls.length, 1);
  assert.equal(await ctx.tick(), REQUEST_GAP_MS);
  assert.equal(ctx.grok.calls.length, 2);
  assert.equal((await getCrawl(ctx.storage)).buffer.length, 2);
});

test('reads no further ahead than MAX_AHEAD unsaved sessions', async () => {
  const ctx = setup(6);
  await ctx.start();
  for (let n = 0; n < 10; n++) await ctx.tick();
  assert.equal((await listJobs(ctx.storage)).length, MAX_AHEAD);
  assert.equal(ctx.grok.sessionCalls(), MAX_AHEAD);
  assert.equal(await ctx.tick(), IDLE_MS);
});

test('a second run skips unchanged sessions without asking Grok for them', async () => {
  const ctx = setup(5);
  await ctx.start();
  await ctx.runToEnd();
  ctx.grok.calls.length = 0;

  await ctx.start();
  await ctx.runToEnd();
  const c = await getCrawl(ctx.storage);
  assert.deepEqual([c.status, c.queued, c.skipped], ['done', 0, 5]);
  assert.equal(ctx.grok.sessionCalls(), 0);
  assert.equal(ctx.grok.listCalls(), 2);
});

test('a second run re-reads a session Grok changed since, and picks up its new upscale', async () => {
  const ctx = setup(4);
  await ctx.start();
  await ctx.runToEnd();
  ctx.grok.sessions.set(cid(2), sessionBody(2, { hd_video_key: `users/u/generated/${aid(2)}/generated_video_hd.mp4` }));
  ctx.grok.modify.set(cid(2), new Date(ctx.clock + 1000).toISOString());
  ctx.grok.calls.length = 0;
  ctx.clock += 60000;

  await ctx.start();
  await ctx.runToEnd();
  const c = await getCrawl(ctx.storage);
  assert.deepEqual([c.status, c.queued, c.saved, c.skipped], ['done', 1, 1, 3]);
  const media = ctx.grok.calls.filter((u) => u.startsWith('https://assets.grok.com/'));
  assert.deepEqual(media, [`https://assets.grok.com/users/u/generated/${aid(2)}/generated_video_hd.mp4`]);
});

test('with "re-read saved sessions" every session is read again but no saved file is downloaded twice', async () => {
  const ctx = setup(3);
  await ctx.start();
  await ctx.runToEnd();
  ctx.grok.calls.length = 0;
  await ctx.start({ recheck: true });
  await ctx.runToEnd();
  const c = await getCrawl(ctx.storage);
  assert.deepEqual([c.status, c.queued, c.skipped], ['done', 3, 0]);
  assert.equal(ctx.grok.sessionCalls(), 3);
  assert.equal(ctx.grok.calls.filter((u) => u.startsWith('https://assets.grok.com/')).length, 0);
});

test('Stop halts requests and keeps the place; Resume continues from there', async () => {
  const ctx = setup(6);
  await ctx.start();
  await ctx.tick();
  await ctx.tick();
  await stopCrawl(ctx.storage, ctx.clock);
  const calls = ctx.grok.calls.length;
  await ctx.work();
  assert.equal(await ctx.tick(), IDLE_MS);
  assert.equal(ctx.grok.calls.filter((u) => u.startsWith('https://grok.com/')).length, calls);
  const stopped = await getCrawl(ctx.storage);
  assert.deepEqual([stopped.status, stopped.saved, stopped.buffer.length], ['stopped', 1, 2]);

  await resumeCrawl(ctx.storage, ctx.clock);
  await ctx.runToEnd();
  const c = await getCrawl(ctx.storage);
  assert.deepEqual([c.status, c.queued, c.saved, c.pages], ['done', 6, 6, 2]);
  assert.equal(ctx.grok.listCalls(), 2);
});

test('a Stop clicked while a request is in flight is not undone by that request', async () => {
  const ctx = setup(3);
  await ctx.start();
  const real = ctx.grok.fetch;
  ctx.grok.fetch = async (url) => { await stopCrawl(ctx.storage, ctx.clock); return real(url); };
  await ctx.tick();
  const c = await getCrawl(ctx.storage);
  assert.deepEqual([c.status, c.buffer.length], ['stopped', 3]);
});

test('a step that belongs to an older crawl does not write into a newly started one', async () => {
  const ctx = setup(3);
  await ctx.start();
  const real = ctx.grok.fetch;
  let fresh;
  ctx.grok.fetch = async (url) => { fresh = await startCrawl(ctx.storage, { recheck: true }, ctx.clock + 1); return real(url); };
  await ctx.tick();
  assert.deepEqual(await getCrawl(ctx.storage), fresh);
});

test('rate limiting pauses the crawl, waits longer each time and then carries on', async () => {
  const ctx = setup(2);
  await ctx.start();
  ctx.grok.fail = () => new Response('', { status: 429 });
  await ctx.tick();
  let c = await getCrawl(ctx.storage);
  assert.deepEqual([c.status, c.backoffs, c.resumeAt], ['running', 1, ctx.clock + BACKOFF_BASE_MS]);
  assert.match(c.message, /rate limiting/);

  const calls = ctx.grok.calls.length;
  ctx.clock += BACKOFF_BASE_MS - 1000;
  assert.equal(await ctx.tick(), 1000);
  assert.equal(ctx.grok.calls.length, calls, 'no request while waiting');

  ctx.clock += 1000;
  await ctx.tick();
  c = await getCrawl(ctx.storage);
  assert.deepEqual([c.backoffs, c.resumeAt], [2, ctx.clock + BACKOFF_BASE_MS * 2]);

  ctx.grok.fail = null;
  ctx.clock += BACKOFF_BASE_MS * 2;
  await ctx.runToEnd();
  c = await getCrawl(ctx.storage);
  assert.deepEqual([c.status, c.saved, c.backoffs, c.message], ['done', 2, 0, '']);
});

test('without an open grok.com tab it keeps waiting and says so', async () => {
  const ctx = setup(2);
  await ctx.start();
  ctx.grok.fail = () => { throw new NoGrokTabError(); };
  for (let n = 0; n < 8; n++) assert.equal(await ctx.tick(), IDLE_MS);
  const c = await getCrawl(ctx.storage);
  assert.equal(c.status, 'running');
  assert.match(c.message, /Open grok\.com in a tab/);
  ctx.grok.fail = null;
  assert.equal((await ctx.runToEnd()).status, 'done');
});

test('a logged-out or challenged Grok stops the crawl until Resume', async () => {
  const ctx = setup(2);
  await ctx.start();
  ctx.grok.fail = () => new Response('<html>Just a moment…</html>', { status: 200 });
  await ctx.tick();
  const c = await getCrawl(ctx.storage);
  assert.equal(c.status, 'error');
  assert.match(c.message, /login or a browser check/);
  ctx.grok.fail = null;
  await resumeCrawl(ctx.storage, ctx.clock);
  assert.deepEqual([(await ctx.runToEnd()).status, ctx.sessions().length], ['done', 2]);
});

test('a lost connection or a server error never stops the crawl: it waits and tries again', async () => {
  for (const outage of [() => { throw new TypeError('Failed to fetch'); }, () => new Response('', { status: 500 })]) {
    const ctx = setup(3);
    await ctx.start();
    await ctx.tick(); // list read; the outage begins while sessions are being read
    ctx.grok.fail = outage;
    for (let n = 0; n < 12; n++) { await ctx.tick(); ctx.clock += 11 * 60 * 1000; } // two hours
    const during = await getCrawl(ctx.storage);
    assert.equal(during.status, 'running');
    assert.match(during.message, /Could not reach Grok .*Trying again in 600 s/);
    ctx.grok.fail = null;
    ctx.clock += 11 * 60 * 1000;
    const c = await ctx.runToEnd();
    assert.deepEqual([c.status, c.message], ['done', '']);
    assert.equal(c.unreadable, 0, 'an outage is not blamed on the session it happened to hit');
    assert.equal(ctx.sessions().length, 3);
  }
});

for (const [name, answer] of [
  ['HTTP 500', () => new Response('', { status: 500 })],
  ['HTTP 400', () => new Response('', { status: 400 })],
  ['HTTP 403', () => new Response('', { status: 403 })],
  ['data that makes the parser throw', () => new Response(JSON.stringify({ responses: [null] }), { status: 200 })],
  ['an asset list of the wrong type', () => new Response(JSON.stringify({ responses: [{ sender: 'assistant', fileAttachmentAssetMetadata: 7 }] }), { status: 200 })],
]) {
  test(`one session that always answers with ${name} does not hold up the rest`, async () => {
    const ctx = setup(6);
    ctx.grok.fail = (url) => (url.includes(cid(3) + '/responses') ? answer() : null);
    await ctx.start();
    const c = await ctx.runToEnd();
    assert.equal(c.status, 'done', 'finishes without anyone clicking Resume');
    assert.equal(ctx.sessions().length, 5);
    assert.deepEqual(c.unreadableList.map((u) => u.conversationId), [cid(3)]);
    assert.ok(c.unreadableList[0].reason.length > 3, 'the reason is kept');
    assert.equal(c.unreadable, 1);
  });
}

test('a session that is empty or was deleted is passed over, with its id and the reason kept', async () => {
  const ctx = setup(4, { perPage: 4 });
  ctx.grok.sessions.set(cid(2), { conversationId: cid(2), responses: [] });
  await ctx.start();
  await ctx.tick(); // lists everything
  ctx.grok.sessions.delete(cid(3)); // deleted after it was listed: 404
  const c = await ctx.runToEnd();
  assert.deepEqual([c.status, c.saved, c.unreadable], ['done', 2, 2]);
  assert.deepEqual(c.unreadableList, [
    { conversationId: cid(2), reason: 'No media found in session data' },
    { conversationId: cid(3), reason: 'Deleted on Grok' },
  ]);
});

test('many unreadable sessions in a row stop the crawl instead of racing through the gallery', async () => {
  const ctx = setup(MAX_UNREADABLE_RUN + 3, { perPage: 20 });
  for (const id of ctx.grok.sessions.keys()) ctx.grok.sessions.set(id, { conversationId: id, responses: 'new format' });
  await ctx.start();
  const c = await ctx.runToEnd();
  assert.equal(c.status, 'error');
  assert.match(c.message, /changed its data format/);
  assert.equal(c.buffer.length, 4, 'the session it stopped on is kept for Resume');
  assert.equal(ctx.grok.sessionCalls(), MAX_UNREADABLE_RUN);
});

test('sessions whose files failed leave the list but are counted, and the next run tries them again', async () => {
  const ctx = setup(2);
  const real = ctx.grok.fetch;
  ctx.grok.fetch = async (url) => (url.includes(aid(1)) ? new Response('', { status: 500 }) : real(url));
  await ctx.start();
  let c = await ctx.runToEnd();
  assert.deepEqual([c.status, c.queued, c.saved, c.withErrors], ['done', 2, 1, 1]);
  assert.deepEqual(await listJobs(ctx.storage), []);
  assert.equal(await getJobData(ctx.storage, cid(1)), null, 'no session data is left behind in storage');

  ctx.grok.fetch = real;
  await ctx.start();
  c = await ctx.runToEnd();
  assert.deepEqual([c.skipped, c.saved, c.withErrors], [1, 1, 0]);
});

test('when every download fails the crawl stops after a few sessions instead of going through the whole gallery', async () => {
  const ctx = setup(30, { perPage: 10 });
  const real = ctx.grok.fetch;
  ctx.grok.fetch = async (url) => (url.startsWith('https://assets.grok.com/') ? new Response('', { status: 500 }) : real(url));
  await ctx.start();
  const c = await ctx.runToEnd();
  assert.equal(c.status, 'error');
  assert.match(c.message, /could not be downloaded/);
  assert.ok(ctx.grok.sessionCalls() <= MAX_ERROR_RUN + MAX_AHEAD, `read ${ctx.grok.sessionCalls()} sessions`);
  assert.deepEqual([...ctx.storage.data.keys()].filter((k) => k.startsWith('jobdata:')), []);

  ctx.grok.fetch = real; // fixed: Resume carries on and retries nothing it should not
  await resumeCrawl(ctx.storage, ctx.clock);
  const after = await ctx.runToEnd();
  assert.deepEqual([after.status, after.saved + after.withErrors], ['done', 30]);
});

test('a session that could not be saved at all stays in the list with its message', async () => {
  const ctx = setup(1);
  ctx.root.dirs.set = () => { throw Object.assign(new Error('disk says no'), { name: 'UnknownError' }); };
  await ctx.start();
  await ctx.tick();
  await ctx.tick();
  await ctx.work();
  await ctx.tick();
  const jobs = await listJobs(ctx.storage);
  assert.deepEqual(jobs.map((j) => [j.status, j.source, j.crawlCounted]), [['failed', 'crawl', true]]);
  assert.equal((await getCrawl(ctx.storage)).errorRun, 1);
  await ctx.tick();
  assert.equal((await getCrawl(ctx.storage)).errorRun, 1, 'counted once');
});

test('a session saved by hand is left in the list; one already queued is not read twice', async () => {
  const ctx = setup(2);
  await ctx.start();
  await ctx.tick();
  await ctx.tick();
  await updateJob(ctx.storage, cid(1), { source: '' }); // as if the user had clicked Save session on it
  await ctx.work();
  const c = await ctx.runToEnd();
  assert.equal((await getJob(ctx.storage, cid(1))).status, 'saved');
  assert.equal(c.saved, 1);
});

// ---- the list itself misbehaving ----

test('a session listed on two pages is read and saved once', async () => {
  const ctx = setup(5);
  ctx.grok.pages = { '': { ids: [1, 2, 3], next: 'b' }, b: { ids: [3, 2, 4, 5] } }; // 2 and 3 moved while we were reading
  await ctx.start({ recheck: true });
  const c = await ctx.runToEnd();
  assert.deepEqual([c.status, c.queued, c.saved], ['done', 5, 5]);
  assert.equal(ctx.grok.sessionCalls(), 5);
});

test('a list that leads back to a page already read ends there', async () => {
  const ctx = setup(6);
  ctx.grok.pages = { '': { ids: [1, 2], next: 'b' }, b: { ids: [3, 4], next: 'c' }, c: { ids: [5, 6], next: 'b' } };
  await ctx.start();
  const c = await ctx.runToEnd();
  assert.deepEqual([c.status, c.pages, c.saved], ['done', 3, 6]);
  assert.equal(ctx.grok.sessionCalls(), 6);
});

test('an empty page in the middle of the list is stepped over; a run of empty pages ends the list', async () => {
  const ctx = setup(4);
  ctx.grok.pages = { '': { ids: [1, 2], next: 'b' }, b: { ids: [], next: 'c' }, c: { ids: [3, 4] } };
  await ctx.start();
  assert.deepEqual([(await ctx.runToEnd()).saved, ctx.sessions().length], [4, 4]);

  const endless = setup(1);
  endless.grok.pages = new Proxy({}, { get: (_, token) => (token === '' ? { ids: [1], next: 'p1' } : { ids: [], next: token + 'x' }) });
  await endless.start();
  const c = await endless.runToEnd();
  assert.deepEqual([c.status, c.pages, c.saved], ['done', 1 + MAX_EMPTY_PAGES, 1]);
});

test('when Grok no longer accepts the place in the list, it starts again from the top and skips what is saved', async () => {
  const ctx = setup(4);
  ctx.grok.pages = { '': { ids: [1, 2], next: 'old' }, old: { ids: [3, 4] } };
  await ctx.start();
  await ctx.tick();
  await ctx.tick();
  await ctx.tick();
  await ctx.work();
  await stopCrawl(ctx.storage, ctx.clock);
  await ctx.tick();

  ctx.grok.pages = { '': { ids: [1, 2], next: 'new' }, new: { ids: [3, 4] } }; // days later the token "old" is gone
  ctx.isArchived = makeArchiveLookup(ctx.root); // the panel was reopened
  ctx.handled = new Set();
  await resumeCrawl(ctx.storage, ctx.clock);
  const c = await ctx.runToEnd();
  assert.deepEqual([c.status, c.restarts, c.saved, c.skipped, c.message], ['done', 1, 4, 2, '']);
  assert.equal(ctx.sessions().length, 4);
});

test('a refused first page stops the crawl with the reason', async () => {
  const ctx = setup(2);
  ctx.grok.fail = () => new Response('', { status: 400 });
  await ctx.start();
  const c = await ctx.runToEnd();
  assert.equal(c.status, 'error');
  assert.match(c.message, /Grok refused the session list \(Grok returned HTTP 400\)/);
});

// ---- index.csv ----

test('index.csv is written once when the crawl ends, not once per session', async () => {
  const ctx = setup(5);
  await ctx.start();
  for (let n = 0; n < 6; n++) { await ctx.tick(); await ctx.work(); }
  assert.ok(ctx.sessions().length >= 2);
  assert.equal(ctx.root.files.has('index.csv'), false);

  const c = await ctx.runToEnd();
  assert.deepEqual([c.status, c.indexStale, ctx.indexWrites], ['done', false, 1]);
  const rows = parseCsv(ctx.root.text('index.csv'));
  assert.deepEqual(rows[0].slice(0, 2), ['session_folder', 'file']);
  assert.deepEqual(rows.slice(1).map((r) => r[0].slice(-8)).sort(), [1, 2, 3, 4, 5].map((n) => cid(n).slice(-8)));
  await ctx.tick();
  assert.equal(ctx.indexWrites, 1);
});

test('Stop also brings index.csv up to date, after the sessions in flight are saved', async () => {
  const ctx = setup(6);
  await ctx.start();
  for (let n = 0; n < 3; n++) await ctx.tick(); // two sessions queued, none saved yet
  await stopCrawl(ctx.storage, ctx.clock);
  await ctx.tick();
  assert.equal(ctx.indexWrites, 0, 'waits for the queued sessions');
  await ctx.work();
  await ctx.tick();
  assert.equal(ctx.indexWrites, 1);
  assert.equal(parseCsv(ctx.root.text('index.csv')).length, 3);
});

test('an index.csv that is open elsewhere is reported and tried again later, without redoing the crawl', async () => {
  const ctx = setup(2);
  ctx.root.failWrites.set('index.csv', Object.assign(new Error('locked'), { name: 'NoModificationAllowedError' }));
  ctx.root.files.set('index.csv', new Uint8Array(0));
  await ctx.start();
  let c = await ctx.runToEnd();
  assert.deepEqual([c.status, c.indexStale], ['done', true]);
  assert.match(c.indexMessage, /Could not write index\.csv/);
  await ctx.tick();
  assert.equal(ctx.indexWrites, 1, 'does not retry on every step');

  ctx.root.failWrites.delete('index.csv');
  ctx.clock += INDEX_RETRY_MS;
  await ctx.tick();
  c = await getCrawl(ctx.storage);
  assert.deepEqual([c.indexStale, c.indexMessage, ctx.indexWrites], [false, '', 2]);
  assert.equal(parseCsv(ctx.root.text('index.csv')).length, 3);
});

// ---- deciding what is already saved ----

test('isSessionCurrent needs a complete copy in the current format whose change time matches Grok\'s list', () => {
  const conv = { conversationId: 'c1', modifyTime: '2026-11-17T03:24:11.243Z' };
  const ok = { conversationId: 'c1', schemaVersion: 3, modifyTime: '2026-11-17T03:24:11.243Z', items: [{ status: 'saved' }, { status: 'unavailable' }] };
  assert.equal(isSessionCurrent(ok, conv), true);
  assert.equal(isSessionCurrent({ ...ok, modifyTime: '' }, { ...conv, modifyTime: '' }), true, 'a list without change times cannot say more');
  assert.equal(isSessionCurrent(null, conv), false);
  assert.equal(isSessionCurrent({ ...ok, conversationId: 'other' }, conv), false);
  assert.equal(isSessionCurrent({ ...ok, schemaVersion: 2 }, conv), false, 'older copies are re-read once to fill in the new fields');
  assert.equal(isSessionCurrent({ ...ok, modifyTime: '' }, conv), false, 'saved from a post page: title and dates still unknown');
  assert.equal(isSessionCurrent(ok, { ...conv, modifyTime: '2026-11-18T00:00:00.000Z' }), false, 'changed on Grok');
  assert.equal(isSessionCurrent(ok, { ...conv, modifyTime: 'not a date' }), false, 'no reliance on parsing dates or on the local clock');
  assert.equal(isSessionCurrent({ ...ok, items: [{ status: 'saved' }, { status: 'failed' }] }, conv), false);
  assert.equal(isSessionCurrent({ ...ok, items: [{ status: 'pending' }] }, conv), false);
});

test('a folder list that fails half way is read again next time, not remembered half-filled', async () => {
  const ctx = setup(2);
  await ctx.start();
  await ctx.runToEnd();
  const entries = ctx.root.entries.bind(ctx.root);
  let broken = true;
  ctx.root.entries = async function* () {
    let n = 0;
    for await (const e of entries()) { if (broken && n++ === 1) throw new Error('folder went away'); yield e; }
  };
  const isArchived = makeArchiveLookup(ctx.root);
  const conv = { conversationId: cid(2), modifyTime: '2026-11-01T00:00:00.000Z' };
  await assert.rejects(isArchived(conv), /folder went away/);
  broken = false;
  assert.equal(await isArchived(conv), true);
});

test('two sessions whose ids end in the same 8 characters get a folder each and are both recognised later', async () => {
  const ctx = setup(0);
  const twinA = 'aaaaaaaa-0000-4000-8000-0000deadbeef';
  const twinB = 'bbbbbbbb-0000-4000-8000-0000deadbeef';
  for (const [n, id] of [[1, twinA], [2, twinB]]) ctx.grok.sessions.set(id, { ...sessionBody(n), conversationId: id });
  await ctx.start();
  let c = await ctx.runToEnd();
  assert.deepEqual([c.status, c.saved], ['done', 2]);
  assert.deepEqual(ctx.sessions().map((s) => s.conversationId).sort(), [twinA, twinB]);
  assert.deepEqual([...ctx.root.dirs.keys()].map((n) => n.slice(n.lastIndexOf('_') + 1)).sort(), ['deadbeef', twinB].sort());

  await ctx.start();
  c = await ctx.runToEnd();
  assert.deepEqual([c.skipped, c.queued], [2, 0]);
});

// ---- clicks landing in the middle of a step ----

test('Stop and Start over are never lost to a step that is writing at the same moment', async () => {
  for (let delay = 0; delay < 40; delay++) {
    const ctx = setup(3);
    const { get, set } = ctx.storage; // storage with latency, like chrome.storage
    const pause = () => new Promise((resolve) => setTimeout(resolve, 1));
    ctx.storage.get = async (k) => { await pause(); return get(k); };
    ctx.storage.set = async (v) => { await pause(); return set(v); };
    await ctx.start();
    const click = new Promise((resolve) => setTimeout(resolve, delay)).then(() => (delay % 2 ? stopCrawl(ctx.storage, ctx.clock) : ctx.start({ recheck: true })));
    const [, clicked] = await Promise.all([ctx.tick().then(() => ctx.tick()), click]);
    const c = await getCrawl(ctx.storage);
    if (delay % 2) assert.equal(c.status, 'stopped', `Stop lost at ${delay} ms`);
    else assert.deepEqual([c.runId, c.recheck], [clicked.runId, true], `Start over lost at ${delay} ms`);
  }
});

test('the session title, star and dates from Grok\'s list are saved with the session', async () => {
  const ctx = setup(2);
  await ctx.start();
  await ctx.runToEnd();
  const sessions = [...ctx.root.dirs.values()].map((d) => JSON.parse(d.text('session.json'))).sort((a, b) => a.sessionId.localeCompare(b.sessionId));
  assert.deepEqual(sessions.map((s) => [s.title, s.starred, s.createTime, s.modifyTime]), [
    ['Title of 01', false, '2026-10-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z'],
    ['Title of 02', true, '2026-10-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z'],
  ]);
});

// ---- sessions saved by an older parse.js ----

// Makes the saved copies look as if an older parse.js had written them (no parser number, no new fields).
function ageSavedSessions(ctx, { dropRaw = false } = {}) {
  for (const dir of ctx.root.dirs.values()) {
    if (!dir.files.has('session.json')) continue;
    const s = JSON.parse(dir.text('session.json'));
    delete s.savedWith.parser;
    for (const i of s.items) { i.generation = 'unknown'; i.sourceAssetIds = []; }
    dir.files.set('session.json', new TextEncoder().encode(JSON.stringify(s)));
    if (dropRaw) dir.files.delete('grok-response.json');
  }
}

test('a run re-reads sessions saved by an older parser from disk: no request to Grok, nothing downloaded again', async () => {
  const ctx = setup(5);
  await ctx.start();
  await ctx.runToEnd();
  ageSavedSessions(ctx);
  ctx.grok.calls.length = 0;

  await ctx.start();
  const c = await ctx.runToEnd();
  assert.deepEqual([c.status, c.updated, c.saved, c.skipped, c.queued], ['done', 5, 0, 0, 0]);
  assert.equal(ctx.grok.sessionCalls(), 0, 'the saved grok-response.json is used');
  assert.equal(ctx.grok.calls.filter((u) => u.includes('assets.grok.com')).length, 0, 'files on disk are kept');
  for (const s of ctx.sessions()) {
    assert.equal(s.savedWith.parser, 2);
    assert.equal(s.items[0].generation, 'image-to-video', 'what the newer parser reads is filled in');
    assert.equal(s.items[0].status, 'saved');
  }
  assert.match(describeCrawl(c).text, /5 brought up to date from saved data/);

  ctx.grok.calls.length = 0; // and once up to date, the next run skips them
  await ctx.start();
  const again = await ctx.runToEnd();
  assert.deepEqual([again.updated, again.skipped], [0, 5]);
});

test('re-reading from disk does not wait between sessions as if it were asking Grok', async () => {
  const ctx = setup(2);
  await ctx.start();
  await ctx.runToEnd();
  ageSavedSessions(ctx);
  await ctx.start();
  await ctx.tick(); // the list page
  assert.equal(await ctx.tick(), DISK_STEP_MS);
  assert.equal((await listJobs(ctx.storage))[0].fromDisk, true);
});

test('a session saved by an older parser without its grok-response.json is read from Grok again', async () => {
  const ctx = setup(3);
  await ctx.start();
  await ctx.runToEnd();
  ageSavedSessions(ctx, { dropRaw: true });
  ctx.grok.calls.length = 0;
  await ctx.start();
  const c = await ctx.runToEnd();
  assert.deepEqual([c.updated, c.saved, ctx.grok.sessionCalls()], [0, 3, 3]);
  assert.ok(ctx.sessions().every((s) => s.savedWith.parser === 2));
});

test('a session Grok changed since is read from Grok, even when its saved copy is also outdated', async () => {
  const ctx = setup(2);
  await ctx.start();
  await ctx.runToEnd();
  ageSavedSessions(ctx);
  ctx.grok.modify.set(cid(1), '2026-12-01T00:00:00.000Z');
  ctx.grok.calls.length = 0;
  await ctx.start();
  const c = await ctx.runToEnd();
  assert.deepEqual([c.updated, c.saved, ctx.grok.sessionCalls()], [1, 1, 1]);
});
