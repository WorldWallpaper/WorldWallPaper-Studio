"""Domain tool end for the Pi agent sidecar.

HTTP surface: POST /studio-api/agent-tools/<tool_name>
body:     { _studio_token?, conversation_id, params }
response: { ok: true, data } | { ok: false, error: { code, message, hint?, retryable? } }

Division of labour: the *main* model reasons and fills structured
parameters; tools only validate + persist (patch tools) or explicitly
draft (draft_* tools — the only place a second sub-model runs, whose
candidate is returned in full for the main model to review/adjust).
Domain craft rules live in skills (``list_skills``/``load_skill``), not in
tool-internal prompt splicing; ``generate_concept`` takes an explicit
``prompt`` composed by the main model. Errors are data, never exceptions,
so the model can self-correct by re-calling tools.
"""
from __future__ import annotations

import copy
import re
import secrets  # noqa: F401  (kept: earlier token plumbing precedent)
from pathlib import Path

from . import chat_threads, delivery_checks, evolution, pipeline, projects, schema, skills as skills_mod

# --- error protocol ---------------------------------------------------------

_CODES = {
    "WALLPAPER_NOT_FOUND": ("作品不存在或 wid 无效。先调用 list_wallpapers 查找作品，或调用 create_wallpaper 新建。", True),
    "VERSION_CONFLICT": ("版本已变更。先调用 get_wallpaper 读取最新 version/plan_digest 后再重试。", True),
    "STAGE_NOT_ALLOWED": ("当前阶段不允许该操作。先调用 get_wallpaper 查看 stage，或按 hint 中的可执行路径操作。", True),
    "NEEDS_APPROVAL": ("该步骤等待用户在工作台确认卡上拍板，当前不能继续。请向用户说明待确认的内容并停止该项推进；你没有代为确认的工具。", False),
    "JOB_RUNNING": ("同类任务正在运行。先用 get_job_status 查询，不要重复启动。", True),
    "REFERENCE_READONLY": ("引用作品只能作参考，不能作为修改目标。请用正确的目标 wid 重试。", True),
    "VALIDATION_FAILED": ("参数不合法。按 field_errors 修正参数后重试。", True),
    "TOOL_UNAVAILABLE": ("工具端暂不可用。稍后再试，或先向用户说明。", True),
}


class ToolError(Exception):
    # Carries a stable code + structured field errors back to the model.
    def __init__(self, code: str, message: str, *, hint: str | None = None, retryable: bool | None = None, fields: dict | None = None):
        super().__init__(message)
        self.code = code
        self.message = message
        default_hint, default_retry = _CODES.get(code, ("", True))
        self.hint = hint if hint is not None else default_hint
        self.retryable = default_retry if retryable is None else retryable
        self.fields = fields or {}


def _ok(data):
    return {"ok": True, "data": data}


# H-07: in-process async draft handles (draft_plan/draft_catalog).
# NO new persisted fields: results live only in this table for the
# process lifetime; a restart drops pending handles exactly like the
# pool futures they wrap. get_job_status(job_id) reads back the row.
_DRAFT_HANDLES: dict = {}
import threading as _threading
_DRAFT_HANDLES_LOCK = _threading.Lock()


def _new_draft_handle(kind: str, wid: str) -> str:
    import uuid as _uuid
    job_id = f"draft_{_uuid.uuid4().hex[:16]}"
    with _DRAFT_HANDLES_LOCK:
        _DRAFT_HANDLES[job_id] = {"kind": kind, "wid": wid, "status": "running", "data": None, "error": None}
    return job_id


def _finish_draft_handle(job_id: str, data: dict | None = None, error: str | None = None) -> None:
    with _DRAFT_HANDLES_LOCK:
        row = _DRAFT_HANDLES.get(job_id)
        if row is None:
            return
        if error is not None:
            row["status"] = "failed"
            row["error"] = error
        else:
            row["status"] = "complete"
            row["data"] = data


def _err(exc: ToolError):
    e = {"code": exc.code, "message": exc.message, "hint": exc.hint, "retryable": exc.retryable}
    if exc.fields:
        e["field_errors"] = exc.fields
    return {"ok": False, "error": e}


def _fail(code: str, message: str, **kw):
    return _err(ToolError(code, message, **kw))


# --- parameter helpers ------------------------------------------------------

def _require_wid(params: dict) -> str:
    wid = schema.clean_str(params.get("wid", ""), 96)
    if not wid or not schema.ID_RX.fullmatch(wid):
        raise ToolError("VALIDATION_FAILED", "缺少或无效的 wid。", fields={"wid": "必填，且必须是工具返回过的作品编号"})
    return wid


def _load(ctx, wid: str) -> dict:
    try:
        rec, _tok = pipeline.load_record(ctx, wid)
    except pipeline.PipelineError:
        raise ToolError("WALLPAPER_NOT_FOUND", f"作品 {wid} 不存在。")
    return rec


def _refs(ctx, params: dict, wid: str) -> list[str]:
    raw = params.get("reference_wids") or params.get("referenceWid") or []
    if not isinstance(raw, list):
        raw = []
    out = []
    for r in raw[:8]:
        r = schema.clean_str(r, 96)
        if r and schema.ID_RX.fullmatch(r):
            # Existence checked so a hallucinated ref fails loudly; the
            # target itself listed as a reference is an explicit error, not
            # silently dropped.
            if not pipeline.wallpaper_file(ctx, r).is_file():
                raise ToolError("WALLPAPER_NOT_FOUND", f"引用作品 {r} 不存在。")
            if r == wid:
                raise ToolError("REFERENCE_READONLY", f"作品 {wid} 在 reference_wids 中，只能作参考引用，不能推进。")
            if r not in out:
                out.append(r)
    return out


def _ensure_not_ref(wid: str, ref_wids: list[str]):
    if wid in ref_wids:
        raise ToolError("REFERENCE_READONLY", f"作品 {wid} 在 reference_wids 中，只能作参考引用，不能推进。")


def _busy(rec: dict) -> bool:
    jobs = rec.get("jobs", {})
    if jobs.get("draft", {}).get("status") == "running":
        return True
    if jobs.get("concept", {}).get("status") == "running":
        return True
    if jobs.get("build", {}).get("status") == "running":
        return True
    return any(t.get("status") == "running" for t in rec.get("threads") or [])


def _job_status(ctx, wid: str, rec: dict) -> dict:
    jobs = rec.get("jobs", {})
    rows = pipeline.build_job_history(rec)
    running = [r for r in rows if r.get("status") == "running"]
    latest = rows[-1] if rows else {}
    artifacts = []
    for c in rec.get("concepts") or []:
        if c.get("image"):
            artifacts.append({"kind": "concept", "role": c.get("role", ""), "image": c["image"]})
    job = {
        "wid": wid,
        "stage": rec.get("stage"),
        "version": rec.get("version"),
        "running": running,
        "latest": latest,
        "artifacts": artifacts,
    }
    return job


def _newest_by_updated(ctx) -> list[dict]:
    items = pipeline.get(ctx, "list", {}).get("items", [])
    # get("list") already sorts; keep that order (action_needed first).
    return items


