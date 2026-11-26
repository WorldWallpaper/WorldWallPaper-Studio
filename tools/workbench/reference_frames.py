"""Extract reviewable stills from public post media. Only local pixels go to the image model."""
import hashlib
import http.client
import io
import ipaddress
import json
import math
import re
import socket
import subprocess
import tempfile
from concurrent.futures import ThreadPoolExecutor
from html.parser import HTMLParser
from pathlib import Path
from threading import Lock
from urllib.error import HTTPError
from urllib.parse import quote, urljoin, urlsplit
from urllib.request import Request, build_opener

from PIL import Image, ImageOps, ImageDraw

from . import trends

from .reference_titles import NoRedirect
from .server import atomic_write


MOBILE = ("Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 "
          "Version/17.4 Mobile/15E148 Safari/604.1")
PLATFORMS = ("xiaohongshu.com", "xhslink.com", "xhscdn.com", "bilibili.com", "b23.tv", "hdslb.com", "bilivideo.com")
POOL = ThreadPoolExecutor(max_workers=2, thread_name_prefix="visual-reference")
LOCK = Lock()
JOBS = {}


def fetch(address, limit, referer=""):
    headers = {"User-Agent": MOBILE, "Accept-Encoding": "identity"}
    if referer:
        headers["Referer"] = referer
    for _ in range(6):
        u = urlsplit(address)
        if (u.scheme not in ("https", "http") or not u.hostname or u.username or u.password
                or u.port not in (None, 80, 443) or "\\" in address or any(ord(c) < 32 for c in address)):
            raise ValueError("媒体地址无效。")
        host = u.hostname.encode("idna").decode()
        known = any(host == suffix or host.endswith("."+suffix) for suffix in PLATFORMS)
        conn = None
        if known:
            address = u._replace(scheme="https").geturl()
            try:
                response = build_opener(NoRedirect()).open(Request(address, headers=headers), timeout=15)
            except HTTPError as exc:
                response = exc
        else:
            port = u.port or (443 if u.scheme == "https" else 80)
            ips = [r[4][0] for r in socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)]
            if not ips or any(not ipaddress.ip_address(ip).is_global or ipaddress.ip_address(ip).is_multicast for ip in ips):
                raise ValueError("仅支持公开网页和媒体地址。")
            cls = http.client.HTTPSConnection if u.scheme == "https" else http.client.HTTPConnection
            conn = cls(host, port, timeout=15)
            conn._create_connection = lambda addr, timeout, source: socket.create_connection((ips[0], port), timeout)
            try:
                target = quote(u.path or "/", safe="/%:@!$&'()*+,;=-._~")
                if u.query:
                    target += "?" + quote(u.query, safe="/?%:@!$&'()*+,;=-._~")
                conn.request("GET", target, headers=headers)
                response = conn.getresponse()
            except BaseException:
                conn.close()
                raise
        try:
            if response.status in (301, 302, 303, 307, 308) and response.headers.get("Location"):
                address = urljoin(address, response.headers["Location"])
                continue
            if response.status != 200:
                raise ValueError(f"来源返回 HTTP {response.status}，无法读取公开媒体。")
            mime = response.headers.get_content_type()
            cap = min(limit, 3_000_000) if mime == "text/html" else limit
            if int(response.headers.get("Content-Length", 0)) > cap:
                raise ValueError("来源文件过大，无法提取。")
            raw = response.read(cap + 1)
            if len(raw) > cap:
                raise ValueError("来源文件过大，无法提取。")
            return address, mime, raw
        finally:
            response.close()
            if conn:
                conn.close()
    raise ValueError("原帖跳转次数过多。")


