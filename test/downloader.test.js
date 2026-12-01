import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FakeDirectoryHandle } from './helpers/fake-fs.js';
import { downloadItem, runPool, RateLimitError, RETRY_DELAYS_MS } from '../extension/lib/downloader.js';

const item = (extra = {}) => ({ mediaUrl: 'https://assets.grok.com/users/u/generated/v/generated_video.mp4', fileName: '0001_video_v.mp4', expectedBytes: 5, ...extra });

function scriptedFetch(script) {
  const calls = [];
  const fn = async (url, opts) => {
    calls.push({ url, opts });
    const step = script[Math.min(calls.length - 1, script.length - 1)];
    if (step instanceof Error) throw step;
    const headers = step.length != null ? { 'content-length': String(step.length) } : {};
    return new Response(step.status === 200 ? new Uint8Array(step.bytes ?? 5) : 'x', { status: step.status, headers });
  };
  fn.calls = calls;
  return fn;
}

function recordSleep() {
  const waits = [];
  const fn = async (ms) => { waits.push(ms); };
  fn.waits = waits;
  return fn;
}

test('saves the file with the user\'s cookies and reports its size', async () => {
  const dir = new FakeDirectoryHandle();
  const f = scriptedFetch([{ status: 200 }]);
  assert.deepEqual(await downloadItem(item(), dir, { fetchImpl: f, sleep: recordSleep() }), { status: 'saved', sizeBytes: 5, error: null });
  assert.equal(f.calls[0].opts.credentials, 'include');
  assert.equal(dir.files.get('0001_video_v.mp4').length, 5);
});

test('404 means unavailable, without retrying', async () => {
  const f = scriptedFetch([{ status: 404 }]);
  const out = await downloadItem(item(), new FakeDirectoryHandle(), { fetchImpl: f, sleep: recordSleep() });
  assert.deepEqual(out, { status: 'unavailable', sizeBytes: null, error: 'HTTP 404' });
  assert.equal(f.calls.length, 1);
});

test('retries server errors with 2s, 4s backoff and then succeeds', async () => {
  const sleep = recordSleep();
  const out = await downloadItem(item(), new FakeDirectoryHandle(), { fetchImpl: scriptedFetch([{ status: 500 }, { status: 500 }, { status: 200 }]), sleep });
  assert.equal(out.status, 'saved');
  assert.deepEqual(sleep.waits, [2000, 4000]);
});

test('gives up after 3 retries and leaves no file', async () => {
  const dir = new FakeDirectoryHandle();
  const sleep = recordSleep();
  const f = scriptedFetch([{ status: 500 }]);
  const out = await downloadItem(item(), dir, { fetchImpl: f, sleep });
  assert.deepEqual(out, { status: 'failed', sizeBytes: null, error: 'HTTP 500' });
  assert.equal(f.calls.length, 4);
  assert.deepEqual(sleep.waits, RETRY_DELAYS_MS);
  assert.equal(dir.files.has('0001_video_v.mp4'), false);
});

test('a 403 for an asset Grok no longer has is unavailable, without retrying', async () => {
  const f = scriptedFetch([{ status: 403 }]);
  const asked = [];
  const out = await downloadItem(item({ assetId: 'gone-1' }), new FakeDirectoryHandle(), {
    fetchImpl: f, sleep: recordSleep(), assetExists: async (id) => { asked.push(id); return false; },
  });
  assert.deepEqual(out, { status: 'unavailable', sizeBytes: null, error: 'Deleted on Grok' });
  assert.deepEqual(asked, ['gone-1']);
  assert.equal(f.calls.length, 1);
});

test('a 403 for an asset Grok still has is retried, then fails', async () => {
  const f = scriptedFetch([{ status: 403 }]);
  const out = await downloadItem(item({ assetId: 'still-1' }), new FakeDirectoryHandle(), {
    fetchImpl: f, sleep: recordSleep(), assetExists: async () => true,
  });
  assert.deepEqual(out, { status: 'failed', sizeBytes: null, error: 'HTTP 403' });
  assert.equal(f.calls.length, 4);
});

