"""H-03 fault-injection tests for the build Codex subprocess.

Fully sealed: demo Context + temp dirs + a fake Codex script (no real
provider, no real signing key, no studio/ writes). The fake "codex" is a
small python script driven via ``command=[sys.executable, script]`` —
_run_codex_turn appends ``exec --json --sandbox ... -`` after it.
"""
import json
import os
import shutil
import subprocess
import sys
import tempfile
import textwrap
import time
import unittest
from pathlib import Path
from unittest.mock import patch

import wwp_pack
from workbench import development, pipeline, projects
from workbench.server import Context


HANG_SCRIPT = textwrap.dedent("""
    import sys, time
    sys.stdout.write('{"type": "thread.started", "thread_id": "00000000-0000-0000-0000-000000000001"}\\n')
    sys.stdout.flush()
    sys.stderr.write("fake-codex-stderr-tail\\n")
    sys.stderr.flush()
    time.sleep(120)
""")

OK_SCRIPT = textwrap.dedent("""
    import sys
    sys.stdin.read()
    sys.stdout.write('{"type": "thread.started", "thread_id": "00000000-0000-0000-0000-000000000002"}\\n')
    sys.stdout.write('{"type": "item.completed", "item": {"type": "agent_message", "text": "fake build done"}}\\n')
    sys.stdout.write('{"type": "turn.completed"}\\n')
    sys.stdout.flush()
""")

FAIL_SCRIPT = textwrap.dedent("""
    import sys
    sys.stdin.read()
    sys.stderr.write("fake-codex-boom\\n")
    sys.stderr.flush()
    sys.stdout.write('{"type": "turn.failed", "error": {"message": "fake turn exploded"}}\\n')
    sys.stdout.flush()
    sys.exit(1)
""")


def _write_script(tmp: Path, name: str, body: str) -> Path:
    p = tmp / name
    p.write_text(body, encoding="utf-8")
    return p


def _fake_keys():
    """Deterministic test bundle so pack+verify agree (no real key file)."""
    return wwp_pack.WwpKeyBundle(
        ed25519_seed=bytes(range(32)),
        ed25519_public=wwp_pack.Ed25519PrivateKey.from_private_bytes(bytes(range(32))).public_key().public_bytes_raw(),
        content_key=bytes(range(32, 64)),
    )


class DevelopmentCodexTurnTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name) / "repo"
        self.root.mkdir(parents=True)
        self.data = Path(self.tmp.name) / "data"
        self.data.mkdir(parents=True)
        self.ctx = Context(self.root, self.data, demo=True)
        self.work = Path(self.tmp.name) / "work"
        self.work.mkdir(parents=True)
        self.job_key = "deadbeefcafe1234"
        self.updates = []

    def _update_job(self, **changes):
        self.updates.append(changes)

    def _errlog(self) -> Path:
        return self.data / "logs" / f"build-{self.job_key}.stderr.log"

    def test_hanging_codex_is_killed_at_deadline_and_stderr_kept(self):
        script = _write_script(Path(self.tmp.name), "fake_hang.py", HANG_SCRIPT)
        # NOTE: the hang script never reads stdin, so _run_codex_turn's
        # stdin write must not block — prompt stays tiny.
        with patch.dict(os.environ, {"WWP_BUILD_TIMEOUT_SEC": "3"}):
            t0 = time.monotonic()
            with self.assertRaises(RuntimeError) as cm:
                development._run_codex_turn(
                    self.ctx, "wp_hang", self.work, [sys.executable, str(script)],
                    "p", [], "", "", self._update_job, job_key=self.job_key,
                )
            elapsed = time.monotonic() - t0
        self.assertLess(elapsed, 30, "deadline must kill the hung child promptly")
        msg = str(cm.exception)
        self.assertIn("超时", msg)
        self.assertIn("fake-codex-stderr-tail", msg)
        # stderr landed on disk (no longer DEVNULL) and tail is readable.
        self.assertTrue(self._errlog().is_file())
        self.assertIn("fake-codex-stderr-tail", self._errlog().read_text("utf-8", "replace"))
        self.assertIn("fake-codex-stderr-tail", development._stderr_tail(self._errlog()))

    def test_completed_codex_turn_returns_last_agent_text(self):
        script = _write_script(Path(self.tmp.name), "fake_ok.py", OK_SCRIPT)
        out = development._run_codex_turn(
            self.ctx, "wp_ok", self.work, [sys.executable, str(script)],
            "build this", [], "", "", self._update_job, job_key=self.job_key,
        )
        self.assertEqual(out, "fake build done")
        self.assertTrue(self._errlog().is_file())

    def test_failed_codex_turn_surfaces_stderr_tail(self):
        script = _write_script(Path(self.tmp.name), "fake_fail.py", FAIL_SCRIPT)
        with self.assertRaises(RuntimeError) as cm:
            development._run_codex_turn(
                self.ctx, "wp_fail", self.work, [sys.executable, str(script)],
                "build this", [], "", "", self._update_job, job_key=self.job_key,
            )
        msg = str(cm.exception)
        self.assertTrue("fake turn exploded" in msg or "fake-codex-boom" in msg)
        self.assertIn("fake-codex-boom", self._errlog().read_text("utf-8", "replace"))

    def test_build_timeout_env_parsing(self):
        with patch.dict(os.environ, {"WWP_BUILD_TIMEOUT_SEC": "5"}):
            self.assertEqual(development._build_timeout_sec(), 5.0)
        with patch.dict(os.environ, {"WWP_BUILD_TIMEOUT_SEC": "garbage"}):
            self.assertEqual(development._build_timeout_sec(), float(development.BUILD_TIMEOUT_SEC))
        with patch.dict(os.environ, {"WWP_BUILD_TIMEOUT_SEC": "0"}):
            self.assertEqual(development._build_timeout_sec(), 0.0)
        with patch.dict(os.environ, {}, clear=True):
            self.assertEqual(development._build_timeout_sec(), float(development.BUILD_TIMEOUT_SEC))


