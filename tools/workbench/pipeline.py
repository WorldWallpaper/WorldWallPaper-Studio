"""Unified 5-stage wallpaper creation pipeline: Planning -> Concept -> Implementation & Auto-Test -> Tagging -> Archived."""
from __future__ import annotations

import base64
import binascii
import copy
import hashlib
import io
import json
import mimetypes
import os
import re
import shutil
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from urllib.parse import quote, urlsplit
from uuid import uuid4

from PIL import Image, UnidentifiedImageError

import wwp_pack
import wwp_preview
from . import projects
from . import chat_threads, concept_codex, delivery_checks, evolution, reference_frames, reference_titles, schema, trends
from .server import Conflict, atomic_write, cancel_procs, kill_process_tree, record_lock, register_proc, revision

DRAFT_POOL = ThreadPoolExecutor(max_workers=2, thread_name_prefix="wwp-draft")
CONCEPT_POOL = ThreadPoolExecutor(max_workers=2, thread_name_prefix="wwp-concept")


class PipelineError(ValueError):
    def __init__(self, message: str, status: int = 400):
        super().__init__(message)
        self.status = status


def wallpaper_file(ctx, wid: str) -> Path:
    wid = schema.clean_str(wid, 96)
    if not schema.ID_RX.fullmatch(wid):
        raise PipelineError("壁纸编号无效。")
    path = (ctx.data / "wallpapers" / f"{wid}.json").resolve()
    if not path.is_relative_to((ctx.data / "wallpapers").resolve()):
        raise PipelineError("档案路径越界。")
    return path


def save_record(path: Path, rec: dict) -> tuple[dict, str]:
    normalized = schema.normalize_record(rec)
    normalized["updated"] = schema.now_iso()
    raw = (json.dumps(normalized, ensure_ascii=False, indent=2) + "\n").encode("utf-8")
    atomic_write(path, raw)
    return normalized, revision(raw)


def load_record(ctx, wid: str) -> tuple[dict, str]:
    path = wallpaper_file(ctx, wid)
    if not path.is_file():
        raise PipelineError("壁纸档案不存在。", 404)
    raw = path.read_bytes()
    try:
        data = json.loads(raw.decode("utf-8-sig"))
        rec = schema.normalize_record(data)
    except (ValueError, TypeError) as exc:
        raise PipelineError(f"档案格式错误：{exc}") from exc
    return rec, revision(raw)


def resolve_bundle_path(ctx, path_str: str) -> Path | None:
    if not path_str:
        return None
    if path_str.startswith("@repo/"):
        candidate = (ctx.root / path_str[len("@repo/"):]).resolve()
        if candidate.is_relative_to(ctx.root.resolve()) and candidate.is_file():
            return candidate
        return None
    p = Path(path_str)
    if not p.is_absolute():
        candidate = (ctx.data / path_str).resolve()
        if candidate.is_relative_to(ctx.data.resolve()) and candidate.is_file():
            return candidate
        repo_cand = (ctx.root / path_str).resolve()
        if repo_cand.is_relative_to(ctx.root.resolve()) and repo_cand.is_file():
            return repo_cand
        return None
    if p.is_file():
        return p
    return None


def inspect_package(path: Path) -> dict:
    try:
        raw = path.read_bytes()
        if len(raw) > wwp_pack.MAX_FILE_BYTES:
            raise ValueError("超出 WWPK 体积上限。")
        sha = revision(raw)
        meta, entries = wwp_pack.read_wwpk(path, keys=wwp_preview.runtime_keys())
        if meta.version != wwp_pack.WWPK_VERSION:
            raise ValueError("不支持的 WWPK 版本。")
        manifest = json.loads(entries["manifest.json"])
        wwp_pack.validate_manifest(manifest)
        if manifest.get("scene_type") == "webgl_shader" and not {"index.html", "scene.js"} <= entries.keys():
            raise ValueError("缺少 index.html 或 scene.js。")
        return {"sha": sha, "size_bytes": len(raw), "verified": True, "manifest": manifest, "error": ""}
    except Exception as exc:
        return {"sha": "", "size_bytes": path.stat().st_size if path.is_file() else 0, "verified": False, "manifest": {}, "error": str(exc)}


def discover_worktree_roots(ctx) -> list[Path]:
    roots = [ctx.root.resolve()]
    if not ctx.demo and (ctx.root / ".git").exists():
        try:
            out = subprocess.check_output(
                ["git", "-C", str(ctx.root), "worktree", "list", "--porcelain", "-z"],
                timeout=5,
                stderr=subprocess.DEVNULL,
            )
            for item in out.decode("utf-8", "replace").split("\0"):
                if item.startswith("worktree "):
                    p = Path(item[9:]).resolve()
                    if p.is_dir() and p not in roots:
                        roots.append(p)
        except (OSError, subprocess.SubprocessError):
            pass
    return roots


def find_latest_bundle(ctx, wid: str, current_ref: str = "") -> tuple[Path | None, str]:
    candidates: list[tuple[int, Path, str]] = []
    deliv_dir = ctx.data / "deliveries" / wid
    # Git checkout times do not order immutable, hash-named Studio deliveries.
    # Keep the recorded delivery as the cache candidate when it is available.
    current = resolve_bundle_path(ctx, current_ref)
    if deliv_dir.is_dir():
        cached = [current] if current and current.parent == deliv_dir.resolve() else deliv_dir.glob("*.wwp.webp")
        for p in cached:
            if p.is_file():
                candidates.append((p.stat().st_mtime_ns, p.resolve(), p.relative_to(ctx.data).as_posix()))
    if not ctx.demo:
        for root in discover_worktree_roots(ctx):
            for sub in (f"studio/deliveries/{wid}", "samples"):
                folder = root / sub
                if not folder.is_dir():
                    continue
                pattern = "*.wwp.webp" if sub.startswith("studio/") else f"{wid}.wwp.webp"
                for p in folder.glob(pattern):
                    if p.is_file():
                        rel = f"@repo/{p.relative_to(ctx.root).as_posix()}" if root == ctx.root.resolve() else str(p.resolve())
                        candidates.append((p.stat().st_mtime_ns, p.resolve(), rel))
    if not candidates:
        return None, ""
    candidates.sort(key=lambda item: item[0], reverse=True)
    return candidates[0][1], candidates[0][2]


def _pid_alive(pid: int) -> bool:
    if pid <= 0:
        return False
    if os.name == "nt":
        import ctypes
        PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
        STILL_ACTIVE = 259
        handle = ctypes.windll.kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, int(pid))
        if not handle:
            return False
        try:
            code = ctypes.c_ulong()
            if ctypes.windll.kernel32.GetExitCodeProcess(handle, ctypes.byref(code)):
                return code.value == STILL_ACTIVE
            return False
        finally:
            ctypes.windll.kernel32.CloseHandle(handle)
    try:
        os.kill(int(pid), 0)
        return True
    except OSError:
        return False


def _reconcile_stale_running(ctx, wid: str, rec: dict) -> tuple[dict, str | None]:
    """Heal orphaned 'running' threads/jobs if the worker exited or server restarted mid-turn."""
    import time as _time

    has_running_thread = any(t.get("status") == "running" for t in rec.get("threads", []))
    build_running = rec.get("jobs", {}).get("build", {}).get("status") == "running"
    if not has_running_thread and not build_running:
        return rec, None

    now_epoch = _time.time()
    build_pid = int(rec.get("jobs", {}).get("build", {}).get("pid") or 0)
    build_alive = _pid_alive(build_pid) if build_pid > 0 else False

    changed = False
    path = wallpaper_file(ctx, wid)
    with record_lock(path):
        fresh, _ = load_record(ctx, wid)
        for th in fresh.get("threads", []):
            if th.get("status") != "running":
                continue
            idle_sec = max(0.0, now_epoch - _ts(th.get("updated_at") or ""))
            is_impl = th.get("scope") == "implementation"
            is_stale = (is_impl and ((build_pid > 0 and not build_alive) or (build_pid == 0 and idle_sec > 480))) or (
                not is_impl and idle_sec > 480
            )
            if not is_stale:
                continue

            last_msg = th["messages"][-1] if th.get("messages") and th["messages"][-1].get("role") == "assistant" else None
            if is_impl and fresh.get("delivery", {}).get("verified"):
                kb = round(int(fresh["delivery"].get("size_bytes") or 0) / 1024)
                sha = fresh["delivery"].get("sha", "")
                checks = {m: delivery_checks.report(ctx, sha, m) for m in ("simulator", "device")} if sha else {}
                sim_state = {"passed": "通过", "failed": "失败", "unavailable": "待测"}.get(checks.get("simulator", {}).get("status", ""), "待测")
                if last_msg:
                    narrative = ""
                    for s in reversed(last_msg.get("steps") or []):
                        s["status"] = "done"
                        txt = s.get("text", "")
                        if not narrative and txt and not txt.startswith(("执行命令：", "思考：", "修改文件：", "Codex 正在")):
                            narrative = txt
                    last_msg["status"] = "done"
                    if not last_msg.get("content"):
                        last_msg["content"] = narrative or f"已完成场景修改与签名打包（{wid}.wwp.webp · {kb} KB）。"
                    existing_changes = list(last_msg.get("changes") or [])
                    if not any(c.get("label") == "签名成品包" for c in existing_changes):
                        existing_changes.insert(0, {"label": "签名成品包", "detail": f"{wid}.wwp.webp · {kb} KB"})
                    if not any(c.get("label") == "自动测试" for c in existing_changes):
                        existing_changes.insert(1, {"label": "自动测试", "detail": f"模拟器{sim_state}"})
                    last_msg["changes"] = existing_changes
                th["status"] = "complete"
                th["updated_at"] = schema.now_iso()
                fresh["jobs"]["build"]["status"] = "delivered"
                fresh["jobs"]["build"]["detail"] = f"打包与自动测试完成（模拟器{sim_state}）"
                fresh["jobs"]["build"].pop("pid", None)
                changed = True
            else:
                if last_msg:
                    for s in last_msg.get("steps") or []:
                        if s.get("status") == "running":
                            s["status"] = "failed"
                    last_msg["status"] = "failed"
                    if not last_msg.get("content"):
                        last_msg["content"] = "后台任务因服务重启或超时中断，可直接重新发送指令继续。"
                th["status"] = "failed"
                th["updated_at"] = schema.now_iso()
                if is_impl and fresh["jobs"]["build"].get("status") == "running":
                    fresh["jobs"]["build"]["status"] = "failed"
                    fresh["jobs"]["build"]["detail"] = "后台任务中断，可重新发起"
                    fresh["jobs"]["build"].pop("pid", None)
                changed = True

        if build_running and not build_alive and fresh["jobs"]["build"].get("status") == "running":
            idle_build = max(0.0, now_epoch - _ts(fresh["jobs"]["build"].get("at") or ""))
            if build_pid > 0 or idle_build > 480:
                fresh["jobs"]["build"]["status"] = "delivered" if fresh.get("delivery", {}).get("verified") else "failed"
                fresh["jobs"]["build"].pop("pid", None)
                changed = True

        if changed:
            return save_record(path, fresh)
    return rec, None


