"""Single entry point from the chat UI to the Pi sidecar.

Frontend calls POST /studio-api/agent-gateway/prompt once per user turn.
This module:
- ensures the conversation's user message is persisted (no classification,
  no creation decision here — the LLM decides via tools),
- forwards the turn to the Pi sidecar (single HTTP call, NDJSON streamed back
  as a collected result for the current synchronous UI),
- appends the assistant reply to the conversation timeline,
- returns { reply, tool_calls, pending_interaction?, created_work_ids, view? }
  so the frontend can refresh works/view without a second chat call.

If the sidecar is unreachable, falls back to a clear error envelope; it never
silently routes to the legacy classifier/chat path.
"""
from __future__ import annotations

import hashlib
import json
import os
import socket
import subprocess
import tempfile
import threading
from contextlib import contextmanager
import time
import urllib.request
import uuid as _uuid_lib
from pathlib import Path

from . import agent_tools, pipeline, schema
from .server import atomic_write

# M1.5 process isolation (FINAL §3-D9 / §6): every studio instance (one
# ctx.data directory) namespaces its sidecar by that directory's path hash —
# pidfile/log names, the listen port, and the health-handshake instance_id.
# Two demo instances on different --demo-dir values therefore run sidecars in
# parallel without ever replacing each other, while an explicit
# WWP_AGENT_SIDECAR_PORT still pins the legacy shared-port behaviour.
_SIDECAR_PROCS: dict[str, subprocess.Popen] = {}
_SIDECAR_PORTS: dict[str, int] = {}
# Directory-sidecar state keyed by the resolved data-dir string. Kept as a
# plain dict of plain values so tests can point a simulated second instance
# at another key without touching process globals.
_SIDECAR_LAST_ERROR: str = ""


def _data_key(ctx) -> str:
    """Namespace key for one studio instance: its data directory, resolved.

    Resolution keeps symlinked/relative spellings of the same directory on
    one key; the fallback keeps keying stable even if the directory does
    not exist yet (demo dirs are created lazily by the store)."""
    raw = getattr(ctx, "data", None)
    if raw is None or str(raw) == "":
        return ""
    try:
        return str(Path(raw).resolve())
    except Exception:
        return str(raw)


def _ns_hash(ctx) -> str:
    return hashlib.sha256(_data_key(ctx).encode("utf-8")).hexdigest()[:12]


def _instance_id(ctx, token: str = "") -> str:
    """Handshake identity of this instance's sidecar (FINAL §3-D9):
    data-directory hash + token tail. The tail keeps the existing
    token-rotation orphan signal inside the same value; a sidecar that
    reports a different id belongs to another instance/port generation
    and is treated as an orphan."""
    tail = token[-6:] if token else ""
    return f"{_ns_hash(ctx)}-{tail}" if tail else _ns_hash(ctx)


def _parse_port_env(raw) -> int | None:
    try:
        port = int(raw)
    except (TypeError, ValueError):
        raise ValueError(f"环境变量 WWP_AGENT_SIDECAR_PORT 非法（应为端口号）：{raw!r}")
    if not (1 <= port <= 65535):
        raise ValueError(f"环境变量 WWP_AGENT_SIDECAR_PORT 超出端口范围：{port}")
    return port


def _sidecar_port(ctx=None) -> int:
    """Listen port for this instance's sidecar.

    Explicit env wins (legacy/tests that pre-allocate a free port). Without
    it, derive a stable port from the instance's studio port when known
    (8765 -> 4319 keeps the historical real-studio default), else hash the
    data directory into the ephemeral band and remember the choice.
    """
    raw = os.environ.get("WWP_AGENT_SIDECAR_PORT", "")
    if raw:
        return _parse_port_env(raw)
    if ctx is None:
        return 4319
    key = _data_key(ctx)
    if key in _SIDECAR_PORTS:
        return _SIDECAR_PORTS[key]
    studio_port = 0
    try:
        studio_port = int(getattr(ctx, "port", 0) or 0)
    except Exception:
        studio_port = 0
    if studio_port and studio_port != 8765:
        port = 20000 + (abs(studio_port) % 20000)
    elif studio_port == 8765:
        port = 4319
    else:
        digest = int(hashlib.sha256(key.encode("utf-8")).hexdigest()[:8], 16)
        port = 20000 + (digest % 20000)
    _SIDECAR_PORTS[key] = port
    return port


def _free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def _sidecar_url(ctx=None) -> str:
    return f"http://127.0.0.1:{_sidecar_port(ctx)}"


def _pid_file_for_key(key: str) -> Path:
    digest = hashlib.sha256(key.encode("utf-8")).hexdigest()[:12]
    return Path(tempfile.gettempdir()) / f"wwp-agent-sidecar-{digest}.pid"


def _sidecar_pid_file(ctx=None) -> Path:
    return _pid_file_for_key(_data_key(ctx))


def _sidecar_log_file(ctx=None) -> Path:
    return Path(tempfile.gettempdir()) / f"wwp-agent-sidecar-{_ns_hash(ctx)}.log"


def _legacy_pid_file() -> Path:
    return Path(tempfile.gettempdir()) / f"wwp-agent-sidecar-{_sidecar_port(None)}.pid"


def _legacy_log_file() -> Path:
    return Path(tempfile.gettempdir()) / f"wwp-agent-sidecar-{_sidecar_port(None)}.log"


# Back-compat aliases (tests/entrypoints may read them). The primary aliases
# now name the *legacy shared* files (pre-M1.5 port-only namespace) so old
# callers keep working; per-instance files come from _sidecar_pid_file(ctx).
# Values resolved lazily via helpers above — import stays side-effect free.
try:
    _SIDECAR_PORT = _sidecar_port(None)
except Exception:
    _SIDECAR_PORT = 4319
_SIDECAR_URL = f"http://127.0.0.1:{_SIDECAR_PORT}"
_SIDECAR_PID_FILE = _legacy_pid_file()
_SIDECAR_LOG_FILE = _legacy_log_file()
# Legacy single-process handle alias; the live registry is _SIDECAR_PROCS.
_SIDECAR_PROC: subprocess.Popen | None = None