# --- patch helpers (structured, no sub-model) -------------------------------

_PLAN_PATCH_KEYS = ("attributes", "plan")
_CATALOG_PATCH_KEYS = ("aspect_note", "supported_aspects", "tags", "archived_paths")
_ATTR_KEYS = ("render_stack", "art_style", "category", "interaction_mode", "capabilities", "target_aspects", "mood", "requires_action_image")
_PLAN_KEYS = ("title", "subtitle", "composition", "motion", "storyboard", "linkages", "references", "open_questions")
_TAG_KEYS = ("style", "subject", "features", "mood")


def _merged_plan_patch(wid: str, rec: dict, patch: dict) -> tuple[dict, dict]:
    """Merge a partial {attributes?, plan?} patch (only these keys allowed)
    over the current values, then normalize via schema. Unpassed fields —
    notably ``references`` — keep their current values."""
    if not isinstance(patch, dict) or not patch:
        raise ToolError("VALIDATION_FAILED", "patch 不能为空。", fields={"patch": "必填对象，如 {attributes:{mood:...}, plan:{composition:...}}"})
    extra = sorted(set(patch) - set(_PLAN_PATCH_KEYS))
    if extra:
        raise ToolError("VALIDATION_FAILED", f"patch 含不允许的键：{', '.join(extra)}。", fields={"patch": f"仅允许 {', '.join(_PLAN_PATCH_KEYS)}"})
    attrs_patch = patch.get("attributes") or {}
    plan_patch = patch.get("plan") or {}
    if not isinstance(attrs_patch, dict) or not isinstance(plan_patch, dict):
        raise ToolError("VALIDATION_FAILED", "patch.attributes / patch.plan 必须是对象。", fields={"patch": "attributes 与 plan 的值都是部分字段对象"})
    extra_a = sorted(set(attrs_patch) - set(_ATTR_KEYS))
    if extra_a:
        raise ToolError("VALIDATION_FAILED", f"patch.attributes 含不允许的键：{', '.join(extra_a)}。", fields={"patch.attributes": f"仅允许 {', '.join(_ATTR_KEYS)}"})
    extra_p = sorted(set(plan_patch) - set(_PLAN_KEYS))
    if extra_p:
        raise ToolError("VALIDATION_FAILED", f"patch.plan 含不允许的键：{', '.join(extra_p)}。", fields={"patch.plan": f"仅允许 {', '.join(_PLAN_KEYS)}"})
    try:
        new_attrs = schema.normalize_attributes({**copy.deepcopy(rec["attributes"]), **copy.deepcopy(attrs_patch)})
        new_plan = schema.normalize_plan(wid, {**copy.deepcopy(rec["plan"]), **copy.deepcopy(plan_patch)})
    except ValueError as exc:
        raise ToolError("VALIDATION_FAILED", str(exc), fields={"patch": str(exc)})
    return new_attrs, new_plan


def _merged_catalog_patch(rec: dict, patch: dict) -> dict:
    """Merge a partial catalog patch over the current catalog, then normalize.

    Allowed keys mirror ``schema.normalize_catalog`` input shape (see
    worldwallpaper-catalog skill): aspect_note / supported_aspects / tags /
    archived_paths. ``confirmed`` is deliberately not patchable here — final
    confirmation stays behind the human confirm-catalog gate.
    """
    if not isinstance(patch, dict) or not patch:
        raise ToolError("VALIDATION_FAILED", "patch 不能为空。", fields={"patch": "必填对象，如 {aspect_note:..., tags:{mood:[...]}}"})
    extra = sorted(set(patch) - set(_CATALOG_PATCH_KEYS))
    if extra:
        raise ToolError("VALIDATION_FAILED", f"patch 含不允许的键：{', '.join(extra)}。", fields={"patch": f"仅允许 {', '.join(_CATALOG_PATCH_KEYS)}（confirmed 不可通过 patch 自证定稿）"})
    current = rec.get("catalog") or {}
    merged: dict = {
        "confirmed": bool(current.get("confirmed", False)),
        "aspect_note": current.get("aspect_note", ""),
        "supported_aspects": copy.deepcopy(current.get("supported_aspects") or []),
        "tags": {k: list((current.get("tags") or {}).get(k) or []) for k in _TAG_KEYS},
        "archived_paths": list(current.get("archived_paths") or []),
    }
    by_id = {item["id"]: dict(item) for item in merged["supported_aspects"] if isinstance(item, dict) and item.get("id")}
    aspects_patch = patch.get("supported_aspects")
    if aspects_patch is not None:
        if not isinstance(aspects_patch, list):
            raise ToolError("VALIDATION_FAILED", "patch.supported_aspects 必须是数组。", fields={"patch.supported_aspects": "元素如 {id:'9:20', enabled:true}"})
        for item in aspects_patch:
            if not isinstance(item, dict) or item.get("id") not in schema.ASPECT_IDS:
                raise ToolError("VALIDATION_FAILED", "patch.supported_aspects 元素 id 不合法。", fields={"patch.supported_aspects": f"id 只能取 {sorted(schema.ASPECT_IDS)}"})
            prev = by_id.get(item["id"], {"id": item["id"]})
            merged_aspect = {**prev}
            if "enabled" in item:
                merged_aspect["enabled"] = bool(item["enabled"])
            # M7: patch may NOT self-certify `verified`; it only survives
            # from the current record (real check results / human gates).
            # Ignore any patch-supplied verified value.
            by_id[item["id"]] = merged_aspect
        merged["supported_aspects"] = list(by_id.values())
    if "aspect_note" in patch:
        if not isinstance(patch["aspect_note"], str):
            raise ToolError("VALIDATION_FAILED", "patch.aspect_note 必须是字符串。", fields={"patch.aspect_note": "适配说明文本"})
        merged["aspect_note"] = patch["aspect_note"]
    tags_patch = patch.get("tags")
    if tags_patch is not None:
        if not isinstance(tags_patch, dict):
            raise ToolError("VALIDATION_FAILED", "patch.tags 必须是对象。", fields={"patch.tags": "如 {style:[...], subject:[...], features:[...], mood:[...]}"})
        extra_t = sorted(set(tags_patch) - set(_TAG_KEYS))
        if extra_t:
            raise ToolError("VALIDATION_FAILED", f"patch.tags 含不允许的键：{', '.join(extra_t)}。", fields={"patch.tags": f"仅允许 {', '.join(_TAG_KEYS)}"})
        for key in _TAG_KEYS:
            if key in tags_patch:
                value = tags_patch[key]
                if not isinstance(value, list):
                    raise ToolError("VALIDATION_FAILED", f"patch.tags.{key} 必须是数组。", fields={f"patch.tags.{key}": "标签字符串数组"})
                merged["tags"][key] = list(value)
    if "archived_paths" in patch:
        value = patch["archived_paths"]
        if not isinstance(value, list):
            raise ToolError("VALIDATION_FAILED", "patch.archived_paths 必须是数组。", fields={"patch.archived_paths": "路径字符串数组"})
        merged["archived_paths"] = list(value)
    try:
        return schema.normalize_catalog(merged, rec["attributes"], rec["plan"], rec.get("delivery"))
    except ValueError as exc:
        raise ToolError("VALIDATION_FAILED", str(exc), fields={"patch": str(exc)})


