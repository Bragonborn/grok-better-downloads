import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fakeStorage } from './helpers/fake-storage.js';
import { FakeDirectoryHandle } from './helpers/fake-fs.js';
import { parseSession } from '../extension/lib/parse.js';
import { parseCsv } from '../extension/lib/csv.js';
import { enqueueJob, updateJob, getJob } from '../extension/lib/jobs.js';
import { processJob } from '../extension/lib/worker.js';

const RAW = readFileSync(new URL('./fixtures-synthetic/session-small.json', import.meta.url), 'utf8');
const CID = '019f0000-0000-7000-8000-00000000abcd';
const FOLDER = '2026-08-23_a-cinematic-full-body-portrait_0000abcd';
const ITEMS = parseSession(JSON.parse(RAW), CID).items;
const urlOf = (prefix) => ITEMS.find((i) => i.assetId.startsWith(prefix)).mediaUrl;
const NOW = 1_000_000;

function mediaFetch(overrides = {}, servedSizes = {}) {
  const calls = [];
  const fn = async (url) => {
    calls.push(url);
    const o = overrides[url];
    if (o !== undefined) return new Response('x', { status: o });
    const it = ITEMS.find((i) => i.mediaUrl === url);
    const n = servedSizes[url] ?? it.expectedBytes;
    return new Response(new Uint8Array(n), { status: 200, headers: { 'content-length': String(n) } });
  };
  fn.calls = calls;
  return fn;
}

async function setup(raw = RAW) {
  const storage = fakeStorage();
  const root = new FakeDirectoryHandle('archive');
  await enqueueJob(storage, { conversationId: CID, rawText: raw, sourceUrl: 'https://grok.com/imagine/post/x' }, NOW);
  return { storage, root };
}

const run = (ctx, fetchImpl) => processJob(CID, { ...ctx, fetchImpl, sleep: async () => {}, now: () => NOW });
const requeue = (ctx) => updateJob(ctx.storage, CID, { status: 'queued', fatal: false }, NOW);

test('saves every available file plus session.json, grok-response.json and index.csv', async () => {
  const ctx = await setup();
  const f = mediaFetch();
  const job = await run(ctx, f);
  assert.equal(job.status, 'saved');
  assert.equal(job.total, 6);
  assert.equal(job.done, 6);
  assert.equal(job.errors, 0);
  assert.equal(job.folderName, FOLDER);

  const dir = ctx.root.dirs.get(FOLDER);
  assert.deepEqual([...dir.files.keys()].filter((n) => !n.endsWith('.json')).sort(), [
    '0001_image_11111111.jpg', '0002_video_22222222.mp4', '0003_video_33333333.mp4', '0004_image_44444444.jpg', '0006_video_55555555.mp4',
  ]);
  assert.equal(dir.files.get('0001_image_11111111.jpg').length, 636013);
  assert.ok(!f.calls.includes(urlOf('66666666')), 'deleted asset must not be fetched');

  const session = JSON.parse(dir.text('session.json'));
  assert.equal(session.schemaVersion, 2);
  assert.equal(session.conversationId, CID);
  assert.deepEqual(session.items.map((i) => [i.seq, i.status]), [[1, 'saved'], [2, 'saved'], [3, 'saved'], [4, 'saved'], [5, 'unavailable'], [6, 'saved']]);
  assert.equal(session.failedGenerations.length, 1);
  assert.equal(dir.text('grok-response.json'), RAW);

  const index = parseCsv(ctx.root.text('index.csv'));
  assert.equal(index.length, 7);
  const vid1 = index.find((r) => r[1] === '0002_video_22222222.mp4');
  assert.equal(vid1[4], '0001_image_11111111.jpg');
  assert.equal(vid1[5], 'He stalks forward');
});

test('saving again downloads nothing', async () => {
  const ctx = await setup();
  const f = mediaFetch();
  await run(ctx, f);
  const firstCalls = f.calls.length;
  await enqueueJob(ctx.storage, { conversationId: CID, rawText: RAW, sourceUrl: 'x' }, NOW);
  const job = await run(ctx, f);
  assert.equal(job.status, 'saved');
  assert.equal(f.calls.length, firstCalls);
});

test('resumes after an interruption: complete files are skipped, wrong-sized ones re-downloaded', async () => {
  const ctx = await setup();
  const dir = await ctx.root.getDirectoryHandle(FOLDER, { create: true });
  dir.files.set('0001_image_11111111.jpg', new Uint8Array(636013));
  dir.files.set('0002_video_22222222.mp4', new Uint8Array(0)); // placeholder left by a crash
  const f = mediaFetch();
  const job = await run(ctx, f);
  assert.equal(job.status, 'saved');
  assert.ok(!f.calls.includes(urlOf('11111111')));
  assert.ok(f.calls.includes(urlOf('22222222')));
  assert.equal(dir.files.get('0002_video_22222222.mp4').length, 1000);
});

