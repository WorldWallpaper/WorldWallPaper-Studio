"""Scheduler ownership lock (FINAL §3-D3): one studio instance per data dir.

The lock lives INSIDE the data directory at ``ctx.data/.runtime/
scheduler.lock`` and is taken non-blocking (``LOCK_EX|LOCK_NB``, the
``trends.file_lock`` variant of ``server.record_lock``): a second process
opening the same data directory fails immediately with ``Conflict``
("已有工作台实例在运行") instead of queuing into a fake success. The lock
is held for the process lifetime (startup acquire, exit release via
``close()`` / the ``with`` form); the OS releases it on process death, so
a crashed holder never wedges the directory.

Probe basis (recorded 2026-12-15): flock LOCK_EX|LOCK_NB semantics were
verified both on a local temp dir (ext4) and on /mnt/d (9p/NTFS) —
holder acquires, a second open file description is correctly refused,
release reopens acquisition. Cross-process exclusion was subsequently
verified on BOTH filesystems (ext4 temp dir, and /mnt/d 9p: child
process holding the lock makes the parent's acquire raise Conflict).
Because the in-directory semantics held, the D3 fallback (hash-named
lock in the OS temp dir, record_lock style) is NOT triggered;
``lock_path`` stays in-directory.

This lock is deliberately separate from the M1.5 sidecar port namespace
(data-dir-hash pidfile/log + derived port + instance_id handshake):
ownership answers "may a scheduler run over this data directory at
all", the port namespace answers "which sidecar belongs to this
instance". Tests assert the two independently.
"""
from __future__ import annotations

import os
from pathlib import Path

from .server import Conflict

_LOCK_NAME = "scheduler.lock"
_OWNERSHIP_MESSAGE = "已有工作台实例在运行：同一数据目录只能启动一个工作台，请先关闭已运行实例后重试。"


def lock_path(ctx) -> Path:
    """In-directory lock path (D3 primary placement, probe-verified)."""
    return Path(ctx.data) / ".runtime" / _LOCK_NAME


class SchedulerLock:
    """Process-lifetime ownership handle. ``acquire`` is non-blocking and
    raises ``Conflict`` when another process holds the lock."""

    def __init__(self, ctx):
        self.ctx = ctx
        self.path = lock_path(ctx)
        self._handle = None

    def acquire(self) -> "SchedulerLock":
        if self._handle is not None:
            return self
        self.path.parent.mkdir(parents=True, exist_ok=True)
        handle = self.path.open("a+b")
        try:
            if os.name == "nt":
                import msvcrt
                if handle.tell() == 0:
                    handle.write(b"0")
                    handle.flush()
                handle.seek(0)
                try:
                    msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
                except OSError as exc:
                    raise Conflict(_OWNERSHIP_MESSAGE) from exc
            else:
                import fcntl
                try:
                    fcntl.flock(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
                except BlockingIOError as exc:
                    raise Conflict(_OWNERSHIP_MESSAGE) from exc
        except BaseException:
            handle.close()
            raise
        self._handle = handle
        return self

    def release(self) -> None:
        handle, self._handle = self._handle, None
        if handle is None:
            return
        try:
            if os.name == "nt":
                import msvcrt
                handle.seek(0)
                msvcrt.locking(handle.fileno(), msvcrt.LK_UNLCK, 1)
            else:
                import fcntl
                fcntl.flock(handle.fileno(), fcntl.LOCK_UN)
        except OSError:
            # Closing the fd releases the lock regardless; never let a
            # best-effort unlock failure mask shutdown.
            pass
        finally:
            handle.close()

    close = release

    def __enter__(self) -> "SchedulerLock":
        return self.acquire()

    def __exit__(self, *exc) -> None:
        self.release()


def acquire(ctx) -> SchedulerLock:
    """Take ownership for ``ctx`` or raise ``Conflict`` immediately."""
    return SchedulerLock(ctx).acquire()


__all__ = ["SchedulerLock", "acquire", "lock_path"]