def sync_delivery_if_newer(ctx, wid: str, rec: dict, force: bool = False) -> tuple[dict, str | None]:
    if not force:
        if rec.get("jobs", {}).get("build", {}).get("status") == "running" or any(
            t.get("scope") == "implementation" and t.get("status") == "running" for t in rec.get("threads", [])
        ):
            return rec, None
    latest_path, stored_ref = find_latest_bundle(ctx, wid, rec["delivery"].get("path", ""))
    if not latest_path:
        return rec, None
    info = inspect_package(latest_path)
    if not info["verified"] or info["sha"] == rec["delivery"].get("sha"):
        return rec, None
    # Copy external worktree bundle into studio/deliveries/<wid>/<sha>.wwp.webp so it's safely retained
    if not stored_ref.startswith(("deliveries/", "@repo/")):
        dest = ctx.data / "deliveries" / wid / f"{info['sha']}.wwp.webp"
        atomic_write(dest, latest_path.read_bytes())
        stored_ref = dest.relative_to(ctx.data).as_posix()
        latest_path = dest
    path = wallpaper_file(ctx, wid)
    with record_lock(path):
        fresh, _ = load_record(ctx, wid)
        fresh["delivery"] = {
            "sha": info["sha"],
            "path": stored_ref,
            "size_bytes": info["size_bytes"],
            "verified": True,
            "manifest": info["manifest"],
            "manual_override": {"status": "", "note": "", "at": ""},
        }
        if fresh["stage"] in ("planning", "concept"):
            pass
        elif fresh["stage"] == "archived" and fresh["catalog"].get("confirmed"):
            pass
        else:
            fresh["stage"] = "implementation"
        fresh["jobs"]["build"]["status"] = "delivered"
        fresh["jobs"]["build"]["sha"] = info["sha"]
        fresh, tok = save_record(path, fresh)
    _maybe_auto_enqueue_simulator(ctx, wid, fresh, latest_path)
    return fresh, tok


def _maybe_auto_enqueue_simulator(ctx, wid: str, rec: dict, bundle_path: Path | None):
    if ctx.demo or not bundle_path or not rec["delivery"].get("verified"):
        return
    sha = rec["delivery"]["sha"]
    if rec["delivery"]["manifest"].get("scene_type") != "webgl_shader":
        return
    existing = delivery_checks.report(ctx, sha, "simulator")
    if existing.get("status") in ("passed", "failed"):
        return
    bundle = {
        "sha": sha,
        "path": str(bundle_path),
        "manifest": rec["delivery"]["manifest"],
        "product_id": wid,
    }

    def on_done(res):
        if res.get("status") == "passed":
            _advance_to_tagging_if_ready(ctx, wid, sha)

    delivery_checks.enqueue_check(ctx, bundle, "simulator", retry=False, on_done=on_done)


def _advance_to_tagging_if_ready(ctx, wid: str, sha: str):
    path = wallpaper_file(ctx, wid)
    if not path.is_file():
        return
    with record_lock(path):
        rec, _ = load_record(ctx, wid)
        if rec["delivery"].get("sha") != sha:
            return
        checks = {m: delivery_checks.report(ctx, sha, m) for m in ("simulator", "device")}
        sim_ok = checks["simulator"].get("status") == "passed"
        dev_ok = checks["device"].get("status") == "passed"
        override_ok = rec["delivery"]["manual_override"].get("status") == "passed"
        if (sim_ok or dev_ok or override_ok) and rec["stage"] == "implementation":
            rec["stage"] = "tagging"
            rec["catalog"] = schema.normalize_catalog(
                rec["catalog"] if rec["catalog"].get("confirmed") else None,
                rec["attributes"],
                rec["plan"],
                rec["delivery"],
                checks,
            )
            rec["history"].append({"at": schema.now_iso(), "action": "tests-passed", "version": rec["version"], "note": "客观测试通过，进入标签与比例定稿"})
            save_record(path, rec)


def save_uploaded_image(ctx, wid: str, data_url_or_b64: str) -> str:
    if not isinstance(data_url_or_b64, str) or not data_url_or_b64:
        raise PipelineError("请选择要上传的图片。")
    payload = data_url_or_b64.split(",", 1)[-1]
    try:
        raw = base64.b64decode(payload, validate=True)
    except binascii.Error as exc:
        raise PipelineError("图片编码无效。") from exc
    if len(raw) > 15 * 1024 * 1024:
        raise PipelineError("图片大小请控制在 15 MB 以内。")
    try:
        with Image.open(io.BytesIO(raw)) as im:
            im.verify()
            fmt = (im.format or "").upper()
    except (UnidentifiedImageError, OSError) as exc:
        raise PipelineError("无法识别的图片格式（支持 PNG / JPEG / WebP）。") from exc
    ext = {"WEBP": ".webp", "PNG": ".png", "JPEG": ".jpg"}.get(fmt)
    if not ext:
        raise PipelineError("仅支持 PNG、JPEG 或 WebP 图片。")
    digest_hex = hashlib.sha256(raw).hexdigest()
    rel = f"wallpapers/assets/{wid}/{digest_hex}{ext}"
    atomic_write(ctx.data / rel, raw)
    return rel


def image_config(ctx) -> dict:
    if not ctx.demo and not (os.environ.get("WWP_IMAGE_BASE_URL") or os.environ.get("WWP_IMAGE_API_KEY")):
        reason = ""
        try:
            trends.codex_command()
            concept_codex.instructions(ctx)
        except RuntimeError as exc:
            reason = str(exc)
        return {"enabled": not reason, "reason": reason, "model": "概念图制作 Skill", "host": "本机 Codex", "provider": "codex"}
    base = os.environ.get("WWP_IMAGE_BASE_URL", "https://api.openai.com/v1").rstrip("/")
    model = os.environ.get("WWP_IMAGE_MODEL", "gpt-image-2").strip()
    u = urlsplit(base)
    official = base == "https://api.openai.com/v1"
    local = u.hostname in {"127.0.0.1", "localhost", "::1"}
    valid = (u.scheme == "https" or (u.scheme == "http" and local)) and u.hostname and not (u.username or u.password)
    api_key = os.environ.get("WWP_IMAGE_API_KEY") or (os.environ.get("OPENAI_API_KEY") if official else "")
    reason = ""
    if ctx.demo:
        reason = "演示模式未连接外部生图服务，可直接上传本地概念图模拟确认。"
    elif not valid or not model:
        reason = "请检查 WWP_IMAGE_BASE_URL 与 WWP_IMAGE_MODEL。"
    elif not (api_key or local):
        reason = "请设置 WWP_IMAGE_API_KEY 后重启工作台。"
    return {"enabled": not reason, "reason": reason, "model": model, "host": u.hostname or "", "base": base, "key": api_key, "provider": "http"}


def render_brief(rec: dict, kind: str = "development") -> str:
    attrs = rec["attributes"]
    plan = rec["plan"]
    stack_info = schema.RENDER_STACKS.get(attrs["render_stack"], {})
    caps = "、".join(schema.CAPABILITIES[c] for c in attrs["capabilities"] if c in schema.CAPABILITIES)
    aspects = "、".join(attrs["target_aspects"])
    lines = [
        f"# {plan['title']} (`{rec['id']}` · V{rec['version']})",
        "",
        f"- **一句话定位**：{plan['subtitle'] or plan['title']}",
        f"- **渲染技术栈**：{stack_info.get('label', attrs['render_stack'])} (`scene_type: {attrs['scene_type']}`)",
        f"- **艺术风格 / 题材 / 情绪**：{attrs['art_style']} · {attrs['category']} · {attrs['mood']}",
        f"- **主交互模式**：{schema.INTERACTION_MODES.get(attrs['interaction_mode'], attrs['interaction_mode'])}",
        f"- **六路情境接入**：{caps} (`{', '.join(attrs['capabilities'])}`)",
        f"- **目标适配比例**：{aspects}",
        "",
        "## 桌面构图与待机取景",
        plan["composition"] or "按竖屏主取景留出顶部时钟与底部 Dock 安全区，多比例等比自适应。",
        "",
        "## 动态反馈与情境联动",
        plan["motion"] or "响应桌面交互与情境变化。",
    ]
    if plan["linkages"]:
        lines.append("")
        for item in plan["linkages"]:
            lines.append(f"- {item}")
    if plan["storyboard"]:
        lines.extend(["", "## 转场分镜与制作要点", plan["storyboard"]])
    if plan["references"]:
        lines.extend(["", "## 参考资料"])
        for r in plan["references"]:
            lines.append(f"- [{r.get('title') or r.get('url') or '参考'}]({r.get('url', '')}) — {r.get('borrow', '')}")
    if kind == "development":
        lines.extend([
            "",
            "## 交付要求",
            f"- 作品编号必须为 `{rec['id']}`，打包输出 `samples/{rec['id']}.wwp.webp` 并通过 `python tools/wwp_pack.py verify` 验签。",
            f"- `manifest.json` 的 `scene_type` 设为 `{attrs['scene_type']}`，`capabilities` 包含 `{json.dumps(attrs['capabilities'])}`。",
            "- 严格遵守 `AGENTS.md` 性能铁律：熄屏零功耗、自适应帧率、全比例归一化坐标响应（严禁硬编码单一宽高比）。",
        ])
    return "\n".join(lines) + "\n"


def _heuristic_initial_draft(idea: str, trend_row: dict | None = None) -> tuple[dict, dict]:
    text = (idea + " " + (trend_row.get("title", "") if trend_row else "")).lower()
    stack = "webgl_2d_sprite"
    style = "手绘水彩插画"
    category = "自然与节气"
    mood = "安静治愈"
    caps = ["time", "layout"]
    interaction = "tap_and_inspect"

    if any(k in text for k in ("猫", "宠", "狗", "兔", "鸟", "鱼")):
        category, mood, interaction = "治愈萌宠", "温暖陪伴", "icon_physics"
    elif any(k in text for k in ("城", "铁道", "电车", "街", "镇")):
        category, stack, style, interaction = "城市与铁道", "webgl_three", "赛璐璐 3D 动漫", "page_scroll"
        caps.append("weather")
    elif any(k in text for k in ("音", "琴", "八音盒", "唱片", "歌", "律动")):
        category, stack, style, mood = "机械与音乐", "webgl_three", "机械音乐工坊", "幽微沉浸"
        caps.append("media")
    elif any(k in text for k in ("像素", "体素", "城堡", "龙")):
        category, stack, style, mood = "奇幻微缩建筑", "webgl_splat", "微缩体素像素", "奇幻恢弘"
        caps.append("gyro")

    if any(k in text for k in ("雨", "雪", "云", "风", "天气", "风暴")):
        if "weather" not in caps:
            caps.append("weather")
    if any(k in text for k in ("视差", "陀螺仪", "倾斜", "重力")):
        if "gyro" not in caps:
            caps.append("gyro")

    clean_title = (trend_row.get("title") if trend_row else idea.splitlines()[0]).strip()[:28] or "新壁纸企划"
    subtitle = (trend_row.get("idea") if trend_row and trend_row.get("idea") else idea.strip())[:120]
    attrs = schema.normalize_attributes({
        "render_stack": stack,
        "art_style": style,
        "category": category,
        "interaction_mode": interaction,
        "capabilities": caps,
        "target_aspects": ["9:20", "9:16", "1:1"],
        "mood": mood,
        "requires_action_image": False,
    })
    plan = {
        "title": clean_title,
        "subtitle": subtitle,
        "composition": f"围绕「{clean_title}」构建竖屏主视觉焦点（画面中心偏下约 58% 处），顶部预留 22% 纯净时钟区，底部留出 Dock 柔和过渡带；在 9:20、9:16 与 1:1 折叠方屏下按安全框等比延展背景。",
        "motion": "无人操作时保持低帧率柔和呼吸微动；触发桌面点按或情境变化时平滑过渡至 60fps 反馈动画，结束后自动回落静谧待机。",
        "storyboard": "翻页或滑动手势带动前景、中景、远景三层产生轻盈视差错位，落位后约 220ms 柔和回稳；关键角色/部件与静态背景分层绘制。",
        "linkages": [
            "桌面轻触或隐藏桌面手势 → 主体产生即时灵动反馈与局部光影粒子 → 约 1.2 秒收束回待机姿态",
            "昼夜与桌面图标联动 → 随真实时间切换冷暖色温，并自动避让或轻靠桌面图标区域",
        ],
    }
    return attrs, plan


