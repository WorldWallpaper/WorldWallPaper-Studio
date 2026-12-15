"""Unified v2 data model and structured taxonomy for the WorldWallpaper workbench."""
from __future__ import annotations

import copy
import hashlib
import json
import logging
import re
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import urlsplit

log = logging.getLogger(__name__)


def _warn_truncate(field: str, wid: str, kept: int, dropped: int, conversation_id: str = "") -> None:
    # H-15: truncation stays observable AND structured (JSON via logfmt).
    try:
        from . import logfmt as _logfmt
        _logfmt.emit(logging.getLogger("workbench.schema"), logging.WARNING,
                     "schema.truncate", wid=wid, conversation_id=conversation_id,
                     message=f"field={field} kept={kept} dropped={dropped}")
    except Exception:
        log.warning("schema.truncate field=%s wid=%s kept=%s dropped=%d", field, wid, kept, dropped)

SCHEMA_VERSION = 2
STAGES = ("planning", "concept", "implementation", "tagging", "archived")
STAGE_LABELS = {
    "planning": "规划与属性",
    "concept": "概念图确认",
    "implementation": "实施与自动测试",
    "tagging": "标签与比例定稿",
    "archived": "已定稿入库",
}

RENDER_STACKS = {
    "webgl_2d_sprite": {"label": "2D 手绘插画 + 序列帧精灵", "scene_type": "webgl_shader"},
    "webgl_three": {"label": "Three.js 3D 场景 + GLSL 后处理", "scene_type": "webgl_shader"},
    "webgl_splat": {"label": "3D 高斯泼溅 / 体素微缩景观", "scene_type": "webgl_shader"},
    "webgl_shader_2d": {"label": "WebGL 2 着色器 / 发光粒子", "scene_type": "webgl_shader"},
    "lua_canvas_2d5": {"label": "Android 原生 2.5D 矢量画布", "scene_type": "lua_canvas_2d5"},
    "star_signal_2d5": {"label": "Android 原生高密粒子场", "scene_type": "star_signal_2d5"},
    "filament_glb": {"label": "Filament 写实 PBR 3D 模型", "scene_type": "filament_glb"},
}

INTERACTION_MODES = {
    "tap_and_inspect": "桌面点按 + 隐藏桌面手势互动",
    "page_scroll": "跨屏连续视差跟手 (wwpPageScroll)",
    "step_view": "桌面翻页分镜切换 (wwpStepView)",
    "icon_physics": "桌面图标物理碰撞与停靠",
}

CAPABILITIES = {
    "time": "昼夜光影",
    "media": "音乐律动",
    "weather": "实时天气",
    "alert": "灾害预警",
    "layout": "桌面图标联动",
    "gyro": "陀螺仪视差",
}

ASPECT_PRESETS = [
    {"id": "9:20", "label": "全面屏竖屏 (9:19.5 ~ 9:21)", "size": "360x800", "orientation": "竖屏"},
    {"id": "9:16", "label": "标准竖屏 (9:16)", "size": "360x640", "orientation": "竖屏"},
    {"id": "1:1", "label": "折叠屏方屏 (1:1 ~ 4:3)", "size": "600x600", "orientation": "方屏"},
    {"id": "16:9", "label": "平板与横屏 (16:9 ~ 20:9)", "size": "800x360", "orientation": "横屏"},
]
ASPECT_IDS = {item["id"] for item in ASPECT_PRESETS}
SIZE_TO_ASPECT = {item["size"]: item["id"] for item in ASPECT_PRESETS} | {"800x450": "16:9"}

ART_STYLE_SUGGESTIONS = [
    "手绘水彩插画",
    "赛璐璐 3D 动漫",
    "暗场发光粒子",
    "微缩体素像素",
    "立体书剪纸",
    "机械音乐工坊",
    "写实微缩模型",
    "治愈扁平插画",
]

CATEGORY_SUGGESTIONS = [
    "治愈萌宠",
    "城市与铁道",
    "机械与音乐",
    "自然与节气",
    "书房与陪伴",
    "奇幻微缩建筑",
    "潮玩与互动",
]

MOOD_SUGGESTIONS = ["安静治愈", "温暖陪伴", "幽微沉浸", "轻快灵动", "奇幻恢弘", "清透呼吸"]