class PostMedia(HTMLParser):
    def __init__(self):
        super().__init__()
        self.images = []
        self.videos = []
        self.title = ""
        self.article_depth = self.video_depth = 0

    def handle_starttag(self, tag, attrs):
        a = dict(attrs)
        if tag == "article":
            self.article_depth += 1
        if tag == "video":
            self.video_depth += 1
        if tag == "meta":
            key, content = a.get("property") or a.get("name"), a.get("content")
            if key in ("og:image", "og:image:url", "twitter:image") and content:
                self.images.append(content)
            if key in ("og:video", "og:video:url", "og:video:secure_url") and content:
                self.videos.append(content)
            if key == "og:title" and content:
                self.title = content[:300]
        if (tag == "video" or tag == "source" and self.video_depth) and a.get("src"):
            self.videos.append(a["src"])
        if tag == "img" and self.article_depth and a.get("src"):
            self.images.append(a["src"])

    def handle_endtag(self, tag):
        if tag == "article":
            self.article_depth = max(0, self.article_depth-1)
        if tag == "video":
            self.video_depth = max(0, self.video_depth-1)


def post_media(page, html):
    parsed = urlsplit(page)
    if parsed.hostname in ("www.bilibili.com", "m.bilibili.com", "bilibili.com"):
        video = re.search(r"/video/(BV[A-Za-z0-9]{10})(?:/|$)", parsed.path)
        if video:
            base = "https://api.bilibili.com/x/"
            def video_api(route):
                _, _, raw = fetch(base+route, 400_000, "https://www.bilibili.com/")
                payload = json.loads(raw)
                if payload.get("code") != 0:
                    raise ValueError("哔哩哔哩未提供可公开读取的视频。")
                return payload["data"]
            meta = video_api("web-interface/view?bvid="+video[1])
            stream = video_api(f"player/playurl?bvid={video[1]}&cid={int(meta['cid'])}&qn=16&fnval=0")
            segments = stream.get("durl", [])
            if len(segments) != 1:
                raise ValueError("此视频没有可直接提取的单段公开媒体。")
            return meta["title"], [segments[0]["url"], *(segments[0].get("backup_url") or [])], []
    if parsed.hostname in ("www.xiaohongshu.com", "xiaohongshu.com", "m.xiaohongshu.com"):
        match = re.search(r"/(?:discovery/item|explore)/([a-zA-Z0-9]+)", parsed.path)
        state = re.search(r"window\.__INITIAL_STATE__\s*=\s*(.*?)</script>", html, re.S)
        if not match or not state:
            raise ValueError("小红书未返回原帖内容，可能需要登录或分享链接已失效。")
        # The embedded JSON sometimes contains unquoted undefined values.
        raw = re.sub(r'("(?:\\.|[^"\\])*")|\bundefined\b', lambda m: m[1] or "null", state[1].strip().rstrip(";"))
        data = json.loads(raw)
        note = data.get("noteData", {}).get("data", {}).get("noteData") or {}
        if not note:
            note = data.get("note", {}).get("noteDetailMap", {}).get(match[1], {}).get("note", {})
        if note.get("noteId") != match[1]:
            raise ValueError("小红书未返回这条笔记的媒体。")
        images = [i.get("urlDefault") or i.get("url") for i in note.get("imageList", [])]
        streams = (note.get("video") or {}).get("media", {}).get("stream", {})
        videos = [u for codec in ("h264", "h265", "av1") for track in streams.get(codec, [])
                  for u in [track.get("masterUrl"), *(track.get("backupUrls") or [])] if u]
        if not videos and (note.get("type") == "video" or note.get("video")):
            raise ValueError("笔记是视频，但分享页没有提供可读取的视频。")
        return note.get("title", "")[:300], videos, list(filter(None, images))
    if re.search(r"/(?:login|signin|captcha)(?:/|$)", parsed.path, re.I):
        raise ValueError("来源跳转到了登录或验证页，无法取得帖子画面。")
    post = PostMedia()
    post.feed(html)
    return post.title, post.videos, post.images


def thumbnail(raw):
    with Image.open(io.BytesIO(raw)) as im:
        if im.width * im.height > 36_000_000:
            raise ValueError("原图像素过大。")
        im.thumbnail((1024, 1024), Image.Resampling.LANCZOS)
        out = io.BytesIO()
        ImageOps.exif_transpose(im).convert("RGB").save(out, format="WEBP", quality=87)
        return out.getvalue()


