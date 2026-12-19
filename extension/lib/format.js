// The archive format this extension writes. It is meant to work for any AI image/video tool:
// see format/README.md and format/session.template.json. Change all three together.

export const SCHEMA_VERSION = 3; // 2: upscaled versions are items, sourceFetchedAt. 3: tool-neutral metadata fields.
export const TOOL = 'grok-imagine';
export const SAVER_NAME = 'grok-imagine-archiver';
// Raise when parse.js learns to read more from Grok's data. Saved sessions with a lower number are read
// again from their grok-response.json by the next "Save all sessions" run, without asking Grok.
// 2: reference-to-video, video extension, template and text-to-video requests.
export const PARSER_VERSION = 2;

// Every item has every field (format/README.md). Fills in what an item written by an older
// version lacks; such items are kept when Grok no longer lists them, because their files are still on disk.
export const ITEM_DEFAULTS = {
  variant: '', enhancedPrompt: '', negativePrompt: '', requestMessage: '', model: '', seed: null,
  width: null, height: null, durationSeconds: null, mature: null, settings: {}, sourceAssetIds: [], toolData: {},
  expectedBytes: null, available: true, error: null,
};
