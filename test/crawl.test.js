import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fakeStorage } from './helpers/fake-storage.js';
import { FakeDirectoryHandle } from './helpers/fake-fs.js';
import { listJobs, getJob, nextRunnableJob, updateJob } from '../extension/lib/jobs.js';
import { processJob } from '../extension/lib/worker.js';
import { NoGrokTabError } from '../extension/lib/tab-fetch.js';
import {
  getCrawl, startCrawl, stopCrawl, resumeCrawl, crawlTick, isSessionCurrent, makeArchiveLookup,
  MAX_AHEAD, IDLE_MS, REQUEST_GAP_MS, BACKOFF_BASE_MS, MAX_FAILURES, MAX_UNREADABLE_RUN,
} from '../extension/lib/crawl.js';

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
    if (grok.fail) return grok.fail(href);
    const url = new URL(href);
    if (url.hostname === 'assets.grok.com') return new Response(new Uint8Array(10), { status: 200, headers: { 'content-length': '10' } });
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
  const ctx = { storage: fakeStorage(), root: new FakeDirectoryHandle('archive'), grok: fakeGrok(count, opts), clock: Date.parse('2026-12-03T10:00:00.000Z') };
  ctx.isArchived = makeArchiveLookup(ctx.root);
  ctx.tick = () => crawlTick({ storage: ctx.storage, fetchImpl: ctx.grok.fetch, isArchived: ctx.isArchived, now: () => ctx.clock, random: () => 0 });
  // The side panel's worker: save every queued session.
  ctx.work = async () => {
    for (let job; (job = await nextRunnableJob(ctx.storage, ctx.clock));) {
      await processJob(job.conversationId, { storage: ctx.storage, root: ctx.root, fetchImpl: ctx.grok.fetch, sleep: async () => {}, now: () => ctx.clock });
    }
  };
  ctx.runToEnd = async (limit = 500) => {
    for (let n = 0; n < limit; n++) {
      await ctx.tick();
      await ctx.work();
      ctx.clock += 5000;
      if ((await getCrawl(ctx.storage)).status !== 'running') return;
    }
    throw new Error('crawl did not finish');
  };
  return ctx;
}

test('nothing happens until a crawl is started', async () => {
  const ctx = setup(2);
  assert.equal(await ctx.tick(), IDLE_MS);
  assert.equal(ctx.grok.calls.length, 0);
});

test('walks every page, saves every session and clears finished sessions from the list', async () => {
  const ctx = setup(7);
  await startCrawl(ctx.storage, {}, ctx.clock);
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
  await startCrawl(ctx.storage, {}, ctx.clock);
  assert.equal(await ctx.tick(), REQUEST_GAP_MS);
  assert.equal(ctx.grok.calls.length, 1);
  assert.equal(await ctx.tick(), REQUEST_GAP_MS);
  assert.equal(ctx.grok.calls.length, 2);
  assert.equal((await getCrawl(ctx.storage)).buffer.length, 2);
});

test('reads no further ahead than MAX_AHEAD unsaved sessions', async () => {
  const ctx = setup(6);
  await startCrawl(ctx.storage, {}, ctx.clock);
  for (let n = 0; n < 10; n++) await ctx.tick();
  assert.equal((await listJobs(ctx.storage)).length, MAX_AHEAD);
  assert.equal(ctx.grok.sessionCalls(), MAX_AHEAD);
  assert.equal(await ctx.tick(), IDLE_MS);
});

test('a second run skips unchanged sessions without asking Grok for them', async () => {
  const ctx = setup(5);
  await startCrawl(ctx.storage, {}, ctx.clock);
  await ctx.runToEnd();
  ctx.grok.calls.length = 0;
  ctx.isArchived = makeArchiveLookup(ctx.root);

  await startCrawl(ctx.storage, {}, ctx.clock);
  await ctx.runToEnd();
  const c = await getCrawl(ctx.storage);
  assert.deepEqual([c.status, c.queued, c.skipped], ['done', 0, 5]);
  assert.equal(ctx.grok.sessionCalls(), 0);
  assert.equal(ctx.grok.listCalls(), 2);
});

test('a second run re-reads a session Grok changed since, and picks up its new upscale', async () => {
  const ctx = setup(4);
  await startCrawl(ctx.storage, {}, ctx.clock);
  await ctx.runToEnd();
  ctx.grok.sessions.set(cid(2), sessionBody(2, { hd_video_key: `users/u/generated/${aid(2)}/generated_video_hd.mp4` }));
  ctx.grok.modify.set(cid(2), new Date(ctx.clock + 1000).toISOString());
  ctx.grok.calls.length = 0;
  ctx.isArchived = makeArchiveLookup(ctx.root);
  ctx.clock += 60000;

  await startCrawl(ctx.storage, {}, ctx.clock);
  await ctx.runToEnd();
  const c = await getCrawl(ctx.storage);
  assert.deepEqual([c.status, c.queued, c.saved, c.skipped], ['done', 1, 1, 3]);
  const media = ctx.grok.calls.filter((u) => u.startsWith('https://assets.grok.com/'));
  assert.deepEqual(media, [`https://assets.grok.com/users/u/generated/${aid(2)}/generated_video_hd.mp4`]);
});

