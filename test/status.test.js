import { test } from 'node:test';
import assert from 'node:assert/strict';
import { describeJob, describeCrawl } from '../extension/lib/status.js';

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

const crawl = (status, extra = {}) => ({ status, pages: 3, queued: 10, saved: 7, withErrors: 0, skipped: 40, unreadable: 0, exhausted: false, message: '', indexStale: false, indexMessage: '', ...extra });

test('describeCrawl says what is happening and which buttons apply', () => {
  assert.deepEqual(describeCrawl(null), { text: '', tone: 'idle', canStart: true, canStop: false, canResume: false });
  assert.deepEqual(describeCrawl(crawl('running')), {
    text: 'Reading the gallery, page 3 · 7 saved · 40 already up to date · 3 in progress', tone: 'busy', canStart: false, canStop: true, canResume: false,
  });
  assert.equal(describeCrawl(crawl('running', { pages: 0, queued: 0, saved: 0, skipped: 0 })).text, 'Starting… · 0 saved · 0 already up to date');
  assert.equal(describeCrawl(crawl('running', { exhausted: true, withErrors: 1 }), 1).text,
    'Whole gallery listed, finishing downloads · 7 saved · 40 already up to date · 1 in progress · 1 with missing files (use "Retry failed files in archive") · 1 failed (listed below)');
  const waiting = describeCrawl(crawl('running', { message: 'Open grok.com' }));
  assert.equal(waiting.tone, 'warn');
  assert.match(waiting.text, / — Open grok\.com$/);
  assert.deepEqual(describeCrawl(crawl('stopped', { queued: 7 })), {
    text: 'Stopped at page 3 · 7 saved · 40 already up to date', tone: 'idle', canStart: true, canStop: false, canResume: true,
  });
  const err = describeCrawl(crawl('error', { queued: 7, message: 'boom' }));
  assert.deepEqual([err.tone, err.canResume, err.text.endsWith(' — boom')], ['error', true, true]);
  assert.deepEqual(describeCrawl(crawl('done', { queued: 7 })), {
    text: 'Whole gallery checked ✓ · 7 saved · 40 already up to date', tone: 'ok', canStart: true, canStop: false, canResume: false,
  });
});

test('describeCrawl does not call a run with problems a clean success, and shows the index being written', () => {
  const withProblems = describeCrawl(crawl('done', { queued: 7, unreadable: 2 }));
  assert.deepEqual([withProblems.tone, withProblems.text.endsWith('2 could not be read')], ['warn', true]);
  assert.equal(describeCrawl(crawl('done', { queued: 8, withErrors: 1 })).tone, 'warn');
  assert.match(describeCrawl(crawl('done', { queued: 7, indexStale: true })).text, / — Updating index\.csv…$/);
  assert.match(describeCrawl(crawl('stopped', { queued: 7, indexStale: true, indexMessage: 'Could not write index.csv.' })).text, / — Could not write index\.csv\.$/);
  assert.doesNotMatch(describeCrawl(crawl('running', { indexStale: true })).text, /index\.csv/);
});
