"""HTTP adapter for the project workbench. The wallpaper iframe stays on its isolated origin."""
from __future__ import annotations

import hashlib
import importlib
import json
import mimetypes
import os
import re
import secrets
import signal
import subprocess
import tempfile
import threading
import time
from contextlib import contextmanager
from dataclasses import dataclass, field
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlsplit

WEB = Path(__file__).resolve().parent
MODULES = {'ai_settings', 'skills', 'trends', 'pipeline', 'evolution', 'agent_tools', 'agent_gateway', 'run_store', 'scheduler_lock', 'run_dispatcher'}
# FINAL §4.15 stable error-code table — the ONLY codes server.handle may
# serialise into error bodies. Declaring a code anywhere else (or a stray
# `code` attribute on an unrelated exception) must never reach the wire.
_WIRE_ERROR_CODES = frozenset({
    'VALIDATION_FAILED', 'VERSION_CONFLICT', 'STAGE_NOT_ALLOWED',
    'NEEDS_APPROVAL', 'JOB_RUNNING', 'REFERENCE_READONLY',
    'WALLPAPER_NOT_FOUND', 'TOOL_UNAVAILABLE',
})
IMAGE_TYPES = {'.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.png': 'image/png', '.gif': 'image/gif'}
MAX_REQUEST = 24 * 1024 * 1024

_THREAD_LOCKS = threading.local()
_PROC_GUARDS: dict[str, threading.RLock] = {}
_PROC_GUARDS_LOCK = threading.Lock()
_MODULE_MTIMES: dict[str, int] = {}
_ACTIVE_PROCS: dict[str, set[int]] = {}
_ACTIVE_PROCS_LOCK = threading.Lock()


def kill_process_tree(pid: int) -> bool:
    if not pid or int(pid) <= 0:
        return False
    if os.name == 'nt':
        res = subprocess.run(
            ['taskkill', '/F', '/T', '/PID', str(int(pid))],
            capture_output=True,
            creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0),
        )
        return res.returncode == 0
    try:
        os.kill(int(pid), signal.SIGTERM)
        return True
    except OSError:
        return False


def register_proc(key: str, pid: int):
    if not key or not pid or int(pid) <= 0:
        return
    with _ACTIVE_PROCS_LOCK:
        _ACTIVE_PROCS.setdefault(key, set()).add(int(pid))


def unregister_proc(key: str, pid: int):
    if not key or not pid:
        return
    with _ACTIVE_PROCS_LOCK:
        s = _ACTIVE_PROCS.get(key)
        if s:
            s.discard(int(pid))
            if not s:
                _ACTIVE_PROCS.pop(key, None)


def cancel_procs(prefix: str) -> int:
    if not prefix:
        return 0
    with _ACTIVE_PROCS_LOCK:
        matched_keys = [k for k in _ACTIVE_PROCS if k == prefix or k.startswith(prefix)]
        pids = set()
        for k in matched_keys:
            pids.update(_ACTIVE_PROCS.pop(k, set()))
    killed = 0
    for pid in pids:
        if kill_process_tree(pid):
            killed += 1
    return killed


def _dev_reload_enabled() -> bool:
    # H-16: per-request hot reload is a DEV convenience only. Production
    # (default) never reloads: editing a file mid-flight previously 500'd
    # in-flight requests and split module versions across pooled threads.
    # Set WWP_DEV_RELOAD=1 to re-enable mtime-based reload for the closure.
    return os.environ.get("WWP_DEV_RELOAD") == "1"


