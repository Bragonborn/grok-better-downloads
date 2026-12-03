import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeTabFetch, fetchInPage, NoGrokTabError } from '../extension/lib/tab-fetch.js';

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

// ---- getting a tab by itself ----

// tabs whose page script is dead until `revive` is called for them (as after an extension update).
function deadTabs(ids, { discarded = [] } = {}) {
  const alive = new Set();
  const t = fakeTabs(ids.map((id) => ({ id, discarded: discarded.includes(id) })), (id) => {
    if (!alive.has(id)) throw new Error('Receiving end does not exist');
    return { status: 200, text: `from ${id}` };
  });
  t.created = [];
  t.create = async (props) => { t.created.push(props); };
  t.revive = (id) => alive.add(id);
  return t;
}
const noWait = { settleMs: 0, wait: async () => {} };

test('a tab without a working page script is read directly, without the user reloading it', async () => {
  const tabs = deadTabs([5]);
  const ran = [];
  const scripting = { executeScript: async (what) => { ran.push(what); return what.func ? [{ result: { status: 200, text: 'direct 5' } }] : []; } };
  const f = makeTabFetch(tabs, { scripting, ...noWait });
  const res = await f('u');
  assert.deepEqual([res.status, res.ok, await res.text()], [200, true, 'direct 5']);
  assert.deepEqual(ran[0], { target: { tabId: 5 }, func: fetchInPage, args: ['u'] });
  assert.deepEqual(ran[1], { target: { tabId: 5 }, files: ['content/loader.js'] }, 'also puts the Save button back');
  assert.deepEqual(tabs.created, [], 'no new tab needed');

  assert.equal(await (await f('u2')).text(), 'direct 5', 'keeps working this way for the whole run');
  assert.equal(ran.filter((w) => w.files).length, 1, 'the page script is put back once, not on every request');
});

test('a request that fails inside the tab is reported as that failure', async () => {
  const scripting = { executeScript: async () => [{ result: { error: 'Failed to fetch' } }] };
  await assert.rejects(makeTabFetch(deadTabs([5]), { scripting, ...noWait })('u'), (e) => !(e instanceof NoGrokTabError) && /Failed to fetch/.test(e.message));
});

test('the function sent into the tab returns status and text, or the error, and never throws', async () => {
  const real = globalThis.fetch;
  try {
    globalThis.fetch = async (url, init) => ({ status: 200, text: async () => `${url} ${init.credentials}` });
    assert.deepEqual(await fetchInPage('/x'), { status: 200, text: '/x include' });
    globalThis.fetch = async () => { throw new TypeError('Failed to fetch'); };
    assert.deepEqual(await fetchInPage('/x'), { error: 'Failed to fetch' });
  } finally { globalThis.fetch = real; }
});

test('when no grok.com tab is open it opens one in the background and says so', async () => {
  const tabs = deadTabs([]);
  const f = makeTabFetch(tabs, { scripting: { executeScript: async () => {} }, ...noWait });
  await assert.rejects(f('u'), (e) => e instanceof NoGrokTabError && /Opening grok\.com in a background tab/.test(e.message));
  assert.deepEqual(tabs.created, [{ url: 'https://grok.com/imagine', active: false }]);
});

test('when a tab cannot be revived it opens a new one instead of reloading the user\'s tab', async () => {
  const tabs = deadTabs([5]);
  tabs.reload = () => { throw new Error('must not reload a tab the user has open'); };
  const scripting = { executeScript: async () => { throw new Error('Cannot access contents of the page'); } };
  await assert.rejects(makeTabFetch(tabs, { scripting, ...noWait })('u'), /Opening grok\.com in a background tab/);
  assert.equal(tabs.created.length, 1);
});

test('a sleeping tab is not woken; a new one is opened', async () => {
  const tabs = deadTabs([5], { discarded: [5] });
  let injected = 0;
  await assert.rejects(makeTabFetch(tabs, { scripting: { executeScript: async () => { injected++; } }, ...noWait })('u'), /Opening grok\.com/);
  assert.deepEqual([injected, tabs.created.length], [0, 1]);
});

test('it does not keep opening tabs: one per minute, two at most, then it asks the user', async () => {
  const tabs = deadTabs([]);
  let clock = 0;
  const f = makeTabFetch(tabs, { scripting: null, now: () => clock, ...noWait });
  await assert.rejects(f('u'), /Opening grok\.com/);
  clock += 3000;
  await assert.rejects(f('u'), /Waiting for the grok\.com tab to load/);
  assert.equal(tabs.created.length, 1);
  clock += 60000;
  await assert.rejects(f('u'), /Opening grok\.com/);
  clock += 60000;
  await assert.rejects(f('u'), /Could not reach grok\.com through any tab/);
  clock += 600000;
  await assert.rejects(f('u'), NoGrokTabError);
  assert.equal(tabs.created.length, 2);
});

test('the tab it opened is used once it has loaded', async () => {
  const tabs = deadTabs([]);
  let list = [];
  tabs.query = async () => list;
  const f = makeTabFetch(tabs, { ...noWait });
  await assert.rejects(f('u'), /Opening grok\.com/);
  list = [{ id: 9 }];
  tabs.revive(9); // loaded: Chrome put the page script in
  assert.equal(await (await f('u')).text(), 'from 9');
});