def _reject_legacy_instruction(params: dict, tool: str):
    if params.get("instruction") is not None:
        raise ToolError(
            "VALIDATION_FAILED",
            f"{tool} 已改为结构化 patch，不再接受 instruction。",
            hint="先 load_skill 加载领域规范，再用结构化 patch（见工具 schema）落盘；需要生成候选稿时改用显式 draft_* 工具。",
            fields={"instruction": "已移除：改用 patch / draft_*"},
        )


# --- skills (externalized craft rules) --------------------------------------
# Two-level skill feeding: list_skills exposes only name+description
# (injected into the system prompt); load_skill returns the full SKILL.md
# body on demand. Only project skills under .agents/skills are exposed —
# no free file path is accepted as a parameter.

def _skill_base(ctx) -> Path:
    # Skill *catalog* tools are read-only: always describe the repo skills
    # shipped with the product (.agents/skills under STUDIO), even in demo
    # mode where project_skills() points at an empty temp scaffold (that
    # scaffold is for *writable* project skills, not this read catalog).
    return projects.STUDIO / ".agents" / "skills"


# H-05: only project-domain skills enter the agent catalog. Basis: the
# agent crafts wallpapers — its skill surface is the studio's own
# .agents/skills shipped with the product for that craft. Unrelated
# global skills that merely happen to live in the same directory (e.g.
# wsl-borrow-windows-env, a host-env helper) must not pollute the model
# catalog or satisfy craft guards. A new project skill joins by being
# one of these prefixes or an exact name below — explicit, never globbed.
_PROJECT_SKILL_PREFIXES = ("wallpaper-", "worldwallpaper-")
_PROJECT_SKILL_NAMES = frozenset({
    "wallpaper-concept-art",
    "worldwallpaper-authoring",
    "worldwallpaper-catalog",
    "worldwallpaper-evolution",
    "worldwallpaper-planning",
})


def _skill_catalog(ctx) -> list[dict]:
    base = _skill_base(ctx)
    out: list[dict] = []
    if not base.is_dir():
        return out
    for path in sorted(base.glob("*/SKILL.md")):
        if not path.is_file():
            continue
        name = path.parent.name
        # H-05 allowlist filter (see basis above): directory name and the
        # frontmatter name must both be project-domain.
        if name not in _PROJECT_SKILL_NAMES and not name.startswith(_PROJECT_SKILL_PREFIXES):
            continue
        try:
            body = path.read_text("utf-8-sig")
        except (OSError, UnicodeError):
            body = ""
        fm_name = skills_mod.field(body, "name", name)
        if fm_name not in _PROJECT_SKILL_NAMES and not fm_name.startswith(_PROJECT_SKILL_PREFIXES):
            continue
        # H-05: catalog descriptions are short lines (<=200 chars); the
        # full body still loads via load_skill on demand.
        description = skills_mod.field(body, "description", "")
        description = " ".join(description.split())
        if len(description) > 200:
            description = description[:200]
        out.append({
            "name": fm_name,
            "description": description,
            "path": f".agents/skills/{name}/SKILL.md",
        })
    # Stable order (also the catalog's cache-friendly prefix order).
    out.sort(key=lambda item: item["name"])
    return out


def list_skills(ctx, params: dict, conversation_id: str) -> dict:
    return _ok({"skills": _skill_catalog(ctx)})


def _normalize_skill_name(raw: str) -> str:
    """H-05 unified id: accept bare names and ``scope/name`` (the format
    skills.py entries() emits and the UI passes in skill_refs), strip the
    scope prefix; the bare name is the canonical key everywhere."""
    text = (raw or "").strip()
    if "/" in text:
        _scope, _sep, rest = text.partition("/")
        text = rest
    return text


def load_skill(ctx, params: dict, conversation_id: str) -> dict:
    raw = schema.clean_str(params.get("name", ""), 120)
    name = _normalize_skill_name(raw)
    if not name or not re.fullmatch(r"[a-z0-9][a-z0-9_-]{0,79}", name) or "\\" in name or ".." in name:
        raise ToolError("VALIDATION_FAILED", "技能 name 不合法。", fields={"name": "只能是 list_skills 返回过的技能名，不接受路径"})
    base = _skill_base(ctx)
    catalog = {item["name"]: item for item in _skill_catalog(ctx)}
    item = catalog.get(name)
    if item is None:
        raise ToolError("VALIDATION_FAILED", f"技能 {name} 不存在。", hint="先调用 list_skills 查看可用技能目录，再用返回的 name 调用 load_skill。", fields={"name": "未知技能名"})
    path = base / item["path"].removeprefix(".agents/skills/").removesuffix("/SKILL.md") / "SKILL.md"
    try:
        resolved = path.resolve()
        if not resolved.is_file() or not resolved.is_relative_to(base.resolve()):
            raise ToolError("VALIDATION_FAILED", "技能文件不可用。", fields={"name": "技能文件缺失"})
        body = resolved.read_text("utf-8-sig")
    except OSError:
        raise ToolError("VALIDATION_FAILED", "技能文件读取失败。", fields={"name": "技能文件缺失"})
    return _ok({"name": name, "instruction": body, "path": item["path"]})


# --- tools ------------------------------------------------------------------

def list_wallpapers(ctx, params: dict, conversation_id: str) -> dict:
    items = _newest_by_updated(ctx)
    query = schema.clean_str(params.get("query", ""), 200).lower()
    stage = schema.clean_str(params.get("stage", ""), 64)
    out = []
    for s in items:
        if stage and s.get("stage") != stage:
            continue
        if query and query not in (s.get("title", "") + s.get("subtitle", "") + s.get("id", "")).lower():
            continue
        out.append({
            "wid": s["id"],
            "title": s.get("title", ""),
            "subtitle": s.get("subtitle", ""),
            "stage": s.get("stage"),
            "version": s.get("version"),
            "updated": s.get("updated"),
            "action_needed": bool(s.get("action_needed")),
            "pending_count": s.get("pending_count", 0),
        })
    return _ok({"wallpapers": out[:60], "count": len(out)})


def get_wallpaper(ctx, params: dict, conversation_id: str) -> dict:
    wid = _require_wid(params)
    rec = _load(ctx, wid)
    data = {
        "wid": wid,
        "stage": rec.get("stage"),
        "version": rec.get("version"),
        "plan_digest": rec.get("plan_digest", ""),
        "attributes": rec.get("attributes"),
        "plan": rec.get("plan"),
        "concepts": [{"role": c.get("role"), "title": c.get("title", ""), "plan_version": c.get("plan_version"), "digest_match": c.get("plan_digest") == rec.get("plan_digest")} for c in rec.get("concepts") or []],
        "jobs": rec.get("jobs"),
        "pending_interactions": pipeline.derive_pending_interactions(ctx, wid, rec, None),
        "pending_queue": rec.get("pending_queue") or [],
    }
    # H-06: optional fields subset. Default (absent) is the full payload.
    # The judge keys wid/stage/version/plan_digest are ALWAYS present so
    # a fields-limited read can still drive revise_plan preconditions.
    fields = params.get("fields")
    if isinstance(fields, list) and fields:
        wanted = {schema.clean_str(f, 64) for f in fields if isinstance(f, str)}
        keep = wanted | {"wid", "stage", "version", "plan_digest"}
        data = {k: v for k, v in data.items() if k in keep}
    return _ok(data)


