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

An `index.csv` at the top of the archive folder lists every saved item across all sessions. During
**Save all sessions** it is written once, when the run ends or is stopped.

Saving the same session again only downloads new items, including upscales made since the last
save. Videos deleted on Grok are marked unavailable instead of failing the save.

`session.json` follows a draft format that is not tied to Grok, so that media from other AI tools
can be archived the same way and browsed together later. The format has a folder of its own,
[format/](format/README.md), with a fill-in copy for other tools; it does not depend on this
extension and can move to its own repository later. What is specific to Grok is in
[docs/grok-fields.md](docs/grok-fields.md).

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

1. Open grok.com in a tab, signed in. Any page will do. The extension reconnects to a tab that
   was already open when you installed or updated it, and opens a background grok.com tab itself
   if it cannot reach one.
2. Open the side panel and click **Save all sessions**.
3. Leave the grok.com tab and the side panel open while it runs.

It goes through your sessions from the most recently changed to the oldest, reading and saving a
couple at a time with a pause between requests, so a large gallery takes hours. The panel shows
how far it is. **Stop** keeps the place and **Resume** continues from it, also after closing
Chrome.

What it does when something goes wrong:

- **Grok refuses requests, or the connection drops:** it waits, longer each time up to ten
  minutes, and continues on its own.
- **One session cannot be read:** it is passed over and listed in the panel with the reason, and
  the run continues. The next run tries it again.
- **Some files of a session fail to download:** the rest is saved and the session is counted as
  "with missing files". **Retry failed files in archive** or the next run fetches them.
- **Several sessions in a row fail:** the run stops and says why, instead of going through the
  whole gallery failing. **Resume** continues from the same place.
- **Grok asks for a login:** the run stops until you click **Resume**.

Running it again later is quick: a session that is fully saved and that Grok has not changed since
is skipped without any request for it. Tick **Also re-read sessions that are already saved** to
check every session again anyway. That is the way to pick up videos you upscaled after saving them,
in case Grok does not mark the session as changed when you upscale. Sessions you make or change
while a run is going can be missed by that run; the next one picks them up.

After an update that reads more from Grok's data, the next run also brings sessions saved by the older
version up to date. It reads them again from the `grok-response.json` saved in each session folder, so it
asks Grok for nothing and downloads nothing; the panel counts them as "brought up to date from saved data".

A whole gallery can need a lot of disk space, more with upscaled videos.

The extension downloads with your own Grok login in your browser. It does not send anything
anywhere else.

## Development

No build step and no dependencies. Run the tests with Node 22 or later:

```
npm test
```
