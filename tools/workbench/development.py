"""Run an approved wallpaper build or revision with worktree inheritance, Intent Director, and visual self-critique."""
from __future__ import annotations

import json
import os
import queue
import shutil
import signal
import subprocess
import sys
import threading
import time
from pathlib import Path

import wwp_pack
from . import projects
from . import chat_threads, delivery_checks, evolution, pipeline, trends
from .server import Context, atomic_write, kill_process_tree, record_lock, register_proc, unregister_proc

# Checkpoint ceiling: build turns end at turn.completed/turn.failed events
# from Codex, so a build that never emits either event would hang until now
# forever (job stuck "running"). The deadline is a backstop against that
# hang, NOT a budget for normal work: a full build (code + pack + verify)
# can legitimately take a long time on a slow machine, so the default is
# conservative and large. Override per deployment with WWP_BUILD_TIMEOUT_SEC
# (seconds; <=0 disables). Concept art has its own 720s cap (concept_codex).
BUILD_TIMEOUT_SEC = 1800
STDERR_LOG_MAX_BYTES = 256 * 1024
_SENTINEL = object()


def _build_timeout_sec() -> float:
    raw = os.environ.get("WWP_BUILD_TIMEOUT_SEC", "")
    try:
        val = float(raw)
    except (TypeError, ValueError):
        return float(BUILD_TIMEOUT_SEC)
    return val if val > 0 else 0.0


def _kill_process_group(agent) -> None:
    """Terminate the whole Codex process group (gradle/adb children included).

    Mirrors the server.py kill_process_tree contract: on Windows taskkill
    /T walks the tree; on POSIX the child was started in its own session
    (start_new_session=True) so killpg can signal the group. Falls back to
    server.kill_process_tree/ agent.kill() when group signalling fails.
    """
    if os.name == "nt":
        if not kill_process_tree(agent.pid):
            try:
                agent.kill()
            except OSError:
                pass
        return
    try:
        os.killpg(os.getpgid(agent.pid), signal.SIGTERM)
    except (ProcessLookupError, PermissionError, OSError):
        if not kill_process_tree(agent.pid):
            try:
                agent.kill()
            except OSError:
                pass
        return
    try:
        agent.wait(timeout=5)
    except subprocess.TimeoutExpired:
        try:
            os.killpg(os.getpgid(agent.pid), signal.SIGKILL)
        except (ProcessLookupError, PermissionError, OSError):
            try:
                agent.kill()
            except OSError:
                pass


def _stderr_log_path(ctx: Context, job_key: str) -> Path:
    # ctx.data/logs/build-{job}.stderr.log — job_key may be empty when the
    # turn is driven directly in tests; suffix keeps files distinct.
    from uuid import uuid4
    tag = job_key or uuid4().hex[:8]
    return ctx.data / "logs" / f"build-{tag}.stderr.log"


def _truncate_file(path: Path, limit: int = STDERR_LOG_MAX_BYTES) -> None:
    """Size-cap the stderr log after the child exits (head kept).

    Popen needs a real fd for stderr on POSIX, so we cannot wrap a
    Python-level truncating writer; truncating after exit bounds the
    on-disk size for the next reader instead."""
    try:
        if path.stat().st_size > limit:
            with path.open("r+b") as fh:
                fh.truncate(limit)
    except OSError:
        pass


def _stderr_tail(path: Path, limit: int = 240) -> str:
    try:
        text = path.read_text("utf-8", "replace").strip()
    except OSError:
        return ""
    return text[-limit:] if text else ""


def _summarize_codex_item(item: dict) -> str:
    kind = item.get("type", "")
    if kind == "reasoning":
        text = (item.get("text") or "").strip().splitlines()
        return f"思考：{text[0][:90]}" if text else ""
    if kind == "agent_message":
        text = (item.get("text") or "").strip().splitlines()
        return text[0][:110] if text else ""
    if kind == "command_execution":
        cmd = (item.get("command") or "").strip()
        if cmd:
            return f"执行命令：{cmd[:95]}"
    if kind == "file_change":
        changes = item.get("changes") or []
        names = [Path(c.get("path", "")).name for c in changes if isinstance(c, dict) and c.get("path")]
        if names:
            return f"修改文件：{', '.join(names[:4])}"
    return ""


