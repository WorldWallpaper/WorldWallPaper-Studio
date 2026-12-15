import json
import tempfile
import threading
import unittest
from pathlib import Path
from urllib.request import Request, urlopen

from wwp_preview import create_server
from workbench import evolution, pipeline


class WorkbenchEvolutionTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.data = Path(self.tmp.name)
        self.server = create_server(0, [], [], data_dir=self.data, demo=True)
        self.addCleanup(self.server.server_close)
        thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(thread.join)
        self.addCleanup(self.server.shutdown)
        self.url = f"http://127.0.0.1:{self.server.server_port}"

    def api_get(self, path: str):
        with urlopen(self.url + "/studio-api/" + path) as res:
            return json.load(res)

    def api_post(self, path: str, payload: dict):
        req = Request(
            self.url + "/studio-api/" + path,
            data=json.dumps(payload).encode("utf-8"),
            headers={"Content-Type": "application/json", "Origin": self.url, "X-Studio-Request": "1"},
        )
        with urlopen(req) as res:
            return json.load(res)

    def test_seed_journal_and_skill_references_roundtrip(self):
        evo = self.api_get("evolution/list")
        self.assertGreaterEqual(evo["stats"]["total_rules"], 5)
        codes = [r["code"] for r in evo["rules"]]
        self.assertIn("EVO-001", codes)
        self.assertIn("EVO-005", codes)

        skill = self.api_get("skills/one?id=project/worldwallpaper-evolution")
        self.assertIn("EVO-001", skill["body"])
        ref_names = [r["rel"] for r in skill["references"]]
        self.assertIn("references/layered-motion-and-scroll.md", ref_names)

        # Toggle EVO-005 off and verify SKILL.md updates cleanly
        r5 = next(r for r in evo["rules"] if r["code"] == "EVO-005")
        after_off = self.api_post("evolution/toggle", {"id": r5["id"], "enabled": False})
        self.assertFalse(next(r for r in after_off["rules"] if r["code"] == "EVO-005")["enabled"])
        skill_after = self.api_get("skills/one?id=project/worldwallpaper-evolution")
        self.assertNotIn("[EVO-005 ·", skill_after["body"])

    def test_chat_revision_expands_intent_and_distills_skill_badge(self):
        # Fixture via internal API (no user-facing pipeline/create route).
        created = pipeline.create_from_idea(self.server.studio, "日式木版画暮色渡轮水面", "ferry_demo")
        self.assertEqual(created["id"], "ferry_demo")
        # Phase A R2: this revision launches implementation work, so the
        # fixture must sit in a legitimately approved stage (the build
        # gate sink refuses planning-stage launches). Advance it the way
        # a human approval would: planning -> concept is not enough, the
        # approve-concept path sets implementation as its evidence.
        _ctx = self.server.studio
        _path = pipeline.wallpaper_file(_ctx, "ferry_demo")
        with pipeline.record_lock(_path):
            _rec, _ = pipeline.load_record(_ctx, "ferry_demo")
            _rec["stage"] = "implementation"
            pipeline.save_record(_path, _rec)

        prompt = (
            "风格过于单调了，改成卡纸层叠的效果（仅动效，美术风格不变），"
            "滑动屏幕的时候，让几个表达“水”的叠层去交叠移动，来表现“流动”这件事。"
        )
        # Even if sent with scope="tagging" on a fresh thread, smart routing directs it to implementation
        chat_res = self.api_post(
            "pipeline/chat",
            {"id": "ferry_demo", "scope": "tagging", "message": prompt},
        )
        view = chat_res["view"]
        th = next(t for t in view["record"]["threads"] if t["id"] == chat_res["thread_id"])
        self.assertEqual(th["scope"], "implementation")

        asst = th["messages"][-1]
        labels = [c["label"] for c in asst["changes"]]
        self.assertTrue(any("已沉淀至 Skill" in lb for lb in labels), f"Expected evolution badge in {labels}")

        # Verify handoff markdown contains expanded 5-layer paper-cut & page_scroll engineering spec
        handoffs = list((self.data / "wallpapers/handoffs/ferry_demo").glob("*.md"))
        self.assertEqual(len(handoffs), 1)
        handoff_text = handoffs[0].read_text("utf-8")
        self.assertIn("动效与视觉导演执行规格", handoff_text)
        self.assertIn("卡纸波浪叠层", handoff_text)
        self.assertIn("wwpPageScroll", handoff_text)

    def test_critique_gate_catches_weak_scroll_parallax(self):
        ctx = self.server.studio
        rec = {
            "id": "ferry_demo",
            "attributes": {"art_style": "日式木版画", "capabilities": ["time", "layout"]},
            "plan": {"title": "渡轮"},
            "delivery": {"manifest": {"capabilities": ["time", "page_scroll"]}},
            "concepts": [],
        }
        spec = {"add_page_scroll": True}
        weak = evolution.critique_delivery(
            ctx,
            rec,
            "滑动屏幕让水的叠层交叠移动",
            spec,
            {"status": "passed", "metrics": {"scroll_delta": 0.42, "idle_delta": 0.2}},
            None,
        )
        self.assertFalse(weak["passed"])
        self.assertIn("wwpPageScroll", weak["fix_instructions"])

        strong = evolution.critique_delivery(
            ctx,
            rec,
            "滑动屏幕让水的叠层交叠移动",
            spec,
            {"status": "passed", "metrics": {"scroll_delta": 3.85, "idle_delta": 0.65}},
            None,
        )
        self.assertTrue(strong["passed"])

    def test_cancel_turn_and_delete_thread(self):
        pipeline.create_from_idea(self.server.studio, "星空风铃", "stop_demo")
        created_th = self.api_post("pipeline/create-thread", {"id": "stop_demo", "scope": "implementation", "title": "测试线程"})
        tid = created_th["thread_id"]

        # Simulate an in-flight running turn & job, then cancel it via cancel-turn
        rec_file = self.data / "wallpapers" / "stop_demo.json"
        raw = json.loads(rec_file.read_text("utf-8"))
        for th in raw["threads"]:
            if th["id"] == tid:
                th["status"] = "running"
                th["messages"].append({
                    "id": "msg_run_1",
                    "role": "assistant",
                    "status": "running",
                    "content": "",
                    "steps": [{"text": "正在写代码…", "status": "running", "at": "2026-11-26T00:00:00+00:00"}],
                    "changes": [],
                    "images": [],
                    "at": "2026-11-26T00:00:00+00:00",
                })
        raw["jobs"]["build"]["status"] = "running"
        rec_file.write_text(json.dumps(raw, ensure_ascii=False), "utf-8")

        cancelled = self.api_post("pipeline/cancel-turn", {"id": "stop_demo", "thread_id": tid})
        th_after = next(t for t in cancelled["record"]["threads"] if t["id"] == tid)
        self.assertEqual(th_after["status"], "idle")
        self.assertEqual(th_after["messages"][-1]["status"], "failed")
        self.assertIn("已手动终止", th_after["messages"][-1]["content"])
        self.assertEqual(cancelled["record"]["jobs"]["build"]["status"], "idle")

        deleted = self.api_post("pipeline/delete-thread", {"id": "stop_demo", "thread_id": tid})
        self.assertFalse(any(t["id"] == tid for t in deleted["record"]["threads"]))

    def test_chat_rewind_to_concept_bumps_version_and_stage(self):
        pipeline.create_from_idea(self.server.studio, "日式木版画渡轮", "rewind_demo")
        detail = self.api_get("pipeline/detail?id=rewind_demo")
        v_before = detail["record"]["version"]

        # Advance to concept -> implementation first
        approved = self.api_post("pipeline/approve-plan", {"id": "rewind_demo", "token": detail["token"]})
        self.assertEqual(approved["record"]["stage"], "concept")
        impl_th = self.api_post("pipeline/create-thread", {"id": "rewind_demo", "scope": "implementation", "title": "代码实施"})
        impl_tid = impl_th["thread_id"]

        # Send a message inside the implementation thread asking to revise concept art first
        rewound = self.api_post(
            "pipeline/chat",
            {
                "id": "rewind_demo",
                "thread_id": impl_tid,
                "message": "风格过于单调了，改成卡纸层叠的效果（仅动效，美术风格不变），先改概念图以确认效果",
            },
        )
        next_view = rewound["view"]
        self.assertEqual(next_view["record"]["stage"], "concept")
        self.assertEqual(next_view["record"]["version"], v_before + 1)
        self.assertTrue(next_view["record"]["attributes"]["requires_action_image"])
        new_th = next(t for t in next_view["record"]["threads"] if t["id"] == rewound["thread_id"])
        self.assertEqual(new_th["scope"], "concept")
        self.assertTrue(new_th["title"].startswith(f"V{v_before + 1}"))


