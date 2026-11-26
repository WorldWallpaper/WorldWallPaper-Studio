"""One-time migration from legacy studio/{topics,operations} to unified v2 studio/wallpapers/."""
from __future__ import annotations

import hashlib
import json
import shutil
import sys
from pathlib import Path
from workbench import projects

TOOLS_DIR = Path(__file__).resolve().parent
if str(TOOLS_DIR) not in sys.path:
    sys.path.insert(0, str(TOOLS_DIR))

import wwp_pack
import wwp_preview
from workbench import schema
from workbench.server import atomic_write


SAMPLE_PROFILES = {
    "cloud_cat": {"art_style": "手绘水彩插画", "category": "治愈萌宠", "render_stack": "webgl_2d_sprite", "interaction_mode": "icon_physics", "mood": "温暖陪伴"},
    "paper_town": {"art_style": "立体书剪纸", "category": "城市与铁道", "render_stack": "webgl_2d_sprite", "interaction_mode": "page_scroll", "mood": "温暖陪伴"},
    "study_room": {"art_style": "手绘水彩插画", "category": "书房与陪伴", "render_stack": "webgl_2d_sprite", "interaction_mode": "tap_and_inspect", "mood": "安静治愈"},
    "clockwork_aria": {"art_style": "机械音乐工坊", "category": "机械与音乐", "render_stack": "webgl_three", "interaction_mode": "tap_and_inspect", "mood": "幽微沉浸"},
    "bottle_tides": {"art_style": "手绘水彩插画", "category": "自然与节气", "render_stack": "webgl_shader_2d", "interaction_mode": "tap_and_inspect", "mood": "清透呼吸"},
    "cloudstep_tramway": {"art_style": "赛璐璐 3D 动漫", "category": "城市与铁道", "render_stack": "webgl_three", "interaction_mode": "step_view", "mood": "清透呼吸"},
    "dragon_keep": {"art_style": "微缩体素像素", "category": "奇幻微缩建筑", "render_stack": "webgl_splat", "interaction_mode": "tap_and_inspect", "mood": "奇幻恢弘"},
    "gacha_machine": {"art_style": "治愈扁平插画", "category": "潮玩与互动", "render_stack": "webgl_2d_sprite", "interaction_mode": "tap_and_inspect", "mood": "轻快灵动"},
    "starry_night": {"art_style": "手绘水彩插画", "category": "自然与节气", "render_stack": "webgl_shader_2d", "interaction_mode": "page_scroll", "mood": "幽微沉浸"},
    "star_signal_night": {"art_style": "暗场发光粒子", "category": "自然与节气", "render_stack": "star_signal_2d5", "interaction_mode": "tap_and_inspect", "mood": "幽微沉浸"},
    "context_lab": {"art_style": "暗场发光粒子", "category": "潮玩与互动", "render_stack": "webgl_shader_2d", "interaction_mode": "tap_and_inspect", "mood": "轻快灵动"},
}


def read_checks(studio_dir: Path, sha: str) -> dict:
    if not sha:
        return {}
    out = {}
    for mode in ("simulator", "device"):
        p = studio_dir / "checks" / sha / mode / "result.json"
        if p.is_file():
            try:
                out[mode] = json.loads(p.read_text("utf-8"))
            except (OSError, ValueError):
                pass
    return out


def inspect_bundle(path: Path) -> dict:
    raw = path.read_bytes()
    sha = hashlib.sha256(raw).hexdigest()
    try:
        meta, entries = wwp_pack.read_wwpk(path, keys=wwp_preview.runtime_keys())
        manifest = json.loads(entries["manifest.json"])
        wwp_pack.validate_manifest(manifest)
        return {
            "sha": sha,
            "path": path.as_posix(),
            "size_bytes": len(raw),
            "verified": meta.version == wwp_pack.WWPK_VERSION,
            "manifest": manifest,
        }
    except Exception:
        return {"sha": sha, "path": path.as_posix(), "size_bytes": len(raw), "verified": False, "manifest": {}}


