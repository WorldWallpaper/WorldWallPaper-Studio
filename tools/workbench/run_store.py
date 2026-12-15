"""M2 durable run ledger (FINAL §3-M2 / §4.6): runs + attempts + events.

One SQLite file per studio instance at ``ctx.data/.runtime/runs.db`` — the
data directory *is* the boundary (FINAL §3-M2: a single data directory has a
single workspace, so runs carry no workspace_id unique key; activity only
ever reads this instance's directory).

This slice lands the storage contract plus the M2 acceptance surface
(``POST run-store/accept`` -> 202, frozen §4.1-4) — no scheduler and no
authenticated GET routes yet (those are the rest of M2). What is frozen
here:

- ``runs``: ``run_id`` PK; ``(conversation_id, turn_seq)`` UNIQUE with
  turn_seq allocated server-side inside the accept transaction
  (``allocate_turn_seq`` = max+1 in the same write transaction, never
  client-supplied — FINAL §4.2); ``(conversation_id, client_request_id)``
  UNIQUE when a client key is present (partial index, legacy key-less
  turns stay unlimited); ``input_hash`` per the frozen §4.3 field list
  (``compute_input_hash`` — workspace_id is the *server-derived* value,
  auth material is never hashed in).
- ``attempts``: one row per execution try of a run, ``(run_id, attempt_no)``
  UNIQUE, heartbeat column for the §4.18 expiry window. Attempt credentials
  are NOT stored in plaintext anywhere (FINAL §4.4 third-round): only an
  optional SHA-256 hash column exists, and event payloads must never carry
  a raw credential (enforced at append time).
- ``events``: append-only ledger. ``(run_id, seq)`` UNIQUE (per-run order)
  plus a workspace-monotonic ``event_id`` AUTOINCREMENT cursor (FINAL §4.6).
  ``run_id`` is nullable for events that arrive after their parent run
  reached a terminal state (``job.updated``): those dedupe on
  ``(wid, job_id, job_version)`` via a partial unique index.

Explicitly NOT built (FINAL §3-M2): ``job_links`` (enable when one Run must
launch several jobs *and* needs cross-page tracking) and ``projections``
(enable when an assistant-message projection failure needs restart-resume).
``operations`` likewise stays the lightweight ``operation_id`` + receipt
inside the wallpaper JSON; it is not promoted to a table here.

Feature switches & rollout (FINAL §7): ``runs_v1 -> parallel_runs ->
stream_events``, enabled in that order only. ``runs_v1`` (this acceptance
surface) defaults OFF; ``WWP_RUNS_V1=1`` turns acceptance on. Rollback:
first stop new acceptance (flag off), then export the pending-run list
(runs still ``queued``/``running``) before reverting — accepted-but-
unexecuted input lives only in this ledger. Streaming/concurrency flags
do not exist yet and must not be invented ahead of their gates.

Single-acceptance inventory (FINAL §7, "新旧两套队列只许一套受理"):
side-effecting chat acceptance has exactly one live path at a time.

  +-----------------------------+-------------------------------------------+
  | path                        | status under runs_v1                      |
  +-----------------------------+-------------------------------------------+
  | agent_gateway/prompt (sync) | legacy live path while runs_v1 is OFF;    |
  | (agent_gateway.py post)     | MUST be retired in the same release that  |
  |                             | turns runs_v1 ON for real users — both    |
  |                             | paths accepting concurrently would       |
  |                             | double-execute side-effecting tools.      |
  | pipeline/chat (works thread)| works-scoped discussion/Q&A; unchanged,  |
  |                             | does not accept chat runs.                |
  | pending_queue (works JSON)  | review opinions awaiting approval;        |
  |                             | unchanged (FINAL §3-M3 ownership table).  |
  | run-store/accept (this)     | new 202 acceptance; storage-only until    |
  |                             | runs_v1 ON + dispatcher slice lands.      |
  +-----------------------------+-------------------------------------------+

Until the dispatcher slice, ``runs_v1`` ON only *records* accepted runs;
nothing executes them, so flag-off rollback loses nothing but the ledger
rows themselves (still export them per the rollback paragraph above).

Schema versioning: ``PRAGMA user_version`` is the ledger version. A new
database is created at ``SCHEMA_VERSION``; an older database is migrated
forward along ``_MIGRATIONS``; a database newer than this build (or with
unknown/missing marker tables) is refused with a structured
``RunStoreVersionError`` instead of being silently downgraded.
"""
from __future__ import annotations

import hashlib
import json
import os
import sqlite3
import threading
import uuid
from pathlib import Path

from . import pipeline, schema

SCHEMA_VERSION = 2
DB_FILENAME = "runs.db"

# Run lifecycle values stored in runs.status (FINAL §5/§6 M2 sequence; the
# scheduler that drives these transitions lands with the rest of M2).
RUN_STATUSES = ("queued", "running", "attention", "succeeded", "failed", "cancelled")
ATTEMPT_STATUSES = ("running", "succeeded", "failed", "cancelled", "interrupted")
# Statuses meaning "accepted, not yet executed to a terminal state" — the
# per-conversation backlog the D5 cap counts.
PENDING_RUN_STATUSES = ("queued", "running", "attention")
# FINAL §3-D5: per-conversation queue cap, accepted-but-unexecuted runs
# included; aligned with the frontend cap (ChatView submitComposer 20).
MAX_PENDING_PER_CONVERSATION = 20


def runs_v1_enabled() -> bool:
    """Feature switch ``runs_v1`` (FINAL §7 rollout order runs_v1 ->
    parallel_runs -> stream_events). Default OFF; ``WWP_RUNS_V1=1`` turns
    the 202 acceptance surface on. See the inventory/rollback note in the
    module docstring — only one acceptance path may be live at a time."""
    return os.environ.get("WWP_RUNS_V1") == "1"


class RunQueueFullError(ValueError):
    """Per-conversation backlog at the D5 cap. ``status`` drives the HTTP
    429 mapping in server.handle; the client keeps its original
    client_request_id and reconciles via lookup (never re-keys)."""

    status = 429
    code = "JOB_RUNNING"


