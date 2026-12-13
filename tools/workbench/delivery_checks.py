"""Automated simulator and ADB device smoke tests for signed .wwp.webp deliveries."""
from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import subprocess
import tempfile
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from uuid import uuid4
from xml.etree import ElementTree

from PIL import Image, ImageChops, ImageStat
import wwp_preview
from . import projects
from .server import atomic_write, record_lock


class Unavailable(ValueError):
    pass


def _find_node() -> str | None:
    """Resolve a Linux node binary for the simulator (shared fallback chain).

    Mirrors agent_gateway._find_node: explicit ``WWP_NODE_BIN``, then PATH
    ``node`` (``.exe`` hits skipped — WSL PATH may resolve to Windows
    node.exe, which cannot run test_scene.cjs), then well-known locations
    including /tmp/node-v22.21.1-linux-x64/bin/node used by the canonical
    browser harness. Previously simulator() used bare shutil.which('node'),
    so under the canonical command (no PATH prefix) the simulator always
    reported unavailable while the sidecar chain worked.
    """
    explicit = os.environ.get("WWP_NODE_BIN", "")
    if explicit:
        return explicit
    fixed = [
        shutil.which("node"),
        "/tmp/node-v22.21.1-linux-x64/bin/node",
        str(Path.home() / ".local/node/bin/node"),
        str(Path.home() / ".nvm/versions/node/default/bin/node"),
        "/usr/local/bin/node",
        "/usr/bin/node",
    ]
    for cand in fixed:
        if not cand or cand.endswith(".exe"):
            continue
        p = Path(cand)
        if p.is_file() and os.access(p, os.X_OK):
            return cand
    nvm_root = Path.home() / ".nvm/versions/node"
    if nvm_root.is_dir():
        versions = sorted((d for d in nvm_root.glob("*/bin/node") if d.is_file()), reverse=True)
        if versions:
            return str(versions[0])
    return None


def command(args, timeout: int = 30, env=None, input_bytes: bytes | None = None) -> str:
    result = subprocess.run(
        args,
        input=input_bytes,
        capture_output=True,
        timeout=timeout,
        env=env,
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    )
    if result.returncode:
        detail = (result.stderr or result.stdout).decode("utf-8", "replace").strip()[-600:]
        raise ValueError(detail or "测试命令执行失败。")
    return result.stdout.decode("utf-8", "replace").strip()