def _find_node() -> str | None:
    """Resolve a native Node binary for Windows or Linux/WSL.

    Order: explicit ``WWP_NODE_BIN``, then native Node on PATH (on Linux, any ``.exe`` hit
    is skipped — a WSL user's PATH may resolve ``node`` to the Windows
    ``node.exe``, which cannot run the Linux sidecar entry), then
    well-known install locations and fixed paths.
    """
    import shutil

    explicit = os.environ.get("WWP_NODE_BIN", "")
    if explicit:
        return explicit
    if os.name == "nt":
        return shutil.which("node.exe")
    fixed = [
        shutil.which("node"),
        "/tmp/node-v22.21.1-linux-x64/bin/node",
        str(Path.home() / ".local/node/bin/node"),
        str(Path.home() / ".nvm/versions/node/default/bin/node"),
        "/usr/local/bin/node",
        "/usr/bin/node",
    ]
    for cand in fixed:
        if not cand:
            continue
        if cand.endswith(".exe"):
            continue
        p = Path(cand)
        if p.is_file() and os.access(p, os.X_OK):
            return cand
    # Fall back to the newest nvm-installed node when present.
    nvm_root = Path.home() / ".nvm/versions/node"
    if nvm_root.is_dir():
        versions = sorted((d for d in nvm_root.glob("*/bin/node") if d.is_file()), reverse=True)
        if versions:
            return str(versions[0])
    return None


def _sidecar_health(ctx=None) -> dict | None:
    try:
        with urllib.request.urlopen(f"{_sidecar_url(ctx)}/agent/health", timeout=2) as r:
            data = json.loads(r.read())
            return data if isinstance(data, dict) else None
    except Exception:
        return None


def _token_matches(hint: str | None, token: str) -> bool:
    # The sidecar reports only the last 6 chars of its configured token.
    # A missing hint (older sidecar build, or started without a token) cannot
    # prove staleness by itself; treat it as compatible rather than
    # restart-looping. We only reject a *present* mismatching hint.
    if not token or not hint:
        return True
    return hint == token[-6:]


def _instance_matches(health: dict | None, ctx, token: str) -> bool:
    """M1.5 handshake (FINAL §3-D9): a present instance_id must equal this
    instance's id (data-dir hash + token tail). A *missing* instance_id
    (older sidecar build) falls back to the token-hint check so legacy
    sidecars stay compatible instead of restart-looping; a present-but-
    different id is a foreign/orphan sidecar sharing the port.
    """
    if health is None:
        return False
    if health.get("pi_version") is None and health.get("instance_id") is None and health.get("token_hint") is None:
        # No handshake evidence at all (e.g. an empty health body): mirror
        # _token_matches' permissive missing-hint rule — without any
        # present-but-mismatching signal there is nothing to convict.
        return True
    reported = health.get("instance_id")
    if reported is None or reported == "":
        return _token_matches(health.get("token_hint"), token)
    return str(reported) == _instance_id(ctx, token)


def _pid_looks_like_sidecar(pid: int) -> bool:
    # H6: never signal by pid alone (pid reuse / shared /tmp pidfile across
    # instances would kill an unrelated process). Verify /proc/<pid>/cmdline
    # mentions the sidecar entry (node .../agent-sidecar/dist/index.js).
    try:
        raw = Path(f"/proc/{pid}/cmdline").read_bytes()
    except OSError:
        return False
    try:
        args = [p.decode("utf-8", "replace") for p in raw.split(b"\0") if p]
    except Exception:
        return False
    joined = " ".join(args)
    return "agent-sidecar" in joined and ("dist/index.js" in joined or "src/index.ts" in joined)


def _kill_pidfile_sidecar(ctx=None, pid_file: Path | None = None) -> bool:
    """Terminate a previous run's sidecar recorded in the pidfile.

    ``studio.sh stop`` only kills the Python server; the sidecar it spawned
    would otherwise survive as an orphan holding the old session token.
    Returns True when a recorded pid was actually signalled.
    H6: signal only when cmdline verifies the pid is our sidecar; otherwise
    just remove the stale pidfile (orphan cleanup semantics preserved).
    M1.5: ``ctx`` selects this instance's hashed pidfile; without it the
    legacy shared pidfile is used (back-compat, and the one studio.sh
    still cleans for the shared-port real instance).
    """
    target = pid_file if pid_file is not None else (_sidecar_pid_file(ctx) if ctx is not None else _SIDECAR_PID_FILE)
    try:
        raw = target.read_text()
        pid = int(raw.strip())
    except (OSError, ValueError):
        return False
    if pid <= 0 or pid == os.getpid():
        return False
    if not _pid_looks_like_sidecar(pid):
        try:
            target.unlink()
        except OSError:
            pass
        return False
    try:
        os.kill(pid, 15)  # SIGTERM
    except (OSError, ProcessLookupError):
        pass
    else:
        for _ in range(10):
            time.sleep(0.2)
            try:
                os.kill(pid, 0)
            except OSError:
                break
        else:
            try:
                os.kill(pid, 9)  # SIGKILL
            except OSError:
                pass
    try:
        target.unlink()
    except OSError:
        pass
    # Give the port a moment to free up before a respawn binds it.
    for _ in range(10):
        if _sidecar_health(ctx) is None:
            break
        time.sleep(0.2)
    return True


def _gateway_token(ctx) -> str:
    return getattr(ctx, "request_token", "") or ""


def _studio_port(ctx) -> int:
    # Prefer the actual listening port recorded on Context; fall back to env,
    # then the preview default. create_server(0) picks a random port, so the
    # env/default alone would point callbacks at the wrong instance.
    p = getattr(ctx, "port", 0) or 0
    if p:
        return int(p)
    try:
        return int(os.environ.get("WWP_STUDIO_PORT", "8765"))
    except Exception:
        return 8765


def _port_in_use(port: int) -> bool:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.settimeout(0.5)
        return s.connect_ex(("127.0.0.1", port)) == 0


def _terminate_proc(proc) -> None:
    try:
        proc.terminate()
        proc.wait(timeout=3)
    except Exception:
        try:
            proc.kill()
        except Exception:
            pass