def _load_module(module_name: str):
    # D-M2: pipeline must be in the reload closure — previously only this
    # module's own {schema,chat_threads,delivery_checks,evolution} were
    # watched, so agent/pipeline long-runs kept stale pipeline code while
    # schema hot-reloaded (version split). 'pipeline' is always revalidated.
    # H-16: the mtime reload above runs only when _dev_reload_enabled();
    # production imports are resolved once and cached by the interpreter.
    deps = ('schema', 'chat_threads', 'delivery_checks', 'evolution', 'pipeline', 'projects', 'run_store', 'scheduler_lock', 'run_dispatcher', module_name)
    for dep in dict.fromkeys(deps):
        py_file = WEB / f'{dep}.py'
        if not py_file.is_file():
            continue
        mtime = py_file.stat().st_mtime_ns
        mod = importlib.import_module('.' + dep, __package__)
        if not _dev_reload_enabled():
            continue
        prev = _MODULE_MTIMES.get(dep)
        if prev is not None and prev != mtime:
            mod = importlib.reload(mod)
        _MODULE_MTIMES[dep] = mtime
    return importlib.import_module('.' + module_name, __package__)


class Conflict(ValueError):
    pass


@dataclass
class Context:
    root: Path
    data: Path
    demo: bool = False
    lock: threading.RLock = field(default_factory=threading.RLock)
    request_token: str = field(default_factory=secrets.token_urlsafe, repr=False)
    # Actual listening port (set by create_server); agent gateway uses it to
    # point the Pi sidecar's tool callbacks at this studio instance.
    port: int = 0