def video_frames(raw):
    with tempfile.TemporaryDirectory() as tmp:
        path = Path(tmp)/"source"
        path.write_bytes(raw)
        inputs = ["-v","error","-protocol_whitelist","file","-format_whitelist","mov,matroska,webm,avi,flv,mpeg,mpegts"]
        def run(cmd):
            try:
                return subprocess.run(cmd, check=True, capture_output=True, timeout=90).stdout
            except FileNotFoundError as exc:
                raise ValueError("缺少 FFmpeg 或 FFprobe，无法从视频取帧。") from exc
            except (subprocess.SubprocessError, OSError) as exc:
                raise ValueError("视频无法解码或取帧超时。") from exc
        seconds = float(run(["ffprobe",*inputs,"-show_entries","format=duration","-of","csv=p=0",str(path)]))
        if not math.isfinite(seconds) or seconds <= 0:
            raise ValueError("无法读取视频时长。")
        preview = Path(tmp)/"playback.mp4"
        run(["ffmpeg","-nostdin",*inputs,"-i",str(path),"-map","0:v:0","-map","0:a?",
             "-vf","scale=960:960:force_original_aspect_ratio=decrease:force_divisible_by=2",
             "-c:v","libx264","-preset","veryfast","-crf","23","-pix_fmt","yuv420p",
             "-c:a","aac","-movflags","+faststart",str(preview)])
        rate = min(8, 128/seconds)
        width, height = 192, 136
        pixels = run(["ffmpeg","-nostdin",*inputs,"-i",str(path),"-map","0:v:0","-vf",
                      f"fps={rate:.8f}:round=up,scale={width}:{height}:force_original_aspect_ratio=decrease,"
                      f"pad={width}:{height}:(ow-iw)/2:(oh-ih)/2:black","-an",
                      "-frames:v","130","-pix_fmt","rgb24","-f","rawvideo","pipe:1"])
        stride = width*height*3
        count = len(pixels)//stride
        if not count:
            raise ValueError("未能解码视频时间序列。")
        frames = []
        for first in range(0,count,25):
            last = min(count,first+25)
            sheet = Image.new("RGB",(width*5,(height+20)*math.ceil((last-first)/5)), "#17191a")
            draw = ImageDraw.Draw(sheet)
            for i in range(first,last):
                x,y = (i-first)%5*width,(i-first)//5*(height+20)
                frame = Image.frombytes("RGB",(width,height),pixels[i*stride:(i+1)*stride])
                sheet.paste(frame,(x,y))
                draw.text((x+5,y+height+2),f"{i/rate:.2f}s",fill="white")
            out = io.BytesIO()
            sheet.save(out,format="WEBP",quality=90)
            frames.append((f"动作时序 {first/rate:.1f}–{min(last/rate,seconds):.1f} 秒",out.getvalue()))
        return frames, {"duration":seconds,"fps":rate,"samples":count,"playback":preview.read_bytes()}



def extract(address):
    limit = 64 * 1024 * 1024
    page, mime, raw = fetch(address, limit)
    if mime.startswith("video/"):
        return ("", *video_frames(raw))
    if mime.startswith("image/"):
        return "", [("原图", thumbnail(raw))], None
    title, videos, images = post_media(page, raw.decode("utf-8","replace"))
    referer = urlsplit(page)._replace(path="/",query="",fragment="").geturl()
    if videos:
        for source in list(dict.fromkeys(videos))[:3]:
            try:
                _, _, clip = fetch(urljoin(page, source), limit, referer)
            except (OSError, ValueError, http.client.HTTPException):
                continue
            return (title, *video_frames(clip))
        raise ValueError("无法读取原帖视频，未取得视频画面。")
    frames = []
    for src in list(dict.fromkeys(images))[:8]:
        try:
            _, _, image = fetch(urljoin(page, src), 12*1024*1024, referer)
            frames.append((f"帖子图片 {len(frames)+1}", thumbnail(image)))
        except (OSError, ValueError, http.client.HTTPException):
            continue
        if len(frames) == 4:
            break
    if not frames:
        raise ValueError("分享页没有可读取的帖子图片或视频。")
    return title, frames, None


def manifest(ctx, tid, address):
    return ctx.data/"reference-frames"/tid/(hashlib.sha256(address.encode()).hexdigest()+".json")


