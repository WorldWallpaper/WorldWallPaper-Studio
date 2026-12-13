"""Multi-thread conversation state, real-time step tracing, and field diff summaries."""
from __future__ import annotations

import re
from uuid import uuid4

from . import schema
from .server import record_lock

SCOPE_DEFAULTS = {
    "planning": "规划与属性讨论",
    "concept": "概念图画面微调",
    "implementation": "代码实施与返修",
    "tagging": "标签与比例调整",
}


def derive_thread_title(prompt: str, scope: str) -> str:
    cleaned = re.sub(r"^(请帮我|帮我|麻烦|请|把|将|能否|能不能|我想|希望)\s*", "", (prompt or "").strip())
    first_clause = re.split(r"[，。！？；\n,!;]", cleaned)[0].strip()
    if len(first_clause) >= 2:
        return first_clause[:16] + ("…" if len(first_clause) > 16 else "")
    return SCOPE_DEFAULTS.get(scope, "AI 协作对话")


def create_thread(rec: dict, scope: str, title: str = "", *, pinned: bool = False, archived: bool = False) -> dict:
    scope = scope if scope in SCOPE_DEFAULTS else "planning"
    now = schema.now_iso()
    th = {
        "id": "th_" + uuid4().hex[:10],
        "title": schema.clean_str(title or SCOPE_DEFAULTS[scope], 80),
        "scope": scope,
        "status": "idle",
        "codex_thread_id": "",
        "created_at": now,
        "updated_at": now,
        "pinned": bool(pinned),
        "archived": bool(archived),
        "messages": [],
    }
    rec.setdefault("threads", []).append(th)
    return th


def start_turn(
    rec: dict,
    scope: str,
    user_text: str = "",
    thread_id: str = "",
    default_title: str = "",
    initial_step: str = "已接收修改诉求，正在读取当前版本上下文…",
    work_id: str = "",
    skill_refs: list[str] | None = None,
    work_refs: list[str] | None = None,
    attachments: list[dict] | None = None,
) -> tuple[str, str]:
    scope = scope if scope in SCOPE_DEFAULTS else "planning"
    threads = rec.setdefault("threads", [])
    th = None
    if thread_id == "@auto":
        th = next((t for t in reversed(threads) if t["scope"] == scope), None)
    elif thread_id:
        th = next((t for t in threads if t["id"] == thread_id), None)

    if th is None:
        title = default_title or derive_thread_title(user_text, scope)
        th = create_thread(rec, scope, title)
    elif not th["messages"] and user_text and th["title"] in SCOPE_DEFAULTS.values():
        th["title"] = derive_thread_title(user_text, scope)

    now = schema.now_iso()
    if user_text:
        th["messages"].append({
            "id": "msg_" + uuid4().hex[:8],
            "role": "user",
            "status": "done",
            "content": schema.clean_str(user_text, 8000),
            "steps": [],
            "changes": [],
            "images": [],
            "at": now,
            "work_id": schema.clean_str(work_id or rec.get("id", ""), 96),
            "work_refs": [schema.clean_str(x, 96) for x in (work_refs or []) if str(x).strip()][:8],
            "skill_refs": [schema.clean_str(x, 300) for x in (skill_refs or []) if str(x).strip()][:8],
            "attachments": schema.normalize_attachments(attachments or []),
        })

    asst_id = "msg_" + uuid4().hex[:8]
    th["messages"].append({
        "id": asst_id,
        "role": "assistant",
        "status": "running",
        "content": "",
        "steps": [{"text": initial_step, "status": "running", "at": now}] if initial_step else [],
        "changes": [],
        "images": [],
        "at": now,
        "work_id": schema.clean_str(work_id or rec.get("id", ""), 96),
        "work_refs": [],
        "skill_refs": [],
        "attachments": [],
    })
    th["status"] = "running"
    th["updated_at"] = now
    return th["id"], asst_id


def push_step(ctx, wid: str, thread_id: str, msg_id: str, text: str, status: str = "running", codex_tid: str = ""):
    if not thread_id or not msg_id:
        return
    from . import pipeline
    path = pipeline.wallpaper_file(ctx, wid)
    if not path.is_file():
        return
    with record_lock(path):
        rec, _ = pipeline.load_record(ctx, wid)
        th = next((t for t in rec["threads"] if t["id"] == thread_id), None)
        if not th:
            return
        if codex_tid:
            th["codex_thread_id"] = codex_tid
        msg = next((m for m in th["messages"] if m["id"] == msg_id), None)
        if not msg or msg.get("status") != "running":
            return
        for s in msg["steps"]:
            if s["status"] == "running":
                s["status"] = "done"
        if text and (not msg["steps"] or msg["steps"][-1]["text"] != text):
            msg["steps"].append({"text": schema.clean_str(text, 600), "status": status, "at": schema.now_iso()})
        elif msg["steps"] and status != "running":
            msg["steps"][-1]["status"] = status
        th["updated_at"] = schema.now_iso()
        pipeline.save_record(path, rec)