def _sync_evolution_skills_into_worktree(ctx: Context, work: Path):
    src_root = projects.STUDIO / ".agents" / "skills"
    if not src_root.is_dir():
        return
    for sname in ("worldwallpaper-evolution", "worldwallpaper-authoring", "wallpaper-concept-art"):
        sdir = src_root / sname
        if sdir.is_dir():
            dest = work / ".agents" / "skills" / sname
            shutil.copytree(sdir, dest, dirs_exist_ok=True)


def _prepare_worktree(ctx: Context, wid: str, job_key: str, prev_worktree: str, rec: dict) -> tuple[Path, str, bool]:
    candidates: list[Path] = []
    if prev_worktree:
        candidates.append(Path(prev_worktree))
    for p in sorted(ctx.root.parent.glob(f"wwp-{wid}-*"), key=lambda x: x.stat().st_mtime if x.exists() else 0, reverse=True):
        if p not in candidates:
            candidates.append(p)

    registered = set(pipeline.discover_worktree_roots(ctx)) - {ctx.root.resolve()}
    for cand in candidates:
        if cand.resolve() in registered and cand.is_dir():
            _sync_evolution_skills_into_worktree(ctx, cand)
            return cand, cand.name, True

    work = ctx.root.parent / f"wwp-{wid}-{job_key[:8]}"
    branch = f"feat/wallpaper-{wid}-{job_key[:8]}"
    subprocess.run(
        ["git", "worktree", "add", "-b", branch, str(work), "main"],
        cwd=ctx.root,
        capture_output=True,
        check=True,
        timeout=90,
    )
    _sync_evolution_skills_into_worktree(ctx, work)

    # If a signed .wwp.webp already exists from an earlier build whose worktree was removed, unpack its assets
    src_dir = work / "tools" / f"{wid}_src"
    prev_pkg = pipeline.resolve_bundle_path(ctx, rec.get("delivery", {}).get("path", ""))
    if prev_pkg and prev_pkg.is_file() and not src_dir.exists():
        try:
            _, entries = wwp_pack.read_wwpk(prev_pkg, keys=wwp_pack.runtime_keys())
            src_dir.mkdir(parents=True, exist_ok=True)
            for rel_name, content in entries.items():
                if ".." in rel_name or rel_name.startswith("/"):
                    continue
                out_f = src_dir / rel_name
                out_f.parent.mkdir(parents=True, exist_ok=True)
                out_f.write_bytes(content)
        except Exception:
            pass
    return work, branch, False


