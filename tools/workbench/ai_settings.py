"""User-local AI profiles. One store per Studio data directory, never in Git."""
from __future__ import annotations

from contextlib import nullcontext
import hashlib
import json
import os
import re
import secrets
import subprocess
import threading
from pathlib import Path
from urllib.error import HTTPError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener

from . import projects
from .server import Conflict, atomic_write

SIDECAR = projects.STUDIO / "tools" / "agent-sidecar"
OPENAI = "https://api.openai.com/v1"
_LOCK = threading.RLock()
_logins = {}


def _dir(ctx):
    # Keep both the API profiles and Pi's renewable credentials outside the
    # checkout. The sandbox data dir must never select production credentials.
    identity = ("demo:" if ctx.demo else "live:") + os.path.normcase(str(Path(ctx.data).resolve()))
    return Path.home() / ".worldwallpaper-studio" / hashlib.sha256(identity.encode()).hexdigest()[:24]


def _load(ctx):
    try:
        return json.loads((_dir(ctx) / "profiles.json").read_text("utf-8"))
    except FileNotFoundError:
        return {}
    except (OSError, ValueError):
        raise ValueError("无法读取本机 AI 设置，请检查配置文件及访问权限。") from None


def _save(ctx, profiles):
    directory = _dir(ctx)
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    # atomic_write creates a private temporary file (0600 on POSIX).
    atomic_write(directory / "profiles.json", json.dumps(profiles).encode())


def _models():
    # Use exactly the installed Pi catalog, not a separate list of model ids.
    catalog = SIDECAR / "node_modules/@earendil-works/pi-ai/dist/providers/data/openai-codex.json"
    try:
        values = json.loads(catalog.read_text("utf-8"))["openai-codex-responses"]
        return [v["id"] for v in values.values() if v.get("type") == "chat"]
    except (OSError, ValueError, KeyError):
        return []


def _signed_in(ctx):
    try:
        auth = json.loads((_dir(ctx) / "auth.json").read_text("utf-8"))
        return auth.get("openai-codex", {}).get("type") == "oauth"
    except (OSError, ValueError):
        return False


