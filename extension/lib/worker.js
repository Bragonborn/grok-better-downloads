// Save one queued session end to end (spec §5.1). Runs in the side panel page.
import { parseSession } from './parse.js';
import { SCHEMA_VERSION, TOOL, SAVER_NAME, PARSER_VERSION, ITEM_DEFAULTS } from './format.js';
import { assignSequence, folderNameFor, sessionSuffix } from './naming.js';
import { indexRowsFor, mergeIndex } from './csv.js';
import { getJob, getJobData, updateJob } from './jobs.js';
import { permissionState, getOrCreateSessionFolder, fileSize, readText, writeText } from './archive-fs.js';
import { downloadItem, runPool, RateLimitError, DISK_ERROR_NAMES } from './downloader.js';

export const CONCURRENCY = 3;
export const PAUSE_BASE_MS = 30000;
export const PAUSE_MAX_MS = 600000;

const NEEDS_PERMISSION = { status: 'waiting-permission', message: 'Allow access to the archive folder' };

export async function processJob(conversationId, { storage, root, fetchImpl = fetch, sleep, now = () => Date.now(), saverVersion = '' }) {
  const job = await getJob(storage, conversationId);
  const data = await getJobData(storage, conversationId);
  if (!job || !data) return null;
  const update = (patch) => updateJob(storage, conversationId, patch, now());

  try {
    if ((await permissionState(root)) !== 'granted') return update(NEEDS_PERMISSION);

    let parsed;
    try {
      parsed = parseSession(JSON.parse(data.rawText), conversationId, data.sourceUrl);
    } catch {
      const debug = await root.getDirectoryHandle('_debug', { create: true });
      await writeText(debug, `${conversationId}.json`, data.rawText);
      return update({ status: 'failed', message: 'Grok format changed' });
    }

    const readPrevious = async (folder) => {
      try {
        return JSON.parse((await readText(folder, 'session.json')) || 'null');
      } catch {
        return null;
      }
    };
    const folderName = folderNameFor(parsed);
    let dir = await getOrCreateSessionFolder(root, folderName, sessionSuffix(parsed.conversationId));
    let previous = await readPrevious(dir);
    if (previous && previous.conversationId && previous.conversationId !== parsed.conversationId) {
      // Another session whose id ends in the same 8 characters owns that folder: use the whole id.
      const fullName = folderName.slice(0, -sessionSuffix(parsed.conversationId).length) + parsed.conversationId;
      dir = await getOrCreateSessionFolder(root, fullName, parsed.conversationId);
      previous = await readPrevious(dir);
    }

    // Known only from Grok's session list ("Save all sessions"); kept from the last save otherwise.
    const listed = (key, fallback) => (data.info && data.info[key] != null ? data.info[key] : previous && previous[key] != null ? previous[key] : fallback);

    // Field by field description: format/README.md, and docs/grok-fields.md for the Grok-only parts
    const record = {
      schemaVersion: SCHEMA_VERSION,
      tool: TOOL,
      sessionId: parsed.conversationId,
      conversationId: parsed.conversationId, // Grok's name for sessionId; this extension reads it
      title: listed('title', ''),
      starred: listed('starred', null),
      createTime: listed('createTime', ''),
      modifyTime: listed('modifyTime', ''),
      folderName: dir.name,
      startTime: parsed.startTime,
      endTime: parsed.endTime,
      lastSavedAt: new Date(now()).toISOString(),
      // When this data was read from Grok. "Save all sessions" skips a session Grok has not changed since.
      sourceFetchedAt: data.fetchedAt || (previous && previous.sourceFetchedAt) || null,
      sourceUrl: parsed.sourceUrl,
      savedWith: { name: SAVER_NAME, version: saverVersion, parser: PARSER_VERSION },
      items: assignSequence(parsed.items, previous && previous.items).map((i) => ({ ...ITEM_DEFAULTS, ...i })),
      failedGenerations: parsed.failedGenerations,
    };

    for (const item of record.items) {
      if (item.status === 'unavailable') continue;
      // Compare with the size we measured when we saved it, never Grok's sizeBytes (see downloader.js).
      // Writes commit atomically, so a non-empty file with no recorded size is complete.
      const size = await fileSize(dir, item.fileName);
      if (size && (item.sizeBytes == null || size === item.sizeBytes)) Object.assign(item, { status: 'saved', sizeBytes: size, error: null });
      else item.status = 'pending';
    }

    const done = () => record.items.filter((i) => i.status !== 'pending').length;
    const errors = () => record.items.filter((i) => i.status === 'failed').length;
    let writes = Promise.resolve();
    const persist = () => (writes = writes.then(() => writeText(dir, 'session.json', JSON.stringify(record, null, 2))));

    await update({ status: 'running', folderName: dir.name, total: record.items.length, done: done(), errors: errors(), message: '' });
    await persist();

    try {
      await runPool(record.items.filter((i) => i.status === 'pending'), CONCURRENCY, async (item) => {
        Object.assign(item, await downloadItem(item, dir, { fetchImpl, sleep }));
        await persist();
        await update({ done: done(), errors: errors() });
      });
    } catch (e) {
      await writes.catch(() => {});
      if (!(e instanceof RateLimitError)) throw e;
      const pauses = (job.pauses || 0) + 1;
      const wait = Math.min(PAUSE_BASE_MS * 2 ** (pauses - 1), PAUSE_MAX_MS);
      return update({ status: 'paused', pauses, resumeAt: now() + wait, done: done(), errors: errors(), message: e.message });
    }
    await writes;

    await writeText(dir, 'grok-response.json', data.rawText);
    // Rewriting the whole index after each session is too slow for a whole gallery: "Save all sessions"
    // writes it once at the end instead (crawl.js, index-file.js).
    if (job.source !== 'crawl') {
      try {
        const existing = await readText(root, 'index.csv');
        await writeText(root, 'index.csv', mergeIndex(existing, dir.name, indexRowsFor(record)));
      } catch (e) {
        if (e.name === 'NotAllowedError') throw e;
        return update({ status: 'index-locked', done: done(), errors: errors(),
          message: 'Could not write index.csv. Close it in Excel, then click Retry.' });
      }
    }
    return update({ status: errors() ? 'saved-with-errors' : 'saved', done: done(), errors: errors(), pauses: 0, message: '' });
  } catch (e) {
    if (e && e.name === 'NotAllowedError') return update(NEEDS_PERMISSION);
    const disk = Boolean(e && DISK_ERROR_NAMES.has(e.name));
    return update({ status: 'failed', fatal: disk, message: disk ? `Disk error: ${e.message}` : (e && e.message) || String(e) });
  }
}