def _run_codex_turn(
    ctx: Context,
    wid: str,
    work: Path,
    command: list[str],
    prompt_message: str,
    image_args: list[str],
    thread_id: str,
    msg_id: str,
    update_job,
    phase_label: str = "Codex 正在实施场景与打包…",
    job_key: str = "",
) -> str:
    env = os.environ.copy()
    env.pop("CODEX_THREAD_ID", None)
    # RESIDUAL RISK (H-03, known, deliberately unchanged by this item):
    # the signing key path is still injected into the build child's env
    # while the session runs with --sandbox workspace-write. Removing it
    # (signing split into a post-build step under human approval) is
    # explicitly deferred to M3 — behaviour is unchanged here.
    if "WWP_SIGNING_KEY" not in env:
        for base in (ctx.root, projects.HOST):
            key = base / "tools/keys/wwp_signing.json"
            if key.is_file():
                env["WWP_SIGNING_KEY"] = str(key)
                break
    last_agent_text = ""
    last_push_ts = 0.0
    errpath = _stderr_log_path(ctx, job_key)
    errpath.parent.mkdir(parents=True, exist_ok=True)
    err_fh = errpath.open("wb")
    try:
        agent = subprocess.Popen(
            [*command, "exec", "--json", "--sandbox", "workspace-write", *image_args, "-"],
            cwd=work,
            env=env,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=err_fh,
            encoding="utf-8",
            errors="replace",
            start_new_session=(os.name != "nt"),
        )
    except OSError:
        err_fh.close()
        raise
    try:
        assert agent.stdin is not None and agent.stdout is not None
        ckey = f"{wid}:{thread_id}" if thread_id else f"{wid}:"
        register_proc(ckey, agent.pid)
        try:
            agent.stdin.write(prompt_message)
            agent.stdin.close()
            timeout_sec = _build_timeout_sec()
            deadline = (time.monotonic() + timeout_sec) if timeout_sec > 0 else None
            lines: queue.Queue = queue.Queue()

            def _reader():
                try:
                    for _line in agent.stdout:
                        lines.put(_line)
                except (ValueError, OSError):
                    pass
                finally:
                    lines.put(_SENTINEL)

            threading.Thread(target=_reader, daemon=True).start()
            reason = ""
            timed_out = False
            turn_done = False
            while True:
                try:
                    wait = None
                    if deadline is not None:
                        wait = deadline - time.monotonic()
                        if wait <= 0:
                            timed_out = True
                            break
                    item = lines.get(timeout=wait)
                except queue.Empty:
                    timed_out = True
                    break
                if item is _SENTINEL:
                    break
                try:
                    event = json.loads(item)
                except ValueError:
                    continue
                etype = event.get("type", "")
                if etype == "thread.started":
                    ctid = event.get("thread_id", "")
                    update_job(detail=phase_label)
                    chat_threads.push_step(ctx, wid, thread_id, msg_id, f"{phase_label} ({ctid[:8]}…)", codex_tid=ctid)
                elif etype == "item.completed" and isinstance(event.get("item"), dict):
                    sub = event["item"]
                    if sub.get("type") == "agent_message" and sub.get("text"):
                        last_agent_text = str(sub["text"]).strip()
                    step_note = _summarize_codex_item(sub)
                    if step_note and (time.monotonic() - last_push_ts) >= 0.6:
                        chat_threads.push_step(ctx, wid, thread_id, msg_id, step_note)
                        last_push_ts = time.monotonic()
                elif etype == "turn.completed":
                    turn_done = True
                    break
                elif etype == "turn.failed":
                    reason = (event.get("error") or {}).get("message", "")
                    break
            if timed_out:
                _kill_process_group(agent)
                tail = _stderr_tail(errpath)
                reason = (
                    f"Codex 构建超时（>{timeout_sec:.0f}s），进程组已终止"
                    + (f"；stderr 尾行：{tail}" if tail else "；stderr 无输出")
                )
            try:
                rc = agent.wait(timeout=5)
            except subprocess.TimeoutExpired:
                # Child daemons (e.g. gradle/adb) on Windows may inherit stdout handles; terminate cleanly after turn.completed
                if timed_out:
                    _kill_process_group(agent)
                else:
                    agent.kill()
                rc = 0 if (turn_done and not reason) else 1
            if rc or reason:
                tail = "" if timed_out else _stderr_tail(errpath)
                msg = reason[:400] or "AI 编码会话未正常完成，请检查 Codex 登录与网络。"
                if tail:
                    msg = (msg + f"；stderr 尾行：{tail}")[:450]
                raise RuntimeError(msg)
        finally:
            unregister_proc(ckey, agent.pid)
    finally:
        err_fh.close()
        _truncate_file(errpath)
    return last_agent_text


