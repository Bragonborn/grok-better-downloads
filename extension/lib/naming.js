// Folder and file naming (spec §4.3).

export function slugify(text, maxLen = 40) {
  const ascii = String(text || '').normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase();
  const words = ascii.split(/[^a-z0-9]+/).filter(Boolean).slice(0, 5);
  let slug = '';
  for (const w of words) {
    const next = slug ? slug + '-' + w : w;
    if (next.length > maxLen) break;
    slug = next;
  }
  if (!slug && words.length) slug = words[0].slice(0, maxLen);
  return slug || 'session';
}

export function sessionSuffix(conversationId) {
  return String(conversationId).slice(-8);
}

export function folderNameFor(parsed) {
  const first = parsed.items.find((i) => i.prompt);
  const date = (parsed.startTime || '').slice(0, 10) || 'undated';
  return `${date}_${slugify(first ? first.prompt : '')}_${sessionSuffix(parsed.conversationId)}`;
}

export function fileNameFor(seq, kind, assetId, ext) {
  return `${String(seq).padStart(4, '0')}_${kind}_${assetId.slice(0, 8)}.${ext}`;
}

export function assignSequence(items, previousItems) {
  const previous = previousItems || [];
  const byId = new Map(previous.map((p) => [p.assetId, p]));
  let next = Math.max(0, ...previous.map((p) => p.seq || 0)) + 1;
  const seen = new Set();
  const out = items.map((item) => {
    seen.add(item.assetId);
    const old = byId.get(item.assetId);
    const seq = old ? old.seq : next++;
    return {
      ...item,
      seq,
      fileName: old ? old.fileName : fileNameFor(seq, item.kind, item.assetId, item.ext),
      status: item.available === false ? 'unavailable' : 'pending',
      sizeBytes: old && old.sizeBytes != null ? old.sizeBytes : null,
      error: null,
    };
  });
  for (const p of previous) if (!seen.has(p.assetId)) out.push(p);
  return out.sort((a, b) => a.seq - b.seq);
}