def create_wallpaper(ctx, params: dict, conversation_id: str) -> dict:
    idea = schema.clean_str(params.get("idea", ""), 4000)
    if not idea:
        raise ToolError("VALIDATION_FAILED", "idea 不能为空。", fields={"idea": "必填，写成可直接创建的一句话创作意图"})
    refs = []
    for r in (params.get("references") or [])[:8]:
        if not isinstance(r, dict):
            continue
        url = schema.clean_str(r.get("url", ""), 4000)
        if url:
            refs.append({"kind": "visual", "url": url, "title": schema.clean_str(r.get("title", ""), 240), "borrow": schema.clean_str(r.get("borrow", ""), 2000), "image": ""})
    try:
        skill_refs = pipeline.validate_skill_refs(ctx, params.get("skill_refs"))
    except Exception as exc:
        raise ToolError("VALIDATION_FAILED", str(exc), fields={"skill_refs": str(exc)})
    initial_patch = params.get("initial_patch")
    if initial_patch is not None and not isinstance(initial_patch, dict):
        raise ToolError("VALIDATION_FAILED", "initial_patch 必须是对象。", fields={"initial_patch": "如 {attributes:{...}, plan:{...}}"})
    # When the main model already produced a plan (initial_patch), never let a
    # ghost async draft overwrite it: start_draft=False + apply patch below.
    suppress_draft = initial_patch is not None or params.get("suppress_auto_draft") is True
    # M6: pre-validate initial_patch against a scratch record before landing
    # anything, so a bad patch cannot leave a half-created archive behind.
    scratch_wid = None
    if initial_patch is not None:
        scratch_wid = schema.make_slug(schema.clean_str(params.get("explicit_id", ""), 80) or f"wp_{schema.now_iso()[:10]}")
        # Build a minimal scratch attrs/plan to run the real merge validator.
        scratch_rec = {
            "attributes": schema.normalize_attributes({}),
            "plan": schema.normalize_plan(scratch_wid, {}),
        }
        _merged_plan_patch(scratch_wid, scratch_rec, initial_patch)
    # Phase A (FINAL §5/A2): snapshot the wid set BEFORE creation so we
    # can tell a fresh record from a pre-existing one honestly, without
    # re-deriving pipeline.create_from_idea's slug rules (Chinese ideas
    # take the wp_<random> branch, which a re-derivation cannot predict).
    _before_ids = set()
    try:
        _wd = ctx.data / "wallpapers"
        if _wd.is_dir():
            _before_ids = {f.stem for f in _wd.glob("*.json")}
    except Exception:
        _before_ids = set()
    # Pass an explicit_id through when supplied so the derived slug is
    # deterministic (existing scratch-validation key); otherwise the
    # idea-derived/random slug rules in pipeline apply unchanged.
    _explicit_id = schema.clean_str(params.get("explicit_id", ""), 80)
    created = pipeline.create_from_idea(ctx, idea, _explicit_id, None, start_draft=not suppress_draft)
    wid = created["id"]
    was_created = wid not in _before_ids
    _pre_existing = not was_created
    path = pipeline.wallpaper_file(ctx, wid)
    from .server import record_lock
    with record_lock(path):
        rec, _ = pipeline.load_record(ctx, wid)
        rec["plan"]["references"] = list(rec["plan"].get("references") or [])
        seen = {r.get("url") for r in rec["plan"]["references"]}
        for r in refs:
            if r["url"] not in seen:
                rec["plan"]["references"].append(r)
        # Phase A (FINAL §5/A2): a fresh-create initial_patch must never
        # overwrite a pre-existing record. On reuse, references may still
        # be appended (additive, URL-deduped) but the plan patch is
        # refused with an explicit conflict instead of silently landing.
        patch_refused = False
        if initial_patch is not None:
            if _pre_existing:
                patch_refused = True
            else:
                new_attrs, new_plan = _merged_plan_patch(wid, rec, initial_patch)
                rec["attributes"] = new_attrs
                rec["plan"] = new_plan
                rec["version"] = int(rec.get("version", 1)) + 1
                rec["history"] = (rec.get("history") or []) + [{"at": schema.now_iso(), "action": "agent-patch", "version": rec["version"], "note": "create_wallpaper initial_patch"}]
        if refs or (initial_patch is not None and not patch_refused):
            pipeline.save_record(path, rec)
    rec = _load(ctx, wid)
    pend = pipeline.derive_pending_interactions(ctx, wid, rec, None)
    # draft_started is explicit: True only when an async draft may still run
    # and could overwrite the skeleton — never silent.
    draft_started = bool(rec.get("jobs", {}).get("draft", {}).get("status") == "running")
    # Phase A (FINAL §5/A2): do NOT bind the conversation pointer here.
    # Tool execution must not implicitly steal the UI pointer; the
    # gateway moves it afterwards only when it still matches this turn's
    # hint (FINAL §4.8). Routing never depends on the pointer.
    return _ok({
        "wid": wid,
        "created": bool(was_created),
        "patch_refused_existing": bool(_pre_existing and initial_patch is not None),
        "stage": rec.get("stage"),
        "version": rec.get("version"),
        "plan_digest": rec.get("plan_digest", ""),
        "title": (rec.get("plan") or {}).get("title", ""),
        "needs_approval": bool(pend),
        "pending_interactions": pend,
        "draft_started": draft_started,
    })


def _expected_version(params: dict) -> int | None:
    # Phase A (FINAL §5/A2, written-dead): optional optimistic lock.
    # Absent/invalid means "no expectation" (legacy behaviour); a present
    # integer is compared against the locked fresh record's version.
    raw = params.get("expected_version")
    if raw is None:
        return None
    try:
        v = int(raw)
    except (TypeError, ValueError):
        raise ToolError("VALIDATION_FAILED", "expected_version 必须是整数。", fields={"expected_version": "先 get_wallpaper 读取最新 version 再填入"})
    return v if v >= 1 else None


def _check_expected_version(fresh: dict, expected: int | None, wid: str) -> None:
    if expected is None:
        return
    current = int(fresh.get("version", 1) or 1)
    if current != expected:
        raise ToolError(
            "VERSION_CONFLICT",
            f"作品 {wid} 已变更（当前 version={current}，期望 version={expected}），拒绝套用旧基线补丁。",
            hint="先用 get_wallpaper 读取最新 version/plan_digest，基于最新基线重新生成 patch 后再试；同一字段冲突交用户裁决。",
            fields={"expected_version": f"期望 {expected}，当前 {current}"},
        )


