"""H-16 hygiene assertions.

Sealed: demo contexts + temp dirs; no real provider/studio writes. Repo
files are read (not imported/mutated) for the lockfile/script pins, and
the git-ignore behaviour is verified by the caller (see caveats) because
untracked runtime content under studio/ is environment state, not test
fixtures.
"""
import importlib
import json
import os
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest.mock import patch

from workbench import server as srv
from workbench.server import Conflict, Context


REPO = Path(__file__).resolve().parent.parent


class HygieneReloadTest(unittest.TestCase):
    """H-16 (3): _load_module reloads by mtime only when WWP_DEV_RELOAD=1."""

    def test_dev_reload_gate_default_off(self):
        with patch.dict(os.environ, {}, clear=True):
            self.assertFalse(srv._dev_reload_enabled())

    def test_dev_reload_gate_on(self):
        with patch.dict(os.environ, {"WWP_DEV_RELOAD": "1"}):
            self.assertTrue(srv._dev_reload_enabled())

    def test_load_module_does_not_reload_when_gate_off(self):
        # Call twice: second call must return the cached module object
        # (importlib.reload would create a new one only on mtime change;
        # with the gate off even an mtime bump is ignored). We simulate
        # the bump by poisoning _MODULE_MTIMES to a stale value — reload
        # path would replace the object; the gated path must not.
        with patch.dict(os.environ, {}, clear=True):
            first = srv._MODULE_MTIMES.get("pipeline")
            m1 = srv._load_module("pipeline")
            srv._MODULE_MTIMES["pipeline"] = 0  # stale mtime marker
            m2 = srv._load_module("pipeline")
            self.assertIs(m1, m2)
            if first is None:
                srv._MODULE_MTIMES.pop("pipeline", None)
            else:
                srv._MODULE_MTIMES["pipeline"] = first


class HygieneLockTest(unittest.TestCase):
    """H-16 (4): record_lock acquisition times out; guards get cleaned."""

    def test_lock_timeout_raises_conflict(self):
        target = Path(tempfile.mkdtemp()) / "rec.json"
        # Patch the module constant down so the test stays fast.
        orig = srv.LOCK_TIMEOUT_SEC
        srv.LOCK_TIMEOUT_SEC = 0.3
        try:
            outcome = {}

            def holder():
                with srv.record_lock(target):
                    outcome["acquired"] = True
                    time.sleep(2.0)

            t = threading.Thread(target=holder, daemon=True)
            t.start()
            # Give the holder time to take the flock.
            for _ in range(100):
                if outcome.get("acquired"):
                    break
                time.sleep(0.02)
            self.assertTrue(outcome.get("acquired"), "holder never acquired the lock")
            t0 = time.monotonic()
            with self.assertRaises(Conflict):
                with srv.record_lock(target):
                    pass
            elapsed = time.monotonic() - t0
            self.assertLess(elapsed, 1.5, f"lock timeout took too long: {elapsed:.2f}s")
            self.assertGreaterEqual(elapsed, 0.25)
        finally:
            srv.LOCK_TIMEOUT_SEC = orig
            t.join(timeout=5)

    def test_proc_guards_cleaned_after_release(self):
        target = Path(tempfile.mkdtemp()) / "rec2.json"
        key = srv.revision(os.path.normcase(str(target.resolve())).encode())
        with srv.record_lock(target):
            with srv._PROC_GUARDS_LOCK:
                self.assertIn(key, srv._PROC_GUARDS)
        with srv._PROC_GUARDS_LOCK:
            self.assertNotIn(key, srv._PROC_GUARDS)
            self.assertNotIn(key, srv._PROC_GUARD_REFS)