def _run_ai_draft(ctx, wid: str, instruction: str, thread_id: str = "", msg_id: str = ""):
    path = wallpaper_file(ctx, wid)
    try:
        rec, _ = load_record(ctx, wid)
        job_id = rec["jobs"]["draft"]["id"]
        old_attrs = copy.deepcopy(rec["attributes"])
        old_plan = copy.deepcopy(rec["plan"])

        files: list[Path] = []
        observations = []
        moving = False
        visual_refs = [r for r in rec["plan"]["references"] if r.get("kind") == "visual" and r.get("url")]
        if visual_refs:
            chat_threads.push_step(ctx, wid, thread_id, msg_id, f"正在提取并分析 {len(visual_refs)} 条视觉参考画面…")
        for ref in visual_refs:
            fut = reference_frames.schedule(ctx, wid, ref["url"])
            if fut:
                fut.result()
            info = reference_frames.cached(ctx, wid, ref["url"])
            if info.get("status") == "ready":
                for f in info.get("frames", []):
                    fp = ctx.data / f["image"]
                    if fp.is_file():
                        files.append(fp)
                if info.get("analysis"):
                    observations.append(info["analysis"])
                if info.get("motion"):
                    moving = True

        evo_ctx = evolution.select_context(ctx, rec, "planning", user_note=instruction, bump_hits=True)
        if evo_ctx["rules"]:
            codes = ", ".join(r["code"] for r in evo_ctx["rules"][:3])
            chat_threads.push_step(ctx, wid, thread_id, msg_id, f"已挂载自进化 Skill 准则（{codes}）…")

        provider = trends.read(ctx, "settings", trends.DEFAULT)["ai"]
        if provider == "off":
            chat_threads.push_step(ctx, wid, thread_id, msg_id, "当前未开启外部 AI 模型，正在使用内置启发式规则调整规划…")
            new_attrs, new_plan, reply_text = chat_threads.demo_revise_plan(rec, instruction)
        else:
            chat_threads.push_step(ctx, wid, thread_id, msg_id, f"正在调用 {provider} 推导结构化属性与画面修改方案…")
            th = next((t for t in rec["threads"] if t["id"] == thread_id), None)
            prior_turns = []
            if th:
                for m in th["messages"][-8:]:
                    if m["content"]:
                        prior_turns.append(f"{'用户' if m['role'] == 'user' else 'AI'}：{m['content'][:400]}")

            reply_schema = {
                "type": "object",
                "properties": {
                    "reply_summary": {"type": "string"},
                    "title": {"type": "string"},
                    "subtitle": {"type": "string"},
                    "render_stack": {"type": "string", "enum": list(schema.RENDER_STACKS)},
                    "art_style": {"type": "string"},
                    "category": {"type": "string"},
                    "interaction_mode": {"type": "string", "enum": list(schema.INTERACTION_MODES)},
                    "capabilities": {"type": "array", "items": {"type": "string", "enum": list(schema.CAPABILITIES)}},
                    "target_aspects": {"type": "array", "items": {"type": "string", "enum": list(schema.ASPECT_IDS)}},
                    "mood": {"type": "string"},
                    "requires_action_image": {"type": "boolean"},
                    "composition": {"type": "string"},
                    "motion": {"type": "string"},
                    "storyboard": {"type": "string"},
                    "linkages": {"type": "array", "items": {"type": "string"}},
                },
                "required": [
                    "reply_summary", "title", "subtitle", "render_stack", "art_style", "category",
                    "interaction_mode", "capabilities", "target_aspects", "mood",
                    "requires_action_image", "composition", "motion", "storyboard", "linkages",
                ],
                "additionalProperties": False,
            }
            prompt = (
                "你是 WorldWallpaper 动态壁纸主策划。请根据创作想法或对话修改指令，更新壁纸结构化属性与规划方案（中文）。\n"
                "要求：\n"
                "1. reply_summary 用 1~3 句自然中文向创作者说明本次具体改了哪些属性或构图细节及其原因。\n"
                "2. 选定最匹配的 render_stack、art_style、category、interaction_mode、capabilities（从 time/media/weather/alert/layout/gyro 按需勾选）和 target_aspects。\n"
                "3. composition 写清竖屏视觉焦点、留白（顶部时钟、底部 Dock）及方屏/横屏取景策略。\n"
                "4. motion 与 linkages（2~3 条「触发 → 可见反馈 → 收束状态」）写清待机微动与交互效果，拒绝单平面微晃伪动态。\n"
                "5. storyboard 写清翻页/手势转场分镜与需要拆分的图层素材（前后景切层、边缘光影与相对视差）。\n\n"
                f"{evo_ctx['prompt_block']}\n"
                f"\n当前档案：{json.dumps({'attributes': rec['attributes'], 'plan': rec['plan']}, ensure_ascii=False)}"
                f"\n本线程历史对话：{chr(10).join(prior_turns)}"
                f"\n参考画面观察：{json.dumps(observations, ensure_ascii=False)}"
                f"\n本轮指令：{instruction}"
            )
            result = trends.structured_reply(
                prompt, reply_schema, provider, images=files[:12], cancel_key=f"{wid}:{thread_id or 'draft'}"
            )
            new_attrs = schema.normalize_attributes({
                k: result[k] for k in ("render_stack", "art_style", "category", "interaction_mode", "capabilities", "target_aspects", "mood", "requires_action_image")
            })
            if moving:
                new_attrs["requires_action_image"] = True
            new_plan = schema.normalize_plan(wid, {
                "title": result["title"] or rec["plan"]["title"],
                "subtitle": result["subtitle"],
                "composition": result["composition"],
                "motion": result["motion"],
                "storyboard": result["storyboard"],
                "linkages": result["linkages"],
                "references": rec["plan"]["references"],
            })
            reply_text = result["reply_summary"]

        with record_lock(path):
            fresh, _ = load_record(ctx, wid)
            if fresh["jobs"]["draft"].get("id") != job_id:
                return
            fresh["attributes"] = new_attrs
            fresh["plan"] = new_plan
            fresh["version"] += 1
            fresh["jobs"]["draft"] = {"id": job_id, "status": "complete", "detail": "AI 已完成规划与属性修订", "at": schema.now_iso()}
            fresh["history"].append({"at": schema.now_iso(), "action": "ai-draft", "version": fresh["version"], "note": instruction[:120]})
            save_record(path, fresh)

        changes = chat_threads.diff_plan(old_attrs, old_plan, new_attrs, new_plan)
        chat_threads.push_step(ctx, wid, thread_id, msg_id, f"已生成 V{fresh['version']} 修订方案（共 {len(changes)} 项变更）", status="done")
        chat_threads.finish_turn(ctx, wid, thread_id, msg_id, reply_text, changes=changes)
    except Exception as exc:
        err_msg = str(exc)[:300]
        with record_lock(path):
            if path.is_file():
                fresh, _ = load_record(ctx, wid)
                fresh["jobs"]["draft"]["status"] = "failed"
                fresh["jobs"]["draft"]["detail"] = err_msg
                save_record(path, fresh)
        chat_threads.finish_turn(ctx, wid, thread_id, msg_id, f"规划修订未能完成：{err_msg}", failed=True)


def start_draft_job(
    ctx,
    wid: str,
    instruction: str,
    thread_id: str = "",
    user_text: str = "",
    default_title: str = "",
    is_feedback: bool = False,
):
    path = wallpaper_file(ctx, wid)
    with record_lock(path):
        rec, tok = load_record(ctx, wid)
        snap = copy.deepcopy(rec)
        tid, mid = chat_threads.start_turn(
            rec,
            "planning",
            user_text=user_text,
            thread_id=thread_id,
            default_title=default_title,
            initial_step=f"读取当前 V{rec['version']} 规划档案与属性上下文…",
        )
        if ctx.demo:
            old_attrs = copy.deepcopy(rec["attributes"])
            old_plan = copy.deepcopy(rec["plan"])
            new_attrs, new_plan, reply_text = chat_threads.demo_revise_plan(rec, instruction)
            rec["attributes"] = new_attrs
            rec["plan"] = new_plan
            rec["version"] += 1
            changes = chat_threads.diff_plan(old_attrs, old_plan, new_attrs, new_plan)
            rec, tok = save_record(path, rec)
            chat_threads.push_step(ctx, wid, tid, mid, f"分析修改诉求并更新结构化属性与构图（升至 V{rec['version']}）", status="done")
            chat_threads.finish_turn(ctx, wid, tid, mid, reply_text, changes=changes)
            if is_feedback and user_text:
                evolution.schedule_distill(ctx, wid, "planning", user_text, snap, tid, mid)
            rec, tok = load_record(ctx, wid)
            return rec, tok, tid
        job_id = uuid4().hex
        rec["jobs"]["draft"] = {"id": job_id, "status": "running", "detail": "AI 正在自动规划构图与属性…", "at": schema.now_iso()}
        rec, tok = save_record(path, rec)
    if is_feedback and user_text:
        evolution.schedule_distill(ctx, wid, "planning", user_text, snap, tid, mid)
    DRAFT_POOL.submit(_run_ai_draft, ctx, wid, instruction, tid, mid)
    return rec, tok, tid


