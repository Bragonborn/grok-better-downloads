import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parsePostUrl, resolveConversationId, fetchSession, NotLoggedInError, GrokHttpError } from '../extension/lib/grok-api.js';
import { GrokFormatError } from '../extension/lib/parse.js';

const POST = 'aaaa1111-0000-4000-8000-000000000001';
const NEW_ID = '019f0000-1111-7000-8000-00000000beef';
const OLD_ID = 'bbbb2222-0000-4000-8000-000000000002';
const SESSION_URL = `https://grok.com/rest/app-chat/conversations/${NEW_ID}/responses?conversationKind=CONVERSATION_KIND_IMAGINE`;

function fakeFetch(routes) {
  const calls = [];
  const fn = async (url, opts) => {
    calls.push({ url, opts });
    const r = routes[url];
    if (!r) return new Response('not found', { status: 404 });
    return new Response(typeof r.body === 'string' ? r.body : JSON.stringify(r.body), { status: r.status || 200 });
  };
  fn.calls = calls;
  return fn;
}

test('parsePostUrl reads the asset id and optional conversation param', () => {
  assert.deepEqual(parsePostUrl(`https://grok.com/imagine/post/${POST}?conversation=${NEW_ID}`), { assetId: POST, conversationId: NEW_ID });
  assert.deepEqual(parsePostUrl(`https://grok.com/imagine/post/${POST}`), { assetId: POST, conversationId: null });
  assert.deepEqual(parsePostUrl(`https://grok.com/imagine/post/${POST.toUpperCase()}`), { assetId: POST, conversationId: null });
});

test('parsePostUrl rejects other pages and other hosts', () => {
  assert.equal(parsePostUrl('https://grok.com/imagine'), null);
  assert.equal(parsePostUrl(`https://grok.com/chat/${POST}`), null);
  assert.equal(parsePostUrl(`https://evil.example/imagine/post/${POST}`), null);
  assert.equal(parsePostUrl('not a url'), null);
});

test('resolveConversationId uses the URL param without any request', async () => {
  const f = fakeFetch({});
  assert.equal(await resolveConversationId({ assetId: POST, conversationId: NEW_ID }, f), NEW_ID);
  assert.equal(f.calls.length, 0);
});

test('resolveConversationId looks up the asset with the user\'s login', async () => {
  const f = fakeFetch({ [`https://grok.com/rest/assets/${POST}`]: { body: { assetId: POST, sourceConversationId: OLD_ID } } });
  assert.equal(await resolveConversationId({ assetId: POST, conversationId: null }, f), OLD_ID);
  assert.equal(f.calls[0].opts.credentials, 'include');
});

test('resolveConversationId fails clearly when the asset has no session', async () => {
  const f = fakeFetch({ [`https://grok.com/rest/assets/${POST}`]: { body: { assetId: POST } } });
  await assert.rejects(resolveConversationId({ assetId: POST, conversationId: null }, f), GrokFormatError);
});

test('fetchSession returns parsed payload and raw text', async () => {
  const body = { responses: [], inflightResponses: [] };
  const f = fakeFetch({ [SESSION_URL]: { body } });
  const out = await fetchSession(NEW_ID, f);
  assert.deepEqual(out.payload, body);
  assert.equal(out.rawText, JSON.stringify(body));
  assert.equal(f.calls[0].opts.credentials, 'include');
});

test('401 and 403 mean not logged in', async () => {
  for (const status of [401, 403]) {
    await assert.rejects(fetchSession(NEW_ID, fakeFetch({ [SESSION_URL]: { status, body: '{}' } })), NotLoggedInError);
  }
});

test('an HTML page with status 200 (login or Cloudflare challenge) means not logged in', async () => {
  const f = fakeFetch({ [SESSION_URL]: { body: '<!doctype html><title>Just a moment...</title>' } });
  await assert.rejects(fetchSession(NEW_ID, f), NotLoggedInError);
});

test('other HTTP errors carry the status', async () => {
  await assert.rejects(fetchSession(NEW_ID, fakeFetch({ [SESSION_URL]: { status: 500, body: 'oops' } })),
    (e) => e instanceof GrokHttpError && e.status === 500);
});
