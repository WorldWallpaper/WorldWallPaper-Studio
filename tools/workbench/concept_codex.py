"""Run one approved concept task in its own logged-in Codex session."""
import base64
import hashlib
import json
import os
from pathlib import Path
import subprocess
import tempfile
from uuid import UUID

from . import projects
from . import trends
from .server import register_proc, unregister_proc


SKILL = "wallpaper-concept-art"
TIMEOUT = 720


def instructions(ctx):
    try:
        raw = (projects.STUDIO/".agents"/"skills"/SKILL/"SKILL.md").read_bytes()
        return raw.decode("utf-8-sig"), hashlib.sha256(raw).hexdigest()
    except (OSError, UnicodeError) as exc:
        raise RuntimeError("工作台未能读取项目的概念图制作 Skill。") from exc


# H-10: per-role prefix trim. The full SKILL.md (~1700 chars) was resent
# on every role (concept + action); generate() now sends an excerpt
# (frontmatter stripped, first _EXCERPT_MAX chars) plus the task params
# in `prompt` — the caller keeps passing full text, generate trims it.
_EXCERPT_MAX = 900


def excerpt_skill(skill: str, max_chars: int = _EXCERPT_MAX) -> str:
    text = (skill or "").lstrip("\ufeff")
    if text.startswith("---"):
        end = text.find("\n---", 3)
        if end > 0:
            nl = text.find("\n", end + 1)
            text = text[nl + 1:] if nl > 0 else ""
    text = text.strip()
    return text[:max_chars]


def generate(skill, prompt, files, cancel_key: str = "", log_dir=None):
    command = trends.codex_command()
    env = os.environ.copy()
    env.pop("CODEX_THREAD_ID", None)
    home = Path(env.get("CODEX_HOME") or Path.home()/".codex")
    # H-03: stderr no longer goes to DEVNULL — it lands under
    # log_dir/concept-{cancel_key}.stderr.log when the caller supplies a
    # data dir (pipeline passes ctx.data/logs). The 720s communicate
    # timeout below remains the backstop.
    errpath = None
    if log_dir:
        tag = "".join(ch if ch.isalnum() or ch in "-_" else "_" for ch in (cancel_key or "concept"))[:40]
        errpath = Path(log_dir)/f"concept-{tag}.stderr.log"
        errpath.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="wwp-concept-") as tmp:
        args = [*command, "exec", "--json", "--skip-git-repo-check", "--sandbox", "read-only",
                "--enable", "image_generation", "--disable", "shell_tool", "--disable", "unified_exec",
                "--disable", "multi_agent", "--disable", "apps", "--disable", "plugins",
                "-c", 'web_search="disabled"']
        for file in files:
            args.extend(["--image", str(file.resolve())])
        task = ("执行以下项目 Skill 摘录。调用内置生图工具一次，使用随本轮上传的参考图片。"
                "系统会接收本会话生成的图片，请勿另行复制或绘制文件。\n\n"
                + excerpt_skill(skill) + "\n\n本次任务参数\n" + prompt)
        log = Path(tmp)/"events.jsonl"
        try:
            with log.open("wb") as out, (errpath.open("wb") if errpath else open(os.devnull, "wb")) as errf:
                proc = subprocess.Popen(
                    [*args, "-"],
                    stdin=subprocess.PIPE,
                    stdout=out,
                    stderr=errf,
                    cwd=tmp,
                    env=env,
                    creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
                )
                register_proc(cancel_key, proc.pid)
                try:
                    proc.communicate(input=task.encode(), timeout=TIMEOUT)
                except subprocess.TimeoutExpired as exc:
                    proc.kill()
                    raise RuntimeError("Codex 制图超时，请核对会话后重试。" + (f" stderr 见 {errpath}。" if errpath else "")) from exc
                finally:
                    unregister_proc(cancel_key, proc.pid)
        except OSError as exc:
            raise RuntimeError(f"启动 Codex 制图进程失败：{exc}") from exc
        session = None
        error = ""
        with log.open(encoding="utf8", errors="replace") as lines:
            for line in lines:
                try:
                    event = json.loads(line)
                except ValueError:
                    continue
                if event.get("type") == "thread.started":
                    session = str(UUID(event["thread_id"]))
                if event.get("type") in ("error", "turn.failed"):
                    error = event.get("message") or (event.get("error") or {}).get("message","")
        if not session or proc.returncode:
            msg = "Codex 制图任务未完成。" + (str(error)[:320] or "请检查本机 Codex 登录状态与网络。")
            if errpath:
                msg += f" stderr 见 {errpath}。"
            raise RuntimeError(msg)
        folder = (home/"generated_images"/session).resolve()
        images = [p for p in folder.glob("*") if p.suffix.lower() in (".png",".webp",".jpg")
                  and p.is_file() and p.resolve().parent == folder]
        if len(images) != 1:
            raise RuntimeError(f"Codex 会话 {session} 返回了 {len(images)} 张图，未能确定本次交付。")
        if images[0].stat().st_size > 14*1024*1024:
            raise RuntimeError("Codex 回传的图片超过 14 MB。")
        return base64.b64encode(images[0].read_bytes()).decode("ascii"), session
