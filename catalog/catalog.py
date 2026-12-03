#!/usr/bin/env python3
"""Browse, filter, rate and tag an archive of AI-made pictures and videos.

Reads the session.json folders written by the Grok Imagine Archiver (format/README.md), keeps an index
in <archive>/_catalog/catalog.db and serves a local web page. Standard library only, nothing to install.

    python catalog.py "D:/path/to/archive"

It never changes, moves or deletes the archive's own files. Ratings, picks and tags live in the index
and are kept when the archive is scanned again.
"""
import argparse
import json
import re
import sqlite3
import sys
import threading
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

HERE = Path(__file__).resolve().parent
TYPES = {'.mp4': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime', '.jpg': 'image/jpeg',
         '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.gif': 'image/gif'}
MAX_THUMB_BYTES = 400_000
MAX_PAGE = 500

SCHEMA = """
CREATE TABLE IF NOT EXISTS items (
  id INTEGER PRIMARY KEY, key TEXT UNIQUE NOT NULL, missing INTEGER NOT NULL DEFAULT 0,
  tool TEXT, session_id TEXT, session_title TEXT, folder TEXT, starred INTEGER,
  asset_id TEXT, variant TEXT, vrank INTEGER, best INTEGER NOT NULL DEFAULT 1,
  kind TEXT, generation TEXT, created TEXT, prompt TEXT, enhanced TEXT, model TEXT,
  width INTEGER, height INTEGER, duration REAL, mature TEXT, orient TEXT, res TEXT, dur TEXT,
  file TEXT, size INTEGER, seq INTEGER, settings TEXT, sources TEXT, text TEXT);
CREATE INDEX IF NOT EXISTS items_asset ON items (tool, session_id, asset_id);
CREATE INDEX IF NOT EXISTS items_created ON items (created);
-- What the user adds. Keyed by the item's stable key, never by row id, so a new scan cannot lose it.
CREATE TABLE IF NOT EXISTS marks (key TEXT PRIMARY KEY, rating INTEGER NOT NULL DEFAULT 0, flag TEXT NOT NULL DEFAULT '', note TEXT NOT NULL DEFAULT '');
CREATE TABLE IF NOT EXISTS tags (key TEXT NOT NULL, tag TEXT NOT NULL, PRIMARY KEY (key, tag));
CREATE INDEX IF NOT EXISTS tags_tag ON tags (tag);
"""
COLUMNS = ('key tool session_id session_title folder starred asset_id variant vrank kind generation created prompt '
           'enhanced model width height duration mature orient res dur file size seq settings sources text').split()


def connect(db_path):
    db = sqlite3.connect(db_path, timeout=30)
    db.row_factory = sqlite3.Row
    db.execute('PRAGMA journal_mode=WAL')
    return db


def variant_rank(variant):
    """Orders the versions of one video: original 0, 'hd' 720, '1080_hd' 1080."""
    if not variant:
        return 0
    m = re.match(r'(\d+)', variant)
    return int(m.group(1)) if m else 720


def res_bucket(width, height, vrank):
    short = min(width, height) if width and height else (vrank or 0)
    if not short:
        return ''
    return '480' if short < 700 else '720' if short < 1000 else '1080' if short < 1400 else '1440'


def dur_bucket(seconds):
    if seconds is None:
        return ''
    return '0-5' if seconds <= 5 else '6-10' if seconds <= 10 else '11-15' if seconds <= 15 else '16+'


def orientation(width, height):
    if not width or not height:
        return ''
    ratio = width / height
    return 'square' if 0.95 <= ratio <= 1.05 else 'landscape' if ratio > 1 else 'portrait'


