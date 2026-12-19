// Job store on chrome.storage.local: small `job:<id>` records plus one large `jobdata:<id>` per job.

export const ACTIVE_STATUSES = new Set(['queued', 'running', 'paused', 'waiting-permission', 'index-locked']);

export const jobKey = (id) => 'job:' + id;
const dataKey = (id) => 'jobdata:' + id;
export const isJobKey = (key) => key.startsWith('job:');

export async function getJob(storage, id) {
  const r = await storage.get(jobKey(id));
  return r[jobKey(id)] || null;
}

export async function getJobData(storage, id) {
  const r = await storage.get(dataKey(id));
  return r[dataKey(id)] || null;
}

// fetchedAt: ISO time the data was read from Grok. source: 'crawl' for jobs queued by "Save all sessions".
// info: what Grok's session list says about the session ({ title, starred, createTime, modifyTime }), when known.
export async function enqueueJob(storage, { conversationId, rawText, sourceUrl, fetchedAt = null, source = '', info = null, fromDisk = false }, now = Date.now()) {
  const existing = await getJob(storage, conversationId);
  if (existing && ACTIVE_STATUSES.has(existing.status)) return { job: existing, created: false };
  const job = { conversationId, status: 'queued', done: 0, total: 0, errors: 0, message: '', folderName: '', source, updatedAt: now };
  if (fromDisk) job.fromDisk = true; // re-read from grok-response.json: nothing to download, quick
  await storage.set({ [dataKey(conversationId)]: { rawText, sourceUrl, fetchedAt, info }, [jobKey(conversationId)]: job });
  return { job, created: true };
}

export async function updateJob(storage, id, patch, now = Date.now()) {
  const job = await getJob(storage, id);
  if (!job) return null;
  const next = { ...job, ...patch, updatedAt: now };
  await storage.set({ [jobKey(id)]: next });
  return next;
}

export async function listJobs(storage) {
  const keys = (await storage.getKeys()).filter(isJobKey);
  if (keys.length === 0) return [];
  const all = await storage.get(keys);
  return Object.values(all).sort((a, b) => b.updatedAt - a.updatedAt);
}

export async function nextRunnableJob(storage, now = Date.now()) {
  const runnable = (await listJobs(storage)).filter(
    (j) => j.status === 'queued' || (j.status === 'paused' && (j.resumeAt || 0) <= now),
  );
  return runnable.sort((a, b) => a.updatedAt - b.updatedAt)[0] || null;
}

export async function removeJob(storage, id) {
  await storage.remove([jobKey(id), dataKey(id)]);
}

// Drops fully saved sessions from the list; their files stay on disk.
export async function clearCompleted(storage) {
  const done = (await listJobs(storage)).filter((j) => j.status === 'saved').map((j) => j.conversationId);
  if (done.length) await storage.remove(done.flatMap((id) => [jobKey(id), dataKey(id)]));
  return done.length;
}