_lifecycle = threading.RLock()
_active_turns: dict[str, int] = {}


@contextmanager
def active_turn(ctx):
    key = _data_key(ctx)
    with _lifecycle:
        _active_turns[key] = _active_turns.get(key, 0) + 1
    try:
        yield
    finally:
        with _lifecycle:
            _active_turns[key] -= 1
            if not _active_turns[key]:
                del _active_turns[key]


@contextmanager
def reconfigure(ctx):
    """Hold through atomic profile replacement, never interrupt a live turn."""
    global _SIDECAR_PROC
    with _lifecycle:
        key = _data_key(ctx)
        if _active_turns.get(key):
            from .server import Conflict
            raise Conflict("对话正在生成，请等回复完成后再保存。")
        proc = _SIDECAR_PROCS.pop(key, None)
        if proc is not None:
            _terminate_proc(proc)
            if proc is _SIDECAR_PROC:
                _SIDECAR_PROC = None
        yield


def _ensure_sidecar(ctx) -> bool:
    with _lifecycle:
        return _ensure_sidecar_locked(ctx)


def _ensure_sidecar_locked(ctx) -> bool:
    global _SIDECAR_PROC, _SIDECAR_LAST_ERROR
    token = _gateway_token(ctx)
    key = _data_key(ctx)
    pid_file = _sidecar_pid_file(ctx)
    log_file = _sidecar_log_file(ctx)
    explicit_port = bool(os.environ.get("WWP_AGENT_SIDECAR_PORT", ""))
    health = _sidecar_health(ctx)
    # The health endpoint answering at all proves the process is alive;
    # its `ok` flag only means the *model* is ready (credentials/catalog).
    # Model-not-ready must NOT trigger a kill+respawn loop — surface the
    # sidecar's own reason instead.
    endpoint_owned = False
    if health is not None and "pi_version" in health:
        if _instance_matches(health, ctx, token) and _token_matches(health.get("token_hint"), token):
            endpoint_owned = True
            if health.get("ok"):
                _SIDECAR_LAST_ERROR = ""
                return True
            _SIDECAR_LAST_ERROR = (
                f"sidecar 进程正常，但模型未就绪（model={health.get('model') or '未知'}）："
                f"{health.get('error') or '请检查模型凭据配置'}"
            )
            return False
        # Present-but-mismatching instance_id/token_hint: a foreign or stale
        # orphan is squatting on this instance's port — fall through to
        # respawn (kill via this instance's pidfile only, never a peer's).
    # Choose the port to spawn on. A derived port already held by a foreign
    # listener probes to a free ephemeral port instead of fighting over it;
    # an explicitly pinned port keeps the legacy replace-orphan behaviour.
    if explicit_port:
        spawn_port = _sidecar_port(ctx)
    else:
        derived = _SIDECAR_PORTS.get(key) or _sidecar_port(ctx)
        if endpoint_owned or not _port_in_use(derived):
            spawn_port = derived
        else:
            spawn_port = _free_port()
            _SIDECAR_PORTS[key] = spawn_port
    # Dead or stale: stop only what THIS instance spawned, then clean this
    # instance's recorded orphan (a peer instance's sidecar is never a
    # target — its pidfile/port differ by construction).
    proc = _SIDECAR_PROCS.pop(key, None)
    if proc is not None:
        _terminate_proc(proc)
        if _SIDECAR_PROC is proc:
            _SIDECAR_PROC = None
    _kill_pidfile_sidecar(ctx)
    if explicit_port and not endpoint_owned:
        # Legacy shared-port mode: the squatter was spawned by *another*
        # ctx in this same process (its pidfile is namespaced to that
        # data dir, so the kill above correctly left it alone). Reclaiming
        # the pinned port requires terminating that in-process orphan —
        # pidfile kills are commandline-verified (H6) and foreign-process
        # sidecars are never touched from here.
        for other_key, other_proc in list(_SIDECAR_PROCS.items()):
            if _port_in_use(spawn_port):
                _terminate_proc(other_proc)
                _SIDECAR_PROCS.pop(other_key, None)
                _kill_pidfile_sidecar(pid_file=_pid_file_for_key(other_key))
            if _SIDECAR_PROC is other_proc:
                _SIDECAR_PROC = None
        # Pre-M1.5 shared pidfile (port-named), still commandline-verified.
        if _port_in_use(spawn_port):
            _kill_pidfile_sidecar(pid_file=_SIDECAR_PID_FILE)
    sidecar_dir = Path(__file__).resolve().parent.parent / "agent-sidecar"
    entry = sidecar_dir / "dist" / "index.js"
    if not entry.is_file():
        _SIDECAR_LAST_ERROR = f"sidecar entry 缺失：{entry}（需要先在 tools/agent-sidecar 执行 npm run build）"
        return False
    node = _find_node()
    if not node:
        _SIDECAR_LAST_ERROR = "请安装 Node ≥22.19 或设置 WWP_NODE_BIN"
        return False
    env = dict(os.environ)
    from .ai_settings import chat_env
    chat_env(ctx, env)
    env["WWP_AGENT_SIDECAR_PORT"] = str(spawn_port)
    env["WWP_AGENT_INSTANCE_ID"] = _instance_id(ctx, token)
    env["WWP_STUDIO_BASE_URL"] = f"http://127.0.0.1:{_studio_port(ctx)}"
    env["WWP_STUDIO_TOKEN"] = token
    # H-04: durable Pi-session snapshots live beside conversations
    # (ctx.data/pi-sessions/). dispose() flushes before releasing.
    try:
        env["WWP_AGENT_STATE_DIR"] = str(Path(ctx.data) / "pi-sessions")
    except Exception:
        pass
    # H-08: cache-retention knob rides the library env (PI_CACHE_RETENTION,
    # resolved by pi-ai anthropic-messages itself). Only forwarded when
    # the operator set it upstream; we never invent a default tier here —
    # the sidecar's alignment (eviction floors) keys off the same env.
    _cache_retention = os.environ.get("PI_CACHE_RETENTION")
    if _cache_retention in ("short", "long"):
        env["PI_CACHE_RETENTION"] = _cache_retention
    # Capture child stdout/stderr to a log file (instead of DEVNULL) so a
    # failed spawn leaves actionable evidence instead of silent death.
    try:
        _log_fh = open(log_file, "ab", buffering=0)
    except OSError:
        _log_fh = subprocess.DEVNULL
    try:
        proc = subprocess.Popen(
            [node, str(entry)],
            cwd=str(sidecar_dir),
            env=env,
            stdout=_log_fh, stderr=subprocess.STDOUT,
        )
    except Exception as exc:
        _SIDECAR_LAST_ERROR = f"拉起 sidecar 失败（{node} {entry}）：{exc}"
        return False
    _SIDECAR_PROCS[key] = proc
    _SIDECAR_PROC = proc
    try:
        # H-13 (2): PID file via atomic_write (temp + rename), never a
        # torn direct write a concurrent reader could half-observe.
        atomic_write(pid_file, f"{proc.pid}\n".encode("utf-8"))
    except OSError:
        pass
    # Cold start (Pi ModelRuntime.create) can take several seconds; allow up
    # to ~12s before declaring the spawn failed.
    for _ in range(48):
        time.sleep(0.25)
        h = _sidecar_health(ctx)
        if h is not None and "pi_version" in h:
            if not _instance_matches(h, ctx, token) or not _token_matches(h.get("token_hint"), token):
                break
            if h.get("ok"):
                _SIDECAR_LAST_ERROR = ""
                return True
            _SIDECAR_LAST_ERROR = (
                f"sidecar 已启动，但模型未就绪（model={h.get('model') or '未知'}）："
                f"{h.get('error') or '请检查模型凭据配置'}"
            )
            return False
        if proc.poll() is not None:
            break
    tail = ""
    try:
        tail = log_file.read_text(encoding="utf-8", errors="replace").strip().splitlines()[-1][:300]
    except Exception:
        pass
    _SIDECAR_LAST_ERROR = (
        f"sidecar 启动后未通过健康检查（exit={proc.poll()}，node={node}"
        + (f"，日志尾行：{tail}" if tail else "")
        + "）"
    )
    return False


