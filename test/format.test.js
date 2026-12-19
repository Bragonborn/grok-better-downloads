// The template, the document and what the extension really writes must describe the same fields.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fakeStorage } from './helpers/fake-storage.js';
import { FakeDirectoryHandle } from './helpers/fake-fs.js';
import { enqueueJob } from '../extension/lib/jobs.js';
import { processJob } from '../extension/lib/worker.js';
import { SCHEMA_VERSION, TOOL, PARSER_VERSION } from '../extension/lib/format.js';

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
const template = JSON.parse(read('../format/session.template.json'));
const doc = read('../format/README.md');
const CID = '019f0000-0000-7000-8000-00000000abcd';

async function savedSession() {
  const storage = fakeStorage();
  const root = new FakeDirectoryHandle('archive');
  await enqueueJob(storage, {
    conversationId: CID, rawText: read('./fixtures-synthetic/session-small.json'), sourceUrl: 'https://grok.com/imagine/post/x',
    fetchedAt: '2026-12-03T10:00:00.000Z', info: { title: 'Viking', starred: true, createTime: '2026-08-23T18:00:00.000Z', modifyTime: '2026-08-24T00:00:00.000Z' },
  }, 1);
  const fetchImpl = async () => new Response(new Uint8Array(4), { status: 200 });
  await processJob(CID, { storage, root, fetchImpl, sleep: async () => {}, now: () => 1_000_000, saverVersion: '9.9.9' });
  return JSON.parse([...root.dirs.values()][0].text('session.json'));
}

test('session.json has exactly the fields of the template (plus Grok\'s conversationId)', async () => {
  const session = await savedSession();
  assert.deepEqual(Object.keys(session).filter((k) => k !== 'conversationId').sort(), Object.keys(template).sort());
  for (const item of session.items) assert.deepEqual(Object.keys(item).sort(), Object.keys(template.items[0]).sort());
  assert.deepEqual(Object.keys(session.failedGenerations[0]).sort(), Object.keys(template.failedGenerations[0]).sort());
  assert.deepEqual(Object.keys(session.savedWith).sort(), Object.keys(template.savedWith).sort());
});

test('session.json says which tool and saver wrote it, and carries what Grok\'s list knew', async () => {
  const s = await savedSession();
  assert.deepEqual([s.schemaVersion, s.tool, s.sessionId, s.conversationId], [SCHEMA_VERSION, TOOL, CID, CID]);
  assert.deepEqual(s.savedWith, { name: 'grok-imagine-archiver', version: '9.9.9', parser: PARSER_VERSION });
  assert.deepEqual([s.title, s.starred, s.createTime, s.modifyTime], ['Viking', true, '2026-08-23T18:00:00.000Z', '2026-08-24T00:00:00.000Z']);
});

test('the template is at the current version and every field is explained in the document', () => {
  assert.equal(template.schemaVersion, SCHEMA_VERSION);
  assert.match(doc, new RegExp(`Currently \`${SCHEMA_VERSION}\``));
  for (const key of [...Object.keys(template), ...Object.keys(template.items[0])]) {
    assert.ok(doc.includes('`' + key + '`'), `format/README.md does not mention ${key}`);
  }
});

test('saving from a post page keeps the title and dates an earlier gallery run recorded', async () => {
  const storage = fakeStorage();
  const root = new FakeDirectoryHandle('archive');
  const raw = read('./fixtures-synthetic/session-small.json');
  const run = async (info) => {
    await enqueueJob(storage, { conversationId: CID, rawText: raw, sourceUrl: '', info }, 1);
    await processJob(CID, { storage, root, fetchImpl: async () => new Response(new Uint8Array(4), { status: 200 }), sleep: async () => {}, now: () => 1_000_000 });
    return JSON.parse([...root.dirs.values()][0].text('session.json'));
  };
  const first = await run(null);
  assert.deepEqual([first.title, first.starred, first.createTime, first.modifyTime], ['', null, '', '']);
  await run({ title: 'Viking', starred: false, createTime: 'c', modifyTime: 'm' });
  const third = await run(null);
  assert.deepEqual([third.title, third.starred, third.createTime, third.modifyTime], ['Viking', false, 'c', 'm']);
});

test('the format folder stands on its own: it links to nothing outside itself', () => {
  assert.doesNotMatch(doc, /\]\(\.\.\//, 'a relative link out of format/');
  assert.doesNotMatch(doc, /extension\/|grok-response\.json/);
});
