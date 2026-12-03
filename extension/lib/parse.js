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
// hd_video_key and 1080_hd_video_key and repeats them at the top level. A new size with the same naming
// (say 2160_hd_video_key) is picked up too; any other "..._video_key" is not assumed to be an upscale.
const VARIANT_AUX_KEY = /^((?:[a-z0-9]+_)?hd)_video_key$/;
const VARIANT_TOP_KEYS = { hdKey: 'hd', hd1080Key: '1080_hd' };

const isScalar = (v) => typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean';
const num = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : null);
const ids = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string') : []);

function describeInput(mediaGenInput) {
  const kindKey = Object.keys(mediaGenInput || {}).find((k) => GENERATION_BY_INPUT[k]);
  if (!kindKey) return null;
  const input = mediaGenInput[kindKey] || {};
  // Every plain generation setting Grok recorded (aspectRatio, duration, resolutionName, mode, modelName, …).
  const settings = {};
  for (const [k, v] of Object.entries(input)) {
    if (k !== 'prompt' && isScalar(v) && v !== '') settings[k] = v;
  }
  return {
    generation: GENERATION_BY_INPUT[kindKey],
    prompt: typeof input.prompt === 'string' ? input.prompt : '',
    settings,
    sourceAssetIds: ids(input.inputAssets),
    mediaReferences: ids(input.mediaReferences),
  };
}

function parseJsonList(text) {
  try {
    return ids(JSON.parse(text));
  } catch {
    return [];
  }
}

const flag = (...values) => {
  for (const v of values) {
    if (v === true || v === 'true') return true;
    if (v === false || v === 'false') return false;
  }
  return null;
};

// Grok-only details worth keeping for browsing. Everything else stays available in grok-response.json.
function toolDataOf(meta, aux, info) {
  const out = {};
  const put = (k, v) => { if (v !== undefined && v !== null && v !== '' && !(Array.isArray(v) && v.length === 0)) out[k] = v; };
  put('name', meta.name);
  put('summary', meta.summary);
  put('thumbhash', meta.thumbhash || aux.thumbhash); // tiny blurred preview, see evanw/thumbhash
  put('rootAssetId', meta.rootAssetId);
  put('updateTime', meta.updateTime);
  put('lastUseTime', meta.lastUseTime);
  put('moderated', flag(aux.moderated));
  put('rootUserUploaded', flag(aux.image_edit_is_root_user_uploaded));
  put('sourceUrls', parseJsonList(aux.image_references));
  put('mediaReferences', info ? info.mediaReferences : []);
  return out;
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
    if (m) add(m[1], key);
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
    ext: extOf('', mediaUrl) === 'bin' ? base.ext : extOf('', mediaUrl),
    expectedBytes: null, // Grok only records the size of the original,
    width: null, //         and only its dimensions
    height: null,
  }))];
}

function itemFromAsset(meta, fallbackInput, requestMessage, fallbackTime, defaultGeneration) {
  if (!meta || typeof meta.assetId !== 'string' || typeof meta.key !== 'string') {
    throw new GrokFormatError('Asset metadata without assetId or key');
  }
  const kind = kindOf(meta.mimeType);
  if (!kind) return null;
  const info = describeInput(meta.mediaGenInput) || describeInput(fallbackInput);
  const aux = meta.auxKeys || {};
  const settings = info ? info.settings : {};
  const size = Number(meta.sizeBytes);
  return {
    assetId: meta.assetId,
    variant: '',
    kind,
    generation: info ? info.generation : defaultGeneration,
    createTime: meta.createTime || fallbackTime || '',
    prompt: info ? info.prompt : '',
    // The rewritten prompt Grok actually generated from (a JSON text), when it made one.
    enhancedPrompt: typeof aux.upsampled_prompt === 'string' ? aux.upsampled_prompt : '',
    negativePrompt: '', // Grok has none; part of the shared format
    requestMessage: requestMessage || '',
    model: typeof settings.modelName === 'string' ? settings.modelName : '',
    seed: null, // Grok does not reveal it
    width: num(meta.width),
    height: num(meta.height),
    durationSeconds: kind === 'video' ? num(settings.duration) || num(aux.duration) : null,
    mature: flag(meta.rRated, aux.r_rated),
    settings,
    sourceAssetIds: info ? info.sourceAssetIds : [],
    toolData: toolDataOf(meta, aux, info),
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