def _sanitize_question_request(raw, cid: str = "") -> dict | None:
    """Choice-card second line of defence (design §2.1/§6.2).

    The sidecar validates locally; the gateway re-validates the exact same
    contract (question non-empty ≤300, options 2~6 with unique ids,
    label ≤120, description ≤300, default_option_id inside options) so a
    skewed/malicious sidecar build cannot poison the conversation store.
    Returns the normalized card (without turn_id — _save_assistant fills
    that) or None when the card must be dropped. Dropping never fails the
    turn: the card is an enhancement, the reply still persists.
    """
    if not isinstance(raw, dict):
        return None
    question = str(raw.get("question") or "").strip()
    if not question or len(question) > 300:
        return None
    raw_options = raw.get("options")
    if not isinstance(raw_options, list) or not (2 <= len(raw_options) <= 6):
        return None
    options: list[dict] = []
    seen: set[str] = set()
    for item in raw_options:
        if not isinstance(item, dict):
            return None
        # clean_str raises past the cap — an overlong field must DROP the
        # card, not fail the turn (§2.1), so length-check before cleaning.
        oid_raw = item.get("id") if isinstance(item.get("id"), str) else ""
        label_raw = item.get("label") if isinstance(item.get("label"), str) else ""
        desc_raw = item.get("description") if isinstance(item.get("description"), str) else ""
        if len(oid_raw.strip()) > 64 or len(label_raw.strip()) > 120 or len(desc_raw.strip()) > 300:
            return None
        oid = schema.clean_str(oid_raw, 64)
        label = schema.clean_str(label_raw, 120)
        description = schema.clean_str(desc_raw, 300)
        if not oid or not label or oid in seen:
            return None
        seen.add(oid)
        entry = {"id": oid, "label": label}
        if description:
            entry["description"] = description
        options.append(entry)
    default_id = schema.clean_str(raw.get("default_option_id", ""), 64)
    if default_id and default_id not in seen:
        return None
    card: dict = {
        "question_id": schema.clean_str(raw.get("question_id", ""), 80) or ("q_" + _uuid_lib.uuid4().hex[:8]),
        "conversation_id": schema.clean_str(raw.get("conversation_id", "") or cid, 120),
        "question": question,
        "options": options,
        "allow_multiple": bool(raw.get("allow_multiple", False)),
        "allow_custom_input": bool(raw.get("allow_custom_input", True)),
    }
    if default_id:
        card["default_option_id"] = default_id
    turn_id = schema.clean_str(raw.get("turn_id", ""), 80)
    if turn_id:
        card["turn_id"] = turn_id
    created_at = schema.clean_str(raw.get("created_at", ""), 64)
    if created_at:
        card["created_at"] = created_at
    return card


_USAGE_KEYS = ("input", "output", "cacheRead", "cacheWrite", "cacheWrite1h")


def _log_turn_usage(cid: str, body: dict) -> None:
    """H-08: one structured usage line per turn to the gateway's existing
    print channel (no Python logging system — deliberately the H-15-excluded
    path). LOG ONLY: usage never enters conversation persistence (FINAL
    §4.9 double-whitelist). Field whitelist is exactly conversation_id +
    the five classes + cache hit rate; tokens/credentials never logged."""
    usage = body.get("usage") if isinstance(body, dict) else None
    if not isinstance(usage, dict):
        return
    vals = {}
    for k in _USAGE_KEYS:
        v = usage.get(k)
        vals[k] = int(v) if isinstance(v, (int, float)) and not isinstance(v, bool) else 0
    total_in = vals["input"] + vals["cacheRead"]
    hit = (vals["cacheRead"] / total_in) if total_in > 0 else 0.0
    print(
        "[agent_gateway] usage"
        f" conversation_id={cid}"
        f" input={vals['input']} output={vals['output']}"
        f" cacheRead={vals['cacheRead']} cacheWrite={vals['cacheWrite']} cacheWrite1h={vals['cacheWrite1h']}"
        f" cache_hit_rate={hit:.3f}",
        flush=True,
    )


