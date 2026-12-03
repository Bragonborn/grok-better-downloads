# Archive format

How saved sessions are laid out on disk, and what `session.json` contains. The format is not tied
to Grok: a saver for any other AI image or video tool can write the same thing, and one browsing
tool can then read all of it. A fill-in copy is in
[`templates/session.template.json`](../templates/session.template.json).

## Layout

```
<archive folder>/
  index.csv                                  one row per saved file, for spreadsheets (optional)
  2026-01-31_first-words-of-prompt_1a2b3c4d/ one folder per session
    session.json                             what this document describes
    grok-response.json                       the tool's own data, untouched
    0001_image_abcdef12.jpg                  the media files
    0002_video_12345678.mp4
    0002_video_12345678_hd.mp4               another version of item 0002
```

A session is whatever the tool groups work into: a conversation, a project, a job, one batch.

## Rules for any saver

1. **One folder per session, and `session.json` in it is the truth.** `index.csv` and anything a
   browsing tool builds can be made again from the `session.json` files.
2. **Keep the tool's own data** next to it, unchanged, as `<tool>-response.json`. Whatever
   `session.json` leaves out can be recovered from it later.
3. **Every field is always present.** Unknown is `null` (or `""` for text, `[]` for lists,
   `{}` for objects). A reader never has to check whether a field exists.
4. **Times** are ISO 8601 in UTC, like `2026-01-31T12:00:00.000Z`.
5. **Ids are the tool's own**, unchanged. `tool` + `sessionId` identifies a session, and
   `tool` + `assetId` + `variant` identifies a file, also across archive folders.
6. **A file is never renamed after it is saved.** Saving a session again only adds files.
7. **Anything only one tool has goes in `toolData`** (per item). The shared fields keep the same
   meaning for every tool.
8. **Savers never store what the user adds later** (tags, ratings, notes, albums). A browsing tool
   keeps those in its own file, `annotations.json` in the archive folder, keyed by
   `tool/assetId/variant`. Savers rewrite `session.json` on every save and never touch
   `annotations.json`.
9. **Raise `schemaVersion`** when a field is added or changes meaning, and say so in the table at
   the end of this document.

## `session.json`: the session

| Field | Type | Meaning |
|---|---|---|
| `schemaVersion` | number | Version of this format. Currently `3`. |
| `tool` | text | Which tool made the media, lower-case with hyphens: `grok-imagine`. |
| `sessionId` | text | The tool's id for the session. |
| `title` | text | The session's name in the tool. `""` if it has none or it is not known yet. |
| `starred` | true / false / null | Whether the user marked the session as a favourite in the tool. |
| `createTime` | time or `""` | When the session was created in the tool. |
| `modifyTime` | time or `""` | When the tool last changed the session. |
| `folderName` | text | Name of the session's folder. |
| `startTime`, `endTime` | time or `""` | First and last activity found in the session's data. |
| `lastSavedAt` | time | When this file was last written. |
| `sourceFetchedAt` | time or null | When the data was read from the tool. If `modifyTime` in the tool is later than this, the saved copy is out of date. |
| `sourceUrl` | text | A link that opens the session in the tool. |
| `savedWith` | object | `name` and `version` of the saver that wrote the file. |
| `items` | list | One entry per media file, described below, ordered by `seq` then `variant`. |
| `failedGenerations` | list | Requests that produced nothing: `createTime`, `generation`, `prompt`. |

Grok only: `conversationId` repeats `sessionId` under Grok's name for it.

## `session.json`: each item

One item is one file on disk. A picture or video that exists in several versions (the original and
its upscales) is several items with the same `assetId` and different `variant`.

What it is:

| Field | Type | Meaning |
|---|---|---|
| `assetId` | text | The tool's id for the picture or video. |
| `variant` | text | `""` for the original. Otherwise the name of this version: `hd`, `1080_hd`. |
| `kind` | text | `image` or `video` (later also `audio`). |
| `generation` | text | How it was made: `text-to-image`, `image-edit`, `image-to-video`, `text-to-video`, `uploaded` (the user's own file), `unknown`. |
| `createTime` | time or `""` | When the tool made it. |

How it was made:

| Field | Type | Meaning |
|---|---|---|
| `prompt` | text | The prompt as the user wrote it. |
| `enhancedPrompt` | text | The prompt after the tool rewrote it, if it does that. For Grok this is a JSON text. |
| `negativePrompt` | text | What to avoid, for tools that have it. |
| `requestMessage` | text | The message shown in the tool for the request, when it differs from the prompt. |
| `model` | text | Name of the model that made it. |
| `seed` | number / text / null | The random seed, for tools that reveal it. |
| `settings` | object | Every other generation setting, under the tool's own names: `aspectRatio`, `duration`, `resolutionName`, `mode`, … |
| `sourceAssetIds` | list | `assetId`s of the media this was made from (the picture behind a video, the picture that was edited). They may be in another session. |

What the file is like:

| Field | Type | Meaning |
|---|---|---|
| `width`, `height` | number or null | Size in pixels. `null` when the tool does not say; a browsing tool can read it from the file. |
| `durationSeconds` | number or null | Length of a video. `null` for pictures. |
| `mature` | true / false / null | Whether the tool rated it as adult content. |
| `mimeType`, `ext` | text | File type and file name extension. |
| `toolData` | object | Details only this tool has. See below for Grok. |

Where it is saved (written by the saver):

| Field | Type | Meaning |
|---|---|---|
| `seq` | number | Position in the session, starting at 1. Versions share the number of their original. |
| `fileName` | text | File name inside the session folder: `<seq>_<kind>_<first 8 of assetId>[_<variant>].<ext>`. |
| `status` | text | `saved`, `pending` (not downloaded yet), `failed` (will be retried), `unavailable` (deleted or blocked in the tool). |
| `sizeBytes` | number or null | Size of the saved file. |
| `error` | text or null | Why the last download failed. |
| `mediaUrl` | text | Where the file was downloaded from. May stop working later. |
| `expectedBytes` | number or null | The size the tool claimed. Not reliable for Grok. |
| `available` | true / false | Whether the tool still had the file when the session was read. |

### `toolData` for Grok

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

## Adding another tool

1. Copy `templates/session.template.json`.
2. Choose a `tool` name and keep it forever.
3. Fill the shared fields from the tool's data. Leave what the tool does not have at `null`, `""`,
   `[]` or `{}`.
4. Put everything else worth keeping in `toolData`, and save the tool's own data as
   `<tool>-response.json`.
5. For a local tool such as ComfyUI, the workflow file is the tool's own data: save it next to
   `session.json` and put the values that match (prompt, model, seed, size) in the shared fields.

## Versions

| Version | Change |
|---|---|
| 1 | First format: files, prompts, settings, sources. |
| 2 | Upscaled versions of a video are items of their own (`variant`). `sourceFetchedAt` added. |
| 3 | Shared fields for any tool: `tool`, `sessionId`, `title`, `starred`, `createTime`, `modifyTime`, `savedWith`; per item `enhancedPrompt`, `negativePrompt`, `model`, `seed`, `width`, `height`, `durationSeconds`, `mature`, `toolData`. `settings` keeps every setting, not a fixed few. |
