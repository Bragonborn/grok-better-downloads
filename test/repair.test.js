import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FakeDirectoryHandle } from './helpers/fake-fs.js';
import { sessionsToRetry } from '../extension/lib/repair.js';

async function addSession(root, name, { statuses, conversationId = 'c-' + name, raw = '{"responses":[]}', session = true, response = true }) {
  const dir = await root.getDirectoryHandle(name, { create: true });
  const enc = (s) => new TextEncoder().encode(s);
  if (session) {
    const items = statuses.map((status, n) => ({ seq: n + 1, status }));
    dir.files.set('session.json', enc(JSON.stringify({ conversationId, sourceUrl: 'https://grok.com/imagine/post/' + name, items })));
  }
  if (response) dir.files.set('grok-response.json', enc(raw));
  return dir;
}

test('finds archived sessions with failed or unfinished files, with the saved Grok data', async () => {
  const root = new FakeDirectoryHandle();
  await addSession(root, 'a_failed', { statuses: ['saved', 'failed'], raw: '{"responses":[1]}' });
  await addSession(root, 'b_pending', { statuses: ['saved', 'pending'] });
  await addSession(root, 'c_ok', { statuses: ['saved', 'unavailable'] });
  const found = await sessionsToRetry(root);
  assert.deepEqual(found.map((s) => s.conversationId).sort(), ['c-a_failed', 'c-b_pending']);
  const a = found.find((s) => s.conversationId === 'c-a_failed');
  assert.equal(a.rawText, '{"responses":[1]}');
  assert.equal(a.sourceUrl, 'https://grok.com/imagine/post/a_failed');
});

test('ignores _debug, loose files, folders without session.json or grok-response.json, and broken JSON', async () => {
  const root = new FakeDirectoryHandle();
  await addSession(root, '_debug', { statuses: ['failed'] });
  await addSession(root, 'no_session', { statuses: ['failed'], session: false });
  await addSession(root, 'no_response', { statuses: ['failed'], response: false });
  const broken = await root.getDirectoryHandle('broken', { create: true });
  broken.files.set('session.json', new TextEncoder().encode('{not json'));
  broken.files.set('grok-response.json', new TextEncoder().encode('{}'));
  root.files.set('index.csv', new TextEncoder().encode('x'));
  assert.deepEqual(await sessionsToRetry(root), []);
});