class RunStoreVersionError(RuntimeError):
    """Structured refusal: on-disk ledger version is not one this build can
    open. ``code`` stays inside the FINAL §4.15 stable code table."""

    code = "TOOL_UNAVAILABLE"

    def __init__(self, message: str, *, found_version=None):
        super().__init__(message)
        self.found_version = found_version


class RunConflictError(ValueError):
    """Write rejected by a ledger constraint. ``code`` maps to the frozen
    §4.15 table (conflicting concurrent state -> VERSION_CONFLICT-style
    refusal for the caller to re-read; see accept_run idempotency).
    ``status`` drives the HTTP 409 mapping in server.handle."""

    code = "VERSION_CONFLICT"
    status = 409


# --- credential guard (FINAL §4.4 third round: attempt credentials must
# never enter the events stream / logs / model-visible text in plaintext;
# payloads may carry only a hash or a short tail suffix). This guard is
# deliberately *value-level*, not a literal top-level key blocklist (the
# DS-review bypass: attemptToken / Attempt_Token / token / secret / nested
# dicts all slipped past a two-key check). Rules, applied recursively to
# every dict/list in the payload before insert:
#   1. any key whose normalised form (lowercased, non-alphanumerics
#      stripped, so attemptToken / Attempt_Token / attempt-token all
#      collapse) contains a credential marker -> rejected, *unless* the
#      key is on the explicit hash/suffix allowlist — and even then only
#      when the value matches the allowlisted *shape* (credential_hash:
#      64-char lowercase hex; token_hint/suffix keys: short plain scalar,
#      <=8 chars, no spaces). An allowlisted key with any other shape —
#      an issued value, a long opaque string, a nested dict/list — is
#      rejected exactly like a marker key. The value is always recursed
#      through the value rules; allowlisted keys are never a skip pass.
#   2. any string value equal to a credential this store has issued
#      (start_attempt registers the raw value in-process) -> rejected
#      wherever it hides, allowlisted keys included.
#   3. any long opaque string (>= 32 chars from a token-shaped alphabet,
#      no spaces) under a neutral key -> rejected as a probable raw
#      credential smuggled under an innocent name.
# Legitimate event payloads in this ledger are summaries (statuses, ids,
# counts, short messages) — none of them are long opaque tokens.
#
# Known limits (stated, not hidden): fragments shorter than the opaque
# threshold, long strings containing spaces, and encoded/transformed
# copies (base64/hex of a credential) under neutral keys are NOT caught
# by shape alone. The hard guarantee is rule 2: the *complete* issued
# credential value, compared verbatim, can never enter the ledger.
_CREDENTIAL_KEY_MARKERS = ("token", "credential", "secret", "password", "passwd", "apikey", "authkey")
# Normalised allowlist: hash columns and tail-suffix hints carry only
# digests/tails by contract (§4.4 explicitly permits them in the stream).
# Shapes are enforced in _assert_allowlisted_shape below; violations fall
# through to the ordinary marker rejection.
_CREDENTIAL_HASH_KEYS = {"credentialhash"}
_CREDENTIAL_SUFFIX_KEYS = {"tokenhint", "tokensuffix", "credentailsuffix", "credentialsuffix", "credentialtail"}
_CREDENTIAL_KEY_ALLOW = _CREDENTIAL_HASH_KEYS | _CREDENTIAL_SUFFIX_KEYS
_HEX64_RX = __import__("re").compile(r"^[0-9a-f]{64}$")
_OPAQUE_MIN_LEN = 32
_OPAQUE_ALPHABET = frozenset("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-+/=.")


def _normalise_key(key) -> str:
    return "".join(ch for ch in str(key).lower() if ch.isalnum())


def _assert_allowlisted_shape(key, value, norm: str, *, _path: str) -> None:
    """Allowlisted credential keys (hash / tail-suffix) are only legal in
    their contract shape. Anything else — a plaintext issued value, a long
    opaque string, a nested container — is rejected here; the caller then
    also recurses the value through the ordinary value rules."""
    if norm in _CREDENTIAL_HASH_KEYS:
        if not (isinstance(value, str) and _HEX64_RX.match(value)):
            raise RunConflictError(
                f"attempt 凭据不得明文进入事件流（FINAL §4.4）：payload 键 {_path} 仅允许 64 位十六进制 credential_hash 摘要，收到非摘要值。"
            )
        return
    # Suffix/tail keys: short plain scalar only (never dict/list).
    if isinstance(value, (dict, list, tuple)) or value is None:
        raise RunConflictError(
            f"attempt 凭据不得明文进入事件流（FINAL §4.4）：payload 键 {_path} 仅允许短尾缀标量，不允许嵌套结构。"
        )
    text = str(value)
    if len(text) > 8 or " " in text or "\n" in text:
        raise RunConflictError(
            f"attempt 凭据不得明文进入事件流（FINAL §4.4）：payload 键 {_path} 仅允许 ≤8 位短尾缀，收到长串值。"
        )


def _is_opaque_token(value: str) -> bool:
    return (
        isinstance(value, str)
        and len(value) >= _OPAQUE_MIN_LEN
        and " " not in value
        and "\n" not in value
        and all(ch in _OPAQUE_ALPHABET for ch in value)
    )


_ISSUED_CREDENTIALS: set[str] = set()
_ISSUED_LOCK = threading.Lock()