test('with "re-read saved sessions" every session is read again but no saved file is downloaded twice', async () => {
  const ctx = setup(3);
  await startCrawl(ctx.storage, {}, ctx.clock);
  await ctx.runToEnd();
  ctx.grok.calls.length = 0;
  await startCrawl(ctx.storage, { recheck: true }, ctx.clock);
  await ctx.runToEnd();
  const c = await getCrawl(ctx.storage);
  assert.deepEqual([c.status, c.queued, c.skipped], ['done', 3, 0]);
  assert.equal(ctx.grok.sessionCalls(), 3);
  assert.equal(ctx.grok.calls.filter((u) => u.startsWith('https://assets.grok.com/')).length, 0);
});

test('Stop halts requests and keeps the place; Resume continues from there', async () => {
  const ctx = setup(6);
  await startCrawl(ctx.storage, {}, ctx.clock);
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
  await startCrawl(ctx.storage, {}, ctx.clock);
  const real = ctx.grok.fetch;
  ctx.grok.fetch = async (url) => { await stopCrawl(ctx.storage, ctx.clock); return real(url); };
  await ctx.tick();
  const c = await getCrawl(ctx.storage);
  assert.deepEqual([c.status, c.buffer.length], ['stopped', 3]);
});

test('a step that belongs to an older crawl does not write into a newly started one', async () => {
  const ctx = setup(3);
  await startCrawl(ctx.storage, {}, ctx.clock);
  const real = ctx.grok.fetch;
  let fresh;
  ctx.grok.fetch = async (url) => { fresh = await startCrawl(ctx.storage, { recheck: true }, ctx.clock + 1); return real(url); };
  await ctx.tick();
  assert.deepEqual(await getCrawl(ctx.storage), fresh);
});

test('rate limiting pauses the crawl, waits longer each time and then carries on', async () => {
  const ctx = setup(2);
  await startCrawl(ctx.storage, {}, ctx.clock);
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
  await startCrawl(ctx.storage, {}, ctx.clock);
  ctx.grok.fail = () => { throw new NoGrokTabError(); };
  for (let n = 0; n < MAX_FAILURES + 2; n++) assert.equal(await ctx.tick(), IDLE_MS);
  const c = await getCrawl(ctx.storage);
  assert.equal(c.status, 'running');
  assert.match(c.message, /Open grok\.com in a tab/);
  ctx.grok.fail = null;
  await ctx.runToEnd();
  assert.equal((await getCrawl(ctx.storage)).status, 'done');
});

test('a logged-out or challenged Grok stops the crawl until Resume', async () => {
  const ctx = setup(2);
  await startCrawl(ctx.storage, {}, ctx.clock);
  ctx.grok.fail = () => new Response('<html>Just a moment…</html>', { status: 200 });
  await ctx.tick();
  const c = await getCrawl(ctx.storage);
  assert.equal(c.status, 'error');
  assert.match(c.message, /login or a browser check/);
});

test('other errors are retried a few times, then stop the crawl; Resume tries again', async () => {
  const ctx = setup(2);
  await startCrawl(ctx.storage, {}, ctx.clock);
  ctx.grok.fail = () => new Response('', { status: 500 });
  const waits = [];
  for (let n = 0; n < MAX_FAILURES; n++) waits.push(await ctx.tick());
  assert.ok(waits[1] > waits[0], 'waits longer after each failure');
  let c = await getCrawl(ctx.storage);
  assert.deepEqual([c.status, c.failures], ['error', MAX_FAILURES]);
  assert.match(c.message, /HTTP 500/);
  ctx.grok.fail = null;
  await resumeCrawl(ctx.storage, ctx.clock);
  await ctx.runToEnd();
  c = await getCrawl(ctx.storage);
  assert.deepEqual([c.status, c.saved], ['done', 2]);
});

test('an empty or deleted session is counted and passed over', async () => {
  const ctx = setup(4, { perPage: 4 });
  ctx.grok.sessions.set(cid(2), { conversationId: cid(2), responses: [] });
  await startCrawl(ctx.storage, {}, ctx.clock);
  await ctx.tick(); // lists everything
  ctx.grok.sessions.delete(cid(3)); // deleted after it was listed: 404
  await ctx.runToEnd();
  const c = await getCrawl(ctx.storage);
  assert.deepEqual([c.status, c.saved, c.unreadable], ['done', 2, 2]);
});