def check_frame(path: Path) -> tuple[int, int]:
    with Image.open(path) as im:
        w, h = im.size
        center = im.crop((w // 5, h // 5, w * 4 // 5, h * 4 // 5)).convert("RGB")
        if max(high - low for low, high in ImageStat.Stat(center).extrema) < 4:
            raise ValueError("截图中心接近纯单色，场景可能黑屏或未完成绘制。")
        return w, h


def _frame_delta(path_a: Path, path_b: Path) -> float:
    if not path_a.is_file() or not path_b.is_file():
        return 0.0
    try:
        with Image.open(path_a) as ia, Image.open(path_b) as ib:
            if ia.size != ib.size:
                ib = ib.resize(ia.size)
            w, h = ia.size
            crop_box = (w // 10, int(h * 0.18), w * 9 // 10, int(h * 0.88))
            diff = ImageChops.difference(ia.crop(crop_box).convert("RGB"), ib.crop(crop_box).convert("RGB"))
            return float(sum(ImageStat.Stat(diff).mean) / 3.0)
    except Exception:
        return 0.0


def simulator(ctx, bundle: dict, folder: Path) -> dict:
    if bundle["manifest"].get("scene_type") != "webgl_shader":
        raise Unavailable("此作品为 Android 原生渲染管线，请使用真机测试。")
    env = os.environ.copy()
    node = _find_node()
    if not node:
        raise Unavailable("模拟器自动测试需要本机安装 Node.js 与 Playwright。")
    src_path = Path(bundle["path"])
    with tempfile.TemporaryDirectory() as tmp:
        copy = Path(tmp) / "test.wwp.webp"
        shutil.copyfile(src_path, copy)
        if hashlib.sha256(copy.read_bytes()).hexdigest() != bundle["sha"]:
            raise ValueError("待测包在读取期间已变化，请重新扫描。")
        with wwp_preview.create_server(0, [], [copy], data_dir=Path(tmp), demo=True) as server:
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                url = (
                    f"http://127.0.0.1:{server.server_port}/preview/index.html?scene="
                    + wwp_preview.scene_key("package", copy)
                )
                command([node, str(Path(__file__).with_name("test_scene.cjs")), url, str(folder)], 120, env)
            finally:
                server.shutdown()
                thread.join()
    sizes = json.loads((folder / "sizes.json").read_text("utf-8"))
    for size in sizes:
        check_frame(folder / f"{size}.png")
    idle_delta = _frame_delta(folder / "idle_a.png", folder / "idle_b.png")
    scroll_delta = max(
        _frame_delta(folder / "scroll_base.png", folder / "scroll_mid.png"),
        _frame_delta(folder / "scroll_base.png", folder / "scroll_landed.png"),
    )
    return {
        "sizes": sizes,
        "images": [f"{s}.png" for s in sizes],
        "metrics": {
            "idle_delta": round(idle_delta, 3),
            "scroll_delta": round(scroll_delta, 3),
        },
        "device": "桌面 Chrome 模拟器",
        "detail": (
            f"已完成四画幅取景、翻页与暂停恢复检查（翻页变化率 {scroll_delta:.2f} · 待机变化率 {idle_delta:.2f}），零脚本报错。"
        ),
    }


def _find_adb(ctx=None) -> str:
    adb = shutil.which("adb")
    if adb:
        return adb
    candidates = []
    for env_key in ("ANDROID_HOME", "ANDROID_SDK_ROOT"):
        val = os.environ.get(env_key)
        if val:
            candidates.append(Path(val) / "platform-tools" / ("adb.exe" if os.name == "nt" else "adb"))
    if ctx is not None:
        local_props = projects.HOST / "android" / "local.properties"
        if local_props.is_file():
            for line in local_props.read_text("utf-8", errors="ignore").splitlines():
                if line.startswith("sdk.dir="):
                    sdk_raw = line.split("=", 1)[1].strip().replace("\\:", ":").replace("\\\\", "\\")
                    candidates.append(Path(sdk_raw) / "platform-tools" / ("adb.exe" if os.name == "nt" else "adb"))
    local_app = os.environ.get("LOCALAPPDATA")
    if local_app:
        candidates.append(Path(local_app) / "Android" / "Sdk" / "platform-tools" / ("adb.exe" if os.name == "nt" else "adb"))
    for cand in candidates:
        if cand.is_file():
            return str(cand)
    raise Unavailable("本机未找到 adb，请确认已安装 Android SDK platform-tools。")


def list_adb_devices(ctx=None) -> dict:
    adb = _find_adb(ctx)
    raw = command([adb, "devices", "-l"], timeout=12)
    by_hw: dict[str, dict] = {}
    for line in raw.splitlines()[1:]:
        parts = line.split()
        if len(parts) < 2 or parts[1] != "device":
            continue
        serial = parts[0]
        if serial.startswith("emulator-"):
            continue
        meta = dict(item.split(":", 1) for item in parts[2:] if ":" in item)
        try:
            hw_serial = command([adb, "-s", serial, "shell", "getprop", "ro.serialno"], timeout=6).strip() or serial
        except ValueError:
            hw_serial = meta.get("device") or serial
        is_wireless = ":" in serial or "._adb-tls-" in serial
        entry = {
            "serial": serial,
            "hw_serial": hw_serial,
            "model": meta.get("model") or hw_serial,
            "wireless": is_wireless,
        }
        # If the same physical phone has both IP:port and mDNS aliases, prefer explicit IP:port or USB
        existing = by_hw.get(hw_serial)
        if not existing or (existing["serial"].endswith("._tcp") and not serial.endswith("._tcp")):
            by_hw[hw_serial] = entry
    return {"adb": adb, "devices": list(by_hw.values())}


def connect_wireless_adb(ctx, address: str, pair_address: str = "", pair_code: str = "") -> dict:
    if ctx.demo:
        raise Unavailable("演示模式不执行外部无线调试连接。")
    adb = _find_adb(ctx)
    addr = address.strip()
    if not re.fullmatch(r"[A-Za-z0-9._:\[\]-]{3,120}", addr):
        raise ValueError("请输入有效的 IP:端口 地址（例如 192.168.31.38:42171）。")
    pair_msg = ""
    if pair_address.strip() and pair_code.strip():
        p_addr = pair_address.strip()
        p_code = pair_code.strip()
        if not re.fullmatch(r"[A-Za-z0-9._:\[\]-]{3,120}", p_addr) or not re.fullmatch(r"\d{4,10}", p_code):
            raise ValueError("请检查无线配对地址与 6 位数字配对码。")
        pair_msg = command([adb, "pair", p_addr, p_code], timeout=20)
    conn_msg = command([adb, "connect", addr], timeout=15)
    if any(err in conn_msg.lower() for err in ("cannot connect", "failed to connect", "refused")):
        raise ValueError(f"无线连接未成功：{conn_msg}")
    info = list_adb_devices(ctx)
    return {"message": " · ".join(filter(None, [pair_msg, conn_msg])), "devices": info["devices"]}


def _connected_adb(ctx=None, preferred_serial: str = "") -> tuple[str, str]:
    info = list_adb_devices(ctx)
    adb = info["adb"]
    devices = info["devices"]
    if not devices:
        raise Unavailable("未检测到已连接的 Android 手机。支持有线 USB 或无线调试（可在卡片内输入 IP:端口 一键连接）。")
    if preferred_serial:
        matched = next((d for d in devices if d["serial"] == preferred_serial), None)
        if matched:
            return adb, matched["serial"]
    if len(devices) > 1:
        names = "、".join(f"{d['model']} ({d['serial']})" for d in devices)
        raise Unavailable(f"检测到多台真机：{names}，请在卡片下拉框指定目标设备。")
    return adb, devices[0]["serial"]


def push_to_device(ctx, bundle: dict, open_preview: bool = True, preferred_serial: str = "") -> dict:
    if ctx.demo:
        raise Unavailable("演示模式不操作连接的物理手机。")
    adb, serial = _connected_adb(ctx, preferred_serial)

    def run(*args, timeout: int = 35, input_bytes: bytes | None = None) -> str:
        return command([adb, "-s", serial, *args], timeout, input_bytes=input_bytes)

    pkg = "com.worldwallpaper"
    sha = bundle["sha"]
    manifest = bundle["manifest"]
    manifest_id = str(manifest.get("id") or bundle.get("product_id") or "wallpaper").strip()
    safe_name = re.sub(r"[^a-zA-Z0-9_-]", "_", manifest_id) + ".wwp.webp"

    # Auto-install base debug APK if handset doesn't have WorldWallpaper yet
    try:
        installed_pkg = run("shell", "pm", "path", pkg)
    except ValueError:
        installed_pkg = ""
    if "package:" not in installed_pkg:
        apk = projects.HOST / "android/app/build/outputs/apk/debug/app-debug.apk"
        if apk.is_file():
            run("install", "-r", str(apk), timeout=90)
        else:
            raise Unavailable("手机尚未安装 WorldWallpaper 底座 App（未发现已编译的 app-debug.apk）。")

    # Stream raw .wwp.webp bytes directly into app sandbox via exec-in (avoids Android 11+ /sdcard Scoped Storage denial)
    payload_bytes = Path(bundle["path"]).read_bytes()
    if hashlib.sha256(payload_bytes).hexdigest() != sha:
        raise ValueError("待推送壁纸包在读取期间发生变化，请重新扫描产物。")
    run(
        "exec-in",
        f'run-as {pkg} sh -c "mkdir -p files/dev_wallpapers files/wallpapers && cat > files/dev_wallpapers/{safe_name} && cp files/dev_wallpapers/{safe_name} files/wallpapers/{safe_name}"',
        timeout=45,
        input_bytes=payload_bytes,
    )

    hashes = run("shell", f'run-as {pkg} sh -c "sha256sum files/dev_wallpapers/{safe_name} files/wallpapers/{safe_name}"')
    verified_lines = [line.split()[0] for line in hashes.splitlines() if line.split()]
    if len(verified_lines) < 2 or any(h != sha for h in verified_lines):
        raise ValueError("壁纸包推送后在手机沙盒内的 SHA 校验不一致。")

    model = run("shell", "getprop", "ro.product.model") or serial

    def foreground(activity: str) -> bool:
        windows = run("shell", "dumpsys", "window")
        return any("mCurrentFocus=" in line and pkg in line and activity in line for line in windows.splitlines())

    def wait_activity(activity: str, attempts: int = 12) -> bool:
        for _ in range(attempts):
            if foreground(activity):
                return True
            time.sleep(0.25)
        return False

    opened = False
    if open_preview:
        try:
            run("shell", "input", "keyevent", "224")  # KEYCODE_WAKEUP
        except ValueError:
            pass
        run(
            "shell",
            "am",
            "start",
            "-W",
            "--activity-clear-top",
            "-n",
            f"{pkg}/.ui.MainActivity",
            "--es",
            "preview_wallpaper_id",
            manifest_id,
        )
        if wait_activity("PreviewActivity", attempts=10):
            opened = True
        elif wait_activity("MainActivity", attempts=8):
            # Fallback for older installed debug APKs before MainActivity intent upgrade
            title = re.split(r"\s*[·・—\-|/]\s*", str(manifest.get("name", "")).strip())[0]
            for _ in range(6):
                xml = run("exec-out", "uiautomator", "dump", "/dev/tty")
                match = re.search(r"<hierarchy\b.*?</hierarchy>", xml, re.S)
                if not match or not foreground("MainActivity"):
                    break
                nodes = list(ElementTree.fromstring(match[0]).iter("node"))
                hits = [n for n in nodes if n.get("package") == pkg and n.get("text") == title]
                if len(hits) == 1:
                    x, y, r, b = map(int, re.findall(r"\d+", hits[0].get("bounds", "")))
                    run("shell", "input", "tap", str((x + r) // 2), str((y + b) // 2))
                    opened = wait_activity("PreviewActivity", attempts=10)
                    break
                scroll = next((n for n in nodes if n.get("package") == pkg and n.get("scrollable") == "true"), None)
                if scroll is None or hits:
                    break
                x, y, r, b = map(int, re.findall(r"\d+", scroll.get("bounds", "")))
                run("shell", "input", "swipe", str((x + r) // 2), str((y + 3 * b) // 4), str((x + r) // 2), str((3 * y + b) // 4), "450")

    return {"device": model, "serial": serial, "sha": sha, "opened": opened}


def device(ctx, bundle: dict, folder: Path) -> dict:
    pref = str(bundle.get("preferred_serial") or "")
    info = push_to_device(ctx, bundle, open_preview=True, preferred_serial=pref)
    adb, serial = _connected_adb(ctx, info["serial"])
    pkg = "com.worldwallpaper"

    def run(*args, timeout: int = 35) -> str:
        return command([adb, "-s", serial, *args], timeout)

    def foreground(activity: str) -> bool:
        windows = run("shell", "dumpsys", "window")
        return any("mCurrentFocus=" in line and pkg in line and activity in line for line in windows.splitlines())

    if not info["opened"]:
        raise Unavailable(f"已将壁纸包热推送至 {info['device']}，但手机当前锁屏或未进入预览页；请解锁屏幕后重测。")

    started = int(run("shell", "date", "+%s")) - 2
    try:
        time.sleep(1.6)
        if not foreground("PreviewActivity"):
            raise ValueError("真机预览提前退出，可能发生闪退。")
        remote = f"/data/local/tmp/wwp-check-{uuid4().hex}.png"
        run("shell", "screencap", "-p", remote)
        try:
            run("pull", remote, str(folder / "device.png"))
        finally:
            try:
                run("shell", "rm", "-f", remote)
            except ValueError:
                pass
        pid_out = run("shell", "pidof", pkg)
        if pid_out:
            pid = pid_out.split()[0]
            logs = run(
                "logcat", "-d", f"--pid={pid}", "-v", "epoch", "-t", "500",
                "AndroidRuntime:E", "WebGlShaderScene:E", "chromium:W", "*:S",
            )
            errors = [
                line for line in logs.splitlines()
                if re.match(r"^\s*\d+\.\d+", line)
                and float(line.split()[0]) >= started
                and re.search(r"FATAL EXCEPTION|Uncaught |WebGL.*(?:INVALID_|CONTEXT_LOST)|\bE\s+WebGlShaderScene", line, re.I)
            ]
            if errors:
                raise ValueError("真机预览捕获到运行异常：" + errors[0][:240])
        w, h = check_frame(folder / "device.png")
        return {
            "sizes": [f"{w}x{h}"],
            "images": ["device.png"],
            "device": info["device"],
            "detail": f"已自动热推送至 {info['device']}，SHA 校验一致、实机渲染非空且 logcat 零异常。",
        }
    finally:
        if foreground("PreviewActivity"):
            try:
                run("shell", "input", "keyevent", "4")
            except ValueError:
                pass


def report(ctx, sha: str, mode: str) -> dict:
    if not sha:
        return {}
    path = ctx.data / "checks" / sha / mode / "result.json"
    if not path.is_file():
        return {}
    try:
        return json.loads(path.read_bytes())
    except (OSError, ValueError):
        return {}


_pool = ThreadPoolExecutor(max_workers=1, thread_name_prefix="wwp-simulator")
_pending: dict[tuple[str, str, str], object] = {}
_guard = threading.RLock()


def enqueue_check(ctx, bundle: dict, mode: str = "simulator", retry: bool = False, on_done=None):
    key = (str(ctx.data.resolve()), bundle["sha"], mode)
    with _guard:
        pending = _pending.get(key)
        if pending:
            return pending
        future = _pool.submit(_run_and_notify, ctx, bundle, mode, retry, on_done)
        _pending[key] = future

        def finished(_):
            with _guard:
                _pending.pop(key, None)

        future.add_done_callback(finished)
        return future


def _run_and_notify(ctx, bundle: dict, mode: str, retry: bool, on_done):
    res = run_check(ctx, bundle, mode, retry=retry)
    if on_done:
        try:
            on_done(res)
        except Exception:
            pass
    return res


def run_check(ctx, bundle: dict, mode: str, retry: bool = False) -> dict:
    if mode not in ("simulator", "device"):
        raise ValueError("测试模式须为 simulator 或 device。")
    sha = bundle["sha"]
    base = ctx.data / "checks" / sha / mode
    target = base / "result.json"
    with record_lock(target):
        old = report(ctx, sha, mode)
        if old and old.get("status") == "passed" and not retry:
            return old
        run_id = uuid4().hex
        folder = base / run_id
        folder.mkdir(parents=True, exist_ok=True)
        row = {"sha": sha, "mode": mode, "run": run_id, "images": [], "sizes": []}
        try:
            if mode == "device":
                with record_lock(Path(tempfile.gettempdir()) / "wwp-connected-device-test"):
                    row.update(device(ctx, bundle, folder))
            else:
                row.update(simulator(ctx, bundle, folder))
            row["status"] = "passed"
        except Unavailable as exc:
            row.update(status="unavailable", detail=str(exc))
        except (ValueError, OSError, subprocess.SubprocessError) as exc:
            row.update(status="failed", detail=str(exc)[:700])
        row["at"] = time.time()
        atomic_write(target, json.dumps(row, ensure_ascii=False, indent=2).encode("utf-8"))
        return row
