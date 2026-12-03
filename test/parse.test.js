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

// Shape taken from a real upscaled video (ids replaced).
const UP = '77777777-7777-4777-8777-777777777777';
const upscaledPayload = (meta = {}) => ({
  conversationId: CID,
  responses: [
    { responseId: 'h1', sender: 'human', createTime: '2026-04-26T12:30:03.818Z', message: '', fileAttachmentAssetMetadata: [] },
    { responseId: 'a1', parentResponseId: 'h1', sender: 'assistant', createTime: '2026-04-26T14:22:33.000Z',
      fileAttachmentAssetMetadata: [{
        assetId: UP, mimeType: 'video/mp4', name: 'generated_video.mp4', sizeBytes: 3138985, createTime: '2026-04-26T14:22:33.612Z',
        key: `users/u1/generated/${UP}/generated_video.mp4`, isDeleted: false,
        auxKeys: {
          '1080_hd_video_key': `users/u1/generated/${UP}/generated_video_1080_hd.mp4`,
          hd_video_key: `users/u1/generated/${UP}/generated_video_hd.mp4`,
          image_references: '["https://assets.grok.com/users/u1/x/content"]',
          'preview-image': `users/u1/generated/${UP}/preview_image.jpg`,
        },
        hdKey: `users/u1/generated/${UP}/generated_video_hd.mp4`,
        hd1080Key: `users/u1/generated/${UP}/generated_video_1080_hd.mp4`,
        mediaGenInput: { imageToVideo: { prompt: 'Spin', duration: 10, resolutionName: '480p', modelName: 'imagine-video-gen' } },
        ...meta,
      }] },
  ],
});

test('an upscaled video yields the original plus one item per upscaled file', () => {
  const s = parseSession(upscaledPayload(), CID, '');
  assert.deepEqual(s.items.map((i) => [i.assetId, i.variant, i.mediaUrl.split('/').pop(), i.ext, i.expectedBytes]), [
    [UP, '', 'generated_video.mp4', 'mp4', 3138985],
    [UP, '1080_hd', 'generated_video_1080_hd.mp4', 'mp4', null],
    [UP, 'hd', 'generated_video_hd.mp4', 'mp4', null],
  ]);
  assert.ok(s.items.every((i) => i.prompt === 'Spin' && i.kind === 'video' && i.available));
});

test('upscaled files are found from the top-level keys when auxKeys lacks them', () => {
  const s = parseSession(upscaledPayload({ auxKeys: {} }), CID, '');
  assert.deepEqual(s.items.map((i) => i.variant), ['', '1080_hd', 'hd']);
});

test('a video without upscales, and aux keys that are not files, give a single item', () => {
  const s = parseSession(upscaledPayload({ auxKeys: { duration: '10', hd_video_key: 'https://example.com/x.mp4', '1080_hd_video_key': `users/u1/generated/${UP}/generated_video.mp4` }, hdKey: '', hd1080Key: undefined }), CID, '');
  assert.deepEqual(s.items.map((i) => i.variant), ['']);
});

test('upscales of a deleted video are unavailable too', () => {
  const s = parseSession(upscaledPayload({ isDeleted: true }), CID, '');
  assert.deepEqual(s.items.map((i) => i.available), [false, false, false]);
});

// Fields as Grok really sends them for a generated video (ids and texts replaced).
const richMeta = {
  name: 'generated_video.mp4', summary: 'A short summary', width: 720, height: 1280, rRated: false, thumbhash: 'UwgGDAJ992c3dYR7p2gJeYRgZw==',
  updateTime: '2026-05-23T03:37:25.017Z', lastUseTime: '2026-05-23T03:37:25.017Z', ownerUserId: 'private-user-id',
  auxKeys: {
    duration: '10', generation_type: 'image_to_video', image_edit_is_root_user_uploaded: 'true', moderated: 'false',
    image_references: '["https://assets.grok.com/users/u1/src/content"]', upsampled_prompt: '{"shot":{"motion_level":"medium"}}',
    hd_video_key: `users/u1/generated/${UP}/generated_video_hd.mp4`,
  },
  mediaGenInput: { imageToVideo: { prompt: 'Spin', inputAssets: ['src'], duration: 10, resolutionName: '720p', modelName: 'imagine-video-gen', skipAudio: false, skipUpsampler: false } },
};

test('keeps the details a browsing tool needs: size, length, model, rewritten prompt, rating', () => {
  const v = parseSession(upscaledPayload(richMeta), CID, '').items[0];
  assert.deepEqual(
    [v.width, v.height, v.durationSeconds, v.model, v.mature, v.seed, v.negativePrompt, v.enhancedPrompt],
    [720, 1280, 10, 'imagine-video-gen', false, null, '', '{"shot":{"motion_level":"medium"}}'],
  );
  assert.deepEqual(v.settings, { duration: 10, resolutionName: '720p', modelName: 'imagine-video-gen', skipAudio: false, skipUpsampler: false });
  assert.deepEqual(v.toolData, {
    name: 'generated_video.mp4', summary: 'A short summary', thumbhash: 'UwgGDAJ992c3dYR7p2gJeYRgZw==',
    updateTime: '2026-05-23T03:37:25.017Z', lastUseTime: '2026-05-23T03:37:25.017Z',
    moderated: false, rootUserUploaded: true, sourceUrls: ['https://assets.grok.com/users/u1/src/content'],
  });
  assert.ok(!JSON.stringify(v).includes('private-user-id'), 'the account id is not copied into session.json');
});

test('an upscaled version shares the details of its original except the pixel size', () => {
  const items = parseSession(upscaledPayload(richMeta), CID, '').items;
  const [base, hd] = [items[0], items.find((i) => i.variant === 'hd')];
  assert.deepEqual([hd.variant, hd.width, hd.height, hd.durationSeconds, hd.model], ['hd', null, null, 10, 'imagine-video-gen']);
  assert.deepEqual(hd.toolData, base.toolData);
});

test('details Grok did not record are null or empty, never missing', () => {
  const img = item(parsed(), IMG2);
  for (const k of ['width', 'height', 'durationSeconds', 'seed', 'mature']) assert.equal(img[k], null, k);
  for (const k of ['enhancedPrompt', 'negativePrompt']) assert.equal(img[k], '', k);
  assert.equal(typeof img.model, 'string');
  assert.equal(typeof img.toolData, 'object');
});

test('only upscales count as extra versions: other "..._video_key" entries are not downloaded', () => {
  const aux = {
    hd_video_key: `users/u1/generated/${UP}/generated_video_hd.mp4`,
    '2160_hd_video_key': `users/u1/generated/${UP}/generated_video_2160_hd.webm`, // a size Grok might add
    preview_video_key: `users/u1/generated/${UP}/preview.mp4`,
    source_video_key: 'users/u1/generated/another-asset/generated_video.mp4',
    watermarked_video_key: `users/u1/generated/${UP}/wm.mp4`,
    'HD_video_key': `users/u1/generated/${UP}/odd.mp4`,
  };
  const s = parseSession(upscaledPayload({ auxKeys: aux, hdKey: '', hd1080Key: '' }), CID, '');
  assert.deepEqual(s.items.map((i) => [i.variant, i.ext]), [['', 'mp4'], ['2160_hd', 'webm'], ['hd', 'mp4']]);
});
