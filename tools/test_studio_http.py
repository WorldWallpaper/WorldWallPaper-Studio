import json
import tempfile
import threading
import unittest
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import Request, urlopen

from wwp_preview import create_server
from workbench import pipeline as _pipeline_mod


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

    def test_ai_settings_require_browser_and_session(self):
        from unittest.mock import patch
        headers = {"Origin": self.url, "X-Studio-Request": "1"}
        api = self.url + "/studio-api/ai_settings/"
        with self.assertRaises(HTTPError) as denied:
            urlopen(api + "view")
        self.assertEqual(denied.exception.code, 403)
        body = {"slot": "chat", "provider": "custom", "revision": "", "model": "test",
                "base": "https://example.invalid/v1", "key": "dummy-secret"}
        with patch.object(Path, "home", return_value=self.data):
            with self.assertRaises(HTTPError) as denied:
                urlopen(Request(api + "save", data=json.dumps(body).encode(), headers=headers))
            self.assertEqual(denied.exception.code, 403)
            body["_studio_token"] = self.server.studio.request_token
            with self.assertRaises(HTTPError) as denied:
                urlopen(Request(api + "save", data=json.dumps(body).encode(),
                                headers={**headers, "Origin": "https://foreign.invalid"}))
            self.assertEqual(denied.exception.code, 403)
            with urlopen(Request(api + "save", data=json.dumps(body).encode(), headers=headers)) as res:
                self.assertEqual(res.headers.get("Cache-Control"), "no-store")
                self.assertNotIn(b"dummy-secret", res.read())
            with urlopen(Request(api + "view", headers=headers)) as res:
                view = json.load(res)
                self.assertTrue(view["chat"]["has_key"])
                self.assertNotIn("dummy-secret", json.dumps(view))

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
        # Fixture via internal API (no user-facing pipeline/create route).
        before = _pipeline_mod.create_from_idea(self.server.studio, "手摇八音盒发光粒子桌面", "music_box")
        detail_url = self.url+'/studio-api/pipeline/detail?id=music_box'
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

    # --- B-B12: agent-tools auth channels (minimal three) ---
    # Timeout contracts are intentionally NOT asserted here (design §B-B12):
    # gateway 180s urlopen (agent_gateway.py) vs sidecar 170s turn timeout
    # (session.ts) — that pairing is timing-sensitive; only the auth/header
    # contract is pinned.

    def _agent_tools_post(self, body, headers=None, token_via_body=True):
        data = {'conversation_id': 'conv_b12', 'params': {}}
        if token_via_body:
            data['_studio_token'] = body
        req = Request(self.url + '/studio-api/agent-tools/list_wallpapers',
                      data=json.dumps(data).encode(),
                      headers={'Content-Type': 'application/json', **(headers or {})})
        with urlopen(req) as res:
            return json.load(res)

    def test_agent_tools_requires_valid_token_or_trusted_headers(self):
        with urlopen(self.url + '/studio-api/session') as res:
            token = json.load(res)['request_token']
        # No token, no trusted headers -> 403 (server.py dual-channel gate).
        with self.assertRaises(HTTPError) as denied:
            self._agent_tools_post(None, token_via_body=False)
        self.assertEqual(denied.exception.code, 403)
        # Wrong token -> 403.
        with self.assertRaises(HTTPError) as denied:
            self._agent_tools_post('wrong-token')
        self.assertEqual(denied.exception.code, 403)
        # Correct _studio_token (sidecar callback path) -> allowed.
        ok = self._agent_tools_post(token)
        self.assertTrue(ok['ok'])
        # Trusted browser headers (X-Studio-Request + same-origin) -> allowed.
        ok2 = self._agent_tools_post(None, headers={
            'X-Studio-Request': '1', 'Origin': self.url, 'Sec-Fetch-Site': 'same-origin',
        }, token_via_body=False)
        self.assertTrue(ok2['ok'])

    def test_agent_tools_token_stripped_before_service(self):
        # _studio_token is pop()ed in server.handle before service.post, so
        # it must never reach tool params validation (list_wallpapers has no
        # wid/patch params and would not care — success proves no leak path
        # turned the token into a params key error).
        with urlopen(self.url + '/studio-api/session') as res:
            token = json.load(res)['request_token']
        res = self._agent_tools_post(token)
        self.assertTrue(res['ok'], res)
        self.assertIn('data', res)

    def test_gateway_payload_carries_stable_skill_catalog(self):
        # H-05 (1): the gateway prompt payload carries `skills` from the
        # same _skill_catalog source list_skills serves (stable order),
        # and the sidecar reads body.skills into hints. Pin literals on
        # both sides so a rename breaks loudly here.
        from pathlib import Path as _P
        repo = _P(__file__).resolve().parent
        gateway_src = (repo / 'workbench' / 'agent_gateway.py').read_text(encoding='utf-8')
        self.assertIn('"skills": agent_tools._skill_catalog(ctx)', gateway_src)
        index_src = (repo / 'agent-sidecar' / 'src' / 'index.ts').read_text(encoding='utf-8')
        self.assertIn('body.skills', index_src)
        self.assertIn('skills:', index_src)

    def test_sidecar_token_header_required_when_configured(self):
        # Contract pin: the gateway always sends X-WWP-Sidecar-Token when a
        # token exists (agent_gateway.py headers), and the TS side checks
        # sidecarRequestAllowed() against the same header name. Assert the
        # literal header name on both sides so a rename breaks loudly here.
        from pathlib import Path as _P
        repo = _P(__file__).resolve().parent
        gateway_src = (repo / 'workbench' / 'agent_gateway.py').read_text(encoding='utf-8')
        self.assertIn('X-WWP-Sidecar-Token', gateway_src)
        index_src = (repo / 'agent-sidecar' / 'src' / 'index.ts').read_text(encoding='utf-8')
        self.assertIn('x-wwp-sidecar-token', index_src)

    def test_two_workbenches_cannot_listen_on_the_same_port(self):
        with self.assertRaises(OSError):
            with create_server(self.server.server_port, [], [], data_dir=self.data, demo=True):
                pass
