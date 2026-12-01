// Grok Imagine session JSON -> ParsedSession. The only module that knows Grok's data shape (spec §2).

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
      const item = itemFromAsset(meta, human && human.mediaGenInput, human && human.message, a.createTime, 'unknown');
      if (item) items.set(item.assetId, item);
    }
  }

  // Then inputs that were never produced inside this session (e.g. the source image).
  for (const h of responses.filter((r) => r.sender === 'human')) {
    for (const meta of h.fileAttachmentAssetMetadata || []) {
      if (meta && items.has(meta.assetId)) continue;
      const item = itemFromAsset(meta, null, '', h.createTime, 'uploaded');
      if (item) items.set(item.assetId, item);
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