def _login(ctx):
    """Return only the public authorization URL, never the callback or tokens."""
    from .agent_gateway import _find_node
    node = _find_node()
    if not node or not _models():
        raise ValueError("请先安装 Studio 的 Node 和 Pi 依赖。")
    directory = _dir(ctx)
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    if directory in _logins:
        return
    if _signed_in(ctx):
        raise ValueError("已登录 ChatGPT，请刷新设置。")
    proc = subprocess.Popen(
        [node, str(SIDECAR / "scripts/account.mjs")], cwd=SIDECAR,
        env={**os.environ, "PI_CODING_AGENT_DIR": str(directory)},
        stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, stdin=subprocess.DEVNULL,
        encoding="utf-8", creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    state = {"process": proc, "url": ""}
    _logins[directory] = state

    def listen():
        try:
            with proc.stdout:
                url = proc.stdout.readline(8192).strip()
                if url.startswith("https://auth.openai.com/"):
                    with _LOCK:
                        state["url"] = url
            proc.wait()
        finally:
            with _LOCK:
                if _logins.get(directory) is state:
                    del _logins[directory]

    threading.Thread(target=listen, daemon=True).start()


def _account(ctx):
    pending = _logins.get(_dir(ctx))
    return {"signed_in": _signed_in(ctx), "pending": bool(pending),
            "url": pending["url"] if pending else ""}


def _profile(slot, data, old, ctx):
    provider = data.get("provider")
    if provider == "auto":
        return {}
    model = data.get("model", "")
    if not isinstance(model, str) or not re.fullmatch(r"[\w./:@+-]{1,160}", model.strip()):
        raise ValueError("请填写有效的模型 ID。")
    model = model.strip()
    if provider == "chatgpt" and slot == "chat":
        if not _signed_in(ctx):
            raise ValueError("请先登录 ChatGPT。")
        if model not in _models():
            raise ValueError("请选择 Pi 支持的对话模型。")
        return {"provider": provider, "model": model}
    if provider not in ("openai", "custom"):
        raise ValueError("请选择服务商。")
    base = OPENAI if provider == "openai" else data.get("base")
    if not isinstance(base, str) or len(base) > 1000 or re.search(r"[\s\\?#@]", base):
        raise ValueError("请填写不含凭据或查询参数的 API 根地址。")
    base = base.rstrip("/")
    try:
        u = urlsplit(base)
        local = u.hostname in ("127.0.0.1", "localhost", "::1")
        valid = u.hostname and u.port != 0 and (u.scheme == "https" or (local and u.scheme == "http"))
    except ValueError:
        valid = False
    if not valid or u.path.endswith(("/responses", "/images/generations", "/images/edits", "/models")):
        raise ValueError("请使用 HTTPS 根地址（如 https://example.com/v1），仅本机可用 HTTP。")
    key = data.get("key", "")
    if not isinstance(key, str) or not re.fullmatch(r"[!-~]{0,4096}", key):
        raise ValueError("密钥不能包含空格或换行。")
    if not key and data.get("keep_key") is True:
        if old.get("base") != base or old.get("provider") != provider:
            raise ValueError("已更换服务地址，请重新输入密钥。")
        key = old.get("key", "")
    if not key and not local:
        raise ValueError("请填写 API 密钥。")
    return {"provider": provider, "model": model, "base": base, "key": key}


def chat_env(ctx, env):
    profile = _load(ctx).get("chat", {})
    if not profile:
        return
    # The sidecar reads CODEX_HOME/auth.json before OPENAI_API_KEY. Use a
    # dedicated empty Codex home, so even an older dist never sends the
    # default Codex credential to a user-selected endpoint.
    env["PI_CODING_AGENT_DIR"] = str(_dir(ctx))
    env["CODEX_HOME"] = str(_dir(ctx) / "isolated-codex")
    env.pop("OPENAI_API_KEY", None)
    if profile["provider"] == "chatgpt":
        env["WWP_AGENT_MODEL"] = "openai-codex/" + profile["model"]
    else:
        env.pop("WWP_AGENT_MODEL", None)
        env["WWP_CODEX_BASE_URL"] = profile["base"]
        env["WWP_CODEX_MODEL"] = profile["model"]
        # Isolated from both shell and Codex auth.json, including local proxies.
        env["OPENAI_API_KEY"] = profile["key"] or "local-no-key"


def image_profile(ctx):
    if ctx.demo:
        return None
    profile = _load(ctx).get("image")
    if profile:
        return {**profile, "provider": "http", "host": urlsplit(profile["base"]).hostname,
                "enabled": True, "reason": ""}


class _NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def _probe(profile):
    headers = {"Accept": "application/json"}
    if profile["key"]:
        headers["Authorization"] = "Bearer " + profile["key"]
    req = Request(profile["base"] + "/models", headers=headers)
    try:
        with build_opener(_NoRedirect()).open(req, timeout=10) as reply:
            body = json.loads(reply.read(2_000_000))
        if not isinstance(body, dict) or not isinstance(body.get("data"), list):
            raise ValueError
    except HTTPError as e:
        if e.code in (401, 403):
            raise ValueError("认证失败，请检查密钥和模型访问权限。") from None
        raise ValueError(f"模型列表请求失败（HTTP {e.code}），请检查地址和 /models 支持情况。") from None
    except (OSError, ValueError):
        raise ValueError("无法读取模型列表，请检查地址、网络和服务协议。") from None
    if not any(isinstance(m, dict) and m.get("id") == profile["model"] for m in body["data"]):
        raise ValueError("已连接，但服务商的模型列表中找不到这个 ID。")
    return {"message": "已连接，模型在服务商列表中。未调用生成接口。"}


def _view(ctx):
    from . import pipeline
    profiles = _load(ctx)
    result = {}
    for slot in ("chat", "image"):
        profile = profiles.get(slot, {})
        result[slot] = {"provider": profile.get("provider", "auto"),
                        "model": profile.get("model", ""), "base": profile.get("base", ""),
                        "has_key": bool(profile.get("key"))}
    return {**result, "revision": profiles.get("revision", ""), "account": _account(ctx),
            "models": _models(), "demo": ctx.demo, "image_status": pipeline.public_image_config(ctx)}


def get(ctx, route, query):
    with _LOCK:
        if route == "view":
            return _view(ctx)
        if route == "account":
            return _account(ctx)
    raise FileNotFoundError


def post(ctx, route, data):
    from . import agent_gateway as gateway, pipeline
    with _LOCK:
        if route == "login":
            _login(ctx)
            return _account(ctx)
        if route == "cancel":
            state = _logins.pop(_dir(ctx), None)
            if state:
                gateway._terminate_proc(state["process"])
            return _account(ctx)
        profiles = _load(ctx)
        if profiles.get("revision", "") != data.get("revision"):
            raise Conflict("设置已在其他窗口修改，请重新打开后再试。")
        slot = data.get("slot")
        if slot not in ("chat", "image"):
            raise ValueError("请指定对话或生图。")
        retire = False
        if route == "logout":
            if slot != "chat" or _dir(ctx) in _logins:
                raise ValueError("请先完成或取消登录。")
            if profiles.get("chat", {}).get("provider") == "chatgpt":
                retire = True
                profiles.pop("chat")
        elif route in ("test", "save"):
            profile = _profile(slot, data, profiles.get(slot, {}), ctx)
            if route == "save":
                if slot == "chat" and profile != profiles.get(slot, {}):
                    retire = True
                profiles[slot] = profile
            elif profile.get("base"):
                return _probe(profile)
            elif profile:
                return {"message": "本机已登录，Pi 支持此模型。未发送对话。"}
            elif profiles.get(slot):
                raise ValueError("请先保存自动配置，再检查默认服务。")
            elif slot == "image":
                cfg = pipeline.public_image_config(ctx)
                if not cfg["enabled"]:
                    raise ValueError(cfg["reason"])
                return {"message": f"本机生图配置可用 · {cfg['model']}，未生成图片。"}
            else:
                if not gateway._ensure_sidecar(ctx):
                    raise ValueError("默认对话服务未就绪，请登录 ChatGPT 或配置 API。")
                health = gateway._sidecar_health(ctx) or {}
                return {"message": "对话服务已就绪 · " + str(health.get("model") or "默认模型")}
        else:
            raise FileNotFoundError
        profiles["revision"] = secrets.token_hex(12)
        with gateway.reconfigure(ctx) if retire else nullcontext():
            if route == "logout":
                (_dir(ctx) / "auth.json").unlink(missing_ok=True)
            _save(ctx, profiles)
        return _view(ctx)
