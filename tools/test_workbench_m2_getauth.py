"""M2 GET auth (FINAL §3-D4): trusted-header gate + lookup triple key.

Sealed: temp demo data dir, ephemeral loopback port, fake model never
invoked (pure HTTP/storage surface). Pins:
- no trusted headers / forged single header on new GET routes -> 403;
- trusted combination (X-Studio-Request + same-origin Origin) -> 200;
- lookup: any single key wrong (client_request_id / conversation_id /
  input_hash) -> byte-identical not-found shape {ok, found:false, run:null};
- legacy GET (pipeline conversation list) stays ungated (no tightening).
"""
import json
import os
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from pathlib import Path
from unittest.mock import patch

from workbench import pipeline, projects, run_store
import wwp_preview


def _get(url: str, headers: dict | None = None):
    req = urllib.request.Request(url, headers=headers or {}, method="GET")
    try:
        with urllib.request.urlopen(req, timeout=10) as r:
            return r.status, json.loads(r.read())
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read())


class GetAuthTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)
        self.addCleanup(self.tmp.cleanup)
        self.data = Path(self.tmp.name) / "data"
        self.data.mkdir(parents=True, exist_ok=True)
        self._env = patch.dict(os.environ, {"WWP_RUNS_V1": "1"})
        self._env.start()
        self.addCleanup(self._env.stop)
        self.server = wwp_preview.create_server(0, [], [], data_dir=self.data, demo=True)
        self.addCleanup(self.server.server_close)
        thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(thread.join)
        self.addCleanup(self.server.shutdown)
        self.ctx = self.server.studio
        self.base = f"http://127.0.0.1:{self.server.server_port}"
        conv = pipeline.post(self.ctx, "conversation-create", {"title": "GET鉴权"})["conversation"]
        self.cid = conv["id"]
        run, _ = run_store.store_for(self.ctx).accept_run(
            conversation_id=self.cid, input_hash="h" * 64, client_request_id="req_get_1")
        self.run = run

    def _trusted(self):
        return {"X-Studio-Request": "1", "Origin": self.base}

    # -- gate -----------------------------------------------------------------

    def test_no_headers_rejected_on_all_new_routes(self):
        for route in ("run?run_id=" + self.run["run_id"],
                      "lookup?conversation_id=" + self.cid + "&client_request_id=req_get_1&input_hash=" + "h" * 64,
                      "activity?conversation_id=" + self.cid,
                      "events?run_id=" + self.run["run_id"]):
            with self.subTest(route=route.split("?")[0]):
                status, body = _get(f"{self.base}/studio-api/run-store/{route}")
                self.assertEqual(status, 403, body)

    def test_forged_single_header_rejected(self):
        # Only X-Studio-Request, no Origin/Sec-Fetch-Site qualification.
        s1, b1 = _get(f"{self.base}/studio-api/run-store/run?run_id={self.run['run_id']}",
                      {"X-Studio-Request": "1"})
        self.assertEqual(s1, 403, b1)
        # Only Origin (same-origin value) without the request header.
        s2, b2 = _get(f"{self.base}/studio-api/run-store/run?run_id={self.run['run_id']}",
                      {"Origin": self.base})
        self.assertEqual(s2, 403, b2)
        # Cross-site fetch metadata even with the header present.
        s3, b3 = _get(f"{self.base}/studio-api/run-store/run?run_id={self.run['run_id']}",
                      {"X-Studio-Request": "1", "Origin": self.base, "Sec-Fetch-Site": "cross-site"})
        self.assertEqual(s3, 403, b3)
        # Foreign origin.
        s4, b4 = _get(f"{self.base}/studio-api/run-store/run?run_id={self.run['run_id']}",
                      {"X-Studio-Request": "1", "Origin": "http://evil.example:9999"})
        self.assertEqual(s4, 403, b4)

    def test_trusted_same_origin_ok(self):
        status, body = _get(f"{self.base}/studio-api/run-store/run?run_id={self.run['run_id']}",
                            self._trusted())
        self.assertEqual(status, 200, body)
        self.assertTrue(body["found"])
        self.assertEqual(body["run"]["run_id"], self.run["run_id"])
        self.assertEqual(body["run"]["turn_seq"], 1)
        # Sec-Fetch-Site same-origin variant (browser fetch shape).
        s2, b2 = _get(f"{self.base}/studio-api/run-store/activity?conversation_id={self.cid}",
                      {"X-Studio-Request": "1", "Sec-Fetch-Site": "same-origin"})
        self.assertEqual(s2, 200, b2)
        self.assertEqual(len(b2["runs"]), 1)
        self.assertEqual(b2["pending_count"], 1)

    # -- lookup triple key ------------------------------------------------------

    def test_lookup_happy_path(self):
        url = (f"{self.base}/studio-api/run-store/lookup?conversation_id={self.cid}"
               f"&client_request_id=req_get_1&input_hash={'h' * 64}")
        status, body = _get(url, self._trusted())
        self.assertEqual(status, 200, body)
        self.assertTrue(body["found"])
        self.assertEqual(body["run"]["run_id"], self.run["run_id"])

    def test_lookup_each_key_wrong_same_shape(self):
        base_q = {"conversation_id": self.cid, "client_request_id": "req_get_1", "input_hash": "h" * 64}
        variants = [
            {**base_q, "client_request_id": "req_wrong"},
            {**base_q, "conversation_id": "conv_nonexistent"},
            {**base_q, "input_hash": "0" * 64},
            {**base_q, "input_hash": ""},
        ]
        shapes = set()
        for q in variants:
            qs = "&".join(f"{k}={v}" for k, v in q.items())
            status, body = _get(f"{self.base}/studio-api/run-store/lookup?{qs}", self._trusted())
            self.assertEqual(status, 200, body)
            shapes.add(json.dumps(body, sort_keys=True))
            self.assertEqual(body, {"ok": True, "found": False, "run": None})
        # All four misses are byte-identical: no existence oracle.
        self.assertEqual(len(shapes), 1)

    def test_run_and_events_notfound_shapes(self):
        s1, b1 = _get(f"{self.base}/studio-api/run-store/run?run_id=run_missing", self._trusted())
        self.assertEqual(s1, 200, b1)
        self.assertEqual(b1, {"ok": True, "found": False, "run": None})
        store = run_store.store_for(self.ctx)
        store.append_event(self.run["run_id"], "turn.delta", {"text": "hi"})
        s2, b2 = _get(f"{self.base}/studio-api/run-store/events?run_id={self.run['run_id']}", self._trusted())
        self.assertEqual(s2, 200, b2)
        self.assertEqual(len(b2["events"]), 1)
        self.assertEqual(b2["events"][0]["payload"], {"text": "hi"})
        self.assertEqual(b2["next_after_event_id"], b2["events"][0]["event_id"])

    # -- legacy GET untouched -----------------------------------------------------

    def test_legacy_get_list_still_ungated(self):
        # Conversation list via pipeline GET without any trusted headers
        # must keep working this slice (tightening deferred per §3-D4).
        status, body = _get(f"{self.base}/studio-api/pipeline/conversations")
        self.assertEqual(status, 200, body)


if __name__ == "__main__":
    unittest.main()
