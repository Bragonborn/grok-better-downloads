import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fakeStorage } from './helpers/fake-storage.js';
import {
  ACTIVE_STATUSES, jobKey, isJobKey, enqueueJob, getJob, getJobData, updateJob, listJobs, nextRunnableJob, removeJob, clearCompleted,
} from '../extension/lib/jobs.js';

const req = (id, rawText) => ({ conversationId: id, rawText, sourceUrl: 'https://grok.com/imagine/post/x' });

test('enqueueJob creates a queued job and stores its data separately', async () => {
  const s = fakeStorage();
  const { job, created } = await enqueueJob(s, req('c1', '{"raw":1}'), 100);
  assert.equal(created, true);
  assert.deepEqual(job, { conversationId: 'c1', status: 'queued', done: 0, total: 0, errors: 0, message: '', folderName: '', source: '', updatedAt: 100 });
  assert.deepEqual(await getJob(s, 'c1'), job);
  assert.deepEqual(await getJobData(s, 'c1'), { rawText: '{"raw":1}', sourceUrl: 'https://grok.com/imagine/post/x', fetchedAt: null, info: null });
  assert.equal(jobKey('c1'), 'job:c1');
  assert.equal(isJobKey('job:c1'), true);
  assert.equal(isJobKey('jobdata:c1'), false);
});

test('enqueueJob does nothing while the same session is active (double click, second tab)', async () => {
  for (const status of ACTIVE_STATUSES) {
    const s = fakeStorage();
    await enqueueJob(s, req('c1', 'first'), 100);
    await updateJob(s, 'c1', { status, done: 1 }, 150);
    const { job, created } = await enqueueJob(s, req('c1', 'second'), 200);
    assert.equal(created, false, status);
    assert.equal(job.status, status);
    assert.equal((await getJobData(s, 'c1')).rawText, 'first');
  }
});

test('enqueueJob re-queues a finished session (Save again)', async () => {
  for (const status of ['saved', 'saved-with-errors', 'failed']) {
    const s = fakeStorage();
    await enqueueJob(s, req('c1', 'first'), 100);
    await updateJob(s, 'c1', { status, total: 7, errors: 2, message: 'x' }, 150);
    const { job, created } = await enqueueJob(s, req('c1', 'second'), 200);
    assert.equal(created, true);
    assert.equal(job.status, 'queued');
    assert.equal(job.total, 0);
    assert.equal(job.errors, 0);
    assert.equal((await getJobData(s, 'c1')).rawText, 'second');
  }
});

test('updateJob patches fields and bumps updatedAt; missing job gives null', async () => {
  const s = fakeStorage();
  await enqueueJob(s, req('c1', 'r'), 100);
  const j = await updateJob(s, 'c1', { status: 'running', done: 2 }, 300);
  assert.equal(j.status, 'running');
  assert.equal(j.done, 2);
  assert.equal(j.updatedAt, 300);
  assert.equal(await updateJob(s, 'nope', { status: 'running' }), null);
});

test('nextRunnableJob picks the oldest queued job and due paused jobs only', async () => {
  const s = fakeStorage();
  await enqueueJob(s, req('late', 'r'), 300);
  await enqueueJob(s, req('early', 'r'), 100);
  await enqueueJob(s, req('busy', 'r'), 50);
  await updateJob(s, 'busy', { status: 'running' }, 50);
  assert.equal((await nextRunnableJob(s, 1000)).conversationId, 'early');

  const p = fakeStorage();
  await enqueueJob(p, req('paused', 'r'), 10);
  await updateJob(p, 'paused', { status: 'paused', resumeAt: 500 }, 10);
  assert.equal(await nextRunnableJob(p, 499), null);
  assert.equal((await nextRunnableJob(p, 500)).conversationId, 'paused');
});

test('listJobs returns jobs newest first without loading job data', async () => {
  const s = fakeStorage();
  await enqueueJob(s, req('a', 'r'), 100);
  await enqueueJob(s, req('b', 'r'), 200);
  const gets = [];
  const origGet = s.get;
  s.get = async (keys) => { gets.push(keys); return origGet(keys); };
  assert.deepEqual((await listJobs(s)).map((j) => j.conversationId), ['b', 'a']);
  assert.ok(gets.every((k) => k != null && [].concat(k).every((x) => x.startsWith('job:'))));
});

test('removeJob deletes the job and its data', async () => {
  const s = fakeStorage();
  await enqueueJob(s, req('c1', 'r'), 100);
  await removeJob(s, 'c1');
  assert.equal(s.data.size, 0);
});

test('clearCompleted removes only fully saved sessions (and their data) and reports how many', async () => {
  const s = fakeStorage();
  const statuses = { done1: 'saved', done2: 'saved', errs: 'saved-with-errors', wait: 'queued', busy: 'running', bad: 'failed' };
  for (const [id, status] of Object.entries(statuses)) {
    await enqueueJob(s, req(id, 'r'), 100);
    await updateJob(s, id, { status }, 100);
  }
  assert.equal(await clearCompleted(s), 2);
  assert.deepEqual((await listJobs(s)).map((j) => j.conversationId).sort(), ['bad', 'busy', 'errs', 'wait']);
  assert.equal(await getJobData(s, 'done1'), null);
  assert.equal((await getJobData(s, 'errs')).rawText, 'r');
});

test('clearCompleted with nothing to clear removes nothing', async () => {
  const s = fakeStorage();
  await enqueueJob(s, req('wait', 'r'), 100);
  assert.equal(await clearCompleted(s), 0);
  assert.equal(s.data.size, 2);
});

test('enqueueJob records who queued the job and when the data was read', async () => {
  const s = fakeStorage();
  const { job } = await enqueueJob(s, { ...req('c1'), fetchedAt: '2026-12-03T10:00:00.000Z', source: 'crawl' }, 100);
  assert.equal(job.source, 'crawl');
  assert.equal((await getJobData(s, 'c1')).fetchedAt, '2026-12-03T10:00:00.000Z');
});
