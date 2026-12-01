// One wording for job status, shared by the page button and the side panel.

export function describeJob(job) {
  if (!job) return { text: 'Save session', tone: 'idle', canRetry: false };
  const { status, done, total, errors, message } = job;
  switch (status) {
    case 'queued': return { text: total ? `Queued · ${total} items` : 'Queued', tone: 'busy', canRetry: false };
    case 'running': return { text: total ? `Saving ${done}/${total}` : 'Preparing…', tone: 'busy', canRetry: false };
    case 'paused': return { text: `Paused (Grok rate limit) · ${done}/${total}`, tone: 'warn', canRetry: false };
    case 'waiting-permission': return { text: 'Waiting for folder access — open the Archiver panel', tone: 'warn', canRetry: false };
    case 'index-locked': return { text: 'Close index.csv, then Retry', tone: 'warn', canRetry: true };
    case 'saved': return { text: `Saved ✓ ${total} files · Save again`, tone: 'ok', canRetry: false };
    case 'saved-with-errors':
      return { text: `Saved with ${errors} error${errors === 1 ? '' : 's'} · Retry`, tone: 'warn', canRetry: true };
    case 'failed': return { text: `Failed: ${message} · Retry`, tone: 'error', canRetry: true };
    default: return { text: String(status), tone: 'idle', canRetry: false };
  }
}