def rows_for_session(folder, session):
    """One row per saved file of a session.json. Upscaled versions inherit what only the original states."""
    tool = session.get('tool') or 'grok-imagine'
    sid = str(session.get('sessionId') or session.get('conversationId') or folder.name)
    items = [i for i in session.get('items') or [] if isinstance(i, dict) and i.get('fileName') and i.get('assetId')]
    originals = {i['assetId']: i for i in items if not i.get('variant')}
    rows = []
    for it in items:
        path = folder / str(it['fileName'])
        if it.get('status') not in (None, 'saved') or not path.is_file():
            continue
        base = originals.get(it['assetId'], it)
        variant = it.get('variant') or ''
        vrank = variant_rank(variant)
        width, height = it.get('width'), it.get('height')  # an upscaled version does not state its own size
        shape = (width or base.get('width'), height or base.get('height'))
        def own_or_base(field):  # an upscaled version may leave out what the original already says
            return it[field] if it.get(field) not in (None, '', [], {}) else base.get(field)

        duration, mature = own_or_base('durationSeconds'), own_or_base('mature')
        prompt, enhanced = own_or_base('prompt') or '', own_or_base('enhancedPrompt') or ''
        title, model = session.get('title') or '', own_or_base('model') or ''
        rows.append({
            'key': f"{tool}|{sid}|{it['assetId']}|{variant}", 'tool': tool, 'session_id': sid, 'session_title': title,
            'folder': folder.name, 'starred': 1 if session.get('starred') else 0, 'asset_id': it['assetId'],
            'variant': variant, 'vrank': vrank, 'kind': it.get('kind') or '', 'generation': own_or_base('generation') or '',
            'created': own_or_base('createTime') or session.get('createTime') or session.get('startTime') or '',
            'prompt': prompt, 'enhanced': enhanced, 'model': model, 'width': width, 'height': height,
            'duration': duration, 'mature': '' if mature is None else ('yes' if mature else 'no'),
            'orient': orientation(*shape), 'res': res_bucket(width, height, vrank),
            'dur': dur_bucket(duration) if it.get('kind') == 'video' else '', 'file': str(it['fileName']),
            'size': it.get('sizeBytes') or path.stat().st_size, 'seq': it.get('seq') or 0,
            'settings': json.dumps(own_or_base('settings') or {}), 'sources': json.dumps(own_or_base('sourceAssetIds') or []),
            'text': ' '.join((prompt, enhanced, title, model)).lower(),
        })
    return rows


def scan(root, db):
    """Brings the index in line with the folders on disk. Returns (files indexed, sessions that could not be read)."""
    unreadable = []
    upsert = (f"INSERT INTO items ({','.join(COLUMNS)}, missing) VALUES ({','.join(':' + c for c in COLUMNS)}, 0) "
              f"ON CONFLICT(key) DO UPDATE SET {','.join(f'{c}=excluded.{c}' for c in COLUMNS[1:])}, missing=0")
    with db:
        db.execute('UPDATE items SET missing=1')
        for sj in sorted(root.glob('*/session.json')):
            try:
                session = json.loads(sj.read_text(encoding='utf-8'))
                rows = rows_for_session(sj.parent, session)
            except (OSError, ValueError, TypeError, AttributeError, KeyError) as e:
                unreadable.append(f'{sj.parent.name}: {e}')
                continue
            db.executemany(upsert, rows)
        # Of the versions of one picture or video, the highest-resolution one saved is "best".
        db.execute("""UPDATE items SET best = (vrank = (SELECT MAX(j.vrank) FROM items j WHERE j.missing=0
                      AND j.tool=items.tool AND j.session_id=items.session_id AND j.asset_id=items.asset_id))
                      WHERE missing=0""")
    return db.execute('SELECT COUNT(*) FROM items WHERE missing=0').fetchone()[0], unreadable


# ---- filtering -------------------------------------------------------------------------------------------------

FACETS = {  # name -> SQL expression; all are text except rating
    'kind': 'i.kind', 'model': 'i.model', 'gen': 'i.generation', 'orient': 'i.orient', 'res': 'i.res', 'dur': 'i.dur',
    'tool': 'i.tool', 'month': 'substr(i.created,1,7)', 'mature': 'i.mature', 'flag': "COALESCE(m.flag,'')",
    'rating': 'COALESCE(m.rating,0)',
}
SORTS = {
    'new': 'i.created DESC, i.session_id, i.seq, i.vrank', 'old': 'i.created, i.session_id, i.seq, i.vrank',
    'big': 'i.size DESC', 'long': 'i.duration DESC, i.created DESC', 'rating': 'COALESCE(m.rating,0) DESC, i.created DESC',
    'session': 'i.folder, i.seq, i.vrank',
}
FROM = 'FROM items i LEFT JOIN marks m ON m.key = i.key'