def _question_from_tool_calls(tool_calls) -> dict | None:
    """Fallback rebuild (§2.5): when the sidecar body lacks
    question_request (version skew), rebuild from the last successful
    ask_user_question tool call's raw args and re-run the same sanitizer.
    """
    if not isinstance(tool_calls, list):
        return None
    rebuilt = None
    for tc in tool_calls:
        if not isinstance(tc, dict):
            continue
        if tc.get("name") == "ask_user_question" and tc.get("ok") and isinstance(tc.get("args"), dict):
            rebuilt = _sanitize_question_request(tc["args"])
    return rebuilt


# H-04 durable replay (FINAL §3-D6 spike, §6-M4): probe on Pi 1.10.0 proved
# `session.prompt(text)` takes text only and `agent.state.messages = [...]`
# is discarded by the next projection refresh, while
# `sessionManager.appendMessage(msg)` entries DO reach the provider as
# paired user/assistant messages. The sidecar therefore accepts history
# ONLY through the gateway-built `replay` field below (injected into a
# freshly created session before the current turn) — no second cold path.
_REPLAY_DEFAULT_TURNS = 20
_REPLAY_MAX_TURNS = 120
_REPLAY_MAX_CONTENT = 8000


def _replay_turns() -> int:
    try:
        n = int(os.environ.get("WWP_REPLAY_TURNS", "") or _REPLAY_DEFAULT_TURNS)
    except (TypeError, ValueError):
        n = _REPLAY_DEFAULT_TURNS
    return max(0, min(n, _REPLAY_MAX_TURNS))


def _loaded_skill_facts(tool_calls) -> list[dict]:
    """H-04: successful load_skill calls from one turn's tool_calls, as
    persisted history facts (name+ok whitelist). Error calls never land —
    the guard rebuild reads facts, never a session-level boolean."""
    out: list[dict] = []
    if not isinstance(tool_calls, list):
        return out
    for tc in tool_calls:
        if not isinstance(tc, dict) or tc.get("name") != "load_skill" or tc.get("ok") is not True:
            continue
        args = tc.get("args") if isinstance(tc.get("args"), dict) else {}
        name = schema.clean_str((args or {}).get("name", ""), 96)
        if name and name not in [x["name"] for x in out]:
            out.append({"name": name, "ok": True})
    return out[:8]


def _build_replay(conv: dict | None, *, exclude_client_request_id: str = "", exclude_last_user: str = "") -> dict:
    """Near-N-turn replay window from the persisted conversation.

    Turns are user messages (plus their following assistant reply when
    present). The current turn (matched by client_request_id, or the
    trailing unanswered user message for legacy clients) is excluded so
    it is never injected twice — sidecar prompt() sends it as the live
    message. A trailing user message with no assistant reply is an
    unanswered current turn by construction (post() saves it via
    _save_turn before forwarding), so it is always stripped.
    Returns {messages:[{role,content}], loaded_skill_names:[...]}."""
    empty = {"messages": [], "loaded_skill_names": []}
    if not isinstance(conv, dict):
        return empty
    msgs = [m for m in (conv.get("messages") or []) if isinstance(m, dict) and m.get("content")]
    if msgs and msgs[-1].get("role") == "user":
        msgs = msgs[:-1]
    exclude_id = schema.clean_str(exclude_client_request_id or "", 120)
    if exclude_id:
        for idx in range(len(msgs) - 1, -1, -1):
            m = msgs[idx]
            if m.get("role") == "user" and m.get("client_request_id") == exclude_id:
                # Drop that user turn AND its assistant reply (lost-response
                # retry must not replay the turn it is about to re-answer).
                rest = msgs[idx + 1:]
                if rest and rest[0].get("role") == "assistant":
                    rest = rest[1:]
                msgs = msgs[:idx] + rest
                break
    elif exclude_last_user and msgs:
        # Legacy no-client-key path: the just-saved current user turn is
        # the trailing user message; drop it (and any reply, which by
        # construction should not exist yet for the live path).
        clean = schema.clean_str(exclude_last_user, _REPLAY_MAX_CONTENT)
        for idx in range(len(msgs) - 1, -1, -1):
            m = msgs[idx]
            if m.get("role") == "user" and schema.clean_str(m.get("content", ""), _REPLAY_MAX_CONTENT) == clean:
                rest = msgs[idx + 1:]
                if rest and rest[0].get("role") == "assistant":
                    rest = rest[1:]
                msgs = msgs[:idx] + rest
                break
    turns = _replay_turns()
    if not msgs:
        return empty
    # H-04 fix (DS blocker 1): loaded_skill_names scan the FULL history
    # facts (deduped, cap 16) — only `messages` is window-limited. A skill
    # loaded 25 turns ago must still satisfy the guard after restart.
    skill_names: list[str] = []
    for m in msgs:
        if m.get("role") == "user":
            continue
        for fact in (m.get("loaded_skills") or []):
            if isinstance(fact, dict) and fact.get("ok") is True:
                name = schema.clean_str(fact.get("name", ""), 96)
                if name and name not in skill_names:
                    skill_names.append(name)
    if turns <= 0:
        return {"messages": [], "loaded_skill_names": skill_names[:16]}
    # Slice by user-turn windows: keep the last `turns` user messages and
    # everything after the first of them.
    user_positions = [i for i, m in enumerate(msgs) if m.get("role") == "user"]
    if len(user_positions) > turns:
        msgs = msgs[user_positions[-turns]:]
    out_msgs = []
    for m in msgs:
        role = "user" if m.get("role") == "user" else "assistant"
        out_msgs.append({
            "role": role,
            "content": schema.clean_str(m.get("content", ""), _REPLAY_MAX_CONTENT),
        })
    # A window starting mid-pair with a leading assistant message is fine
    # for appendMessage injection (probe-verified); keep roles truthful.
    return {"messages": out_msgs, "loaded_skill_names": skill_names[:16]}