def _assert_no_plaintext_credential(node, *, _path: str = "payload", _hash_exempt: bool = False) -> None:
    """Recursively reject plaintext credentials anywhere in an event
    payload. Raises RunConflictError (a ledger-write refusal, mapped by
    callers to the §4.15 table); never silently redacts — a dropped event
    would corrupt the (run_id, seq) ledger far worse than a loud refusal.
    ``_hash_exempt`` is set only for a value already shape-verified as a
    64-hex credential_hash: it skips the *opaque-length* rule (a hash is
    legitimately opaque-shaped) but never the issued-value identity rule."""
    if isinstance(node, dict):
        for key, value in node.items():
            norm = _normalise_key(key)
            if norm in _CREDENTIAL_KEY_ALLOW:
                _assert_allowlisted_shape(key, value, norm, _path=f"{_path}.{key}")
                # Shape passed — still recurse: issued-value identity is
                # checked for every allowlisted value (no subtree skip);
                # only the opaque-length rule is exempted for verified
                # 64-hex hashes, whose shape is opaque by design.
                _assert_no_plaintext_credential(
                    value, _path=f"{_path}.{key}",
                    _hash_exempt=norm in _CREDENTIAL_HASH_KEYS,
                )
                continue
            if any(marker in norm for marker in _CREDENTIAL_KEY_MARKERS):
                raise RunConflictError(
                    f"attempt 凭据不得明文进入事件流（FINAL §4.4）：payload 键 {_path}.{key} 属于凭据类字段，只允许哈希或尾缀。"
                )
            _assert_no_plaintext_credential(value, _path=f"{_path}.{key}")
        return
    if isinstance(node, (list, tuple)):
        for idx, item in enumerate(node):
            _assert_no_plaintext_credential(item, _path=f"{_path}[{idx}]")
        return
    if isinstance(node, str):
        with _ISSUED_LOCK:
            issued_hit = node in _ISSUED_CREDENTIALS
        if issued_hit:
            raise RunConflictError(
                f"attempt 凭据不得明文进入事件流（FINAL §4.4）：{_path} 的值与已签发凭据相同。"
            )
        if not _hash_exempt and _is_opaque_token(node):
            raise RunConflictError(
                f"attempt 凭据不得明文进入事件流（FINAL §4.4）：{_path} 为长不透明串，疑似原始凭据；事件只允许哈希或尾缀。"
            )


def runtime_dir(ctx) -> Path:
    return Path(ctx.data) / ".runtime"


def db_path(ctx) -> Path:
    return runtime_dir(ctx) / DB_FILENAME


