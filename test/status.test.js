import { test } from 'node:test';
import assert from 'node:assert/strict';
import { describeJob } from '../extension/lib/status.js';

const job = (status, extra = {}) => ({ conversationId: 'c', status, done: 41, total: 263, errors: 0, message: '', ...extra });

test('describeJob covers every status', () => {
  assert.deepEqual(describeJob(null), { text: 'Save session', tone: 'idle', canRetry: false });
  assert.deepEqual(describeJob(job('queued')), { text: 'Queued · 263 items', tone: 'busy', canRetry: false });
  assert.deepEqual(describeJob(job('queued', { total: 0 })), { text: 'Queued', tone: 'busy', canRetry: false });
  assert.deepEqual(describeJob(job('running')), { text: 'Saving 41/263', tone: 'busy', canRetry: false });
  assert.deepEqual(describeJob(job('running', { total: 0 })), { text: 'Preparing…', tone: 'busy', canRetry: false });
  assert.deepEqual(describeJob(job('paused')), { text: 'Paused (Grok rate limit) · 41/263', tone: 'warn', canRetry: false });
  assert.deepEqual(describeJob(job('waiting-permission')), { text: 'Waiting for folder access — open the Archiver panel', tone: 'warn', canRetry: false });
  assert.deepEqual(describeJob(job('index-locked')), { text: 'Close index.csv, then Retry', tone: 'warn', canRetry: true });
  assert.deepEqual(describeJob(job('saved', { done: 263 })), { text: 'Saved ✓ 263 files · Save again', tone: 'ok', canRetry: false });
  assert.deepEqual(describeJob(job('saved-with-errors', { errors: 1 })), { text: 'Saved with 1 error · Retry', tone: 'warn', canRetry: true });
  assert.deepEqual(describeJob(job('saved-with-errors', { errors: 2 })), { text: 'Saved with 2 errors · Retry', tone: 'warn', canRetry: true });
  assert.deepEqual(describeJob(job('failed', { message: 'Grok format changed' })), { text: 'Failed: Grok format changed · Retry', tone: 'error', canRetry: true });
});

test('describeJob tolerates an unknown status', () => {
  assert.deepEqual(describeJob(job('weird')), { text: 'weird', tone: 'idle', canRetry: false });
});
