# What the Grok saver puts in `session.json`

The file follows the [archive format](../format/README.md). This page covers what is specific to Grok.

## Session

- `tool` is `grok-imagine`.
- `sessionId` is Grok's conversation id. `conversationId` repeats it under Grok's name; the extension
  itself reads that field.
- `title`, `starred`, `createTime` and `modifyTime` come from Grok's session list, which only
  **Save all sessions** reads. A session saved from its post page has them empty until a gallery
  run fills them in.
- The raw data is saved as `grok-response.json`. It contains your Grok account id (inside file
  paths), as does `mediaUrl` in `session.json`. Keep that in mind before sharing an archive.

## Items

- An upscaled video is saved as extra items with `variant` `hd` and `1080_hd`, taken from the
  asset's `hd_video_key` and `1080_hd_video_key`. They repeat the original's prompt and settings,
  so `settings.resolutionName` is the resolution the video was generated at, not the upscaled one.
- `enhancedPrompt` is Grok's rewritten prompt (`upsampled_prompt`), a JSON text.
- `seed` is always `null` and `negativePrompt` always empty: Grok has neither.
- `expectedBytes` is Grok's `sizeBytes`, which is wrong for older files. `sizeBytes` is the real
  size of the saved file.

## `toolData`

Present only when Grok had a value.

| Field | Meaning |
|---|---|
| `name` | Grok's file name, such as `generated_video.mp4`. |
| `summary` | Grok's short description of the item. |
| `thumbhash` | A tiny blurred preview, about 25 bytes ([thumbhash](https://evanw.github.io/thumbhash/)). Lets a browsing tool show something before the real file loads. |
| `rootAssetId` | The first picture in the chain of edits this item belongs to. |
| `updateTime`, `lastUseTime` | When Grok last changed or used the item. |
| `moderated` | Whether Grok blocked the item. |
| `rootUserUploaded` | Whether the chain started from a picture the user uploaded. |
| `sourceUrls` | Addresses of the source pictures, for sources that are not in the session. |
| `mediaReferences` | Ids of extra reference media used for a picture edit. |

Everything else Grok sent is in `grok-response.json`.
