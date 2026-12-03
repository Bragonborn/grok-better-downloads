import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeTabFetch, NoGrokTabError } from '../extension/lib/tab-fetch.js';

function fakeTabs(tabs, answer) {
  const sent = [];
  return {
    sent,
    async query(q) { assert.deepEqual(q, { url: 'https://grok.com/*' }); return tabs; },
    async sendMessage(id, msg) { sent.push([id, msg]); return answer(id, msg); },
  };
}

test('asks an open grok.com tab and returns a small Response', async () => {
  const tabs = fakeTabs([{ id: 7 }], () => ({ status: 200, text: '{"a":1}' }));
  const res = await makeTabFetch(tabs)('https://grok.com/rest/app-chat/conversations');
  assert.deepEqual([res.status, res.ok, await res.text()], [200, true, '{"a":1}']);
  assert.deepEqual(tabs.sent, [[7, { type: 'grok-fetch', url: 'https://grok.com/rest/app-chat/conversations' }]]);
});

test('passes HTTP errors through as a not-ok Response', async () => {
  const res = await makeTabFetch(fakeTabs([{ id: 1 }], () => ({ status: 429, text: '' })))('u');
  assert.deepEqual([res.status, res.ok], [429, false]);
});

test('skips sleeping tabs and tabs whose page script is gone', async () => {
  const tabs = fakeTabs([{ id: 1, discarded: true }, { id: 2 }, { id: 3 }], (id) => {
    if (id === 2) throw new Error('Receiving end does not exist');
    return { status: 200, text: 'ok' };
  });
  assert.equal(await (await makeTabFetch(tabs)('u')).text(), 'ok');
  assert.deepEqual(tabs.sent.map(([id]) => id), [2, 3]);
});

test('fails with NoGrokTabError when no tab answers, and with the page error when the request itself failed', async () => {
  await assert.rejects(makeTabFetch(fakeTabs([], () => null))('u'), NoGrokTabError);
  await assert.rejects(makeTabFetch(fakeTabs([{ id: 1 }], () => undefined))('u'), NoGrokTabError);
  await assert.rejects(makeTabFetch(fakeTabs([{ id: 1 }], () => ({ error: 'Failed to fetch' })))('u'), /Failed to fetch/);
});

test('a tab that does not answer in time is reported as that, not as a missing tab; another tab is still tried', async () => {
  const silent = () => new Promise(() => {});
  await assert.rejects(makeTabFetch(fakeTabs([{ id: 1 }], silent), { timeoutMs: 5 })('u'), (e) => !(e instanceof NoGrokTabError) && /did not answer in time/.test(e.message));
  const tabs = fakeTabs([{ id: 1 }, { id: 2 }], (id) => (id === 1 ? silent() : { status: 200, text: 'ok' }));
  assert.equal(await (await makeTabFetch(tabs, { timeoutMs: 5 })('u')).text(), 'ok');
});

test('leaves no timer running after an answer (a 60 s timer per request would pile up over a long run)', async () => {
  const before = process.getActiveResourcesInfo().filter((r) => r === 'Timeout').length;
  await makeTabFetch(fakeTabs([{ id: 7 }], () => ({ status: 200, text: '' })))('u');
  assert.equal(process.getActiveResourcesInfo().filter((r) => r === 'Timeout').length, before);
});

test('asks Chrome not to put the tab it uses to sleep, once per tab', async () => {
  const tabs = fakeTabs([{ id: 7 }], () => ({ status: 200, text: '' }));
  const updates = [];
  tabs.update = async (id, props) => { updates.push([id, props]); };
  const f = makeTabFetch(tabs);
  await f('u');
  await f('u');
  assert.deepEqual(updates, [[7, { autoDiscardable: false }]]);
  tabs.update = () => { throw new Error('not allowed'); };
  assert.equal((await makeTabFetch(tabs)('u')).status, 200, 'a refusal does not matter');
});
