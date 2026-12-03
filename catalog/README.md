# Archive catalog

A local page for browsing, filtering, rating and tagging everything the archiver saved.
Python 3.9 or newer, nothing to install.

```bash
python catalog/catalog.py "D:\path\to\your\archive"
```

Give it the folder you chose as the archive folder (the one holding the dated session folders).
It reads every `session.json`, prints how many files it found, and opens
`http://127.0.0.1:8765/` in your browser. Leave the terminal window open while you use it;
Ctrl+C there stops it.

## What it does

- **Filter** by type, resolution, shape, video length, model, month, mature flag, liked sessions,
  your own rating / pick / tags. Counts next to each choice show how many items it would give.
  Active filters appear as chips above the grid; click the × to drop one.
- **Search** prompts: several words narrow it down, `-word` leaves it out.
- **Versions**: a video saved in several resolutions shows once, as its best version. The buttons
  at the top switch to all versions, originals only or upscaled only.
- **Rate, pick, reject, tag** one item or thousands: tick tiles (Shift+click for a range, or
  "Select all matching"), then use the bar at the bottom or the keys. `?` lists the keys.
- **Single view**: click a tile. Arrow keys move, `1`–`5` rate, `P` pick, `X` reject, `T` tag.

## What it leaves alone

It never changes, moves or deletes your pictures, videos or `session.json` files. Everything it
adds is in one folder inside the archive, `_catalog/`:

- `catalog.db` — the index, plus your ratings, picks and tags. **Back this file up** if your marks
  matter to you. Deleting it loses the marks; the index itself is rebuilt on the next start.
- `thumbs/` — small previews, made by your browser the first time each item scrolls into view.
  Safe to delete.

Only this computer can reach the page (it listens on 127.0.0.1 and refuses other sites' requests).

After saving more sessions, click **Rescan** (or restart it). Marks are kept.

## Tests

```bash
python -m unittest catalog/test_catalog.py
```