def build_where(q, skip=None):
    """q: dict of lists (parse_qs). skip: a facet to leave out, so its own counts show the alternatives."""
    w, a = ['i.missing=0'], []
    for name, col in FACETS.items():
        vals = q.get(name)
        if not vals or name == skip:
            continue
        if name == 'rating':
            vals = [int(v) for v in vals if v.lstrip('-').isdigit()]
        w.append(f"{col} IN ({','.join('?' * len(vals))})")
        a += vals
    variants = (q.get('variants') or ['best'])[0]
    if variants == 'best':
        w.append('i.best=1')
    elif variants == 'original':
        w.append("i.variant=''")
    elif variants == 'upscaled':
        w.append("i.variant!=''")
    if skip != 'tag':
        for tag in q.get('tag') or []:
            w.append('EXISTS (SELECT 1 FROM tags t WHERE t.key=i.key AND t.tag=?)')
            a.append(tag)
    for tag in q.get('nottag') or []:
        w.append('NOT EXISTS (SELECT 1 FROM tags t WHERE t.key=i.key AND t.tag=?)')
        a.append(tag)
    if q.get('untagged'):
        w.append('NOT EXISTS (SELECT 1 FROM tags t WHERE t.key=i.key)')
    if q.get('starred'):
        w.append('i.starred=1')
    for name, col in (('session', 'i.session_id'), ('asset', 'i.asset_id')):
        if q.get(name):
            w.append(f'{col}=?')
            a.append(q[name][0])
    for term in ' '.join(q.get('q') or []).lower().split():
        negate = term.startswith('-') and len(term) > 1
        like = '%' + (term[1:] if negate else term).replace('\\', '\\\\').replace('%', '\\%').replace('_', '\\_') + '%'
        w.append(f"i.text {'NOT ' if negate else ''}LIKE ? ESCAPE '\\'")
        a.append(like)
    return ' AND '.join(w), a


def list_items(db, q):
    where, args = build_where(q)
    total = db.execute(f'SELECT COUNT(*) {FROM} WHERE {where}', args).fetchone()[0]
    sort = (q.get('sort') or ['new'])[0]
    if sort == 'random':
        seed = int((q.get('seed') or ['1'])[0] or 1) % 100000
        order = f'((i.id * 7919 + {seed}) * 104729) % 1000003'
    else:
        order = SORTS.get(sort, SORTS['new'])
    limit = max(1, min(MAX_PAGE, int((q.get('limit') or ['150'])[0])))
    offset = max(0, int((q.get('offset') or ['0'])[0]))
    rows = db.execute(
        f"""SELECT i.id, i.kind, i.variant, i.width, i.height, i.duration, i.session_id, i.asset_id, i.created,
                   COALESCE(m.rating,0) AS rating, COALESCE(m.flag,'') AS flag,
                   (SELECT group_concat(tag, char(31)) FROM tags t WHERE t.key=i.key) AS tags
            {FROM} WHERE {where} ORDER BY {order}, i.id LIMIT ? OFFSET ?""", args + [limit, offset]).fetchall()
    items = [dict(r, tags=sorted(r['tags'].split('\x1f')) if r['tags'] else []) for r in rows]
    return {'total': total, 'items': items}


def list_facets(db, q):
    out = {}
    for name, col in FACETS.items():
        where, args = build_where(q, skip=name)
        out[name] = [list(r) for r in db.execute(f'SELECT {col} AS v, COUNT(*) {FROM} WHERE {where} GROUP BY v ORDER BY COUNT(*) DESC', args)]
    out['month'].sort(key=lambda r: r[0] or '', reverse=True)
    where, args = build_where(q, skip='tag')
    out['tag'] = [list(r) for r in db.execute(
        f'SELECT t.tag, COUNT(*) {FROM} JOIN tags t ON t.key=i.key WHERE {where} GROUP BY t.tag ORDER BY COUNT(*) DESC, t.tag', args)]
    out['alltags'] = [r[0] for r in db.execute('SELECT DISTINCT tag FROM tags ORDER BY tag')]
    where, args = build_where({k: v for k, v in q.items() if k != 'variants'} | {'variants': ['all']})
    out['variants'] = dict(db.execute(
        f"SELECT 'all', COUNT(*) {FROM} WHERE {where} UNION ALL SELECT 'best', COUNT(*) {FROM} WHERE {where} AND i.best=1 "
        f"UNION ALL SELECT 'original', COUNT(*) {FROM} WHERE {where} AND i.variant='' "
        f"UNION ALL SELECT 'upscaled', COUNT(*) {FROM} WHERE {where} AND i.variant!=''", args * 4).fetchall())
    return out


def item_detail(db, item_id):
    r = db.execute(f"SELECT i.*, COALESCE(m.rating,0) AS rating, COALESCE(m.flag,'') AS flag, COALESCE(m.note,'') AS note {FROM} WHERE i.id=?", (item_id,)).fetchone()
    if not r:
        return None
    d = {k: r[k] for k in r.keys() if k != 'text'}
    d['settings'], d['sources'] = json.loads(d['settings'] or '{}'), json.loads(d['sources'] or '[]')
    d['tags'] = [t[0] for t in db.execute('SELECT tag FROM tags WHERE key=? ORDER BY tag', (r['key'],))]
    d['versions'] = [dict(v) for v in db.execute(
        'SELECT id, variant, size FROM items WHERE missing=0 AND tool=? AND session_id=? AND asset_id=? ORDER BY vrank',
        (r['tool'], r['session_id'], r['asset_id']))]
    d['in_session'] = db.execute('SELECT COUNT(*) FROM items WHERE missing=0 AND best=1 AND tool=? AND session_id=?', (r['tool'], r['session_id'])).fetchone()[0]
    return d