def _generate_remote_image(config: dict, prompt: str, files: list[Path]) -> str:
    from urllib.error import HTTPError, URLError
    from urllib.request import HTTPRedirectHandler, Request, build_opener

    class NoRedirect(HTTPRedirectHandler):
        def redirect_request(self, *args):
            return None

    body = {"model": config["model"], "prompt": prompt, "n": 1, "size": "1024x1536", "output_format": "webp"}
    headers = {"Content-Type": "application/json", "Accept": "application/json"}
    if config.get("key"):
        headers["Authorization"] = "Bearer " + config["key"]
    endpoint = "/images/generations"
    if files:
        endpoint = "/images/edits"
        boundary = "wwp-" + uuid4().hex
        chunks = []
        for k, v in body.items():
            chunks.append(f'--{boundary}\r\nContent-Disposition: form-data; name="{k}"\r\n\r\n{v}\r\n'.encode())
        for fp in files[:12]:
            mime = {".webp": "image/webp", ".png": "image/png", ".jpg": "image/jpeg"}.get(fp.suffix.lower(), "image/png")
            chunks.append(f'--{boundary}\r\nContent-Disposition: form-data; name="image[]"; filename="{fp.name}"\r\nContent-Type: {mime}\r\n\r\n'.encode())
            chunks.extend((fp.read_bytes(), b"\r\n"))
        chunks.append(f"--{boundary}--\r\n".encode())
        payload = b"".join(chunks)
        headers["Content-Type"] = "multipart/form-data; boundary=" + boundary
    else:
        payload = json.dumps(body).encode()
    req = Request(config["base"] + endpoint, data=payload, headers=headers)
    try:
        with build_opener(NoRedirect()).open(req, timeout=300) as resp:
            raw = resp.read(21_000_000)
        return json.loads(raw)["data"][0]["b64_json"]
    except (HTTPError, URLError, OSError, KeyError, ValueError, IndexError) as exc:
        raise RuntimeError(f"图像生成服务调用失败：{exc}") from exc


def _run_concept_generation(
    ctx,
    wid: str,
    plan_digest: str,
    roles: list[str],
    note: str = "",
    thread_id: str = "",
    msg_id: str = "",
):
    path = wallpaper_file(ctx, wid)
    cfg = image_config(ctx)
    if not cfg["enabled"]:
        with record_lock(path):
            rec, _ = load_record(ctx, wid)
            rec["jobs"]["concept"] = {"id": uuid4().hex, "status": "idle", "detail": cfg["reason"], "at": schema.now_iso()}
            save_record(path, rec)
        chat_threads.finish_turn(ctx, wid, thread_id, msg_id, f"生图服务暂未启用：{cfg['reason']}（可使用手动上传概念图继续）。", failed=bool(note))
        return

    produced_images: list[str] = []
    produced_changes: list[dict] = []
    for role in roles:
        with record_lock(path):
            rec, _ = load_record(ctx, wid)
            if rec["stage"] != "concept" or rec["plan_digest"] != plan_digest:
                return
            job_id = uuid4().hex
            rec["jobs"]["concept"] = {"id": job_id, "status": "running", "role": role, "detail": f"正在生成{role}…", "at": schema.now_iso()}
            save_record(path, rec)

        chat_threads.push_step(ctx, wid, thread_id, msg_id, f"整理 V{rec['version']} 规划与参考图，调用 {cfg['host']} 绘制竖屏{role}…")
        try:
            ref_files: list[Path] = []
            if role == "动作图" or note:
                anchor = next((c for c in reversed(rec["concepts"]) if c["role"] == "概念图" and c["plan_digest"] == plan_digest), None)
                if anchor is None and note:
                    anchor = next((c for c in reversed(rec["concepts"]) if c["role"] == "概念图"), None)
                if anchor and anchor["image"].startswith("wallpapers/assets/"):
                    ap = ctx.data / anchor["image"]
                    if ap.is_file():
                        ref_files.append(ap)
            for ref in rec["plan"]["references"]:
                if ref.get("image", "").startswith("wallpapers/assets/"):
                    rp = ctx.data / ref["image"]
                    if rp.is_file() and rp not in ref_files:
                        ref_files.append(rp)
                elif ref.get("url"):
                    info = reference_frames.cached(ctx, wid, ref["url"])
                    for f in info.get("frames", []):
                        fp = ctx.data / f["image"]
                        if fp.is_file() and fp not in ref_files:
                            ref_files.append(fp)

            evo_ctx = evolution.select_context(ctx, rec, "concept", user_note=note, bump_hits=True)
            anchor_hint = ""
            if role == "动作图" and ref_files:
                anchor_hint = "第一张参考图是刚定稿的本版主概念图，请严格保持它的主体圆角/造型、材质、机位与背景环境粒子完全一致，仅表现动作触发瞬间的状态。\n"
            elif note and ref_files:
                anchor_hint = "第一张参考图是上一版概念底图，请在此基础上按下方调整要求修改。\n"
            prompt = (
                f"制作原创手机动态壁纸的竖屏{role}（比例 9:19.5，纯净画面不带手机边框与系统时钟文字，方便工作台叠加实时时钟/图标层预览）。\n"
                + anchor_hint
                + render_brief(rec, "concept")
                + "\n"
                + evo_ctx["prompt_block"]
                + (f"\n\n画面调整要求：{note}" if note else "")
            )
            if cfg.get("provider") == "codex":
                skill_text, _ = concept_codex.instructions(ctx)
                b64, session = concept_codex.generate(
                    skill_text, prompt, ref_files, cancel_key=f"{wid}:{thread_id or 'concept'}"
                )
            else:
                session = ""
                b64 = _generate_remote_image(cfg, prompt, ref_files)

            with record_lock(path):
                fresh, _ = load_record(ctx, wid)
                if fresh["plan_digest"] != plan_digest or fresh["stage"] != "concept" or fresh["jobs"]["concept"].get("id") != job_id:
                    return
                asset_rel = save_uploaded_image(ctx, wid, b64)
                fresh["concepts"] = [c for c in fresh["concepts"] if not (c["role"] == role and c["plan_digest"] == plan_digest)]
                fresh["concepts"].append({
                    "role": role,
                    "title": f"V{fresh['version']} · {role}",
                    "image": asset_rel,
                    "plan_version": fresh["version"],
                    "plan_digest": plan_digest,
                })
                fresh["concepts"].sort(key=lambda c: (c.get("plan_version", 0), 0 if c.get("role") == "概念图" else 1))
                fresh["jobs"]["concept"] = {
                    "id": job_id,
                    "status": "complete",
                    "role": role,
                    "detail": f"{role}已就绪",
                    "at": schema.now_iso(),
                    **({"thread_id": session} if session else {}),
                }
                fresh["history"].append({"at": schema.now_iso(), "action": "concept-generated", "version": fresh["version"], "note": f"生成{role}"})
                save_record(path, fresh)
            produced_images.append(asset_rel)
            produced_changes.append({"label": f"已更新{role}", "detail": f"V{fresh['version']} · 竖屏 9:19.5 预览图"})
            chat_threads.push_step(ctx, wid, thread_id, msg_id, f"已完成{role}绘制并写入本地素材库", status="done", codex_tid=session or "")
        except Exception as exc:
            err_msg = str(exc)[:320]
            with record_lock(path):
                fresh, _ = load_record(ctx, wid)
                fresh["jobs"]["concept"] = {"id": job_id, "status": "failed", "role": role, "detail": err_msg, "at": schema.now_iso()}
                save_record(path, fresh)
            chat_threads.finish_turn(ctx, wid, thread_id, msg_id, f"{role}绘制中断：{err_msg}", failed=True)
            return

    summary_reply = (
        f"已按你的调整意见「{note}」重新绘制并更新预览舞台。"
        if note
        else f"已根据确认规划生成 {', '.join(roles)}，可在上方开启模拟时钟与图标叠加核对遮挡关系。"
    )
    chat_threads.finish_turn(ctx, wid, thread_id, msg_id, summary_reply, changes=produced_changes, images=produced_images)


def create_from_idea(ctx, idea: str, explicit_id: str = "", trend_row: dict | None = None) -> dict:
    idea = schema.clean_str(idea, 4000)
    if not idea and not trend_row:
        raise PipelineError("请输入一句话灵感或从热点选择。")
    urls = list(dict.fromkeys(re.findall(r'https?://[^\s<>"，。！？【】「」《》）]+', idea)))
    clean_idea = idea
    for u in urls:
        clean_idea = clean_idea.replace(u, "").strip()
    if not clean_idea and trend_row:
        clean_idea = trend_row.get("idea") or trend_row.get("title") or "热点选题"
    elif not clean_idea:
        clean_idea = "参考作品立项"

    if explicit_id:
        wid = schema.make_slug(explicit_id)
    elif trend_row:
        wid = schema.make_slug("wp_" + trend_row["id"])
    else:
        ascii_words = re.sub(r"[^a-z0-9]+", "_", clean_idea.lower()).strip("_")
        wid = schema.make_slug(ascii_words if len(ascii_words) >= 3 else f"wp_{uuid4().hex[:8]}")

    path = wallpaper_file(ctx, wid)
    if path.is_file():
        return build_view(ctx, wid)

    attrs, plan = _heuristic_initial_draft(clean_idea, trend_row)
    refs = [{"kind": "visual", "url": u, "title": "", "borrow": "", "image": ""} for u in urls]
    if trend_row and trend_row.get("url"):
        refs.append({
            "kind": "inspiration",
            "url": trend_row["url"],
            "title": trend_row.get("title", ""),
            "borrow": trend_row.get("evidence", ""),
            "image": trend_row.get("image", "") if str(trend_row.get("image", "")).startswith("http") else "",
        })
    plan["references"] = refs

    rec = schema.normalize_record({
        "id": wid,
        "version": 1,
        "stage": "planning",
        "origin": {
            "kind": "trend" if trend_row else "idea",
            "idea": clean_idea,
            "trend_id": trend_row["id"] if trend_row else "",
        },
        "attributes": attrs,
        "plan": plan,
        "history": [{"at": schema.now_iso(), "action": "created", "version": 1, "note": "立项并生成初始规划"}],
    })
    if ctx.demo:
        tid, mid = chat_threads.start_turn(
            rec,
            "planning",
            user_text=clean_idea,
            default_title="初始自动规划",
            initial_step="解析创作主题与参考素材…",
        )
        with record_lock(path):
            save_record(path, rec)
        chat_threads.push_step(ctx, wid, tid, mid, "自动匹配渲染管线、六路情境开关与目标画幅比例", status="done")
        chat_threads.finish_turn(
            ctx,
            wid,
            tid,
            mid,
            f"已为你生成「{plan['title']}」的初始结构化属性与画面规划，你可以随时在当前对话框继续提出修改意见。",
            changes=[
                {"label": "渲染与风格", "detail": f"{attrs['art_style']} · {attrs['category']}"},
                {"label": "目标比例", "detail": " / ".join(attrs["target_aspects"])},
            ],
        )
    else:
        with record_lock(path):
            save_record(path, rec)
        for u in urls:
            reference_frames.schedule(ctx, wid, u)
        start_draft_job(ctx, wid, clean_idea, user_text=clean_idea, default_title="初始自动规划")
    return build_view(ctx, wid)


def create_from_trend(ctx, row: dict) -> dict:
    idea = row.get("idea") or f"围绕热点「{row.get('title', '')}」创作互动动态壁纸"
    return create_from_idea(ctx, idea, explicit_id="wp_" + schema.make_slug(row["id"]), trend_row=row)