def revise_plan(ctx, params: dict, conversation_id: str) -> dict:
    wid = _require_wid(params)
    _reject_legacy_instruction(params, "revise_plan")
    patch = params.get("patch")
    expected_version = _expected_version(params)
    rec = _load(ctx, wid)
    refs = _refs(ctx, params, wid)
    _ensure_not_ref(wid, refs)
    if rec.get("stage") not in ("planning",):
        raise ToolError("STAGE_NOT_ALLOWED", f"当前阶段 {rec.get('stage')} 不能直接修订规划；需要先回退到 planning。请先 get_wallpaper 确认，或向用户说明需回退。")
    if _busy(rec):
        raise ToolError("JOB_RUNNING", "已有任务运行中，先用 get_job_status 查询状态。")
    if rec.get("pending_queue"):
        raise ToolError("NEEDS_APPROVAL", "存在未处理排队意见，先处理或删除排队消息再修订规划。")
    old_attrs = copy.deepcopy(rec["attributes"])
    old_plan = copy.deepcopy(rec["plan"])
    path = pipeline.wallpaper_file(ctx, wid)
    from .server import record_lock
    with record_lock(path):
        fresh, _ = pipeline.load_record(ctx, wid)
        # Re-check gates against the fresh record under lock (TOCTOU guard).
        if fresh.get("stage") not in ("planning",):
            raise ToolError("STAGE_NOT_ALLOWED", f"当前阶段 {fresh.get('stage')} 不能直接修订规划；需要先回退到 planning。")
        if _busy(fresh):
            raise ToolError("JOB_RUNNING", "已有任务运行中，先用 get_job_status 查询状态。")
        if fresh.get("pending_queue"):
            raise ToolError("NEEDS_APPROVAL", "存在未处理排队意见，先处理或删除排队消息再修订规划。")
        _check_expected_version(fresh, expected_version, wid)
        new_attrs, new_plan = _merged_plan_patch(wid, fresh, patch)
        fresh["attributes"] = new_attrs
        fresh["plan"] = new_plan
        fresh["version"] = int(fresh.get("version", 1)) + 1
        fresh["history"] = (fresh.get("history") or []) + [{"at": schema.now_iso(), "action": "agent-patch", "version": fresh["version"], "note": "revise_plan patch"}]
        saved, _tok = pipeline.save_record(path, fresh)
    pend = pipeline.derive_pending_interactions(ctx, wid, saved, None)
    return _ok({
        "wid": wid,
        "version": saved.get("version"),
        "plan_digest": saved.get("plan_digest", ""),
        "changes": chat_threads.diff_plan(old_attrs, old_plan, saved["attributes"], saved["plan"]),
        "needs_approval": bool(pend),
        "pending_interaction": pend[0] if pend else None,
    })


def draft_plan(ctx, params: dict, conversation_id: str) -> dict:
    raw_wid = schema.clean_str(params.get("wid", ""), 96)
    idea = schema.clean_str(params.get("idea", ""), 4000)
    instruction = schema.clean_str(params.get("instruction", ""), 4000)
    if raw_wid and idea:
        raise ToolError("VALIDATION_FAILED", "draft_plan 只能二选一：idea（新建）或 wid+instruction（修订）。", fields={"idea": "与 wid 二选一", "wid": "与 idea 二选一"})
    if raw_wid:
        if not instruction:
            raise ToolError("VALIDATION_FAILED", "instruction 不能为空。", fields={"instruction": "修订模式必填，自然语言写清要改什么"})
    elif idea:
        instruction = idea
    else:
        raise ToolError("VALIDATION_FAILED", "缺少 idea 或 wid+instruction。", fields={"idea": "新建场景必填", "wid": "修订场景必填（须与 instruction 一起）", "instruction": "修订场景必填"})
    if raw_wid:
        wid = _require_wid({"wid": raw_wid})
        rec = _load(ctx, wid)
        _refs(ctx, params, wid)
        if rec.get("stage") not in ("planning",):
            raise ToolError("STAGE_NOT_ALLOWED", f"当前阶段 {rec.get('stage')} 不能起草规划修订；请先确认阶段。")
        job_id = _new_draft_handle("draft_plan", wid)
        rec_snapshot = copy.deepcopy(rec)

        def _work_rev():
            try:
                new_attrs, new_plan, reply = pipeline.draft_plan_candidate(ctx, rec=rec_snapshot, instruction=instruction)
                _finish_draft_handle(job_id, {"wid": wid, "attributes": new_attrs, "plan": new_plan, "reply_summary": reply})
            except pipeline.PipelineError as exc:
                _finish_draft_handle(job_id, error=str(exc))
            except Exception as exc:  # keep the handle terminal, never stuck running
                _finish_draft_handle(job_id, error=f"草稿生成失败：{exc}")

        pipeline.DRAFT_POOL.submit(_work_rev)
        return _ok({"wid": wid, "job_id": job_id, "status": "running", "pending": True})
    job_id = _new_draft_handle("draft_plan", "")

    def _work_new():
        try:
            new_attrs, new_plan, reply = pipeline.draft_plan_candidate(ctx, idea=idea)
            _finish_draft_handle(job_id, {"attributes": new_attrs, "plan": new_plan, "reply_summary": reply})
        except pipeline.PipelineError as exc:
            _finish_draft_handle(job_id, error=str(exc))
        except Exception as exc:
            _finish_draft_handle(job_id, error=f"草稿生成失败：{exc}")

    pipeline.DRAFT_POOL.submit(_work_new)
    return _ok({"job_id": job_id, "status": "running", "pending": True})


def generate_concept(ctx, params: dict, conversation_id: str) -> dict:
    wid = _require_wid(params)
    prompt = schema.clean_str(params.get("prompt", ""), 12000)
    if not prompt:
        raise ToolError("VALIDATION_FAILED", "prompt 不能为空。", hint="先 load_skill 加载 wallpaper-concept-art，再拼好生图提示词传入 prompt；prompt 正文请写完整（主体、取景、画面要求），工具只会加固定的竖屏格式前缀。", fields={"prompt": "必填：主模型拼好的生图提示词"})
    rec = _load(ctx, wid)
    refs = _refs(ctx, params, wid)
    _ensure_not_ref(wid, refs)
    if rec.get("stage") != "concept":
        raise ToolError("STAGE_NOT_ALLOWED", f"当前阶段 {rec.get('stage')} 不能生成概念图；概念图只能在用户确认文字规划后生成（见 get_wallpaper 的 pending_interactions）。请向用户说明需先确认规划并停止此处。")
    if _busy(rec):
        raise ToolError("JOB_RUNNING", "已有任务运行中，先用 get_job_status 查询状态，不要重复启动。")
    roles_param = params.get("roles")
    if roles_param is None:
        roles = ["概念图", "动作图"] if rec.get("attributes", {}).get("requires_action_image") else ["概念图"]
    else:
        if not isinstance(roles_param, list) or not roles_param:
            raise ToolError("VALIDATION_FAILED", "roles 必须是非空数组。", fields={"roles": "如 ['概念图'] 或 ['概念图', '动作图']"})
        roles = []
        for r in roles_param:
            r = schema.clean_str(r, 32)
            if r not in ("概念图", "动作图"):
                raise ToolError("VALIDATION_FAILED", f"roles 元素不合法：{r}。", fields={"roles": "概念图 | 动作图"})
            if r not in roles:
                roles.append(r)
    path = pipeline.wallpaper_file(ctx, wid)
    import workbench.server as _server_mod
    with _server_mod.record_lock(path):
        fresh, _ = pipeline.load_record(ctx, wid)
        if fresh.get("stage") != "concept":
            raise ToolError("STAGE_NOT_ALLOWED", f"当前阶段 {fresh.get('stage')} 不能生成概念图；概念图只能在用户确认文字规划后生成。请向用户说明需先确认规划并停止此处。")
        if _busy(fresh):
            raise ToolError("JOB_RUNNING", "已有任务运行中，先用 get_job_status 查询状态，不要重复启动。")
        tid, mid = chat_threads.start_turn(fresh, "concept", user_text="生成概念图", initial_step="工具触发概念图生成…")
        pipeline.save_record(path, fresh)
        digest = fresh.get("plan_digest", "")
    if ctx.demo:
        chat_threads.finish_turn(ctx, wid, tid, mid, "演示模式已更新概念图方向（未实际生图）。", changes=[{"label": "排队意见", "detail": "生成概念图"}])
        job = _load(ctx, wid).get("jobs", {}).get("concept", {})
        return _ok({"wid": wid, "job_id": job.get("id", ""), "thread_id": tid, "status": job.get("status", "complete"), "roles": roles, "plan_digest": digest, "demo": True})
    pipeline.CONCEPT_POOL.submit(pipeline._run_concept_generation, ctx, wid, digest, roles, "", tid, mid, prompt_override=prompt)
    job = _load(ctx, wid).get("jobs", {}).get("concept", {})
    return _ok({"wid": wid, "job_id": job.get("id", ""), "thread_id": tid, "status": job.get("status", "running"), "roles": roles, "plan_digest": digest, "pending": True})


