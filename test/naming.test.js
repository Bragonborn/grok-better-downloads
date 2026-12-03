import { test } from 'node:test';
import assert from 'node:assert/strict';
import { slugify, sessionSuffix, folderNameFor, fileNameFor, assignSequence } from '../extension/lib/naming.js';

const it = (assetId, extra = {}) => ({ assetId, kind: 'video', ext: 'mp4', available: true, prompt: '', createTime: '', ...extra });

test('slugify keeps the first five words, lower-case, hyphenated', () => {
  assert.equal(slugify('A cinematic full-body portrait of a Viking warlord'), 'a-cinematic-full-body-portrait');
});

test('slugify strips accents', () => {
  assert.equal(slugify('Crème brûlée à la mode'), 'creme-brulee-a-la-mode');
});

test('slugify falls back to "session" for empty, emoji-only or non-Latin text', () => {
  assert.equal(slugify(''), 'session');
  assert.equal(slugify(null), 'session');
  assert.equal(slugify('🔥🔥 ✨'), 'session');
  assert.equal(slugify('日本語のプロンプト'), 'session');
});

test('slugify never exceeds 40 characters', () => {
  const w = 'supercalifragilisticexpialidocious';
  assert.equal(slugify(w + ' ' + w), w);
  assert.equal(slugify('x'.repeat(60)).length, 40);
});

test('sessionSuffix is the last 8 characters of the id', () => {
  assert.equal(sessionSuffix('019f0000-1111-7000-8000-00000000beef'), '0000beef');
});

test('folderNameFor uses start date, first prompt and suffix', () => {
  const parsed = {
    conversationId: '019f0000-0000-7000-8000-00000000abcd',
    startTime: '2026-08-23T18:27:36.000Z',
    items: [it('a', { prompt: '' }), it('b', { prompt: 'A cinematic full-body portrait of a Viking' })],
  };
  const name = folderNameFor(parsed);
  assert.equal(name, '2026-08-23_a-cinematic-full-body-portrait_0000abcd');
  assert.match(name, /^\d{4}-\d{2}-\d{2}_[a-z0-9-]+_[0-9a-f]{8}$/);
});

test('folderNameFor falls back to "session" when no item has a prompt', () => {
  const parsed = { conversationId: 'abcdefgh-0000-4000-8000-000012345678', startTime: '2026-06-05T14:44:22.645Z', items: [it('a')] };
  assert.equal(folderNameFor(parsed), '2026-06-05_session_12345678');
});

test('fileNameFor pads to 4 digits and uses the first 8 chars of the asset id', () => {
  assert.equal(fileNameFor(1, 'image', '11111111-1111-4111-8111-111111111111', 'jpg'), '0001_image_11111111.jpg');
  assert.equal(fileNameFor(263, 'video', 'cccc3333-0000-4000-8000-000000000003', 'mp4'), '0263_video_cccc3333.mp4');
});

test('assignSequence numbers a fresh session in order and marks unavailable items', () => {
  const out = assignSequence([it('aaaaaaaa-1'), it('bbbbbbbb-2', { available: false })], null);
  assert.deepEqual(out.map((i) => [i.seq, i.fileName, i.status]), [
    [1, '0001_video_aaaaaaaa.mp4', 'pending'],
    [2, '0002_video_bbbbbbbb.mp4', 'unavailable'],
  ]);
});

test('assignSequence keeps known numbers and appends new assets after the highest', () => {
  const previous = [
    { ...it('aaaaaaaa-1'), seq: 1, fileName: '0001_video_aaaaaaaa.mp4', status: 'saved', sizeBytes: 10, error: null },
    { ...it('cccccccc-3'), seq: 2, fileName: '0002_video_cccccccc.mp4', status: 'saved', sizeBytes: 30, error: null },
  ];
  const out = assignSequence([it('aaaaaaaa-1'), it('newnewne-9'), it('cccccccc-3')], previous);
  assert.deepEqual(out.map((i) => [i.assetId, i.seq, i.fileName, i.sizeBytes]), [
    ['aaaaaaaa-1', 1, '0001_video_aaaaaaaa.mp4', 10],
    ['cccccccc-3', 2, '0002_video_cccccccc.mp4', 30],
    ['newnewne-9', 3, '0003_video_newnewne.mp4', null],
  ]);
});

test('assignSequence keeps items that disappeared from Grok (their files are still on disk)', () => {
  const previous = [{ ...it('gonegone-1'), seq: 1, fileName: '0001_video_gonegone.mp4', status: 'saved', sizeBytes: 5, error: null }];
  const out = assignSequence([it('aaaaaaaa-2')], previous);
  assert.deepEqual(out.map((i) => [i.assetId, i.seq, i.status]), [['gonegone-1', 1, 'saved'], ['aaaaaaaa-2', 2, 'pending']]);
});

test('fileNameFor appends the variant name for upscaled versions', () => {
  assert.equal(fileNameFor(2, 'video', '22222222-2222-4222-8222-222222222222', 'mp4', '1080_hd'), '0002_video_22222222_1080_hd.mp4');
});

test('assignSequence gives upscaled versions the number of their original', () => {
  const out = assignSequence([it('aaaaaaaa-1'), it('bbbbbbbb-2'), it('bbbbbbbb-2', { variant: 'hd' }), it('bbbbbbbb-2', { variant: '1080_hd' }), it('cccccccc-3')], null);
  assert.deepEqual(out.map((i) => i.fileName), [
    '0001_video_aaaaaaaa.mp4', '0002_video_bbbbbbbb.mp4', '0002_video_bbbbbbbb_1080_hd.mp4', '0002_video_bbbbbbbb_hd.mp4', '0003_video_cccccccc.mp4',
  ]);
});

test('assignSequence adds a later upscale next to the already saved original without renumbering', () => {
  const previous = [
    { ...it('aaaaaaaa-1'), seq: 1, fileName: '0001_video_aaaaaaaa.mp4', status: 'saved', sizeBytes: 10, error: null },
    { ...it('cccccccc-3'), seq: 2, fileName: '0002_video_cccccccc.mp4', status: 'saved', sizeBytes: 30, error: null },
  ];
  const out = assignSequence([it('aaaaaaaa-1'), it('aaaaaaaa-1', { variant: 'hd' }), it('cccccccc-3')], previous);
  assert.deepEqual(out.map((i) => [i.seq, i.fileName, i.sizeBytes]), [
    [1, '0001_video_aaaaaaaa.mp4', 10], [1, '0001_video_aaaaaaaa_hd.mp4', null], [2, '0002_video_cccccccc.mp4', 30],
  ]);
});
