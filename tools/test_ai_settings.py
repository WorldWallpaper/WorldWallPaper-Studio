"""Offline tests for Studio AI settings. No vendor requests or user credentials."""
import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory
import threading
import unittest
from unittest.mock import patch
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from workbench import agent_gateway as gateway, ai_settings as settings, pipeline
from workbench.server import Conflict, Context


class ModelServer(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_GET(self):
        self.server.seen.append((self.path, self.headers.get("Authorization")))
        self.send_response(self.server.code)
        if self.server.code == 302:
            self.send_header("Location", "/another-host")
        self.end_headers()
        self.wfile.write(b'{"data":[{"id":"test-model"}]}')


class SettingsTests(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        home = Path(tmp.name)
        self.ctx = Context(home, home / "studio")
        override = patch.object(Path, "home", return_value=home)
        override.start()
        self.addCleanup(override.stop)
        self.api = dict(slot="chat", provider="custom", model="test-model",
                        base="https://example.org/v1", key="test-dummy", revision="")

    def call(self, route="save", **changes):
        return settings.post(self.ctx, route, {**self.api, **changes})

    def test_isolation_and_redaction(self):
        view = self.call()
        self.assertTrue(view["chat"]["has_key"])
        self.assertNotIn("test-dummy", json.dumps(view))
        with self.assertRaises(Conflict):
            self.call(slot="image")
        view = self.call(slot="image", key="another-dummy", revision=view["revision"])
        env = {"WWP_AGENT_MODEL": "other/default", "CODEX_HOME": "unrelated", "OPENAI_API_KEY": "unrelated"}
        settings.chat_env(self.ctx, env)
        self.assertEqual(env["OPENAI_API_KEY"], "test-dummy")
        self.assertNotEqual(env["CODEX_HOME"], "unrelated")
        self.assertNotIn("WWP_AGENT_MODEL", env)
        self.assertEqual(pipeline.image_config(self.ctx)["key"], "another-dummy")
        self.assertNotIn("dummy", json.dumps(pipeline.public_image_config(self.ctx)))
        self.assertNotIn("dummy", json.dumps(view))
        self.assertFalse(settings._dir(self.ctx).is_relative_to(self.ctx.data))
        self.assertEqual(settings.get(self.ctx, "view", {})["image"]["model"], "test-model")
        self.ctx.demo = True
        self.assertEqual(settings.get(self.ctx, "view", {})["chat"]["provider"], "auto")
        self.call(slot="image")
        self.assertFalse(pipeline.image_config(self.ctx)["enabled"])

    def test_keep_key_bound_to_slot_and_endpoint(self):
        rev = self.call()["revision"]
        for changes in ({"base": "https://elsewhere.invalid/v1"}, {"slot": "image"}, {"provider": "openai"}):
            with self.assertRaises(ValueError):
                self.call("test", key="", keep_key=True, revision=rev, **changes)
        saved = self.call(key="", keep_key=True, model="another", revision=rev)
        self.assertTrue(saved["chat"]["has_key"])
        self.call(provider="auto", revision=saved["revision"])
        self.assertFalse(settings._load(self.ctx)["chat"])

    def test_validation(self):
        for base in ("http://outside.invalid", "https://user:pw@x", "https://x/?token=t",
                     "https://x/v1/responses", "https://x:bad", "https://x\\@y", "file:///etc"):
            with self.assertRaises(ValueError):
                self.call(base=base)
        for bad in ({"model": ""}, {"key": "\nkey"}, {"provider": "unknown"}, {"slot": "bad"}):
            with self.assertRaises(ValueError):
                self.call(**bad)

    def test_dont_interrupt_turn(self):
        with gateway.active_turn(self.ctx):
            with self.assertRaises(Conflict):
                self.call()
            self.assertEqual(settings._load(self.ctx), {})
            self.call(slot="image")

    def test_probe_models_no_redirects_no_writes(self):
        server = ThreadingHTTPServer(("127.0.0.1", 0), ModelServer)
        server.seen = []
        server.code = 200
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        base = f"http://127.0.0.1:{server.server_port}/v1/"
        self.assertIn("已连接", self.call("test", base=base)["message"])
        self.assertEqual(server.seen, [("/v1/models", "Bearer test-dummy")])
        with self.assertRaisesRegex(ValueError, "找不到"):
            self.call("test", model="missing", base=base)
        for code in (401, 302, 500):
            server.code = code
            with self.assertRaises(ValueError) as error:
                self.call("test", base=base, slot="image")
            self.assertNotIn("test-dummy", str(error.exception))
        self.assertEqual(len(server.seen), 5)
        self.assertEqual(settings._load(self.ctx), {})

    def test_account_lifecycle(self):
        with patch.object(settings, "_models", return_value=["test-model"]):
            with self.assertRaises(ValueError):
                self.call(provider="chatgpt")
            directory = settings._dir(self.ctx)
            directory.mkdir(parents=True)
            auth = directory / "auth.json"
            auth.write_text('{"openai-codex":{"type":"oauth","access":"fake"}}')
            view = self.call(provider="chatgpt")
            self.assertTrue(view["account"]["signed_in"])
            self.assertNotIn("fake", json.dumps(view))
            env = {}
            settings.chat_env(self.ctx, env)
            self.assertEqual(env["WWP_AGENT_MODEL"], "openai-codex/test-model")
            self.assertEqual(env["PI_CODING_AGENT_DIR"], str(directory))
            view = self.call("logout", revision=view["revision"])
            self.assertFalse(auth.exists())
            self.assertEqual(view["chat"]["provider"], "auto")


if __name__ == "__main__":
    unittest.main()