def _cover_source(ctx, wid: str, rec: dict) -> tuple[Path | None, str]:
    bundle_path = resolve_bundle_path(ctx, rec["delivery"].get("path", ""))
    if bundle_path and bundle_path.is_file():
        return bundle_path, "image/webp"
    src_dir = ctx.root / "tools" / f"{wid}_src"
    for name in ("cover.webp", "cover_preview.webp", "cover.png"):
        cand = src_dir / name
        if cand.is_file():
            return cand, mimetypes.guess_type(cand.name)[0] or "image/webp"
    for c in reversed(rec["concepts"]):
        if c["image"].startswith("wallpapers/assets/"):
            cp = ctx.data / c["image"]
            if cp.is_file():
                return cp, mimetypes.guess_type(cp.name)[0] or "image/png"
    for r in rec["plan"]["references"]:
        if r.get("image", "").startswith("wallpapers/assets/"):
            rp = ctx.data / r["image"]
            if rp.is_file():
                return rp, mimetypes.guess_type(rp.name)[0] or "image/webp"
    return None, ""


def _preview_url(ctx, wid: str, rec: dict) -> str:
    bundle_path = resolve_bundle_path(ctx, rec["delivery"].get("path", ""))
    if bundle_path and rec["delivery"].get("verified") and rec["delivery"]["manifest"].get("scene_type") == "webgl_shader":
        return "/preview/index.html?scene=" + quote(wwp_preview.scene_key("package", bundle_path))
    src_dir = ctx.root / "tools" / f"{wid}_src"
    if (src_dir / "index.html").is_file():
        return "/preview/index.html?scene=" + quote(wwp_preview.scene_key("source", src_dir))
    return ""


def _marketing_files(ctx, wid: str) -> list[dict]:
    base = (ctx.data / "marketing/output" / wid) if ctx.demo else (projects.MARKETING / "output" / wid)
    if not base.is_dir():
        return []
    files = []
    for p in sorted(base.rglob("*")):
        if not p.is_file() or p.suffix.lower() not in {".mp4", ".webm", ".webp", ".png", ".jpg", ".jpeg", ".html", ".md"}:
            continue
        rel = p.relative_to(base).as_posix()
        files.append({
            "name": p.name,
            "rel": rel,
            "ext": p.suffix.lower(),
            "bytes": p.stat().st_size,
            "url": f"/studio-api/pipeline/marketing-asset/{quote(wid)}/{quote(rel)}",
        })
    return files


def build_summary(ctx, wid: str) -> dict:
    rec, tok = load_record(ctx, wid)
    rec, healed_tok = _reconcile_stale_running(ctx, wid, rec)
    if healed_tok:
        tok = healed_tok
    rec, synced_tok = sync_delivery_if_newer(ctx, wid, rec)
    if synced_tok:
        tok = synced_tok
    sha = rec["delivery"].get("sha", "")
    checks = {m: delivery_checks.report(ctx, sha, m) for m in ("simulator", "device")} if sha else {}
    if (
        sha
        and rec["stage"] == "implementation"
        and rec["jobs"]["build"].get("status") != "running"
        and checks.get("simulator", {}).get("status") == "passed"
    ):
        _advance_to_tagging_if_ready(ctx, wid, sha)
        rec, tok = load_record(ctx, wid)

    cov_path, _ = _cover_source(ctx, wid, rec)
    ext_thumb = next((r["image"] for r in rec["plan"]["references"] if r.get("image", "").startswith("http")), "")
    cover_url = f"/studio-api/pipeline/cover/{quote(wid)}?v={tok[:10]}" if cov_path else ext_thumb

    action_needed = rec["stage"] in ("planning", "concept", "tagging")
    if rec["stage"] == "planning" and rec["jobs"]["draft"]["status"] == "running":
        action_needed = False
    if rec["stage"] == "concept" and rec["jobs"]["concept"]["status"] == "running":
        action_needed = False

    flat_tags = []
    for group in ("style", "subject", "features", "mood"):
        for t in rec["catalog"]["tags"].get(group, []):
            if t not in flat_tags:
                flat_tags.append(t)

    return {
        "id": wid,
        "title": rec["plan"]["title"],
        "subtitle": rec["plan"]["subtitle"],
        "stage": rec["stage"],
        "stage_label": schema.STAGE_LABELS[rec["stage"]],
        "version": rec["version"],
        "action_needed": action_needed,
        "attributes": rec["attributes"],
        "cover_url": cover_url,
        "preview_url": _preview_url(ctx, wid, rec),
        "verified": rec["delivery"].get("verified", False),
        "sha": sha,
        "size_bytes": rec["delivery"].get("size_bytes", 0),
        "checks": {
            "simulator": checks.get("simulator", {}).get("status", ""),
            "device": checks.get("device", {}).get("status", ""),
        },
        "supported_aspects": [a["id"] for a in rec["catalog"]["supported_aspects"] if a["enabled"]],
        "tags": flat_tags[:8],
        "jobs": rec["jobs"],
        "thread_count": len(rec["threads"]),
        "thread_running": any(t["status"] == "running" for t in rec["threads"]),
        "updated": rec["updated"],
    }


def build_view(ctx, wid: str) -> dict:
    summary = build_summary(ctx, wid)
    rec, tok = load_record(ctx, wid)
    sha = rec["delivery"].get("sha", "")
    checks = {m: delivery_checks.report(ctx, sha, m) for m in ("simulator", "device")} if sha else {}
    ref_frames = {}
    for r in rec["plan"]["references"]:
        if r.get("kind") == "visual" and r.get("url"):
            ref_frames[r["url"]] = reference_frames.cached(ctx, wid, r["url"])
    return {
        **summary,
        "token": tok,
        "record": rec,
        "checks_detail": checks,
        "reference_frames": ref_frames,
        "marketing_files": _marketing_files(ctx, wid),
        "taxonomy": schema.taxonomy_payload(),
        "image_service": image_config(ctx),
    }


def _launch_build_worker(ctx, wid: str, rec: dict, note: str = "", thread_id: str = "") -> tuple[dict, str]:
    key = uuid4().hex
    snap = copy.deepcopy(rec)
    prev_worktree = rec.get("jobs", {}).get("build", {}).get("worktree", "")
    brief_rel = f"wallpapers/handoffs/{wid}/v{rec['version']}-{key}.md"
    brief_text = render_brief(rec, "development")
    if note:
        brief_text += f"\n## 本轮创作者返修原话\n{note}\n"
    demo_spec = None
    if ctx.demo:
        demo_spec = evolution.expand_implementation_intent(ctx, rec, note)
        brief_text += "\n" + evolution.render_expanded_spec_markdown(demo_spec)
    atomic_write(ctx.data / brief_rel, brief_text.encode("utf-8"))

    tid, mid = chat_threads.start_turn(
        rec,
        "implementation",
        user_text=note,
        thread_id=thread_id or "@auto",
        default_title="编码实施与打包",
        initial_step="挂载自进化经验手册，动效导演正在拆解图层与动态规格…" if note else "挂载自进化经验手册，准备独立 Git 工作树…",
    )

    rec["stage"] = "implementation"
    rec["jobs"]["build"] = {
        "id": key,
        "status": "complete" if ctx.demo else "running",
        "detail": "演示模式已生成含动效导演规格的开发交接单" if ctx.demo else "正在拆解动效规格并启动 AI 编码与视觉自审…",
        "at": schema.now_iso(),
        "thread_id": tid,
        **({"worktree": prev_worktree} if prev_worktree else {}),
        **({"note": note} if note else {}),
    }
    rec["history"].append({"at": schema.now_iso(), "action": "start-build", "version": rec["version"], "note": note or "确认画面，启动编码实施"})
    path = wallpaper_file(ctx, wid)
    rec, _ = save_record(path, rec)

    if note:
        evolution.schedule_distill(ctx, wid, "implementation", note, snap, tid, mid)

    if ctx.demo:
        if demo_spec and note:
            chat_threads.push_step(ctx, wid, tid, mid, f"🎬 {demo_spec['director_summary']}")
        chat_threads.push_step(ctx, wid, tid, mid, f"已写入开发交接规格单 ({brief_rel})", status="done")
        chat_threads.finish_turn(
            ctx,
            wid,
            tid,
            mid,
            (demo_spec["director_summary"] + "\n\n" if (demo_spec and note) else "")
            + "演示模式不启动外部写码进程；你可以直接导入或扫描本地 .wwp.webp 签名包体验后续自动测试。",
            changes=[{"label": "交接规格单", "detail": f"V{rec['version']} · 含自进化动效规格"}],
        )
    else:
        try:
            proc = subprocess.Popen(
                [sys.executable, "-m", "workbench.development", str(ctx.root), str(ctx.data), wid, key, tid, mid],
                cwd=Path(__file__).resolve().parents[1],
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            )
            register_proc(f"{wid}:{tid}", proc.pid)
            with record_lock(path):
                fresh_p, _ = load_record(ctx, wid)
                if fresh_p["jobs"]["build"].get("id") == key:
                    fresh_p["jobs"]["build"]["pid"] = proc.pid
                    save_record(path, fresh_p)
        except OSError as exc:
            with record_lock(path):
                fresh, _ = load_record(ctx, wid)
                fresh["jobs"]["build"]["status"] = "failed"
                fresh["jobs"]["build"]["detail"] = f"启动制作进程失败：{exc}"
                save_record(path, fresh)
            chat_threads.finish_turn(ctx, wid, tid, mid, f"启动制作进程失败：{exc}", failed=True)
    return rec, tid


def _run_ai_tagging(ctx, wid: str, instruction: str, thread_id: str, msg_id: str):
    path = wallpaper_file(ctx, wid)
    try:
        rec, _ = load_record(ctx, wid)
        old_cat = copy.deepcopy(rec["catalog"])
        provider = trends.read(ctx, "settings", trends.DEFAULT)["ai"]
        if ctx.demo or provider == "off":
            chat_threads.push_step(ctx, wid, thread_id, msg_id, "结合当前实测结果与指令调整标签与适配说明…")
            new_cat, reply_text = chat_threads.demo_revise_catalog(rec, instruction)
        else:
            chat_threads.push_step(ctx, wid, thread_id, msg_id, f"调用 {provider} 优化多维标签与画面比例说明…")
            reply_schema = {
                "type": "object",
                "properties": {
                    "reply_summary": {"type": "string"},
                    "enabled_aspects": {"type": "array", "items": {"type": "string", "enum": list(schema.ASPECT_IDS)}},
                    "aspect_note": {"type": "string"},
                    "style_tags": {"type": "array", "items": {"type": "string"}},
                    "subject_tags": {"type": "array", "items": {"type": "string"}},
                    "feature_tags": {"type": "array", "items": {"type": "string"}},
                    "mood_tags": {"type": "array", "items": {"type": "string"}},
                },
                "required": ["reply_summary", "enabled_aspects", "aspect_note", "style_tags", "subject_tags", "feature_tags", "mood_tags"],
                "additionalProperties": False,
            }
            prompt = (
                "请根据创作者指令优化这款动态壁纸的适配画面比例与多维标签（中文）。\n"
                f"当前壁纸：{json.dumps({'attributes': rec['attributes'], 'plan': rec['plan'], 'catalog': rec['catalog']}, ensure_ascii=False)}\n"
                f"创作者指令：{instruction}"
            )
            res = trends.structured_reply(prompt, reply_schema, provider)
            sha = rec["delivery"].get("sha", "")
            checks = {m: delivery_checks.report(ctx, sha, m) for m in ("simulator", "device")} if sha else {}
            new_cat = schema.normalize_catalog(
                {
                    "confirmed": rec["catalog"].get("confirmed", False),
                    "supported_aspects": [{"id": aid, "enabled": aid in res["enabled_aspects"]} for aid in schema.ASPECT_IDS],
                    "aspect_note": res["aspect_note"],
                    "tags": {
                        "style": res["style_tags"],
                        "subject": res["subject_tags"],
                        "features": res["feature_tags"],
                        "mood": res["mood_tags"],
                    },
                    "archived_paths": rec["catalog"].get("archived_paths", []),
                },
                rec["attributes"],
                rec["plan"],
                rec["delivery"],
                checks,
            )
            reply_text = res["reply_summary"]

        with record_lock(path):
            fresh, _ = load_record(ctx, wid)
            fresh["catalog"] = schema.normalize_catalog(new_cat, fresh["attributes"], fresh["plan"], fresh["delivery"])
            save_record(path, fresh)
        changes = chat_threads.diff_catalog(old_cat, fresh["catalog"])
        chat_threads.push_step(ctx, wid, thread_id, msg_id, f"标签与适配比例已更新（共 {len(changes)} 项调整）", status="done")
        chat_threads.finish_turn(ctx, wid, thread_id, msg_id, reply_text, changes=changes)
    except Exception as exc:
        chat_threads.finish_turn(ctx, wid, thread_id, msg_id, f"标签调整失败：{str(exc)[:260]}", failed=True)


