// Side panel: folder setup, queue display, and the single worker loop.
import { loadRootHandle, saveRootHandle, permissionState } from '../lib/archive-fs.js';
import { listJobs, nextRunnableJob, updateJob, removeJob, isJobKey, enqueueJob, clearCompleted } from '../lib/jobs.js';
import { sessionsToRetry } from '../lib/repair.js';
import { describeJob, describeCrawl } from '../lib/status.js';
import { CRAWL_KEY, getCrawl, startCrawl, stopCrawl, resumeCrawl, crawlTick, makeArchiveLookup } from '../lib/crawl.js';
import { makeTabFetch } from '../lib/tab-fetch.js';
import { makeSleep } from '../lib/steady-timer.js';
import { rebuildIndex } from '../lib/index-file.js';
import { processJob } from '../lib/worker.js';

const storage = chrome.storage.local;
const $ = (id) => document.getElementById(id);
let root = null;
let queueStopped = null;
let folderReady = false;
const sleep = makeSleep('timer-worker.js'); // keeps time while the panel is hidden

function showBanner(text) {
  $('banner').textContent = text;
  $('banner').hidden = false;
}

function hideBanner() {
  $('banner').hidden = true;
}

async function refreshFolder() {
  root = await loadRootHandle();
  const state = root ? await permissionState(root) : null;
  $('folder-status').textContent = !root
    ? 'No archive folder chosen yet.'
    : state === 'granted' ? `Saving to: ${root.name}` : `Access to "${root.name}" needs to be allowed again.`;
  $('choose-folder').textContent = root ? 'Change folder' : 'Choose archive folder';
  $('allow-folder').hidden = !root || state === 'granted';
  $('retry-archive').hidden = state !== 'granted';
  folderReady = state === 'granted';
  renderCrawl();
  return folderReady;
}

$('clear-completed').onclick = async () => {
  await clearCompleted(storage);
  render();
};

$('retry-archive').onclick = async () => {
  if (!root || (await permissionState(root)) !== 'granted') return;
  $('retry-archive').disabled = true;
  $('retry-result').textContent = 'Checking the archive…';
  let queued = 0;
  for (const session of await sessionsToRetry(root)) {
    if ((await enqueueJob(storage, session)).created) queued++;
  }
  $('retry-result').textContent = queued
    ? `Queued ${queued} session${queued === 1 ? '' : 's'} with missing files.`
    : 'Nothing to retry: every archived file is saved or already queued.';
  $('retry-archive').disabled = false;
  wake();
};

async function setWaiting(fromStatus, toStatus, message) {
  for (const j of await listJobs(storage)) {
    if (j.status === fromStatus) await updateJob(storage, j.conversationId, { status: toStatus, message });
  }
}

$('choose-folder').onclick = async () => {
  try {
    const handle = await window.showDirectoryPicker({ id: 'grok-archive', mode: 'readwrite' });
    await saveRootHandle(handle);
    archiveLookup = null;
    await refreshFolder();
    await setWaiting('waiting-permission', 'queued', '');
    wake();
  } catch (e) {
    if (e.name === 'AbortError') return;
    $('open-tab').hidden = false;
    showBanner(`The folder picker did not open here (${e.message}). Use "Open setup in a tab".`);
  }
};

$('allow-folder').onclick = async () => {
  if (root && (await permissionState(root, true)) === 'granted') {
    await refreshFolder();
    await setWaiting('waiting-permission', 'queued', '');
    wake();
  }
};

function button(label, onClick) {
  const b = document.createElement('button');
  b.type = 'button';
  b.textContent = label;
  b.onclick = onClick;
  return b;
}

let renderSeq = 0;
async function render() {
  const mine = ++renderSeq;
  const jobs = await listJobs(storage);
  if (mine !== renderSeq) return; // a newer render is on its way; do not draw an older list over it
  $('empty').hidden = jobs.length > 0;
  $('clear-completed').hidden = !jobs.some((j) => j.status === 'saved');
  const list = $('jobs');
  list.replaceChildren();
  for (const job of jobs) {
    const d = describeJob(job);
    const li = document.createElement('li');
    li.className = 'job tone-' + d.tone;
    const name = document.createElement('div');
    name.className = 'name';
    name.textContent = job.folderName || job.conversationId;
    const status = document.createElement('div');
    status.textContent = d.text;
    li.append(name, status);
    if (job.total) {
      const bar = document.createElement('progress');
      bar.max = job.total;
      bar.value = job.done;
      li.append(bar);
    }
    if (job.message && job.status !== 'failed') {
      const m = document.createElement('div');
      m.className = 'message';
      m.textContent = job.message;
      li.append(m);
    }
    const actions = document.createElement('div');
    actions.className = 'actions';
    if (d.canRetry) {
      actions.append(button('Retry', async () => {
        queueStopped = null;
        hideBanner();
        await updateJob(storage, job.conversationId, { status: 'queued', fatal: false, message: '' });
        wake();
      }));
    }
    if (job.status !== 'running') {
      actions.append(button('Remove from list', () => removeJob(storage, job.conversationId)));
    }
    li.append(actions);
    list.append(li);
  }
}

