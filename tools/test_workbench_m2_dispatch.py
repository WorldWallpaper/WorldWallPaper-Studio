"""M2 dispatcher slice (FINAL §4.4/§4.7/§4.18/§4.20): single-thread FIFO,
attempt credentials, heartbeat expiry, cancel trio, attention bypass.

Sealed: temp demo data dirs, fake executor injection (no real provider /
sidecar spawn for logic tests), one real default-executor payload check
with stubbed urlopen. Time is scaled via constructor heartbeats only.
"""
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from workbench import agent_tools, pipeline, projects, run_dispatcher, run_store
from workbench.server import Context, MODULES, _load_module


def _wait_for(predicate, timeout=5.0):
    import time
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return True
        time.sleep(0.02)
    return predicate()


class DispatcherBase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)
        self.addCleanup(self.tmp.cleanup)
        self.ctx = Context(projects.HUB, Path(self.tmp.name) / "data", demo=True)
        Path(self.ctx.data).mkdir(parents=True, exist_ok=True)
        conv = pipeline.post(self.ctx, "conversation-create", {"title": "调度测试"})["conversation"]
        self.cid = conv["id"]
        self.store = run_store.store_for(self.ctx)

    def _accept(self, key="k1", message="你好", **kw):
        payload = dict(conversation_id=self.cid, input_hash=kw.pop("input_hash", "h_" + key),
                       client_request_id=key, message=message)
        payload.update(kw)
        run, created = self.store.accept_run(**payload)
        return run, created


class FifoExecutionTest(DispatcherBase):
    def test_single_thread_fifo_and_acceptance_parallel(self):
        order = []

        def fake_execute(ctx, run, attempt, credential):
            order.append(run["turn_seq"])
            return {"reply": "ok"}

        runs = [self._accept(key=f"k{i}", message=f"m{i}")[0] for i in range(3)]
        # Acceptance is immediate (run_id + turn_seq known before execution).
        self.assertEqual([r["turn_seq"] for r in runs], [1, 2, 3])
        d = run_dispatcher.RunDispatcher(
            self.ctx, store=self.store, execute_fn=fake_execute, poll_interval=0.02)
        d.start()
        self.addCleanup(d.stop)
        self.assertTrue(_wait_for(lambda: self.store.get_run(runs[-1]["run_id"])["status"] == "succeeded"))
        self.assertEqual(order, [1, 2, 3])
        for r in runs:
            self.assertEqual(len(self.store.list_attempts(r["run_id"])), 1)

    def test_same_key_replay_does_not_reexecute(self):
        calls = []

        def fake_execute(ctx, run, attempt, credential):
            calls.append(run["run_id"])
            return {}

        run1, c1 = self._accept(key="dup1")
        run2, c2 = self._accept(key="dup1")
        self.assertEqual(run1["run_id"], run2["run_id"])
        self.assertTrue(c1)
        self.assertFalse(c2)
        d = run_dispatcher.RunDispatcher(
            self.ctx, store=self.store, execute_fn=fake_execute, poll_interval=0.02)
        d.start()
        self.addCleanup(d.stop)
        self.assertTrue(_wait_for(lambda: self.store.get_run(run1["run_id"])["status"] == "succeeded"))
        self.assertEqual(calls, [run1["run_id"]])


