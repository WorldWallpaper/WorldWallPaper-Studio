"""M2 scheduler ownership lock (FINAL §3-D3), asserted SEPARATELY from M1.5.

D3 lock (this file): one instance per data directory, non-blocking
LOCK_EX|LOCK_NB at ctx.data/.runtime/scheduler.lock, second opener fails
immediately with Conflict.
M1.5 namespace (test_workbench_m15.py): data-dir-hash pidfile/log +
derived sidecar port + instance_id. The two are independent mechanisms;
neither test file's green may stand in for the other.
"""
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from workbench import projects, scheduler_lock
from workbench.server import Context, Conflict

_REPO = Path(__file__).resolve().parent.parent
_TOOLS = _REPO / "tools"


def _ctx(base: Path, name: str) -> Context:
    return Context(projects.HUB, base / name, demo=True)


def _child_acquire(data: Path, ready: Path, hold_seconds: float = 20) -> subprocess.Popen:
    """Spawn a short-lived holder process that acquires the lock, signals
    readiness via a file, then sleeps (killed by the parent test)."""
    code = (
        "import sys, time\n"
        "sys.path.insert(0, sys.argv[1])\n"
        "from pathlib import Path\n"
        "from workbench import scheduler_lock\n"
        "from workbench.server import Context\n"
        "import workbench.projects as projects\n"
        f"ctx = Context(projects.HUB, Path({str(data)!r}), demo=True)\n"
        "lock = scheduler_lock.acquire(ctx)\n"
        f"Path({str(ready)!r}).write_text('ready')\n"
        f"time.sleep({hold_seconds})\n"
    )
    return subprocess.Popen(
        [sys.executable, "-c", code, str(_TOOLS)],
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )


def _wait_ready(ready: Path, proc: subprocess.Popen, timeout: float = 15.0) -> bool:
    import time
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if ready.is_file():
            return True
        if proc.poll() is not None:
            return False
        time.sleep(0.1)
    return False


class LockPlacementTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)
        self.addCleanup(self.tmp.cleanup)
        self.base = Path(self.tmp.name)

    def test_lock_path_is_in_directory_per_probe(self):
        ctx = _ctx(self.base, "demo-a")
        expected = ctx.data / ".runtime" / "scheduler.lock"
        self.assertEqual(scheduler_lock.lock_path(ctx), expected)
        with scheduler_lock.acquire(ctx):
            self.assertTrue(expected.is_file())
        # Released on exit: a fresh acquire succeeds immediately.
        with scheduler_lock.acquire(ctx):
            pass


class SameProcessExclusionTest(unittest.TestCase):
    """Two independent handles (second OFD) on one data dir: second fails."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)
        self.addCleanup(self.tmp.cleanup)
        self.base = Path(self.tmp.name)
        self.ctx = _ctx(self.base, "demo-a")

    def test_second_handle_fails_immediately_then_release_allows(self):
        first = scheduler_lock.acquire(self.ctx)
        try:
            with self.assertRaises(Conflict) as cm:
                scheduler_lock.acquire(self.ctx)
            self.assertIn("已有工作台实例在运行", str(cm.exception))
        finally:
            first.release()
        with scheduler_lock.acquire(self.ctx):
            pass

    def test_different_data_dirs_parallel_same_process(self):
        ctx_b = _ctx(self.base, "demo-b")
        with scheduler_lock.acquire(self.ctx):
            with scheduler_lock.acquire(ctx_b):
                pass


class CrossProcessExclusionTest(unittest.TestCase):
    """True dual-process exclusion: child holds, parent fails, kill frees."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)
        self.addCleanup(self.tmp.cleanup)
        self.base = Path(self.tmp.name)
        self.data = self.base / "demo-a"
        self.ready = self.base / "ready.txt"
        self.child = None

    def tearDown(self):
        if self.child is not None and self.child.poll() is None:
            self.child.kill()
            self.child.wait(timeout=5)

    def test_second_process_fails_immediately(self):
        self.child = _child_acquire(self.data, self.ready)
        self.assertTrue(_wait_ready(self.ready, self.child), "holder child never became ready")
        ctx = Context(projects.HUB, self.data, demo=True)
        with self.assertRaises(Conflict) as cm:
            scheduler_lock.acquire(ctx)
        self.assertIn("已有工作台实例在运行", str(cm.exception))
        # Holder exits (killed): OS releases the flock, parent can acquire.
        self.child.kill()
        self.child.wait(timeout=5)
        self.child = None
        with scheduler_lock.acquire(ctx):
            pass

    def test_different_data_dir_child_does_not_block_parent(self):
        other = self.base / "demo-b"
        self.child = _child_acquire(other, self.ready)
        self.assertTrue(_wait_ready(self.ready, self.child))
        ctx_a = Context(projects.HUB, self.data, demo=True)
        with scheduler_lock.acquire(ctx_a):
            pass  # different directory: neither locks the other out


