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

// One asset can have several files: the original plus upscaled versions ("variants", e.g. "hd").
export const itemKey = (item) => (item.variant ? `${item.assetId}:${item.variant}` : item.assetId);

export function fileNameFor(seq, kind, assetId, ext, variant = '') {
  return `${String(seq).padStart(4, '0')}_${kind}_${assetId.slice(0, 8)}${variant ? '_' + variant : ''}.${ext}`;
}

export function assignSequence(items, previousItems) {
  const previous = previousItems || [];
  const byKey = new Map(previous.map((p) => [itemKey(p), p]));
  let next = Math.max(0, ...previous.map((p) => p.seq || 0)) + 1;
  // A variant shares the number of its original, so the files sort next to each other.
  const seqByAsset = new Map(previous.filter((p) => !p.variant).map((p) => [p.assetId, p.seq]));
  const seen = new Set();
  const originalsFirst = [...items.filter((i) => !i.variant), ...items.filter((i) => i.variant)];
  const out = originalsFirst.map((item) => {
    seen.add(itemKey(item));
    const old = byKey.get(itemKey(item));
    const seq = old ? old.seq : (item.variant && seqByAsset.get(item.assetId)) || next++;
    if (!item.variant) seqByAsset.set(item.assetId, seq);
    return {
      ...item,
      seq,
      fileName: old ? old.fileName : fileNameFor(seq, item.kind, item.assetId, item.ext, item.variant),
      status: item.available === false ? 'unavailable' : 'pending',
      sizeBytes: old && old.sizeBytes != null ? old.sizeBytes : null,
      error: null,
    };
  });
  for (const p of previous) if (!seen.has(itemKey(p))) out.push(p);
  return out.sort((a, b) => a.seq - b.seq || (a.variant || '').localeCompare(b.variant || ''));
}
