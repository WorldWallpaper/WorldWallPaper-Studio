"""Single dispatcher thread (FINAL §4.4/§4.7/§4.18/§4.20, §6-M2).

Exactly one execution slot (global concurrency 1; M2b concurrency-2 is a
separate gate and is NOT implemented here). Acceptance stays parallel:
POST run-store/accept returns 202 with run_id + turn_seq immediately
while execution drains serially in turn_seq FIFO order.

Attempt credentials (§4.4): the dispatcher mints a random credential per
attempt, stores only its SHA-256 hash (run_store.start_attempt), keeps
the raw value in-process, and hands it to the gateway/sidecar path as
trusted metadata. It is never written to events/logs/model-visible
text; events carry at most the hash tail. The Python tool entry strips
same-named keys from model params and verifies the credential against
the live attempt before any write tool runs (agent_tools.verify_attempt).

Heartbeat/expiry (§4.18): while an attempt's prompt request is in flight
(the in-flight marker — NOT /agent/health), the dispatcher heartbeats
every HEARTBEAT_INTERVAL_SEC. A sweeper marks a running attempt
``interrupted`` (revoking its write right, since verification requires
status=running) when its heartbeat sequence has not advanced for
HEARTBEAT_MISSES_BEFORE_INTERRUPT consecutive sweep ticks AND the owner
process is not in the live-owner set. Default numbers are the frozen
§4.18 constants scaled for tests via constructor args (the 30s window =
6 misses x 5s in production).
"""
from __future__ import annotations

import hashlib
import json
import secrets
import threading
import time
import urllib.request

from . import agent_gateway, pipeline, run_store, schema

HEARTBEAT_INTERVAL_SEC = 5.0
HEARTBEAT_MISSES_BEFORE_INTERRUPT = 6  # 6 x 5s = 30s window (§4.18)

# Tool allowlist per run (§4.4 "工具名在该 run 允许集内"): read-only tools
# are always allowed; write tools additionally require a live attempt.
READONLY_TOOLS = frozenset({
    "list_wallpapers", "get_wallpaper", "get_job_status", "get_preferences",
    "list_skills", "load_skill",
})
WRITE_TOOLS = frozenset({
    "create_wallpaper", "revise_plan", "draft_plan", "generate_concept",
    "build_wallpaper", "revise_catalog", "draft_catalog", "run_checks",
    "cancel_job", "propose_preferences",
})


def mint_credential() -> str:
    return "att_" + secrets.token_urlsafe(24)


def credential_hash(raw: str) -> str:
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


def verify_attempt(store: run_store.RunStore, *, attempt_id: str, credential: str,
                   tool_name: str) -> bool:
    """§4.4 verification: credential must hash-match a RUNNING attempt and
    the tool must be in that run's allowlist. Read-only tools need no
    credential (they pass with an empty attempt)."""
    if tool_name in READONLY_TOOLS:
        return True
    if tool_name not in WRITE_TOOLS:
        return False
    if not attempt_id or not credential:
        return False
    att = store.get_attempt(attempt_id)
    if att is None or att["status"] != "running":
        return False
    expected = att.get("credential_hash") or ""
    return bool(expected) and secrets.compare_digest(expected, credential_hash(credential))


def classify_bypass(candidate: dict, blocker: dict | None) -> bool:
    """Attention bypass decision (§4.20), pure function for tests:
    read-only candidates and write candidates targeting a DIFFERENT wid
    may proceed past an attention run; same-wid write candidates may not
    when the blocker exists."""
    if blocker is None:
        return True
    if not candidate.get("is_write"):
        return True
    if (candidate.get("target_wid") or "") != (blocker.get("target_wid") or ""):
        return True
    return False