def build_wallpaper(ctx, params: dict, conversation_id: str) -> dict:
    wid = _require_wid(params)
    rec = _load(ctx, wid)
    refs = _refs(ctx, params, wid)
    _ensure_not_ref(wid, refs)
    if rec.get("stage") not in ("concept", "implementation"):
        raise ToolError("STAGE_NOT_ALLOWED", f"当前阶段 {rec.get('stage')} 不能启动实施；实施需要先由用户确认规划、生成概念图并确认概念图。请向用户说明缺少的确认并停止此处。")
    # M8 gates (checked here at tool layer, mirroring direct endpoints):
    # _launch_build_worker does NOT check pending_queue or a pending
    # approve-concept interaction — it unconditionally starts the build.
    # Direct approve-concept (pipeline.py:2548) asserts _assert_no_unhandled_queue.
    if rec.get("pending_queue"):
        raise ToolError("NEEDS_APPROVAL", "存在未处理排队意见，先处理或删除排队消息再启动实施。")
    if rec.get("stage") == "concept":
        pend = pipeline.derive_pending_interactions(ctx, wid, rec, None)
        if any(p.get("kind") == "approve-concept" for p in pend):
            raise ToolError("NEEDS_APPROVAL", "概念图等待用户确认，不能代为确认启动实施。请向用户说明待确认的概念图并停止此处。")
        has_main = any(c.get("role") == "概念图" and c.get("plan_digest") == rec.get("plan_digest") for c in rec.get("concepts") or [])
        if not has_main:
            raise ToolError("NEEDS_APPROVAL", "尚无与当前 plan_digest 匹配的概念图，不能启动实施。请先 generate_concept 并等待用户确认。")
    if _busy(rec) and rec.get("jobs", {}).get("build", {}).get("status") == "running":
        raise ToolError("JOB_RUNNING", "实施任务正在运行，先用 get_job_status 查询，不要重复启动。")
    note = schema.clean_str(params.get("note", ""), 4000)
    rec2, tid = pipeline._launch_build_worker(ctx, wid, rec, note=note)
    job = rec2.get("jobs", {}).get("build", {})
    pend = pipeline.derive_pending_interactions(ctx, wid, rec2, None)
    return _ok({
        "wid": wid,
        "job_id": job.get("id", ""),
        "thread_id": tid,
        "status": job.get("status", "running"),
        "stage": rec2.get("stage"),
        "version": rec2.get("version"),
        "pending": job.get("status") == "running",
        "pending_interactions": pend,
    })


def revise_catalog(ctx, params: dict, conversation_id: str) -> dict:
    wid = _require_wid(params)
    _reject_legacy_instruction(params, "revise_catalog")
    patch = params.get("patch")
    expected_version = _expected_version(params)
    rec = _load(ctx, wid)
    if rec.get("stage") != "tagging":
        raise ToolError("STAGE_NOT_ALLOWED", f"当前阶段 {rec.get('stage')} 不能修订标签；请先完成实施与测试进入 tagging。")
    if _busy(rec):
        raise ToolError("JOB_RUNNING", "已有任务运行中，先用 get_job_status 查询状态。")
    old_cat = copy.deepcopy(rec.get("catalog"))
    path = pipeline.wallpaper_file(ctx, wid)
    from .server import record_lock
    with record_lock(path):
        fresh, _ = pipeline.load_record(ctx, wid)
        if fresh.get("stage") != "tagging":
            raise ToolError("STAGE_NOT_ALLOWED", f"当前阶段 {fresh.get('stage')} 不能修订标签；请先完成实施与测试进入 tagging。")
        if _busy(fresh):
            raise ToolError("JOB_RUNNING", "已有任务运行中，先用 get_job_status 查询状态。")
        _check_expected_version(fresh, expected_version, wid)
        new_cat = _merged_catalog_patch(fresh, patch)
        # Same floor as confirm-catalog (pipeline post): >=1 aspect enabled.
        if not any(item["enabled"] for item in new_cat["supported_aspects"]):
            raise ToolError("VALIDATION_FAILED", "请至少启用一项适配比例。", fields={"patch.supported_aspects": "至少一项 enabled=true"})
        if sum(len(v) for v in (new_cat.get("tags") or {}).values()) == 0:
            raise ToolError("VALIDATION_FAILED", "请至少保留或添加一个标签。", fields={"patch.tags": "style/subject/features/mood 至少非空一项"})
        fresh["catalog"] = new_cat
        saved, _tok = pipeline.save_record(path, fresh)
    return _ok({"wid": wid, "catalog": saved.get("catalog"), "changes": chat_threads.diff_catalog(old_cat, saved.get("catalog"))})


def draft_catalog(ctx, params: dict, conversation_id: str) -> dict:
    wid = _require_wid(params)
    instruction = schema.clean_str(params.get("instruction", ""), 4000)
    if not instruction:
        raise ToolError("VALIDATION_FAILED", "instruction 不能为空。", fields={"instruction": "必填，自然语言写清要改什么"})
    rec = _load(ctx, wid)
    if rec.get("stage") != "tagging":
        raise ToolError("STAGE_NOT_ALLOWED", f"当前阶段 {rec.get('stage')} 不能起草标签；请先完成实施与测试进入 tagging。")
    job_id = _new_draft_handle("draft_catalog", wid)
    rec_snapshot = copy.deepcopy(rec)

    def _work_cat():
        try:
            new_cat, reply = pipeline.draft_catalog_candidate(ctx, rec_snapshot, instruction)
            _finish_draft_handle(job_id, {"wid": wid, "catalog": new_cat, "reply_summary": reply})
        except pipeline.PipelineError as exc:
            _finish_draft_handle(job_id, error=str(exc))
        except Exception as exc:
            _finish_draft_handle(job_id, error=f"草稿生成失败：{exc}")

    pipeline.DRAFT_POOL.submit(_work_cat)
    return _ok({"wid": wid, "job_id": job_id, "status": "running", "pending": True})


