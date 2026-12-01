// Download one media file to disk with retries, and run downloads with bounded concurrency (spec §5).
import { writeStream } from './archive-fs.js';

export class RateLimitError extends Error {
  constructor(status) {
    super(`Grok is rate limiting (HTTP ${status})`);
    this.name = 'RateLimitError';
    this.status = status;
  }
}

export const RETRY_DELAYS_MS = [2000, 4000, 8000];

export const DISK_ERROR_NAMES = new Set([
  'QuotaExceededError', 'NotAllowedError', 'NoModificationAllowedError', 'InvalidStateError', 'SecurityError',
]);

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// The server's own length for the body. Grok's recorded sizeBytes is not usable for this: for older
// assets it is the length of a base64 data URL, and some files were re-encoded after being recorded.
function contentLength(res) {
  if (res.headers.get('content-encoding')) return null;
  const n = Number(res.headers.get('content-length'));
  return Number.isFinite(n) && n > 0 ? n : null;
}

// assets.grok.com answers 403 (not 404) for files Grok has deleted; the asset record tells them apart.
async function grokHasAsset(assetId, fetchImpl) {
  try {
    const res = await fetchImpl(`https://grok.com/rest/assets/${assetId}`, { credentials: 'include' });
    if (res.status === 404) return false;
    return res.ok ? true : null;
  } catch {
    return null;
  }
}

export async function downloadItem(item, dir, {
  fetchImpl = fetch, sleep = defaultSleep, delays = RETRY_DELAYS_MS, assetExists = (id) => grokHasAsset(id, fetchImpl),
} = {}) {
  let lastError = '';
  for (let attempt = 0; attempt <= delays.length; attempt++) {
    if (attempt > 0) await sleep(delays[attempt - 1]);
    let res;
    try {
      res = await fetchImpl(item.mediaUrl, { credentials: 'include' });
    } catch (e) {
      lastError = e.message;
      continue;
    }
    if (res.status === 429 || res.status === 503) throw new RateLimitError(res.status);
    if (res.status === 404 || res.status === 410) return { status: 'unavailable', sizeBytes: null, error: `HTTP ${res.status}` };
    if (res.status === 403 && (await assetExists(item.assetId)) === false) {
      return { status: 'unavailable', sizeBytes: null, error: 'Deleted on Grok' };
    }
    if (!res.ok || !res.body) {
      lastError = `HTTP ${res.status}`;
      continue;
    }
    try {
      const size = await writeStream(dir, item.fileName, res.body);
      const declared = contentLength(res);
      if (declared != null && size !== declared) {
        lastError = `size ${size} does not match Content-Length ${declared}`;
        await dir.removeEntry(item.fileName).catch(() => {});
        continue;
      }
      return { status: 'saved', sizeBytes: size, error: null };
    } catch (e) {
      if (DISK_ERROR_NAMES.has(e.name)) throw e;
      lastError = e.message;
    }
  }
  return { status: 'failed', sizeBytes: null, error: lastError };
}

export async function runPool(items, limit, worker) {
  let next = 0;
  let failure = null;
  const lane = async () => {
    while (!failure && next < items.length) {
      const it = items[next++];
      try {
        await worker(it);
      } catch (e) {
        failure = failure || e;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane));
  if (failure) throw failure;
}