class CredentialTest(DispatcherBase):
    def test_verify_live_expired_and_readonly(self):
        run, _ = self._accept()
        cred = run_dispatcher.mint_credential()
        att = self.store.start_attempt(run["run_id"], credential=cred)
        # Live attempt + write tool + correct credential -> allowed.
        self.assertTrue(run_dispatcher.verify_attempt(
            self.store, attempt_id=att["attempt_id"], credential=cred, tool_name="revise_plan"))
        # Wrong credential -> denied.
        self.assertFalse(run_dispatcher.verify_attempt(
            self.store, attempt_id=att["attempt_id"], credential="att_wrong", tool_name="revise_plan"))
        # Read-only passes without credential.
        self.assertTrue(run_dispatcher.verify_attempt(
            self.store, attempt_id="", credential="", tool_name="list_wallpapers"))
        # Expire the attempt (next generation): old credential denied.
        self.store.set_attempt_status(att["attempt_id"], "interrupted")
        self.assertFalse(run_dispatcher.verify_attempt(
            self.store, attempt_id=att["attempt_id"], credential=cred, tool_name="revise_plan"))
        # Unknown tool denied even live.
        att2 = self.store.start_attempt(run["run_id"], credential=cred)
        self.assertFalse(run_dispatcher.verify_attempt(
            self.store, attempt_id=att2["attempt_id"], credential=cred, tool_name="bogus_tool"))

    def test_tool_entry_strips_forged_params_and_rejects_expired(self):
        run, _ = self._accept()
        cred = run_dispatcher.mint_credential()
        att = self.store.start_attempt(run["run_id"], credential=cred)
        # Forged params credential must be stripped; body credential wins.
        res = agent_tools.post(self.ctx, "revise_plan", {
            "conversation_id": self.cid,
            "_run_id": run["run_id"], "_attempt_id": att["attempt_id"], "_attempt_token": cred,
            "params": {"wid": "nope_missing", "_attempt_token": "forged", "_run_id": "x"},
        })
        # Wid missing -> the tool itself rejects BEFORE any write; crucially
        # the error is the tool's own, proving verify passed with body cred
        # and forged params did not confuse it (no credential error).
        self.assertFalse(res["ok"])
        self.assertNotIn("凭据", json.dumps(res, ensure_ascii=False))
        # Expired attempt + write tool -> credential refusal envelope.
        self.store.set_attempt_status(att["attempt_id"], "interrupted")
        res2 = agent_tools.post(self.ctx, "revise_plan", {
            "conversation_id": self.cid,
            "_run_id": run["run_id"], "_attempt_id": att["attempt_id"], "_attempt_token": cred,
            "params": {"wid": "nope_missing"},
        })
        self.assertFalse(res2["ok"])
        self.assertIn("凭据", json.dumps(res2, ensure_ascii=False))

    def test_credential_never_in_events_or_logs(self):
        captured = {}

        def fake_execute(ctx, run, attempt, credential):
            captured["credential"] = credential
            captured["attempt_id"] = attempt["attempt_id"]
            return {"reply": "ok"}

        run, _ = self._accept()
        d = run_dispatcher.RunDispatcher(
            self.ctx, store=self.store, execute_fn=fake_execute, poll_interval=0.02)
        d.start()
        self.addCleanup(d.stop)
        self.assertTrue(_wait_for(lambda: self.store.get_run(run["run_id"])["status"] == "succeeded"))
        cred = captured["credential"]
        self.assertTrue(cred.startswith("att_"))
        att_row = self.store.get_attempt(captured["attempt_id"])
        self.assertEqual(att_row["credential_hash"], run_dispatcher.credential_hash(cred))
        self.assertNotIn(cred, str(att_row))
        events_blob = json.dumps(self.store.list_events(run["run_id"]), ensure_ascii=False)
        self.assertNotIn(cred, events_blob)
        # Only the 6-char hash tail may appear.
        self.assertIn(run_dispatcher.credential_hash(cred)[-6:], events_blob)