def get(ctx, route: str, query: dict):
    if route == "list":
        wallpapers_dir = ctx.data / "wallpapers"
        items = []
        if wallpapers_dir.is_dir():
            for f in sorted(wallpapers_dir.glob("*.json")):
                try:
                    items.append(build_summary(ctx, f.stem))
                except PipelineError:
                    continue
        items.sort(key=lambda x: (not x["action_needed"], x["stage"] == "archived", x["updated"]), reverse=False)
        # Sort: action_needed first, then active non-archived, sorted by updated desc within groups
        items.sort(key=lambda x: (0 if x["action_needed"] else (2 if x["stage"] == "archived" else 1), -_ts(x["updated"])))
        return {"items": items, "taxonomy": schema.taxonomy_payload(), "image_service": image_config(ctx)}

    if route == "adb-devices":
        if ctx.demo:
            return {"devices": []}
        try:
            return {"devices": delivery_checks.list_adb_devices(ctx)["devices"]}
        except Exception as exc:
            return {"devices": [], "error": str(exc)}

    if route == "detail":
        return build_view(ctx, query.get("id", ""))

    if route == "brief":
        rec, _ = load_record(ctx, query.get("id", ""))
        kind = "concept" if query.get("kind") == "concept" else "development"
        return {"text": render_brief(rec, kind)}

    if route.startswith("cover/"):
        wid = route.split("/", 1)[1]
        rec, _ = load_record(ctx, wid)
        cov_path, mime = _cover_source(ctx, wid, rec)
        if not cov_path:
            raise FileNotFoundError("暂无封面。")
        return cov_path, mime

    if route.startswith("evidence/"):
        parts = route.split("/")
        if len(parts) != 6:
            raise FileNotFoundError
        _, wid, sha, mode, run_id, filename = parts
        rec, _ = load_record(ctx, wid)
        if not (
            re.fullmatch(r"[a-f0-9]{64}", sha)
            and mode in ("simulator", "device")
            and re.fullmatch(r"[a-f0-9]{32}", run_id)
            and re.fullmatch(r"(?:device|\d+x\d+)\.png", filename)
        ):
            raise FileNotFoundError
        target = (ctx.data / "checks" / sha / mode / run_id / filename).resolve()
        if not target.is_relative_to((ctx.data / "checks").resolve()) or not target.is_file():
            raise FileNotFoundError
        return target, "image/png"

    if route.startswith("marketing-asset/"):
        _, wid, rel = route.split("/", 2)
        wid = schema.clean_str(wid, 96)
        if not schema.ID_RX.fullmatch(wid) or any(part in ("", ".", "..") or part.startswith(".") for part in rel.split("/")):
            raise FileNotFoundError
        base = ((ctx.data / "marketing/output" / wid) if ctx.demo else (projects.MARKETING / "output" / wid)).resolve()
        target = (base / rel).resolve()
        if not target.is_relative_to(base) or not target.is_file():
            raise FileNotFoundError
        mime = {".md": "text/plain; charset=utf-8"}.get(target.suffix.lower()) or mimetypes.guess_type(target.name)[0] or "application/octet-stream"
        return target, mime

    raise FileNotFoundError


def _ts(iso_str: str) -> float:
    try:
        from datetime import datetime
        return datetime.fromisoformat(iso_str).timestamp()
    except Exception:
        return 0.0


def _detect_chat_routing(message: str, current_scope: str, current_stage: str, has_existing_thread: bool) -> dict:
    msg = message.strip()
    wants_concept_rewind = bool(
        re.search(r"(先改|退回|回到|重做|重画|重出|生成新版|先出|先看|先确认)[^\n。！？]{0,16}(概念图|动作图|预览图|画稿|第\s*[2二②]\s*步)", msg)
        or re.search(r"(概念图|动作图)[^\n。！？]{0,10}(确认效果|先确认|重画|重出)", msg)
    )
    if wants_concept_rewind:
        bump = current_stage in ("implementation", "tagging", "archived") or current_scope != "concept" or ("新版" in msg)
        return {"mode": "rewind_concept", "scope": "concept", "bump_version": bump}

    wants_plan_rewind = bool(
        re.search(r"(退回|回到|重做|重新|先改)[^\n。！？]{0,14}(规划|方案|属性|第\s*[1一①]\s*步)", msg)
    )
    if wants_plan_rewind and (current_stage != "planning" or current_scope != "planning"):
        return {"mode": "rewind_planning", "scope": "planning", "bump_version": True}

    wants_test_only = bool(
        re.search(r"(真机|手机|模拟器)[^\n。！？]{0,12}(调试|测试|实测|推包|重测|跑一下)", msg)
        and not any(k in msg for k in ("改成", "修改", "单调", "层叠", "叠层", "重画", "增加", "换成"))
    )
    if wants_test_only:
        test_mode = "simulator" if "模拟器" in msg else "device"
        return {"mode": "run_test", "scope": "implementation", "test_mode": test_mode}

    if (
        not has_existing_thread
        and current_scope == "tagging"
        and not any(k in msg.lower() for k in ("标签", "tag", "比例", "归档", "分类"))
        and any(k in msg for k in ("动效", "效果", "单调", "卡纸", "层叠", "叠层", "滑动", "翻页", "流动", "粒子", "光影", "碰撞", "代码", "改成"))
    ):
        return {"mode": "normal", "scope": "implementation", "bump_version": False}

    return {"mode": "normal", "scope": current_scope, "bump_version": False}


def _cancel_active_workers_locked(wid: str, rec: dict):
    cancel_procs(f"{wid}:")
    bpid = int(rec.get("jobs", {}).get("build", {}).get("pid") or 0)
    if bpid > 0:
        kill_process_tree(bpid)
    for jkey in ("draft", "concept", "build"):
        j = rec["jobs"][jkey]
        if j.get("status") == "running":
            j["id"] = ""
            j["status"] = "delivered" if (jkey == "build" and rec["delivery"].get("verified")) else "idle"
            j["detail"] = "已切换至新版阶段任务"
            j.pop("pid", None)
            j.pop("note", None)
    for th in rec.get("threads", []):
        if th.get("status") == "running":
            th["status"] = "idle"
            for m in reversed(th.get("messages") or []):
                if m.get("role") == "assistant" and m.get("status") == "running":
                    for s in m.get("steps") or []:
                        if s.get("status") == "running":
                            s["status"] = "done"
                    m["status"] = "done"
                    if not m.get("content"):
                        m["content"] = "已根据最新指令切换阶段并终止旧任务。"
                    break


def _run_quick_check_in_chat(ctx, wid: str, check_mode: str, tid: str, mid: str):
    path = wallpaper_file(ctx, wid)
    rec, _ = load_record(ctx, wid)
    bundle_path = resolve_bundle_path(ctx, rec["delivery"].get("path", ""))
    if not bundle_path or not rec["delivery"].get("verified"):
        chat_threads.finish_turn(ctx, wid, tid, mid, "当前尚未发现已验签的 .wwp.webp 成品包，请先完成编码打包。", failed=True)
        return
    label = "Android 真机热推包实测" if check_mode == "device" else "桌面多比例模拟器实测"
    chat_threads.push_step(ctx, wid, tid, mid, f"正在直接执行 {label}（无需重新编译代码）…")
    bundle = {
        "sha": rec["delivery"]["sha"],
        "path": str(bundle_path),
        "manifest": rec["delivery"]["manifest"],
        "product_id": wid,
    }
    res = delivery_checks.run_check(ctx, bundle, check_mode, retry=True)
    ok = res.get("status") == "passed"
    if ok:
        _advance_to_tagging_if_ready(ctx, wid, bundle["sha"])
    detail = res.get("detail") or ("实测通过" if ok else "实测未通过")
    imgs = []
    if ok and res.get("images") and res.get("run"):
        # Surface notice via badge & reply
        pass
    chat_threads.finish_turn(
        ctx,
        wid,
        tid,
        mid,
        f"{'✅ ' if ok else '⚠️ '}{label}结果：{detail}",
        changes=[{"label": label, "detail": "通过" if ok else res.get("status", "未通过")}],
        images=imgs,
        failed=not ok,
    )