def finish_turn(
    ctx,
    wid: str,
    thread_id: str,
    msg_id: str,
    reply_text: str,
    changes: list[dict] | None = None,
    images: list[str] | None = None,
    failed: bool = False,
):
    if not thread_id or not msg_id:
        return
    from . import pipeline
    path = pipeline.wallpaper_file(ctx, wid)
    if not path.is_file():
        return
    with record_lock(path):
        rec, _ = pipeline.load_record(ctx, wid)
        th = next((t for t in rec["threads"] if t["id"] == thread_id), None)
        if not th:
            return
        msg = next((m for m in th["messages"] if m["id"] == msg_id), None)
        if not msg or (msg.get("status") != "running" and "已手动终止" in msg.get("content", "")):
            return
        for s in msg["steps"]:
            if s["status"] == "running":
                s["status"] = "failed" if failed else "done"
        msg["status"] = "failed" if failed else "done"
        msg["content"] = schema.clean_str(reply_text, 12000)
        preserved = [c for c in (msg.get("changes") or []) if c.get("skill_id") or str(c.get("label", "")).startswith("🧬")]
        merged = list(changes or [])
        for p in preserved:
            if not any(x.get("label") == p.get("label") for x in merged):
                merged.append(p)
        msg["changes"] = merged
        msg["images"] = images or []
        th["status"] = "failed" if failed else "complete"
        th["updated_at"] = schema.now_iso()
        pipeline.save_record(path, rec)


def append_change_badge(ctx, wid: str, thread_id: str, msg_id: str, badge: dict):
    if not thread_id or not msg_id or not badge.get("label"):
        return
    from . import pipeline
    path = pipeline.wallpaper_file(ctx, wid)
    if not path.is_file():
        return
    with record_lock(path):
        rec, _ = pipeline.load_record(ctx, wid)
        th = next((t for t in rec["threads"] if t["id"] == thread_id), None)
        if not th:
            return
        msg = next((m for m in th["messages"] if m["id"] == msg_id), None)
        if not msg:
            return
        existing = msg.setdefault("changes", [])
        if not any(x.get("label") == badge["label"] for x in existing):
            existing.append(badge)
            th["updated_at"] = schema.now_iso()
            pipeline.save_record(path, rec)


def diff_plan(old_attrs: dict, old_plan: dict, new_attrs: dict, new_plan: dict) -> list[dict]:
    changes: list[dict] = []
    if old_attrs.get("render_stack") != new_attrs.get("render_stack"):
        old_l = schema.RENDER_STACKS.get(old_attrs.get("render_stack", ""), {}).get("label", old_attrs.get("render_stack", ""))
        new_l = schema.RENDER_STACKS.get(new_attrs.get("render_stack", ""), {}).get("label", new_attrs.get("render_stack", ""))
        changes.append({"label": "渲染管线", "detail": f"{old_l} → {new_l}"})
    for key, label in (("category", "题材分类"), ("art_style", "艺术风格"), ("mood", "情绪基调")):
        if old_attrs.get(key) != new_attrs.get(key):
            changes.append({"label": label, "detail": f"{old_attrs.get(key)} → {new_attrs.get(key)}"})
    if old_attrs.get("interaction_mode") != new_attrs.get("interaction_mode"):
        old_i = schema.INTERACTION_MODES.get(old_attrs.get("interaction_mode", ""), "")
        new_i = schema.INTERACTION_MODES.get(new_attrs.get("interaction_mode", ""), "")
        changes.append({"label": "交互模式", "detail": f"{old_i} → {new_i}"})
    if set(old_attrs.get("capabilities", [])) != set(new_attrs.get("capabilities", [])):
        caps = "、".join(schema.CAPABILITIES[c] for c in new_attrs.get("capabilities", []) if c in schema.CAPABILITIES)
        changes.append({"label": "情境联动", "detail": f"更新为：{caps}"})
    if set(old_attrs.get("target_aspects", [])) != set(new_attrs.get("target_aspects", [])):
        changes.append({"label": "目标比例", "detail": " / ".join(new_attrs.get("target_aspects", []))})

    for key, label in (
        ("title", "壁纸名称"),
        ("subtitle", "一句话卖点"),
        ("composition", "桌面构图"),
        ("motion", "动态反馈"),
        ("storyboard", "转场分镜"),
    ):
        if (old_plan.get(key) or "").strip() != (new_plan.get(key) or "").strip():
            preview = (new_plan.get(key) or "").strip().splitlines()[0][:54]
            changes.append({"label": f"修订 · {label}", "detail": preview + ("…" if len(preview) >= 54 else "")})
    if old_plan.get("linkages") != new_plan.get("linkages"):
        changes.append({"label": "修订 · 交互联动", "detail": f"共 {len(new_plan.get('linkages', []))} 条核心触发反馈"})
    return changes


