"""H-13 small-step assertions: observable truncation, atomic_write
durability helpers, PID atomic write, journal seed-overwrite guard.

Sealed: temp dirs + demo-shaped contexts; no real studio/ writes.
"""
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from workbench import evolution, pipeline, schema
from workbench.server import Context, atomic_write, cleanup_orphan_temps


def _rec(wid="h13_cat", concepts=0, history=0):
    raw = {
        "id": wid,
        "stage": "planning",
        "version": 1,
        "attributes": {},
        "plan": {"title": "探针"},
        "concepts": [
            {"role": "概念图", "title": f"c{i}", "image": f"https://example.test/{wid}/c{i}.webp"}
            for i in range(concepts)
        ],
        "history": [
            {"at": "2026-01-01T00:00:00Z", "action": "update", "version": 1, "note": "n"}
            for _ in range(history)
        ],
    }
    return raw


class TruncationLogTest(unittest.TestCase):
    def test_concepts_truncation_logs_dropped_and_wid(self):
        raw = _rec(concepts=25)
        with self.assertLogs("workbench.schema", level="WARNING") as cm:
            out = schema.normalize_record(raw)
        self.assertEqual(len(out["concepts"]), 20)
        joined = "\n".join(cm.output)
        self.assertIn("field=concepts", joined)
        self.assertIn("dropped=5", joined)
        # H-15 made the log structured: wid rides as its own field, not in message text.
        self.assertTrue(any(getattr(r, "wid", "") == "h13_cat" for r in cm.records))

    def test_history_truncation_logs_dropped_and_wid(self):
        raw = _rec(history=70)
        with self.assertLogs("workbench.schema", level="WARNING") as cm:
            out = schema.normalize_record(raw)
        self.assertEqual(len(out["history"]), 60)
        joined = "\n".join(cm.output)
        self.assertIn("field=history", joined)
        self.assertIn("dropped=10", joined)
        self.assertTrue(any(getattr(r, "wid", "") == "h13_cat" for r in cm.records))

    def test_no_truncation_no_warning(self):
        raw = _rec(concepts=3, history=3)
        with self.assertNoLogs("workbench.schema", level="WARNING"):
            schema.normalize_record(raw)

    def test_conversation_messages_truncation_logs(self):
        raw = {
            "id": "conv_h13probe",
            "messages": [
                {"id": f"m{i}", "role": "user", "content": f"msg {i}"}
                for i in range(130)
            ],
        }
        with self.assertLogs("workbench.pipeline", level="WARNING") as cm:
            out = pipeline._normalize_conversation(raw)
        self.assertEqual(len(out["messages"]), 120)
        joined = "\n".join(cm.output)
        self.assertIn("field=messages", joined)
        self.assertIn("conversation_id=conv_h13probe", joined)
        self.assertIn("dropped=10", joined)


class AtomicWriteHygieneTest(unittest.TestCase):
    def test_atomic_write_roundtrip_and_no_orphans(self):
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tmp:
            target = Path(tmp) / "sub" / "pid.txt"
            atomic_write(target, b"12345\n")
            self.assertEqual(target.read_text("utf-8"), "12345\n")
            leftovers = [p.name for p in target.parent.iterdir() if p.name.startswith("tmp")]
            self.assertEqual(leftovers, [])

    def test_cleanup_orphan_temps_removes_only_tmp_prefix(self):
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tmp:
            d = Path(tmp)
            (d / "tmpabc123").write_text("orphan", encoding="utf-8")
            (d / "keep.json").write_text("{}", encoding="utf-8")
            removed = cleanup_orphan_temps(d)
            self.assertEqual(removed, 1)
            self.assertFalse((d / "tmpabc123").exists())
            self.assertTrue((d / "keep.json").exists())

    def test_pid_file_write_uses_atomic_write(self):
        # Source pin: the sidecar PID write must go through atomic_write,
        # never a direct write_text (torn-read window).
        # M1.5: the per-instance pidfile path is a local (``pid_file``), so
        # the pin accepts either spelling but still forbids direct writes.
        src = (Path(__file__).resolve().parent / "workbench" / "agent_gateway.py").read_text("utf-8")
        self.assertTrue(
            "atomic_write(pid_file" in src or "atomic_write(_SIDECAR_PID_FILE" in src,
            "pid write must go through atomic_write",
        )
        self.assertNotIn("_SIDECAR_PID_FILE.write_text", src)
        self.assertNotIn("pid_file.write_text", src)


class JournalSeedGuardTest(unittest.TestCase):
    def _ctx(self, tmp: str):
        return Context(Path(tmp) / "repo", Path(tmp) / "data", demo=True)

    def test_corrupt_journal_not_overwritten_by_seeds(self):
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tmp:
            ctx = self._ctx(tmp)
            path = evolution.journal_path(ctx)
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text("{ not json !!", encoding="utf-8")
            with self.assertLogs("workbench.evolution", level="WARNING"):
                loaded = evolution.load_journal(ctx)
            self.assertTrue(loaded.get("_seed_only"))
            with self.assertLogs("workbench.evolution", level="WARNING"):
                evolution.save_journal(ctx, loaded)
            # On-disk bytes untouched: still the corrupt original.
            self.assertEqual(path.read_text("utf-8"), "{ not json !!")

    def test_corrupt_rules_field_serves_marked_seeds_and_refuses_save(self):
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tmp:
            ctx = self._ctx(tmp)
            path = evolution.journal_path(ctx)
            path.parent.mkdir(parents=True, exist_ok=True)
            original = json.dumps({"schema_version": 1, "rules": "broken", "events": []})
            path.write_text(original, encoding="utf-8")
            with self.assertLogs("workbench.evolution", level="WARNING"):
                loaded = evolution.load_journal(ctx)
            self.assertTrue(loaded.get("_seed_only"))
            evolution.save_journal(ctx, loaded)
            self.assertEqual(path.read_text("utf-8"), original)

    def test_healthy_journal_still_saves(self):
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tmp:
            ctx = self._ctx(tmp)
            data = {"schema_version": 1, "rules": [], "events": []}
            with patch.object(evolution, "sync_skill_files", lambda c, r: None):
                evolution.save_journal(ctx, data)
            path = evolution.journal_path(ctx)
            saved = json.loads(path.read_text("utf-8"))
            self.assertEqual(saved["rules"], [])
            self.assertNotIn("_seed_only", saved)


if __name__ == "__main__":
    unittest.main()
