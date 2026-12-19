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

// failed: crawl-queued sessions still in the list because they could not be saved at all.
export function describeCrawl(crawl, failed = 0) {
  if (!crawl) return { text: '', tone: 'idle', canStart: true, canStop: false, canResume: false };
  const { status, pages, queued, saved, withErrors = 0, skipped, unreadable, exhausted, message, indexStale, indexMessage } = crawl;
  const counts = [`${saved} saved`, `${skipped} already up to date`];
  if (crawl.updated) counts.push(`${crawl.updated} brought up to date from saved data`);
  const inProgress = queued - saved - withErrors - failed;
  if (inProgress > 0) counts.push(`${inProgress} in progress`);
  if (withErrors) counts.push(`${withErrors} with missing files (use "Retry failed files in archive")`);
  if (failed) counts.push(`${failed} failed (listed below)`);
  if (unreadable) counts.push(`${unreadable} could not be read`);
  const tail = ` · ${counts.join(' · ')}`;
  const note = message ? ` — ${message}` : '';
  const index = status !== 'running' && indexStale ? ` — ${indexMessage || 'Updating index.csv…'}` : '';
  const problems = withErrors + failed + unreadable > 0;
  switch (status) {
    case 'running':
      return {
        text: (exhausted ? 'Whole gallery listed, finishing downloads' : pages ? `Reading the gallery, page ${pages}` : 'Starting…') + tail + note,
        tone: message ? 'warn' : 'busy', canStart: false, canStop: true, canResume: false,
      };
    case 'stopped': return { text: `Stopped at page ${pages}` + tail + index, tone: 'idle', canStart: true, canStop: false, canResume: true };
    case 'error': return { text: `Stopped at page ${pages}` + tail + note + index, tone: 'error', canStart: true, canStop: false, canResume: true };
    case 'done': return { text: 'Whole gallery checked ✓' + tail + index, tone: problems || index ? 'warn' : 'ok', canStart: true, canStop: false, canResume: false };
    default: return { text: String(status), tone: 'idle', canStart: true, canStop: false, canResume: false };
  }
}
