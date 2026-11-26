import json
import tempfile
import threading
import unittest
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import Request, urlopen

from wwp_preview import create_server


class StudioHttpTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.data = Path(self.tmp.name)
        self.server = create_server(0, [], [], data_dir=self.data, demo=True)
        self.addCleanup(self.server.server_close)
        thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(thread.join)
        self.addCleanup(self.server.shutdown)
        self.url = f'http://127.0.0.1:{self.server.server_port}'

    def save(self, body, revision=None, origin=None):
        data = json.dumps({'name':'test-art', 'body':body, 'revision':revision}).encode()
        req = Request(self.url+'/studio-api/skills/save', data=data, headers={
            'Content-Type':'application/json', 'X-Studio-Request':'1', 'Origin':origin or self.url})
        with urlopen(req) as res:
            return json.load(res)

    def test_edit_conflict_does_not_overwrite_external_skill(self):
        first = '---\nname: test-art\ndescription: test\n---\n\nFirst.'
        row = self.save(first)
        updated = self.save(first+' Updated.', row['revision'])
        self.assertNotEqual(row['revision'], updated['revision'])
        with self.assertRaises(HTTPError) as conflict:
            self.save(first+' Stale.', row['revision'])
        self.assertEqual(conflict.exception.code, 409)
        with urlopen(self.url+'/studio-api/skills/one?id=project/test-art') as res:
            self.assertEqual(json.load(res)['body'],first+' Updated.')

    def test_foreign_origin_cannot_mutate_project(self):
        with self.assertRaises(HTTPError) as denied:
            self.save('---\nname: test-art\ndescription: test\n---\n',origin='https://example.org')
        self.assertEqual(denied.exception.code, 403)
        self.assertFalse((self.data/'demo-project-skills').exists())

    def test_same_origin_browser_metadata_when_origin_is_withheld(self):
        for origin in (None, 'null'):
            with self.subTest(origin=origin):
                headers = {'Content-Type':'application/json', 'X-Studio-Request':'1',
                           'Sec-Fetch-Site':'same-origin'}
                if origin:
                    headers['Origin'] = origin
                name = 'ref-null' if origin else 'ref-omitted'
                body = f'---\nname: {name}\ndescription: test\n---\n\nVisual reference.'
                data = json.dumps({'name':name, 'body':body}).encode()
                req = Request(self.url+'/studio-api/skills/save', data=data, headers=headers)
                with urlopen(req) as response:
                    self.assertIn('revision', json.load(response))

    def test_withheld_origin_requires_same_origin_metadata_and_studio_marker(self):
        for site, marker in ((None, '1'), ('same-site', '1'), ('cross-site', '1'), ('same-origin', None)):
            with self.subTest(site=site, marker=marker):
                headers = {}
                if site:
                    headers['Sec-Fetch-Site'] = site
                if marker:
                    headers['X-Studio-Request'] = marker
                req = Request(self.url+'/studio-api/skills/save', data=b'{}', headers=headers)
                with self.assertRaises(HTTPError) as denied:
                    urlopen(req)
                self.assertEqual(denied.exception.code, 403)

    def test_session_proof_allows_save_without_origin_headers(self):
        with urlopen(self.url+'/studio-api/session') as response:
            token = json.load(response)['request_token']
        body = '---\nname: test-art\ndescription: test\n---\n\nReference.'
        data = json.dumps({'name':'test-art', 'body':body, '_studio_token':token}).encode()
        req = Request(self.url+'/studio-api/skills/save', data=data,
                      headers={'Content-Type':'application/json'})
        with urlopen(req) as response:
            self.assertIn('revision', json.load(response))

    def test_preview_and_studio_have_separate_entry_points(self):
        with urlopen(self.url+'/') as res:
            self.assertIn('创作工作台', res.read().decode())
        with urlopen(self.url+'/preview/index.html') as res:
            self.assertIn('模拟桌面', res.read().decode())
        with urlopen(self.url+'/studio-api/session') as res:
            self.assertTrue(json.load(res)['demo'])

    def test_visual_reference_saved_from_forwarded_workbench(self):
        fixture = {'id':'music_box', 'idea':'手摇八音盒发光粒子桌面'}
        create = Request(self.url+'/studio-api/pipeline/create', data=json.dumps(fixture).encode(),
                         headers={'Content-Type':'application/json', 'Origin':self.url, 'X-Studio-Request':'1'})
        detail_url = self.url+'/studio-api/pipeline/detail?id=music_box'
        with urlopen(create) as res:
            before = json.load(res)
        with urlopen(self.url+'/studio-api/session') as res:
            self.assertIsNone(res.headers.get('Access-Control-Allow-Origin'))
            proof = json.load(res)['request_token']
        address = 'https://www.xiaohongshu.com/discovery/item/example?source=webshare&xsec_token=fixture'
        headers = {'Content-Type':'application/json', 'X-Studio-Request':'1',
                   'Origin':'http://localhost:8080', 'Sec-Fetch-Site':'same-origin'}
        data = {'id':'music_box', 'token':before['token'], 'url':address, '_studio_token':'wrong-session'}
        def submit():
            req = Request(self.url+'/studio-api/pipeline/add-reference', data=json.dumps(data).encode(), headers=headers)
            with urlopen(req) as res:
                self.assertEqual(res.status, 200)
        with self.assertRaises(HTTPError) as denied:
            submit()
        self.assertEqual(denied.exception.code, 403)
        with urlopen(detail_url) as res:
            self.assertEqual(json.load(res)['token'], before['token'])
        data['_studio_token'] = proof
        submit()
        with urlopen(detail_url) as res:
            refs = json.load(res)['record']['plan']['references']
        self.assertIn(address, [ref['url'] for ref in refs])

    def test_two_workbenches_cannot_listen_on_the_same_port(self):
        with self.assertRaises(OSError):
            with create_server(self.server.server_port, [], [], data_dir=self.data, demo=True):
                pass