def compute_input_hash(*, conversation_id: str, message: str, workspace_id: str,
                       work_refs=None, attachments=None, skill_refs=None,
                       question_id: str = "", option_ids=None, custom_text: str = "") -> str:
    """Frozen §4.3 hash: covers conversation_id, the message *verbatim*,
    work_refs (wid+role), attachments (asset_id+sha256, else name+kind+
    length), sorted skill_refs, question answer keys and the
    *server-derived* workspace_id. Auth material (token/Origin) is
    excluded by construction — it has no parameter here."""
    norm_attachments = []
    for a in attachments or []:
        if not isinstance(a, dict):
            continue
        sha = str(a.get("sha256") or a.get("sha") or "")
        if str(a.get("asset_id") or "") and sha:
            norm_attachments.append({"asset_id": str(a["asset_id"]), "sha256": sha})
        else:
            content = a.get("content") or ""
            norm_attachments.append({
                "name": str(a.get("name") or ""),
                "kind": str(a.get("kind") or "image"),
                "length": len(content) if isinstance(content, str) else 0,
            })
    payload = {
        "conversation_id": conversation_id or "",
        "message": message or "",
        "workspace_id": workspace_id or "",
        "work_refs": [
            {"wid": str(r.get("wid") or ""), "role": str(r.get("role") or "")}
            for r in (work_refs or []) if isinstance(r, dict)
        ],
        "attachments": norm_attachments,
        "skill_refs": sorted(str(s) for s in (skill_refs or [])),
        "question_id": question_id or "",
        "option_ids": [str(o) for o in (option_ids or [])],
        "custom_text": custom_text or "",
    }
    canonical = json.dumps(payload, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


_DDL_V1 = """
CREATE TABLE runs (
    run_id TEXT PRIMARY KEY,
    conversation_id TEXT NOT NULL,
    turn_seq INTEGER NOT NULL,
    client_request_id TEXT NOT NULL DEFAULT '',
    input_hash TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'queued',
    question_id TEXT NOT NULL DEFAULT '',
    message TEXT NOT NULL DEFAULT '',
    work_id TEXT NOT NULL DEFAULT '',
    skill_refs TEXT NOT NULL DEFAULT '[]',
    attachments TEXT NOT NULL DEFAULT '[]',
    work_refs TEXT NOT NULL DEFAULT '[]',
    target_wid TEXT NOT NULL DEFAULT '',
    is_write INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (conversation_id, turn_seq)
);
CREATE UNIQUE INDEX runs_client_key ON runs (conversation_id, client_request_id)
    WHERE client_request_id <> '';
CREATE INDEX runs_conversation_idx ON runs (conversation_id, turn_seq);

CREATE TABLE attempts (
    attempt_id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL REFERENCES runs (run_id) ON DELETE CASCADE,
    attempt_no INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'running',
    heartbeat_at TEXT NOT NULL DEFAULT '',
    heartbeat_seq INTEGER NOT NULL DEFAULT 0,
    credential_hash TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (run_id, attempt_no)
);
CREATE INDEX attempts_run_idx ON attempts (run_id, attempt_no);

CREATE TABLE events (
    event_id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id TEXT REFERENCES runs (run_id) ON DELETE CASCADE,
    seq INTEGER NOT NULL DEFAULT 0,
    type TEXT NOT NULL,
    wid TEXT NOT NULL DEFAULT '',
    job_id TEXT NOT NULL DEFAULT '',
    job_version TEXT NOT NULL DEFAULT '',
    payload TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL,
    UNIQUE (run_id, seq)
);
CREATE INDEX events_run_idx ON events (run_id, seq);
CREATE INDEX events_cursor_idx ON events (event_id);
CREATE UNIQUE INDEX events_job_dedupe ON events (wid, job_id, job_version)
    WHERE type = 'job.updated' AND run_id IS NULL AND job_id <> '';
"""

# Forward migrations keyed by the version they *produce*. Each runs inside
# the open transaction; add v3 here when the schema next changes.
# v2 (M2 dispatcher slice): materialised run inputs for restart-safe
# execution (message/work/skill/attachment snapshots + attention target
# wid + write classification) and a heartbeat sequence counter used by
# the stale-attempt sweeper (no wall-clock parsing). Existing rows get
# empty snapshots -- pre-dispatcher runs are never auto-executed.
_MIGRATIONS: dict[int, str] = {
    1: "",
    2: """
ALTER TABLE runs ADD COLUMN message TEXT NOT NULL DEFAULT '';
ALTER TABLE runs ADD COLUMN work_id TEXT NOT NULL DEFAULT '';
ALTER TABLE runs ADD COLUMN skill_refs TEXT NOT NULL DEFAULT '[]';
ALTER TABLE runs ADD COLUMN attachments TEXT NOT NULL DEFAULT '[]';
ALTER TABLE runs ADD COLUMN work_refs TEXT NOT NULL DEFAULT '[]';
ALTER TABLE runs ADD COLUMN target_wid TEXT NOT NULL DEFAULT '';
ALTER TABLE runs ADD COLUMN is_write INTEGER NOT NULL DEFAULT 1;
ALTER TABLE attempts ADD COLUMN heartbeat_seq INTEGER NOT NULL DEFAULT 0;
""",
}


def _expected_tables() -> set[str]:
    return {"runs", "attempts", "events"}


class RunStore:
    """One instance's ledger. Connections are short-lived per call so the
    store is safe to share across the threaded HTTP server; written
    transactions take the SQLite write lock (``BEGIN IMMEDIATE``) which is
    what makes turn_seq allocation race-free across threads/processes."""

    def __init__(self, path: Path):
        self.path = Path(path)
        self._init_lock = threading.Lock()
        self._initialise()

    # -- open / migrate -----------------------------------------------------

    def _connect(self) -> sqlite3.Connection:
        conn = sqlite3.connect(self.path, timeout=10.0)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA foreign_keys = ON")
        conn.execute("PRAGMA journal_mode = WAL")
        conn.execute("PRAGMA busy_timeout = 10000")
        return conn

    def _initialise(self) -> None:
        with self._init_lock:
            self.path.parent.mkdir(parents=True, exist_ok=True)
            conn = self._connect()
            try:
                version = int(conn.execute("PRAGMA user_version").fetchone()[0])
                tables = {r[0] for r in conn.execute(
                    "SELECT name FROM sqlite_master WHERE type='table'"
                ).fetchall()}
                known = tables & _expected_tables()
                if not known and version == 0:
                    # Brand-new ledger: create at the current version.
                    conn.executescript(_DDL_V1)
                    conn.execute(f"PRAGMA user_version = {SCHEMA_VERSION}")
                    conn.commit()
                    return
                if version > SCHEMA_VERSION:
                    raise RunStoreVersionError(
                        f"运行账本版本 v{version} 高于本构建支持的 v{SCHEMA_VERSION}，拒绝启动以免降级写坏：请升级工作台或备份后删除 .runtime/runs.db。",
                        found_version=version,
                    )
                if not _expected_tables() <= tables:
                    # A *present but partial* marker set (some ledger tables,
                    # a stamped version) is corrupt for every version —
                    # refuse instead of migrating a half-schema. A complete
                    # table set at an older/zero version (e.g. a legacy db
                    # created before stamping existed) falls through to the
                    # forward-migration loop below.
                    raise RunStoreVersionError(
                        f"运行账本结构不完整（user_version={version}，tables={sorted(tables)}），拒绝启动：请备份后删除 .runtime/runs.db 重新建库。",
                        found_version=version,
                    )
                while version < SCHEMA_VERSION:
                    nxt = version + 1
                    sql = _MIGRATIONS.get(nxt)
                    if sql is None:
                        raise RunStoreVersionError(
                            f"运行账本缺少 v{version}→v{nxt} 升级路径，拒绝启动。",
                            found_version=version,
                        )
                    conn.executescript(sql)
                    conn.execute(f"PRAGMA user_version = {nxt}")
                    conn.commit()
                    version = nxt
            finally:
                conn.close()

    # -- runs ---------------------------------------------------------------

    def allocate_turn_seq(self, conn: sqlite3.Connection, conversation_id: str) -> int:
        """Server-side FIFO allocation (FINAL §4.2): the next turn_seq for
        this conversation. Must be called inside the caller's write
        transaction; clients never supply the value."""
        row = conn.execute(
            "SELECT COALESCE(MAX(turn_seq), 0) + 1 FROM runs WHERE conversation_id = ?",
            (conversation_id,),
        ).fetchone()
        return int(row[0])

    def get_run(self, run_id: str) -> dict | None:
        conn = self._connect()
        try:
            row = conn.execute("SELECT * FROM runs WHERE run_id = ?", (run_id,)).fetchone()
            return dict(row) if row else None
        finally:
            conn.close()

    def get_by_client_key(self, conversation_id: str, client_request_id: str) -> dict | None:
        if not client_request_id:
            return None
        conn = self._connect()
        try:
            row = conn.execute(
                "SELECT * FROM runs WHERE conversation_id = ? AND client_request_id = ?",
                (conversation_id, client_request_id),
            ).fetchone()
            return dict(row) if row else None
        finally:
            conn.close()

    def list_runs(self, conversation_id: str) -> list[dict]:
        conn = self._connect()
        try:
            rows = conn.execute(
                "SELECT * FROM runs WHERE conversation_id = ? ORDER BY turn_seq",
                (conversation_id,),
            ).fetchall()
            return [dict(r) for r in rows]
        finally:
            conn.close()

    def pending_count(self, conversation_id: str) -> int:
        conn = self._connect()
        try:
            placeholders = ",".join("?" * len(PENDING_RUN_STATUSES))
            row = conn.execute(
                f"SELECT COUNT(*) FROM runs WHERE conversation_id = ? AND status IN ({placeholders})",
                (conversation_id, *PENDING_RUN_STATUSES),
            ).fetchone()
            return int(row[0])
        finally:
            conn.close()

    def accept_run(self, *, conversation_id: str, input_hash: str, client_request_id: str = "",
                   question_id: str = "", status: str = "queued",
                   max_pending: int = MAX_PENDING_PER_CONVERSATION,
                   message: str = "", work_id: str = "", skill_refs=None,
                   attachments=None, work_refs=None, target_wid: str = "",
                   is_write: bool = True) -> tuple[dict, bool]:
        """Accept one user turn. Returns (run, created).

        Idempotency (FINAL §4.3): same (cid, client_request_id) + same
        input_hash returns the existing run with ``created=False``; same
        key with a different hash raises RunConflictError (the 409 case).
        A fresh accept allocates turn_seq in the same transaction.
        Backlog cap (FINAL §3-D5): a *new* run is refused with
        RunQueueFullError (HTTP 429) once the conversation already holds
        ``max_pending`` accepted-but-unexecuted runs; an idempotent
        replay never counts against the cap."""
        if status not in RUN_STATUSES:
            raise ValueError(f"未知 run 状态：{status!r}")
        now = schema.now_iso()
        conn = self._connect()
        try:
            conn.execute("BEGIN IMMEDIATE")
            try:
                if client_request_id:
                    existing = conn.execute(
                        "SELECT * FROM runs WHERE conversation_id = ? AND client_request_id = ?",
                        (conversation_id, client_request_id),
                    ).fetchone()
                    if existing is not None:
                        if existing["input_hash"] != input_hash:
                            raise RunConflictError(
                                "同一 client_request_id 的输入已变更（input_hash 不一致），拒绝重复受理。"
                            )
                        conn.execute("COMMIT")
                        return dict(existing), False
                if max_pending and max_pending > 0 and status in PENDING_RUN_STATUSES:
                    placeholders = ",".join("?" * len(PENDING_RUN_STATUSES))
                    pending = int(conn.execute(
                        f"SELECT COUNT(*) FROM runs WHERE conversation_id = ? AND status IN ({placeholders})",
                        (conversation_id, *PENDING_RUN_STATUSES),
                    ).fetchone()[0])
                    if pending >= max_pending:
                        raise RunQueueFullError(
                            f"该会话排队已满（{max_pending} 条未执行），请等当前轮次完成后再发送；重发请保留原 client_request_id。"
                        )
                turn_seq = self.allocate_turn_seq(conn, conversation_id)
                run_id = "run_" + uuid.uuid4().hex[:20]
                conn.execute(
                    "INSERT INTO runs (run_id, conversation_id, turn_seq, client_request_id,"
                    " input_hash, status, question_id, message, work_id, skill_refs,"
                    " attachments, work_refs, target_wid, is_write, created_at, updated_at)"
                    " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                    (run_id, conversation_id, turn_seq, client_request_id or "",
                     input_hash or "", status, question_id or "",
                     message or "", work_id or "",
                     json.dumps(list(skill_refs or []), ensure_ascii=False),
                     json.dumps(list(attachments or []), ensure_ascii=False),
                     json.dumps(list(work_refs or []), ensure_ascii=False),
                     target_wid or "", 1 if is_write else 0, now, now),
                )
                row = conn.execute("SELECT * FROM runs WHERE run_id = ?", (run_id,)).fetchone()
                conn.execute("COMMIT")
                return dict(row), True
            except BaseException:
                conn.execute("ROLLBACK")
                raise
        finally:
            conn.close()

    def set_run_status(self, run_id: str, status: str) -> dict | None:
        if status not in RUN_STATUSES:
            raise ValueError(f"未知 run 状态：{status!r}")
        conn = self._connect()
        try:
            conn.execute(
                "UPDATE runs SET status = ?, updated_at = ? WHERE run_id = ?",
                (status, schema.now_iso(), run_id),
            )
            conn.commit()
            return self.get_run(run_id)
        finally:
            conn.close()

    def transition_run(self, run_id: str, *, from_statuses: tuple[str, ...], to_status: str) -> dict | None:
        """Compare-and-swap status transition (dispatcher claim/cancel
        race guard). Returns the updated row, or None when the run is no
        longer in any ``from_statuses`` state."""
        if to_status not in RUN_STATUSES:
            raise ValueError(f"未知 run 状态：{to_status!r}")
        if not from_statuses:
            return self.get_run(run_id)
        conn = self._connect()
        try:
            placeholders = ",".join("?" * len(from_statuses))
            cur = conn.execute(
                f"UPDATE runs SET status = ?, updated_at = ? WHERE run_id = ? AND status IN ({placeholders})",
                (to_status, schema.now_iso(), run_id, *from_statuses),
            )
            conn.commit()
            if not cur.rowcount:
                return None
            return self.get_run(run_id)
        finally:
            conn.close()

    def next_queued_run(self) -> dict | None:
        """Global FIFO head: lowest turn_seq among queued runs across
        conversations (per-conversation FIFO is turn_seq order; the
        single dispatcher drains in (created_at, turn_seq) order)."""
        conn = self._connect()
        try:
            row = conn.execute(
                "SELECT * FROM runs WHERE status = 'queued' ORDER BY created_at, turn_seq, run_id LIMIT 1"
            ).fetchone()
            return dict(row) if row else None
        finally:
            conn.close()

    def queued_runs(self, limit: int = 100) -> list[dict]:
        conn = self._connect()
        try:
            rows = conn.execute(
                "SELECT * FROM runs WHERE status = 'queued' ORDER BY created_at, turn_seq, run_id LIMIT ?",
                (limit,),
            ).fetchall()
            return [dict(r) for r in rows]
        finally:
            conn.close()

    def head_blocker_for(self, candidate: dict) -> dict | None:
        """Attention bypass gate (FINAL §4.20): returns the queued run
        ahead of ``candidate`` that blocks it, or None when it may run.
        A candidate blocked only by an attention run on the SAME wid with
        is_write=1 must yield; everything else (read-only, other-wid,
        different conversation ordering) yields to plain FIFO handled by
        the caller checking run order."""
        if not candidate or not candidate.get("is_write"):
            return None
        target = candidate.get("target_wid") or ""
        if not target:
            return None
        conn = self._connect()
        try:
            row = conn.execute(
                "SELECT * FROM runs WHERE status = 'attention' AND target_wid = ?"
                " AND conversation_id = ? ORDER BY turn_seq LIMIT 1",
                (target, candidate["conversation_id"]),
            ).fetchone()
            return dict(row) if row else None
        finally:
            conn.close()

    def delete_conversation_runs(self, conversation_id: str) -> int:
        """§4.6 deletion boundary: deleting a conversation removes its run
        snapshots, their events (FK CASCADE) and any parent-less events
        already attributed to them, while wallpaper-side review/job
        references in the works archive are untouched.

        Retained-by-design exception: a parent-less ``job.updated`` whose
        parent run was deleted *before* the event arrived cannot be
        attributed to any conversation from the ledger alone, so it stays
        (keyed by wid/job_id, it is wallpaper-scoped, not conversation-
        scoped). Attribution columns land with job_links (M3)."""
        conn = self._connect()
        try:
            conn.execute("BEGIN IMMEDIATE")
            try:
                run_ids = [r[0] for r in conn.execute(
                    "SELECT run_id FROM runs WHERE conversation_id = ?",
                    (conversation_id,),
                ).fetchall()]
                cur = conn.execute("DELETE FROM runs WHERE conversation_id = ?", (conversation_id,))
                removed = int(cur.rowcount or 0)
                if run_ids:
                    # Attribution via json_extract (exact JSON semantics),
                    # NOT payload LIKE: the previous LIKE pattern depended
                    # on json.dumps default separators (', ', ': ') as a
                    # coupling — any future separators change would have
                    # silently disabled the cleanup. json_extract reads
                    # the parsed value either way.
                    placeholders = ",".join("?" * len(run_ids))
                    conn.execute(
                        f"DELETE FROM events WHERE run_id IS NULL"
                        f" AND json_extract(payload, '$.run_id') IN ({placeholders})",
                        tuple(run_ids),
                    )
                conn.execute("COMMIT")
                return removed
            except BaseException:
                conn.execute("ROLLBACK")
                raise
        finally:
            conn.close()

    # -- attempts -------------------------------------------------------------

    def start_attempt(self, run_id: str, *, credential: str = "") -> dict:
        """Open the next attempt for a run. Only the credential *hash* is
        persisted (FINAL §4.4); the raw value never reaches disk/log/events.
        The raw value is registered in-process so _assert_no_plaintext_
        credential can also convict it under a neutral payload key."""
        cred_hash = hashlib.sha256(credential.encode("utf-8")).hexdigest() if credential else ""
        if credential:
            with _ISSUED_LOCK:
                _ISSUED_CREDENTIALS.add(credential)
        now = schema.now_iso()
        conn = self._connect()
        try:
            conn.execute("BEGIN IMMEDIATE")
            try:
                row = conn.execute(
                    "SELECT COALESCE(MAX(attempt_no), 0) + 1 FROM attempts WHERE run_id = ?",
                    (run_id,),
                ).fetchone()
                attempt_no = int(row[0])
                attempt_id = "att_" + uuid.uuid4().hex[:20]
                conn.execute(
                    "INSERT INTO attempts (attempt_id, run_id, attempt_no, status,"
                    " heartbeat_at, credential_hash, created_at, updated_at)"
                    " VALUES (?, ?, ?, 'running', ?, ?, ?, ?)",
                    (attempt_id, run_id, attempt_no, now, cred_hash, now, now),
                )
                out = conn.execute("SELECT * FROM attempts WHERE attempt_id = ?", (attempt_id,)).fetchone()
                conn.execute("COMMIT")
                return dict(out)
            except BaseException:
                conn.execute("ROLLBACK")
                raise
        finally:
            conn.close()

    def heartbeat(self, attempt_id: str) -> bool:
        conn = self._connect()
        try:
            cur = conn.execute(
                "UPDATE attempts SET heartbeat_at = ?, heartbeat_seq = heartbeat_seq + 1,"
                " updated_at = ? WHERE attempt_id = ?",
                (schema.now_iso(), schema.now_iso(), attempt_id),
            )
            conn.commit()
            return (cur.rowcount or 0) > 0
        finally:
            conn.close()

    def get_attempt(self, attempt_id: str) -> dict | None:
        conn = self._connect()
        try:
            row = conn.execute("SELECT * FROM attempts WHERE attempt_id = ?", (attempt_id,)).fetchone()
            return dict(row) if row else None
        finally:
            conn.close()

    def set_attempt_status(self, attempt_id: str, status: str) -> bool:
        if status not in ATTEMPT_STATUSES:
            raise ValueError(f"未知 attempt 状态：{status!r}")
        conn = self._connect()
        try:
            cur = conn.execute(
                "UPDATE attempts SET status = ?, updated_at = ? WHERE attempt_id = ?",
                (status, schema.now_iso(), attempt_id),
            )
            conn.commit()
            return (cur.rowcount or 0) > 0
        finally:
            conn.close()

    def running_attempts(self) -> list[dict]:
        conn = self._connect()
        try:
            rows = conn.execute(
                "SELECT * FROM attempts WHERE status = 'running' ORDER BY created_at"
            ).fetchall()
            return [dict(r) for r in rows]
        finally:
            conn.close()

    def list_attempts(self, run_id: str) -> list[dict]:
        conn = self._connect()
        try:
            rows = conn.execute(
                "SELECT * FROM attempts WHERE run_id = ? ORDER BY attempt_no",
                (run_id,),
            ).fetchall()
            return [dict(r) for r in rows]
        finally:
            conn.close()

    # -- events ---------------------------------------------------------------

    def append_event(self, run_id: str | None, event_type: str, payload: dict | None = None, *,
                     wid: str = "", job_id: str = "", job_version: str = "") -> tuple[int, bool]:
        """Append one ledger event. Returns (event_id, inserted).

        Per-run events take ``seq = max(seq)+1`` inside the write
        transaction, keeping ``(run_id, seq)`` unique under concurrency.
        Parent-less ``job.updated`` events (run already terminal) dedupe on
        ``(wid, job_id, job_version)``: a repeat returns the existing
        event_id with ``inserted=False`` instead of a second row."""
        payload = payload or {}
        _assert_no_plaintext_credential(payload)
        blob = json.dumps(payload, ensure_ascii=False, sort_keys=True)
        now = schema.now_iso()
        conn = self._connect()
        try:
            conn.execute("BEGIN IMMEDIATE")
            try:
                if run_id is None:
                    if event_type == "job.updated" and job_id:
                        existing = conn.execute(
                            "SELECT event_id FROM events WHERE type = 'job.updated'"
                            " AND run_id IS NULL AND wid = ? AND job_id = ? AND job_version = ?",
                            (wid, job_id, job_version),
                        ).fetchone()
                        if existing is not None:
                            conn.execute("COMMIT")
                            return int(existing[0]), False
                    cur = conn.execute(
                        "INSERT INTO events (run_id, seq, type, wid, job_id, job_version, payload, created_at)"
                        " VALUES (NULL, 0, ?, ?, ?, ?, ?, ?)",
                        (event_type, wid, job_id, job_version, blob, now),
                    )
                else:
                    row = conn.execute(
                        "SELECT COALESCE(MAX(seq), 0) + 1 FROM events WHERE run_id = ?",
                        (run_id,),
                    ).fetchone()
                    seq = int(row[0])
                    cur = conn.execute(
                        "INSERT INTO events (run_id, seq, type, wid, job_id, job_version, payload, created_at)"
                        " VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                        (run_id, seq, event_type, wid, job_id, job_version, blob, now),
                    )
                event_id = int(cur.lastrowid)
                conn.execute("COMMIT")
                return event_id, True
            except BaseException:
                conn.execute("ROLLBACK")
                raise
        finally:
            conn.close()

    def list_events(self, run_id: str, *, after_event_id: int = 0, limit: int = 500) -> list[dict]:
        conn = self._connect()
        try:
            rows = conn.execute(
                "SELECT * FROM events WHERE run_id = ? AND event_id > ? ORDER BY event_id LIMIT ?",
                (run_id, after_event_id, limit),
            ).fetchall()
            return [dict(r) for r in rows]
        finally:
            conn.close()

    def events_after(self, after_event_id: int = 0, limit: int = 500) -> list[dict]:
        """Workspace cursor read (FINAL §4.6): every event past the cursor,
        in monotonic event_id order — the poll/replay source for M4."""
        conn = self._connect()
        try:
            rows = conn.execute(
                "SELECT * FROM events WHERE event_id > ? ORDER BY event_id LIMIT ?",
                (after_event_id, limit),
            ).fetchall()
            return [dict(r) for r in rows]
        finally:
            conn.close()