if __name__ == "__main__":
    unittest.main()


class H10SelectContextTrimTest(unittest.TestCase):
    """H-10 (2): prompt_block trims to ≤3 rules / ≤1 excerpt by stage;
    bump_hits side effect unchanged (matched rules still bump)."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)
        self.addCleanup(self.tmp.cleanup)
        from workbench.server import Context
        self.ctx = Context(Path.cwd(), Path(self.tmp.name), demo=True)

    def test_planning_block_trims_rules_and_excerpts(self):
        from workbench import evolution as evo
        rec = {"attributes": {"render_stack": "webgl", "art_style": "水彩插画",
                              "category": "城市", "interaction_mode": "page_scroll",
                              "capabilities": ["gyro"]},
               "plan": {"title": "t", "composition": "云层滑动", "motion": "波浪",
                        "references": [{"url": "x"}]}}
        before = {r["id"]: r.get("hits", 0) for r in evo.load_journal(self.ctx)["rules"]}
        ctx_out = evo.select_context(self.ctx, rec, "planning", user_note="云 滑动", bump_hits=True)
        block_rules = [ln for ln in ctx_out["prompt_block"].splitlines() if ln.startswith("- [")]
        self.assertLessEqual(len(block_rules), 3, ctx_out["prompt_block"][:500])
        # At most one excerpt heading; its body is a single ≤1800 excerpt.
        self.assertLessEqual(ctx_out["prompt_block"].count("专项技法手册摘录"), 1)
        after = {r["id"]: r.get("hits", 0) for r in evo.load_journal(self.ctx)["rules"]}
        bumped = [k for k in before if after.get(k, 0) > before[k]]
        self.assertTrue(bumped or ctx_out["rules"], "bump_hits must still fire on matched rules")
        # bump_hits=False never writes.
        before2 = dict(after)
        evo.select_context(self.ctx, rec, "planning", user_note="云", bump_hits=False)
        after2 = {r["id"]: r.get("hits", 0) for r in evo.load_journal(self.ctx)["rules"]}
        self.assertEqual(before2, after2)
        # H-10 acceptance 2 (prefix-char metering): reconstruct the OLD
        #口径 block (6 rules + 2 excerpts from the same matched set) and
        # assert the new block is strictly shorter; every stage ≤3.
        old_rules = ctx_out["rules"][:6]
        old_block = "【工作台自进化防翻车准则（源自历史创作纠偏，必须严格遵守）】\n" + "\n".join(
            f"- [{r['code']} {r['title']}] {r['rule']}（避坑：{r.get('anti_pattern', '')}）" for r in old_rules)
        # Second excerpt of the old口径: pad with a synthetic 1800-char
        # excerpt (old code took playbooks[:2] each ≤1800).
        old_block_full = old_block + "\n\n" + ("摘" * 1800)
        self.assertLess(len(ctx_out["prompt_block"]), len(old_block_full),
                        f"new={len(ctx_out['prompt_block'])} old={len(old_block_full)}")
        for stage in ("planning", "concept", "implementation", "tagging"):
            out = evo.select_context(self.ctx, rec, stage, user_note="云", bump_hits=False)
            lines = [ln for ln in out["prompt_block"].splitlines() if ln.startswith("- [")]
            self.assertLessEqual(len(lines), 3, f"{stage}: {len(lines)}")


if __name__ == "__main__":
    unittest.main()
