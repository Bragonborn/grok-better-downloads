import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseSession, GrokFormatError } from '../extension/lib/parse.js';

const small = JSON.parse(readFileSync(new URL('./fixtures-synthetic/session-small.json', import.meta.url), 'utf8'));
const CID = '019f0000-0000-7000-8000-00000000abcd';
const IMG1 = '11111111-1111-4111-8111-111111111111';
const VID1 = '22222222-2222-4222-8222-222222222222';
const VID2 = '33333333-3333-4333-8333-333333333333';
const IMG2 = '44444444-4444-4444-8444-444444444444';
const VID5 = '55555555-5555-4555-8555-555555555555';
const VID6 = '66666666-6666-4666-8666-666666666666';
const parsed = () => parseSession(structuredClone(small), CID, 'https://grok.com/imagine/post/x');
const item = (s, id) => s.items.find((i) => i.assetId === id);

test('orders items by creation time and includes the attached input image', () => {
  assert.deepEqual(parsed().items.map((i) => i.assetId), [IMG1, VID1, VID2, IMG2, VID6, VID5]);
});

test('input image carries its own text-to-image prompt and settings', () => {
  const img = item(parsed(), IMG1);
  assert.equal(img.kind, 'image');
  assert.equal(img.generation, 'text-to-image');
  assert.equal(img.prompt, 'A cinematic full-body portrait of a Viking warlord');
  assert.deepEqual(img.settings, { aspectRatio: '5:2', resolutionName: '2mp', mode: 'quality', modelName: 'imagine-image-gen', numOfImages: 4 });
  assert.deepEqual(img.sourceAssetIds, []);
  assert.equal(img.requestMessage, '');
  assert.equal(img.mediaUrl, 'https://assets.grok.com/users/u1/generated/' + IMG1 + '/image.jpg');
  assert.equal(img.ext, 'jpg');
  assert.equal(img.expectedBytes, 636013);
  assert.equal(img.available, true);
});

test('video prompt, settings and source come from the output asset', () => {
  const v = item(parsed(), VID1);
  assert.equal(v.kind, 'video');
  assert.equal(v.generation, 'image-to-video');
  assert.equal(v.prompt, 'He stalks forward');
  assert.equal(v.requestMessage, 'He stalks forward (display)');
  assert.deepEqual(v.settings, { aspectRatio: '16:9', duration: 10, resolutionName: '720p', mode: 'custom', modelName: 'imagine-video-gen' });
  assert.deepEqual(v.sourceAssetIds, [IMG1]);
  assert.equal(v.ext, 'mp4');
  assert.equal(v.mimeType, 'video/mp4');
});

test('falls back to the parent request when the output has no mediaGenInput (ASSISTANT sender)', () => {
  const v = item(parsed(), VID2);
  assert.equal(v.prompt, 'Continue from frame');
  assert.equal(v.settings.duration, 6);
  assert.deepEqual(v.sourceAssetIds, [IMG1]);
});

test('links results to requests by parentResponseId, not by position', () => {
  assert.equal(item(parsed(), VID5).requestMessage, 'Walk left');
  assert.equal(item(parsed(), VID6).requestMessage, 'Walk right');
});

test('image edit stored under a non-standard key keeps its URL and gets jpg', () => {
  const e = item(parsed(), IMG2);
  assert.equal(e.generation, 'image-edit');
  assert.equal(e.mediaUrl, 'https://assets.grok.com/users/u1/' + IMG2 + '/content');
  assert.equal(e.ext, 'jpg');
});

test('deleted asset is marked unavailable', () => {
  assert.equal(item(parsed(), VID6).available, false);
});

test('a generation with no output is recorded as a failed generation', () => {
  assert.deepEqual(parsed().failedGenerations, [
    { createTime: '2026-08-23T18:32:00.000Z', generation: 'image-to-video', prompt: 'Rejected prompt' },
  ]);
});

test('session times, source URL and requested id', () => {
  const s = parsed();
  assert.equal(s.conversationId, CID);
  assert.equal(s.startTime, '2026-08-23T18:27:36.000Z');
  assert.equal(s.endTime, '2026-08-23T18:36:00.000Z');
  assert.equal(s.sourceUrl, 'https://grok.com/imagine/post/x');
});

test('uses payload.conversationId as the canonical id when present', () => {
  const p = structuredClone(small);
  p.conversationId = '019fffff-0000-7000-8000-000000000001';
  assert.equal(parseSession(p, 'bbbb2222-0000-4000-8000-000000000002').conversationId, '019fffff-0000-7000-8000-000000000001');
});

test('rejects data without a responses list', () => {
  assert.throws(() => parseSession(null, CID), GrokFormatError);
  assert.throws(() => parseSession({}, CID), GrokFormatError);
  assert.throws(() => parseSession({ responses: 'x' }, CID), GrokFormatError);
});

test('rejects asset metadata without a key', () => {
  const p = structuredClone(small);
  delete p.responses[1].fileAttachmentAssetMetadata[0].key;
  assert.throws(() => parseSession(p, CID), GrokFormatError);
});

test('rejects a session with no media at all', () => {
  assert.throws(() => parseSession({ responses: [] }, CID), /No media found/);
});