REFERENCE_ROLES = ("style", "composition", "base", "subject")
REFERENCE_ROLE_LABELS = {
    "style": "风格借鉴",
    "composition": "构图借鉴",
    "base": "图生图底图",
    "subject": "主体一致性参考",
}
DELIVERY_MODES = ("queue", "steer", "interrupt")
CONTEXT_CHAR_LIMIT = 120000
# Pending-queue cap (M12): normalize truncation and enqueue refusal share it.
MAX_PENDING_QUEUE = 50
# Chat-attachment content cap (H4): data-URL images are NOT stored inline;
# only references (name/kind/url) persist. Text attachments are capped here
# and over-limit content raises (never silent truncation of a data URL).
MAX_ATTACHMENT_CONTENT_CHARS = 12000

ID_RX = re.compile(r"[a-z0-9][a-z0-9_-]{0,95}\Z")
ASSET_RX = re.compile(r"wallpapers/assets/([a-z0-9][a-z0-9_-]{0,95})/([0-9a-f]{64})\.(webp|png|jpg|mp4)\Z")


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def taxonomy_payload() -> dict:
    return {
        "stages": [{"id": s, "label": STAGE_LABELS[s]} for s in STAGES],
        "render_stacks": [{"id": k, **v} for k, v in RENDER_STACKS.items()],
        "interaction_modes": [{"id": k, "label": v} for k, v in INTERACTION_MODES.items()],
        "capabilities": [{"id": k, "label": v} for k, v in CAPABILITIES.items()],
        "aspects": ASPECT_PRESETS,
        "art_styles": ART_STYLE_SUGGESTIONS,
        "categories": CATEGORY_SUGGESTIONS,
        "moods": MOOD_SUGGESTIONS,
    }


def make_slug(raw: str) -> str:
    slug = re.sub(r"[^a-z0-9_-]+", "_", (raw or "").strip().lower()).strip("_-")
    slug = re.sub(r"-+", "_", slug)
    if not slug or not slug[0].isalnum():
        slug = "wp_" + (slug or "item")
    return slug[:80]


def clean_str(val, limit: int = 12000) -> str:
    if val is None:
        return ""
    if not isinstance(val, str):
        val = str(val)
    val = val.strip()
    if len(val) > limit:
        raise ValueError(f"文本超出长度限制（最多 {limit} 字）。")
    return val


def clean_url(val) -> str:
    value = clean_str(val, 4096)
    if not value:
        return ""
    u = urlsplit(value)
    if (
        u.scheme not in {"http", "https"}
        or not u.hostname
        or u.username
        or u.password
        or any(c.isspace() for c in u.netloc)
        or "\\" in value
    ):
        raise ValueError("链接须为完整的 HTTP(S) 网页地址。")
    return value


def clean_asset_or_url(wid: str, val) -> str:
    value = clean_str(val, 4096)
    if not value:
        return ""
    if value.startswith("wallpapers/assets/"):
        m = ASSET_RX.fullmatch(value)
        if not m or m.group(1) != wid:
            raise ValueError("本地素材路径不匹配当前壁纸编号。")
        return value
    return clean_url(value)


def clean_tag_list(items, limit_count: int = 16, limit_len: int = 32) -> list[str]:
    if not isinstance(items, list):
        return []
    out: list[str] = []
    for raw in items:
        item = clean_str(raw, limit_len).lstrip("#").strip()
        if item and item not in out:
            out.append(item)
        if len(out) >= limit_count:
            break
    return out


def compute_plan_digest(attributes: dict, plan: dict) -> str:
    # open_questions is a decision aid, not production content: excluding it keeps
    # digests of pre-open_questions archives (which lack the key) unchanged.
    # H7: references[].role likewise excluded — normalize_references always
    # backfills role="style", so counting it would drift every pre-role
    # archive's digest and invalidate already-generated concepts. Role is
    # catalog/routing metadata, not production content.
    plan_payload = {k: v for k, v in (plan or {}).items() if k != "open_questions"}
    refs = plan_payload.get("references")
    if isinstance(refs, list):
        plan_payload = dict(plan_payload)
        plan_payload["references"] = [
            {k: v for k, v in r.items() if k != "role"} if isinstance(r, dict) else r
            for r in refs
        ]
    payload = json.dumps(
        {"attributes": attributes, "plan": plan_payload},
        sort_keys=True,
        separators=(",", ":"),
        ensure_ascii=False,
    )
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()


