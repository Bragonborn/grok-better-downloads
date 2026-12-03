"""python -m unittest catalog/test_catalog.py"""
import importlib.util
import json
import tempfile
import unittest
from pathlib import Path
from urllib.parse import parse_qs

# Loaded by path: from the repository root, "import catalog" would find this folder instead of catalog.py.
_spec = importlib.util.spec_from_file_location('catalog_tool', Path(__file__).resolve().parent / 'catalog.py')
catalog = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(catalog)


def make_archive(root):
    folder = root / '2026-01-31_a-red-boat_1a2b3c4d'
    folder.mkdir()
    items = [
        {'assetId': 'img1', 'variant': '', 'kind': 'image', 'prompt': 'a red boat', 'width': 832, 'height': 1248, 'mature': False,
         'fileName': '0001_image_img1.jpg', 'status': 'saved', 'seq': 1, 'createTime': '2026-01-31T12:00:00.000Z'},
        {'assetId': 'vid1', 'variant': '', 'kind': 'video', 'prompt': 'the boat sails', 'width': 848, 'height': 480, 'durationSeconds': 6,
         'fileName': '0002_video_vid1.mp4', 'status': 'saved', 'seq': 2, 'sourceAssetIds': ['img1'], 'createTime': '2026-01-31T12:05:00.000Z'},
        {'assetId': 'vid1', 'variant': '1080_hd', 'kind': 'video', 'prompt': 'the boat sails', 'width': None, 'height': None,
         'fileName': '0002_video_vid1_1080_hd.mp4', 'status': 'saved', 'seq': 2},
        {'assetId': 'lost', 'variant': '', 'kind': 'image', 'fileName': '0003_image_lost.jpg', 'status': 'failed', 'seq': 3},
        {'assetId': 'nofile', 'variant': '', 'kind': 'image', 'fileName': '0004_image_nofile.jpg', 'status': 'saved', 'seq': 4},
    ]
    for it in items[:3]:
        (folder / it['fileName']).write_bytes(b'x' * 10)
    (folder / 'session.json').write_text(json.dumps({'schemaVersion': 3, 'tool': 'grok-imagine', 'sessionId': 'sess-1', 'title': 'Boats',
                                                     'starred': True, 'items': items}), encoding='utf-8')
    (root / 'broken').mkdir()
    (root / 'broken' / 'session.json').write_text('{nope', encoding='utf-8')
    (root / '_debug').mkdir()


class CatalogTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        make_archive(self.root)
        self.db = catalog.connect(':memory:')
        self.db.executescript(catalog.SCHEMA)
        self.count, self.unreadable = catalog.scan(self.root, self.db)

    def tearDown(self):
        self.db.close()
        self.tmp.cleanup()

    def total(self, query=''):
        return catalog.list_items(self.db, parse_qs(query))['total']

    def test_scan_indexes_saved_files_only_and_reports_unreadable_sessions(self):
        self.assertEqual(self.count, 3)  # not the failed one, not the one whose file is missing
        self.assertEqual(len(self.unreadable), 1)
        self.assertTrue(self.unreadable[0].startswith('broken'))

    def test_versions_of_one_video(self):
        self.assertEqual([self.total(), self.total('variants=all'), self.total('variants=original'), self.total('variants=upscaled')], [2, 3, 2, 1])
        best_video = catalog.list_items(self.db, parse_qs('kind=video'))['items'][0]
        self.assertEqual(best_video['variant'], '1080_hd')
        detail = catalog.item_detail(self.db, best_video['id'])
        self.assertEqual([v['variant'] for v in detail['versions']], ['', '1080_hd'])
        self.assertEqual((detail['res'], detail['orient'], detail['duration'], detail['sources']), ('1080', 'landscape', 6, ['img1']))

    def test_search_and_filters(self):
        self.assertEqual(self.total('q=boat'), 2)
        self.assertEqual(self.total('q=boat+-sails'), 1)
        self.assertEqual(self.total('q=100%25'), 0)  # % is text to find, not a wildcard
        self.assertEqual(self.total('kind=image&orient=portrait'), 1)
        self.assertEqual(self.total('kind=image&kind=video'), 2)
        self.assertEqual(self.total('starred=1'), 2)
        self.assertEqual(self.total('dur=6-10'), 1)

    def test_marks_survive_a_rescan_and_drive_the_filters(self):
        image = catalog.list_items(self.db, parse_qs('kind=image'))['items'][0]['id']
        self.assertEqual(catalog.apply_marks(self.db, {'ids': [image], 'rating': 9, 'flag': 'pick', 'add': ['  Sea   View ']})['changed'], 1)
        self.assertEqual(catalog.apply_marks(self.db, {'filter': 'kind=video', 'add': ['clip'], 'flag': 'bogus'})['changed'], 1)
        catalog.scan(self.root, self.db)
        self.assertEqual([self.total('rating=5'), self.total('flag=pick'), self.total('tag=sea+view'), self.total('tag=clip'), self.total('untagged=1')], [1, 1, 1, 1, 0])
        facets = catalog.list_facets(self.db, parse_qs('kind=image'))
        self.assertEqual(sorted(map(tuple, facets['kind'])), [('image', 1), ('video', 1)])  # a facet's own counts show the alternatives
        self.assertEqual(facets['tag'], [['sea view', 1]])
        catalog.apply_marks(self.db, {'ids': [image], 'remove': ['sea view'], 'rating': 0})
        self.assertEqual([self.total('tag=sea+view'), self.total('rating=0')], [0, 2])

    def test_a_file_deleted_from_disk_leaves_the_index_but_keeps_its_marks(self):
        image = catalog.list_items(self.db, parse_qs('kind=image'))['items'][0]['id']
        catalog.apply_marks(self.db, {'ids': [image], 'rating': 3})
        gone = self.root / '2026-01-31_a-red-boat_1a2b3c4d' / '0001_image_img1.jpg'
        gone.unlink()
        self.assertEqual(catalog.scan(self.root, self.db)[0], 2)
        gone.write_bytes(b'x')
        catalog.scan(self.root, self.db)
        self.assertEqual(self.total('rating=3'), 1)


if __name__ == '__main__':
    unittest.main()