def _live_conversations(ctx) -> set[str] | None:
    """Live sidecar conversation ids via GET /agent/health (additive
    `conversations` list). None = unknown (old sidecar / unreachable):
    caller treats unknown as no-live-session and replays — safe because
    the sidecar only consumes replay on fresh entry creation."""
    try:
        with urllib.request.urlopen(f"{_sidecar_url(ctx)}/agent/health", timeout=2) as r:
            body = json.loads(r.read().decode("utf-8", "replace") or "{}")
    except Exception:
        return None
    if not isinstance(body, dict) or not isinstance(body.get("conversations"), list):
        return None
    return {str(x) for x in body["conversations"] if isinstance(x, str)}


def _replay_for_payload(ctx, cid: str, conv: dict | None, *, exclude_client_request_id: str = "",
                        exclude_last_user: str = "") -> dict | None:
    """H-04 single replay assembly (gateway post + run dispatcher share
    this so the two paths cannot drift): returns the replay dict only
    when the sidecar has no live session for cid (unknown counts as
    no-live — sidecar consumes replay only on fresh entry creation).
    None = no replay field should be sent."""
    live = _live_conversations(ctx)
    if live is not None and cid in live:
        return None
    try:
        replay = _build_replay(conv, exclude_client_request_id=exclude_client_request_id,
                               exclude_last_user=exclude_last_user)
    except Exception:
        return None
    if replay.get("messages") or replay.get("loaded_skill_names"):
        return replay
    return None


def _attachment_refs(attachments) -> list[dict]:
    # H4: sidecar prompt must never carry full attachment binaries/data URLs
    # every turn. Send only name/kind/url (+ a short text preview for text
    # attachments, which are capped at 12000 chars by normalize).
    out: list[dict] = []
    for a in schema.normalize_attachments(attachments or []):
        ref = {"name": a.get("name", ""), "kind": a.get("kind", "image"), "url": a.get("url", "")}
        content = a.get("content") or ""
        if a.get("kind") == "text" and content:
            ref["content_preview"] = content[:2000]
        out.append(ref)
    return out


def _save_turn(ctx, cid: str, content: str, work_id: str, skill_refs, attachments, client_request_id: str = "") -> dict:
    # Persist user message without workflow decisions: no classification, no routing.
    # M5(2): idempotent retry — a failed turn's user message is removed by
    # _remove_turn on failure (see post), and a content+at retry dedupe here
    # prevents double-write if the frontend resends after a lost response.
    # Phase A (FINAL §5/A5): when the frontend sends a stable
    # client_request_id, dedupe on (cid, client_request_id) instead of
    # last-message text matching, so a lost-response retry reuses the one
    # persisted user turn while same-text/different-key sends stay two turns.
    path = pipeline._conversation_file(ctx, cid)
    from .server import record_lock
    with record_lock(path):
        conv = pipeline.load_conversation(ctx, cid)
        clean_content = schema.clean_str(content, 8000)
        clean_req_id = schema.clean_str(client_request_id or "", 120)
        msgs = conv.get("messages") or []
        if clean_req_id:
            for m in msgs:
                if m.get("role") == "user" and m.get("client_request_id") == clean_req_id:
                    return conv
        elif msgs and msgs[-1].get("role") == "user" and msgs[-1].get("content") == clean_content:
            # Legacy fallback: no client key supplied (old clients).
            return conv
        conv["messages"].append({
            "id": "cmsg_" + _uuid_lib.uuid4().hex[:8],
            "role": "user",
            "content": clean_content,
            "work_id": schema.clean_str(work_id, 96),
            "skill_refs": list(skill_refs or []),
            "attachments": schema.normalize_attachments(attachments or []),
            "at": schema.now_iso(),
            **({"client_request_id": clean_req_id} if clean_req_id else {}),
        })
        # current_work_id follows explicit work_id only (UI recovery hint).
        if work_id:
            conv["current_work_id"] = work_id
            conv["active_work_id"] = work_id
        if not conv.get("title") or conv.get("title") == "新对话":
            conv["title"] = pipeline.chat_threads.derive_thread_title(content, "planning") if content else "新对话"
        conv["draft"] = ""
        conv["unread"] = False
        return pipeline.save_conversation(ctx, conv)


def _remove_last_user_turn(ctx, cid: str, content: str) -> dict | None:
    # M5(2): on sidecar/model failure, roll back the just-saved user message so
    # a frontend retry (draft kept) writes exactly one user turn.
    try:
        path = pipeline._conversation_file(ctx, cid)
    except Exception:
        return None
    from .server import record_lock
    with record_lock(path):
        try:
            conv = pipeline.load_conversation(ctx, cid)
        except Exception:
            return None
        msgs = conv.get("messages") or []
        if msgs and msgs[-1].get("role") == "user" and msgs[-1].get("content") == content:
            conv["messages"] = msgs[:-1]
            return pipeline.save_conversation(ctx, conv)
        return conv


def _save_assistant(ctx, cid: str, text: str, work_ids: list[str], question_request: dict | None = None,
                    work_id_hint: str = "", tool_calls=None) -> dict:
    # Phase A (FINAL §4.8): the conversation current-work pointer only
    # moves when it still equals this turn's submitted hint. A pointer the
    # user changed mid-turn (switching works in another tab) is never
    # stomped by a late assistant save; work_ids still land in
    # referenced_work_ids.
    path = pipeline._conversation_file(ctx, cid)
    from .server import record_lock
    with record_lock(path):
        conv = pipeline.load_conversation(ctx, cid)
        # Choice card (§2.2): backfill turn_id/conversation_id/created_at on
        # the sanitized card and store it on the assistant message itself —
        # no card => no key (legacy conversations/clients see no change).
        mid = "cmsg_" + _uuid_lib.uuid4().hex[:8]
        msg = {
            "id": mid,
            "role": "assistant",
            "content": text,
            "work_id": work_ids[-1] if work_ids else (conv.get("current_work_id") or ""),
            "skill_refs": [],
            "attachments": [],
            "at": schema.now_iso(),
        }
        if question_request:
            card = dict(question_request)
            card["conversation_id"] = cid
            card["turn_id"] = mid
            card["created_at"] = schema.now_iso()
            msg["question_request"] = card
        # H-04 (§4.9): persist successful load_skill facts so the skill
        # guard can be rebuilt from history after restart/eviction.
        # Omitted entirely when the turn loaded nothing (legacy shape).
        facts = _loaded_skill_facts(tool_calls)
        if facts:
            msg["loaded_skills"] = facts
            # Hand the backfilled card back to the caller via the message we
            # just appended (post() reads it from the saved conversation).
        conv["messages"].append(msg)
        if work_ids:
            # Pointer rule (FINAL §4.8): move the pointer only if it is
            # unset or still equals this turn's hint; never stomp a
            # pointer the user changed mid-turn.
            current_pointer = conv.get("current_work_id") or ""
            if not current_pointer or not work_id_hint or current_pointer == work_id_hint:
                conv["current_work_id"] = work_ids[-1]
                conv["active_work_id"] = work_ids[-1]
            refs = list(conv.get("referenced_work_ids") or [])
            for w in work_ids:
                if w not in refs:
                    refs.append(w)
            conv["referenced_work_ids"] = refs[:12]
        return pipeline.save_conversation(ctx, conv)