def infer_render_stack(scene_type: str = "", hint: str = "") -> str:
    text = (hint or "").lower()
    if scene_type == "filament_glb":
        return "filament_glb"
    if scene_type == "lua_canvas_2d5":
        return "lua_canvas_2d5"
    if scene_type == "star_signal_2d5":
        return "star_signal_2d5"
    if "ink-studio" in text or "高斯泼溅" in text or "splat" in text or "体素" in text:
        return "webgl_splat"
    if "three" in text or "3d" in text or "粒子点层" in text:
        return "webgl_three"
    if "sprite" in text or "序列帧" in text or "2d canvas" in text or "手绘" in text or "水彩" in text:
        return "webgl_2d_sprite"
    return "webgl_shader_2d"


def normalize_attributes(raw: dict | None) -> dict:
    raw = raw if isinstance(raw, dict) else {}
    stack = raw.get("render_stack", "webgl_2d_sprite")
    if stack not in RENDER_STACKS:
        stack = infer_render_stack(str(raw.get("scene_type", "")), str(stack))
    interaction = raw.get("interaction_mode", "tap_and_inspect")
    if interaction not in INTERACTION_MODES:
        interaction = "tap_and_inspect"
    caps = [c for c in (raw.get("capabilities") or []) if c in CAPABILITIES]
    caps = list(dict.fromkeys(caps)) or ["time", "layout"]
    aspects = [a for a in (raw.get("target_aspects") or []) if a in ASPECT_IDS]
    aspects = list(dict.fromkeys(aspects)) or ["9:20", "9:16", "1:1"]
    return {
        "render_stack": stack,
        "scene_type": RENDER_STACKS[stack]["scene_type"],
        "art_style": clean_str(raw.get("art_style") or "手绘水彩插画", 60),
        "category": clean_str(raw.get("category") or "自然与节气", 60),
        "interaction_mode": interaction,
        "capabilities": caps,
        "target_aspects": aspects,
        "mood": clean_str(raw.get("mood") or "安静治愈", 60),
        "requires_action_image": bool(raw.get("requires_action_image", False)),
    }


def normalize_references(wid: str, raw_refs) -> list[dict]:
    if not isinstance(raw_refs, list):
        return []
    out = []
    for r in raw_refs[:30]:
        if not isinstance(r, dict):
            continue
        url = clean_url(r.get("url", ""))
        image = clean_asset_or_url(wid, r.get("image", ""))
        title = clean_str(r.get("title", ""), 240)
        borrow = clean_str(r.get("borrow", ""), 2000)
        kind = "visual" if r.get("kind") == "visual" else "inspiration"
        role = r.get("role") if r.get("role") in REFERENCE_ROLES else "style"
        if not any((url, image, title, borrow)):
            continue
        entry = {"kind": kind, "url": url, "title": title, "borrow": borrow, "image": image, "role": role}
        if r.get("credit"):
            entry["credit"] = clean_str(r["credit"], 400)
        out.append(entry)
    return out


def normalize_open_questions(raw) -> list[dict]:
    if not isinstance(raw, list):
        return []
    out: list[dict] = []
    for q in raw[:8]:
        if not isinstance(q, dict):
            continue
        qid = clean_str(q.get("id", ""), 64)
        question = clean_str(q.get("question", ""), 240)
        if not qid or not question:
            continue
        options: list[dict] = []
        for opt in (q.get("options") or [])[:6]:
            if not isinstance(opt, dict):
                continue
            value = clean_str(opt.get("value", ""), 240)
            label = clean_str(opt.get("label", ""), 160)
            if not value or not label:
                continue
            entry = {"value": value, "label": label, "recommended": bool(opt.get("recommended", False))}
            note = clean_str(opt.get("note", ""), 400)
            if note:
                entry["note"] = note
            options.append(entry)
        if not options:
            continue
        out.append({
            "id": qid,
            "question": question,
            "field": clean_str(q.get("field", ""), 64),
            "multi": bool(q.get("multi", False)),
            "options": options,
        })
    return out


def normalize_plan(wid: str, raw: dict | None) -> dict:
    raw = raw if isinstance(raw, dict) else {}
    title = clean_str(raw.get("title", ""), 160) or wid
    subtitle = clean_str(raw.get("subtitle", ""), 240)
    composition = clean_str(raw.get("composition", ""), 12000)
    motion = clean_str(raw.get("motion", ""), 12000)
    storyboard = clean_str(raw.get("storyboard", ""), 12000)
    linkages = [clean_str(x, 1200) for x in (raw.get("linkages") or []) if isinstance(x, str) and x.strip()][:4]
    references = normalize_references(wid, raw.get("references", []))
    return {
        "title": title,
        "subtitle": subtitle,
        "composition": composition,
        "motion": motion,
        "storyboard": storyboard,
        "linkages": linkages,
        "references": references,
        "open_questions": normalize_open_questions(raw.get("open_questions")),
    }


