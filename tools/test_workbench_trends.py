import tempfile
import threading
import unittest
from datetime import datetime
from pathlib import Path
from unittest.mock import patch

from workbench import trends


class TrendWorkflowTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.ctx = trends.Context(Path.cwd(), Path(self.tmp.name))
        trends.save(self.ctx, "settings", {**trends.DEFAULT, "sources": ["art"], "ai": "off"})

    def sample(self, count=120, key="art-reference"):
        return trends.item(key, "art", "山居", "创作者", "https://example.com/work", "",
                           "2023-02-01", "https://example.com/chart", f"累计 {count} 赞",
                           "实际指标", "cumulative", count, "赞", 2)

    def update(self, rows, day):
        with patch.dict(trends.COLLECT, {"art": lambda n: rows}), patch.object(trends, "now", return_value=day):
            return trends.refresh(self.ctx)

    def records(self):
        return trends.get(self.ctx, "list", {})["items"]

    def test_sampling_separates_lifetime_and_observed_growth(self):
        self.update([self.sample(), self.sample()], "2026-11-23T08:00:00+08:00")
        first, = self.records()
        self.assertTrue(first["older_publication"])
        self.assertEqual(first["momentum"], "")
        self.update([self.sample(170)], "2026-11-24T08:00:00+08:00")
        self.update([self.sample(180)], "2026-11-24T12:00:00+08:00")
        day2, = self.records()
        self.assertEqual(len(day2["observations"]), 2)
        self.assertIn("+60", day2["momentum"])

    def test_failure_preserves_previous_success_and_archive(self):
        self.update([self.sample()], "2026-11-22T08:00:00+08:00")
        self.update([self.sample(key="art-new")], "2026-11-23T08:00:00+08:00")
        failed = self.update([], "2026-11-24T08:00:00+08:00")
        self.assertEqual(failed["last_success"][:10], "2026-11-23")
        self.assertTrue(failed["error"])
        self.assertTrue(failed["sources"]["art"]["error"])
        self.assertEqual([x["id"] for x in failed["items"] if x["current"]], ["art-new"])

    def test_ui_decisions_survive_refresh_and_stale_actions_fail(self):
        self.update([self.sample()], "2026-11-23T08:00:00+08:00")
        row, = self.records()
        data = {"id": row["id"], "revision": row["decision_revision"]}
        ignored = trends.post(self.ctx, "ignore", data)
        self.assertEqual(trends.post(self.ctx, "ignore", data), ignored)
        self.update([self.sample()], "2026-11-24T08:00:00+08:00")
        self.assertEqual(self.records()[0]["status"], "ignored")
        with self.assertRaises(trends.Conflict):
            trends.post(self.ctx, "restore", data)
        data["revision"] = self.records()[0]["decision_revision"]
        trends.post(self.ctx, "restore", data)
        self.assertEqual(self.records()[0]["status"], "new")

    def test_external_settings_conflict_and_demo_isolation(self):
        snapshot = trends.get(self.ctx, "list", {})
        trends.save(self.ctx, "settings", {**snapshot["settings"], "hour": 18})
        with self.assertRaises(trends.Conflict):
            trends.post(self.ctx, "settings", {**snapshot["settings"], "revision": snapshot["settings_revision"]})
        self.ctx.demo = True
        with self.assertRaises(ValueError):
            trends.post(self.ctx, "refresh", {})
        self.assertNotIn(str(self.ctx.data.resolve()), trends._workers)

    def test_external_feed_edit_during_collection_survives(self):
        other = {**trends.EMPTY, "error": "external note"}
        def modify(limit):
            trends.save(self.ctx, "feed", other)
            return [self.sample()]
        with patch.dict(trends.COLLECT, {"art": modify}), self.assertRaises(trends.Conflict):
            trends.refresh(self.ctx)
        self.assertEqual(trends.read(self.ctx, "feed", {}), other)

    def test_ai_failure_preserves_previous_proposal_and_its_date(self):
        trends.save(self.ctx, "settings", {**trends.DEFAULT, "sources": ["art"]})
        with patch.object(trends, "suggest", return_value={"art-reference":"已核对的提案"}):
            first = self.update([self.sample()], "2026-11-23T08:00:00+08:00")
        with patch.object(trends, "suggest", side_effect=RuntimeError("服务不可用")):
            second = self.update([self.sample(140)], "2026-11-24T08:00:00+08:00")
        self.assertEqual(second["items"][0]["idea"], "已核对的提案")
        self.assertEqual(second["last_ai_success"], first["last_ai_success"])
        self.assertEqual(second["last_success"][:10], "2026-11-24")
        self.assertEqual(second["ai_error"], "服务不可用")

    def test_scheduler_catches_up_on_start_and_skips_already_attempted_day(self):
        clock = datetime.fromisoformat("2026-11-24T18:00:00").astimezone()
        called = threading.Event()
        with patch.object(trends, "datetime", wraps=datetime) as dt, patch.object(
                trends, "launch", side_effect=lambda ctx: called.set()) as launch:
            dt.now.return_value = clock
            stop = trends.start_scheduler(self.ctx)
            try:
                self.assertTrue(called.wait(2))
            finally:
                stop.set()
            trends.save(self.ctx, "feed", {**trends.EMPTY, "last_attempt": clock.isoformat()})
            read_done = threading.Event()
            original_read = trends.read
            def observe(ctx, name, default):
                value = original_read(ctx, name, default)
                if name == "feed":
                    read_done.set()
                return value
            with patch.object(trends, "read", side_effect=observe):
                stop = trends.start_scheduler(self.ctx)
                try:
                    self.assertTrue(read_done.wait(2))
                finally:
                    stop.set()
            self.assertEqual(launch.call_count, 1)

    def test_malformed_snapshot_is_reported(self):
        (self.ctx.data / "trends" / "feed.json").write_text("{", encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "feed.json"):
            trends.get(self.ctx, "list", {})


if __name__ == "__main__":
    unittest.main()


class H10StructuredPromptTest(unittest.TestCase):
    """H-10 (4): Ollama branch carries explicit keep_alive/num_ctx."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.ctx = trends.Context(Path.cwd(), Path(self.tmp.name))

    def test_ollama_request_has_explicit_keep_alive_and_num_ctx(self):
        import json as _json
        captured = {}

        class _Resp:
            def __enter__(self): return self
            def __exit__(self, *a): return False
            def read(self, n=-1):
                return _json.dumps({"response": _json.dumps({"ok": True})}).encode()

        def fake_urlopen(req, timeout=None):
            captured["body"] = _json.loads(req.data.decode())
            return _Resp()

        schema = {"type": "object", "properties": {"ok": {"type": "boolean"}}, "required": ["ok"], "additionalProperties": False}
        with patch.object(trends, "urlopen", fake_urlopen):
            out = trends._structured_reply_once("探针", schema, "ollama")
        self.assertEqual(out, {"ok": True})
        self.assertEqual(captured["body"]["keep_alive"], "5m")
        self.assertEqual(captured["body"]["options"]["num_ctx"], 8192)


if __name__ == "__main__":
    unittest.main()