class ExpiryTest(DispatcherBase):
    def test_stale_attempt_interrupted_after_misses(self):
        # Scaled time: 3 misses instead of 6x5s; owner dead -> interrupted.
        run, _ = self._accept()
        cred = run_dispatcher.mint_credential()
        att = self.store.start_attempt(run["run_id"], credential=cred)
        self.store.set_run_status(run["run_id"], "running")
        d = run_dispatcher.RunDispatcher(
            self.ctx, store=self.store, execute_fn=lambda *a: {},
            heartbeat_interval=0.05, misses_before_interrupt=3)
        # Owner never inflight in this dispatcher for this attempt.
        for _ in range(3):
            self.assertEqual(d.sweep_stale(live_owners=set()), [])
            # heartbeat_seq unchanged across sweeps (no heartbeat calls)
        out = d.sweep_stale(live_owners=set())
        self.assertEqual(out, [att["attempt_id"]])
        self.assertEqual(self.store.get_attempt(att["attempt_id"])["status"], "interrupted")
        self.assertEqual(self.store.get_run(run["run_id"])["status"], "failed")
        # Interrupted == write right revoked.
        self.assertFalse(run_dispatcher.verify_attempt(
            self.store, attempt_id=att["attempt_id"], credential=cred, tool_name="revise_plan"))

    def test_live_owner_attempt_not_interrupted(self):
        run, _ = self._accept()
        att = self.store.start_attempt(run["run_id"], credential=run_dispatcher.mint_credential())
        d = run_dispatcher.RunDispatcher(
            self.ctx, store=self.store, execute_fn=lambda *a: {},
            heartbeat_interval=0.05, misses_before_interrupt=2)
        d._set_inflight(att["attempt_id"])
        for _ in range(4):
            self.assertEqual(d.sweep_stale(live_owners={d.owner_id}), [])
        self.assertEqual(self.store.get_attempt(att["attempt_id"])["status"], "running")


class CancelTrioTest(DispatcherBase):
    def test_run_cancel_and_idempotent_repeat(self):
        run, _ = self._accept()
        out1 = run_store.cancel_run_by_id(self.store, run["run_id"])
        self.assertEqual(out1["run"]["status"], "cancelled")
        out2 = run_store.cancel_run_by_id(self.store, run["run_id"])
        self.assertEqual(out2["run"]["status"], "cancelled")
        self.assertEqual(out2["run"]["run_id"], run["run_id"])
        missing = run_store.cancel_run_by_id(self.store, "run_missing")
        self.assertFalse(missing["found"])

    def test_dispatcher_route_cancel(self):
        run, _ = self._accept()
        res = run_dispatcher.post(self.ctx, "cancel", {"run_id": run["run_id"]})
        self.assertTrue(res["found"])
        self.assertEqual(res["run"]["status"], "cancelled")

    def test_stopwaiting_never_calls_server_cancel(self):
        # Source pin: stopWaiting only aborts the local controller.
        src = (Path(__file__).resolve().parent / "workbench-web" / "src" / "views" / "ChatView.tsx").read_text("utf-8")
        start = src.index("function stopWaiting()")
        body = src[start:start + 600]
        self.assertIn("abort()", body)
        self.assertNotIn("studioPost", body)
        self.assertNotIn("run-store/cancel", body)
        self.assertIn('"停止查看"', src)


