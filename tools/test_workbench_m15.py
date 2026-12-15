"""M1.5 process isolation (FINAL §3-D9 / §6): per-data-dir sidecar namespace.

Two demo instances (distinct --demo-dir + distinct ports) must run their Pi
sidecars in parallel without replacing each other, and stopping one must not
disturb the other. A foreign sidecar squatting on an explicitly pinned port
must be recognised as an orphan (instance_id / token mismatch) and replaced.

Everything here is sealed: --demo-dir temp dirs, fake model
(WWP_AGENT_FAKE_MODEL=1), loopback only, no real provider/studio data.
"""
import hashlib
import json
import os
import socket
import tempfile
import time
import unittest
import urllib.request
from pathlib import Path
from unittest.mock import patch

from workbench import agent_gateway, projects
from workbench.server import Context


def _free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def _health(port: int):
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{port}/agent/health", timeout=2) as r:
            data = json.loads(r.read())
            return data if isinstance(data, dict) else None
    except Exception:
        return None


def _expected_tail(ctx) -> str:
    digest = hashlib.sha256(str(Path(ctx.data).resolve()).encode("utf-8")).hexdigest()
    return f"{digest[:12]}-{(ctx.request_token or '')[-6:]}"


class InstanceNamespaceTest(unittest.TestCase):
    """Pure namespace derivation: hash naming, port derivation, handshake."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)
        self.addCleanup(self.tmp.cleanup)
        self.data_a = Path(self.tmp.name) / "demo-a"
        self.data_b = Path(self.tmp.name) / "demo-b"
        self.ctx_a = Context(projects.HUB, self.data_a, demo=True)
        self.ctx_b = Context(projects.HUB, self.data_b, demo=True)

    def test_pid_log_namespaced_by_data_hash(self):
        for ctx in (self.ctx_a, self.ctx_b):
            digest = hashlib.sha256(str(Path(ctx.data).resolve()).encode()).hexdigest()[:12]
            self.assertEqual(agent_gateway._sidecar_pid_file(ctx).name, f"wwp-agent-sidecar-{digest}.pid")
            self.assertEqual(agent_gateway._sidecar_log_file(ctx).name, f"wwp-agent-sidecar-{digest}.log")
        self.assertNotEqual(
            agent_gateway._sidecar_pid_file(self.ctx_a),
            agent_gateway._sidecar_pid_file(self.ctx_b),
        )
        # Legacy shared alias keeps the pre-M1.5 port-only name (compat).
        self.assertEqual(agent_gateway._SIDECAR_PID_FILE.name, f"wwp-agent-sidecar-{agent_gateway._SIDECAR_PORT}.pid")

    def test_instance_id_is_data_hash_plus_token_tail(self):
        self.assertEqual(agent_gateway._instance_id(self.ctx_a, self.ctx_a.request_token), _expected_tail(self.ctx_a))
        self.assertNotEqual(
            agent_gateway._instance_id(self.ctx_a, self.ctx_a.request_token),
            agent_gateway._instance_id(self.ctx_b, self.ctx_b.request_token),
        )
        # No token configured: bare hash, never crashes.
        self.assertEqual(
            agent_gateway._instance_id(self.ctx_a, ""),
            hashlib.sha256(str(self.data_a.resolve()).encode()).hexdigest()[:12],
        )

    def test_derived_ports_distinct_and_studio_8765_maps_to_4319(self):
        with patch.dict(os.environ, {}, clear=False):
            os.environ.pop("WWP_AGENT_SIDECAR_PORT", None)
            agent_gateway._SIDECAR_PORTS.clear()
            prod = Context(projects.HUB, Path(self.tmp.name) / "prod", demo=True)
            prod.port = 8765
            self.assertEqual(agent_gateway._sidecar_port(prod), 4319)
            pa = agent_gateway._sidecar_port(self.ctx_a)
            pb = agent_gateway._sidecar_port(self.ctx_b)
            self.assertNotEqual(pa, pb)
            self.assertTrue(20000 <= pa <= 39999, pa)
            self.assertTrue(20000 <= pb <= 39999, pb)
            # Stable per instance within the process.
            self.assertEqual(agent_gateway._sidecar_port(self.ctx_a), pa)
            # Explicit env still pins (legacy/test escape hatch).
            with patch.dict(os.environ, {"WWP_AGENT_SIDECAR_PORT": "44931"}):
                self.assertEqual(agent_gateway._sidecar_port(self.ctx_a), 44931)

    def test_instance_matches_handshake_and_legacy_fallback(self):
        tok = self.ctx_a.request_token
        mine = agent_gateway._instance_id(self.ctx_a, tok)
        self.assertTrue(agent_gateway._instance_matches({"instance_id": mine, "token_hint": tok[-6:]}, self.ctx_a, tok))
        # Foreign instance on the same port: orphan, even with a matching token tail.
        foreign = agent_gateway._instance_id(self.ctx_b, tok)
        self.assertFalse(agent_gateway._instance_matches({"instance_id": foreign, "token_hint": tok[-6:]}, self.ctx_a, tok))
        # Rotated token: tail inside instance_id differs -> orphan.
        stale = agent_gateway._instance_id(self.ctx_a, "rotated-token-value")
        self.assertFalse(agent_gateway._instance_matches({"instance_id": stale}, self.ctx_a, tok))
        # Legacy sidecar (no instance_id): token-hint semantics preserved.
        self.assertTrue(agent_gateway._instance_matches({"token_hint": tok[-6:]}, self.ctx_a, tok))
        self.assertFalse(agent_gateway._instance_matches({"token_hint": "zzzzzz"}, self.ctx_a, tok))
        self.assertTrue(agent_gateway._instance_matches({}, self.ctx_a, tok))
        self.assertFalse(agent_gateway._instance_matches(None, self.ctx_a, tok))


class ParallelDemoInstancesTest(unittest.TestCase):
    """Two sealed demo sidecars in parallel; stopping one spares the other."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)
        self.addCleanup(self.tmp.cleanup)
        self.ctxs = []
        self._env = patch.dict(os.environ, {"WWP_AGENT_FAKE_MODEL": "1"}, clear=False)
        self._env.start()
        self.addCleanup(self._env.stop)
        os.environ.pop("WWP_AGENT_SIDECAR_PORT", None)
        agent_gateway._SIDECAR_PORTS.clear()
        self.addCleanup(self._stop_all)

    def _stop_all(self):
        for ctx in list(self.ctxs):
            try:
                agent_gateway._kill_pidfile_sidecar(ctx)
            except Exception:
                pass
            proc = agent_gateway._SIDECAR_PROCS.pop(agent_gateway._data_key(ctx), None)
            if proc is not None:
                try:
                    proc.terminate()
                    proc.wait(timeout=3)
                except Exception:
                    try:
                        proc.kill()
                    except Exception:
                        pass
        agent_gateway._SIDECAR_PORTS.clear()

    def _ctx(self, name: str) -> Context:
        data = Path(self.tmp.name) / name
        data.mkdir(parents=True, exist_ok=True)
        ctx = Context(projects.HUB, data, demo=True)
        self.ctxs.append(ctx)
        return ctx

    def test_two_demo_sidecars_run_in_parallel_independently(self):
        if agent_gateway._find_node() is None:
            self.skipTest("no Linux node available for sidecar spawn")
        ctx_a = self._ctx("demo-a")
        ctx_b = self._ctx("demo-b")
        self.assertTrue(agent_gateway._ensure_sidecar(ctx_a), agent_gateway._SIDECAR_LAST_ERROR)
        self.assertTrue(agent_gateway._ensure_sidecar(ctx_b), agent_gateway._SIDECAR_LAST_ERROR)

        port_a, port_b = agent_gateway._sidecar_port(ctx_a), agent_gateway._sidecar_port(ctx_b)
        self.assertNotEqual(port_a, port_b)
        health_a, health_b = _health(port_a), _health(port_b)
        self.assertIsNotNone(health_a)
        self.assertIsNotNone(health_b)
        self.assertTrue(health_a["ok"], health_a)
        self.assertTrue(health_b["ok"], health_b)
        # Each health reports ITS instance id (data hash + own token tail).
        self.assertEqual(health_a.get("instance_id"), _expected_tail(ctx_a))
        self.assertEqual(health_b.get("instance_id"), _expected_tail(ctx_b))
        self.assertNotEqual(health_a["instance_id"], health_b["instance_id"])
        # Legacy fields intact (old consumers must not break).
        for h in (health_a, health_b):
            self.assertIn("pi_version", h)
            self.assertIn("token_hint", h)

        # Gateway health route: additive fields, old fields unchanged.
        route = agent_gateway.get(ctx_a, "health", {})
        self.assertTrue(route["ok"], route)
        self.assertEqual(route["sidecar_port"], port_a)
        self.assertEqual(route["instance_id"], _expected_tail(ctx_a))
        self.assertEqual(route["sidecar_url"], f"http://127.0.0.1:{port_a}")
        self.assertIn("node", route)
        self.assertIn("last_error", route)

        # Stopping A (its own pidfile/proc only) leaves B fully healthy.
        self.assertTrue(agent_gateway._kill_pidfile_sidecar(ctx_a))
        proc_a = agent_gateway._SIDECAR_PROCS.pop(agent_gateway._data_key(ctx_a), None)
        if proc_a is not None:
            try:
                proc_a.wait(timeout=5)
            except Exception:
                pass
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline and _health(port_a) is not None:
            time.sleep(0.2)
        self.assertIsNone(_health(port_a), "instance A sidecar should be gone")
        health_b2 = _health(port_b)
        self.assertIsNotNone(health_b2, "instance B must survive A's stop")
        self.assertTrue(health_b2["ok"], health_b2)
        self.assertEqual(health_b2.get("instance_id"), _expected_tail(ctx_b))

    def test_same_port_foreign_sidecar_is_orphan_and_replaced(self):
        if agent_gateway._find_node() is None:
            self.skipTest("no Linux node available for sidecar spawn")
        port = _free_port()
        # Foreign squatter: a real sidecar bound to the pinned port but
        # started under another instance's id/token.
        foreign_ctx = self._ctx("demo-foreign")
        with patch.dict(os.environ, {"WWP_AGENT_SIDECAR_PORT": str(port)}):
            agent_gateway._SIDECAR_PORTS.clear()
            self.assertTrue(agent_gateway._ensure_sidecar(foreign_ctx), agent_gateway._SIDECAR_LAST_ERROR)
            squatter = _health(port)
            self.assertIsNotNone(squatter)
            self.assertEqual(squatter.get("instance_id"), _expected_tail(foreign_ctx))

            victim = self._ctx("demo-victim")
            # Handshake must reject the squatter before any spawn happens.
            self.assertFalse(agent_gateway._instance_matches(squatter, victim, victim.request_token))
            self.assertTrue(agent_gateway._ensure_sidecar(victim), agent_gateway._SIDECAR_LAST_ERROR)
            replaced = _health(port)
            self.assertIsNotNone(replaced)
            self.assertTrue(replaced["ok"], replaced)
            self.assertEqual(replaced.get("instance_id"), _expected_tail(victim))
            self.assertNotEqual(replaced.get("instance_id"), _expected_tail(foreign_ctx))


if __name__ == "__main__":
    unittest.main()