_STORES: dict[str, RunStore] = {}
_STORES_LOCK = threading.Lock()


def store_for(ctx) -> RunStore:
    """Process-wide store per data directory (the instance boundary)."""
    key = str(Path(ctx.data).resolve())
    with _STORES_LOCK:
        existing = _STORES.get(key)
        if existing is None:
            existing = RunStore(db_path(ctx))
            _STORES[key] = existing
        return existing


def _accept_payload(ctx, data: dict) -> dict:
    """Build the frozen §4.3 hash inputs from an acceptance request.

    ``workspace_id`` in the hash is ALWAYS the server-derived value
    (``current_workspace`` via ``_validate_workspace_id``); a client value
    is only compared — empty is backfilled, non-empty-and-different is a
    409 (PipelineError with status 409) and never enters the hash set.
    turn_seq is never read from the client (§4.2 server allocation)."""
    cid = schema.clean_str(data.get("conversation_id", ""), 120)
    message = schema.clean_str(data.get("message", ""), 8000)
    if not cid or not message:
        raise pipeline.PipelineError("缺少 conversation_id 或 message。", 400)
    # Conversation must exist: acceptance agrees with the legacy
    # _save_turn contract that a run is a turn *in* a conversation.
    pipeline.load_conversation(ctx, cid)
    derived_ws = pipeline._validate_workspace_id(ctx, data.get("workspace_id", ""))
    skill_refs = data.get("skillRefs") or data.get("skill_refs") or []
    try:
        skill_refs = pipeline.validate_skill_refs(ctx, skill_refs)
    except Exception as exc:
        raise pipeline.PipelineError(str(exc), 400) from exc
    attachments = schema.normalize_attachments(data.get("attachments") or [])
    work_refs = data.get("work_refs") or []
    if not isinstance(work_refs, list):
        work_refs = []
    question = data.get("question") if isinstance(data.get("question"), dict) else {}
    client_request_id = schema.clean_str(data.get("client_request_id", "") or "", 120)
    input_hash = compute_input_hash(
        conversation_id=cid,
        message=message,
        workspace_id=derived_ws,
        work_refs=work_refs,
        attachments=attachments,
        skill_refs=skill_refs,
        question_id=schema.clean_str(question.get("question_id", "") or data.get("question_id", ""), 80),
        option_ids=[schema.clean_str(o, 120) for o in (question.get("option_ids") or [])],
        custom_text=schema.clean_str(question.get("custom_text", "") or "", 2000),
    )
    work_id = schema.clean_str(data.get("work_id", "") or data.get("current_work_id", ""), 96)
    target_wid = schema.clean_str(data.get("target_wid", "") or work_id, 96)
    is_write = data.get("is_write", True)
    if not isinstance(is_write, bool):
        is_write = bool(is_write)
    return {
        "conversation_id": cid,
        "input_hash": input_hash,
        "client_request_id": client_request_id,
        "question_id": schema.clean_str(question.get("question_id", "") or data.get("question_id", ""), 80),
        "message": message,
        "work_id": work_id,
        "skill_refs": skill_refs,
        "attachments": attachments,
        "work_refs": work_refs,
        "target_wid": target_wid,
        "is_write": is_write,
    }