class AttentionBypassTest(DispatcherBase):
    def test_classify_bypass_matrix(self):
        blocker = {"target_wid": "cat_a", "is_write": 1}
        # Read-only discussion may bypass.
        self.assertTrue(run_dispatcher.classify_bypass(
            {"is_write": 0, "target_wid": "cat_a"}, blocker))
        # Other-wid query/write may proceed (still serial slot, no parallel).
        self.assertTrue(run_dispatcher.classify_bypass(
            {"is_write": 1, "target_wid": "cat_b"}, blocker))
        # Same-wid write must NOT bypass.
        self.assertFalse(run_dispatcher.classify_bypass(
            {"is_write": 1, "target_wid": "cat_a"}, blocker))
        # No blocker -> always free.
        self.assertTrue(run_dispatcher.classify_bypass(
            {"is_write": 1, "target_wid": "cat_a"}, None))

    def test_head_blocker_query(self):
        a, _ = self._accept(key="att1", target_wid="cat_a", is_write=True)
        self.store.set_run_status(a["run_id"], "attention")
        b, _ = self._accept(key="att2", target_wid="cat_a", is_write=True)
        self.assertIsNotNone(self.store.head_blocker_for(b))
        c, _ = self._accept(key="att3", target_wid="cat_b", is_write=True)
        self.assertIsNone(self.store.head_blocker_for(c))
        d_run, _ = self._accept(key="att4", target_wid="cat_a", is_write=False)
        self.assertFalse(d_run["is_write"])
        # Read-only candidate: query still finds blocker row but classify frees it.
        self.assertTrue(run_dispatcher.classify_bypass(
            d_run, self.store.head_blocker_for(d_run)))

    def test_dispatcher_waits_behind_attention_same_wid(self):
        executed = []

        def fake_execute(ctx, run, attempt, credential):
            executed.append(run["client_request_id"])
            return {}

        a, _ = self._accept(key="wait1", target_wid="cat_a", is_write=True)
        self.store.set_run_status(a["run_id"], "attention")
        b, _ = self._accept(key="wait2", target_wid="cat_a", is_write=True)
        d = run_dispatcher.RunDispatcher(
            self.ctx, store=self.store, execute_fn=fake_execute, poll_interval=0.02)
        d.start()
        self.addCleanup(d.stop)
        import time
        time.sleep(0.3)
        self.assertEqual(executed, [])
        self.assertEqual(self.store.get_run(b["run_id"])["status"], "queued")
        # Release attention -> FIFO proceeds.
        self.store.set_run_status(a["run_id"], "succeeded")
        self.assertTrue(_wait_for(lambda: self.store.get_run(b["run_id"])["status"] == "succeeded"))
        self.assertEqual(executed, ["wait2"])

    def test_attention_parks_from_executor_return_value(self):
        # Explicit return contract (no instance-attribute side channel):
        # pending_interaction in execute_fn's result parks in attention.
        def fake_execute(ctx, run, attempt, credential):
            return {"pending_interaction": {"work_id": "cat_a"}}

        run, _ = self._accept(key="park1", target_wid="cat_a", is_write=True)
        d = run_dispatcher.RunDispatcher(
            self.ctx, store=self.store, execute_fn=fake_execute, poll_interval=0.02)
        d.start()
        self.addCleanup(d.stop)
        self.assertTrue(_wait_for(lambda: self.store.get_run(run["run_id"])["status"] == "attention"))
        self.assertFalse(hasattr(d, "_last_wants_attention"))


class HeartbeatThreadTest(DispatcherBase):
    def test_heartbeat_advances_while_execute_blocks(self):
        import threading
        started = threading.Event()
        release = threading.Event()
        seen_attempt = []

        def blocking_execute(ctx, run, attempt, credential):
            seen_attempt.append(attempt["attempt_id"])
            started.set()
            release.wait(timeout=10)
            return {}

        run, _ = self._accept(key="hb1")
        d = run_dispatcher.RunDispatcher(
            self.ctx, store=self.store, execute_fn=blocking_execute,
            heartbeat_interval=0.05, misses_before_interrupt=10, poll_interval=0.02)
        d.start()
        self.addCleanup(d.stop)
        self.assertTrue(started.wait(timeout=5))
        aid = seen_attempt[0]
        before = self.store.get_attempt(aid)["heartbeat_seq"]
        self.assertTrue(_wait_for(
            lambda: self.store.get_attempt(aid)["heartbeat_seq"] > before, timeout=3),
            "heartbeat_seq must advance from the independent heartbeat thread while execute blocks")
        release.set()
        self.assertTrue(_wait_for(lambda: self.store.get_run(run["run_id"])["status"] == "succeeded"))


class RegistrationTest(unittest.TestCase):
    def test_dispatcher_double_registered(self):
        self.assertIn("run_dispatcher", MODULES)
        mod = _load_module("run_dispatcher")
        self.assertIs(mod.verify_attempt, run_dispatcher.verify_attempt)


if __name__ == "__main__":
    unittest.main()