def build_default_catalog(attributes: dict, plan: dict, delivery: dict | None = None, checks: dict | None = None) -> dict:
    delivery = delivery or {}
    checks = checks or {}
    manifest = delivery.get("manifest") or {}
    passed_sizes: set[str] = set()
    for mode in ("simulator", "device"):
        rep = checks.get(mode) or {}
        if rep.get("status") == "passed":
            passed_sizes.update(rep.get("sizes") or [])
    passed_aspects = {SIZE_TO_ASPECT[s] for s in passed_sizes if s in SIZE_TO_ASPECT}

    target_set = set(attributes.get("target_aspects") or ["9:20", "9:16", "1:1"])
    supported_aspects = []
    for preset in ASPECT_PRESETS:
        aid = preset["id"]
        enabled = aid in passed_aspects if passed_aspects else (aid in target_set)
        supported_aspects.append(
            {
                "id": aid,
                "label": preset["label"],
                "enabled": enabled,
                "verified": aid in passed_aspects,
            }
        )

    style_tags = clean_tag_list([attributes.get("art_style", "")])
    subject_tags = clean_tag_list([attributes.get("category", "")])
    feature_candidates = [INTERACTION_MODES.get(attributes.get("interaction_mode", ""), "").split(" (")[0]]
    for cap in attributes.get("capabilities") or manifest.get("capabilities") or []:
        if cap in CAPABILITIES:
            feature_candidates.append(CAPABILITIES[cap])
    if isinstance(manifest.get("tags"), list):
        feature_candidates.extend(str(x) for x in manifest["tags"])
    feature_tags = clean_tag_list(feature_candidates)
    mood_tags = clean_tag_list([attributes.get("mood", "")])

    enabled_labels = [item["id"] for item in supported_aspects if item["enabled"]]
    aspect_note = (
        f"主取景按竖屏设计，已适配 {' / '.join(enabled_labels)} 画幅自适应裁切与安全区避让。"
        if enabled_labels
        else "竖屏 9:20 / 9:16 标准适配。"
    )
    return {
        "confirmed": False,
        "supported_aspects": supported_aspects,
        "aspect_note": aspect_note,
        "tags": {
            "style": style_tags,
            "subject": subject_tags,
            "features": feature_tags,
            "mood": mood_tags,
        },
        "archived_paths": [],
    }


def normalize_catalog(raw: dict | None, attributes: dict, plan: dict, delivery: dict | None = None, checks: dict | None = None) -> dict:
    defaults = build_default_catalog(attributes, plan, delivery, checks)
    if not isinstance(raw, dict) or not raw:
        return defaults
    raw_aspects = {
        item["id"]: (bool(item.get("enabled", False)), bool(item.get("verified", False)))
        for item in (raw.get("supported_aspects") or [])
        if isinstance(item, dict) and item.get("id") in ASPECT_IDS
    }
    supported = []
    for item in defaults["supported_aspects"]:
        aid = item["id"]
        prev = raw_aspects.get(aid)
        supported.append(
            {
                **item,
                "enabled": prev[0] if prev is not None else item["enabled"],
                "verified": (prev[1] if prev is not None else False) or item["verified"],
            }
        )
    raw_tags = raw.get("tags") if isinstance(raw.get("tags"), dict) else {}
    tags = {
        key: clean_tag_list(raw_tags.get(key)) if key in raw_tags else defaults["tags"][key]
        for key in ("style", "subject", "features", "mood")
    }
    return {
        "confirmed": bool(raw.get("confirmed", False)),
        "supported_aspects": supported,
        "aspect_note": clean_str(raw.get("aspect_note") or defaults["aspect_note"], 1200),
        "tags": tags,
        "archived_paths": [clean_str(x, 500) for x in (raw.get("archived_paths") or []) if isinstance(x, str) and x.strip()],
    }