def post(ctx, route: str, data: dict):
    if route == "create":
        return create_from_idea(ctx, data.get("idea", ""), data.get("id", ""))

    if route == "adb-connect":
        return delivery_checks.connect_wireless_adb(
            ctx,
            str(data.get("address", "")),
            str(data.get("pair_address", "")),
            str(data.get("pair_code", "")),
        )

    wid = schema.clean_str(data.get("id", ""), 96)
    path = wallpaper_file(ctx, wid)

    if route == "reference-frames":
        address = schema.clean_url(data.get("url", ""))
        job = reference_frames.schedule(ctx, wid, address, retry=bool(data.get("retry")))
        if job:
            job.result()
        return build_view(ctx, wid)

    if route == "run-check":
        mode = data.get("mode", "simulator")
        rec, _ = load_record(ctx, wid)
        bundle_path = resolve_bundle_path(ctx, rec["delivery"].get("path", ""))
        if not bundle_path or not rec["delivery"].get("verified"):
            raise PipelineError("尚未发现已验签的 .wwp.webp 成品包。")
        bundle = {
            "sha": rec["delivery"]["sha"],
            "path": str(bundle_path),
            "manifest": rec["delivery"]["manifest"],
            "product_id": wid,
            "preferred_serial": schema.clean_str(data.get("serial", ""), 120),
        }
        res = delivery_checks.run_check(ctx, bundle, mode, retry=bool(data.get("retry", True)))
        if res.get("status") == "passed":
            _advance_to_tagging_if_ready(ctx, wid, bundle["sha"])
        return build_view(ctx, wid)

    if route == "push-device":
        rec, _ = load_record(ctx, wid)
        bundle_path = resolve_bundle_path(ctx, rec["delivery"].get("path", ""))
        if not bundle_path or not rec["delivery"].get("verified"):
            raise PipelineError("尚未发现可投递的已验签壁纸包。")
        bundle = {
            "sha": rec["delivery"]["sha"],
            "path": str(bundle_path),
            "manifest": rec["delivery"]["manifest"],
            "product_id": wid,
        }
        info = delivery_checks.push_to_device(
            ctx,
            bundle,
            open_preview=True,
            preferred_serial=schema.clean_str(data.get("serial", ""), 120),
        )
        return {"pushed": info, "view": build_view(ctx, wid)}

    if route == "rescan-delivery":
        rec, _ = load_record(ctx, wid)
        sync_delivery_if_newer(ctx, wid, rec, force=True)
        return build_view(ctx, wid)

    if route == "cancel-turn":
        target_tid = schema.clean_str(data.get("thread_id", ""), 80)
        cancel_procs(f"{wid}:{target_tid}" if target_tid else f"{wid}:")
        with record_lock(path):
            rec, _ = load_record(ctx, wid)
            build_pid = int(rec.get("jobs", {}).get("build", {}).get("pid") or 0)
            if build_pid > 0 and (
                not target_tid or rec.get("jobs", {}).get("build", {}).get("thread_id") == target_tid
            ):
                kill_process_tree(build_pid)
            for th in rec.get("threads", []):
                if target_tid and th["id"] != target_tid:
                    continue
                if th.get("status") != "running":
                    continue
                th["status"] = "idle"
                th["updated_at"] = schema.now_iso()
                for m in reversed(th.get("messages") or []):
                    if m.get("role") == "assistant" and m.get("status") == "running":
                        for s in m.get("steps") or []:
                            if s.get("status") == "running":
                                s["status"] = "done"
                        m.setdefault("steps", []).append({
                            "text": "⏹ 已由人工手动终止执行",
                            "status": "failed",
                            "at": schema.now_iso(),
                        })
                        m["status"] = "failed"
                        if not m.get("content"):
                            m["content"] = "已手动终止本次会话执行，你可以直接修改提示词后重新发送。"
                        break
            for jkey in ("draft", "concept", "build"):
                j = rec["jobs"][jkey]
                if j.get("status") == "running":
                    if target_tid and jkey == "build" and j.get("thread_id") and j.get("thread_id") != target_tid:
                        continue
                    j["id"] = ""
                    j["status"] = "delivered" if (jkey == "build" and rec["delivery"].get("verified")) else "idle"
                    j["detail"] = "已手动终止本次执行"
                    j.pop("pid", None)
                    j.pop("note", None)
            save_record(path, rec)
        return build_view(ctx, wid)

    if route == "delete-thread":
        target_tid = schema.clean_str(data.get("thread_id", ""), 80)
        if not target_tid:
            raise PipelineError("请指定要移除的对话线程。")
        cancel_procs(f"{wid}:{target_tid}")
        with record_lock(path):
            rec, _ = load_record(ctx, wid)
            if rec.get("jobs", {}).get("build", {}).get("thread_id") == target_tid:
                bpid = int(rec["jobs"]["build"].get("pid") or 0)
                if bpid > 0:
                    kill_process_tree(bpid)
                if rec["jobs"]["build"].get("status") == "running":
                    rec["jobs"]["build"]["id"] = ""
                    rec["jobs"]["build"]["status"] = "delivered" if rec["delivery"].get("verified") else "idle"
                    rec["jobs"]["build"]["detail"] = "已关闭对应对话线程"
                    rec["jobs"]["build"].pop("pid", None)
            rec["threads"] = [t for t in rec.get("threads", []) if t["id"] != target_tid]
            save_record(path, rec)
        return build_view(ctx, wid)

    with record_lock(path):
        rec, tok = load_record(ctx, wid)
        if data.get("token") and data["token"] != tok:
            raise Conflict("该壁纸档案刚有后台任务或其他窗口更新，已为你同步最新状态，请确认后再操作。")

        if route == "save-plan":
            if "attributes" in data:
                rec["attributes"] = schema.normalize_attributes({**rec["attributes"], **data["attributes"]})
            if "plan" in data:
                incoming = {**rec["plan"], **data["plan"]}
                if "references" not in data["plan"]:
                    incoming["references"] = rec["plan"]["references"]
                rec["plan"] = schema.normalize_plan(wid, incoming)
            new_digest = schema.compute_plan_digest(rec["attributes"], rec["plan"])
            if new_digest != rec["plan_digest"]:
                rec["version"] += 1
                rec["history"].append({"at": schema.now_iso(), "action": "edit-plan", "version": rec["version"], "note": "手动调整规划与属性"})
            rec["catalog"] = schema.normalize_catalog(None, rec["attributes"], rec["plan"], rec["delivery"])
            save_record(path, rec)
            return build_view(ctx, wid)

        if route == "add-reference":
            raw_share = schema.clean_str(data.get("url", ""), 4000)
            m = re.search(r'https?://[^\s<>"，。！？【】「」《》）]+', raw_share)
            if not m:
                raise PipelineError("请粘贴包含 http(s) 的参考链接。")
            addr = schema.clean_url(m.group(0))
            title_hint = raw_share.replace(m.group(0), "").strip()[:120]
            if not any(r.get("url") == addr for r in rec["plan"]["references"]):
                rec["plan"]["references"].append({"kind": "visual", "url": addr, "title": title_hint, "borrow": schema.clean_str(data.get("borrow", ""), 600), "image": ""})
                save_record(path, rec)
                reference_frames.schedule(ctx, wid, addr)
            return build_view(ctx, wid)

        if route == "upload-reference":
            asset_rel = save_uploaded_image(ctx, wid, data.get("content", ""))
            rec["plan"]["references"].append({
                "kind": "inspiration",
                "url": "",
                "title": schema.clean_str(data.get("title") or "本地参考图", 160),
                "borrow": schema.clean_str(data.get("borrow", ""), 600),
                "image": asset_rel,
            })
            save_record(path, rec)
            return build_view(ctx, wid)

        if route == "remove-reference":
            idx = int(data.get("index", -1))
            if 0 <= idx < len(rec["plan"]["references"]):
                rec["plan"]["references"].pop(idx)
                save_record(path, rec)
            return build_view(ctx, wid)

        if route == "create-thread":
            scope = data.get("scope") if data.get("scope") in chat_threads.SCOPE_DEFAULTS else (rec["stage"] if rec["stage"] != "archived" else "tagging")
            th = chat_threads.create_thread(rec, scope, schema.clean_str(data.get("title", ""), 80))
            save_record(path, rec)
            return {"thread_id": th["id"], "view": build_view(ctx, wid)}

        if route == "rename-thread":
            tid = schema.clean_str(data.get("thread_id", ""), 80)
            title = schema.clean_str(data.get("title", ""), 80)
            if not title:
                raise PipelineError("请输入对话标签标题。")
            th = next((t for t in rec["threads"] if t["id"] == tid), None)
            if not th:
                raise PipelineError("未找到该对话线程。", 404)
            th["title"] = title
            th["updated_at"] = schema.now_iso()
            save_record(path, rec)
            return build_view(ctx, wid)

        if route == "chat":
            message = schema.clean_str(data.get("message", ""), 3000)
            if not message:
                raise PipelineError("请输入你想让 AI 修改的内容。")
            thread_id = schema.clean_str(data.get("thread_id", ""), 80)
            existing_th = next((t for t in rec["threads"] if t["id"] == thread_id), None) if thread_id else None
            default_scope = rec["stage"] if rec["stage"] != "archived" else "tagging"
            base_scope = data.get("scope") if data.get("scope") in chat_threads.SCOPE_DEFAULTS else (existing_th["scope"] if existing_th else default_scope)
            routing = _detect_chat_routing(message, base_scope, rec["stage"], bool(existing_th))
            scope = routing["scope"]

            if routing["mode"] == "run_test":
                test_mode = routing["test_mode"]
                use_tid = thread_id if (existing_th and existing_th["scope"] == "implementation") else ""
                tid, mid = chat_threads.start_turn(
                    rec,
                    "implementation",
                    user_text=message,
                    thread_id=use_tid,
                    default_title="真机调试实测" if test_mode == "device" else "模拟器实测",
                    initial_step="识别到实测指令，准备直接推包运行客观诊断…",
                )
                save_record(path, rec)
                if ctx.demo:
                    chat_threads.finish_turn(ctx, wid, tid, mid, "演示模式不直接操作物理手机，可在真机卡片或模拟器中查看。")
                else:
                    DRAFT_POOL.submit(_run_quick_check_in_chat, ctx, wid, test_mode, tid, mid)
                return {"thread_id": tid, "view": build_view(ctx, wid)}

            if routing["mode"] in ("rewind_planning", "rewind_concept"):
                _cancel_active_workers_locked(wid, rec)

            if scope == "planning":
                use_tid = thread_id if (existing_th and existing_th["scope"] == "planning") else ""
                rec["stage"] = "planning"
                save_record(path, rec)
                _, _, tid = start_draft_job(ctx, wid, message, thread_id=use_tid, user_text=message, is_feedback=True)
                return {"thread_id": tid, "view": build_view(ctx, wid)}

            if scope == "concept":
                snap = copy.deepcopy(rec)
                prev_ver = rec["version"]
                if routing["bump_version"]:
                    rec["version"] += 1
                    if any(k in message for k in ("动效", "滑动", "翻页", "交叠", "流动", "层叠", "叠层")):
                        rec["attributes"]["requires_action_image"] = True
                        rec["plan"]["motion"] = (rec["plan"]["motion"].rstrip("。") + f"；V{rec['version']} 升级：{message[:240]}").strip("；")
                        rec["plan"]["storyboard"] = (rec["plan"]["storyboard"].rstrip("。") + f"；V{rec['version']} 分镜：{message[:240]}").strip("；")
                    else:
                        rec["plan"]["composition"] = (rec["plan"]["composition"].rstrip("。") + f"；V{rec['version']} 调整：{message[:240]}").strip("；")
                    rec["plan_digest"] = schema.compute_plan_digest(rec["attributes"], rec["plan"])

                rec["stage"] = "concept"
                has_action = rec["attributes"]["requires_action_image"] or any(
                    c["role"] == "动作图" and c["plan_digest"] == rec["plan_digest"] for c in rec["concepts"]
                )
                if "动作图" in message and "概念图" not in message:
                    roles = ["动作图"]
                elif has_action:
                    roles = ["概念图", "动作图"]
                else:
                    roles = ["概念图"]

                use_tid = thread_id if (existing_th and existing_th["scope"] == "concept" and not routing["bump_version"]) else ""
                default_th_title = (
                    f"V{rec['version']} · {chat_threads.derive_thread_title(message, 'concept')}"
                    if routing["bump_version"]
                    else ""
                )
                first_step = (
                    f"↩️ 已自动退回第 ② 步并升至 V{rec['version']}（锁定 V{prev_ver} 底图美术锚点，准备绘制 {', '.join(roles)}）…"
                    if routing["bump_version"]
                    else "读取画面修改要求与自进化经验…"
                )
                tid, mid = chat_threads.start_turn(
                    rec,
                    "concept",
                    user_text=message,
                    thread_id=use_tid,
                    default_title=default_th_title,
                    initial_step=first_step,
                )
                rec["history"].append({
                    "at": schema.now_iso(),
                    "action": "rewind-concept" if routing["bump_version"] else "request-concept",
                    "version": rec["version"],
                    "note": message[:120],
                })
                rec, _ = save_record(path, rec)
                evolution.schedule_distill(ctx, wid, "concept", message, snap, tid, mid)
                if ctx.demo:
                    chat_threads.finish_turn(
                        ctx,
                        wid,
                        tid,
                        mid,
                        f"已将任务退回第 ② 步并创建 V{rec['version']} 新版本（待确认 {', '.join(roles)}）。",
                        changes=[{"label": "阶段与版本", "detail": f"退回 ② 概念图确认 · V{prev_ver} → V{rec['version']}"}],
                    )
                else:
                    CONCEPT_POOL.submit(_run_concept_generation, ctx, wid, rec["plan_digest"], roles, message, tid, mid)
                return {"thread_id": tid, "view": build_view(ctx, wid)}

            if scope == "implementation":
                _, tid = _launch_build_worker(ctx, wid, rec, note=message, thread_id=thread_id)
                return {"thread_id": tid, "view": build_view(ctx, wid)}

            # scope == "tagging"
            tid, mid = chat_threads.start_turn(
                rec,
                "tagging",
                user_text=message,
                thread_id=thread_id,
                initial_step="读取当前标签与适配画面比例配置…",
            )
            save_record(path, rec)
            if ctx.demo:
                _run_ai_tagging(ctx, wid, message, tid, mid)
            else:
                DRAFT_POOL.submit(_run_ai_tagging, ctx, wid, message, tid, mid)
            return {"thread_id": tid, "view": build_view(ctx, wid)}

        if route == "revise-plan":
            note = schema.clean_str(data.get("note", ""), 2000)
            if not note:
                raise PipelineError("请输入给 AI 的修改想法。")
            rec["stage"] = "planning"
            save_record(path, rec)
            start_draft_job(ctx, wid, note, thread_id="@auto", user_text=note, is_feedback=True)
            return build_view(ctx, wid)

        if route == "approve-plan":
            if not rec["plan"]["title"] or not rec["plan"]["composition"]:
                raise PipelineError("请确保壁纸名称与构图说明已填写。")
            rec["stage"] = "concept"
            rec["history"].append({"at": schema.now_iso(), "action": "approve-plan", "version": rec["version"], "note": "确认规划与属性"})
            roles = ["概念图", "动作图"] if rec["attributes"]["requires_action_image"] else ["概念图"]
            missing = [r for r in roles if not any(c["role"] == r and c["plan_digest"] == rec["plan_digest"] for c in rec["concepts"])]
            if missing and not ctx.demo:
                tid, mid = chat_threads.start_turn(
                    rec,
                    "concept",
                    default_title="自动绘制概念图",
                    initial_step=f"规划已确认，准备绘制 {', '.join(missing)}…",
                )
                rec, _ = save_record(path, rec)
                CONCEPT_POOL.submit(_run_concept_generation, ctx, wid, rec["plan_digest"], missing, "", tid, mid)
            else:
                rec, _ = save_record(path, rec)
            return build_view(ctx, wid)

        if route in ("generate-concept", "revise-concept"):
            note = schema.clean_str(data.get("note", ""), 1600)
            role = data.get("role")
            if role in ("概念图", "动作图"):
                roles = [role]
            else:
                roles = ["概念图", "动作图"] if rec["attributes"]["requires_action_image"] else ["概念图"]
            rec["stage"] = "concept"
            tid, mid = chat_threads.start_turn(
                rec,
                "concept",
                user_text=note,
                thread_id="@auto",
                default_title="概念图生成与微调",
                initial_step=f"准备生成 {', '.join(roles)}…",
            )
            rec["history"].append({"at": schema.now_iso(), "action": "request-concept", "version": rec["version"], "note": note or "生成概念图"})
            rec, _ = save_record(path, rec)
            CONCEPT_POOL.submit(_run_concept_generation, ctx, wid, rec["plan_digest"], roles, note, tid, mid)
            return build_view(ctx, wid)

        if route == "upload-concept":
            role = data.get("role") if data.get("role") in ("概念图", "动作图") else "概念图"
            asset_rel = save_uploaded_image(ctx, wid, data.get("content", ""))
            rec["concepts"] = [c for c in rec["concepts"] if not (c["role"] == role and c["plan_digest"] == rec["plan_digest"])]
            rec["concepts"].append({
                "role": role,
                "title": schema.clean_str(data.get("title") or f"V{rec['version']} · {role}", 160),
                "image": asset_rel,
                "plan_version": rec["version"],
                "plan_digest": rec["plan_digest"],
            })
            rec["history"].append({"at": schema.now_iso(), "action": "upload-concept", "version": rec["version"], "note": f"手动上传{role}"})
            save_record(path, rec)
            return build_view(ctx, wid)

        if route == "remove-concept":
            img_target = data.get("image", "")
            rec["concepts"] = [c for c in rec["concepts"] if c["image"] != img_target]
            save_record(path, rec)
            return build_view(ctx, wid)

        if route in ("approve-concept", "rebuild"):
            current = [c for c in rec["concepts"] if c["plan_digest"] == rec["plan_digest"]]
            if route == "approve-concept" and not any(c["role"] == "概念图" for c in current):
                raise PipelineError("请等待概念图生成完成（或手动上传一张概念图）后再启动编码实施。")
            note = schema.clean_str(data.get("note", ""), 1600)
            _launch_build_worker(ctx, wid, rec, note=note)
            return build_view(ctx, wid)

        if route == "upload-package":
            payload = str(data.get("content", "")).split(",", 1)[-1]
            try:
                raw_pkg = base64.b64decode(payload, validate=True)
            except binascii.Error as exc:
                raise PipelineError("壁纸包编码无效。") from exc
            dest_tmp = ctx.data / "deliveries" / wid / f"upload-{uuid4().hex}.wwp.webp"
            atomic_write(dest_tmp, raw_pkg)
            info = inspect_package(dest_tmp)
            if not info["verified"]:
                dest_tmp.unlink(missing_ok=True)
                raise PipelineError(f"上传的包未通过 WWPK v2 验签：{info['error']}")
            final_dest = ctx.data / "deliveries" / wid / f"{info['sha']}.wwp.webp"
            os.replace(dest_tmp, final_dest)
            rec["delivery"] = {
                "sha": info["sha"],
                "path": final_dest.relative_to(ctx.data).as_posix(),
                "size_bytes": info["size_bytes"],
                "verified": True,
                "manifest": info["manifest"],
                "manual_override": {"status": "", "note": "", "at": ""},
            }
            rec["stage"] = "implementation"
            rec["history"].append({"at": schema.now_iso(), "action": "upload-package", "version": rec["version"], "note": "手动导入签名壁纸包"})
            rec, _ = save_record(path, rec)
            _maybe_auto_enqueue_simulator(ctx, wid, rec, final_dest)
            return build_view(ctx, wid)

        if route == "manual-override":
            status = data.get("status", "")
            note = schema.clean_str(data.get("note", ""), 1000)
            if status not in ("passed", "returned"):
                raise PipelineError("请选择人工放行或退回返修。")
            rec["delivery"]["manual_override"] = {"status": status, "note": note, "at": schema.now_iso()}
            if status == "passed":
                sha = rec["delivery"].get("sha", "")
                checks = {m: delivery_checks.report(ctx, sha, m) for m in ("simulator", "device")} if sha else {}
                rec["stage"] = "tagging"
                rec["catalog"] = schema.normalize_catalog(None, rec["attributes"], rec["plan"], rec["delivery"], checks)
                rec["history"].append({"at": schema.now_iso(), "action": "manual-pass", "version": rec["version"], "note": note or "人工放行进入打标定稿"})
            else:
                rec["stage"] = "implementation"
                rec["history"].append({"at": schema.now_iso(), "action": "manual-return", "version": rec["version"], "note": note or "退回修改"})
            save_record(path, rec)
            return build_view(ctx, wid)

        if route == "confirm-catalog":
            sha = rec["delivery"].get("sha", "")
            checks = {m: delivery_checks.report(ctx, sha, m) for m in ("simulator", "device")} if sha else {}
            incoming_cat = data.get("catalog") if isinstance(data.get("catalog"), dict) else {}
            cat = schema.normalize_catalog(incoming_cat, rec["attributes"], rec["plan"], rec["delivery"], checks)
            if not any(item["enabled"] for item in cat["supported_aspects"]):
                raise PipelineError("请至少勾选一项适配的画面比例。")
            flat_count = sum(len(v) for v in cat["tags"].values())
            if flat_count == 0:
                raise PipelineError("请至少保留或添加一个作品标签。")

            cat["confirmed"] = True
            bundle_path = resolve_bundle_path(ctx, rec["delivery"].get("path", ""))
            archived_paths = list(cat.get("archived_paths") or [])
            if bundle_path and bundle_path.is_file() and not ctx.demo:
                if not (ctx.root / "samples").is_dir():
                    raise PipelineError("找不到 Hub 壁纸库，请检查 WWP_HUB_ROOT。")
                if data.get("bundle_in_apk") and not (projects.HOST / "android/app/src/main/AndroidManifest.xml").is_file():
                    raise PipelineError("找不到 Android 宿主，请检查 WWP_HOST_ROOT。")
                sample_target = ctx.root / "samples" / f"{wid}.wwp.webp"
                if bundle_path.resolve() != sample_target.resolve():
                    atomic_write(sample_target, bundle_path.read_bytes())
                rel_sample = f"samples/{wid}.wwp.webp"
                if rel_sample not in archived_paths:
                    archived_paths.append(rel_sample)
                if data.get("bundle_in_apk"):
                    apk_target = projects.HOST / "android/app/src/main/assets/wallpapers" / f"{wid}.wwp.webp"
                    atomic_write(apk_target, bundle_path.read_bytes())
                    rel_apk = f"android/app/src/main/assets/wallpapers/{wid}.wwp.webp"
                    if rel_apk not in archived_paths:
                        archived_paths.append(rel_apk)
            cat["archived_paths"] = archived_paths
            if sha:
                atomic_write(
                    ctx.data / "checks" / sha / "catalog.json",
                    (json.dumps({"id": wid, "sha": sha, **cat}, ensure_ascii=False, indent=2) + "\n").encode("utf-8"),
                )
            rec["catalog"] = cat
            rec["stage"] = "archived"
            rec["history"].append({"at": schema.now_iso(), "action": "archived", "version": rec["version"], "note": "完成标签与画面比例定稿归档"})
            save_record(path, rec)
            return build_view(ctx, wid)

        if route == "reopen-stage":
            target_stage = data.get("stage", "")
            if target_stage not in ("planning", "concept", "implementation", "tagging"):
                raise PipelineError("目标阶段无效。")
            rec["stage"] = target_stage
            if target_stage != "archived":
                rec["catalog"]["confirmed"] = False
            rec["history"].append({"at": schema.now_iso(), "action": "reopen", "version": rec["version"], "note": f"回到「{schema.STAGE_LABELS[target_stage]}」阶段调整"})
            save_record(path, rec)
            return build_view(ctx, wid)

    raise PipelineError("未知流水线指令。", 404)