def get(ctx, route, query):
    # H-15 health split (FINAL D4 + §4.18):
    # - health/live: PURE read-only (never spawns/kills the sidecar;
    #   liveness = this Python process answers). No sidecar probe at all.
    # - health/ready: ready := sidecar_ok AND inflight_attempt is None
    #   (§4.18 truth source is the attempt in-flight marker, NOT
    #   /agent/health — a green sidecar probe must never mask a busy
    #   dispatch slot). inflight_attempt is still reported verbatim so
    #   consumers can distinguish "sidecar down" from "slot busy".
    #   Both live/ready are NEW GET routes gated in server.handle by
    #   the same D4 trusted-header combination.
    # - health (legacy): unchanged deep behavior for existing frontend.
    if route == "health/live":
        return {"ok": True, "live": True}
    if route == "health/ready":
        ok = _ensure_sidecar(ctx)
        inflight = None
        try:
            from . import run_dispatcher as _rd
            inflight = _rd.dispatcher_for(ctx).inflight_attempt()
        except Exception:
            inflight = None
        return {
            "ok": ok,
            "ready": bool(ok and inflight is None),
            "inflight_attempt": inflight,
            "sidecar_url": _sidecar_url(ctx),
            "sidecar_port": _sidecar_port(ctx),
            "instance_id": _instance_id(ctx, _gateway_token(ctx)),
            "node": _find_node(),
            "last_error": _SIDECAR_LAST_ERROR or None,
        }
    if route == "health":
        ok = _ensure_sidecar(ctx)
        # Additive fields only (旧字段全部保留): instance_id/sidecar_port let
        # operators tell two parallel instances apart; the frontend reads
        # ok/sidecar_url/node/last_error exactly as before.
        return {
            "ok": ok,
            "sidecar_url": _sidecar_url(ctx),
            "sidecar_port": _sidecar_port(ctx),
            "instance_id": _instance_id(ctx, _gateway_token(ctx)),
            "node": _find_node(),
            "last_error": _SIDECAR_LAST_ERROR or None,
        }
    return {"ok": False, "error": "unknown gateway route"}


def post(ctx, route: str, data: dict):
    with active_turn(ctx):
        return _post(ctx, route, data)


