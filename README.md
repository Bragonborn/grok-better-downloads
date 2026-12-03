# Grok Imagine Archiver

A Chrome extension that saves Grok Imagine sessions to a folder on your computer: every image and
video, every upscaled version of a video, plus the prompts, settings, and which image each video
was made from. It can save one session, or your whole gallery in one go.

This is a fork of [afrojimbo/grok-downloads](https://github.com/afrojimbo/grok-downloads) that adds
**Save all sessions** and the upscaled video files.

## What it saves

For each session, one folder named `<date>_<first words of the prompt>_<id>` holding:

- the media files, numbered in order (`0001_image_xxxxxxxx.jpg`, `0002_video_xxxxxxxx.mp4`, …)
- every upscaled version of a video, next to its original with the same number
  (`0002_video_xxxxxxxx_hd.mp4`, `0002_video_xxxxxxxx_1080_hd.mp4`)
- `session.json`: for every item the prompt, Grok's rewritten prompt, model, settings, pixel size,
  video length, source images and save status; for the session its title, star and dates
- `grok-response.json`: the raw Grok data, so the session can be re-read later

An `index.csv` at the top of the archive folder lists every saved item across all sessions.

Saving the same session again only downloads new items, including upscales made since the last
save. Videos deleted on Grok are marked unavailable instead of failing the save.

`session.json` follows a format that is not tied to Grok, so that media from other AI tools can be
archived the same way and browsed together later. It is described in
[docs/archive-format.md](docs/archive-format.md), with a fill-in copy in
[templates/session.template.json](templates/session.template.json).

## Install

The extension isn't in the Chrome Web Store, so you load it from a copy of this code.

1. Get the code, either way:
   - On this page, click the green **Code** button, then **Download ZIP**, and unzip it
     somewhere you'll keep it (Chrome loads the extension from that folder every time it starts,
     so don't delete it).
   - Or clone it: `git clone https://github.com/afrojimbo/grok-downloads.git`
2. In Chrome, open `chrome://extensions` and turn on **Developer mode** (top right).
3. Click **Load unpacked** and choose the `extension` folder inside the code you downloaded
   (the folder that contains `manifest.json`, not the top-level folder).
4. Click the extension's icon (pin it from the puzzle-piece menu if you don't see it) to open its
   side panel. Click **Choose archive folder**, pick where your saves should go, and allow
   editing.

To update later, replace the folder's contents with a newer download (or `git pull`), then click
the reload icon on the extension's card in `chrome://extensions`.

## Use

### One session

Open a Grok Imagine post while signed in, then click **Save session** at the top of the page or
press **Alt+S**. Progress appears in the side panel, where you can also retry failed sessions and
re-queue sessions with missing files.

### The whole gallery

1. Open grok.com in a tab, signed in. Any page will do. If the tab was already open when you
   installed or updated the extension, reload it once.
2. Open the side panel and click **Save all sessions**.
3. Leave the grok.com tab and the side panel open while it runs.

It goes through your sessions from the most recently changed to the oldest, reading and saving a
couple at a time with a pause between requests, so a large gallery takes hours. The panel shows
how far it is. **Stop** keeps the place and **Resume** continues from it, also after closing
Chrome. Sessions that finish leave the list; ones with failed files stay there with a Retry button.

Running it again later is quick: a session that is fully saved and that Grok has not changed since
is skipped without downloading anything. Tick **Also re-read sessions that are already saved** to
check every session again anyway. That is the way to pick up videos you upscaled after saving them,
in case Grok does not mark the session as changed when you upscale.

A whole gallery can need a lot of disk space, more with upscaled videos. If Grok starts refusing
requests, the extension waits and continues on its own.

The extension downloads with your own Grok login in your browser. It does not send anything
anywhere else.

## Development

No build step and no dependencies. Run the tests with Node 22 or later:

```
npm test
```
