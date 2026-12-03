// The archive format this extension writes. It is meant to work for any AI image/video tool:
// see docs/archive-format.md and templates/session.template.json. Change all three together.

export const SCHEMA_VERSION = 3; // 2: upscaled versions are items, sourceFetchedAt. 3: tool-neutral metadata fields.
export const TOOL = 'grok-imagine';
export const SAVER_NAME = 'grok-imagine-archiver';
