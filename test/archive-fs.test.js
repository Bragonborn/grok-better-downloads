import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FakeDirectoryHandle } from './helpers/fake-fs.js';
import {
  permissionState, findSessionFolder, getOrCreateSessionFolder, fileSize, readText, writeText, writeStream,
} from '../extension/lib/archive-fs.js';

const streamOf = (...chunks) => new ReadableStream({
  start(c) { for (const ch of chunks) c.enqueue(new Uint8Array(ch)); c.close(); },
});

test('findSessionFolder finds a folder by suffix even after the user renamed it', async () => {
  const root = new FakeDirectoryHandle();
  await root.getDirectoryHandle('my favourite vikings_0000beef', { create: true });
  await root.getDirectoryHandle('2026-01-01_other_11111111', { create: true });
  await root.getFileHandle('notes_0000beef', { create: true }); // a file, not a folder
  assert.equal((await findSessionFolder(root, '0000beef')).name, 'my favourite vikings_0000beef');
  assert.equal(await findSessionFolder(root, 'deadbeef'), null);
});

test('getOrCreateSessionFolder reuses a match or creates the named folder', async () => {
  const root = new FakeDirectoryHandle();
  const created = await getOrCreateSessionFolder(root, '2026-08-23_a-viking_0000abcd', '0000abcd');
  assert.equal(created.name, '2026-08-23_a-viking_0000abcd');
  const again = await getOrCreateSessionFolder(root, '2026-08-23_different-slug_0000abcd', '0000abcd');
  assert.equal(again, created);
  assert.equal(root.dirs.size, 1);
});

test('fileSize is null for a missing file and the byte count otherwise', async () => {
  const dir = new FakeDirectoryHandle();
  assert.equal(await fileSize(dir, 'x.mp4'), null);
  await writeText(dir, 'x.mp4', 'abcd');
  assert.equal(await fileSize(dir, 'x.mp4'), 4);
});

test('writeText and readText round-trip; readText of a missing file is null', async () => {
  const dir = new FakeDirectoryHandle();
  assert.equal(await readText(dir, 'session.json'), null);
  await writeText(dir, 'session.json', '{"a":"é"}');
  assert.equal(await readText(dir, 'session.json'), '{"a":"é"}');
});

test('writeStream writes every chunk and returns the size', async () => {
  const dir = new FakeDirectoryHandle();
  assert.equal(await writeStream(dir, 'v.mp4', streamOf([1, 2, 3], [4, 5])), 5);
  assert.deepEqual([...dir.files.get('v.mp4')], [1, 2, 3, 4, 5]);
});

test('writeStream leaves no file behind when the download breaks', async () => {
  const dir = new FakeDirectoryHandle();
  const broken = new ReadableStream({ start(c) { c.enqueue(new Uint8Array([1, 2])); c.error(new TypeError('network')); } });
  await assert.rejects(writeStream(dir, 'v.mp4', broken), /network/);
  assert.equal(dir.files.has('v.mp4'), false);
});

test('writeText surfaces a locked file error', async () => {
  const dir = new FakeDirectoryHandle();
  const locked = Object.assign(new Error('locked'), { name: 'NoModificationAllowedError' });
  dir.failWrites.set('index.csv', locked);
  await assert.rejects(writeText(dir, 'index.csv', 'x'), (e) => e.name === 'NoModificationAllowedError');
});

test('permissionState only prompts when asked to', async () => {
  const dir = new FakeDirectoryHandle();
  assert.equal(await permissionState(dir), 'granted');
  dir.permission = 'prompt';
  assert.equal(await permissionState(dir), 'prompt');
  dir.grantOnRequest = true;
  assert.equal(await permissionState(dir, true), 'granted');
});