def _post(ctx, route: str, data: dict):
    if route != "prompt":
        return {"ok": False, "error": f"unknown gateway route {route}"}
    cid = schema.clean_str(data.get("conversation_id", ""), 120)
    content = schema.clean_str(data.get("message", ""), 8000)
    if not cid or not content:
        return {"ok": False, "error": "缺少 conversation_id 或 message。"}

    skill_refs = data.get("skillRefs") or data.get("skill_refs") or []
    attachments = data.get("attachments") or []
    try:
        skill_refs = pipeline.validate_skill_refs(ctx, skill_refs)
    except Exception as exc:
        return {"ok": False, "error": str(exc)}

    work_id_hint = schema.clean_str(data.get("work_id", "") or data.get("current_work_id", ""), 96)
    client_request_id = schema.clean_str(data.get("client_request_id", "") or "", 120)
    try:
        saved = _save_turn(ctx, cid, content, work_id_hint, skill_refs, attachments,
                           client_request_id=client_request_id)
    except ValueError as exc:
        # H4: oversized inline attachment etc. — return error envelope, do not 500.
        return {"ok": False, "error": str(exc)}

    # Phase A (FINAL §5/A5): if this client_request_id already has a
    # persisted assistant reply (lost-response retry), short-circuit and
    # return the stored turn instead of re-invoking Pi.
    if client_request_id:
        msgs_now = saved.get("messages") or []
        for idx, m in enumerate(msgs_now):
            if m.get("role") == "user" and m.get("client_request_id") == client_request_id:
                saved_conv = saved
                for later in msgs_now[idx + 1:]:
                    if later.get("role") == "assistant":
                        return {
                            "ok": True,
                            "reply": later.get("content", ""),
                            "tool_calls": [],
                            "pending_interaction": None,
                            "question_request": later.get("question_request"),
                            "created_work_ids": [],
                            "touched_work_ids": [],
                            "conversation": saved_conv,
                            "view": None,
                            "deduped": True,
                        }
                break

    # Phase A (FINAL §5/A2): created/touched attribution now comes from
    # whitelisted tool-result receipts on each tool_call record (see
    # below). The old whole-library before/after diff is deleted: under
    # concurrency it attributed another conversation's new works to this
    # turn and moved this conversation's pointer onto them.
    if not _ensure_sidecar(ctx):
        detail = _SIDECAR_LAST_ERROR or "sidecar 进程未正常启动"
        rolled = _remove_last_user_turn(ctx, cid, content) or saved
        return {
            "ok": False,
            "error": f"对话服务未就绪，请打开「AI 设置」检查对话模型。{detail}",
            "conversation": rolled,
        }

    payload = {
        "conversation_id": cid,
        "message": content,
        "workspace_id": data.get("workspace_id", ""),
        "current_work_id": work_id_hint,
        "skill_refs": skill_refs,
        # H4: references only (name/kind/url), never full data URLs.
        "attachments": _attachment_refs(attachments),
        # H-05: one-line skill catalog (name/scope/description, stable
        # order) from the same source list_skills serves; the sidecar
        # injects it via hints into buildTurnContext — baked system
        # prompt structure stays untouched.
        "skills": agent_tools._skill_catalog(ctx),
    }
    # H-04: replay only when the sidecar has no live session for this
    # conversation (restart/eviction). The sidecar also ignores replay
    # on an existing entry, so a raced double-send cannot double-inject.
    # Source is the just-saved conversation (current turn excluded by
    # client_request_id / trailing-user strip in _build_replay).
    _replay = _replay_for_payload(ctx, cid, saved, exclude_client_request_id=client_request_id,
                                  exclude_last_user=content)
    if _replay is not None:
        payload["replay"] = _replay
    # H-04 §4.4: attempt credentials are NEVER added to this payload —
    # they ride the authenticated header channel only (see post() note
    # below); replay/history text must never carry them.
    headers = {"Content-Type": "application/json", "Accept": "application/json"}
    # H5: carry the derived sidecar auth header so /agent/prompt can verify
    # the caller is this gateway (token-derived, no new user-configured key).
    _tok = _gateway_token(ctx)
    if _tok:
        headers["X-WWP-Sidecar-Token"] = _tok
    req = urllib.request.Request(
        f"{_sidecar_url(ctx)}/agent/prompt",
        data=json.dumps(payload).encode("utf-8"),
        headers=headers,
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=180) as resp:
            raw = resp.read().decode("utf-8", "replace")
            body = json.loads(raw) if raw.strip() else {}
    except Exception as exc:
        rolled = _remove_last_user_turn(ctx, cid, content) or saved
        return {"ok": False, "error": f"智能体调用失败：{str(exc)[:300]}", "conversation": rolled}

    # D-L2: normalize body type before any field access (non-dict previously
    # raised AttributeError on the second .get).
    if not isinstance(body, dict):
        body = {"error": {"message": "智能体返回了非预期的响应格式。"}}
    # Choice card (§2.1/§2.5): independent top-level field, parallel to
    # pending_interaction. Sanitize (drop + log, never fail the turn);
    # fall back to rebuilding from successful ask_user_question tool_calls.
    question = _sanitize_question_request(body.get("question_request"), cid)
    if question is None and body.get("question_request") is not None:
        print(f"[agent_gateway] dropped malformed question_request cid={cid}", flush=True)
    if question is None:
        question = _question_from_tool_calls(body.get("tool_calls") or [])
    if body.get("error"):
        _log_turn_usage(cid, body)
        err = body.get("error") or {}
        msg = err.get("message") if isinstance(err, dict) else str(err)
        partial_reply = str(body.get("reply", "") or "")
        partial_calls = body.get("tool_calls") or []
        if partial_reply or partial_calls:
            # D-M7: persist the partial result (reply/tool_calls) into history
            # instead of discarding it wholesale on turn.failed.
            # §2.4: a card captured before the failing tool still lands here.
            try:
                rolled = _save_assistant(ctx, cid, partial_reply or "（本轮部分完成）", [], question_request=question, tool_calls=partial_calls)
            except Exception:
                rolled = _remove_last_user_turn(ctx, cid, content) or saved
        else:
            # Pure-failure rollback: user turn is removed, so any card dies
            # with it (the frontend clears activeQuestion on failure).
            rolled = _remove_last_user_turn(ctx, cid, content) or saved
        return {"ok": False, "error": msg or "智能体返回错误。", "conversation": rolled, "tool_calls": partial_calls, "reply": partial_reply, "question_request": question}

    _log_turn_usage(cid, body)
    reply = str(body.get("reply", "") or "")
    tool_calls = body.get("tool_calls") or []
    pending = body.get("pending_interaction")
    # Phase A (FINAL §5/A2): attribution from tool-result receipts.
    # The sidecar observe record now carries a whitelisted receipt
    # (wid/created/job_id/version) extracted from the Python envelope;
    # falls back to args.wid for older sidecar builds. Read-only and
    # failed calls never claim creation; only an explicit receipt
    # created=true (create_wallpaper on a fresh slug) counts.
    created_ids: list[str] = []
    touched: list[str] = []
    for tc in tool_calls:
        if not isinstance(tc, dict):
            continue
        args = tc.get("args") if isinstance(tc.get("args"), dict) else {}
        wid = schema.clean_str((args or {}).get("wid", ""), 96)
        receipt = tc.get("receipt") if isinstance(tc.get("receipt"), dict) else {}
        rwid = schema.clean_str(receipt.get("wid", "") or "", 96)
        if tc.get("ok") and receipt.get("created") is True and rwid:
            created_ids.append(rwid)
        eff_wid = rwid or wid
        if tc.get("ok") and eff_wid:
            touched.append(eff_wid)
    created_ids = list(dict.fromkeys(created_ids))
    touched = list(dict.fromkeys(touched + created_ids))
    # Persist assistant reply exactly once (card backfilled inside).
    saved2 = _save_assistant(ctx, cid, reply or "（已处理）", touched,
                             question_request=question, work_id_hint=work_id_hint, tool_calls=tool_calls)
    if question is not None:
        # Reflect the persisted backfill (turn_id/created_at) in the response.
        for m in reversed(saved2.get("messages") or []):
            if isinstance(m, dict) and isinstance(m.get("question_request"), dict):
                question = m["question_request"]
                break
    view = None
    primary = touched[-1] if touched else (pending.get("work_id") if isinstance(pending, dict) else None)
    if primary:
        try:
            view = pipeline.build_view(ctx, primary)
        except Exception:
            view = None
    return {
        "ok": True,
        "reply": reply,
        "tool_calls": tool_calls,
        "pending_interaction": pending,
        # §2.3: key always present (None when absent) so frontend destructuring
        # never breaks; parallel to pending_interaction, never merged.
        "question_request": question,
        "created_work_ids": created_ids,
        "touched_work_ids": touched,
        "conversation": saved2,
        "view": view,
    }