class RunDispatcher:
    def __init__(self, ctx, *, store: run_store.RunStore | None = None,
                 heartbeat_interval: float = HEARTBEAT_INTERVAL_SEC,
                 misses_before_interrupt: int = HEARTBEAT_MISSES_BEFORE_INTERRUPT,
                 poll_interval: float = 0.2,
                 execute_fn=None, owner_id: str | None = None):
        self.ctx = ctx
        self.store = store or run_store.store_for(ctx)
        self.heartbeat_interval = float(heartbeat_interval)
        self.misses = int(misses_before_interrupt)
        self.poll_interval = float(poll_interval)
        self.execute_fn = execute_fn or self._execute_via_gateway
        self.owner_id = owner_id or f"pid{threading.get_ident()}"
        self._stop = threading.Event()
        self._wake = threading.Event()
        self._thread: threading.Thread | None = None
        self._heartbeat_thread: threading.Thread | None = None
        self._lock = threading.Lock()
        self._inflight_attempt: str | None = None
        self._live_owners: set[str] = {self.owner_id}
        self._miss_counts: dict[str, int] = {}
        self._last_seen_seq: dict[str, int] = {}
        self._credentials: dict[str, str] = {}

    # -- lifecycle -----------------------------------------------------------

    def start(self) -> "RunDispatcher":
        if self._thread is not None and self._thread.is_alive():
            return self
        if self._heartbeat_thread is not None and self._heartbeat_thread.is_alive():
            # Previous stop() timed out joining the heartbeat thread: it
            # is a daemon that exits on the next _stop check, but reusing
            # it would double-beat (two threads, one inflight attempt).
            # It observes _stop cleared by the new start, so it simply
            # continues beating for the fresh loop — do not spawn another.
            pass
        else:
            self._heartbeat_thread = threading.Thread(
                target=self._heartbeat_loop, name="run-dispatcher-heartbeat", daemon=True)
        self._stop.clear()
        self._thread = threading.Thread(target=self._loop, name="run-dispatcher", daemon=True)
        self._thread.start()
        # Independent heartbeat thread (§4.18): heartbeat_at/seq advance
        # even while execute_fn blocks the main loop; the main loop's
        # sweep_stale still owns expiry decisions (single-threaded kill).
        if not self._heartbeat_thread.is_alive():
            self._heartbeat_thread.start()
        return self

    def stop(self, timeout: float = 5.0) -> None:
        self._stop.set()
        self._wake.set()
        # Join each with its own budget; a timeout on either leaves a
        # daemon thread that exits on _stop (never hangs the process),
        # and start() reuses a still-alive heartbeat thread instead of
        # spawning a second beater for the same inflight attempt.
        if self._heartbeat_thread is not None:
            self._heartbeat_thread.join(timeout=timeout)
            if not self._heartbeat_thread.is_alive():
                self._heartbeat_thread = None
        if self._thread is not None:
            self._thread.join(timeout=timeout)
            if not self._thread.is_alive():
                self._thread = None

    def _heartbeat_loop(self) -> None:
        while not self._stop.is_set():
            aid = self.inflight_attempt()
            if aid:
                try:
                    self.store.heartbeat(aid)
                except Exception:
                    pass  # sweeper owns failure handling; keep beating
            self._stop.wait(timeout=self.heartbeat_interval)

    def wake(self) -> None:
        self._wake.set()

    def is_alive(self) -> bool:
        return self._thread is not None and self._thread.is_alive()

    # -- liveness / expiry -----------------------------------------------------

    def _set_inflight(self, attempt_id: str | None) -> None:
        with self._lock:
            self._inflight_attempt = attempt_id

    def inflight_attempt(self) -> str | None:
        with self._lock:
            return self._inflight_attempt

    def sweep_stale(self, live_owners: set[str] | None = None) -> list[str]:
        """One sweep tick (§4.18): a running attempt whose heartbeat_seq
        has not advanced for ``misses`` consecutive ticks, while its
        owner is not live, becomes interrupted (write right revoked:
        verify_attempt requires status=running)."""
        live = self._live_owners if live_owners is None else live_owners
        interrupted: list[str] = []
        for att in self.store.running_attempts():
            aid = att["attempt_id"]
            seq = int(att.get("heartbeat_seq") or 0)
            prev = self._last_seen_seq.get(aid)
            if prev is None:
                self._last_seen_seq[aid] = seq
                self._miss_counts[aid] = 0
                continue
            if seq != prev:
                self._last_seen_seq[aid] = seq
                self._miss_counts[aid] = 0
                continue
            self._miss_counts[aid] = self._miss_counts.get(aid, 0) + 1
            owner = self._attempt_owner(aid)
            if owner is not None and owner not in live:
                self._miss_counts[aid] = self.misses  # dead owner: no grace needed beyond counting
            if self._miss_counts[aid] >= self.misses and (owner is None or owner not in live):
                if self.store.set_attempt_status(aid, "interrupted"):
                    run = self.store.get_run(att["run_id"])
                    if run and run["status"] == "running":
                        self.store.set_run_status(run["run_id"], "failed")
                    self.store.append_event(att["run_id"], "attempt.interrupted",
                                            {"attempt_id": aid, "attempt_no": att["attempt_no"]})
                    interrupted.append(aid)
                self._miss_counts.pop(aid, None)
                self._last_seen_seq.pop(aid, None)
        return interrupted

    def _attempt_owner(self, attempt_id: str) -> str | None:
        with self._lock:
            return self.owner_id if self._inflight_attempt == attempt_id else None

    # -- main loop ---------------------------------------------------------------

    def _loop(self) -> None:
        last_sweep = 0.0
        while not self._stop.is_set():
            now = time.monotonic()
            if now - last_sweep >= self.heartbeat_interval:
                self.sweep_stale()
                last_sweep = now
            candidate = self.store.next_queued_run()
            if candidate is None:
                self._wake.wait(timeout=self.poll_interval)
                self._wake.clear()
                continue
            blocker = self.store.head_blocker_for(candidate)
            if blocker is not None and not classify_bypass(candidate, blocker):
                # §4.20: same-wid write behind an attention run waits.
                self._wake.wait(timeout=self.poll_interval)
                self._wake.clear()
                continue
            self._execute_one(candidate)

    def _execute_one(self, run: dict) -> bool:
        claimed = self.store.transition_run(
            run["run_id"], from_statuses=("queued",), to_status="running")
        if claimed is None:
            return False
        credential = mint_credential()
        attempt = self.store.start_attempt(claimed["run_id"], credential=credential)
        attempt_id = attempt["attempt_id"]
        with self._lock:
            self._credentials[attempt_id] = credential
        self._set_inflight(attempt_id)
        self.store.heartbeat(attempt_id)
        self.store.append_event(claimed["run_id"], "run.started", {
            "attempt_id": attempt_id,
            "attempt_no": attempt["attempt_no"],
            "credential_tail": credential_hash(credential)[-6:],
        })
        outcome_error: str | None = None
        wants_attention = False
        try:
            result = self.execute_fn(self.ctx, claimed, attempt, credential)
            if isinstance(result, dict):
                if result.get("error"):
                    outcome_error = str(result["error"])[:300]
                # Explicit return contract (no instance-attribute side
                # channel): pending_interaction/question_request in the
                # executor result parks the run in attention (§4.20).
                wants_attention = bool(
                    result.get("pending_interaction") or result.get("question_request"))
        except Exception as exc:  # dispatcher must survive a bad turn
            outcome_error = f"{type(exc).__name__}: {exc}"[:300]
        finally:
            self._set_inflight(None)
            with self._lock:
                self._credentials.pop(attempt_id, None)
        current = self.store.get_run(claimed["run_id"])
        if current is not None and current["status"] == "cancelled":
            self.store.set_attempt_status(attempt_id, "cancelled")
            return True
        if outcome_error:
            self.store.set_attempt_status(attempt_id, "failed")
            self.store.set_run_status(claimed["run_id"], "failed")
            self.store.append_event(claimed["run_id"], "run.failed", {"error": outcome_error})
        else:
            self.store.set_attempt_status(attempt_id, "succeeded")
            # A turn that ended asking the user (pending interaction /
            # question) parks in attention instead of succeeding (§4.20
            # releases the execution slot while waiting for the user).
            nxt = "attention" if wants_attention else "succeeded"
            self.store.set_run_status(claimed["run_id"], nxt)
            self.store.append_event(claimed["run_id"], "run." + nxt, {"attempt_id": attempt_id})
        return True

    def _execute_via_gateway(self, ctx, run: dict, attempt: dict, credential: str) -> dict:
        """Default executor: replay the accepted turn through the legacy
        synchronous gateway prompt (compat path §4 item 6), carrying the
        attempt credential as trusted metadata — never in model text."""
        with agent_gateway.active_turn(ctx):
            if not agent_gateway._ensure_sidecar(ctx):
                raise RuntimeError("对话服务未就绪，请检查 AI 设置。")
            return self._send_to_sidecar(ctx, run, attempt, credential)

    def _send_to_sidecar(self, ctx, run, attempt, credential):
        message = run.get("message") or ""
        payload = {
            "conversation_id": run["conversation_id"],
            "message": message if isinstance(message, str) else str(message),
            "workspace_id": "",
            "current_work_id": run.get("work_id") or "",
            "skill_refs": _loads(run.get("skill_refs"), []),
            "attachments": _loads(run.get("attachments"), []),
            "client_request_id": run.get("client_request_id") or "",
            "_run_id": run["run_id"],
            "_attempt_id": attempt["attempt_id"],
            "_attempt_token": credential,
        }
        # H-04: same gateway replay path (no second cold recovery). The
        # run turn was saved by gateway _save_turn at accept time; replay
        # window excludes it by client_request_id. Sidecar consumes
        # replay only on fresh entry creation.
        try:
            _conv = pipeline.load_conversation(ctx, run["conversation_id"])
            _replay = agent_gateway._replay_for_payload(
                ctx, run["conversation_id"], _conv,
                exclude_client_request_id=run.get("client_request_id") or "",
                exclude_last_user=payload["message"],
            )
            if _replay is not None:
                payload["replay"] = _replay
        except Exception:
            pass
        headers = {"Content-Type": "application/json", "Accept": "application/json"}
        tok = agent_gateway._gateway_token(ctx)
        if tok:
            headers["X-WWP-Sidecar-Token"] = tok
        req = urllib.request.Request(
            f"{agent_gateway._sidecar_url(ctx)}/agent/prompt",
            data=json.dumps(payload).encode("utf-8"), headers=headers, method="POST")
        with urllib.request.urlopen(req, timeout=180) as resp:
            body = json.loads(resp.read().decode("utf-8", "replace") or "{}")
        if not isinstance(body, dict):
            return {"error": "非预期响应格式"}
        # pending_interaction / question_request ride the return value;
        # _execute_one parks attention runs from the result itself.
        return body


