# Grok Imagine Archiver

A Chrome extension that saves a whole Grok Imagine session to a folder on your computer: every
image and video, plus the prompts, settings, and which image each video was made from.

## What it saves

For each session, one folder named `<date>_<first words of the prompt>_<id>` holding:

- the media files, numbered in order (`0001_image_xxxxxxxx.jpg`, `0002_video_xxxxxxxx.mp4`, …)
- `session.json`: prompts, settings, source images and save status for every item
- `grok-response.json`: the raw Grok data, so the session can be re-read later

An `index.csv` at the top of the archive folder lists every saved item across all sessions.

Saving the same session again only downloads new items. Videos deleted on Grok are marked
unavailable instead of failing the save.

## Install

1. Open `chrome://extensions` and turn on **Developer mode**.
2. Click **Load unpacked** and choose the `extension` folder.
3. Click the extension's icon to open its side panel, click **Choose archive folder**, and allow
   editing.

## Use

Open a Grok Imagine post while signed in, then click **Save session** at the top of the page or
press **Alt+S**. Progress appears in the side panel, where you can also retry failed sessions and
re-queue sessions with missing files.

The extension downloads with your own Grok login in your browser. It does not send anything
anywhere else.

## Development

No build step and no dependencies. Run the tests with Node 22 or later:

```
npm test
```
