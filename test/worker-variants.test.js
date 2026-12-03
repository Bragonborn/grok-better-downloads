import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fakeStorage } from './helpers/fake-storage.js';
import { FakeDirectoryHandle } from './helpers/fake-fs.js';
import { parseCsv } from '../extension/lib/csv.js';
import { enqueueJob } from '../extension/lib/jobs.js';
import { processJob } from '../extension/lib/worker.js';

const CID = '019f0000-0000-7000-8000-00000000abcd';
const VID = '77777777-7777-4777-8777-777777777777';
const NOW = 1_000_000;
const key = (file) => `users/u1/generated/${VID}/${file}`;

// One 480p video; `upscaled` adds the HD and 1080p files the way Grok lists them.
const raw = (upscaled) => JSON.stringify({
  conversationId: CID,
  responses: [
    { responseId: 'h1', sender: 'human', createTime: '2026-04-26T12:30:03.000Z', message: 'Spin' },
    { responseId: 'a1', parentResponseId: 'h1', sender: 'assistant', createTime: '2026-04-26T14:22:33.000Z',
      fileAttachmentAssetMetadata: [{
        assetId: VID, mimeType: 'video/mp4', sizeBytes: 100, createTime: '2026-04-26T14:22:33.612Z', key: key('generated_video.mp4'), isDeleted: false,
        auxKeys: upscaled ? { hd_video_key: key('generated_video_hd.mp4'), '1080_hd_video_key': key('generated_video_1080_hd.mp4') } : {},
        mediaGenInput: { imageToVideo: { prompt: 'Spin', duration: 10, resolutionName: '480p' } },
      }] },
  ],
});

const SIZES = { 'generated_video.mp4': 100, 'generated_video_hd.mp4': 250, 'generated_video_1080_hd.mp4': 700 };
function mediaFetch(status = {}) {
  const calls = [];
  const fn = async (url) => {
    const file = url.split('/').pop();
    calls.push(file);
    if (status[file]) return new Response('x', { status: status[file] });
    return new Response(new Uint8Array(SIZES[file]), { status: 200, headers: { 'content-length': String(SIZES[file]) } });
  };
  fn.calls = calls;
  return fn;
}

async function save(ctx, rawText, fetchImpl, fetchedAt = '2026-12-03T10:00:00.000Z') {
  await enqueueJob(ctx.storage, { conversationId: CID, rawText, sourceUrl: '', fetchedAt }, NOW);
  return processJob(CID, { ...ctx, fetchImpl, sleep: async () => {}, now: () => NOW });
}
const newCtx = () => ({ storage: fakeStorage(), root: new FakeDirectoryHandle('archive') });
const folder = (ctx) => [...ctx.root.dirs.values()][0];
const mediaFiles = (ctx) => Object.fromEntries([...folder(ctx).files].filter(([n]) => n.endsWith('.mp4')).map(([n, b]) => [n, b.length]));

test('saves the original and every upscaled version of a video', async () => {
  const ctx = newCtx();
  const job = await save(ctx, raw(true), mediaFetch());
  assert.deepEqual([job.status, job.total, job.done], ['saved', 3, 3]);
  assert.deepEqual(mediaFiles(ctx), { '0001_video_77777777.mp4': 100, '0001_video_77777777_1080_hd.mp4': 700, '0001_video_77777777_hd.mp4': 250 });

  const session = JSON.parse(folder(ctx).text('session.json'));
  assert.equal(session.schemaVersion, 3);
  assert.equal(session.sourceFetchedAt, '2026-12-03T10:00:00.000Z');
  assert.deepEqual(session.items.map((i) => [i.variant, i.status, i.sizeBytes]), [['', 'saved', 100], ['1080_hd', 'saved', 700], ['hd', 'saved', 250]]);

  const index = parseCsv(ctx.root.text('index.csv'));
  assert.deepEqual(index.slice(1).map((r) => [r[1], r[6]]), [
    ['0001_video_77777777.mp4', '10s · 480p'],
    ['0001_video_77777777_1080_hd.mp4', '10s · 480p · 1080 HD upscale'],
    ['0001_video_77777777_hd.mp4', '10s · 480p · HD upscale'],
  ]);
});

