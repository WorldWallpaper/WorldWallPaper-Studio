"""Run the WorldWallpaper WebView preview on the local desktop browser."""

from __future__ import annotations

import argparse
import hashlib
import subprocess
import sys
from functools import lru_cache
from workbench import server as studio
import json
import mimetypes
import os
import re
import socket
import threading
import webbrowser
from dataclasses import dataclass, field
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path, PurePosixPath
from workbench import projects
from urllib.parse import unquote, urlsplit

import wwp_pack


TOOLS = Path(__file__).resolve().parent
PREVIEW = TOOLS / 'preview'
BUNDLE_SUFFIX = '.wwp.webp'
UI_FILES = {'index.html', 'app.mjs', 'model.mjs', 'gestures.mjs', 'host.js', 'styles.css'}
SOURCE_LABELS = {
    'city_webgl_src': '视角之外 · 城市透视错觉',
    'cloud_cat_src': '云端小猫 · 粉色云海',
    'context_lab_src': '情境实验室 · Context Lab',
    'gacha_machine_src': '扭一颗',
    'dragon_castle_src': '龙踞王城 · 高斯泼溅',
    'study_room_src': '窗边自习室',
}
MIME_OVERRIDES = {
    '.js': 'text/javascript', '.mjs': 'text/javascript', '.glb': 'model/gltf-binary',
    '.gltf': 'model/gltf+json', '.wasm': 'application/wasm', '.webp': 'image/webp',
}


@dataclass
class Scene:
    label: str
    kind: str
    scene_type: str
    source: Path | None = None
    entries: dict[str, bytes] = field(default_factory=dict)
    cover: bytes | None = None
    error: str | None = None

    def catalog_entry(self, key: str) -> dict:
        browser_scene = self.scene_type == 'webgl_shader' and not self.error
        return {
            'id': key, 'label': self.label, 'kind': self.kind, 'type': self.scene_type,
            'url': f'/scene/{key}/index.html' if browser_scene else None,
            'cover': f'/cover/{key}.webp' if self.cover else None,
            'error': self.error,
        }

    def read_asset(self, name: str) -> bytes | None:
        if '\\' in name or any(part.startswith('.') for part in name.split('/')):
            return None
        if self.source is None:
            return self.entries.get(name)
        path = (self.source / name).resolve()
        if path.is_relative_to(self.source) and path.is_file():
            return path.read_bytes()
        return None


runtime_keys = wwp_pack.runtime_keys


def scene_key(kind, path):
    value = str(Path(path).resolve()).encode()
    return kind + '-' + hashlib.sha256(value).hexdigest()[:20]


@lru_cache(maxsize=28)
def package_scene(path, mtime, size):
    scene = Scene(path.name.removesuffix(BUNDLE_SUFFIX), 'package', '')
    keys = runtime_keys()
    try:
        if path.stat().st_size > wwp_pack.MAX_FILE_BYTES:
            raise ValueError('WWPK exceeds the 15 MB size limit.')
        metadata, entries = wwp_pack.read_wwpk(path, keys=keys)
        if metadata.version != wwp_pack.WWPK_VERSION:
            raise ValueError('Unsupported WWPK version.')
        manifest = json.loads(entries['manifest.json'])
        scene.label = manifest['name']
        scene.scene_type = manifest.get('scene_type', 'filament_glb')
        scene.cover = path.read_bytes()
        if scene.scene_type == 'webgl_shader':
            if not {'index.html', 'scene.js'} <= entries.keys():
                raise ValueError('The package is missing index.html or scene.js.')
            scene.entries = entries
    except (OSError, ValueError, KeyError, TypeError) as exc:
        scene.error = str(exc)
    return scene


def scene_paths(ctx, sources, packages):
    roots = [ctx.root]
    try:
        output = subprocess.run(['git', '-C', str(ctx.root), 'worktree', 'list', '--porcelain', '-z'],
                                capture_output=True, check=True, timeout=10)
        roots.extend(Path(os.fsdecode(x[9:])).resolve() for x in output.stdout.split(b'\0') if x.startswith(b'worktree '))
    except (OSError, subprocess.SubprocessError):
        pass  # A copied checkout without Git still has its own sources and packages.
    paths = {}
    for root in dict.fromkeys(roots):
        for path in sorted((root/'tools').glob('*_src')):
            if (path/'index.html').resolve().is_relative_to(root) and (path/'index.html').is_file():
                paths[scene_key('source', path)] = ('source', path, root == ctx.root)
        for directory in [root/'samples',]:
            for path in sorted(directory.rglob('*'+BUNDLE_SUFFIX)):
                if path.resolve().is_relative_to(root):
                    paths[scene_key('package', path)] = ('package', path, root == ctx.root and directory == root/'samples')
    deliveries = [p for p in (ctx.data/'deliveries').rglob('*'+BUNDLE_SUFFIX) if p.resolve().is_relative_to(ctx.data)]
    for kind, extra in [('source', sources), ('package', packages + deliveries)]:
        for path in extra:
            paths[scene_key(kind,path)] = (kind,path,True)
    return paths