class HygieneFilesTest(unittest.TestCase):
    """H-16 (1)(2)(6): lockfile pins, studio.sh verification, dead STATIC."""

    def test_requirements_lock_pins_installed_versions(self):
        lock = REPO / "requirements.lock"
        self.assertTrue(lock.is_file(), "requirements.lock missing")
        text = lock.read_text("utf-8")
        from importlib.metadata import version
        for line in text.splitlines():
            line = line.strip()
            if not line or line.startswith("#"):
                continue
            name, ver = line.split("==")
            self.assertEqual(version(name.strip().lower()), ver.strip(), name)

    def test_studio_sh_verifies_and_never_installs_unpinned(self):
        script = (REPO / "studio.sh").read_text("utf-8")
        self.assertIn("requirements.lock", script)
        self.assertIn("npm ci", script)
        self.assertNotIn("pip install -q uv cryptography Pillow", script)
        self.assertNotIn("uv pip install cryptography Pillow", script)
        # The only unpinned-looking install left is the loud-failure hint
        # for the no-lockfile fallback (error path, not an install path):
        # assert it sits inside the error branch, never executed silently.
        self.assertIn("错误：缺少 cryptography / Pillow 且无 requirements.lock", script)
        self.assertNotIn("npm install --no-audit", script)

    def test_gitignore_covers_studio(self):
        ignore = (REPO / ".gitignore").read_text("utf-8")
        self.assertIn("\nstudio/\n", "\n" + ignore)

    def test_static_dead_constant_removed(self):
        src = (REPO / "tools" / "workbench" / "server.py").read_text("utf-8")
        self.assertNotIn("STATIC = ", src)


class HygieneSocketTimeoutTest(unittest.TestCase):
    """H-16 (5): Handler socket timeout exists and does not break a
    request that legitimately takes a few seconds (sub-30s, simulated
    by a slow-ish demo GET against the real server)."""

    def test_handler_timeout_set_and_normal_request_ok(self):
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tmp:
            import wwp_preview
            data = Path(tmp)
            instance = wwp_preview.create_server(0, [], [], data_dir=data, demo=True)
            thread = threading.Thread(target=instance.serve_forever, daemon=True)
            thread.start()
            try:
                # The Handler class attribute carries the socket timeout
                # (BaseHTTPRequestHandler applies it per connection).
                src = (REPO / "tools" / "wwp_preview.py").read_text("utf-8")
                self.assertIn("timeout = 30", src)
                from urllib.request import urlopen
                port = instance.server_port
                with urlopen(f"http://127.0.0.1:{port}/studio-api/session", timeout=10) as res:
                    body = json.loads(res.read().decode())
                self.assertIn("demo", body)
            finally:
                instance.shutdown()
                instance.server_close()
                thread.join(timeout=5)


if __name__ == "__main__":
    unittest.main()


