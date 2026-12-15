"""M2 three-table ledger (FINAL §3-M2 / §4.6): runs + attempts + events.

Sealed: temp demo data dirs only, no real studio/, no providers. Covers:
- new-db creation at SCHEMA_VERSION, older-db migration path, version
  refusal with a structured error (code inside the §4.15 table);
- (cid, turn_seq) unique with server-side allocation; same-key same-hash
  idempotent accept; same-key different-hash conflict;
- events (run_id, seq) unique + workspace-monotonic event_id cursor;
  parent-less job.updated dedupe on (wid, job_id, job_version);
- attempt credential stored hash-only, never plaintext in events;
- §4.9 double-whitelist round-trips (conversation run_id, record
  operation_id/receipt) and §4.6 conversation-delete cascade boundary;
- server.py double registration (MODULES + _load_module deps closure).
"""
import sqlite3
import tempfile
import unittest
from pathlib import Path

from workbench import pipeline, projects, run_store, schema
from workbench.server import Context, MODULES, _load_module


def _ctx(tmp: str, name: str = "data") -> Context:
    return Context(projects.HUB, Path(tmp) / name, demo=True)


class LedgerSchemaTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)
        self.addCleanup(self.tmp.cleanup)
        self.ctx = _ctx(self.tmp.name)

    def test_new_db_created_at_current_version_with_three_tables(self):
        store = run_store.RunStore(run_store.db_path(self.ctx))
        self.assertTrue(store.path.is_file())
        conn = sqlite3.connect(store.path)
        try:
            version = conn.execute("PRAGMA user_version").fetchone()[0]
            tables = {r[0] for r in conn.execute(
                "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")}
        finally:
            conn.close()
        self.assertEqual(version, run_store.SCHEMA_VERSION)
        # Exactly the three M2 tables: job_links/projections NOT built.
        self.assertEqual(tables, {"runs", "attempts", "events"})

    def test_newer_db_version_refused_with_structured_error(self):
        store = run_store.RunStore(run_store.db_path(self.ctx))
        conn = sqlite3.connect(store.path)
        try:
            conn.execute(f"PRAGMA user_version = {run_store.SCHEMA_VERSION + 7}")
            conn.commit()
        finally:
            conn.close()
        with self.assertRaises(run_store.RunStoreVersionError) as cm:
            run_store.RunStore(store.path)
        self.assertEqual(cm.exception.code, "TOOL_UNAVAILABLE")
        self.assertEqual(cm.exception.found_version, run_store.SCHEMA_VERSION + 7)

    def test_incomplete_db_refused(self):
        path = Path(self.tmp.name) / "broken.db"
        conn = sqlite3.connect(path)
        try:
            conn.execute("CREATE TABLE runs (run_id TEXT)")
            conn.execute("PRAGMA user_version = 1")
            conn.commit()
        finally:
            conn.close()
        with self.assertRaises(run_store.RunStoreVersionError) as cm:
            run_store.RunStore(path)
        self.assertEqual(cm.exception.code, "TOOL_UNAVAILABLE")

    def test_older_db_migrates_forward(self):
        # A complete v1-shaped ledger stamped v1 (pre-dispatcher): opening
        # must run the REAL registered v1->v2 step (materialised inputs +
        # heartbeat_seq), stamp SCHEMA_VERSION, and pre-existing rows must
        # survive untouched with empty snapshot defaults.
        path = Path(self.tmp.name) / "legacy.db"
        conn = sqlite3.connect(path)
        try:
            # True v1 shape (pre-dispatcher columns only), stamped v1.
            conn.executescript("""
            CREATE TABLE runs (
                run_id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL,
                turn_seq INTEGER NOT NULL, client_request_id TEXT NOT NULL DEFAULT '',
                input_hash TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'queued',
                question_id TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL, UNIQUE (conversation_id, turn_seq));
            CREATE TABLE attempts (
                attempt_id TEXT PRIMARY KEY,
                run_id TEXT NOT NULL REFERENCES runs (run_id) ON DELETE CASCADE,
                attempt_no INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'running',
                heartbeat_at TEXT NOT NULL DEFAULT '', credential_hash TEXT NOT NULL DEFAULT '',
                created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
                UNIQUE (run_id, attempt_no));
            CREATE TABLE events (
                event_id INTEGER PRIMARY KEY AUTOINCREMENT,
                run_id TEXT REFERENCES runs (run_id) ON DELETE CASCADE,
                seq INTEGER NOT NULL DEFAULT 0, type TEXT NOT NULL,
                wid TEXT NOT NULL DEFAULT '', job_id TEXT NOT NULL DEFAULT '',
                job_version TEXT NOT NULL DEFAULT '', payload TEXT NOT NULL DEFAULT '{}',
                created_at TEXT NOT NULL, UNIQUE (run_id, seq));
            """)
            conn.execute(
                "INSERT INTO runs (run_id, conversation_id, turn_seq, created_at, updated_at)"
                " VALUES ('run_legacy', 'c1', 1, '2026-01-01T00:00:00+00:00', '2026-01-01T00:00:00+00:00')"
            )
            conn.execute("PRAGMA user_version = 1")
            conn.commit()
        finally:
            conn.close()
        store = run_store.RunStore(path)
        legacy = store.get_run("run_legacy")
        self.assertIsNotNone(legacy)
        self.assertEqual(legacy["message"], "")
        self.assertEqual(legacy["is_write"], 1)
        conn2 = sqlite3.connect(path)
        try:
            version = conn2.execute("PRAGMA user_version").fetchone()[0]
            run_cols = {r[1] for r in conn2.execute("PRAGMA table_info(runs)")}
            att_cols = {r[1] for r in conn2.execute("PRAGMA table_info(attempts)")}
        finally:
            conn2.close()
        self.assertEqual(version, run_store.SCHEMA_VERSION)
        self.assertTrue({"message", "skill_refs", "target_wid", "is_write"} <= run_cols)
        self.assertIn("heartbeat_seq", att_cols)

    def test_missing_migration_path_refuses(self):
        # Complete tables + older stamp but no registered step: refuse
        # structurally instead of opening an unmigrated ledger. Stamp the
        # db ABOVE the registered chain by temporarily removing v2.
        path = Path(self.tmp.name) / "nomig.db"
        conn = sqlite3.connect(path)
        try:
            conn.executescript("""
            CREATE TABLE runs (
                run_id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL,
                turn_seq INTEGER NOT NULL, client_request_id TEXT NOT NULL DEFAULT '',
                input_hash TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'queued',
                question_id TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL, UNIQUE (conversation_id, turn_seq));
            CREATE TABLE attempts (
                attempt_id TEXT PRIMARY KEY,
                run_id TEXT NOT NULL REFERENCES runs (run_id) ON DELETE CASCADE,
                attempt_no INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'running',
                heartbeat_at TEXT NOT NULL DEFAULT '', credential_hash TEXT NOT NULL DEFAULT '',
                created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
                UNIQUE (run_id, attempt_no));
            CREATE TABLE events (
                event_id INTEGER PRIMARY KEY AUTOINCREMENT,
                run_id TEXT REFERENCES runs (run_id) ON DELETE CASCADE,
                seq INTEGER NOT NULL DEFAULT 0, type TEXT NOT NULL,
                wid TEXT NOT NULL DEFAULT '', job_id TEXT NOT NULL DEFAULT '',
                job_version TEXT NOT NULL DEFAULT '', payload TEXT NOT NULL DEFAULT '{}',
                created_at TEXT NOT NULL, UNIQUE (run_id, seq));
            """)
            conn.execute("PRAGMA user_version = 1")
            conn.commit()
        finally:
            conn.close()
        saved = dict(run_store._MIGRATIONS)
        run_store._MIGRATIONS.pop(2, None)
        try:
            self.assertNotIn(2, run_store._MIGRATIONS)
            with self.assertRaises(run_store.RunStoreVersionError) as cm:
                run_store.RunStore(path)
            self.assertEqual(cm.exception.code, "TOOL_UNAVAILABLE")
        finally:
            run_store._MIGRATIONS.clear()
            run_store._MIGRATIONS.update(saved)


class RunsAcceptTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)
        self.addCleanup(self.tmp.cleanup)
        self.ctx = _ctx(self.tmp.name)
        self.store = run_store.store_for(self.ctx)

    def test_server_side_turn_seq_and_uniqueness(self):
        r1, c1 = self.store.accept_run(conversation_id="c1", input_hash="h1", client_request_id="k1")
        r2, c2 = self.store.accept_run(conversation_id="c1", input_hash="h2", client_request_id="k2")
        r3, _ = self.store.accept_run(conversation_id="c2", input_hash="h3", client_request_id="k1")
        self.assertTrue(c1 and c2)
        self.assertEqual((r1["turn_seq"], r2["turn_seq"]), (1, 2))
        # Different conversation restarts its own sequence; keys are per-cid.
        self.assertEqual(r3["turn_seq"], 1)
        self.assertEqual(len({r1["run_id"], r2["run_id"], r3["run_id"]}), 3)

    def test_same_key_same_hash_idempotent_different_hash_conflicts(self):
        r1, created1 = self.store.accept_run(conversation_id="c1", input_hash="h1", client_request_id="k1")
        r2, created2 = self.store.accept_run(conversation_id="c1", input_hash="h1", client_request_id="k1")
        self.assertTrue(created1)
        self.assertFalse(created2)
        self.assertEqual(r1["run_id"], r2["run_id"])
        with self.assertRaises(run_store.RunConflictError) as cm:
            self.store.accept_run(conversation_id="c1", input_hash="OTHER", client_request_id="k1")
        self.assertEqual(cm.exception.code, "VERSION_CONFLICT")
        # Legacy key-less accepts stay unlimited and sequential.
        a, _ = self.store.accept_run(conversation_id="c1", input_hash="h1")
        b, _ = self.store.accept_run(conversation_id="c1", input_hash="h1")
        self.assertNotEqual(a["run_id"], b["run_id"])
        self.assertEqual(b["turn_seq"], a["turn_seq"] + 1)

    def test_input_hash_frozen_shape(self):
        base = dict(conversation_id="c1", message="你好", workspace_id="ws_x",
                    work_refs=[{"wid": "cat", "role": "target"}],
                    skill_refs=["b-skill", "a-skill"])
        h1 = run_store.compute_input_hash(**base)
        # Skill order must not change the hash (sorted in the frozen list).
        h2 = run_store.compute_input_hash(**{**base, "skill_refs": ["a-skill", "b-skill"]})
        self.assertEqual(h1, h2)
        # Message verbatim: one character changes the hash.
        h3 = run_store.compute_input_hash(**{**base, "message": "你好!"})
        self.assertNotEqual(h1, h3)
        # workspace_id is part of the frozen list (server-derived value).
        h4 = run_store.compute_input_hash(**{**base, "workspace_id": "ws_y"})
        self.assertNotEqual(h1, h4)
        self.assertEqual(len(h1), 64)


class AttemptsEventsTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)
        self.addCleanup(self.tmp.cleanup)
        self.ctx = _ctx(self.tmp.name)
        self.store = run_store.store_for(self.ctx)
        self.run, _ = self.store.accept_run(conversation_id="c1", input_hash="h1", client_request_id="k1")

    def test_attempt_numbers_and_heartbeat(self):
        a1 = self.store.start_attempt(self.run["run_id"])
        a2 = self.store.start_attempt(self.run["run_id"])
        self.assertEqual((a1["attempt_no"], a2["attempt_no"]), (1, 2))
        self.assertTrue(self.store.heartbeat(a1["attempt_id"]))
        self.assertFalse(self.store.heartbeat("att_missing"))
        self.assertEqual([a["attempt_no"] for a in self.store.list_attempts(self.run["run_id"])], [1, 2])

    def test_credential_hash_only_never_plaintext(self):
        secret = "attempt-secret-DO-NOT-LEAK"
        att = self.store.start_attempt(self.run["run_id"], credential=secret)
        self.assertNotIn(secret, str(att))
        self.assertEqual(len(att["credential_hash"]), 64)
        self.assertNotEqual(att["credential_hash"], secret)
        # Raw credential in an event payload is refused outright (§4.4).
        with self.assertRaises(run_store.RunConflictError):
            self.store.append_event(self.run["run_id"], "turn.started", {"attempt_token": secret})

    def test_credential_guard_blocks_renamed_and_nested_bypasses(self):
        # DS-review bypass battery: the old literal top-level key check
        # accepted every variant below. The guard is now structural
        # (normalised key markers at any depth) + value-level (issued
        # values and long opaque strings under neutral keys).
        secret = "attempt-secret-battery-42"
        self.store.start_attempt(self.run["run_id"], credential=secret)
        opaque = "Ab3dEf7Gh1Jk5Mn9Qr2St6Vw8Xz0Yb4C"  # 32 chars, token-shaped
        bypasses = [
            {"attemptToken": secret},
            {"Attempt_Token": secret},
            {"token": secret},
            {"credential": secret},
            {"secret": secret},
            {"password": secret},
            {"api_key": secret},
            {"ctx": {"attempt_token": secret}},
            {"items": [{"Token": secret}]},
            {"note": secret},          # issued value under a neutral key
            {"note": opaque},          # long opaque value, unissued
            {"nested": {"deep": [opaque]}},
        ]
        for payload in bypasses:
            with self.subTest(payload=repr(payload)[:60]):
                with self.assertRaises(run_store.RunConflictError):
                    self.store.append_event(self.run["run_id"], "turn.started", payload)
        # Second-round DS bypass: hide values under ALLOWLISTED keys. The
        # first fix skipped allowlisted subtrees entirely; now allowlisted
        # values must match their contract shape (64-hex hash / <=8-char
        # tail, scalar only) AND still pass the issued-value rule.
        allow_bypasses = [
            {"credential_hash": secret},        # issued plaintext under hash key
            {"credential_hash": "A" * 48},      # opaque but not 64-hex
            {"credential_hash": "a" * 63},      # wrong length
            {"token_hint": {"x": secret}},      # nested dict under suffix key
            {"token_hint": secret},             # long issued value as tail
            {"token_suffix": opaque},           # long opaque as tail
            {"ctx": {"credential_hash": secret}},  # nested allowlisted key
        ]
        for payload in allow_bypasses:
            with self.subTest(payload=repr(payload)[:60]):
                with self.assertRaises(run_store.RunConflictError):
                    self.store.append_event(self.run["run_id"], "turn.started", payload)
        # Nothing from either battery may have landed.
        landed = self.store.list_events(self.run["run_id"])
        self.assertEqual([e for e in landed if e["type"] == "turn.started"], [])
        # Hash/tail-shaped payloads stay legal (§4.4 explicitly allows
        # hashes and suffix identifiers in the stream).
        eid, inserted = self.store.append_event(
            self.run["run_id"], "turn.started",
            {"credential_hash": "a" * 64, "token_hint": "xyz123", "note": "第 1 次尝试开始"},
        )
        self.assertTrue(inserted)
        self.assertGreater(eid, 0)

    def test_event_seq_unique_and_cursor_monotonic(self):
        ids = []
        for i in range(3):
            eid, inserted = self.store.append_event(self.run["run_id"], "message.delta", {"i": i})
            self.assertTrue(inserted)
            ids.append(eid)
        events = self.store.list_events(self.run["run_id"])
        self.assertEqual([e["seq"] for e in events], [1, 2, 3])
        self.assertEqual([e["event_id"] for e in events], sorted(ids))
        # Workspace cursor: strictly increasing, resumable after a point.
        tail = self.store.events_after(events[0]["event_id"])
        self.assertEqual([e["event_id"] for e in tail], ids[1:])

    def test_parentless_job_updated_dedupes(self):
        e1, ins1 = self.store.append_event(None, "job.updated", {"status": "running"},
                                           wid="cat_cloud", job_id="job_1", job_version="v3")
        e2, ins2 = self.store.append_event(None, "job.updated", {"status": "running"},
                                           wid="cat_cloud", job_id="job_1", job_version="v3")
        e3, ins3 = self.store.append_event(None, "job.updated", {"status": "passed"},
                                           wid="cat_cloud", job_id="job_1", job_version="v4")
        self.assertTrue(ins1)
        self.assertFalse(ins2)
        self.assertEqual(e1, e2)
        self.assertTrue(ins3)
        self.assertNotEqual(e1, e3)
        all_events = self.store.events_after(0)
        self.assertEqual(len([e for e in all_events if e["type"] == "job.updated"]), 2)


class WhitelistAndDeleteBoundaryTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)
        self.addCleanup(self.tmp.cleanup)
        self.ctx = _ctx(self.tmp.name)

    def _record(self, wid="m2_cat"):
        return pipeline.create_from_idea(self.ctx, "M2 白名单猫", wid)

    def test_conversation_run_id_round_trip(self):
        conv = pipeline.post(self.ctx, "conversation-create", {"title": "M2往返"})["conversation"]
        conv["messages"].append({
            "id": "cmsg_m2", "role": "user", "content": "带 run 关联的消息",
            "work_id": "", "skill_refs": [], "attachments": [],
            "at": schema.now_iso(), "run_id": "run_abc123", "client_request_id": "req_m2_1",
        })
        pipeline.save_conversation(self.ctx, conv)
        loaded = pipeline.load_conversation(self.ctx, conv["id"])
        again = pipeline.save_conversation(self.ctx, loaded)
        reloaded = pipeline.load_conversation(self.ctx, again["id"])
        msg = [m for m in reloaded["messages"] if m.get("content") == "带 run 关联的消息"][0]
        self.assertEqual(msg["run_id"], "run_abc123")
        self.assertEqual(msg["client_request_id"], "req_m2_1")

    def test_record_operation_receipt_round_trip(self):
        rec = self._record()
        rec["jobs"]["build"]["operation_id"] = "op_m2_1"
        rec["jobs"]["build"]["receipt"] = {"ok": True, "sha": "abc"}
        path = pipeline.wallpaper_file(self.ctx, rec["id"])
        pipeline.save_record(path, rec)
        loaded, _ = pipeline.load_record(self.ctx, rec["id"])
        self.assertEqual(loaded["jobs"]["build"]["operation_id"], "op_m2_1")
        self.assertEqual(loaded["jobs"]["build"]["receipt"], {"ok": True, "sha": "abc"})
        saved, _ = pipeline.save_record(path, loaded)
        reloaded, _ = pipeline.load_record(self.ctx, rec["id"])
        self.assertEqual(reloaded["jobs"]["build"]["operation_id"], "op_m2_1")
        self.assertEqual(saved["jobs"]["build"]["receipt"], {"ok": True, "sha": "abc"})

    def test_delete_conversation_cascades_runs_but_keeps_wallpaper(self):
        conv = pipeline.post(self.ctx, "conversation-create", {"title": "待删"})["conversation"]
        store = run_store.store_for(self.ctx)
        run, _ = store.accept_run(conversation_id=conv["id"], input_hash="h", client_request_id="k")
        store.append_event(run["run_id"], "turn.done", {"reply": "hi"})
        # Parent-less late event attributed to this run in its payload:
        # must be cleaned with the conversation; an unattributed one
        # (wallpaper-scoped, run deleted before it arrived) is retained
        # by design (§4.6/job_links note in delete_conversation_runs).
        store.append_event(None, "job.updated", {"run_id": run["run_id"], "status": "passed"},
                           wid="keep_cat", job_id="job_del_1", job_version="v1")
        store.append_event(None, "job.updated", {"status": "passed"},
                           wid="keep_cat", job_id="job_del_2", job_version="v1")
        rec = self._record("keep_cat")
        res = pipeline.post(self.ctx, "conversation-delete", {"conversation_id": conv["id"]})
        self.assertEqual(res["deleted"], conv["id"])
        self.assertIsNone(store.get_run(run["run_id"]))
        remaining = store.events_after(0)
        self.assertEqual([e["job_id"] for e in remaining], ["job_del_2"])
        # Wallpaper archive + its job references survive the cascade (§4.6).
        kept, _ = pipeline.load_record(self.ctx, "keep_cat")
        self.assertEqual(kept["id"], "keep_cat")
        self.assertIn("build", kept["jobs"])


class RegistrationTest(unittest.TestCase):
    def test_run_store_double_registered(self):
        self.assertIn("run_store", MODULES)
        # _load_module smoke: module loads through the server closure and
        # does not disturb the existing registration of a peer module.
        mod = _load_module("run_store")
        self.assertEqual(mod.SCHEMA_VERSION, run_store.SCHEMA_VERSION)
        self.assertIsNotNone(_load_module("agent_gateway"))


if __name__ == "__main__":
    unittest.main()
