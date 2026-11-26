"""List installed skills and edit only the project's own instructions (including references/*.md)."""
import os
import re
from pathlib import Path

from . import projects
from .server import Conflict, atomic_write, record_lock, revision


def project_skills(ctx):
    return (ctx.data / 'demo-project-skills' if ctx.demo else projects.STUDIO / '.agents/skills')


def entries(ctx):
    home = Path.home()
    codex = Path(os.environ.get('CODEX_HOME', home / '.codex'))
    roots = [('project', project_skills(ctx)), ('codex', codex/'skills'),
             ('agents', home/'.agents/skills'), ('system', codex/'skills/.system')]
    for scope, base in roots:
        for path in sorted(base.glob('*/SKILL.md')):
            if path.is_file():
                yield f'{scope}/{path.parent.name}', scope, path
    cache = codex/'plugins/cache'
    if cache.exists():
        for path in sorted(cache.glob('*/*/*/skills/*/SKILL.md')):
            yield 'plugin/' + path.relative_to(cache).as_posix(), 'plugin', path


def field(body, key, fallback):
    m = re.search(r'(?m)^' + key + r':\s*([^\n]+)', body[:2000])
    if not m:
        return fallback
    val = m[1].strip().strip('"\'')
    if val in ('>', '>−', '>-', '|', '|-'):
        val = ' '.join(x.strip() for x in body[m.end():].split('---')[0].splitlines() if x.strip())
    return val or fallback


def get(ctx, route, query):
    detail = route == 'one'
    if route not in ('list', 'one'):
        raise FileNotFoundError
    items = []
    for key, scope, path in entries(ctx):
        if detail and key != query.get('id'):
            continue
        try:
            data = path.read_bytes()
            body = data.decode('utf-8-sig')
        except (OSError, UnicodeError):
            continue
        item = {'id': key, 'name': field(body, 'name', path.parent.name), 'scope': scope,
                'description': field(body, 'description', ''), 'revision': revision(data)}
        if detail:
            refs = []
            ref_dir = path.parent / 'references'
            if ref_dir.is_dir():
                for rp in sorted(ref_dir.glob('*.md')):
                    if rp.is_file():
                        try:
                            refs.append({
                                'name': rp.name,
                                'rel': rp.relative_to(path.parent).as_posix(),
                                'body': rp.read_bytes().decode('utf-8-sig'),
                            })
                        except (OSError, UnicodeError):
                            pass
            return {**item, 'body': body, 'path': str(path), 'editable': scope == 'project', 'references': refs}
        items.append(item)
    if detail:
        raise FileNotFoundError('技能文件已移走。')
    return items


def post(ctx, route, data):
    if route == 'save-reference':
        name = data.get('name', '')
        rel = data.get('rel', '')
        body = data.get('body', '')
        if not re.fullmatch(r'[a-z0-9][a-z0-9_-]{0,79}', name) or not re.fullmatch(r'references/[a-z0-9][a-z0-9_-]{0,79}\.md', rel):
            raise ValueError('子手册路径格式不合法。')
        if not isinstance(body, str) or len(body.encode()) > 512000:
            raise ValueError('子手册内容超长。')
        base = project_skills(ctx)
        target = base / name / rel
        if not target.resolve().is_relative_to((ctx.data if ctx.demo else projects.STUDIO).resolve()):
            raise PermissionError('仅可写入项目内的普通技能目录。')
        with ctx.lock, record_lock(target):
            atomic_write(target, body.encode('utf-8'))
        return {'id': 'project/' + name, 'rel': rel}

    if route != 'save':
        raise FileNotFoundError
    name = data.get('name', '')
    if not re.fullmatch(r'[a-z0-9][a-z0-9_-]{0,79}', name):
        raise ValueError('目录名只可使用小写字母、数字、连字符和下划线。')
    body = data.get('body', '')
    if not isinstance(body, str) or len(body.encode()) > 512000:
        raise ValueError('技能内容超长。')
    if not re.match(r'\A---\r?\n', body) or not re.search(r'\n---\s*\n', body) or field(body, 'name', '') != name or not field(body, 'description', ''):
        raise ValueError('请保留含 name 和 description 的文件头，name 须与目录名相同。')
    base = project_skills(ctx)
    target = base / name / 'SKILL.md'
    if not target.resolve().is_relative_to((ctx.data if ctx.demo else projects.STUDIO).resolve()) or target.resolve() != target.absolute():
        raise PermissionError('仅可写入项目内的普通技能目录。')
    with ctx.lock, record_lock(target):
        previous = target.read_bytes() if target.exists() else None
        payload = body.encode()
        if previous != payload:
            if (revision(previous) if previous is not None else None) != data.get('revision'):
                raise Conflict('技能已被外部修改，请重新打开后编辑。')
            atomic_write(target, payload)
    return {'id': 'project/' + name, 'revision': revision(payload)}