test('by default the asset check asks grok.com with the user\'s login', async () => {
  const calls = [];
  const fetchImpl = async (url, opts) => {
    calls.push({ url, opts });
    if (url === 'https://grok.com/rest/assets/gone-1') return new Response('{"code":5,"message":"Asset not found"}', { status: 404 });
    return new Response('x', { status: 403 });
  };
  const out = await downloadItem(item({ assetId: 'gone-1' }), new FakeDirectoryHandle(), { fetchImpl, sleep: recordSleep() });
  assert.equal(out.status, 'unavailable');
  assert.equal(calls[1].url, 'https://grok.com/rest/assets/gone-1');
  assert.equal(calls[1].opts.credentials, 'include');
});

test('retries network errors', async () => {
  const out = await downloadItem(item(), new FakeDirectoryHandle(), { fetchImpl: scriptedFetch([new TypeError('Failed to fetch'), { status: 200 }]), sleep: recordSleep() });
  assert.equal(out.status, 'saved');
});

test('429 and 503 throw RateLimitError at once', async () => {
  for (const status of [429, 503]) {
    const f = scriptedFetch([{ status }]);
    await assert.rejects(downloadItem(item(), new FakeDirectoryHandle(), { fetchImpl: f, sleep: recordSleep() }),
      (e) => e instanceof RateLimitError && e.status === status);
    assert.equal(f.calls.length, 1);
  }
});

test('keeps a complete file even when Grok\'s recorded size is wrong (old assets record a base64 data-URL length)', async () => {
  const dir = new FakeDirectoryHandle();
  const f = scriptedFetch([{ status: 200, bytes: 1113621, length: 1113621 }]);
  const out = await downloadItem(item({ expectedBytes: 1484850 }), dir, { fetchImpl: f, sleep: recordSleep() });
  assert.deepEqual(out, { status: 'saved', sizeBytes: 1113621, error: null });
  assert.equal(f.calls.length, 1);
  assert.equal(dir.files.get('0001_video_v.mp4').length, 1113621);
});

test('a download shorter than its Content-Length is retried, then fails and removes the file', async () => {
  const dir = new FakeDirectoryHandle();
  const out = await downloadItem(item({ expectedBytes: null }), dir, { fetchImpl: scriptedFetch([{ status: 200, bytes: 5, length: 9 }]), sleep: recordSleep() });
  assert.equal(out.status, 'failed');
  assert.match(out.error, /size 5 does not match Content-Length 9/);
  assert.equal(dir.files.has('0001_video_v.mp4'), false);
});

test('without an expected size any size is accepted', async () => {
  const out = await downloadItem(item({ expectedBytes: null }), new FakeDirectoryHandle(), { fetchImpl: scriptedFetch([{ status: 200, bytes: 3 }]), sleep: recordSleep() });
  assert.deepEqual(out, { status: 'saved', sizeBytes: 3, error: null });
});

test('disk errors stop immediately instead of retrying', async () => {
  const dir = new FakeDirectoryHandle();
  dir.failWrites.set('0001_video_v.mp4', Object.assign(new Error('disk full'), { name: 'QuotaExceededError' }));
  const f = scriptedFetch([{ status: 200 }]);
  await assert.rejects(downloadItem(item(), dir, { fetchImpl: f, sleep: recordSleep() }), (e) => e.name === 'QuotaExceededError');
  assert.equal(f.calls.length, 1);
});

test('runPool never runs more than the limit at once and processes everything', async () => {
  let active = 0;
  let peak = 0;
  const done = [];
  await runPool([1, 2, 3, 4, 5, 6, 7], 3, async (n) => {
    active++; peak = Math.max(peak, active);
    await new Promise((r) => setTimeout(r, 5));
    active--; done.push(n);
  });
  assert.equal(peak, 3);
  assert.deepEqual(done.sort((a, b) => a - b), [1, 2, 3, 4, 5, 6, 7]);
});

test('runPool stops starting new items after an error and rethrows it', async () => {
  const started = [];
  await assert.rejects(runPool([1, 2, 3, 4, 5, 6], 2, async (n) => {
    started.push(n);
    await new Promise((r) => setTimeout(r, 5));
    if (n === 1) throw new Error('boom');
  }), /boom/);
  assert.ok(started.length <= 3, 'started ' + started.join(','));
});