def clean_tag(tag):
    return re.sub(r'\s+', ' ', str(tag)).strip().lower()[:60]


def apply_marks(db, body):
    """body: {ids:[...]} or {filter:'querystring'}, plus any of rating, flag, add[], remove[], note."""
    if body.get('filter') is not None:
        where, args = build_where(parse_qs(str(body['filter'])))
        keys = [r[0] for r in db.execute(f'SELECT i.key {FROM} WHERE {where}', args)]
    else:
        ids = [int(i) for i in body.get('ids') or []]
        keys = [r[0] for r in db.execute(f"SELECT key FROM items WHERE id IN ({','.join('?' * len(ids))})", ids)] if ids else []
    with db:
        for field in ('rating', 'flag', 'note'):
            if field not in body:
                continue
            value = body[field]
            if field == 'rating':
                value = max(0, min(5, int(value)))
            elif field == 'flag':
                value = value if value in ('pick', 'reject') else ''
            else:
                value = str(value)[:2000]
            db.executemany(f'INSERT INTO marks (key, {field}) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET {field}=excluded.{field}', [(k, value) for k in keys])
        for tag in filter(None, map(clean_tag, body.get('add') or [])):
            db.executemany('INSERT OR IGNORE INTO tags (key, tag) VALUES (?, ?)', [(k, tag) for k in keys])
        for tag in filter(None, map(clean_tag, body.get('remove') or [])):
            db.executemany('DELETE FROM tags WHERE key=? AND tag=?', [(k, tag) for k in keys])
    return {'changed': len(keys)}


# ---- web server ------------------------------------------------------------------------------------------------