def move_asset_path(studio_dir: Path, old_tid: str, new_wid: str, ref_path: str) -> str:
    if not ref_path:
        return ""
    prefix = f"topics/assets/{old_tid}/"
    if ref_path.startswith(prefix):
        filename = ref_path[len(prefix):]
        src = studio_dir / ref_path
        dst_rel = f"wallpapers/assets/{new_wid}/{filename}"
        dst = studio_dir / dst_rel
        if src.is_file() and not dst.is_file():
            dst.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(src, dst)
        return dst_rel
    return ref_path


def migrate(root: Path, studio_dir: Path | None = None) -> dict:
    root = root.resolve()
    studio_dir = (studio_dir or (root / "studio")).resolve()
    wallpapers_dir = studio_dir / "wallpapers"
    wallpapers_dir.mkdir(parents=True, exist_ok=True)

    id_map: dict[str, str] = {}
    migrated_topics = 0
    migrated_samples = 0

    topics_dir = studio_dir / "topics"
    if topics_dir.is_dir():
        for topic_file in sorted(topics_dir.glob("*.json")):
            old = json.loads(topic_file.read_text("utf-8-sig"))
            old_id = old["id"]
            wid = schema.make_slug(old.get("product_id") or old_id)
            id_map[old_id] = wid

            # Copy all local assets for this topic
            old_asset_dir = topics_dir / "assets" / old_id
            if old_asset_dir.is_dir():
                dst_asset_dir = wallpapers_dir / "assets" / wid
                dst_asset_dir.mkdir(parents=True, exist_ok=True)
                for f in old_asset_dir.iterdir():
                    if f.is_file():
                        shutil.copy2(f, dst_asset_dir / f.name)

            # Update reference-frames cache folder and asset paths
            old_rf_dir = studio_dir / "reference-frames" / old_id
            new_rf_dir = studio_dir / "reference-frames" / wid
            if old_rf_dir.is_dir():
                new_rf_dir.mkdir(parents=True, exist_ok=True)
                for rf_file in old_rf_dir.glob("*.json"):
                    info = json.loads(rf_file.read_text("utf-8"))
                    for frame in info.get("frames", []):
                        frame["image"] = move_asset_path(studio_dir, old_id, wid, frame.get("image", ""))
                    if info.get("motion", {}).get("video"):
                        info["motion"]["video"] = move_asset_path(studio_dir, old_id, wid, info["motion"]["video"])
                    atomic_write(new_rf_dir / rf_file.name, json.dumps(info, ensure_ascii=False, indent=2).encode("utf-8"))
                if old_rf_dir.resolve() != new_rf_dir.resolve():
                    shutil.rmtree(old_rf_dir, ignore_errors=True)

            lp = old.get("plan", {})
            refs = []
            for r in lp.get("visual_references", []):
                refs.append({
                    "kind": "visual",
                    "url": r.get("url", ""),
                    "title": r.get("title", ""),
                    "borrow": r.get("borrow", ""),
                    "image": move_asset_path(studio_dir, old_id, wid, r.get("image", "")),
                })
            for r in lp.get("references", []):
                entry = {
                    "kind": "inspiration",
                    "url": r.get("url", ""),
                    "title": r.get("title", ""),
                    "borrow": r.get("borrow", ""),
                    "image": move_asset_path(studio_dir, old_id, wid, r.get("image", "")),
                }
                if r.get("credit"):
                    entry["credit"] = r["credit"]
                refs.append(entry)

            composition_parts = [lp.get("planning", ""), lp.get("desktop", ""), lp.get("aspect_plan", "")]
            composition = "\n\n".join(p.strip() for p in composition_parts if p and p.strip())
            motion_parts = [lp.get("interaction", ""), lp.get("timing", ""), lp.get("context_plan", "")]
            motion = "\n\n".join(p.strip() for p in motion_parts if p and p.strip())
            story_parts = [lp.get("storyboard", ""), lp.get("render_route", ""), lp.get("constraints", "")]
            storyboard = "\n\n".join(p.strip() for p in story_parts if p and p.strip())

            caps = []
            ctx_text = (lp.get("context_plan", "") + " " + lp.get("interaction", "") + " " + lp.get("timing", "")).lower()
            for k, kw in (("time", "昼夜"), ("time", "日期"), ("media", "音"), ("weather", "天气"), ("alert", "预警"), ("layout", "layout"), ("layout", "图标"), ("gyro", "倾角"), ("gyro", "gyro")):
                if kw in ctx_text and k not in caps:
                    caps.append(k)
            if not caps:
                caps = ["time", "layout"]

            interaction_mode = "tap_and_inspect"
            if "wwppagescroll" in ctx_text or "page_scroll" in ctx_text:
                interaction_mode = "page_scroll"
            elif "wwpstepview" in ctx_text and "隐藏" not in ctx_text:
                interaction_mode = "step_view"

            target_aspects = ["9:20", "9:16", "1:1"]
            if "横屏" in lp.get("aspect_plan", "") or "16∶9" in lp.get("aspect_plan", "") or "16:9" in lp.get("aspect_plan", ""):
                target_aspects.append("16:9")

            attributes = {
                "render_stack": schema.infer_render_stack("webgl_shader", lp.get("render_route", "") + " " + lp.get("style", "")),
                "art_style": (lp.get("style", "")[:24] or "手绘水彩插画") if len(lp.get("style", "")) <= 24 else ("暗场发光粒子" if "光点" in lp.get("style", "") else "手绘水彩插画"),
                "category": "机械与音乐" if "八音盒" in lp.get("title", "") or "音" in lp.get("title", "") else "自然与节气",
                "interaction_mode": interaction_mode,
                "capabilities": caps,
                "target_aspects": target_aspects,
                "mood": (lp.get("mood", "")[:16].split("，")[0] if lp.get("mood") else "安静治愈"),
                "requires_action_image": bool(lp.get("requires_action_image", False)),
            }

            plan = {
                "title": lp.get("title") or wid,
                "subtitle": lp.get("pitch", ""),
                "composition": composition,
                "motion": motion,
                "storyboard": storyboard,
                "linkages": lp.get("linkages", []),
                "references": refs,
            }

            # Check if a delivered bundle exists for this topic
            delivery = {}
            deliv_dir = studio_dir / "deliveries" / wid
            if deliv_dir.is_dir():
                bundles = sorted(deliv_dir.glob("*.wwp.webp"), key=lambda p: p.stat().st_mtime_ns, reverse=True)
                if bundles:
                    binfo = inspect_bundle(bundles[0])
                    binfo["path"] = bundles[0].relative_to(studio_dir).as_posix()
                    delivery = binfo

            concepts = [
                {
                    "role": c.get("role", "概念图"),
                    "title": c.get("title", "概念图"),
                    "image": move_asset_path(studio_dir, old_id, wid, c.get("image", "")),
                    "plan_version": old.get("version", 1),
                }
                for c in old.get("concepts", [])
            ]

            events = old.get("events", [])
            approved_plan = any(e.get("action") == "approve-plan" for e in events)
            approved_concept = any(e.get("action") == "approve-concept" for e in events)
            checks = read_checks(studio_dir, delivery.get("sha", ""))

            if delivery.get("verified") and checks.get("simulator", {}).get("status") == "passed":
                stage = "tagging"
            elif delivery.get("verified") or approved_concept or old.get("handoffs"):
                stage = "implementation"
            elif approved_plan or concepts:
                stage = "concept"
            else:
                stage = "planning"

            rec = schema.normalize_record({
                "id": wid,
                "version": old.get("version", 1),
                "stage": stage,
                "origin": {
                    "kind": "trend" if old.get("origin", {}).get("source_id") else "idea",
                    "idea": old.get("origin", {}).get("idea") or plan["title"],
                    "trend_id": old.get("origin", {}).get("source_id", ""),
                },
                "attributes": attributes,
                "plan": plan,
                "concepts": concepts,
                "delivery": delivery,
                "catalog": schema.build_default_catalog(schema.normalize_attributes(attributes), schema.normalize_plan(wid, plan), delivery, checks),
                "history": [
                    {"at": e.get("at", ""), "action": e.get("action", "update"), "version": e.get("version", 1), "note": e.get("note", "")}
                    for e in events
                ],
                "updated": old.get("updated") or schema.now_iso(),
            })
            # Fix concept plan_digest to match normalized plan_digest when migrated from approved concepts
            for c in rec["concepts"]:
                c["plan_digest"] = rec["plan_digest"]

            atomic_write(wallpapers_dir / f"{wid}.json", (json.dumps(rec, ensure_ascii=False, indent=2) + "\n").encode("utf-8"))
            migrated_topics += 1

    # Migrate shipped sample packages in samples/*.wwp.webp
    samples_dir = root / "samples"
    if samples_dir.is_dir():
        for bundle_path in sorted(samples_dir.glob("*.wwp.webp")):
            wid = schema.make_slug(bundle_path.name.removesuffix(".wwp.webp"))
            target_json = wallpapers_dir / f"{wid}.json"
            if target_json.is_file():
                continue
            binfo = inspect_bundle(bundle_path)
            binfo["path"] = f"@repo/{bundle_path.relative_to(root).as_posix()}"
            manifest = binfo.get("manifest") or {}
            profile = SAMPLE_PROFILES.get(wid, {})
            caps = [c for c in manifest.get("capabilities", []) if c in schema.CAPABILITIES] or ["time", "layout"]
            attrs = schema.normalize_attributes({
                "render_stack": profile.get("render_stack") or schema.infer_render_stack(manifest.get("scene_type", ""), manifest.get("subtitle", "")),
                "art_style": profile.get("art_style", "手绘水彩插画"),
                "category": profile.get("category", "治愈萌宠"),
                "interaction_mode": profile.get("interaction_mode", "page_scroll" if "page_scroll" in manifest.get("capabilities", []) else "tap_and_inspect"),
                "capabilities": caps,
                "target_aspects": ["9:20", "9:16", "1:1"],
                "mood": profile.get("mood", "安静治愈"),
            })
            plan = schema.normalize_plan(wid, {
                "title": manifest.get("name") or wid,
                "subtitle": manifest.get("subtitle", ""),
                "composition": f"{manifest.get('name', wid)} 已发布成品，支持竖屏与多比例自适应桌面展示。",
                "motion": manifest.get("subtitle", ""),
                "storyboard": "",
                "linkages": [],
                "references": [],
            })
            checks = read_checks(studio_dir, binfo["sha"])
            cat = schema.build_default_catalog(attrs, plan, binfo, checks)
            cat["confirmed"] = True
            cat["archived_paths"] = [bundle_path.relative_to(root).as_posix()]
            asset_copy = projects.HOST / "android/app/src/main/assets/wallpapers" / bundle_path.name
            if asset_copy.is_file():
                cat["archived_paths"].append(asset_copy.relative_to(projects.HOST).as_posix())

            rec = schema.normalize_record({
                "id": wid,
                "version": 1,
                "stage": "archived",
                "origin": {"kind": "existing", "idea": plan["title"]},
                "attributes": attrs,
                "plan": plan,
                "delivery": binfo,
                "catalog": cat,
                "history": [{"at": schema.now_iso(), "action": "migrated", "version": 1, "note": "从已有样本库迁移入库"}],
            })
            atomic_write(target_json, (json.dumps(rec, ensure_ascii=False, indent=2) + "\n").encode("utf-8"))
            migrated_samples += 1

    # Update trend decisions if present
    decisions_file = studio_dir / "trends" / "decisions.json"
    if decisions_file.is_file():
        decisions = json.loads(decisions_file.read_text("utf-8"))
        changed = False
        for row in decisions.values():
            old_tid = row.get("topic_id", "")
            if old_tid in id_map and id_map[old_tid] != old_tid:
                row["topic_id"] = id_map[old_tid]
                changed = True
        if changed:
            atomic_write(decisions_file, (json.dumps(decisions, ensure_ascii=False, indent=2) + "\n").encode("utf-8"))

    # Remove legacy directories so no stale format remains
    for legacy_dir in (studio_dir / "topics", studio_dir / "operations"):
        if legacy_dir.exists():
            shutil.rmtree(legacy_dir)

    return {"migrated_topics": migrated_topics, "migrated_samples": migrated_samples, "total": len(list(wallpapers_dir.glob("*.json")))}


if __name__ == "__main__":
    summary = migrate(projects.HUB, projects.STUDIO / "studio")
    print(json.dumps(summary, ensure_ascii=False))