class MainEntryOwnershipTest(unittest.TestCase):
    """wwp_preview.main takes ownership before serving; second main exits."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)
        self.addCleanup(self.tmp.cleanup)
        self.base = Path(self.tmp.name)
        self.data = self.base / "demo-main"
        self.data.mkdir(parents=True, exist_ok=True)
        self.ready = self.base / "ready.txt"

    def _spawn_main(self, data: Path) -> subprocess.Popen:
        code = (
            "import sys\n"
            "sys.path.insert(0, sys.argv[1])\n"
            "sys.argv = ['wwp_preview.py', '--port', '0', '--no-open', '--demo-dir', sys.argv[2]]\n"
            "import wwp_preview\n"
            "wwp_preview.main()\n"
        )
        # DEVNULL, not PIPE: a serving child that fills an unread pipe
        # would block on write (ResourceWarning + hang); output of the
        # second-main case is captured via communicate() on its own pipe.
        return subprocess.Popen(
            [sys.executable, "-c", code, str(_TOOLS), str(data)],
            cwd=str(_REPO), stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        )

    def _assert_child_holds_lock(self, proc: subprocess.Popen, ctx: Context) -> None:
        """Poll until the child provably holds the lock (parent Conflict),
        so later assertions never race the child's startup window."""
        import time
        deadline = time.monotonic() + 20
        while time.monotonic() < deadline:
            self.assertIsNone(proc.poll(), "child exited before holding the lock")
            try:
                scheduler_lock.acquire(ctx).release()
            except Conflict:
                return  # child holds it — startup race closed
            time.sleep(0.2)
        self.fail("child never acquired the ownership lock")

    def test_second_main_on_same_data_dir_exits_with_ownership_error(self):
        first = self._spawn_main(self.data)
        ctx = Context(projects.HUB, self.data, demo=True)
        try:
            self._assert_child_holds_lock(first, ctx)
            lock_file = self.data / ".runtime" / "scheduler.lock"
            self.assertTrue(lock_file.is_file(), "first main never created the ownership lock file")
            code = (
                "import sys\n"
                "sys.path.insert(0, sys.argv[1])\n"
                "sys.argv = ['wwp_preview.py', '--port', '0', '--no-open', '--demo-dir', sys.argv[2]]\n"
                "import wwp_preview\n"
                "wwp_preview.main()\n"
            )
            second = subprocess.Popen(
                [sys.executable, "-c", code, str(_TOOLS), str(self.data)],
                cwd=str(_REPO), stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
            )
            try:
                out, _ = second.communicate(timeout=20)
            finally:
                if second.poll() is None:
                    second.kill()
                    second.wait(timeout=5)
            self.assertNotEqual(second.returncode, 0)
            self.assertIn("已有工作台实例在运行", out)
        finally:
            if first.poll() is None:
                first.kill()
                first.wait(timeout=5)

    def test_main_lock_released_on_clean_exit(self):
        # Real exit sequence (no startup-race window): child serves ->
        # parent proves Conflict (child holds) -> SIGINT -> child exits
        # rc=0 through main's finally release -> parent acquires.
        # Mutation pin: process death alone also drops flock, so
        # acquire-after-exit cannot by itself convict a removed
        # ownership.release() in main's finally. The child therefore
        # wraps SchedulerLock.release to drop a marker file BEFORE the
        # real release; deleting that finally call leaves no marker and
        # this test goes red (verified by mutation during development).
        import signal
        marker = self.base / "released.txt"
        code = (
            "import sys\n"
            "sys.path.insert(0, sys.argv[1])\n"
            "sys.argv = ['wwp_preview.py', '--port', '0', '--no-open', '--demo-dir', sys.argv[2]]\n"
            "from workbench import scheduler_lock as _sl\n"
            "_orig_release = _sl.SchedulerLock.release\n"
            "def _marking_release(self):\n"
            f"    open({str(marker)!r}, 'w').write('released')\n"
            "    return _orig_release(self)\n"
            "_sl.SchedulerLock.release = _marking_release\n"
            "import wwp_preview\n"
            "wwp_preview.main()\n"
        )
        proc = subprocess.Popen(
            [sys.executable, "-c", code, str(_TOOLS), str(self.data)],
            cwd=str(_REPO), stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        )
        ctx = Context(projects.HUB, self.data, demo=True)
        try:
            self._assert_child_holds_lock(proc, ctx)
            self.assertIsNone(proc.poll(), "child must still be serving before SIGINT")
            proc.send_signal(signal.SIGINT)
            rc = proc.wait(timeout=20)
            self.assertEqual(rc, 0, "clean SIGINT exit must return 0 through main()")
            self.assertTrue(marker.is_file(), "main finally never called ownership.release()")
            with scheduler_lock.acquire(ctx):
                pass
        finally:
            if proc.poll() is None:
                proc.kill()
                proc.wait(timeout=5)


if __name__ == "__main__":
    unittest.main()