def run_checks(ctx, params: dict, conversation_id: str) -> dict:
    wid = _require_wid(params)
    mode = schema.clean_str(params.get("mode", ""), 32)
    if mode not in ("simulator", "device"):
        raise ToolError("VALIDATION_FAILED", "mode 必须是 simulator 或 device。", fields={"mode": "simulator | device"})
    rec = _load(ctx, wid)
    sha = rec.get("delivery", {}).get("sha", "")
    if rec.get("stage") not in ("implementation", "tagging", "archived"):
        raise ToolError("STAGE_NOT_ALLOWED", f"当前阶段 {rec.get('stage')} 尚无可测交付包；请先完成实施打包。")
    if not sha:
        raise ToolError("VALIDATION_FAILED", "尚无交付包 sha，无法运行实测。先 build_wallpaper 完成打包。", fields={"sha": "空"})
    if _busy(rec):
        raise ToolError("JOB_RUNNING", "已有任务运行中，先用 get_job_status 查询状态。")
    path = pipeline.wallpaper_file(ctx, wid)
    # M4: chat_threads.start_turn(rec, ...) mutates the passed-in dict in
    # memory and does NOT load/save itself (verified: chat_threads.py:45-105),
    # so the old lock-free _load copy was overwritten on save, dropping updates
    # and allowing duplicate starts. Re-load + re-check _busy under record_lock
    # (same pattern as revise_plan/generate_concept) before start_turn+save.
    from .server import record_lock
    with record_lock(path):
        rec, _ = pipeline.load_record(ctx, wid)
        if _busy(rec):
            raise ToolError("JOB_RUNNING", "已有任务运行中，先用 get_job_status 查询状态。")
        tid, mid = chat_threads.start_turn(rec, "implementation", user_text=f"实测（{mode}）", default_title="工具实测", initial_step=f"准备{'模拟器' if mode == 'simulator' else '真机'}实测…")
        pipeline.save_record(path, rec)
    if ctx.demo:
        chat_threads.finish_turn(ctx, wid, tid, mid, "演示模式不操作物理设备。")
        return _ok({"wid": wid, "mode": mode, "thread_id": tid, "status": "complete", "demo": True})
    pipeline.DRAFT_POOL.submit(pipeline._run_quick_check_in_chat, ctx, wid, mode, tid, mid)
    return _ok({"wid": wid, "mode": mode, "thread_id": tid, "status": "running", "pending": True})


def get_job_status(ctx, params: dict, conversation_id: str) -> dict:
    job_id = schema.clean_str(params.get("job_id", ""), 96)
    # H-07: draft handles resolve from the in-process table first (their
    # wid may be empty for create-mode drafts); record-backed jobs fall
    # through to the wid-scoped history below.
    if job_id.startswith("draft_"):
        with _DRAFT_HANDLES_LOCK:
            row = dict(_DRAFT_HANDLES.get(job_id) or {})
        if row:
            out = {"job_id": job_id, "kind": row.get("kind", ""), "status": row.get("status", "unknown"), "running": row.get("status") == "running"}
            if row.get("wid"):
                out["wid"] = row["wid"]
            if row.get("data") is not None:
                out["result"] = row["data"]
            if row.get("error"):
                out["error"] = row["error"]
            return _ok(out)
        return _fail("TOOL_UNAVAILABLE", f"草稿句柄 {job_id} 不存在或进程已重启丢失。", hint="重新调用 draft_plan/draft_catalog 获取新句柄。")
    wid = _require_wid(params)
    rec = _load(ctx, wid)
    status = _job_status(ctx, wid, rec)
    if job_id:
        rows = pipeline.build_job_history(rec)
        match = [r for r in rows if job_id in (r.get("id", "")) or job_id == r.get("kind", "")]
        status["requested"] = match
    return _ok(status)


def cancel_job(ctx, params: dict, conversation_id: str) -> dict:
    wid = _require_wid(params)
    rec = _load(ctx, wid)
    path = pipeline.wallpaper_file(ctx, wid)
    from .server import record_lock, cancel_procs
    # U1 (仅注释,不改语义):_cancel_active_workers_locked 只杀进程/改内存副本,
    # 不读盘不落盘;状态以锁内 fresh load_record 保存为准(下方),副本改动不落盘但杀进程目标已达成。
    # Mirror pipeline/chat cancel path: kill workers for this wid and mark jobs idle.
    try:
        pipeline._cancel_active_workers_locked(wid, rec)
    except Exception:
        # Fallback: at least kill registered procs for this wid.
        try:
            cancel_procs(f"{wid}:")
        except Exception:
            pass
    cancelled = False
    with record_lock(path):
        fresh, _ = pipeline.load_record(ctx, wid)
        for key in ("draft", "concept", "build"):
            job = fresh.get("jobs", {}).get(key, {})
            if job.get("status") == "running":
                cancelled = True
                fresh["jobs"][key] = {**job, "status": "idle", "detail": "已由工具取消"}
        for t in fresh.get("threads") or []:
            if t.get("status") == "running":
                cancelled = True
                t["status"] = "idle"
                for m in reversed(t.get("messages") or []):
                    if m.get("status") == "running":
                        m["status"] = "failed"
                        m["content"] = (m.get("content") or "") + "\n已手动终止。"
                        break
        pipeline.save_record(path, fresh)
    # Intentionally do NOT drain the pending queue here: queued opinions stay
    # queued so the approval gate keeps blocking until the user handles them.
    # D-L4(B-B70): cancelled reflects reality — no running work => False.
    return _ok({"wid": wid, "cancelled": cancelled})


def get_preferences(ctx, params: dict, conversation_id: str) -> dict:
    wid = _require_wid(params)
    rec = _load(ctx, wid)
    return _ok({
        "wid": wid,
        "stage": rec.get("stage"),
        "version": rec.get("version"),
        "attributes": rec.get("attributes"),
        "plan": {k: v for k, v in (rec.get("plan") or {}).items() if k != "open_questions"},
        "open_questions": (rec.get("plan") or {}).get("open_questions", []),
        "catalog": rec.get("catalog"),
    })