def normalize_record(raw: dict) -> dict:
    if not isinstance(raw, dict):
        raise ValueError("壁纸档案须为 JSON 对象。")
    wid = clean_str(raw.get("id", ""), 96)
    if not ID_RX.fullmatch(wid):
        raise ValueError(f"无效的壁纸编号：{wid!r}")
    stage = raw.get("stage", "planning")
    if stage not in STAGES:
        stage = "planning"
    version = int(raw.get("version", 1))
    if version < 1:
        version = 1

    attributes = normalize_attributes(raw.get("attributes"))
    plan = normalize_plan(wid, raw.get("plan"))
    plan_digest = compute_plan_digest(attributes, plan)

    concepts = []
    _raw_concepts = raw.get("concepts") or []
    if isinstance(_raw_concepts, list) and len(_raw_concepts) > 20:
        # H-13 (1): truncation must be observable (dropped count + wid).
        _warn_truncate("concepts", wid, 20, len(_raw_concepts) - 20)
    for c in _raw_concepts[:20]:
        if not isinstance(c, dict):
            continue
        role = c.get("role") if c.get("role") in ("概念图", "动作图") else "概念图"
        image = clean_asset_or_url(wid, c.get("image", ""))
        if not image:
            continue
        concepts.append(
            {
                "role": role,
                "title": clean_str(c.get("title") or role, 200),
                "image": image,
                "plan_version": int(c.get("plan_version", version)),
                "plan_digest": clean_str(c.get("plan_digest") or plan_digest, 128),
            }
        )

    raw_jobs = raw.get("jobs") if isinstance(raw.get("jobs"), dict) else {}
    jobs = {}
    for jkey in ("draft", "concept", "build"):
        j = raw_jobs.get(jkey) if isinstance(raw_jobs.get(jkey), dict) else {}
        jobs[jkey] = {
            "id": clean_str(j.get("id", ""), 80),
            "status": clean_str(j.get("status") or "idle", 32),
            "detail": clean_str(j.get("detail", ""), 1200),
            "at": clean_str(j.get("at", ""), 64),
            **({k: clean_str(j[k], 2000) for k in ("role", "worktree", "thread_id", "sha", "note") if j.get(k)}),
            **({"pid": int(j["pid"])} if str(j.get("pid", "")).isdigit() and int(j["pid"]) > 0 else {}),
            # FINAL §4.9 double whitelist (M2): the lightweight in-record
            # operation receipt stays registered here so a save/load
            # round-trip never silently drops operation_id/receipt.
            # operations is deliberately NOT promoted to a table (M2 slice).
            **({"operation_id": clean_str(j.get("operation_id", ""), 120)} if j.get("operation_id") else {}),
            **({"receipt": j["receipt"]} if isinstance(j.get("receipt"), dict) else {}),
        }

    raw_deliv = raw.get("delivery") if isinstance(raw.get("delivery"), dict) else {}
    override = raw_deliv.get("manual_override") if isinstance(raw_deliv.get("manual_override"), dict) else {}
    delivery = {
        "sha": clean_str(raw_deliv.get("sha", ""), 128),
        "path": clean_str(raw_deliv.get("path", ""), 600),
        "size_bytes": int(raw_deliv.get("size_bytes") or 0),
        "verified": bool(raw_deliv.get("verified", False)),
        "manifest": raw_deliv.get("manifest") if isinstance(raw_deliv.get("manifest"), dict) else {},
        "manual_override": {
            "status": override.get("status") if override.get("status") in ("", "passed", "returned") else "",
            "note": clean_str(override.get("note", ""), 1000),
            "at": clean_str(override.get("at", ""), 64),
        },
    }

    origin = raw.get("origin") if isinstance(raw.get("origin"), dict) else {}
    origin_clean = {
        "kind": origin.get("kind") if origin.get("kind") in ("idea", "trend", "existing") else "idea",
        "idea": clean_str(origin.get("idea") or plan["title"], 4000),
        "trend_id": clean_str(origin.get("trend_id", ""), 160),
    }

    catalog = normalize_catalog(raw.get("catalog"), attributes, plan, delivery)
    threads = normalize_threads(wid, raw.get("threads"))

    # M12: queue cap is 50 everywhere (normalize + enqueue). Raising the old
    # silent [:10] cap avoids dropping user opinions on read; enqueue refuses
    # beyond MAX_PENDING_QUEUE instead of truncating.
    pending_queue = []
    for item in (raw.get("pending_queue") or [])[:MAX_PENDING_QUEUE] if isinstance(raw.get("pending_queue"), list) else []:
        if isinstance(item, dict) and item.get("id") and item.get("message"):
            pending_queue.append(normalize_pending_message(item))

    history = []
    _raw_history = raw.get("history") or []
    if isinstance(_raw_history, list) and len(_raw_history) > 60:
        # H-13 (1): truncation must be observable (dropped count + wid).
        _warn_truncate("history", wid, 60, len(_raw_history) - 60)
    for h in _raw_history[-60:]:
        if isinstance(h, dict):
            history.append(
                {
                    "at": clean_str(h.get("at") or now_iso(), 64),
                    "action": clean_str(h.get("action", "update"), 64),
                    "version": int(h.get("version", version)),
                    "note": clean_str(h.get("note", ""), 1200),
                }
            )

    return {
        "schema_version": SCHEMA_VERSION,
        "id": wid,
        "version": version,
        "stage": stage,
        "origin": origin_clean,
        "attributes": attributes,
        "plan": plan,
        "plan_digest": plan_digest,
        "concepts": concepts,
        "jobs": jobs,
        "delivery": delivery,
        "catalog": catalog,
        "threads": threads,
        "pending_queue": pending_queue,
        "interaction_drafts": normalize_interaction_drafts(raw.get("interaction_drafts")),
        # L2: structured preference proposals awaiting the gate card.
        "pending_preferences_proposals": normalize_preferences_proposals(raw.get("pending_preferences_proposals")),
        "history": history,
        "updated": clean_str(raw.get("updated") or now_iso(), 64),
    }