def make_handler(root, db_path, thumbs):
    local = threading.local()
    scan_lock = threading.Lock()

    def db():
        if not hasattr(local, 'db'):
            local.db = connect(db_path)
        return local.db

    class Handler(BaseHTTPRequestHandler):
        protocol_version = 'HTTP/1.1'

        def log_message(self, *args):
            pass

        def send(self, status, body=b'', ctype='application/json', extra=None):
            if isinstance(body, (dict, list)):
                body = json.dumps(body).encode()
            self.send_response(status)
            self.send_header('Content-Type', ctype)
            self.send_header('Content-Length', str(len(body)))
            for k, v in (extra or {}).items():
                self.send_header(k, v)
            self.end_headers()
            if self.command != 'HEAD':
                self.wfile.write(body)

        def allowed(self, write=False):
            # Only this computer's own browser, on this page: no other site may read the archive or change marks.
            host = (self.headers.get('Host') or '').rsplit(':', 1)[0]
            if host not in ('127.0.0.1', 'localhost'):
                return False
            return not write or self.headers.get('X-Catalog') == '1'

        def body(self, limit):
            length = int(self.headers.get('Content-Length') or 0)
            if length < 0 or length > limit:
                return None
            return self.rfile.read(length)

        def do_GET(self):
            if not self.allowed():
                return self.send(403, {'error': 'forbidden'})
            url = urlsplit(self.path)
            q = parse_qs(url.query)
            try:
                if url.path == '/':
                    return self.send(200, (HERE / 'ui.html').read_bytes(), 'text/html; charset=utf-8', {'Cache-Control': 'no-store'})
                if url.path == '/api/items':
                    return self.send(200, list_items(db(), q))
                if url.path == '/api/facets':
                    return self.send(200, list_facets(db(), q))
                if url.path == '/api/item':
                    d = item_detail(db(), int(q.get('id', ['0'])[0]))
                    return self.send(200, d) if d else self.send(404, {'error': 'not found'})
                m = re.fullmatch(r'/(media|thumb)/(\d+)', url.path)
                if m and m.group(1) == 'thumb':
                    f = thumbs / f'{m.group(2)}.jpg'
                    return self.send_file(f, 'image/jpeg', 'max-age=604800') if f.is_file() else self.send(404, b'', 'text/plain')
                if m:
                    r = db().execute('SELECT folder, file FROM items WHERE id=? AND missing=0', (int(m.group(2)),)).fetchone()
                    f = (root / r['folder'] / r['file']).resolve() if r else None
                    if not f or root not in f.parents or not f.is_file():
                        return self.send(404, b'', 'text/plain')
                    return self.send_file(f, TYPES.get(f.suffix.lower(), 'application/octet-stream'), 'max-age=3600')
                return self.send(404, {'error': 'not found'})
            except (ValueError, sqlite3.Error) as e:
                return self.send(400, {'error': str(e)})
            except (BrokenPipeError, ConnectionError):
                pass  # the browser stopped a video or thumbnail download; nothing to do

        do_HEAD = do_GET

        def send_file(self, path, ctype, cache):
            size = path.stat().st_size
            start, end = 0, size - 1
            m = re.fullmatch(r'bytes=(\d*)-(\d*)', self.headers.get('Range') or '')
            if m and (m.group(1) or m.group(2)):  # videos are fetched and seeked in ranges
                if m.group(1):
                    start, end = int(m.group(1)), min(int(m.group(2)) if m.group(2) else end, end)
                else:
                    start = max(0, size - int(m.group(2)))
                if start > end or start >= size:
                    return self.send(416, b'', ctype, {'Content-Range': f'bytes */{size}'})
            partial = bool(m and (m.group(1) or m.group(2)))
            self.send_response(206 if partial else 200)
            self.send_header('Content-Type', ctype)
            self.send_header('Accept-Ranges', 'bytes')
            self.send_header('Cache-Control', cache)
            self.send_header('Content-Length', str(end - start + 1))
            if partial:
                self.send_header('Content-Range', f'bytes {start}-{end}/{size}')
            self.end_headers()
            if self.command == 'HEAD':
                return
            with open(path, 'rb') as f:
                f.seek(start)
                left = end - start + 1
                while left > 0:
                    chunk = f.read(min(262144, left))
                    if not chunk:
                        break
                    self.wfile.write(chunk)
                    left -= len(chunk)

        def do_POST(self):
            if not self.allowed(write=True):
                return self.send(403, {'error': 'forbidden'})
            url = urlsplit(self.path)
            try:
                m = re.fullmatch(r'/thumb/(\d+)', url.path)
                if m:  # the page makes thumbnails itself (the browser can decode everything) and stores them here
                    data = self.body(MAX_THUMB_BYTES)
                    if not data or data[:2] != b'\xff\xd8':
                        return self.send(400, {'error': 'not a JPEG, or too large'})
                    (thumbs / f'{m.group(1)}.jpg').write_bytes(data)
                    return self.send(200, {'ok': True})
                raw = self.body(5_000_000)
                body = json.loads(raw or b'{}')
                if url.path == '/api/mark':
                    return self.send(200, apply_marks(db(), body))
                if url.path == '/api/rescan':
                    with scan_lock:
                        count, unreadable = scan(root, db())
                    return self.send(200, {'items': count, 'unreadable': unreadable})
                return self.send(404, {'error': 'not found'})
            except (ValueError, TypeError, sqlite3.Error) as e:
                return self.send(400, {'error': str(e)})
            except (BrokenPipeError, ConnectionError):
                pass

    return Handler


def main(argv=None):
    ap = argparse.ArgumentParser(description='Browse, filter, rate and tag an archive of AI-made pictures and videos.')
    ap.add_argument('archive', help='the archive folder (the one holding the session folders and index.csv)')
    ap.add_argument('--port', type=int, default=8765)
    ap.add_argument('--no-open', action='store_true', help='do not open the browser')
    args = ap.parse_args(argv)
    root = Path(args.archive).expanduser().resolve()
    if not root.is_dir():
        sys.exit(f'Not a folder: {root}')
    store = root / '_catalog'
    thumbs = store / 'thumbs'
    thumbs.mkdir(parents=True, exist_ok=True)
    db_path = store / 'catalog.db'
    db = connect(db_path)
    db.executescript(SCHEMA)
    print(f'Reading {root} ...', flush=True)
    count, unreadable = scan(root, db)
    db.close()
    print(f'{count} files indexed.' + (f' {len(unreadable)} session folders could not be read:' if unreadable else ''))
    for line in unreadable[:20]:
        print('  ' + line)
    if not count:
        print('No saved files found. Point this at the folder that contains the dated session folders.')
    server = ThreadingHTTPServer(('127.0.0.1', args.port), make_handler(root, db_path, thumbs))
    url = f'http://127.0.0.1:{args.port}/'
    print(f'Open {url}   (Ctrl+C here to stop)', flush=True)
    if not args.no_open:
        webbrowser.open(url)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print('\nStopped.')


if __name__ == '__main__':
    main()
