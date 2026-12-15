import base64
import io
import json
import shutil
import tempfile
import unittest
from pathlib import Path
from workbench import projects
from unittest.mock import patch

from PIL import Image

import migrate_studio_v2
from workbench import delivery_checks, pipeline, schema, trends
from workbench.server import Conflict, Context


def sample_png_data_url(color=(64, 148, 112)) -> str:
    buf = io.BytesIO()
    im = Image.new("RGB", (360, 640), color)
    # Draw non-uniform center so check_frame passes too
    for y in range(200, 400):
        im.putpixel((180, y), (250, 240, 210))
    im.save(buf, format="PNG")
    return "data:image/png;base64," + base64.b64encode(buf.getvalue()).decode("ascii")


class WorkbenchPipelineV2Test(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)
        self.addCleanup(self.tmp.cleanup)
        self.root = projects.HUB
        self.data = Path(self.tmp.name)
        self.ctx = Context(self.root, self.data, demo=True)

    def test_one_time_migration_converts_legacy_topics_and_removes_old_dirs(self):
        legacy_topics = self.data / "topics"
        legacy_topics.mkdir(parents=True)
        (legacy_topics / "rain-cat.json").write_text(
            json.dumps({
                "id": "rain-cat",
                "version": 3,
                "plan": {
                    "title": "屋檐听雨猫",
                    "pitch": "雨天屋檐下打盹的小猫",
                    "planning": "竖屏屋檐居中偏下",
                    "desktop": "顶部留出时钟区",
                    "interaction": "轻触摇尾巴",
                    "timing": "待机慢呼吸",
                    "storyboard": "翻页屋檐横移",
                    "linkages": ["轻触小猫 → 抖落雨珠 → 回到打盹"],
                    "references": [],
                },
                "concepts": [],
                "events": [],
                "handoffs": [],
            }, ensure_ascii=False),
            encoding="utf-8",
        )
        res = migrate_studio_v2.migrate(self.root, self.data)
        self.assertEqual(res["migrated_topics"], 1)
        self.assertGreaterEqual(res["migrated_samples"], 5)
        self.assertFalse((self.data / "topics").exists())
        migrated = pipeline.get(self.ctx, "detail", {"id": "rain_cat"})
        self.assertEqual(migrated["title"], "屋檐听雨猫")
        self.assertEqual(migrated["stage"], "planning")

    def test_full_five_stage_lifecycle_and_conflict_guard(self):
        # 1. Create from idea with inline URL -> auto-populates structured attributes & plan
        created = pipeline.create_from_idea(self.ctx, "粉色云朵上跳跃的三花猫，支持重力视差 https://b23.tv/demo123", "cloud_kitten_test")
        self.assertEqual(created["stage"], "planning")
        self.assertIn("gyro", created["attributes"]["capabilities"])
        self.assertEqual(created["record"]["plan"]["references"][0]["url"], "https://b23.tv/demo123")

        # Save manual attribute & plan edits, verify stale token is rejected
        stale_token = created["token"]
        edited = pipeline.post(self.ctx, "save-plan", {
            "id": "cloud_kitten_test",
            "token": stale_token,
            "attributes": {
                "render_stack": "webgl_2d_sprite",
                "art_style": "手绘水彩插画",
                "category": "治愈萌宠",
                "interaction_mode": "icon_physics",
                "capabilities": ["time", "layout", "gyro"],
                "target_aspects": ["9:20", "9:16", "1:1", "16:9"],
                "mood": "温暖陪伴",
                "requires_action_image": False,
            },
            "plan": {
                "title": "云端三花猫",
                "subtitle": "踩在桌面图标上打盹的手绘水彩小猫",
                "composition": "竖屏主焦点置于 58% 高度，避开时钟与 Dock。",
                "motion": "待机 24fps 呼吸，跳跃 60fps。",
                "storyboard": "翻页云层视差平移。",
                "linkages": ["点击猫咪 → 伸懒腰翻滚 → 回到趴卧"],
            },
        })
        with self.assertRaises(Conflict):
            pipeline.post(self.ctx, "save-plan", {"id": "cloud_kitten_test", "token": stale_token, "plan": {"title": "旧覆盖"}})

        # 2. Approve plan -> enters Concept stage
        concept_stage = pipeline.post(self.ctx, "approve-plan", {"id": "cloud_kitten_test", "token": edited["token"]})
        self.assertEqual(concept_stage["stage"], "concept")

        # Cannot approve concept before uploading/generating main concept image
        with self.assertRaises(pipeline.PipelineError):
            pipeline.post(self.ctx, "approve-concept", {"id": "cloud_kitten_test", "token": concept_stage["token"]})

        with_art = pipeline.post(self.ctx, "upload-concept", {
            "id": "cloud_kitten_test",
            "token": concept_stage["token"],
            "role": "概念图",
            "content": sample_png_data_url(),
        })
        impl_stage = pipeline.post(self.ctx, "approve-concept", {"id": "cloud_kitten_test", "token": with_art["token"]})
        self.assertEqual(impl_stage["stage"], "implementation")

        # 3. Upload a real signed .wwp.webp package & mock objective check pass -> auto-advances to Tagging!
        sample_pkg = (self.root / "samples" / "cloud_cat.wwp.webp").read_bytes()
        pkg_b64 = base64.b64encode(sample_pkg).decode("ascii")
        uploaded_pkg = pipeline.post(self.ctx, "upload-package", {
            "id": "cloud_kitten_test",
            "token": impl_stage["token"],
            "content": pkg_b64,
        })
        self.assertTrue(uploaded_pkg["verified"])

        def fake_simulator(ctx, bundle, folder):
            sizes = ["360x800", "360x640", "600x600", "800x360"]
            for sz in sizes:
                w, h = map(int, sz.split("x"))
                im = Image.new("RGB", (w, h), (40, 80, 120))
                im.putpixel((w // 2, h // 2), (255, 220, 180))
                im.save(folder / f"{sz}.png")
            return {"sizes": sizes, "images": [f"{s}.png" for s in sizes], "device": "桌面 Chrome", "detail": "四比例实测通过"}

        with patch.object(delivery_checks, "simulator", side_effect=fake_simulator):
            tested = pipeline.post(self.ctx, "run-check", {"id": "cloud_kitten_test", "mode": "simulator", "retry": True})
        self.assertEqual(tested["stage"], "tagging")
        self.assertEqual(tested["checks"]["simulator"], "passed")

        # 4. Pre-marketing Catalog Sign-off -> confirms aspect ratios & structured tags -> Archived!
        archived = pipeline.post(self.ctx, "confirm-catalog", {
            "id": "cloud_kitten_test",
            "token": tested["token"],
            "catalog": {
                "supported_aspects": [
                    {"id": "9:20", "enabled": True},
                    {"id": "9:16", "enabled": True},
                    {"id": "1:1", "enabled": True},
                    {"id": "16:9", "enabled": False},
                ],
                "aspect_note": "主取景适配全面屏竖屏与折叠屏方屏。",
                "tags": {
                    "style": ["手绘水彩插画"],
                    "subject": ["治愈萌宠", "三花猫"],
                    "features": ["桌面图标碰撞", "陀螺仪视差"],
                    "mood": ["温暖陪伴"],
                },
            },
        })
        self.assertEqual(archived["stage"], "archived")
        self.assertEqual(archived["supported_aspects"], ["9:20", "9:16", "1:1"])
        self.assertIn("三花猫", archived["tags"])
        self.assertTrue((self.data / "checks" / archived["sha"] / "catalog.json").is_file())

    def test_pending_queue_blocks_approval_and_draft_survives(self):
        created = pipeline.create_from_idea(self.ctx, "窗边打盹的猫", "pending_cat")
        detail = pipeline.get(self.ctx, "detail", {"id": "pending_cat"})
        self.assertTrue(any(p["kind"] == "approve-plan" for p in detail["pending_interactions"]))
        iid = next(p["interactionId"] for p in detail["pending_interactions"] if p["kind"] == "approve-plan")
        self.assertIn("pending_cat", iid)
        # draft persists across reads
        pipeline.post(self.ctx, "interaction-draft", {"id": "pending_cat", "interactionId": iid, "selected": "approve", "note": "先别确认"})
        again = pipeline.get(self.ctx, "detail", {"id": "pending_cat"})
        self.assertEqual(again["record"]["interaction_drafts"][iid]["selected"], "approve")
        # queued message is stored, then approval is rejected while queue unhandled
        # inject a queue row
        rec, _ = pipeline.load_record(self.ctx, "pending_cat")
        from workbench.server import record_lock as _rl
        path = pipeline.wallpaper_file(self.ctx, "pending_cat")
        with _rl(path):
            rec["pending_queue"] = [{"id": "q_test1", "message": "把猫缩小一点", "work_id": "pending_cat", "skill_refs": [], "attachments": [], "at": schema.now_iso()}]
            pipeline.save_record(path, rec)
        tok = pipeline.get(self.ctx, "detail", {"id": "pending_cat"})["token"]
        with self.assertRaises(Conflict):
            pipeline.post(self.ctx, "approve-plan", {"id": "pending_cat", "token": tok})
        # remove queue, approval proceeds
        pipeline.post(self.ctx, "queue-remove", {"id": "pending_cat", "queue_id": "q_test1"})
        tok2 = pipeline.get(self.ctx, "detail", {"id": "pending_cat"})["token"]
        approved = pipeline.post(self.ctx, "approve-plan", {"id": "pending_cat", "token": tok2})
        self.assertEqual(approved["stage"], "concept")
        # conversation store: exploration message without work binding
        conv = pipeline.post(self.ctx, "conversation-create", {"title": "探索"})["conversation"]
        sent = pipeline.post(self.ctx, "conversation-send", {"conversation_id": conv["id"], "message": "先讨论三个方向"})["conversation"]
        self.assertEqual(sent["active_work_id"], "")
        self.assertEqual(sent["current_work_id"], "")
        # conversation-send is persistence-only now: one user message, no
        # assistant reply and no classification (LLM/tool routing lives in
        # agent_gateway). The old "append exploration reply" assertion is gone.
        self.assertEqual(len(sent["messages"]), 1)
        self.assertEqual(sent["messages"][-1]["role"], "user")
        listing = pipeline.get(self.ctx, "conversations", {})["items"]
        self.assertTrue(any(c["id"] == conv["id"] for c in listing))
        # skill refs validation: unknown skill rejected
        with self.assertRaises(pipeline.PipelineError):
            pipeline.post(self.ctx, "chat", {"id": "pending_cat", "message": "测试", "skillRefs": ["project/__nope__"]})

    def test_layered_workspace_conversation_model(self):
        ws = pipeline.current_workspace(self.ctx)
        self.assertTrue(ws["workspace_id"].startswith("ws_"))
        self.assertEqual(pipeline.get(self.ctx, "workspace", {})["workspace_id"], ws["workspace_id"])
        # creating without workspace_id inherits the current workspace (back-compat)
        conv = pipeline.post(self.ctx, "conversation-create", {"title": "分层测试"})["conversation"]
        self.assertEqual(conv["workspace_id"], ws["workspace_id"])
        self.assertEqual(conv["active_work_id"], "")
        self.assertEqual(conv["current_work_id"], "")
        # exploration message keeps workspace_id, stays workless
        sent = pipeline.post(self.ctx, "conversation-send", {"conversation_id": conv["id"], "message": "先讨论方向"})["conversation"]
        self.assertEqual(sent["workspace_id"], ws["workspace_id"])
        self.assertEqual(sent["current_work_id"], "")
        # explicit current-work pointer updates both fields, workspace unchanged
        created = pipeline.create_from_idea(self.ctx, "窗边打盹的猫", "layer_cat")
        wid = created["id"]
        bound = pipeline.post(self.ctx, "conversation-send", {"conversation_id": conv["id"], "message": "做一张猫", "work_id": wid})["conversation"]
        self.assertEqual(bound["workspace_id"], ws["workspace_id"])
        self.assertEqual(bound["current_work_id"], wid)
        self.assertEqual(bound["active_work_id"], wid)
        # switching pointer is allowed (worktree-like cwd change), workspace stable
        created2 = pipeline.create_from_idea(self.ctx, "海边小狗", "layer_dog")
        switched = pipeline.post(self.ctx, "conversation-bind", {"conversation_id": conv["id"], "current_work_id": created2["id"]})["conversation"]
        self.assertEqual(switched["workspace_id"], ws["workspace_id"])
        self.assertEqual(switched["current_work_id"], created2["id"])
        # summaries/views carry workspace_id
        detail = pipeline.get(self.ctx, "detail", {"id": wid})
        self.assertEqual(detail["workspace_id"], ws["workspace_id"])
        self.assertEqual(detail["workspace"]["workspace_id"], ws["workspace_id"])
        listing = pipeline.get(self.ctx, "conversations", {})
        self.assertEqual(listing["workspace"]["workspace_id"], ws["workspace_id"])
        row = next(c for c in listing["items"] if c["id"] == conv["id"])
        self.assertEqual(row["workspace_id"], ws["workspace_id"])
        # stale workspace_id is rejected on writes
        with self.assertRaises(pipeline.PipelineError):
            pipeline.post(self.ctx, "conversation-create", {"workspace_id": "ws_deadbeefdead"})

    def test_workless_send_is_persistence_only(self):
        conv = pipeline.post(self.ctx, "conversation-create", {"title": "无作品探索"})["conversation"]
        self.assertEqual(conv["current_work_id"], "")
        # conversation-send no longer classifies or auto-creates; creation is
        # the LLM's decision via agent-tools (see test_workbench_agent_tools).
        res = pipeline.post(self.ctx, "conversation-send", {"conversation_id": conv["id"], "message": "生成一只猫"})
        self.assertNotIn("intent", res)
        self.assertNotIn("created_work_id", res)
        saved = res["conversation"]
        self.assertEqual(saved["current_work_id"], "")
        self.assertEqual(saved["messages"][-1]["role"], "user")
        # No direct-create route exists.
        with self.assertRaises((pipeline.PipelineError, KeyError)):
            pipeline.post(self.ctx, "conversation-create-work", {"conversation_id": conv["id"], "idea": "生成一只猫"})
        with self.assertRaises((pipeline.PipelineError, KeyError)):
            pipeline.post(self.ctx, "create", {"idea": "生成一只猫"})
        bound_row = pipeline.post(self.ctx, "conversation-send", {"conversation_id": conv["id"], "message": "把猫缩小一点", "work_id": ""})
        self.assertNotIn("created_work_id", bound_row)

    def test_trend_adopt_creates_unified_pipeline_record(self):
        live_ctx = Context(self.root, self.data, demo=False)
        self.enterContext(patch("workbench.projects.STUDIO", self.data))
        trends.save(live_ctx, "settings", {**trends.DEFAULT, "sources": ["art"], "ai": "off"})
        sample = trends.item("art-99", "art", "浮空车站", "画师A", "https://example.com/station", "",
                             "2026-11-20", "https://example.com/chart", "累计 500 赞", "热榜", "cumulative", 500, "赞", 1)
        with patch.dict(trends.COLLECT, {"art": lambda n: [sample]}):
            trends.refresh(live_ctx)
        row = trends.get(live_ctx, "list", {})["items"][0]
        decision = trends.post(live_ctx, "adopt", {"id": row["id"], "revision": row["decision_revision"]})
        wid = decision["topic_id"]
        detail = pipeline.get(live_ctx, "detail", {"id": wid})
        self.assertEqual(detail["stage"], "planning")
        self.assertEqual(detail["record"]["origin"]["kind"], "trend")

    def test_multi_thread_chat_records_steps_and_diff_changes(self):
        created = pipeline.create_from_idea(self.ctx, "窗台打盹的白猫", "chat_cat")
        # Initial creation already logs the initial auto-planning thread
        self.assertEqual(len(created["record"]["threads"]), 1)
        self.assertEqual(created["record"]["threads"][0]["title"], "初始自动规划")

        # Start a new chat thread to modify plan & attributes
        chat_res = pipeline.post(self.ctx, "chat", {
            "id": "chat_cat",
            "scope": "planning",
            "message": "请帮我增加陀螺仪视差与 16:9 横屏适配，改成赛璐璐风格",
        })
        tid = chat_res["thread_id"]
        threads = chat_res["view"]["record"]["threads"]
        self.assertEqual(len(threads), 2)
        new_th = next(t for t in threads if t["id"] == tid)
        self.assertIn("增加陀螺仪视差", new_th["title"])
        self.assertEqual(len(new_th["messages"]), 2)
        asst_msg = new_th["messages"][1]
        self.assertEqual(asst_msg["status"], "done")
        self.assertGreaterEqual(len(asst_msg["steps"]), 2)
        labels = [c["label"] for c in asst_msg["changes"]]
        self.assertIn("艺术风格", labels)
        self.assertIn("情境联动", labels)

        # Rename thread tab
        renamed = pipeline.post(self.ctx, "rename-thread", {
            "id": "chat_cat",
            "thread_id": tid,
            "title": "赛璐璐与视差改版",
        })
        updated_th = next(t for t in renamed["record"]["threads"] if t["id"] == tid)
        self.assertEqual(updated_th["title"], "赛璐璐与视差改版")

    def test_choice_card_survives_conversation_and_thread_normalization(self):
        # Regression: _normalize_conversation / normalize_threads used to
        # rebuild messages field-by-field and drop question_request, so a
        # gateway-sanitized choice card vanished on save/load and the
        # frontend refresh-recovery could never restore it.
        card = {
            "question_id": "q_reg_card",
            "conversation_id": "",
            "turn_id": "cmsg_reg_a",
            "question": "这只猫想走哪个方向？",
            "options": [
                {"id": "heal_pet", "label": "治愈萌宠", "description": "软萌大眼"},
                {"id": "photo", "label": "写实摄影"},
            ],
            "allow_multiple": False,
            "allow_custom_input": True,
            "default_option_id": "heal_pet",
            "created_at": schema.now_iso(),
        }
        conv = pipeline.post(self.ctx, "conversation-create", {"title": "选卡归一化测试"})["conversation"]
        path = pipeline._conversation_file(self.ctx, conv["id"])
        raw = pipeline.load_conversation(self.ctx, conv["id"])
        raw["messages"] = [
            {"id": "cmsg_reg_u", "role": "user", "content": "生成一只猫", "work_id": "", "skill_refs": [], "attachments": [], "at": schema.now_iso()},
            {"id": "cmsg_reg_a", "role": "assistant", "content": "选一个方向吧", "work_id": "", "skill_refs": [], "attachments": [], "at": schema.now_iso(), "question_request": card},
        ]
        from workbench.server import record_lock as _rl
        with _rl(path):
            saved = pipeline.save_conversation(self.ctx, raw)
        self.assertEqual(saved["messages"][-1].get("question_request"), card)
        loaded = pipeline.load_conversation(self.ctx, conv["id"])
        self.assertEqual(loaded["messages"][-1].get("question_request"), card)
        listing = pipeline.get(self.ctx, "conversations", {})["items"]
        row = next(c for c in listing if c["id"] == conv["id"])
        self.assertEqual(row["messages"][-1].get("question_request"), card)

        # Work-thread source: normalize_threads must preserve it too, so the
        # timeline merge (view threads + conversation store) renders one card.
        created = pipeline.create_from_idea(self.ctx, "选卡线程猫", "card_thread_cat")
        rec, _ = pipeline.load_record(self.ctx, "card_thread_cat")
        self.assertTrue(rec["threads"])
        rec["threads"][0]["messages"].append({
            "id": "cmsg_reg_t", "role": "assistant", "status": "done",
            "content": "选一个方向吧", "steps": [], "changes": [], "images": [],
            "at": schema.now_iso(), "work_id": "card_thread_cat", "work_refs": [],
            "skill_refs": [], "attachments": [], "question_request": card,
        })
        normalized = schema.normalize_record(rec)
        self.assertEqual(normalized["threads"][0]["messages"][-1].get("question_request"), card)


    # --- unified-bugs regression tests (H1/H4/H6/H7/M1/M9/M10/M11/M12/M18/L1) ---
    def _inject_queue(self, wid, msg="把猫缩小一点", qid="q_reg1"):
        path = pipeline.wallpaper_file(self.ctx, wid)
        rec, _ = pipeline.load_record(self.ctx, wid)
        from workbench.server import record_lock as _rl
        with _rl(path):
            rec["pending_queue"] = [{"id": qid, "message": msg, "work_id": wid, "skill_refs": [], "attachments": [], "at": schema.now_iso()}]
            pipeline.save_record(path, rec)

    def test_h1_l1_resolve_interaction_queue_guard_and_no_revision_on_reject(self):
        created = pipeline.create_from_idea(self.ctx, "守卫测试猫", "guard_cat")
        detail = pipeline.get(self.ctx, "detail", {"id": "guard_cat"})
        iid = next(p["interactionId"] for p in detail["pending_interactions"] if p["kind"] == "approve-plan")
        self._inject_queue("guard_cat")
        tok = pipeline.get(self.ctx, "detail", {"id": "guard_cat"})["token"]
        with self.assertRaises(Conflict):
            pipeline.post(self.ctx, "resolve-interaction", {"id": "guard_cat", "token": tok, "interactionId": iid, "selected": "approve"})
        with self.assertRaises(Conflict):
            pipeline.post(self.ctx, "resolve-interaction", {"id": "guard_cat", "token": tok, "interactionId": iid, "selected": "revise", "note": "改小一点"})
        pipeline.post(self.ctx, "queue-remove", {"id": "guard_cat", "queue_id": "q_reg1"})
        # L1: rejected revise (empty note) consumes no revision.
        tok2 = pipeline.get(self.ctx, "detail", {"id": "guard_cat"})["token"]
        with self.assertRaises(pipeline.PipelineError):
            pipeline.post(self.ctx, "resolve-interaction", {"id": "guard_cat", "token": tok2, "interactionId": iid, "selected": "revise", "note": ""})
        tok3 = pipeline.get(self.ctx, "detail", {"id": "guard_cat"})["token"]
        self.assertEqual(tok2, tok3)

    def test_m1_cancel_turn_clears_queue(self):
        pipeline.create_from_idea(self.ctx, "取消测试猫", "cancel_cat")
        self._inject_queue("cancel_cat")
        out = pipeline.post(self.ctx, "cancel-turn", {"id": "cancel_cat"})
        self.assertEqual(out["record"]["pending_queue"], [])

    def test_m9_restore_concept_clears_catalog_confirmed(self):
        created = pipeline.create_from_idea(self.ctx, "恢复测试猫", "restore_cat")
        detail = pipeline.get(self.ctx, "detail", {"id": "restore_cat"})
        pipeline.post(self.ctx, "approve-plan", {"id": "restore_cat", "token": detail["token"]})
        detail = pipeline.get(self.ctx, "detail", {"id": "restore_cat"})
        up = pipeline.post(self.ctx, "upload-concept", {"id": "restore_cat", "token": detail["token"], "role": "概念图", "content": sample_png_data_url()})
        img = up["record"]["concepts"][-1]["image"]
        path = pipeline.wallpaper_file(self.ctx, "restore_cat")
        rec, _ = pipeline.load_record(self.ctx, "restore_cat")
        from workbench.server import record_lock as _rl
        with _rl(path):
            rec["stage"] = "tagging"
            rec["catalog"]["confirmed"] = True
            pipeline.save_record(path, rec)
        out = pipeline.post(self.ctx, "restore-concept", {"id": "restore_cat", "image": img})
        self.assertEqual(out["stage"], "concept")
        self.assertFalse(out["record"]["catalog"]["confirmed"])

    def test_m10_compact_archives_and_usage_drops(self):
        pipeline.create_from_idea(self.ctx, "压缩测试猫", "compact_cat")
        before = pipeline.get(self.ctx, "detail", {"id": "compact_cat"})["context_usage"]["used_chars"]
        self.assertGreater(before, 0)
        out = pipeline.post(self.ctx, "compact", {"id": "compact_cat"})
        threads = out["record"]["threads"]
        self.assertTrue(any(t.get("archived") for t in threads))
        # Usage now counts only the live summary thread (archived excluded);
        # it must be strictly less than the all-threads sum that includes the
        # archived history on top of the same summary.
        archived_chars = sum(
            len(m.get("content") or "") + sum(len(s.get("text") or "") for s in m.get("steps") or [])
            for t in threads if t.get("archived") for m in t.get("messages") or []
        )
        # Live usage excludes archived history: recomputing over all threads
        # with the same exclusion rule matches the reported usage, and the
        # archived bulk (the old total) is no longer counted live.
        total_live = pipeline.context_usage({"threads": threads})["used_chars"]
        self.assertEqual(out["context_usage"]["used_chars"], total_live)
        self.assertGreater(archived_chars, 0)
        self.assertEqual(total_live + archived_chars, before + total_live)

    def test_m11_drain_failure_keeps_queue(self):
        pipeline.create_from_idea(self.ctx, "排队失败猫", "drain_cat")
        self._inject_queue("drain_cat", msg="请调整规划：增加陀螺仪视差")
        with patch.object(pipeline, "start_draft_job", side_effect=RuntimeError("boom")):
            pipeline.drain_pending_queue(self.ctx, "drain_cat")
        rec, _ = pipeline.load_record(self.ctx, "drain_cat")
        self.assertEqual(len(rec["pending_queue"]), 1)
        # success path drains
        pipeline.drain_pending_queue(self.ctx, "drain_cat")
        rec2, _ = pipeline.load_record(self.ctx, "drain_cat")
        self.assertEqual(len(rec2["pending_queue"]), 0)

    def test_m12_queue_cap_50_not_10(self):
        pipeline.create_from_idea(self.ctx, "队列上限猫", "queue50_cat")
        path = pipeline.wallpaper_file(self.ctx, "queue50_cat")
        rec, _ = pipeline.load_record(self.ctx, "queue50_cat")
        from workbench.server import record_lock as _rl
        with _rl(path):
            rec["pending_queue"] = [
                {"id": f"q_{i}", "message": f"意见{i}", "work_id": "queue50_cat", "skill_refs": [], "attachments": [], "at": schema.now_iso()}
                for i in range(15)
            ]
            pipeline.save_record(path, rec)
        rec2, _ = pipeline.load_record(self.ctx, "queue50_cat")
        self.assertEqual(len(rec2["pending_queue"]), 15)

    def test_h7_digest_ignores_reference_role(self):
        attrs = schema.normalize_attributes({})
        plan_a = schema.normalize_plan("digest_cat", {"title": "T", "references": [{"kind": "visual", "url": "https://example.com/a", "title": "A", "borrow": "B", "image": ""}]})
        d_old = schema.compute_plan_digest(attrs, plan_a)
        plan_b = schema.normalize_plan("digest_cat", {"title": "T", "references": [{"kind": "visual", "url": "https://example.com/a", "title": "A", "borrow": "B", "image": "", "role": "composition"}]})
        self.assertEqual(d_old, schema.compute_plan_digest(attrs, plan_b))
        self.assertEqual(plan_a["references"][0]["role"], "style")

    def test_h4_attachment_contract(self):
        big = "data:image/png;base64," + ("A" * 20000)
        with self.assertRaises(ValueError):
            schema.normalize_attachments([{"name": "big.png", "kind": "image", "url": "", "content": big}])
        ok = schema.normalize_attachments([{"name": "t.txt", "kind": "text", "url": "", "content": "短文本"}])
        self.assertEqual(ok[0]["content"], "短文本")
        from workbench import agent_gateway
        refs = agent_gateway._attachment_refs([{"name": "t.txt", "kind": "text", "url": "", "content": "x" * 5000}])
        self.assertNotIn("content", refs[0])
        self.assertIn("content_preview", refs[0])

    def test_m18_workspace_persisted_and_legacy_rebind(self):
        ws1 = pipeline.current_workspace(self.ctx)["workspace_id"]
        ws2 = pipeline.current_workspace(self.ctx)["workspace_id"]
        self.assertEqual(ws1, ws2)
        self.assertTrue((self.data / ".workspace.json").is_file())
        conv = pipeline.post(self.ctx, "conversation-create", {"title": "迁移测试"})["conversation"]
        # simulate a legacy conversation stamped with a pre-move path-derived id
        path = pipeline._conversation_file(self.ctx, conv["id"])
        raw = json.loads(path.read_text(encoding="utf-8"))
        raw["workspace_id"] = "ws_legacy0000"
        path.write_text(json.dumps(raw, ensure_ascii=False), encoding="utf-8")
        loaded = pipeline.load_conversation(self.ctx, conv["id"])
        self.assertEqual(loaded["workspace_id"], ws1)
        items = pipeline.get(self.ctx, "conversations", {})["items"]
        self.assertTrue(any(c["id"] == conv["id"] for c in items))

    def test_m5_gateway_turn_dedupe_and_rollback(self):
        from workbench import agent_gateway
        conv = pipeline.post(self.ctx, "conversation-create", {"title": "幂等测试"})["conversation"]
        agent_gateway._save_turn(self.ctx, conv["id"], "你好世界", "", [], [])
        agent_gateway._save_turn(self.ctx, conv["id"], "你好世界", "", [], [])
        loaded = pipeline.load_conversation(self.ctx, conv["id"])
        self.assertEqual(len([m for m in loaded["messages"] if m["role"] == "user"]), 1)
        agent_gateway._remove_last_user_turn(self.ctx, conv["id"], "你好世界")
        loaded2 = pipeline.load_conversation(self.ctx, conv["id"])
        self.assertEqual(len(loaded2["messages"]), 0)

    def test_h6_pidfile_verify(self):
        import subprocess as _sp
        from workbench import agent_gateway
        proc = _sp.Popen(["sleep", "30"])
        try:
            self.assertFalse(agent_gateway._pid_looks_like_sidecar(proc.pid))
            agent_gateway._SIDECAR_PID_FILE.write_text(f"{proc.pid}\n")
            self.assertFalse(agent_gateway._kill_pidfile_sidecar())
            self.assertIsNone(proc.poll())
        finally:
            proc.kill()
            proc.wait()


    # --- delta batch-2 regression tests (D-H1/D-H2/D-H3/D-L1) ---
    def test_d_h2_skill_snapshot_budget_and_no_state_loss(self):
        snap = pipeline.skill_snapshot(self.ctx, [], budget=6000)
        self.assertEqual(snap, "")
        try:
            refs = pipeline.available_skills(self.ctx)
        except Exception:
            refs = []
        ids = [r["id"] for r in refs if r.get("available", True)][:2]
        if ids:
            text = pipeline.skill_snapshot(self.ctx, ids, budget=6000)
            self.assertLessEqual(len(text), 6000 + 80)
            if len(text) >= 6000:
                self.assertIn("已截断", text)
        pipeline.create_from_idea(self.ctx, "技能截断猫", "skill_cat")
        if ids:
            res = pipeline.post(self.ctx, "chat", {"id": "skill_cat", "message": "请按技能调整", "skillRefs": ids, "scope": "planning"})
            self.assertIn("thread_id", res)

    def test_d_h3_draft_worker_preserves_manual_edit(self):
        pipeline.create_from_idea(self.ctx, "乐观锁猫", "optim_cat")
        rec, _ = pipeline.load_record(self.ctx, "optim_cat")
        base_version = rec["version"]
        detail = pipeline.get(self.ctx, "detail", {"id": "optim_cat"})
        pipeline.post(self.ctx, "save-plan", {"id": "optim_cat", "token": detail["token"], "plan": {"title": "手动标题"}})
        rec2, _ = pipeline.load_record(self.ctx, "optim_cat")
        self.assertNotEqual(rec2["version"], base_version)
        self.assertEqual(rec2["plan"]["title"], "手动标题")

    def test_d_l1_queue_edit_empty_rejected(self):
        pipeline.create_from_idea(self.ctx, "编辑空猫", "qedit_cat")
        self._inject_queue("qedit_cat", msg="原意见", qid="q_edit1")
        with self.assertRaises(pipeline.PipelineError):
            pipeline.post(self.ctx, "queue-edit", {"id": "qedit_cat", "queue_id": "q_edit1", "message": ""})
        rec, _ = pipeline.load_record(self.ctx, "qedit_cat")
        self.assertEqual(rec["pending_queue"][0]["message"], "原意见")

    def test_demo_advance_requires_fresh_passed_report(self):
        # Regression (DeepSeek review): demo advance must not trust a
        # pre-seeded passed report written before this delivery existed;
        # it must advance once a fresh passed report lands after upload.
        import base64 as _b64
        import os as _os
        import time as _time
        from unittest.mock import patch as _patch
        from workbench import delivery_checks as _dc
        wid = "demo_advance_cat"
        created = pipeline.create_from_idea(self.ctx, "推进守卫测试猫", wid)
        detail = pipeline.get(self.ctx, "detail", {"id": wid})
        pipeline.post(self.ctx, "approve-plan", {"id": wid, "token": detail["token"]})
        detail = pipeline.get(self.ctx, "detail", {"id": wid})
        pipeline.post(self.ctx, "upload-concept", {"id": wid, "token": detail["token"], "role": "概念图", "content": sample_png_data_url()})
        detail = pipeline.get(self.ctx, "detail", {"id": wid})
        pipeline.post(self.ctx, "approve-concept", {"id": wid, "token": detail["token"]})
        sample_pkg = (self.root / "samples" / "cloud_cat.wwp.webp").read_bytes()
        detail = pipeline.get(self.ctx, "detail", {"id": wid})
        impl = pipeline.post(self.ctx, "upload-package", {
            "id": wid, "token": detail["token"], "content": _b64.b64encode(sample_pkg).decode("ascii"),
        })
        self.assertEqual(impl["stage"], "implementation")
        sha = impl["delivery"]["sha"] if "delivery" in impl else None
        rec, _ = pipeline.load_record(self.ctx, wid)
        sha = rec["delivery"]["sha"]
        # (1) no report at all -> stays implementation
        self.assertEqual(pipeline.build_view(self.ctx, wid)["record"]["stage"], "implementation")
        # (2) stale passed report (mtime before delivery) -> still implementation
        rep_dir = self.data / "checks" / sha / "simulator"
        rep_dir.mkdir(parents=True, exist_ok=True)
        deliv_path = self.data / rec["delivery"]["path"]
        stale = deliv_path.stat().st_mtime - 10
        (rep_dir / "result.json").write_text(json.dumps(
            {"sha": sha, "mode": "simulator", "status": "passed", "run": "stale", "at": stale},
            ensure_ascii=False), encoding="utf-8")
        _os.utime(rep_dir / "result.json", (stale, stale))
        self.assertEqual(pipeline.build_view(self.ctx, wid)["record"]["stage"], "implementation")
        # (3) fresh passed report (mtime after delivery) -> tagging
        fresh_t = deliv_path.stat().st_mtime + 5
        (rep_dir / "result.json").write_text(json.dumps(
            {"sha": sha, "mode": "simulator", "status": "passed", "run": "fresh", "at": fresh_t},
            ensure_ascii=False), encoding="utf-8")
        _os.utime(rep_dir / "result.json", (fresh_t, fresh_t))
        self.assertEqual(pipeline.build_view(self.ctx, wid)["record"]["stage"], "tagging")

    def test_d_h1_drain_after_task_finish(self):
        pipeline.create_from_idea(self.ctx, "排空接线猫", "drain2_cat")
        self._inject_queue("drain2_cat", msg="请调整规划：增加昼夜光影", qid="q_drain2")
        pipeline.drain_pending_queue(self.ctx, "drain2_cat")
        rec, _ = pipeline.load_record(self.ctx, "drain2_cat")
        self.assertEqual(rec["pending_queue"], [])

    def test_h01_image_service_response_never_leaks_key_or_base(self):
        # H-01 regression: build_view/list responses must carry only the
        # public projection {enabled,reason,model,host,provider} — never the
        # raw image_config() with "key"/"base" (demo ctx still reads env).
        fake_key = "sk-fake-h01-probe-key"
        pipeline.create_from_idea(self.ctx, "泄漏探针猫", "leak_probe_cat")
        with patch.dict("os.environ", {
            "WWP_IMAGE_API_KEY": fake_key,
            "WWP_IMAGE_BASE_URL": "https://images.example.test/v1",
            "WWP_IMAGE_MODEL": "gpt-image-2",
        }):
            for resp in (
                pipeline.get(self.ctx, "list", {}),
                pipeline.build_view(self.ctx, "leak_probe_cat"),
            ):
                svc = resp["image_service"]
                self.assertEqual(set(svc), {"enabled", "reason", "model", "host", "provider"})
                self.assertNotIn("key", svc)
                self.assertNotIn("base", svc)
                self.assertNotIn(fake_key, json.dumps(resp))


if __name__ == "__main__":
    unittest.main()