def _public_run(row: dict) -> dict:
    """Wire shape for run rows: exactly the frozen acceptance fields.
    No credentials exist on runs; attempts/events are separate routes."""
    return {
        "run_id": row["run_id"],
        "conversation_id": row["conversation_id"],
        "turn_seq": row["turn_seq"],
        "client_request_id": row["client_request_id"],
        "input_hash": row["input_hash"],
        "status": row["status"],
        "question_id": row["question_id"],
        "created_at": row["created_at"],
        "updated_at": row["updated_at"],
    }


def _not_found() -> dict:
    # Single indistinguishable not-found shape for lookup (§3-D4): the
    # caller cannot tell "no such conversation" from "key/hash mismatch".
    return {"ok": True, "found": False, "run": None}


def get(ctx, route, query):
    # Authenticated GET surface (FINAL §3-D4): server.handle gates every
    # run_store GET behind the POST-identical trusted-header combination
    # (token never in URL). This function only shapes the payloads.
    query = query or {}
    store = store_for(ctx)
    if route == "run":
        run_id = schema.clean_str(query.get("run_id", ""), 120)
        row = store.get_run(run_id) if run_id else None
        if row is None:
            return _not_found()
        return {"ok": True, "found": True, "run": _public_run(row)}
    if route == "lookup":
        cid = schema.clean_str(query.get("conversation_id", ""), 120)
        key = schema.clean_str(query.get("client_request_id", ""), 120)
        want_hash = schema.clean_str(query.get("input_hash", ""), 128)
        row = store.get_by_client_key(cid, key) if key else None
        # Triple-key match (§3-D4 anti-enumeration): any single mismatch
        # (incl. missing conversation) collapses to the same shape.
        if row is None or row["input_hash"] != want_hash:
            return _not_found()
        return {"ok": True, "found": True, "run": _public_run(row)}
    if route == "activity":
        cid = schema.clean_str(query.get("conversation_id", ""), 120)
        try:
            after = max(0, int(query.get("after_event_id", "0") or 0))
        except (TypeError, ValueError):
            after = 0
        try:
            limit = min(500, max(1, int(query.get("limit", "200") or 200)))
        except (TypeError, ValueError):
            limit = 200
        rows = store.list_runs(cid) if cid else []
        return {
            "ok": True,
            "runs": [_public_run(r) for r in rows],
            "pending_count": store.pending_count(cid) if cid else 0,
            "after_event_id": after,
            "next_after_event_id": after,
            "limit": limit,
        }
    if route == "events":
        run_id = schema.clean_str(query.get("run_id", ""), 120)
        try:
            after = max(0, int(query.get("after_event_id", "0") or 0))
        except (TypeError, ValueError):
            after = 0
        try:
            limit = min(500, max(1, int(query.get("limit", "200") or 200)))
        except (TypeError, ValueError):
            limit = 200
        if run_id:
            rows = store.list_events(run_id, after_event_id=after, limit=limit)
        else:
            rows = store.events_after(after, limit=limit)
        events = [{
            "event_id": e["event_id"],
            "run_id": e["run_id"],
            "seq": e["seq"],
            "type": e["type"],
            "wid": e["wid"],
            "job_id": e["job_id"],
            "job_version": e["job_version"],
            "payload": json.loads(e["payload"] or "{}"),
            "created_at": e["created_at"],
        } for e in rows]
        return {"ok": True, "events": events, "next_after_event_id": events[-1]["event_id"] if events else after}
    # Probe route kept for module-registration smoke (still gated above).
    return {"ok": True, "schema_version": SCHEMA_VERSION, "db": DB_FILENAME, "runs_v1": runs_v1_enabled()}