def normalize_pending_message(raw: dict) -> dict:
    return {
        "id": clean_str(raw.get("id", ""), 80),
        "message": clean_str(raw.get("message", ""), 6000),
        "work_id": clean_str(raw.get("work_id", ""), 96),
        "skill_refs": [clean_str(x, 300) for x in (raw.get("skill_refs") or []) if isinstance(x, str) and x.strip()][:8],
        "attachments": normalize_attachments(raw.get("attachments")),
        "at": clean_str(raw.get("at") or now_iso(), 64),
    }


def normalize_attachments(raw) -> list[dict]:
    if not isinstance(raw, list):
        return []
    out: list[dict] = []
    for a in raw[:6]:
        if not isinstance(a, dict):
            continue
        name = clean_str(a.get("name", ""), 200)
        kind = a.get("kind") if a.get("kind") in ("image", "text") else "image"
        src = clean_str(a.get("url", ""), 4096)
        if not name or not (src or a.get("content")):
            continue
        entry = {"name": name, "kind": kind, "url": src}
        content = a.get("content")
        if content:
            if kind == "image" and isinstance(content, str) and content.startswith("data:"):
                # H4: never persist an inline image data URL in the message
                # record (it is unbounded vs the old 12000-char clean_str and
                # broke every image attachment). Downstream prompt building
                # receives only name/kind (see agent sidecar / gateway).
                if len(content) > MAX_ATTACHMENT_CONTENT_CHARS:
                    raise ValueError(
                        f"附件「{name}」为内联图片数据，聊天附件不接收二进制内容"
                        "（请改用作品参考图/概念图上传，限 15 MB），或粘贴链接。"
                    )
                entry["content"] = content
            else:
                entry["content"] = clean_str(content, MAX_ATTACHMENT_CONTENT_CHARS)
        out.append(entry)
    return out


def normalize_interaction_drafts(raw) -> dict:
    if not isinstance(raw, dict):
        return {}
    out: dict[str, dict] = {}
    for key, val in list(raw.items())[:30]:
        if not isinstance(val, dict):
            continue
        draft = {
            "selected": clean_str(val.get("selected", ""), 300),
            "note": clean_str(val.get("note", ""), 2000),
            "updated_at": clean_str(val.get("updated_at") or now_iso(), 64),
        }
        out[clean_str(key, 300)] = draft
    return out