test('saving again after a video was upscaled downloads only the new files', async () => {
  const ctx = newCtx();
  await save(ctx, raw(false), mediaFetch());
  assert.deepEqual(mediaFiles(ctx), { '0001_video_77777777.mp4': 100 });

  const f = mediaFetch();
  const job = await save(ctx, raw(true), f, '2026-12-04T10:00:00.000Z');
  assert.deepEqual([job.status, job.total], ['saved', 3]);
  assert.deepEqual(f.calls.sort(), ['generated_video_1080_hd.mp4', 'generated_video_hd.mp4']);
  assert.equal(JSON.parse(folder(ctx).text('session.json')).sourceFetchedAt, '2026-12-04T10:00:00.000Z');
});

test('a missing upscaled file does not stop the original from being saved', async () => {
  const ctx = newCtx();
  const job = await save(ctx, raw(true), mediaFetch({ 'generated_video_hd.mp4': 404 }));
  assert.equal(job.status, 'saved');
  assert.deepEqual(Object.keys(mediaFiles(ctx)).sort(), ['0001_video_77777777.mp4', '0001_video_77777777_1080_hd.mp4']);
  const session = JSON.parse(folder(ctx).text('session.json'));
  assert.deepEqual(session.items.map((i) => i.status), ['saved', 'saved', 'unavailable']);
});

test('a re-queue from the archive keeps the time the data was read', async () => {
  const ctx = newCtx();
  await save(ctx, raw(true), mediaFetch());
  await save(ctx, raw(true), mediaFetch(), null);
  assert.equal(JSON.parse(folder(ctx).text('session.json')).sourceFetchedAt, '2026-12-03T10:00:00.000Z');
});

test('an item kept from an archive written by an older version gets every current field', async () => {
  const ctx = newCtx();
  await save(ctx, raw(false), mediaFetch());
  const dir = folder(ctx);
  const session = JSON.parse(dir.text('session.json'));
  // As version 1 wrote it: an item Grok no longer lists, without the newer fields.
  const old = { assetId: 'gone0000-0000-4000-8000-000000000000', kind: 'image', generation: 'uploaded', createTime: '', prompt: '', mediaUrl: 'https://assets.grok.com/x', mimeType: 'image/jpeg', ext: 'jpg', seq: 2, fileName: '0002_image_gone0000.jpg', status: 'saved', sizeBytes: 5 };
  dir.files.set('0002_image_gone0000.jpg', new Uint8Array(5));
  dir.files.set('session.json', new TextEncoder().encode(JSON.stringify({ ...session, schemaVersion: 1, items: [...session.items, old] })));

  await save(ctx, raw(false), mediaFetch());
  const after = JSON.parse(dir.text('session.json'));
  const [fresh, kept] = after.items;
  assert.deepEqual(Object.keys(kept).sort(), Object.keys(fresh).sort());
  assert.deepEqual([kept.variant, kept.width, kept.toolData, kept.settings, kept.status, kept.sizeBytes], ['', null, {}, {}, 'saved', 5]);
});

test('a session whose id ends like another session\'s does not overwrite it', async () => {
  const ctx = newCtx();
  await save(ctx, raw(true), mediaFetch());
  const OTHER = 'ffffffff-0000-4000-8000-00000000abcd'; // same last 8 characters as CID
  const otherRaw = raw(false).replaceAll(CID, OTHER);
  const run = async () => {
    await enqueueJob(ctx.storage, { conversationId: OTHER, rawText: otherRaw, sourceUrl: '' }, NOW);
    return processJob(OTHER, { ...ctx, fetchImpl: mediaFetch(), sleep: async () => {}, now: () => NOW });
  };
  assert.equal((await run()).status, 'saved');
  assert.equal((await run()).status, 'saved'); // saving it again finds its own folder
  const byId = Object.fromEntries([...ctx.root.dirs.values()].map((d) => [JSON.parse(d.text('session.json')).conversationId, d]));
  assert.deepEqual(Object.keys(byId).sort(), [CID, OTHER].sort());
  assert.equal(ctx.root.dirs.size, 2);
  assert.equal(byId[OTHER].name.endsWith('_' + OTHER), true);
  assert.equal(JSON.parse(byId[CID].text('session.json')).items.length, 3, 'the first session is untouched');
});

test('a session saved by hand still updates index.csv straight away', async () => {
  const ctx = newCtx();
  await save(ctx, raw(false), mediaFetch());
  assert.equal(parseCsv(ctx.root.text('index.csv')).length, 2);
});