def run(ctx: Context, wid: str, job_key: str, thread_id: str = "", msg_id: str = ""):
    path = pipeline.wallpaper_file(ctx, wid)

    def update_job(**changes):
        with record_lock(path):
            rec, _ = pipeline.load_record(ctx, wid)
            if rec["jobs"]["build"].get("id") != job_key:
                raise RuntimeError("该构建任务已被更新版本取代。")
            rec["jobs"]["build"].update(changes)
            rec, _ = pipeline.save_record(path, rec)
            return rec

    try:
        rec = update_job(status="running", detail="正在拆解动效规格并准备制作工作树…")
        note = str(rec["jobs"]["build"].get("note", "")).strip()
        prev_wt = str(rec["jobs"]["build"].get("worktree", "")).strip()

        spec = evolution.expand_implementation_intent(ctx, rec, note)
        evo_codes = ", ".join(r["code"] for r in (spec.get("evo_context", {}).get("rules") or [])[:4])
        if evo_codes:
            chat_threads.push_step(ctx, wid, thread_id, msg_id, f"已挂载自进化 Skill（{evo_codes}）")
        if note:
            chat_threads.push_step(ctx, wid, thread_id, msg_id, f"🎬 {spec['director_summary'][:140]}")

        command = trends.codex_command()
        work, wt_label, reused = _prepare_worktree(ctx, wid, job_key, prev_wt, rec)
        update_job(worktree=str(work), detail="已就绪工作树，启动 AI 编码实施…")
        if reused:
            chat_threads.push_step(ctx, wid, thread_id, msg_id, f"♻️ 复用既有工作树 {wt_label}（继承全部既有原画贴图与代码资产）")
        else:
            chat_threads.push_step(ctx, wid, thread_id, msg_id, f"已创建隔离工作树 {wt_label}")

        brief_rel = f"wallpapers/handoffs/{wid}/v{rec['version']}-{job_key}.md"
        base_packet = (ctx.data / brief_rel).read_text("utf-8") if (ctx.data / brief_rel).is_file() else pipeline.render_brief(rec, "development")
        full_packet = base_packet.rstrip() + "\n\n" + evolution.render_expanded_spec_markdown(spec)
        atomic_write(ctx.data / brief_rel, full_packet.encode("utf-8"))

        images: list[str] = []
        for c in rec["concepts"]:
            if c["plan_digest"] == rec["plan_digest"] and c["image"].startswith("wallpapers/assets/"):
                img_path = ctx.data / c["image"]
                if img_path.is_file():
                    images.extend(["--image", str(img_path.resolve())])

        asset = work / "samples" / f"{wid}.wwp.webp"
        initial = asset.read_bytes() if asset.is_file() else None
        reuse_clause = (
            f"当前工作树已包含上一版 `{wid}` 的完整源码与贴图资产（位于 `tools/{wid}_src/` 与 `tools/generate_{wid}.py`）。"
            "请务必在现有资产基础上增量演进（尤其当要求保留美术风格时，直接复用已有原画 WebP 贴图与色盘，严禁删掉贴图退化为粗糙纯色块），完成后重新运行打包脚本更新 `samples/"
            + f"{wid}.wwp.webp` 并验签。\n"
            if reused
            else ""
        )
        page_scroll_clause = (
            "- **重要**：本轮涉及划屏/翻页叠层联动，请确保 `manifest.json` 的 `capabilities` 数组包含 `\"page_scroll\"`，并在 `scene.js` 实现连贯灵敏的 `window.wwpPageScroll(position, settled)`！\n"
            if spec.get("add_page_scroll")
            else ""
        )
        message = (
            f"在当前独立制作分支完成动态壁纸，作品编号 `{wid}`。\n"
            "请先阅读工作树内的 `AGENTS.md`、`.agents/skills/worldwallpaper-authoring/SKILL.md` 与 `.agents/skills/worldwallpaper-evolution/SKILL.md`（及匹配的 `references/*.md`）。\n"
            + reuse_clause
            + page_scroll_clause
            + "- **宿主职责边界（极重要）**：Android APK 编译、多比例模拟器测试与真机 ADB 热推包实测均由工作台宿主在你打包结束后自动执行；你在工作树内只需完成代码/着色器编写、本地离线渲染自检、运行打包脚本产出 `samples/"
            + f"{wid}.wwp.webp` 并执行 `python tools/wwp_pack.py verify samples/{wid}.wwp.webp` 验签即可，**严禁在会话内自行调用 gradle 或 adb 命令**（防止后台驻留进程阻塞管道）。\n"
            + "严格兑现下方已确认规划、概念图与《动效与视觉导演执行规格》，仅修改当前工作树，交付验收前勿推送或创建 PR。\n\n"
            + full_packet
        )

        last_agent_text = _run_codex_turn(
            ctx, wid, work, command, message, images, thread_id, msg_id, update_job, "Codex 正在实施场景与打包…", job_key=job_key
        )

        if not asset.is_file() or asset.read_bytes() == initial:
            raise ValueError(f"编码会话结束，但未更新 samples/{wid}.wwp.webp。")
        info = pipeline.inspect_package(asset)
        if not info["verified"]:
            raise ValueError("产出的壁纸包未通过 WWPK v2 验签：" + info["error"])

        def _publish_package(pkg_info: dict) -> tuple[Path, int]:
            d_path = ctx.data / "deliveries" / wid / f"{pkg_info['sha']}.wwp.webp"
            atomic_write(d_path, asset.read_bytes())
            size_kb = round(pkg_info["size_bytes"] / 1024)
            with record_lock(path):
                fresh_rec, _ = pipeline.load_record(ctx, wid)
                # Phase A (FINAL §5/A4): a late worker from a superseded
                # job must not overwrite the current delivery. Mirror
                # update_job's job_key check (development.py:173-174).
                if fresh_rec["jobs"]["build"].get("id") != job_key:
                    raise RuntimeError("该构建任务已被更新版本取代，迟到包不覆盖当前交付。")
                fresh_rec["delivery"] = {
                    "sha": pkg_info["sha"],
                    "path": d_path.relative_to(ctx.data).as_posix(),
                    "size_bytes": pkg_info["size_bytes"],
                    "verified": True,
                    "manifest": pkg_info["manifest"],
                    "manual_override": {"status": "", "note": "", "at": ""},
                }
                fresh_rec["jobs"]["build"].update(
                    status="running",
                    sha=pkg_info["sha"],
                    detail="签名包已产出，正在执行多比例与动态幅度质检…",
                )
                pipeline.save_record(path, fresh_rec)
            return d_path, size_kb

        delivery_path, kb = _publish_package(info)
        chat_threads.push_step(ctx, wid, thread_id, msg_id, f"已打包并验签 {wid}.wwp.webp ({kb} KB · VALID_WWPK_V2)，启动动态幅度与视觉自检…")

        bundle = {"sha": info["sha"], "path": str(delivery_path), "manifest": info["manifest"], "product_id": wid}
        reports = []
        critique_badge = None

        if info["manifest"].get("scene_type") == "webgl_shader":
            sim_res = delivery_checks.enqueue_check(ctx, bundle, "simulator", retry=True).result()
            check_folder = ctx.data / "checks" / info["sha"] / "simulator" / str(sim_res.get("run", ""))
            fresh_now, _ = pipeline.load_record(ctx, wid)
            verdict = evolution.critique_delivery(ctx, fresh_now, note, spec, sim_res, check_folder)

            if not verdict.get("passed") and verdict.get("fix_instructions"):
                chat_threads.push_step(
                    ctx,
                    wid,
                    thread_id,
                    msg_id,
                    f"🔍 视觉与动态自审拦截：{verdict['summary'][:110]} → 自动在同工作树启动二次精修…",
                )
                repair_imgs = list(images)
                for snap_name in ("360x800.png", "scroll_mid.png"):
                    sf = check_folder / snap_name
                    if sf.is_file():
                        repair_imgs.extend(["--image", str(sf.resolve())])
                prev_bytes = asset.read_bytes()
                repair_prompt = (
                    f"刚才打包的 `{wid}.wwp.webp` 经过模拟器实测截图与动态质检，未通过自动视觉门禁：\n"
                    f"- 质检结论：{verdict['summary']}\n"
                    f"- 必须立即修正的具体问题：\n{verdict['fix_instructions']}\n\n"
                    "附加的最后两张图片分别是刚才实测的竖屏截图与划屏中途截图。请直接在当前工作树修改 `tools/"
                    + f"{wid}_src/` 源码与打包脚本，显著强化层次与动态表现，同时严守原有美术肌理，重新生成并验签 `samples/{wid}.wwp.webp`。"
                )
                second_text = _run_codex_turn(
                    ctx, wid, work, command, repair_prompt, repair_imgs, thread_id, msg_id, update_job, "Codex 正在根据视觉自审意见二次精修…", job_key=job_key
                )
                if asset.is_file() and asset.read_bytes() != prev_bytes:
                    info2 = pipeline.inspect_package(asset)
                    if info2["verified"]:
                        info = info2
                        last_agent_text = second_text or last_agent_text
                        delivery_path, kb = _publish_package(info)
                        bundle = {"sha": info["sha"], "path": str(delivery_path), "manifest": info["manifest"], "product_id": wid}
                        sim_res = delivery_checks.enqueue_check(ctx, bundle, "simulator", retry=True).result()
                        critique_badge = {"label": "🔍 自动自审精修", "detail": "首轮动态/层次未达标，已自动完成二次精修重打包"}
            else:
                chat_threads.push_step(ctx, wid, thread_id, msg_id, f"🔍 {verdict['summary'][:120]}")
                critique_badge = {"label": "🔍 动态质检", "detail": verdict["summary"][:90]}

            reports.append(("模拟器", sim_res))

        reports.append(("真机", delivery_checks.run_check(ctx, bundle, "device", retry=True)))

        labels = {"passed": "通过", "unavailable": "待连设备", "failed": "失败"}
        summary = "，".join(f"{name}{labels.get(r['status'], r['status'])}" for name, r in reports)
        update_job(status="delivered", detail=f"打包与自动测试完成（{summary}）", sha=info["sha"], note="")
        pipeline._advance_to_tagging_if_ready(ctx, wid, info["sha"])

        reply = last_agent_text or f"已完成场景编码、WWPK v2 打包验签及自动冒烟测试（{summary}）。"
        turn_changes = [
            {"label": "签名成品包", "detail": f"{wid}.wwp.webp · {kb} KB"},
            {"label": "自动测试", "detail": summary},
        ]
        if critique_badge:
            turn_changes.append(critique_badge)
        chat_threads.finish_turn(
            ctx,
            wid,
            thread_id,
            msg_id,
            reply,
            changes=turn_changes,
        )
        pipeline.drain_pending_queue(ctx, wid)  # D-H1: build finished -> drain
    except Exception as exc:
        msg = exc.stderr.decode("utf-8", "replace") if isinstance(exc, subprocess.CalledProcessError) and exc.stderr else str(exc)
        clean_err = msg.strip()[:450] or "实施任务中断"
        try:
            update_job(status="failed", detail=clean_err)
        except Exception:
            pass
        chat_threads.finish_turn(ctx, wid, thread_id, msg_id, f"编码实施遇到错误：{clean_err}", failed=True)
        pipeline.drain_pending_queue(ctx, wid)


if __name__ == "__main__":
    args = sys.argv[1:]
    root_arg, data_arg, wid_arg, key_arg = args[:4]
    tid_arg = args[4] if len(args) > 4 else ""
    mid_arg = args[5] if len(args) > 5 else ""
    run(Context(Path(root_arg), Path(data_arg)), wid_arg, key_arg, tid_arg, mid_arg)