def normalize_preferences_proposals(raw) -> list[dict]:
    """L2: structured pending preference proposals. Each entry keeps the
    validated (but not yet applied) patches plus proposal-time diff and
    base_version; status moves pending -> applied/rejected only via the
    proposal-approval gate card. Confirmed values stay untouched until
    approval replays the stored patches."""
    if not isinstance(raw, list):
        return []
    out: list[dict] = []
    for item in raw[-20:]:
        if not isinstance(item, dict):
            continue
        pid = clean_str(item.get("proposal_id", ""), 80)
        if not pid:
            continue
        status = item.get("status") if item.get("status") in ("pending", "applied", "rejected") else "pending"
        diff = []
        for d in (item.get("diff") or [])[:24] if isinstance(item.get("diff"), list) else []:
            if isinstance(d, dict) and (d.get("label") or d.get("detail")):
                diff.append({"label": clean_str(d.get("label", ""), 120), "detail": clean_str(d.get("detail", ""), 300)})
            elif isinstance(d, str) and d.strip():
                diff.append({"label": clean_str(d, 300), "detail": ""})
        out.append({
            "proposal_id": pid,
            "patches": copy.deepcopy(item.get("patches")) if isinstance(item.get("patches"), dict) else {},
            "diff": diff,
            "base_version": int(item.get("base_version", 1)) if str(item.get("base_version", "")).lstrip("-").isdigit() else 1,
            "status": status,
            "created_at": clean_str(item.get("created_at") or now_iso(), 64),
        })
    return out


def normalize_threads(wid: str, raw_threads) -> list[dict]:
    if not isinstance(raw_threads, list):
        return []
    out: list[dict] = []
    for raw in raw_threads[:30]:
        if not isinstance(raw, dict):
            continue
        tid = clean_str(raw.get("id", ""), 80)
        if not tid:
            continue
        scope = raw.get("scope") if raw.get("scope") in ("planning", "concept", "implementation", "tagging") else "planning"
        status = raw.get("status") if raw.get("status") in ("idle", "running", "complete", "failed") else "idle"
        messages = []
        for m in (raw.get("messages") or [])[-80:]:
            if not isinstance(m, dict):
                continue
            mid = clean_str(m.get("id", ""), 80) or f"msg_{len(messages)+1}"
            role = "user" if m.get("role") == "user" else "assistant"
            m_status = m.get("status") if m.get("status") in ("done", "running", "failed") else "done"
            steps = []
            for s in (m.get("steps") or [])[-40:]:
                if isinstance(s, dict) and s.get("text"):
                    steps.append({
                        "text": clean_str(s.get("text", ""), 800),
                        "status": s.get("status") if s.get("status") in ("done", "running", "failed") else "done",
                        "at": clean_str(s.get("at", ""), 64),
                    })
            changes = []
            for ch in (m.get("changes") or [])[:24]:
                if isinstance(ch, dict) and ch.get("label"):
                    item = {
                        "label": clean_str(ch.get("label", ""), 120),
                        "detail": clean_str(ch.get("detail", ""), 800),
                    }
                    if ch.get("skill_id"):
                        item["skill_id"] = clean_str(ch["skill_id"], 120)
                    if ch.get("rule_id"):
                        item["rule_id"] = clean_str(ch["rule_id"], 80)
                    changes.append(item)
            imgs = []
            for im in (m.get("images") or [])[:8]:
                try:
                    cleaned_im = clean_asset_or_url(wid, im)
                    if cleaned_im:
                        imgs.append(cleaned_im)
                except ValueError:
                    pass
            msg = {
                "id": mid,
                "role": role,
                "status": m_status,
                "content": clean_str(m.get("content", ""), 12000),
                "steps": steps,
                "changes": changes,
                "images": imgs,
                "at": clean_str(m.get("at") or now_iso(), 64),
                "work_id": clean_str(m.get("work_id", ""), 96),
                "work_refs": [clean_str(x, 96) for x in (m.get("work_refs") or []) if isinstance(x, str) and x.strip()][:8],
                "skill_refs": [clean_str(x, 300) for x in (m.get("skill_refs") or []) if isinstance(x, str) and x.strip()][:8],
                "attachments": normalize_attachments(m.get("attachments")),
            }
            # Choice card on work-thread messages: preserve the gateway-
            # sanitized payload (agent_gateway._sanitize_question_request)
            # so both timeline sources render the same card.
            if isinstance(m.get("question_request"), dict):
                msg["question_request"] = m["question_request"]
            messages.append(msg)
        created = clean_str(raw.get("created_at") or now_iso(), 64)
        out.append({
            "id": tid,
            "title": clean_str(raw.get("title") or "AI 协作对话", 80),
            "scope": scope,
            "status": status,
            "codex_thread_id": clean_str(raw.get("codex_thread_id", ""), 120),
            "created_at": created,
            "updated_at": clean_str(raw.get("updated_at") or created, 64),
            "pinned": bool(raw.get("pinned", False)),
            "archived": bool(raw.get("archived", False)),
            "messages": messages,
        })
    return out