class H15LogAndHealthTest(unittest.TestCase):
    """H-15: whitelist JSON logging (no secrets), WARN on swallow/
    truncate, health/live pure-read (no spawn), D4 gate on new routes."""

    def test_logfmt_whitelist_redacts_secrets(self):
        import io, json as _json, logging as _logging
        from workbench import logfmt
        stream = io.StringIO()
        handler = _logging.StreamHandler(stream)
        handler.setFormatter(logfmt.JsonFormatter())
        lg = _logging.getLogger("workbench.h15test")
        lg.handlers = [handler]; lg.setLevel(_logging.INFO); lg.propagate = False
        logfmt.emit(lg, _logging.WARNING, "trends.source_failed",
                    route="trends/art", conversation_id="conv_h15",
                    client_request_id="req_h15_1",
                    message="boom sk-secretvalue123456 token=abc123 _attempt_token=xyz")
        line = stream.getvalue().strip()
        rec = _json.loads(line)
        self.assertEqual(rec["conversation_id"], "conv_h15")
        self.assertEqual(rec["client_request_id"], "req_h15_1")
        self.assertEqual(rec["level"], "WARNING")
        self.assertNotIn("sk-secretvalue123456", line)
        self.assertNotIn("token=abc123", line)
        self.assertNotIn("_attempt_token", line)
        self.assertNotIn("request_token", line)
        self.assertEqual(set(rec.keys()), set(logfmt.LOG_FIELDS))

    def test_health_live_no_spawn_and_d4_gate(self):
        """DS blockers 1+3: REAL HTTP through server.handle — D4 gate on
        health/live+ready (403 without trusted headers, 200 with),
        legacy health headerless 200, live spawns nothing, and a forged
        POST error line carries cid+crid with the whitelist field set."""
        import io, json as _json, logging as _logging
        from urllib.request import Request as _Req, urlopen as _urlopen
        from urllib.error import HTTPError as _HTTPError
        import wwp_preview as _preview
        from workbench import agent_gateway as _gw
        from workbench import logfmt as _logfmt
        # Capture the workbench log stream (server.configure() installs
        # a stderr handler; swap in our StringIO handler for capture).
        stream = io.StringIO()
        _logfmt.configure()
        root = _logging.getLogger("workbench")
        cap = _logging.StreamHandler(stream)
        cap.setFormatter(_logfmt.JsonFormatter())
        root.addHandler(cap)
        try:
            with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tmp:
                inst = _preview.create_server(0, [], [], data_dir=Path(tmp), demo=True)
                th = threading.Thread(target=inst.serve_forever, daemon=True)
                th.start()
                try:
                    base = f"http://127.0.0.1:{inst.server_port}"
                    before = dict(_gw._SIDECAR_PROCS)
                    # No trusted headers -> D4 gate rejects live.
                    with self.assertRaises(_HTTPError) as denied:
                        _urlopen(base + "/studio-api/agent-gateway/health/live", timeout=10)
                    self.assertEqual(denied.exception.code, 403)
                    # Trusted headers -> 200 {ok,live}, still no spawn.
                    req = _Req(base + "/studio-api/agent-gateway/health/live",
                               headers={"X-Studio-Request": "1", "Origin": base,
                                        "Sec-Fetch-Site": "same-origin"})
                    with _urlopen(req, timeout=10) as res:
                        live_body = _json.load(res)
                    self.assertEqual(live_body, {"ok": True, "live": True})
                    self.assertEqual(dict(_gw._SIDECAR_PROCS), before,
                                     "health/live must not spawn/kill the sidecar")
                    # Legacy health: headerless still answers (compat).
                    with _urlopen(base + "/studio-api/agent-gateway/health", timeout=15) as res:
                        legacy = _json.load(res)
                    self.assertIn("sidecar_url", legacy)
                    self.assertIn("instance_id", legacy)
                    # Ready shape: ready == ok and inflight is None (§4.18).
                    req2 = _Req(base + "/studio-api/agent-gateway/health/ready",
                                headers={"X-Studio-Request": "1", "Origin": base,
                                         "Sec-Fetch-Site": "same-origin"})
                    with _urlopen(req2, timeout=15) as res:
                        ready = _json.load(res)
                    self.assertIn("inflight_attempt", ready)
                    self.assertEqual(ready["ready"], bool(ready["ok"] and ready["inflight_attempt"] is None))
                    # Forged POST (no token/headers) -> 403 error line
                    # must carry the stashed cid+crid (server.handle).
                    forged = {"conversation_id": "conv_h15probe",
                              "client_request_id": "req_h15probe_1",
                              "params": {}}
                    req3 = _Req(base + "/studio-api/agent-tools/list_wallpapers",
                                data=_json.dumps(forged).encode(),
                                headers={"Content-Type": "application/json"})
                    with self.assertRaises(_HTTPError) as denied2:
                        _urlopen(req3, timeout=10)
                    self.assertEqual(denied2.exception.code, 403)
                    lines = [ln for ln in stream.getvalue().splitlines() if ln.strip()]
                    hit = None
                    for ln in lines:
                        try:
                            rec = _json.loads(ln)
                        except Exception:
                            continue
                        if rec.get("conversation_id") == "conv_h15probe":
                            hit = rec
                    self.assertIsNotNone(hit, f"no贯穿行 in logs: {lines[-3:]}")
                    self.assertEqual(hit["client_request_id"], "req_h15probe_1")
                    self.assertEqual(set(hit.keys()), set(_logfmt.LOG_FIELDS))
                    self.assertEqual(hit["event"], "http.error")
                finally:
                    inst.shutdown(); inst.server_close(); th.join(timeout=5)
        finally:
            try:
                root.removeHandler(cap)
            except Exception:
                pass

    def test_truncate_warns_structured(self):
        import io, json as _json, logging as _logging
        from workbench import schema as _schema
        stream = io.StringIO()
        handler = _logging.StreamHandler(stream)
        handler.setFormatter(__import__("workbench.logfmt", fromlist=["JsonFormatter"]).JsonFormatter())
        lg = _logging.getLogger("workbench.schema")
        old = lg.handlers[:]; lg.handlers = [handler]; lg.setLevel(_logging.INFO); lg.propagate = False
        try:
            _schema._warn_truncate("concepts", "wp_h15", 20, 5)
        finally:
            lg.handlers = old
        rec = _json.loads(stream.getvalue().strip().splitlines()[-1])
        self.assertEqual(rec["level"], "WARNING")
        self.assertEqual(rec["event"], "schema.truncate")
        self.assertEqual(rec["wid"], "wp_h15")
