import json
import tempfile
import threading
import unittest
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import urlopen

import wwp_preview


class PreviewServerTest(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        source = Path(self.directory.name) / 'test_src'
        source.mkdir()
        (source / 'index.html').write_text(
            '<!doctype html><html><head><script src="./scene.js"></script></head></html>',
            encoding='utf-8',
        )
        self.script = source / 'scene.js'
        self.script.write_text('window.wwpStepView = () => {};', encoding='utf-8')
        self.server = wwp_preview.create_server(0, [source], [])
        self.addCleanup(self.server.server_close)
        self.worker = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.worker.start()
        self.addCleanup(self.worker.join)
        self.addCleanup(self.server.shutdown)
        self.url = f'http://127.0.0.1:{self.server.server_port}'
        with urlopen(self.url + '/api/scenes') as response:
            catalog = json.load(response)
        self.custom = next(scene for scene in catalog if scene['label'] == 'test_src')
        self.sample = next(scene for scene in catalog if scene['label'] == '情境实验室 · Context Lab'
                           and scene['kind'] == 'package')
        self.native = next(scene for scene in catalog if scene['type'] == 'star_signal_2d5')

    def test_bootstrap_precedes_wallpaper_scripts(self):
        with urlopen(self.url + self.custom['url']) as response:
            html = response.read().decode('utf-8')
            self.assertLess(html.index('/preview/host.js'), html.index('./scene.js'))
            self.assertIn("default-src 'none'", response.headers['Content-Security-Policy'])

    def test_source_edits_are_served_without_restarting(self):
        self.script.write_text('window.wwpStepView = () => 42;', encoding='utf-8')
        script_url = self.url + self.custom['url'].replace('index.html', 'scene.js')
        with urlopen(script_url) as response:
            self.assertEqual(response.read(), b'window.wwpStepView = () => 42;')
            self.assertIn('javascript', response.headers['Content-Type'])
            self.assertEqual(response.headers['Access-Control-Allow-Origin'], '*')

    def test_signed_sample_available_and_native_sample_identified(self):
        with urlopen(self.url + self.sample['url']) as response:
            self.assertIn(b'wwpUpdateContext', response.read())
        self.assertIsNone(self.native['url'])

    def test_scene_cannot_read_files_outside_its_source(self):
        secret = Path(self.directory.name) / 'outside.txt'
        secret.write_text('outside', encoding='utf-8')
        bad_url = self.url + self.custom['url'].replace('index.html', '%2e%2e/outside.txt')
        with self.assertRaises(HTTPError) as error:
            urlopen(bad_url)
        self.assertEqual(error.exception.code, 404)


if __name__ == '__main__':
    unittest.main()