test('videos whose real size differs from Grok\'s recorded size are saved, and saving again skips them', async () => {
  const ctx = await setup();
  const vid1 = urlOf('22222222');
  const sizes = { [vid1]: 750 }; // Grok recorded 1000 (old base64-style size); the server really sends 750 bytes
  const first = await run(ctx, mediaFetch({}, sizes));
  assert.equal(first.status, 'saved');
  assert.equal(ctx.root.dirs.get(FOLDER).files.get('0002_video_22222222.mp4').length, 750);

  await enqueueJob(ctx.storage, { conversationId: CID, rawText: RAW, sourceUrl: 'x' }, NOW);
  const f = mediaFetch({}, sizes);
  const again = await run(ctx, f);
  assert.equal(again.status, 'saved');
  assert.deepEqual(f.calls, []);
});

test('a file that keeps failing ends as saved-with-errors, and the next save retries only it', async () => {
  const ctx = await setup();
  const bad = urlOf('22222222');
  const job = await run(ctx, mediaFetch({ [bad]: 500 }));
  assert.equal(job.status, 'saved-with-errors');
  assert.equal(job.errors, 1);
  const row = parseCsv(ctx.root.text('index.csv')).find((r) => r[1] === '0002_video_22222222.mp4');
  assert.equal(row[8], 'failed');

  await enqueueJob(ctx.storage, { conversationId: CID, rawText: RAW, sourceUrl: 'x' }, NOW);
  const f = mediaFetch();
  const again = await run(ctx, f);
  assert.equal(again.status, 'saved');
  assert.deepEqual(f.calls, [bad]);
});

test('a 404 marks the item unavailable without counting as an error', async () => {
  const ctx = await setup();
  const job = await run(ctx, mediaFetch({ [urlOf('33333333')]: 404 }));
  assert.equal(job.status, 'saved');
  const session = JSON.parse(ctx.root.dirs.get(FOLDER).text('session.json'));
  assert.equal(session.items.find((i) => i.assetId.startsWith('33333333')).status, 'unavailable');
});

test('a rate limit pauses the job with a growing back-off, then it resumes', async () => {
  const ctx = await setup();
  const limited = mediaFetch({ [urlOf('22222222')]: 429 });
  const first = await run(ctx, limited);
  assert.equal(first.status, 'paused');
  assert.equal(first.pauses, 1);
  assert.equal(first.resumeAt, NOW + 30000);
  const second = await run(ctx, limited);
  assert.equal(second.pauses, 2);
  assert.equal(second.resumeAt, NOW + 60000);
  const done = await run(ctx, mediaFetch());
  assert.equal(done.status, 'saved');
  assert.equal(done.pauses, 0);
});

test('without folder permission the job waits and nothing is downloaded', async () => {
  const ctx = await setup();
  ctx.root.permission = 'prompt';
  const f = mediaFetch();
  const job = await run(ctx, f);
  assert.equal(job.status, 'waiting-permission');
  assert.equal(f.calls.length, 0);
  assert.equal(ctx.root.dirs.size, 0);
});

test('unreadable Grok data fails as "Grok format changed" and is kept in _debug', async () => {
  for (const raw of ['<!doctype html>', '{}']) {
    const ctx = await setup(raw);
    const job = await run(ctx, mediaFetch());
    assert.equal(job.status, 'failed');
    assert.equal(job.message, 'Grok format changed');
    assert.equal(ctx.root.dirs.get('_debug').text(CID + '.json'), raw);
  }
});

test('a locked index.csv keeps the files and completes on Retry without re-downloading', async () => {
  const ctx = await setup();
  ctx.root.failWrites.set('index.csv', Object.assign(new Error('in use'), { name: 'NoModificationAllowedError' }));
  const f = mediaFetch();
  const job = await run(ctx, f);
  assert.equal(job.status, 'index-locked');
  assert.ok(ctx.root.dirs.get(FOLDER).files.has('0002_video_22222222.mp4'));
  const calls = f.calls.length;

  ctx.root.failWrites.delete('index.csv');
  await requeue(ctx);
  const retried = await run(ctx, f);
  assert.equal(retried.status, 'saved');
  assert.equal(f.calls.length, calls);
});

test('a disk error stops the job as fatal', async () => {
  const ctx = await setup();
  const dir = await ctx.root.getDirectoryHandle(FOLDER, { create: true });
  dir.failWrites.set('0002_video_22222222.mp4', Object.assign(new Error('disk full'), { name: 'QuotaExceededError' }));
  const job = await run(ctx, mediaFetch());
  assert.equal(job.status, 'failed');
  assert.equal(job.fatal, true);
  assert.match(job.message, /^Disk error/);
});

test('a folder the user renamed (same suffix) is reused', async () => {
  const ctx = await setup();
  await ctx.root.getDirectoryHandle('my vikings_0000abcd', { create: true });
  const job = await run(ctx, mediaFetch());
  assert.equal(job.folderName, 'my vikings_0000abcd');
  assert.equal(ctx.root.dirs.size, 1);
  assert.equal(parseCsv(ctx.root.text('index.csv'))[1][0], 'my vikings_0000abcd');
});

test('a job removed from the queue returns null', async () => {
  const ctx = await setup();
  await ctx.storage.remove(['job:' + CID, 'jobdata:' + CID]);
  assert.equal(await run(ctx, mediaFetch()), null);
  assert.equal(await getJob(ctx.storage, CID), null);
});