def cancel_run_by_id(store: RunStore, run_id: str) -> dict:
    """Run-level cancel (FINAL §4.7): queued/running/attention -> cancelled;
    repeat cancel on a terminal run returns its current terminal row
    unchanged (idempotent)."""
    row = store.get_run(run_id)
    if row is None:
        return {"ok": True, "found": False, "run": None}
    if row["status"] in PENDING_RUN_STATUSES:
        updated = store.transition_run(
            run_id, from_statuses=PENDING_RUN_STATUSES, to_status="cancelled")
        row = updated or store.get_run(run_id) or row
    return {"ok": True, "found": True, "run": _public_run(row)}


def post(ctx, route, data):
    if route == "cancel":
        if not runs_v1_enabled():
            raise pipeline.PipelineError("runs_v1 功能开关未开启：Run 级取消暂不可用。", 503, code="TOOL_UNAVAILABLE")
        run_id = schema.clean_str(data.get("run_id", ""), 120)
        return cancel_run_by_id(store_for(ctx), run_id)
    if route != "accept":
        return {"ok": False, "error": f"unknown run-store route {route}"}
    if not runs_v1_enabled():
        # Flag-off rollback state (§7): acceptance refused, legacy sync
        # path remains the only live acceptance path — never both.
        raise pipeline.PipelineError("runs_v1 功能开关未开启：新受理面暂不可用，请走现有对话发送。", 503, code="TOOL_UNAVAILABLE")
    spec = _accept_payload(ctx, data)
    run, created = store_for(ctx).accept_run(**spec)
    # HTTP 202 is emitted by the server.handle `_http_status` marker
    # logic (server.py success-envelope branch); body shape is frozen:
    # run_id + turn_seq + status + idempotent-replay flag.
    return {
        "ok": True,
        "run_id": run["run_id"],
        "turn_seq": run["turn_seq"],
        "status": run["status"],
        "created": created,
        "_http_status": 202,
    }


__all__ = [
    "SCHEMA_VERSION",
    "DB_FILENAME",
    "MAX_PENDING_PER_CONVERSATION",
    "PENDING_RUN_STATUSES",
    "RUN_STATUSES",
    "ATTEMPT_STATUSES",
    "RunConflictError",
    "RunQueueFullError",
    "RunStore",
    "RunStoreVersionError",
    "compute_input_hash",
    "db_path",
    "runtime_dir",
    "runs_v1_enabled",
    "store_for",
]