def _loads(raw, default):
    try:
        val = json.loads(raw or "")
        return val if isinstance(val, (list, dict)) else default
    except Exception:
        return default


_DISPATCHERS: dict[str, RunDispatcher] = {}
_DISPATCHERS_LOCK = threading.Lock()


def dispatcher_for(ctx) -> RunDispatcher:
    key = str(ctx.data)
    with _DISPATCHERS_LOCK:
        existing = _DISPATCHERS.get(key)
        if existing is None:
            existing = RunDispatcher(ctx)
            _DISPATCHERS[key] = existing
        return existing


def get(ctx, route, query):
    d = dispatcher_for(ctx)
    return {"ok": True, "alive": d.is_alive(), "inflight_attempt": d.inflight_attempt()}


def post(ctx, route, data):
    if route == "cancel":
        run_id = schema.clean_str(data.get("run_id", ""), 120)
        return run_store.cancel_run_by_id(run_store.store_for(ctx), run_id)
    return {"ok": False, "error": f"unknown dispatcher route {route}"}


__all__ = [
    "HEARTBEAT_INTERVAL_SEC",
    "HEARTBEAT_MISSES_BEFORE_INTERRUPT",
    "READONLY_TOOLS",
    "WRITE_TOOLS",
    "RunDispatcher",
    "classify_bypass",
    "credential_hash",
    "dispatcher_for",
    "mint_credential",
    "verify_attempt",
]