class DevelopmentRunChainTest(unittest.TestCase):
    """Full development.run() chain in demo mode: timeout -> job failed,
    normal fake build -> delivered. Sealed: temp data dir, fake codex,
    fake signing bundle (both pack and verify patched to the same keys)."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name) / "repo"
        self.root.mkdir(parents=True)
        (self.root / "samples").mkdir(parents=True)
        self.data = Path(self.tmp.name) / "data"
        self.data.mkdir(parents=True)
        self.ctx = Context(self.root, self.data, demo=True)
        self.wid = "h03_chain_cat"
        pipeline.create_from_idea(self.ctx, "挂死探针猫", self.wid)

    def _job(self):
        rec, _ = pipeline.load_record(self.ctx, self.wid)
        return rec["jobs"]["build"]

    def _seed_job(self, job_key: str):
        # Mirror _launch_build_worker: run()'s update_job only accepts
        # updates when jobs.build.id == job_key.
        from workbench.server import record_lock
        path = pipeline.wallpaper_file(self.ctx, self.wid)
        with record_lock(path):
            rec, _ = pipeline.load_record(self.ctx, self.wid)
            rec["jobs"]["build"] = {"id": job_key, "status": "idle", "detail": "", "at": ""}
            pipeline.save_record(path, rec)

    def _prepare_run(self, script_body: str):
        script = _write_script(Path(self.tmp.name), "fake_build.py", script_body)
        work = Path(self.tmp.name) / "worktree"
        work.mkdir(parents=True, exist_ok=True)
        (work / "samples").mkdir(parents=True, exist_ok=True)
        fake_keys = _fake_keys()

        def _fake_pack(ctx, wid, job_key, prev_worktree, rec):
            return work, "fake-branch", True

        real_turn = development._run_codex_turn

        def _codex_turn(ctx, wid, work_, command, prompt_message, image_args, thread_id, msg_id, update_job, phase_label="", job_key=""):
            return real_turn(
                ctx, wid, work_, [sys.executable, str(script)], prompt_message,
                image_args, thread_id, msg_id, update_job, phase_label, job_key=job_key,
            )

        return script, work, fake_keys, _fake_pack, _codex_turn

    def test_hanging_build_marks_job_failed_at_deadline(self):
        script, work, fake_keys, fake_pack, codex_turn = self._prepare_run(HANG_SCRIPT)
        job_key = "chainhang12345678"
        self._seed_job(job_key)
        with patch.dict(os.environ, {"WWP_BUILD_TIMEOUT_SEC": "3"}), \
             patch.object(development, "_prepare_worktree", side_effect=fake_pack), \
             patch.object(development, "_run_codex_turn", side_effect=codex_turn), \
             patch.object(development.trends, "codex_command", return_value=[sys.executable, str(script)]), \
             patch.object(development.evolution, "expand_implementation_intent", return_value={}):
            t0 = time.monotonic()
            development.run(self.ctx, self.wid, job_key, "", "")
            elapsed = time.monotonic() - t0
        self.assertLess(elapsed, 30)
        job = self._job()
        self.assertEqual(job.get("status"), "failed")
        self.assertIn("超时", job.get("detail", ""))
        self.assertIn("fake-codex-stderr-tail", job.get("detail", ""))
        errlog = self.data / "logs" / f"build-{job_key}.stderr.log"
        self.assertTrue(errlog.is_file())
        self.assertIn("fake-codex-stderr-tail", errlog.read_text("utf-8", "replace"))

    def test_normal_fake_build_delivers(self):
        ok_script = textwrap.dedent(OK_SCRIPT) + "\n"
        script, work, fake_keys, fake_pack, codex_turn = self._prepare_run(ok_script)
        asset_dir = work / "assets"
        asset_dir.mkdir(parents=True, exist_ok=True)
        (asset_dir / "manifest.json").write_text(json.dumps({
            "id": self.wid, "name": "探针猫", "version": "1.0.0",
            "triangles": 100, "draw_calls": 1, "vram_mb": 1.0,
            "scene_type": "static_image",
        }), encoding="utf-8")
        from PIL import Image
        cover = work / "cover.webp"
        Image.new("RGB", (8, 8), (10, 20, 30)).save(cover, "WEBP")

        real_turn = development._run_codex_turn

        def _turn_with_pack(ctx, wid, work_, command, prompt_message, image_args, thread_id, msg_id, update_job, phase_label="", job_key=""):
            out = real_turn(
                ctx, wid, work_, [sys.executable, str(script)], prompt_message,
                image_args, thread_id, msg_id, update_job, phase_label, job_key=job_key,
            )
            wwp_pack.pack_wallpaper(cover, asset_dir, work_ / "samples" / f"{wid}.wwp.webp", keys=fake_keys)
            return out

        job_key = "chainok123456789"
        self._seed_job(job_key)
        with patch.object(development, "_prepare_worktree", side_effect=fake_pack), \
             patch.object(development, "_run_codex_turn", side_effect=_turn_with_pack), \
             patch.object(development.trends, "codex_command", return_value=[sys.executable, str(script)]), \
             patch.object(development.evolution, "expand_implementation_intent", return_value={}), \
             patch.object(development.pipeline.wwp_preview, "runtime_keys", return_value=fake_keys):
            development.run(self.ctx, self.wid, job_key, "", "")
        job = self._job()
        self.assertEqual(job.get("status"), "delivered", job)
        errlog = self.data / "logs" / f"build-{job_key}.stderr.log"
        self.assertTrue(errlog.is_file())


if __name__ == "__main__":
    unittest.main()