let wakeUp = null;
function wake() {
  if (wakeUp) wakeUp();
}
function nap(ms) {
  return new Promise((resolve) => {
    wakeUp = () => { wakeUp = null; resolve(); };
    sleep(ms).then(() => wakeUp && wakeUp());
  });
}

async function workerLoop() {
  // One worker per profile: a second panel (another window) waits here until the first closes.
  await navigator.locks.request('grok-archiver-worker', async () => {
    await setWaiting('running', 'queued', ''); // left behind by a closed panel or a Chrome restart
    for (;;) {
      if (queueStopped) { await nap(5000); continue; }
      if (!(await refreshFolder())) {
        await setWaiting('queued', 'waiting-permission', 'Choose or allow the archive folder in the Archiver panel');
        await nap(5000);
        continue;
      }
      const job = await nextRunnableJob(storage);
      if (!job) { await nap(5000); continue; }
      const result = await processJob(job.conversationId, { storage, root, sleep, saverVersion: chrome.runtime.getManifest().version });
      if (result && result.fatal) {
        queueStopped = result.message;
        showBanner(`Queue stopped: ${result.message}. Fix the problem, then click Retry on that session.`);
      }
    }
  });
}

// ---- Whole gallery ("Save all sessions") ----

const CRAWL_INTRO = $('crawl-status').textContent;
const tabFetch = makeTabFetch(chrome.tabs, { scripting: chrome.scripting });
let archiveLookup = null; // { runId, isArchived, handled }: the folder list is read once per crawl

async function renderCrawl() {
  const crawl = await getCrawl(storage);
  const failed = crawl ? (await listJobs(storage)).filter((j) => j.source === 'crawl' && j.status === 'failed').length : 0;
  const d = describeCrawl(crawl, failed);
  renderUnreadable(crawl ? crawl.unreadableList || [] : []);
  $('crawl-status').textContent = d.text || CRAWL_INTRO;
  $('crawl-status').className = 'crawl-status tone-' + d.tone;
  $('crawl-start').hidden = !d.canStart;
  $('crawl-start').disabled = !folderReady;
  $('crawl-start').textContent = d.canResume ? 'Start over' : crawl ? 'Check whole gallery again' : 'Save all sessions';
  $('crawl-resume').hidden = !d.canResume;
  $('crawl-stop').hidden = !d.canStop;
  $('crawl-recheck').disabled = !d.canStart;
}

let unreadableShown = -1;
function renderUnreadable(list) {
  $('crawl-unreadable').hidden = list.length === 0;
  if (list.length === unreadableShown) return;
  unreadableShown = list.length;
  $('crawl-unreadable-count').textContent = `${list.length} session${list.length === 1 ? '' : 's'} could not be read`;
  $('crawl-unreadable-list').replaceChildren(...list.map(({ conversationId, reason }) => {
    const li = document.createElement('li');
    li.textContent = `${conversationId}: ${reason}`;
    return li;
  }));
}

$('crawl-start').onclick = async () => {
  archiveLookup = null;
  await startCrawl(storage, { recheck: $('crawl-recheck').checked });
};
$('crawl-resume').onclick = () => resumeCrawl(storage);
$('crawl-stop').onclick = () => stopCrawl(storage);

async function crawlLoop() {
  // Like the worker: one crawl per profile.
  await navigator.locks.request('grok-archiver-crawl', async () => {
    for (;;) {
      let wait = 3000;
      try {
        const crawl = await getCrawl(storage);
        if (crawl && root && folderReady) {
          if (!archiveLookup || archiveLookup.runId !== crawl.runId) {
            archiveLookup = { runId: crawl.runId, isArchived: makeArchiveLookup(root), handled: new Set() };
          }
          const archive = root;
          wait = await crawlTick({
            storage, fetchImpl: tabFetch, isArchived: archiveLookup.isArchived, handled: archiveLookup.handled,
            rebuildIndex: () => rebuildIndex(archive),
          });
        }
      } catch (e) {
        console.error('[Grok Archiver] crawl', e);
      }
      await sleep(wait);
    }
  });
}

let renderPending = false;
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if (changes[CRAWL_KEY] || Object.keys(changes).some(isJobKey)) renderCrawl();
  if (!Object.keys(changes).some(isJobKey)) return;
  if (Object.values(changes).some((c) => c.newValue && c.newValue.status === 'queued')) wake();
  if (renderPending) return;
  renderPending = true;
  setTimeout(() => { renderPending = false; render(); }, 200);
});

refreshFolder();
render();
workerLoop();
crawlLoop();