def read_scene(item):
    kind, path, _ = item
    if kind == 'source':
        return Scene(SOURCE_LABELS.get(path.name,path.name),kind,'webgl_shader',source=path.resolve())
    stat = path.stat()
    return package_scene(path,stat.st_mtime_ns,stat.st_size)


def inject_host(html: bytes) -> bytes:
    script = b'<script src="/preview/host.js"></script>'
    head = re.search(rb'<head\b[^>]*>', html, re.IGNORECASE)
    doctype = re.match(rb'(?:\xef\xbb\xbf)?\s*<!doctype\b[^>]*>', html, re.IGNORECASE)
    position = head.end() if head else doctype.end() if doctype else 0
    return html[:position] + script + html[position:]


def content_type(filename: str) -> str:
    suffix = PurePosixPath(filename).suffix.lower()
    mime = MIME_OVERRIDES.get(suffix) or mimetypes.guess_type(filename)[0] or 'application/octet-stream'
    return f'{mime}; charset=utf-8' if mime.startswith('text/') or suffix == '.json' else mime


def create_server(port: int, sources: list[Path], packages: list[Path], *, data_dir=None, demo=False) -> ThreadingHTTPServer:
    # NOTE (FINAL §3-D3): create_server intentionally does NOT take the
    # scheduler ownership lock — many in-process tests construct several
    # servers over one data dir. Ownership is enforced only at the
    # wwp_preview.main entry point; library callers that need single-
    # instance guarantees must scheduler_lock.acquire(ctx) themselves.
    ctx = studio.Context(projects.HUB, data_dir or projects.STUDIO/'studio', demo)
    paths = scene_paths(ctx, sources, packages)

    class Handler(BaseHTTPRequestHandler):
        # H-16: slow-client guard. socket timeout bounds how long a
        # connection may stall (slow body trickle / idle keep-alive);
        # 30s is far above the 180s gateway / 170s turn / 120s tool
        # budgets only in the sense of *idle* gaps — in-flight work
        # keeps the socket busy with reads/writes well under it, and the
        # 24MB request cap in server.handle() is unchanged.
        timeout = 30

        def do_POST(self):
            if not studio.handle(self, ctx, 'POST'):
                self.send_error(404)

        def do_GET(self) -> None:
            host = f'127.0.0.1:{self.server.server_port}'
            if self.headers.get('Host') != host:
                self.send_error(400)
                return

            nonlocal paths
            if studio.handle(self, ctx, 'GET'):
                return
            path = unquote(urlsplit(self.path).path)
            if path == '/api/scenes':
                paths = scene_paths(ctx, sources, packages)
                from urllib.parse import parse_qs
                requested = parse_qs(urlsplit(self.path).query).get('scene', [''])[0]
                rows = []
                for key, item in paths.items():
                    if not item[2] and key != requested:
                        continue
                    try:
                        rows.append(read_scene(item).catalog_entry(key))
                    except OSError:
                        continue
                catalog = json.dumps(rows, ensure_ascii=False)
                self.send_bytes(catalog.encode(), 'application/json; charset=utf-8')
                return

            if path == '/' or path.startswith('/preview/'):
                name = 'index.html' if path == '/' else path.removeprefix('/preview/')
                if name in UI_FILES:
                    self.send_bytes((PREVIEW / name).read_bytes(), content_type(name), cors=name == 'host.js')
                    return

            if path.startswith('/cover/') and path.endswith('.webp'):
                key = path.removeprefix('/cover/').removesuffix('.webp')
                if key in paths and (cover := read_scene(paths[key]).cover):
                    self.send_bytes(cover, 'image/webp')
                    return

            if path.startswith('/scene/'):
                key, _, name = path.removeprefix('/scene/').partition('/')
                scene = read_scene(paths[key]) if key in paths else None
                if scene and name and scene.catalog_entry(key)['url']:
                    try:
                        asset = scene.read_asset(name)
                    except (OSError, ValueError):
                        asset = None
                    if asset is not None:
                        policy = None
                        if PurePosixPath(name).suffix.lower() in {'.html', '.htm', '.svg'}:
                            origin = f'http://{host}'
                            assets = f'{origin}/scene/{key}/'
                            policy = (
                                "default-src 'none'; base-uri 'none'; form-action 'none'; sandbox allow-scripts; "
                                f"script-src 'unsafe-inline' {assets} {origin}/preview/host.js; "
                                f"style-src 'unsafe-inline' {assets}; img-src {assets} data: blob:; "
                                f"connect-src {assets} data: blob:; font-src {assets} data:; media-src {assets} data: blob:"
                            )
                        if name == 'index.html':
                            asset = inject_host(asset)
                        self.send_bytes(asset, content_type(name), cors=True, policy=policy)
                        return
            self.send_error(404)

        def send_bytes(self, data: bytes, mime: str, *, cors: bool = False, policy: str | None = None) -> None:
            self.send_response(200)
            self.send_header('Content-Type', mime)
            self.send_header('Content-Length', str(len(data)))
            self.send_header('Cache-Control', 'no-store')
            self.send_header('X-Content-Type-Options', 'nosniff')
            if cors:
                self.send_header('Access-Control-Allow-Origin', '*')
            if policy:
                self.send_header('Content-Security-Policy', policy)
            self.end_headers()
            try:
                self.wfile.write(data)
            except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                pass

        def log_message(self, format, *args) -> None:
            pass

    instance = ThreadingHTTPServer(('127.0.0.1', port), Handler, bind_and_activate=False)
    try:
        if os.name == 'nt':
            # Windows SO_REUSEADDR permits two different workbenches on one URL.
            instance.allow_reuse_address = False
            instance.socket.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        instance.server_bind()
        instance.server_activate()
    except BaseException:
        instance.server_close()
        raise
    instance.studio = ctx
    ctx.port = instance.server_port
    return instance


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--port', type=int, default=8765, help='loopback HTTP port (default: 8765)')
    parser.add_argument('--no-open', action='store_true', help='do not open a browser window')
    parser.add_argument('--source', type=Path, action='append', default=[], help='extra source directory')
    parser.add_argument('--package', type=Path, action='append', default=[], help='extra signed WWPK file')
    parser.add_argument('--demo-dir', type=Path, help='isolated studio records, real dispatch disabled')
    args = parser.parse_args()
    if args.demo_dir and (any(args.demo_dir.resolve().is_relative_to(repo) or repo.is_relative_to(args.demo_dir.resolve())
                             for repo in (projects.STUDIO, projects.HUB, projects.HOST))):
        parser.error('Choose a separate demo folder outside the project.')

    for path in args.source:
        if not (path / 'index.html').is_file():
            parser.error(f'Source directory must contain index.html: {path}')
    for path in args.package:
        if not path.is_file():
            parser.error(f'Package file does not exist: {path}')

    # D3 scheduler ownership (FINAL §3-D3): one instance per data
    # directory. Taken before the server binds its port so a second
    # process on the same --demo-dir fails at once, not after serving.
    # Distinct from the M1.5 sidecar port namespace (separate assertion).
    from workbench import scheduler_lock
    from workbench.server import Conflict

    _ownership_ctx = studio.Context(
        projects.HUB,
        args.demo_dir or projects.STUDIO / "studio",
        demo=bool(args.demo_dir),
    )
    try:
        ownership = scheduler_lock.acquire(_ownership_ctx)
    except Conflict as exc:
        parser.error(str(exc))
    try:
        server = create_server(args.port, args.source, args.package, data_dir=args.demo_dir, demo=bool(args.demo_dir))
    except (OSError, ValueError) as exc:
        ownership.release()
        parser.error(str(exc))
    with server:
        try:
            _serve_with_ownership(server, args)
        finally:
            ownership.release()


def _serve_with_ownership(server, args) -> None:
    url = f'http://127.0.0.1:{server.server_port}/'
    from workbench import trends
    stop = None if args.demo_dir else trends.start_scheduler(server.studio)
    # M2 dispatcher (FINAL §6-M2): single execution thread, started only
    # when runs_v1 is on — flag-off keeps the legacy sync prompt as the
    # sole live acceptance path (single-acceptance discipline, §7).
    dispatcher = None
    from workbench import run_store as _run_store
    if _run_store.runs_v1_enabled():
        from workbench import run_dispatcher as _run_dispatcher
        dispatcher = _run_dispatcher.dispatcher_for(server.studio).start()
        print('WorldWallpaper Studio runs_v1 dispatcher started', flush=True)
    print(f'WorldWallpaper Studio  {url}', flush=True)
    if not args.no_open:
        threading.Timer(0, webbrowser.open, args=(url,)).start()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        if dispatcher is not None:
            dispatcher.stop()
        if stop is not None:
            stop.set()


if __name__ == '__main__':
    main()
