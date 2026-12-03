// Find archived sessions whose files did not all save, so they can be queued again from the data on disk.
import { readText } from './archive-fs.js';

export async function sessionsToRetry(root) {
  const found = [];
  for await (const [name, dir] of root.entries()) {
    if (dir.kind !== 'directory' || name.startsWith('_')) continue;
    let session;
    try {
      session = JSON.parse((await readText(dir, 'session.json')) || 'null');
    } catch {
      continue;
    }
    if (!session || !Array.isArray(session.items)) continue;
    if (!session.items.some((i) => i.status === 'failed' || i.status === 'pending')) continue;
    const rawText = await readText(dir, 'grok-response.json');
    if (!rawText) continue;
    found.push({ conversationId: session.conversationId, rawText, sourceUrl: session.sourceUrl || '', fetchedAt: session.sourceFetchedAt || null });
  }
  return found;
}
