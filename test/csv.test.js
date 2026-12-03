import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  INDEX_COLUMNS, csvEscape, formatSettings, formatCreated, indexRowsFor, serializeCsv, parseCsv, mergeIndex, rebuildIndexText,
} from '../extension/lib/csv.js';

const IMG1 = '11111111-1111-4111-8111-111111111111';
const VID1 = '22222222-2222-4222-8222-222222222222';
const record = {
  folderName: '2026-08-23_a-viking_0000abcd',
  conversationId: '019f0000-0000-7000-8000-00000000abcd',
  items: [
    { assetId: IMG1, fileName: '0001_image_11111111.jpg', kind: 'image', generation: 'text-to-image', sourceAssetIds: [],
      prompt: 'A Viking, "tall", 8K', settings: { aspectRatio: '5:2', resolutionName: '2mp', mode: 'quality' },
      createTime: '2026-08-23T18:24:00.380Z', status: 'saved' },
    { assetId: VID1, fileName: '0002_video_22222222.mp4', kind: 'video', generation: 'image-to-video',
      sourceAssetIds: [IMG1, 'zzzzzzzz-not-in-session'], prompt: 'Line one\nLine two',
      settings: { aspectRatio: '16:9', duration: 10, resolutionName: '720p', mode: 'custom', modelName: 'imagine-video-gen' },
      createTime: '2026-08-23T18:28:22.000Z', status: 'failed' },
  ],
};

test('INDEX_COLUMNS matches the spec exactly', () => {
  assert.deepEqual(INDEX_COLUMNS, ['session_folder', 'file', 'type', 'generation', 'source_file', 'prompt', 'settings', 'created', 'status', 'grok_link']);
});

test('csvEscape quotes only when needed and doubles quotes', () => {
  assert.equal(csvEscape('abc'), 'abc');
  assert.equal(csvEscape('a,b'), '"a,b"');
  assert.equal(csvEscape('say "hi"'), '"say ""hi"""');
  assert.equal(csvEscape('l1\nl2'), '"l1\nl2"');
  assert.equal(csvEscape(null), '');
  assert.equal(csvEscape(10), '10');
});

test('formatSettings and formatCreated', () => {
  assert.equal(formatSettings(record.items[1].settings), '16:9 · 10s · 720p · custom');
  assert.equal(formatSettings({}), '');
  assert.equal(formatCreated('2026-06-05T14:44:22.645Z'), '2026-06-05 14:44');
  assert.equal(formatCreated(''), '');
});

test('indexRowsFor resolves source files by asset id and builds the Grok link', () => {
  const rows = indexRowsFor(record);
  assert.deepEqual(rows[1], [
    '2026-08-23_a-viking_0000abcd', '0002_video_22222222.mp4', 'video', 'image-to-video',
    '0001_image_11111111.jpg; zzzzzzzz-not-in-session', 'Line one\nLine two', '16:9 · 10s · 720p · custom',
    '2026-08-23 18:28', 'failed',
    'https://grok.com/imagine/post/' + VID1 + '?conversation=019f0000-0000-7000-8000-00000000abcd',
  ]);
});

test('serializeCsv writes a BOM and CRLF line endings', () => {
  const text = serializeCsv([['a', 'b'], ['1', '2']]);
  assert.equal(text, '﻿a,b\r\n1,2\r\n');
});

test('parseCsv round-trips commas, quotes, newlines, emoji and accents', () => {
  const rows = [INDEX_COLUMNS, ['s', 'f.mp4', 'video', 'x', '', 'A "big", bold\r\nprompt 🔥 crème', '', '', 'saved', 'u']];
  assert.deepEqual(parseCsv(serializeCsv(rows)), rows);
});

test('mergeIndex into a missing or blank file writes the header then the rows', () => {
  const newRows = indexRowsFor(record);
  for (const existing of [null, '', '\r\n\r\n']) {
    assert.deepEqual(parseCsv(mergeIndex(existing, record.folderName, newRows)), [INDEX_COLUMNS, ...newRows]);
  }
});

test('mergeIndex replaces only the saved session\'s rows', () => {
  const other = ['2026-01-01_other_11111111', 'o.jpg', 'image', '', '', 'p', '', '', 'saved', 'u'];
  const stale = [record.folderName, 'old.mp4', 'video', '', '', 'old', '', '', 'saved', 'u'];
  const existing = serializeCsv([INDEX_COLUMNS, other, stale]);
  const merged = parseCsv(mergeIndex(existing, record.folderName, indexRowsFor(record)));
  assert.deepEqual(merged, [INDEX_COLUMNS, other, ...indexRowsFor(record)]);
});

test('mergeIndex keeps a column the user added by hand', () => {
  const header = [...INDEX_COLUMNS, 'notes'];
  const other = ['2026-01-01_other_11111111', 'o.jpg', 'image', '', '', 'p', '', '', 'saved', 'u', 'keep me'];
  const merged = parseCsv(mergeIndex(serializeCsv([header, other]), record.folderName, indexRowsFor(record)));
  assert.deepEqual(merged[0], header);
  assert.deepEqual(merged[1], other);
  assert.equal(merged[2][10], '');
  assert.equal(merged[2][1], '0001_image_11111111.jpg');
});

test('mergeIndex adds the header to a file that lost it and keeps its rows', () => {
  const other = ['2026-01-01_other_11111111', 'o.jpg', 'image', '', '', 'p', '', '', 'saved', 'u'];
  const merged = parseCsv(mergeIndex(serializeCsv([other]).replace(/^﻿/, ''), record.folderName, []));
  assert.deepEqual(merged, [INDEX_COLUMNS, other]);
});

test('an upscaled version gets its own row, labelled, and never becomes a source file name', () => {
  const rec = { ...record, items: [
    record.items[0],
    { ...record.items[1], sourceAssetIds: [IMG1] },
    { ...record.items[1], sourceAssetIds: [IMG1], variant: '1080_hd', fileName: '0002_video_22222222_1080_hd.mp4' },
    { assetId: 'v3', fileName: '0003_video_v3.mp4', kind: 'video', generation: 'image-to-video', sourceAssetIds: [VID1], prompt: '', settings: {}, createTime: '', status: 'saved' },
  ] };
  const rows = indexRowsFor(rec);
  assert.equal(rows[2][1], '0002_video_22222222_1080_hd.mp4');
  assert.equal(rows[2][6], '16:9 · 10s · 720p · custom · 1080 HD upscale');
  assert.equal(rows[1][6], '16:9 · 10s · 720p · custom');
  assert.equal(rows[3][4], '0002_video_22222222.mp4');
});

test('rebuildIndexText writes every row and keeps the columns of an existing file', () => {
  const rows = indexRowsFor(record);
  assert.deepEqual(parseCsv(rebuildIndexText(null, rows)), [INDEX_COLUMNS, ...rows.map((r) => r.map(String))]);
  const custom = serializeCsv([['session_folder', 'file', 'my notes', 'status'], ['old', 'old.jpg', 'keep?', 'saved']]);
  assert.deepEqual(parseCsv(rebuildIndexText(custom, rows)), [
    ['session_folder', 'file', 'my notes', 'status'],
    [record.folderName, '0001_image_11111111.jpg', '', 'saved'],
    [record.folderName, '0002_video_22222222.mp4', '', 'failed'],
  ]);
});
