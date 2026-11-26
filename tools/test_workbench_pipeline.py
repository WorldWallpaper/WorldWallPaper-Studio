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
        created = pipeline.post(self.ctx, "create", {
            "id": "cloud_kitten_test",
            "idea": "粉色云朵上跳跃的三花猫，支持重力视差 https://b23.tv/demo123",
        })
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
        created = pipeline.post(self.ctx, "create", {
            "id": "chat_cat",
            "idea": "窗台打盹的白猫",
        })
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


if __name__ == "__main__":
    unittest.main()