def _validated_proposal_patches(wid: str, rec: dict, patches: dict) -> tuple[dict, list[dict]]:
    """L2 proposal-time validation: run the same _merged_* normalizers the
    confirm-time replay will use, so approval only replays pre-validated
    structure. Rejects unknown top-level domains and empty domains.
    Returns (normalized patches to store, key-level diff rows)."""
    if not isinstance(patches, dict) or not patches:
        raise ToolError("VALIDATION_FAILED", "patches 不能为空。", fields={"patches": "对象，如 {attributes:{...}, plan:{...}, catalog:{...}}"})
    extra = sorted(set(patches) - {"attributes", "plan", "catalog"})
    if extra:
        raise ToolError("VALIDATION_FAILED", f"patches 含不允许的域：{', '.join(extra)}。", fields={"patches": "仅允许 attributes / plan / catalog 三个域"})
    for domain in ("attributes", "plan", "catalog"):
        if domain in patches and (not isinstance(patches[domain], dict) or not patches[domain]):
            raise ToolError("VALIDATION_FAILED", f"patches.{{domain}} 必须是非空对象。".replace("{domain}", domain), fields={f"patches.{domain}": "非空对象"})
    stored: dict = {}
    diff: list[dict] = []
    if "attributes" in patches or "plan" in patches:
        plan_patch = {k: patches[k] for k in ("attributes", "plan") if k in patches}
        new_attrs, new_plan = _merged_plan_patch(wid, rec, plan_patch)
        if "attributes" in patches:
            stored["attributes"] = copy.deepcopy(patches["attributes"])
            diff.extend(chat_threads.diff_plan(rec["attributes"], rec["plan"], new_attrs, rec["plan"]))
        if "plan" in patches:
            stored["plan"] = copy.deepcopy(patches["plan"])
            diff.extend(chat_threads.diff_plan(rec["attributes"], rec["plan"], rec["attributes"], new_plan))
    if "catalog" in patches:
        new_cat = _merged_catalog_patch(rec, patches["catalog"])
        stored["catalog"] = copy.deepcopy(patches["catalog"])
        # Confirmed flag is NOT part of a proposal patch (L2 boundary ④):
        # _merged_catalog_patch preserves it; replay must not flip it either.
        diff.extend(chat_threads.diff_catalog(rec.get("catalog") or {}, new_cat))
    if not diff:
        diff = [{"label": ", ".join(sorted(patches.keys())), "detail": "提议修改（待用户确认后生效）"}]
    return stored, diff


def propose_preferences(ctx, params: dict, conversation_id: str) -> dict:
    wid = _require_wid(params)
    patches = params.get("patches")
    if not isinstance(patches, dict) or not patches:
        raise ToolError("VALIDATION_FAILED", "patches 不能为空。", fields={"patches": "对象，如 {attributes:{...}, plan:{...}, catalog:{...}}"})
    rec = _load(ctx, wid)
    # L2 complete flow: validate now, register as a structured pending
    # proposal, and let the proposal-approval gate card decide. Confirmed
    # values do not move until approval replays the stored patches.
    stored_patches, diff = _validated_proposal_patches(wid, rec, patches)
    import uuid as _uuid
    proposal_id = f"prop_{_uuid.uuid4().hex[:16]}"
    proposal = {
        "proposal_id": proposal_id,
        "patches": stored_patches,
        "diff": diff,
        "base_version": int(rec.get("version", 1)),
        "status": "pending",
        "created_at": schema.now_iso(),
    }
    path = pipeline.wallpaper_file(ctx, wid)
    from .server import record_lock
    with record_lock(path):
        fresh, _ = pipeline.load_record(ctx, wid)
        # Re-validate against the fresh record so a concurrent edit between
        # load and lock cannot register stale (now-invalid) patches.
        stored_patches, diff = _validated_proposal_patches(wid, fresh, patches)
        proposal["patches"] = stored_patches
        proposal["diff"] = diff
        proposal["base_version"] = int(fresh.get("version", 1))
        proposals = schema.normalize_preferences_proposals(list(fresh.get("pending_preferences_proposals") or []) + [proposal])
        fresh["pending_preferences_proposals"] = proposals
        pipeline.save_record(path, fresh)
    return _ok({"wid": wid, "proposal_id": proposal_id, "diff": diff, "needs_approval": True, "note": "提议已登记为待确认提案，尚未落档案；等待用户在确认卡上拍板。"})


TOOLS = {
    "list_wallpapers": list_wallpapers,
    "get_wallpaper": get_wallpaper,
    "create_wallpaper": create_wallpaper,
    "revise_plan": revise_plan,
    "draft_plan": draft_plan,
    "generate_concept": generate_concept,
    "build_wallpaper": build_wallpaper,
    "revise_catalog": revise_catalog,
    "draft_catalog": draft_catalog,
    "run_checks": run_checks,
    "get_job_status": get_job_status,
    "cancel_job": cancel_job,
    "get_preferences": get_preferences,
    "propose_preferences": propose_preferences,
    "list_skills": list_skills,
    "load_skill": load_skill,
}


def get(ctx, route, query):
    # Tool end is POST-only; GET exists so health probing has a defined shape.
    return {"ok": True, "tools": sorted(TOOLS.keys())}


def post(ctx, route: str, data: dict):
    # route is the tool name (studio-api segment after module).
    name = schema.clean_str(route, 80)
    fn = TOOLS.get(name)
    if not fn:
        return _fail("TOOL_UNAVAILABLE", f"未知工具 {name}。", hint="可用工具见 GET /studio-api/agent-tools/health")
    params = data.get("params") if isinstance(data.get("params"), dict) else data
    # §4.4 credential channel: body-level attempt fields arrive ONLY via
    # the authenticated sidecar channel (tools.ts callPythonTool). Strip
    # same-named keys from model params first (forgery defence), then
    # verify write tools against the live attempt. Read-only tools pass
    # without credentials; UI-direct calls (no attempt fields) keep the
    # legacy server-token path above them and are untouched.
    attempt_run_id = schema.clean_str(data.get("_run_id", ""), 120)
    attempt_id = schema.clean_str(data.get("_attempt_id", ""), 120)
    attempt_token = schema.clean_str(data.get("_attempt_token", ""), 200)
    for _forged in ("_run_id", "_attempt_id", "_attempt_token", "_tool_call_id"):
        if isinstance(params, dict):
            params.pop(_forged, None)
    if attempt_run_id or attempt_id:
        from . import run_dispatcher, run_store
        store = run_store.store_for(ctx)
        if not run_dispatcher.verify_attempt(
                store, attempt_id=attempt_id, credential=attempt_token, tool_name=name):
            return _fail("VERSION_CONFLICT",
                         "attempt 凭据已过期或工具不在该 run 允许集内，写操作拒绝执行。")
    conversation_id = schema.clean_str(data.get("conversation_id", ""), 120)
    try:
        return fn(ctx, params, conversation_id)
    except ToolError as exc:
        # NEEDS_APPROVAL stays an error envelope; sidecar projects it to approval.requested.
        return _err(exc)
    except pipeline.PipelineError as exc:
        status = getattr(exc, "status", 400)
        msg = str(exc)
        if status == 404 or "不存在" in msg:
            return _fail("WALLPAPER_NOT_FOUND", msg)
        if status == 409 or "冲突" in msg or "过期" in msg:
            return _fail("VERSION_CONFLICT", msg)
        return _fail("VALIDATION_FAILED", msg)
    except Exception as exc:
        return _fail("TOOL_UNAVAILABLE", f"工具执行失败：{str(exc)[:300]}")