def cached(ctx, tid, address):
    try:
        info = json.loads(manifest(ctx, tid, address).read_text("utf-8"))
        if info.get("status") == "ready" and not info.get("analysis"):
            return {"status":"pending","frames":[]}
        if info.get("motion") and not (ctx.data/info["motion"]["video"]).is_file():
            return {"status":"failed","detail":"参考视频文件缺失，请重新提取。","frames":[]}
        for frame in info["frames"]:
            path = (ctx.data/frame["image"]).resolve()
            if (path.parent != (ctx.data/"wallpapers/assets"/tid).resolve() or not path.is_file()
                    or hashlib.sha256(path.read_bytes()).hexdigest() != path.stem):
                return {"status":"failed","detail":"已提取的画面缺失或已改变，请重新提取。","frames":[]}
        return info
    except (OSError, ValueError):
        return {"status":"pending","frames":[]}


def analyze(ctx, frames, motion):
    schema = {"type":"object","properties":{"description":{"type":"string"},
              "observations":{"type":"array","items":{"type":"string"}}},
              "required":["description","observations"],"additionalProperties":False}
    prompt = ("以美术和动效观察员身份分析上传的实际画面，输出中文。description 描述停帧时整幅画面的"
              "主体如何成形、表面与边缘、主色和亮度层次、前后景与留白，用具体可见的特征描述整体风格。")
    if motion:
        prompt += (f"原视频时长 {motion['duration']:.2f} 秒，时间序列共 {motion['samples']} 格。"
                   "按附件顺序，每张从左至右逐行读时间戳。observations 按时间段写起止秒数、主体形态变化、"
                   "运动方向、轨迹、节奏、过渡过程及停顿；区分镜头和主体，分清直接观察与推断。"
                   "覆盖开头、中段和结尾。画格间无法确定的快速动作注明，不补猜，不把平台 UI 当作主体。")
    else:
        prompt += "observations 列出可观察到的主体、构图、材质、色彩；单张图片不推断运动。"
    info = trends.structured_reply(prompt,schema,trends.read(ctx,"settings",trends.DEFAULT)["ai"],
                                  images=[ctx.data/f["image"] for f in frames])
    if not info.get("description") or not info.get("observations") or not all(
            isinstance(x,str) and x.strip() for x in info["observations"]):
        raise ValueError("参考分析未返回可用于规划的观察结果。")
    return info


def resolve(ctx, tid, address):
    result = cached(ctx, tid, address)
    try:
        if not result.get("frames"):
            title, images, motion = extract(address)
            frames = []
            for label, raw in images:
                name = hashlib.sha256(raw).hexdigest()+".webp"
                rel = Path("wallpapers/assets")/tid/name
                if not any(f["image"] == rel.as_posix() for f in frames):
                    atomic_write(ctx.data/rel, raw)
                    frames.append({"title":label, "image":rel.as_posix()})
            result = {"title":title,"frames":frames}
            if motion:
                clip = motion.pop("playback")
                rel = Path("wallpapers/assets")/tid/(hashlib.sha256(clip).hexdigest()+".mp4")
                atomic_write(ctx.data/rel, clip)
                result["motion"] = {**motion,"video":rel.as_posix()}
        result["analysis"] = analyze(ctx,result["frames"],result.get("motion"))
        result["status"] = "ready"
        result.pop("detail",None)
    except Exception as exc:
        if result.get("frames"):
            message = "原帖媒体已保存，但参考分析失败。请检查 AI 服务后重新分析。"
        else:
            message = str(exc) if type(exc) is ValueError and not str(exc).isascii() else "无法读取或解码原帖媒体，请稍后重试。"
        result.update(status="failed",detail=message)
    atomic_write(manifest(ctx, tid, address), json.dumps(result,ensure_ascii=False).encode())
    return result


def schedule(ctx, tid, address, retry=False):
    key = manifest(ctx, tid, address)
    with LOCK:
        previous = JOBS.get(key)
        if previous and not previous.done():
            return previous
        status = cached(ctx, tid, address)["status"]
        if status == "ready" or status == "failed" and not retry or ctx.demo:
            return None
        job = POOL.submit(resolve, ctx, tid, address)
        JOBS[key] = job
    def finished(done):
        with LOCK:
            if JOBS.get(key) is done:
                JOBS.pop(key)
    job.add_done_callback(finished)
    return job