def revision(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


LOCK_TIMEOUT_SEC = 10.0
_PROC_GUARD_REFS: dict[str, int] = {}


@contextmanager
def record_lock(path):
    """Reentrant per-thread and cross-process file lock.

    H-16: acquisition is bounded (LOCK_TIMEOUT_SEC). A holder that hangs
    can no longer deadlock every later thread forever — the waiter
    raises Conflict (handle() maps it to 409 + {error}, the existing
    structured shape) instead of blocking without limit."""
    key = revision(os.path.normcase(str(path.resolve())).encode())
    held = getattr(_THREAD_LOCKS, "held", None)
    if held is None:
        held = _THREAD_LOCKS.held = {}
    if held.get(key, 0) > 0:
        held[key] += 1
        try:
            yield
        finally:
            held[key] -= 1
        return
    with _PROC_GUARDS_LOCK:
        tlock = _PROC_GUARDS.setdefault(key, threading.RLock())
        _PROC_GUARD_REFS[key] = _PROC_GUARD_REFS.get(key, 0) + 1
    lock = Path(tempfile.gettempdir()) / ("wwp-record-" + key + ".lock")
    # The in-process guard is acquired first and is where a hung holder
    # actually blocks same-process waiters — bound it with the same
    # deadline, otherwise the flock poll below never gets to run.
    if not tlock.acquire(timeout=LOCK_TIMEOUT_SEC):
        with _PROC_GUARDS_LOCK:
            refs = _PROC_GUARD_REFS.get(key, 0) - 1
            if refs <= 0:
                _PROC_GUARD_REFS.pop(key, None)
                _PROC_GUARDS.pop(key, None)
            else:
                _PROC_GUARD_REFS[key] = refs
        raise Conflict(f"记录锁等待超时（>{LOCK_TIMEOUT_SEC:.0f}s），请稍后重试。")
    try:
        with lock.open("a+b") as handle:
            if os.name == "nt":
                # msvcrt LK_LOCK blocks (with internal retries) and has no
                # non-blocking variant portable here; keep semantics.
                import msvcrt
                if lock.stat().st_size == 0:
                    handle.write(b"\0")
                    handle.flush()
                handle.seek(0)
                msvcrt.locking(handle.fileno(), msvcrt.LK_LOCK, 1)
            else:
                import fcntl
                deadline = time.monotonic() + LOCK_TIMEOUT_SEC
                while True:
                    try:
                        fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
                        break
                    except BlockingIOError:
                        if time.monotonic() >= deadline:
                            raise Conflict(f"记录锁等待超时（>{LOCK_TIMEOUT_SEC:.0f}s），请稍后重试。")
                        time.sleep(0.05)
            held[key] = 1
            try:
                yield
            finally:
                held.pop(key, None)
                if os.name == "nt":
                    handle.seek(0)
                    msvcrt.locking(handle.fileno(), msvcrt.LK_UNLCK, 1)
                else:
                    fcntl.flock(handle, fcntl.LOCK_UN)
    finally:
        tlock.release()
        # H-16: drop the per-path guard once no thread references it.
        with _PROC_GUARDS_LOCK:
            refs = _PROC_GUARD_REFS.get(key, 0) - 1
            if refs <= 0:
                _PROC_GUARD_REFS.pop(key, None)
                _PROC_GUARDS.pop(key, None)
            else:
                _PROC_GUARD_REFS[key] = refs


def _fsync_dir(dirpath: Path) -> None:
    """H-13 (4): fsync the parent directory after rename so the directory
    entry itself is durable (a power loss otherwise can lose the rename
    even though the file contents were fsynced). Best-effort: platforms
    that cannot open a directory fd simply skip."""
    try:
        fd = os.open(str(dirpath), os.O_RDONLY)
    except OSError:
        return
    try:
        os.fsync(fd)
    except OSError:
        pass
    finally:
        os.close(fd)


_ORPHAN_TMP_PREFIX = "tmp"


def cleanup_orphan_temps(dirpath: Path) -> int:
    """H-13 (4): sweep leftover NamedTemporaryFile orphans (prefix ``tmp``)
    from a data directory. Callers run this at boot paths only; failures
    are ignored so a sweep never blocks startup. Returns files removed."""
    removed = 0
    try:
        entries = list(dirpath.iterdir())
    except OSError:
        return 0
    for entry in entries:
        if entry.is_file() and entry.name.startswith(_ORPHAN_TMP_PREFIX):
            try:
                entry.unlink()
                removed += 1
            except OSError:
                pass
    return removed


def atomic_write(path: Path, data: bytes):
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as f:
        temp = Path(f.name)
        try:
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
        except BaseException:
            f.close()
            temp.unlink(missing_ok=True)
            raise
    try:
        os.replace(temp, path)
        _fsync_dir(path.parent)
    finally:
        temp.unlink(missing_ok=True)


def handle(handler, ctx, method):
    parts = urlsplit(handler.path)
    path = unquote(parts.path)
    if path != '/' and not path.startswith(('/studio/', '/studio-api/', '/studio-media/')):
        return False
    try:
        origin = 'http://127.0.0.1:' + str(handler.server.server_port)
        if handler.headers.get('Host') != origin.removeprefix('http://'):
            raise PermissionError('仅允许本机工作台访问。')
        if path.startswith('/studio-api/'):
            module, _, route = path[len('/studio-api/'):].partition('/')
            # Sidecar callbacks use /agent-tools/... while the module is
            # agent_tools; normalize the alias so the contract path works.
            # The frontend health probe likewise uses agent-gateway.
            if module == 'agent-tools':
                module = 'agent_tools'
            elif module == 'agent-gateway':
                module = 'agent_gateway'
            elif module == 'run-store':
                # M2 acceptance surface: URL uses run-store, module run_store.
                module = 'run_store'
            if module == 'session' and method == 'GET':
                result = {'demo': ctx.demo, 'request_token': ctx.request_token}
            else:
                if module not in MODULES:
                    raise FileNotFoundError
                service = _load_module(module)
                if method == 'POST':
                    length = int(handler.headers.get('Content-Length', '0'))
                    if length <= 0 or length > MAX_REQUEST:
                        raise ValueError('请求大小超出限制。')
                    data = json.loads(handler.rfile.read(length))
                    if not isinstance(data, dict):
                        raise ValueError('需要 JSON 对象。')
                    # H-15: stash correlation keys for the error log
                    # (existing keys only; token popped below, never logged).
                    handler._wwp_cid = str(data.get('conversation_id') or '')
                    handler._wwp_crid = str(data.get('client_request_id') or '')
                    token = data.pop('_studio_token', None)
                    session_ok = isinstance(token, str) and token.isascii() and secrets.compare_digest(token, ctx.request_token)
                    request_origin = handler.headers.get('Origin')
                    site = handler.headers.get('Sec-Fetch-Site')
                    trusted_headers = (
                        handler.headers.get('X-Studio-Request') == '1'
                        and request_origin in (None, 'null', origin)
                        and site not in ('cross-site', 'same-site')
                        and (request_origin == origin or site == 'same-origin')
                    )
                    if module == "ai_settings" and not (session_ok and trusted_headers):
                        raise PermissionError("请在当前工作台打开 AI 设置。")
                    if not session_ok and not trusted_headers:
                        raise PermissionError('无法确认提交来自当前工作台，请刷新本机工作台后重试。')
                    result = service.post(ctx, route, data)
                else:
                    # FINAL §3-D4 (M2 GET auth): new run-ledger GET routes
                    # (run/lookup/activity/events) require the same trusted
                    # header combination as POST — X-Studio-Request: 1 plus
                    # qualified Origin/Sec-Fetch-Site — and never a token in
                    # the URL. Legacy GET routes (conversation/work lists)
                    # stay ungated this slice; tightening them is a separate
                    # Phase B security item. This is the GET contract-freeze
                    # surface only (trusted headers + lookup triple key);
                    # cookie-isation / three-token separation (H-02) is NOT
                    # done here.
                    # H-15: new health/live + health/ready joins the D4
                    # trusted-header gate (legacy health stays ungated
                    # for frontend compatibility).
                    if module in ('run_store', 'ai_settings') or (module == 'agent_gateway' and route in ('health/live', 'health/ready')):
                        _req_origin = handler.headers.get('Origin')
                        _site = handler.headers.get('Sec-Fetch-Site')
                        _trusted = (
                            handler.headers.get('X-Studio-Request') == '1'
                            and _req_origin in (None, 'null', origin)
                            and _site not in ('cross-site', 'same-site')
                            and (_req_origin == origin or _site == 'same-origin')
                        )
                        if not _trusted:
                            raise PermissionError('无法确认请求来自当前工作台，请刷新本机工作台后重试。')
                    query = {k: v[-1] for k, v in parse_qs(parts.query).items()}
                    result = service.get(ctx, route, query)
            if isinstance(result, tuple):
                payload, mime = result
                if isinstance(payload, Path):
                    send_file(handler, payload, mime)
                else:
                    handler.send_bytes(payload, mime, policy="sandbox; default-src 'none'; img-src data: 'self'; style-src 'unsafe-inline'")
            else:
                # Frozen acceptance contract (FINAL §4): a service may mark
                # its success envelope with `_http_status` (e.g. run-store
                # accept -> 202). The marker is transport-only: popped
                # before serialisation so it never persists in bodies.
                http_status = 200
                if isinstance(result, dict):
                    marker = result.pop("_http_status", None)
                    if isinstance(marker, int) and 100 <= marker <= 599:
                        http_status = marker
                handler.send_response(http_status)
                if module == "ai_settings":
                    handler.send_header("Cache-Control", "no-store")
                body = json.dumps(result, ensure_ascii=False).encode()
                handler.send_header('Content-Type', 'application/json; charset=utf-8')
                handler.send_header('Content-Length', str(len(body)))
                handler.end_headers()
                handler.wfile.write(body)
        elif method != 'GET':
            raise FileNotFoundError
        elif path.startswith('/studio-media/'):
            base = (ctx.data / 'wallpapers/assets').resolve()
            file = (ctx.data / path[len('/studio-media/'):]).resolve()
            mime = IMAGE_TYPES.get(file.suffix.lower())
            if file.suffix == '.mp4' and re.fullmatch(r'[0-9a-f]{64}', file.stem):
                mime = 'video/mp4'
            if not file.is_relative_to(base) or not mime:
                raise FileNotFoundError
            send_file(handler, file, mime)
        else:
            dist = (WEB / 'dist').resolve()
            rel = 'index.html' if path in ('/', '/studio/') else path.removeprefix('/studio/')
            target = (dist / rel).resolve()
            if not target.is_relative_to(dist) or not target.is_file():
                raise FileNotFoundError
            mime = 'text/javascript' if target.suffix in ('.js', '.mjs') else (mimetypes.guess_type(target.name)[0] or 'application/octet-stream')
            charset = '; charset=utf-8' if mime.startswith(('text/', 'application/json')) else ''
            handler.send_bytes(target.read_bytes(), mime + charset)
    except Exception as exc:
        # H-15: structured error log (whitelist fields only — route +
        # conversation/client keys when the request carried them; never
        # tokens/credentials). Correlation reuses existing keys only.
        try:
            from . import logfmt as _logfmt
            _logfmt.configure()
            _q = parse_qs(parts.query)
            _cid = (_q.get("conversation_id") or [""])[-1]
            _crid = (_q.get("client_request_id") or [""])[-1]
            _route = path
            if method == 'POST':
                # Body already consumed; correlation keys for POSTs are
                # recovered from the parsed payload when still in scope
                # via handler attributes set below (best-effort, empty ok).
                _cid = _cid or str(getattr(handler, "_wwp_cid", "") or "")
                _crid = _crid or str(getattr(handler, "_wwp_crid", "") or "")
            import logging as _logging
            _logfmt.emit(_logging.getLogger("workbench.server"), _logging.ERROR,
                         "http.error", route=_route, conversation_id=_cid,
                         client_request_id=_crid,
                         message=str(exc)[:300])
        except Exception:
            pass
        code = getattr(exc, 'status', None) or getattr(exc, 'status_code', None)
        if not isinstance(code, int):
            code = (
                409 if isinstance(exc, Conflict) or 'conflict' in type(exc).__name__.lower()
                else 404 if isinstance(exc, (FileNotFoundError, KeyError))
                else 403 if isinstance(exc, PermissionError)
                else 400 if isinstance(exc, (TypeError, ValueError, RuntimeError))
                else 500
            )
        handler.send_response(code)
        # §4.15: only codes from the frozen stable table may reach the
        # wire ({error, code}); anything else (absent, or a stray `code`
        # attribute a future exception class might accidentally carry)
        # keeps the legacy {error}-only shape. Discipline: declare codes
        # explicitly on the exception class/construction; never invent
        # new codes outside the §4.15 table.
        err_body = {'error': str(exc) or '记录不存在。'}
        err_code = getattr(exc, 'code', None)
        if err_code in _WIRE_ERROR_CODES:
            err_body['code'] = err_code
        body = json.dumps(err_body, ensure_ascii=False).encode()
        handler.send_header('Content-Type', 'application/json; charset=utf-8')
        handler.send_header('Content-Length', str(len(body)))
        handler.end_headers()
        handler.wfile.write(body)
    return True


def send_file(handler, path, mime):
    with path.open('rb') as f:
        size = os.fstat(f.fileno()).st_size
        start, end = 0, size - 1
        byte_range = handler.headers.get('Range')
        if byte_range:
            match = re.fullmatch(r'bytes=(\d*)-(\d*)', byte_range)
            if match and any(match.groups()):
                low, high = match.groups()
                start = int(low) if low else max(0, size - int(high))
                end = min(end, int(high)) if low and high else end
            if not match or not any(match.groups()) or start > end or start >= size:
                handler.send_response(416)
                handler.send_header('Content-Range', f'bytes */{size}')
                handler.end_headers()
                return
        handler.send_response(206 if byte_range else 200)
        if byte_range:
            handler.send_header('Content-Range', f'bytes {start}-{end}/{size}')
        handler.send_header('Accept-Ranges', 'bytes')
        handler.send_header('Content-Type', mime)
        handler.send_header('Content-Length', str(end - start + 1))
        handler.send_header('X-Content-Type-Options', 'nosniff')
        handler.send_header('Cache-Control', 'no-store')
        if 'html' in mime or 'svg' in mime:
            handler.send_header('Content-Security-Policy', "sandbox; default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'")
        handler.end_headers()
        f.seek(start)
        remaining = end - start + 1
        while remaining:
            chunk = f.read(min(65536, remaining))
            if not chunk:
                break
            try:
                handler.wfile.write(chunk)
            except (ConnectionError, BrokenPipeError):
                break
            remaining -= len(chunk)