test('many unreadable sessions in a row stop the crawl instead of racing through the gallery', async () => {
  const ctx = setup(MAX_UNREADABLE_RUN + 3, { perPage: 20 });
  for (const id of ctx.grok.sessions.keys()) ctx.grok.sessions.set(id, { conversationId: id, responses: 'new format' });
  await startCrawl(ctx.storage, {}, ctx.clock);
  await ctx.runToEnd();
  const c = await getCrawl(ctx.storage);
  assert.equal(c.status, 'error');
  assert.match(c.message, /changed its data format/);
  assert.equal(c.buffer.length, 4, 'the session it stopped on is kept for Resume');
  assert.equal(ctx.grok.sessionCalls(), MAX_UNREADABLE_RUN);
});

test('sessions with failed files stay in the list; the crawl still finishes', async () => {
  const ctx = setup(2);
  const real = ctx.grok.fetch;
  ctx.grok.fetch = async (url) => (url.includes(aid(1)) ? new Response('', { status: 500 }) : real(url));
  await startCrawl(ctx.storage, {}, ctx.clock);
  await ctx.runToEnd();
  const c = await getCrawl(ctx.storage);
  assert.deepEqual([c.status, c.queued, c.saved], ['done', 2, 1]);
  assert.deepEqual((await listJobs(ctx.storage)).map((j) => [j.conversationId, j.status, j.source]), [[cid(1), 'saved-with-errors', 'crawl']]);

  // Next run retries it, because its archived copy is not complete.
  ctx.grok.fetch = real;
  ctx.isArchived = makeArchiveLookup(ctx.root);
  await startCrawl(ctx.storage, {}, ctx.clock);
  await ctx.runToEnd();
  assert.deepEqual([(await getCrawl(ctx.storage)).skipped, (await listJobs(ctx.storage)).length], [1, 0]);
});

test('a session saved by hand is left in the list; one already queued is not read twice', async () => {
  const ctx = setup(2);
  await startCrawl(ctx.storage, {}, ctx.clock);
  await ctx.tick();
  await ctx.tick();
  await updateJob(ctx.storage, cid(1), { source: '' }); // as if the user had clicked Save session on it
  await ctx.work();
  await ctx.runToEnd();
  assert.equal((await getJob(ctx.storage, cid(1))).status, 'saved');
  assert.equal((await getCrawl(ctx.storage)).saved, 1);
});

test('isSessionCurrent needs a complete, upscale-aware copy that is newer than Grok\'s last change', () => {
  const conv = { conversationId: 'c1', modifyTime: '2026-11-17T03:24:11.243Z' };
  const ok = { conversationId: 'c1', schemaVersion: 3, modifyTime: '2026-11-17T03:24:11.243Z', sourceFetchedAt: '2026-12-01T00:00:00.000Z', items: [{ status: 'saved' }, { status: 'unavailable' }] };
  assert.equal(isSessionCurrent(ok, conv), true);
  assert.equal(isSessionCurrent(ok, { ...conv, modifyTime: '' }), true);
  assert.equal(isSessionCurrent(null, conv), false);
  assert.equal(isSessionCurrent({ ...ok, conversationId: 'other' }, conv), false);
  assert.equal(isSessionCurrent({ ...ok, schemaVersion: 2 }, conv), false, 'older copies are re-read once to fill in the new fields');
  assert.equal(isSessionCurrent({ ...ok, modifyTime: '' }, conv), false, 'saved from a post page: title and dates still unknown');
  assert.equal(isSessionCurrent({ ...ok, sourceFetchedAt: null }, conv), false);
  assert.equal(isSessionCurrent({ ...ok, sourceFetchedAt: '2026-11-17T03:24:11.000Z' }, conv), false);
  assert.equal(isSessionCurrent({ ...ok, items: [{ status: 'saved' }, { status: 'failed' }] }, conv), false);
  assert.equal(isSessionCurrent({ ...ok, items: [{ status: 'pending' }] }, conv), false);
});

test('the session title, star and dates from Grok\'s list are saved with the session', async () => {
  const ctx = setup(2);
  await startCrawl(ctx.storage, {}, ctx.clock);
  await ctx.runToEnd();
  const sessions = [...ctx.root.dirs.values()].map((d) => JSON.parse(d.text('session.json'))).sort((a, b) => a.sessionId.localeCompare(b.sessionId));
  assert.deepEqual(sessions.map((s) => [s.title, s.starred, s.createTime, s.modifyTime]), [
    ['Title of 01', false, '2026-10-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z'],
    ['Title of 02', true, '2026-10-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z'],
  ]);
});