def diff_catalog(old_cat: dict, new_cat: dict) -> list[dict]:
    changes: list[dict] = []
    old_asp = [a["id"] for a in old_cat.get("supported_aspects", []) if a.get("enabled")]
    new_asp = [a["id"] for a in new_cat.get("supported_aspects", []) if a.get("enabled")]
    if old_asp != new_asp:
        changes.append({"label": "适配比例", "detail": " / ".join(new_asp)})
    if old_cat.get("aspect_note") != new_cat.get("aspect_note"):
        changes.append({"label": "比例说明", "detail": new_cat.get("aspect_note", "")[:60]})
    group_labels = {"style": "风格标签", "subject": "题材标签", "features": "卖点标签", "mood": "氛围标签"}
    for k, label in group_labels.items():
        before = set(old_cat.get("tags", {}).get(k, []))
        after = set(new_cat.get("tags", {}).get(k, []))
        added = [f"#{x}" for x in new_cat.get("tags", {}).get(k, []) if x not in before]
        removed = [f"#{x}" for x in old_cat.get("tags", {}).get(k, []) if x not in after]
        if added or removed:
            parts = []
            if added:
                parts.append("新增 " + " ".join(added))
            if removed:
                parts.append("移除 " + " ".join(removed))
            changes.append({"label": label, "detail": "；".join(parts)})
    return changes


def demo_revise_plan(rec: dict, instruction: str) -> tuple[dict, dict, str]:
    attrs = dict(rec["attributes"])
    caps = list(attrs.get("capabilities", []))
    aspects = list(attrs.get("target_aspects", []))
    plan = dict(rec["plan"])
    linkages = list(plan.get("linkages", []))
    low = instruction.lower()

    if any(k in low for k in ("陀螺仪", "视差", "倾角", "重力")) and "gyro" not in caps:
        caps.append("gyro")
    if any(k in low for k in ("音乐", "歌", "频谱", "律动")) and "media" not in caps:
        caps.append("media")
    if any(k in low for k in ("雨", "雪", "天气", "晴")) and "weather" not in caps:
        caps.append("weather")
    if any(k in low for k in ("横屏", "平板", "16:9", "20:9")) and "16:9" not in aspects:
        aspects.append("16:9")
    if "赛璐璐" in instruction or "3d" in low:
        attrs["art_style"] = "赛璐璐 3D 动漫"
        attrs["render_stack"] = "webgl_three"
    elif "水彩" in instruction:
        attrs["art_style"] = "手绘水彩插画"

    attrs["capabilities"] = caps
    attrs["target_aspects"] = aspects
    plan["composition"] = f"{plan['composition'].rstrip('。')}；已按「{instruction[:48]}」优化主体留白与机位层次。"
    if len(linkages) < 4 and any(k in instruction for k in ("点", "滑", "雨", "音", "倾", "加", "增")):
        linkages.append(f"响应「{instruction[:24]}」 → 触发细腻光影与动态反馈 → 平滑收束回待机")
    plan["linkages"] = linkages

    reply = f"已根据你的要求「{instruction}」同步更新了规划属性与画面构图说明，并保留原有核心留白安全区。"
    return schema.normalize_attributes(attrs), schema.normalize_plan(rec["id"], plan), reply


def demo_revise_catalog(rec: dict, instruction: str) -> tuple[dict, str]:
    cat = {
        "confirmed": rec["catalog"].get("confirmed", False),
        "supported_aspects": [dict(a) for a in rec["catalog"]["supported_aspects"]],
        "aspect_note": rec["catalog"]["aspect_note"],
        "tags": {k: list(v) for k, v in rec["catalog"]["tags"].items()},
        "archived_paths": list(rec["catalog"].get("archived_paths", [])),
    }
    if "横屏" in instruction or "16:9" in instruction:
        for item in cat["supported_aspects"]:
            if item["id"] == "16:9":
                item["enabled"] = not ("去" in instruction or "取消" in instruction or "不支持" in instruction)
    tokens = re.findall(r"#([^\s#，,、。]+)", instruction)
    if not tokens:
        for cand in ("高帧率丝滑", "治愈桌面", "护眼暗色", "动态萌宠", "极低功耗"):
            if cand[:2] in instruction or len(tokens) < 2:
                if cand not in cat["tags"]["features"] and cand not in cat["tags"]["mood"]:
                    tokens.append(cand)
                if len(tokens) >= 2:
                    break
    for tok in tokens:
        if tok not in cat["tags"]["features"]:
            cat["tags"]["features"].append(tok[:24])
    reply = f"已按「{instruction}」调整了作品标签与画面比例配置，可在定稿面板直接核对。"
    return cat, reply
