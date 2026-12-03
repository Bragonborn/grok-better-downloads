// index.csv: one row per saved file across all sessions (spec §4.4).

export const INDEX_COLUMNS = [
  'session_folder', 'file', 'type', 'generation', 'source_file', 'prompt', 'settings', 'created', 'status', 'grok_link',
];

export function csvEscape(value) {
  const s = value == null ? '' : String(value);
  return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

export function formatSettings(settings, variant = '') {
  const s = settings || {};
  const parts = [];
  if (s.aspectRatio) parts.push(s.aspectRatio);
  if (s.duration) parts.push(s.duration + 's');
  if (s.resolutionName) parts.push(s.resolutionName);
  if (s.mode) parts.push(s.mode);
  if (variant) parts.push(variant.replace(/_/g, ' ').toUpperCase() + ' upscale');
  return parts.join(' · ');
}

export function formatCreated(iso) {
  return iso ? iso.slice(0, 16).replace('T', ' ') : '';
}

export function indexRowsFor(record) {
  const fileById = new Map(record.items.filter((i) => !i.variant).map((i) => [i.assetId, i.fileName]));
  return record.items.map((i) => [
    record.folderName,
    i.fileName,
    i.kind,
    i.generation,
    (i.sourceAssetIds || []).map((id) => fileById.get(id) || id).join('; '),
    i.prompt,
    formatSettings(i.settings, i.variant),
    formatCreated(i.createTime),
    i.status,
    `https://grok.com/imagine/post/${i.assetId}?conversation=${record.conversationId}`,
  ]);
}

export function serializeCsv(rows) {
  return '﻿' + rows.map((r) => r.map(csvEscape).join(',')).join('\r\n') + '\r\n';
}

export function parseCsv(text) {
  const src = String(text || '').replace(/^﻿/, '');
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (quoted) {
      if (c === '"' && src[i + 1] === '"') { field += '"'; i += 2; continue; }
      if (c === '"') { quoted = false; i++; continue; }
      field += c; i++; continue;
    }
    if (c === '"') { quoted = true; i++; continue; }
    if (c === ',') { row.push(field); field = ''; i++; continue; }
    if (c === '\r' || c === '\n') {
      row.push(field); rows.push(row); row = []; field = '';
      i += c === '\r' && src[i + 1] === '\n' ? 2 : 1;
      continue;
    }
    field += c; i++;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  return rows;
}

export function mergeIndex(existingText, sessionFolder, newRows) {
  const parsed = parseCsv(existingText).filter((r) => !(r.length === 1 && r[0] === ''));
  let header = INDEX_COLUMNS;
  let body = parsed;
  if (parsed.length && parsed[0][0] === 'session_folder') {
    header = parsed[0];
    body = parsed.slice(1);
  }
  const folderCol = Math.max(0, header.indexOf('session_folder'));
  const kept = body.filter((r) => r[folderCol] !== sessionFolder);
  const mapped = newRows.map((r) => header.map((h) => {
    const k = INDEX_COLUMNS.indexOf(h);
    return k >= 0 ? r[k] : '';
  }));
  return serializeCsv([header, ...kept, ...mapped]);
}

// The whole index from scratch: allRows are index rows for every session. Keeps the columns of an existing file.
export function rebuildIndexText(existingText, allRows) {
  const first = parseCsv(existingText)[0];
  const header = first && first[0] === 'session_folder' ? first : INDEX_COLUMNS;
  return serializeCsv([header, ...allRows.map((r) => header.map((h) => {
    const k = INDEX_COLUMNS.indexOf(h);
    return k >= 0 ? r[k] : '';
  }))]);
}
