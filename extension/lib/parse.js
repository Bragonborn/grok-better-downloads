// Grok Imagine session JSON -> ParsedSession. The only module that knows Grok's data shape (spec §2).

import { itemKey } from './naming.js';

export class GrokFormatError extends Error {
  constructor(message) {
    super(message);
    this.name = 'GrokFormatError';
  }
}

const ASSET_BASE = 'https://assets.grok.com/';

const GENERATION_BY_INPUT = {
  textToImage: 'text-to-image',
  imageToImage: 'image-edit',
  imageToVideo: 'image-to-video',
};

const EXT_BY_MIME = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'video/mp4': 'mp4',
  'video/webm': 'webm',
};

// Upscaled copies of a video are extra files on the same asset. Grok lists them in auxKeys as
// "<name>_video_key" (hd_video_key, 1080_hd_video_key) and repeats the known ones at the top level.
const VARIANT_AUX_KEY = /^(.+)_video_key$/;
const VARIANT_TOP_KEYS = { hdKey: 'hd', hd1080Key: '1080_hd' };

const SETTING_KEYS = ['aspectRatio', 'duration', 'resolutionName', 'mode', 'modelName', 'numOfImages'];

function describeInput(mediaGenInput) {
  const kindKey = Object.keys(mediaGenInput || {}).find((k) => GENERATION_BY_INPUT[k]);
  if (!kindKey) return null;
  const input = mediaGenInput[kindKey] || {};
  const settings = {};
  for (const k of SETTING_KEYS) {
    if (input[k] !== undefined && input[k] !== null && input[k] !== '') settings[k] = input[k];
  }
  return {
    generation: GENERATION_BY_INPUT[kindKey],
    prompt: typeof input.prompt === 'string' ? input.prompt : '',
    settings,
    sourceAssetIds: Array.isArray(input.inputAssets) ? input.inputAssets.slice() : [],
  };
}

function kindOf(mimeType) {
  if (typeof mimeType !== 'string') return null;
  if (mimeType.startsWith('video/')) return 'video';
  if (mimeType.startsWith('image/')) return 'image';
  return null;
}

function extOf(mimeType, key) {
  if (EXT_BY_MIME[mimeType]) return EXT_BY_MIME[mimeType];
  const last = key.split('/').pop();
  const dot = last.lastIndexOf('.');
  return dot > 0 ? last.slice(dot + 1).toLowerCase() : 'bin';
}

function urlOfKey(key) {
  if (typeof key !== 'string' || !key) return null;
  if (key.startsWith(ASSET_BASE)) return key;
  return /^[a-z][a-z0-9+.-]*:/i.test(key) ? null : ASSET_BASE + key.replace(/^\/+/, '');
}

// variant name -> media URL, for every extra file of this asset.
function variantUrls(meta) {
  const baseUrl = urlOfKey(meta.key);
  const found = new Map();
  const add = (variant, key) => {
    const url = urlOfKey(key);
    if (!url || url === baseUrl || found.has(variant) || [...found.values()].includes(url)) return;
    found.set(variant, url);
  };
  for (const [name, key] of Object.entries(meta.auxKeys || {})) {
    const m = name.match(VARIANT_AUX_KEY);
    if (m) add(m[1].toLowerCase().replace(/[^a-z0-9]+/g, '_'), key);
  }
  for (const [name, variant] of Object.entries(VARIANT_TOP_KEYS)) add(variant, meta[name]);
  return [...found].sort(([a], [b]) => a.localeCompare(b));
}

// The original file first, then one item per upscaled version.
function itemsFromAsset(...args) {
  const base = itemFromAsset(...args);
  if (!base) return [];
  const meta = args[0];
  const variants = base.kind === 'video' ? variantUrls(meta) : [];
  return [base, ...variants.map(([variant, mediaUrl]) => ({
    ...base,
    variant,
    mediaUrl,
    ext: extOf(base.mimeType, mediaUrl),
    expectedBytes: null, // Grok only records the size of the original
  }))];
}

function itemFromAsset(meta, fallbackInput, requestMessage, fallbackTime, defaultGeneration) {
  if (!meta || typeof meta.assetId !== 'string' || typeof meta.key !== 'string') {
    throw new GrokFormatError('Asset metadata without assetId or key');
  }
  const kind = kindOf(meta.mimeType);
  if (!kind) return null;
  const info = describeInput(meta.mediaGenInput) || describeInput(fallbackInput);
  const size = Number(meta.sizeBytes);
  return {
    assetId: meta.assetId,
    variant: '',
    kind,
    generation: info ? info.generation : defaultGeneration,
    createTime: meta.createTime || fallbackTime || '',
    prompt: info ? info.prompt : '',
    requestMessage: requestMessage || '',
    settings: info ? info.settings : {},
    sourceAssetIds: info ? info.sourceAssetIds : [],
    mediaUrl: ASSET_BASE + meta.key,
    mimeType: meta.mimeType,
    ext: extOf(meta.mimeType, meta.key),
    expectedBytes: Number.isFinite(size) && size > 0 ? size : null,
    available: meta.isDeleted !== true && !(meta.auxKeys && meta.auxKeys.moderated === 'true'),
  };
}

const isAssistant = (r) => typeof r.sender === 'string' && r.sender.toLowerCase() === 'assistant';

export function parseSession(payload, requestedConversationId, sourceUrl) {
  if (!payload || !Array.isArray(payload.responses)) {
    throw new GrokFormatError('Session data has no responses list');
  }
  const responses = payload.responses;
  const byId = new Map(responses.map((r) => [r.responseId, r]));
  const items = new Map();
  const failedGenerations = [];

  // Outputs first: each result is linked to its request by parentResponseId.
  for (const a of responses.filter(isAssistant)) {
    const human = byId.get(a.parentResponseId);
    const metas = a.fileAttachmentAssetMetadata || [];
    if (metas.length === 0) {
      const info = describeInput(human && human.mediaGenInput);
      failedGenerations.push({
        createTime: (human || a).createTime || '',
        generation: info ? info.generation : 'unknown',
        prompt: info ? info.prompt : (human && human.message) || '',
      });
      continue;
    }
    for (const meta of metas) {
      for (const item of itemsFromAsset(meta, human && human.mediaGenInput, human && human.message, a.createTime, 'unknown')) {
        items.set(itemKey(item), item);
      }
    }
  }

  // Then inputs that were never produced inside this session (e.g. the source image).
  for (const h of responses.filter((r) => r.sender === 'human')) {
    for (const meta of h.fileAttachmentAssetMetadata || []) {
      if (meta && items.has(meta.assetId)) continue;
      for (const item of itemsFromAsset(meta, null, '', h.createTime, 'uploaded')) items.set(itemKey(item), item);
    }
  }

  if (items.size === 0 && failedGenerations.length === 0) {
    throw new GrokFormatError('No media found in session data');
  }

  const times = responses.map((r) => r.createTime).filter(Boolean).sort();
  const sorted = [...items.values()].sort((x, y) => (x.createTime < y.createTime ? -1 : x.createTime > y.createTime ? 1 : 0));
  return {
    conversationId: payload.conversationId || requestedConversationId,
    startTime: times[0] || '',
    endTime: times[times.length - 1] || '',
    sourceUrl: sourceUrl || '',
    items: sorted,
    failedGenerations,
  };
}
