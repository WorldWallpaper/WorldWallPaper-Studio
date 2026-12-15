"""M2 acceptance contract (FINAL §4.1-4, §3-D5): 202受理 + turn_seq +
input_hash + per-conversation cap 20.

Sealed: temp demo data dirs, fake model env inherited but never invoked
(acceptance is storage-only — the dispatcher slice lands later), loopback
HTTP on ephemeral ports via wwp_preview.create_server(0). Also pins:
- A5 light-R02 non-regression on the OLD sync path (agent_gateway/prompt
  client_request_id dedupe keeps working while runs_v1 exists beside it);
- the single-acceptance inventory/rollback discipline is present in the
  run_store module docstring (§7) and the runs_v1 flag defaults OFF.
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

from workbench import agent_gateway, pipeline, projects, run_store
from workbench.server import Context
import wwp_preview


def _post(url: str, payload: dict, origin: str = ""):
    headers = {"Content-Type": "application/json"}
    if origin:
        # Same trusted-header shape as the frontend studioPost
        # (X-Studio-Request + same-origin Origin) so server.handle's
        # POST gate accepts the sealed test caller.
        headers["X-Studio-Request"] = "1"
        headers["Origin"] = origin
    req = urllib.request.Request(
        url, data=json.dumps(payload).encode("utf-8"),
        headers=headers, method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=10) as r:
            return r.status, json.loads(r.read())
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read())


class AcceptContractTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)
        self.addCleanup(self.tmp.cleanup)
        self.ctx = Context(projects.HUB, Path(self.tmp.name) / "data", demo=True)
        Path(self.ctx.data).mkdir(parents=True, exist_ok=True)
        conv = pipeline.post(self.ctx, "conversation-create", {"title": "受理契约"})["conversation"]
        self.cid = conv["id"]
        self._env = patch.dict(os.environ, {"WWP_RUNS_V1": "1"})
        self._env.start()
        self.addCleanup(self._env.stop)

    def _accept(self, **kw):
        payload = {"conversation_id": self.cid, "message": "你好世界", "client_request_id": "req_acc_1"}
        payload.update(kw)
        return run_store.post(self.ctx, "accept", payload)

    # -- service level ------------------------------------------------------

    def test_202_shape_and_server_side_turn_seq(self):
        res = self._accept(turn_seq=999)  # client-declared seq must be ignored
        self.assertTrue(res["ok"], res)
        self.assertEqual(res["_http_status"], 202)
        self.assertEqual(res["turn_seq"], 1)
        self.assertEqual(res["status"], "queued")
        self.assertTrue(res["created"])
        self.assertTrue(res["run_id"].startswith("run_"))
        res2 = self._accept(client_request_id="req_acc_2")
        self.assertEqual(res2["turn_seq"], 2)
        self.assertNotEqual(res2["run_id"], res["run_id"])

    def test_same_key_same_hash_idempotent_same_text_diff_key_new_run(self):
        r1 = self._accept()
        r2 = self._accept()
        self.assertEqual(r1["run_id"], r2["run_id"])
        self.assertFalse(r2["created"])
        # 异键同文 -> second run, order by turn_seq.
        r3 = self._accept(client_request_id="req_acc_2")
        self.assertTrue(r3["created"])
        self.assertEqual(r3["turn_seq"], r1["turn_seq"] + 1)

    def test_same_key_diff_hash_409(self):
        self._accept()
        with self.assertRaises(run_store.RunConflictError) as cm:
            self._accept(message="改过的原文")
        self.assertEqual(cm.exception.status, 409)
        self.assertEqual(cm.exception.code, "VERSION_CONFLICT")

    def test_workspace_client_value_only_compared_never_hashed(self):
        derived = pipeline.current_workspace(self.ctx)["workspace_id"]
        r1 = self._accept()
        # Foreign client workspace_id -> 409, and it must NOT create a run
        # (hence known hash of derived value still dedupes afterwards).
        with self.assertRaises(pipeline.PipelineError) as cm:
            self._accept(workspace_id="ws_attacker", client_request_id="req_acc_9")
        self.assertEqual(cm.exception.status, 409)
        self.assertIsNone(run_store.store_for(self.ctx).get_by_client_key(self.cid, "req_acc_9"))
        # Empty client value backfills derived; matching value dedupes too.
        r2 = self._accept(workspace_id="")
        self.assertEqual(r2["run_id"], r1["run_id"])
        r3 = self._accept(workspace_id=derived)
        self.assertEqual(r3["run_id"], r1["run_id"])

    def test_input_hash_frozen_coverage(self):
        base = dict(conversation_id=self.cid, message="hi", workspace_id="ws_d",
                    work_refs=[{"wid": "cat_cloud", "role": "target"}],
                    attachments=[{"asset_id": "a1", "sha256": "f" * 64}],
                    skill_refs=["b", "a"], question_id="q1", option_ids=["x"],
                    custom_text="补充")
        h = run_store.compute_input_hash(**base)
        # skill order-insensitive, message verbatim-sensitive,
        # attachment sha-sensitive, question-sensitive.
        self.assertEqual(h, run_store.compute_input_hash(**{**base, "skill_refs": ["a", "b"]}))
        self.assertNotEqual(h, run_store.compute_input_hash(**{**base, "message": "hi!"}))
        self.assertNotEqual(h, run_store.compute_input_hash(**{**base, "attachments": [{"asset_id": "a1", "sha256": "e" * 64}]}))
        self.assertNotEqual(h, run_store.compute_input_hash(**{**base, "option_ids": ["y"]}))

    def test_queue_cap_20_then_429_and_replay_bypass(self):
        store = run_store.store_for(self.ctx)
        for i in range(20):
            res = self._accept(client_request_id=f"req_cap_{i}", message=f"第{i}条")
            self.assertTrue(res["created"], res)
        self.assertEqual(store.pending_count(self.cid), 20)
        with self.assertRaises(run_store.RunQueueFullError) as cm:
            self._accept(client_request_id="req_cap_21", message="第21条")
        self.assertEqual(cm.exception.status, 429)
        # Terminal runs free capacity (cap counts unexecuted only).
        store.set_run_status(store.get_by_client_key(self.cid, "req_cap_0")["run_id"], "succeeded")
        res = self._accept(client_request_id="req_cap_21", message="第21条")
        self.assertTrue(res["created"], res)
        # Idempotent replay never counts against the (again full) cap.
        replay = self._accept(client_request_id="req_cap_1", message="第1条")
        self.assertFalse(replay["created"])

    def test_flag_off_refuses_acceptance(self):
        with patch.dict(os.environ, {"WWP_RUNS_V1": "0"}):
            with self.assertRaises(pipeline.PipelineError) as cm:
                self._accept()
            self.assertEqual(cm.exception.status, 503)
            self.assertEqual(cm.exception.code, "TOOL_UNAVAILABLE")
        with patch.dict(os.environ, {}, clear=False):
            os.environ.pop("WWP_RUNS_V1", None)
            self.assertFalse(run_store.runs_v1_enabled())

    def test_inventory_and_rollback_discipline_in_docstring(self):
        doc = run_store.__doc__
        for token in ("runs_v1", "parallel_runs", "stream_events",
                      "agent_gateway/prompt", "pipeline/chat", "pending_queue",
                      "stop new acceptance", "double-execute"):
            # Accept either the literal Chinese phrase or its English gloss
            # recorded beside it in the inventory table.
            self.assertIn(token, doc, token)

    # -- old sync path non-regression (A5 light R02) -------------------------

    def test_legacy_gateway_dedupe_unchanged_beside_runs_v1(self):
        # Same client_request_id twice -> one persisted user turn; same
        # text different key -> second turn (Phase A A5 three assertions).
        agent_gateway._save_turn(self.ctx, self.cid, "旧路径第一条", "", [], [], client_request_id="req_old_1")
        agent_gateway._save_turn(self.ctx, self.cid, "旧路径第一条", "", [], [], client_request_id="req_old_1")
        loaded = pipeline.load_conversation(self.ctx, self.cid)
        users = [m for m in loaded["messages"] if m.get("client_request_id") == "req_old_1"]
        self.assertEqual(len(users), 1, loaded["messages"])
        agent_gateway._save_turn(self.ctx, self.cid, "旧路径第一条", "", [], [], client_request_id="req_old_2")
        loaded = pipeline.load_conversation(self.ctx, self.cid)
        self.assertEqual(len([m for m in loaded["messages"] if m.get("content") == "旧路径第一条"]), 2)


class AcceptHttpTest(unittest.TestCase):
    """Real loopback HTTP: 202/409/429 status mapping through server.handle."""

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
        conv = pipeline.post(self.ctx, "conversation-create", {"title": "HTTP受理"})["conversation"]
        self.cid = conv["id"]

    def _accept(self, **kw):
        payload = {"conversation_id": self.cid, "message": "你好世界", "client_request_id": "req_http_1"}
        payload.update(kw)
        return _post(f"{self.base}/studio-api/run-store/accept", payload, origin=self.base)

    def test_http_202_idempotent_replay_no_status_leak(self):
        status, body = self._accept()
        self.assertEqual(status, 202, body)
        self.assertEqual(body["turn_seq"], 1)
        self.assertNotIn("_http_status", body)  # transport marker stripped
        status2, body2 = self._accept()
        self.assertEqual(status2, 202, body2)
        self.assertEqual(body2["run_id"], body["run_id"])
        self.assertFalse(body2["created"])

    def test_http_409_same_key_diff_hash(self):
        s1, _ = self._accept()
        self.assertEqual(s1, 202)
        s2, body2 = self._accept(message="另一句原文")
        self.assertEqual(s2, 409, body2)
        self.assertIn("error", body2)
        self.assertEqual(body2.get("code"), "VERSION_CONFLICT")

    def test_http_429_at_cap(self):
        store = run_store.store_for(self.ctx)
        for i in range(20):
            s, _ = self._accept(client_request_id=f"req_hcap_{i}", message=f"m{i}")
            self.assertEqual(s, 202)
        s, body = self._accept(client_request_id="req_hcap_21", message="m21")
        self.assertEqual(s, 429, body)
        self.assertEqual(body.get("code"), "JOB_RUNNING")
        self.assertEqual(store.pending_count(self.cid), 20)

    def test_http_503_flag_off_carries_tool_unavailable(self):
        with patch.dict(os.environ, {"WWP_RUNS_V1": "0"}):
            s, body = self._accept()
        self.assertEqual(s, 503, body)
        self.assertEqual(body.get("code"), "TOOL_UNAVAILABLE")


if __name__ == "__main__":
    unittest.main()
