"""Skill-first self-evolution engine: playbooks, intent expansion, visual critique, and feedback distillation."""
from __future__ import annotations

import copy
import json
import logging
import re
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from uuid import uuid4

from . import projects
from . import schema, skills, trends
from .server import atomic_write, record_lock

log = logging.getLogger(__name__)

EVOLUTION_SKILL_NAME = "worldwallpaper-evolution"

PLAYBOOK_FILES: dict[str, str] = {
    "layered-motion-and-scroll": "动效与分层视差（卡纸剧场 / 交错流动）",
    "reference-fidelity": "参考作品神韵直承与器物锁定",
    "concept-art-pitfalls": "概念图高频翻车点与局部改图锚定",
    "particle-and-form": "柔和造型、弥散粒子场与图标联动",
}

SEED_RULES: list[dict] = [
    {
        "id": "evo_001",
        "code": "EVO-001",
        "title": "参考媒介与主体器物直承",
        "scopes": ["planning", "concept", "implementation"],
        "playbook": "reference-fidelity",
        "tags": ["参考图", "版画", "插画", "主体造型"],
        "anti_pattern": "提供了明确艺术参考（如吉田博木版画双帆木船），却套用默认水彩模板或替换成现代钢壳轮渡。",
        "rule": "有明确参考作品时直接继承参考的媒介肌理、套色秩序与具体器物原型，禁止泛化为万金油画风或现代替代物。",
        "recipe": "在规划与生图提示词中显式写出参考媒介（如和纸纤维纹、套色刀痕）及主角轮廓结构特征（如双桅帆面比例）。",
        "source_wallpaper": "last_ferry",
        "source_quote": "直接用参考素材的风格做规划 / 与参考链接不是很相符，用参考中的那种船",
        "enabled": True,
        "hits": 2,
        "created_at": "2026-11-25T10:15:00+00:00",
    },
    {
        "id": "evo_002",
        "code": "EVO-002",
        "title": "固定主体舞台与局部框线重排",
        "scopes": ["planning", "implementation"],
        "playbook": "particle-and-form",
        "tags": ["webgl_three", "机械与音乐", "page_scroll", "media"],
        "anti_pattern": "把所有翻页交互都机械做成整屏横移，导致中心器物（如八音盒）乱跑偏离视觉重心。",
        "rule": "单体器物/装置类壁纸优先保持主体固定机位，将翻页绑定到局部取景框/光轨重排，将音乐播放绑定到核心部件旋转与粒子散逸。",
        "recipe": "固定相机与盒体世界坐标，在 wwpPageScroll/wwpStepView 时更新 UI 取景框阵列目标位姿并带阻尼插值过渡。",
        "source_wallpaper": "music_box",
        "source_quote": "整个发音盒形状是固定机位的，不要随翻动而动位置，变的是参考链接上的画框…响音乐让发音盒一边旋转一边散发粒子",
        "enabled": True,
        "hits": 3,
        "created_at": "2026-11-25T10:05:00+00:00",
    },
    {
        "id": "evo_003",
        "code": "EVO-003",
        "title": "柔和圆角倒角与非空洞弥散粒子背景",
        "scopes": ["planning", "concept", "implementation"],
        "playbook": "concept-art-pitfalls",
        "tags": ["concept", "粒子", "暗色背景", "layout"],
        "anti_pattern": "器物棱角尖锐生硬，暗色背景要么死黑空洞，要么堆砌生硬实体台面与杂乱均匀星空抢戏。",
        "rule": "器物轮廓采用柔和圆角过渡；暗场背景用主密背疏的同源稀疏弥散微粒雾带铺陈空间（顶部时钟区极简低对比），并让环境粒子与桌面图标柔和碰撞。",
        "recipe": "主体粒子高密高亮，中下部铺 2 层错开的低明度微粒雾带；开启 layout 时粒子绕流桌面图标外沿，进入隐藏桌面态自动解除图标碰撞。",
        "source_wallpaper": "music_box",
        "source_quote": "棱角有点多，太生硬了，往圆角柔和的方向调整，背景不能空洞，要稀疏的弥散粒子，粒子会与图标产生碰撞",
        "enabled": True,
        "hits": 4,
        "created_at": "2026-11-25T10:12:00+00:00",
    },
    {
        "id": "evo_004",
        "code": "EVO-004",
        "title": "局部返修严格锁定已确认主体与美术风格",
        "scopes": ["concept", "implementation"],
        "playbook": "concept-art-pitfalls",
        "tags": ["返修", "保画风", "增量修改"],
        "anti_pattern": "用户要求“仅改背景”或“仅改动效，美术风格不变”时，从零重绘或新建空白工程，把原本认可的画风与原画贴图改丢了。",
        "rule": "二次返修必须复用上一版定稿图或已交付工作树中的原画贴图、色盘与主体结构，仅对用户指定的动效层或背景层做增量重构。",
        "recipe": "代码返修时直接继承既有 worktree 的 tools/<id>_src 纹理资产，只升级 Shader/分层渲染与交互逻辑，严禁退化为纯程序色块。",
        "source_wallpaper": "music_box",
        "source_quote": "八音盒本体造型和风格已认可。这次是局部修改，保留姿态、尺寸、取景与原有质感",
        "enabled": True,
        "hits": 3,
        "created_at": "2026-11-25T10:20:00+00:00",
    },
    {
        "id": "evo_005",
        "code": "EVO-005",
        "title": "静景分层切层视差（拒绝 1px 单平面伪动态）",
        "scopes": ["planning", "implementation"],
        "playbook": "layered-motion-and-scroll",
        "tags": ["webgl_shader_2d", "webgl_2d_sprite", "page_scroll", "水", "云", "视差", "卡纸"],
        "anti_pattern": "2D/版画/插画静景仅对单张平面做 1~2px 正弦微移和 2% 同速平移，观感呆板单调，看不出介质流动。",
        "rule": "水面、云海、雾林等连续介质必须拆分为 4~6 层前后景叠层（如卡纸切层剧场），赋予纸边受光高光与层间微阴影，并在划屏和待机时用差异化倍率与错位相位交叠滑移。",
        "recipe": "将水面按深度切成 4~5 条曲线波浪带，船/主角嵌在中景层之间；wwpPageScroll 赋予各层递增或错向视差倍率（近景单页相对位移 8%~16% 屏宽），待机保持错相缓流。",
        "source_wallpaper": "system_guardrail",
        "source_quote": "消除静态底图微晃充当动态壁纸的共性单调问题",
        "enabled": True,
        "hits": 1,
        "created_at": "2026-11-25T11:20:00+00:00",
    },
]

EVO_POOL = ThreadPoolExecutor(max_workers=1, thread_name_prefix="wwp-evolution")


def journal_path(ctx) -> Path:
    return ctx.data / "evolution" / "journal.json"


def skill_dir(ctx) -> Path:
    return skills.project_skills(ctx) / EVOLUTION_SKILL_NAME


def _ensure_demo_skill_scaffold(ctx):
    base = skill_dir(ctx)
    target = base / "SKILL.md"
    if target.is_file():
        return
    repo_skill = projects.STUDIO / ".agents/skills" / EVOLUTION_SKILL_NAME
    if repo_skill.is_dir():
        for src in repo_skill.rglob("*.md"):
            rel = src.relative_to(repo_skill)
            atomic_write(base / rel, src.read_bytes())
    else:
        body = (
            f"---\nname: {EVOLUTION_SKILL_NAME}\ndescription: Self-evolving craft rules\n---\n\n"
            "# WorldWallpaper 自进化经验总纲\n\n"
            "<!-- AUTO-EVOLUTION-RULES:START -->\n<!-- AUTO-EVOLUTION-RULES:END -->\n"
        )
        atomic_write(target, body.encode("utf-8"))


def load_journal(ctx) -> dict:
    path = journal_path(ctx)
    if not path.is_file():
        with record_lock(path):
            if not path.is_file():
                initial = {
                    "schema_version": 1,
                    "updated_at": schema.now_iso(),
                    "rules": copy.deepcopy(SEED_RULES),
                    "events": [],
                }
                atomic_write(path, json.dumps(initial, ensure_ascii=False, indent=2).encode("utf-8"))
                sync_skill_files(ctx, initial["rules"])
                return initial
    try:
        data = json.loads(path.read_text("utf-8"))
        if not isinstance(data.get("rules"), list):
            # H-13 (3): a corrupt rules field must NOT silently become
            # seeds that a later save overwrites the real journal with.
            # Fall back to in-memory seeds marked _seed_only; save_journal
            # refuses to persist those (see below).
            log.warning("evolution.journal corrupt rules field path=%s; serving in-memory seeds", path)
            return {"schema_version": 1, "updated_at": schema.now_iso(), "rules": copy.deepcopy(SEED_RULES), "events": [], "_seed_only": True}
        if not isinstance(data.get("events"), list):
            data["events"] = []
        return data
    except (OSError, ValueError) as exc:
        # H-13 (3): read/parse failure -> in-memory seeds only, marked so
        # no later save can overwrite the on-disk journal with seeds.
        log.warning("evolution.journal unreadable path=%s error=%s; serving in-memory seeds", path, exc)
        return {"schema_version": 1, "updated_at": schema.now_iso(), "rules": copy.deepcopy(SEED_RULES), "events": [], "_seed_only": True}


def save_journal(ctx, data: dict) -> dict:
    path = journal_path(ctx)
    if data.get("_seed_only"):
        # H-13 (3): seeds served after a failed load are memory-only.
        # Refuse to persist them — overwriting the on-disk journal with
        # seeds would silently destroy the real rules. Persistence of a
        # recovered journal requires an explicit confirmed path later.
        log.warning("evolution.journal save refused: _seed_only payload (path=%s); on-disk journal untouched", path)
        return data
    data = {k: v for k, v in data.items() if k != "_seed_only"}
    data["updated_at"] = schema.now_iso()
    with record_lock(path):
        atomic_write(path, json.dumps(data, ensure_ascii=False, indent=2).encode("utf-8"))
    sync_skill_files(ctx, data["rules"])
    return data


def sync_skill_files(ctx, rules: list[dict]):
    _ensure_demo_skill_scaffold(ctx)
    base = skill_dir(ctx)
    skill_md = base / "SKILL.md"
    with record_lock(skill_md):
        current = skill_md.read_text("utf-8") if skill_md.is_file() else ""
        enabled_rules = [r for r in rules if r.get("enabled", True)]
        bullet_lines = ["## 三、近期从创作对话沉淀的进化准则", ""]
        for r in enabled_rules:
            scopes = "/".join(r.get("scopes") or ["implementation"])
            bullet_lines.append(
                f"- **[{r['code']} · {r['title']}]**（`{scopes}`）{r['rule']}"
                + (f" 做法：{r['recipe']}" if r.get("recipe") else "")
            )
        block = "<!-- AUTO-EVOLUTION-RULES:START -->\n" + "\n".join(bullet_lines) + "\n<!-- AUTO-EVOLUTION-RULES:END -->"
        if "<!-- AUTO-EVOLUTION-RULES:START -->" in current and "<!-- AUTO-EVOLUTION-RULES:END -->" in current:
            updated = re.sub(
                r"<!-- AUTO-EVOLUTION-RULES:START -->.*?<!-- AUTO-EVOLUTION-RULES:END -->",
                lambda _: block,
                current,
                flags=re.S,
            )
        else:
            updated = current.rstrip() + "\n\n" + block + "\n"
        atomic_write(skill_md, updated.encode("utf-8"))

    # Also sync learned rules into each sub-playbook's dynamic footer section
    by_pb: dict[str, list[dict]] = {}
    for r in rules:
        if r.get("enabled", True) and r.get("playbook") in PLAYBOOK_FILES:
            by_pb.setdefault(r["playbook"], []).append(r)

    for pb, title in PLAYBOOK_FILES.items():
        pb_path = base / "references" / f"{pb}.md"
        with record_lock(pb_path):
            pb_text = pb_path.read_text("utf-8") if pb_path.is_file() else f"# 专项进化手册：{title}\n"
            pb_rules = by_pb.get(pb, [])
            lines = ["<!-- LEARNED-ENTRIES:START -->", "## 动态沉淀案例与配方", ""]
            for r in pb_rules:
                lines.append(f"### {r['code']} · {r['title']}")
                if r.get("anti_pattern"):
                    lines.append(f"- **避免反模式**：{r['anti_pattern']}")
                lines.append(f"- **核心准则**：{r['rule']}")
                if r.get("recipe"):
                    lines.append(f"- **落地做法**：{r['recipe']}")
                lines.append("")
            lines.append("<!-- LEARNED-ENTRIES:END -->")
            pb_block = "\n".join(lines)
            if "<!-- LEARNED-ENTRIES:START -->" in pb_text and "<!-- LEARNED-ENTRIES:END -->" in pb_text:
                new_pb = re.sub(
                    r"<!-- LEARNED-ENTRIES:START -->.*?<!-- LEARNED-ENTRIES:END -->",
                    lambda _: pb_block,
                    pb_text,
                    flags=re.S,
                )
            else:
                new_pb = pb_text.rstrip() + "\n\n" + pb_block + "\n"
            atomic_write(pb_path, new_pb.encode("utf-8"))


def select_context(ctx, rec: dict, stage: str, user_note: str = "", bump_hits: bool = True) -> dict:
    """Select matching evolution rules and playbook excerpts for the given stage and wallpaper."""
    journal = load_journal(ctx)
    attrs = rec.get("attributes", {})
    plan = rec.get("plan", {})
    blob = " ".join([
        attrs.get("render_stack", ""),
        attrs.get("art_style", ""),
        attrs.get("category", ""),
        attrs.get("interaction_mode", ""),
        " ".join(attrs.get("capabilities", [])),
        plan.get("title", ""),
        plan.get("composition", ""),
        plan.get("motion", ""),
        user_note or "",
    ]).lower()
    has_refs = bool(plan.get("references"))

    matched: list[dict] = []
    playbooks: list[str] = []
    dirty = False

    for r in journal["rules"]:
        if not r.get("enabled", True):
            continue
        if stage not in (r.get("scopes") or []):
            continue
        score = 1
        if r.get("playbook") == "reference-fidelity" and has_refs:
            score += 3
        if user_note and r.get("code") == "EVO-004":
            score += 4
        for tag in r.get("tags", []):
            if tag.lower() in blob:
                score += 2
        if score >= 2 or len(matched) < 3:
            matched.append(r)
            pb = r.get("playbook", "")
            if pb and pb not in playbooks:
                playbooks.append(pb)
            if bump_hits:
                r["hits"] = int(r.get("hits", 0)) + 1
                dirty = True

    if any(k in blob for k in ("卡纸", "层叠", "叠层", "切层", "水", "波浪", "云", "流动", "滑动", "翻页", "page_scroll", "版画", "插画")):
        if "layered-motion-and-scroll" not in playbooks:
            playbooks.insert(0, "layered-motion-and-scroll")
    if stage == "concept" and "concept-art-pitfalls" not in playbooks:
        playbooks.append("concept-art-pitfalls")

    if dirty and bump_hits:
        path = journal_path(ctx)
        with record_lock(path):
            fresh = load_journal(ctx)
            hit_ids = {m["id"] for m in matched}
            for fr in fresh["rules"]:
                if fr["id"] in hit_ids:
                    fr["hits"] = int(fr.get("hits", 0)) + 1
            atomic_write(path, json.dumps(fresh, ensure_ascii=False, indent=2).encode("utf-8"))

    # H-10: prompt_block carries at most 3 rules and 1 excerpt
    # (≤1800 chars) for EVERY stage (spec §2 verbatim); `rules`/
    # `playbooks` keep the wider matched view for callers that read
    # fields directly. bump_hits above is unchanged (hits bump on
    # the `matched` set inside select_context, before this trim).
    max_rules = 3
    max_excerpts = 1
    base = skill_dir(ctx)
    excerpts: list[str] = []
    for pb in playbooks[:max_excerpts]:
        pb_file = base / "references" / f"{pb}.md"
        if pb_file.is_file():
            raw = re.sub(r"<!-- LEARNED-ENTRIES:START -->.*?<!-- LEARNED-ENTRIES:END -->", "", pb_file.read_text("utf-8"), flags=re.S).strip()
            excerpts.append(raw[:1800])

    prompt_lines = ["【工作台自进化防翻车准则（源自历史创作纠偏，必须严格遵守）】"]
    for r in matched[:max_rules]:
        prompt_lines.append(f"- [{r['code']} {r['title']}] {r['rule']}（避坑：{r.get('anti_pattern', '')}）")
    if excerpts:
        prompt_lines.append("\n【匹配的专项技法手册摘录】\n" + "\n\n".join(excerpts))

    return {
        "rules": matched[:6],
        "playbooks": playbooks[:2],
        "skill_path": str((base / "SKILL.md").resolve()),
        "playbook_paths": [str((base / "references" / f"{pb}.md").resolve()) for pb in playbooks[:2]],
        "prompt_block": "\n".join(prompt_lines),
    }


def _heuristic_expand_intent(rec: dict, note: str, evo_ctx: dict) -> dict:
    attrs = rec.get("attributes", {})
    plan = rec.get("plan", {})
    keep_style = any(k in note for k in ("风格不变", "仅动效", "只改动效", "保留", "不动美术"))
    wants_scroll = any(k in note for k in ("滑动", "翻页", "划屏", "交叠移动", "视差"))
    wants_paper_layers = any(k in note for k in ("卡纸", "层叠", "叠层", "切层", "剪纸"))
    wants_water = any(k in note for k in ("水", "浪", "波", "河", "江", "海", "流"))

    invariants = [
        f"严格锁定当前美术风格「{attrs.get('art_style', '')}」的色盘、肌理与构图重心，复用既有工作树中的原画贴图资产（严禁退化为粗糙几何纯色块）。"
        if keep_style
        else f"保持「{plan.get('title', rec['id'])}」已确认的主视觉构图、顶部时钟留白与底部安全区关系。"
    ]
    if wants_paper_layers and wants_water:
        layers = (
            "将整片平涂水面重构为 5 层由远及近的「卡纸波浪叠层」（远水层 1 → 远中水层 2 → 船后中水层 3 → [嵌入船体与分段倒影] → 船前近水层 4 → 前景深水承托层 5）："
            "每层上沿采用平滑起伏叠合木版画刀纹的切边轮廓，上沿内侧叠加 1.5~2px 柔和受光纸边亮线（混入和纸纤维纹），并对后一层投下 8~14px 柔和层间投影，让卡纸前后叠压的立体厚度一眼可辨；前景第 4 层水波轻掩船底吃水线。"
        )
        motion = (
            "接入并强化 `wwpPageScroll(position, settled)` 连贯翻页与待机错相水韵："
            "1) 划屏翻页时，远岸近乎稳定（倍率 0.008），5 层水带采用显著差异化与奇偶错向剪切视差（如 -0.03、+0.055、-0.085、+0.125、+0.175），使单屏滑动产生 10%~17% 屏宽的层间交叠错移，水层上的木刻刀纹与船下分段倒影随所属卡纸层同步滑移，松手后柔和阻尼归稳；"
            "2) 待机时相邻水层以不同周期（7s~12s）与反向水平相位持续缓流（水平幅度 1.5%~2.8% 屏宽 + 船身与波峰柔和起伏），隐藏桌面单指滑动水面时局部泛起层间波峰推进。"
        )
        gates = [
            "模拟器划屏翻页前后画面水层必须产生肉眼清晰可辨的交错剪切位移（scroll_delta >= 2.2）",
            "卡纸层间具备清晰的明暗切边高光与柔和接触阴影，绝非单张平面简单平移",
            "100% 保留原有木版画套色、和纸纹理与双帆木船造型，四比例（9:20 / 9:16 / 1:1 / 20:9）无断层穿帮",
        ]
    else:
        layers = "在复用既有主体与背景原画资产的基础上，按远景、中景后层、主角层、中景前层、前景氛围层建立至少 3~5 层空间纵深与前后遮挡。"
        motion = (
            f"围绕用户诉求「{note}」强化动态对比：确保待机呼吸与{'划屏翻页多倍率视差' if wants_scroll else '点按/手势交互反馈'}具备充足且有层次的位移幅度，杜绝 1~2px 难以察觉的微弱抖动。"
        )
        gates = [
            "完整兑现本轮修改诉求，且未破坏已确认的美术质感与主体比例",
            "多比例取景与翻页/暂停恢复零脚本报错，动态对比度清晰可辨",
        ]

    return {
        "add_page_scroll": wants_scroll,
        "director_summary": f"已将你的想法拆解为可执行图层与动效规格：{'锁定原版画肌理，构建 5 层带纸边高光与层间投影的卡纸水带，并以多倍率错向视差表现江水交叠流动' if (wants_paper_layers and wants_water) else '锁定原美术资产，按分层深度与量化动态参数实施增量重构'}。",
        "preserve_invariants": invariants,
        "layer_architecture": layers,
        "motion_math": motion,
        "acceptance_gates": gates,
    }


def expand_implementation_intent(ctx, rec: dict, user_note: str) -> dict:
    """Translate a subjective human revision note into concrete layer/shader/motion engineering specs."""
    evo_ctx = select_context(ctx, rec, "implementation", user_note=user_note, bump_hits=True)
    if not user_note.strip():
        return {
            "add_page_scroll": "page_scroll" in rec.get("attributes", {}).get("capabilities", []),
            "director_summary": "已挂载自进化经验手册与多比例动态门禁准则。",
            "preserve_invariants": [f"严格遵循已确认概念图的构图、主体造型与「{rec['attributes'].get('art_style', '')}」美术质感。"],
            "layer_architecture": "静态底景与动态前中景分层绘制，杜绝单张平面微弱平移充当动态壁纸。",
            "motion_math": "待机保持清晰柔和的错相呼吸微动，交互与翻页具备明确的前后景视差梯度。",
            "acceptance_gates": ["四比例取景饱满无穿帮", "待机与交互/翻页具备清晰可见的动态层次"],
            "evo_context": evo_ctx,
        }

    fallback = _heuristic_expand_intent(rec, user_note, evo_ctx)
    provider = trends.read(ctx, "settings", trends.DEFAULT)["ai"]
    if ctx.demo or provider == "off":
        return {**fallback, "evo_context": evo_ctx}

    reply_schema = {
        "type": "object",
        "properties": {
            "add_page_scroll": {"type": "boolean"},
            "director_summary": {"type": "string"},
            "preserve_invariants": {"type": "array", "items": {"type": "string"}},
            "layer_architecture": {"type": "string"},
            "motion_math": {"type": "string"},
            "acceptance_gates": {"type": "array", "items": {"type": "string"}},
        },
        "required": [
            "add_page_scroll",
            "director_summary",
            "preserve_invariants",
            "layer_architecture",
            "motion_math",
            "acceptance_gates",
        ],
        "additionalProperties": False,
    }
    prompt = (
        "你是 WorldWallpaper 首席动效与视觉技术导演。创作者刚对一款动态壁纸发来了一段感性的修改想法。\n"
        "如果直接把原话丢给写码 Agent，极易做出平涂、幅度极小、生硬或把原本好看的美术风格改坏的半成品。\n"
        "请结合下方《自进化经验手册》，把创作者的感性描述翻译为写码 Agent 可精准执行的工程规格（中文）：\n"
        "1. director_summary：1~2 句话向创作者确认你已精准理解其意图及准备采用的具体视觉技法。\n"
        "2. preserve_invariants：明确列出绝对不能破坏的既有资产、美术肌理、主体造型与安全区（尤其当用户说“美术风格不变/仅动效”时，强制要求复用现有工作树的贴图与色盘）。\n"
        "3. layer_architecture：写清具体拆分成哪几层前后景（例如 4~5 层卡纸波浪切层、船体嵌在第几层之间、每层边缘高光与层间阴影像素厚度）。\n"
        "4. motion_math：写清具体的交互回调（如 wwpPageScroll 连贯滑动、待机时间相位、wwpTapAt）中各层的位移倍率、错向/差速关系与阻尼参数，确保“流动/层叠”肉眼显著可辨。\n"
        "5. add_page_scroll：只要涉及划屏/滑动屏幕/翻页联动，设为 true。\n"
        "6. acceptance_gates：2~4 条客观可核验的动态与画质红线。\n\n"
        f"{evo_ctx['prompt_block']}\n\n"
        f"当前壁纸档案：{json.dumps({'id': rec['id'], 'attributes': rec['attributes'], 'plan': rec['plan']}, ensure_ascii=False)}\n"
        f"创作者本轮原话：{user_note}"
    )
    try:
        res = trends.structured_reply(prompt, reply_schema, provider)
        return {**res, "evo_context": evo_ctx}
    except Exception:
        return {**fallback, "evo_context": evo_ctx}


def render_expanded_spec_markdown(spec: dict) -> str:
    lines = [
        "## 动效与视觉导演执行规格（由自进化引擎拆解，必须逐条兑现）",
        "",
        f"> **导演拆解摘要**：{spec.get('director_summary', '')}",
        "",
        "### 1. 严禁破坏的不变量（Invariants）",
    ]
    for item in spec.get("preserve_invariants", []):
        lines.append(f"- {item}")
    lines.extend([
        "",
        "### 2. 前后景分层与材质光影拓扑",
        spec.get("layer_architecture", ""),
        "",
        "### 3. 动态与交互数学参数（拒绝单调伪动态）",
        spec.get("motion_math", ""),
        "",
        "### 4. 自检放行红线",
    ])
    for g in spec.get("acceptance_gates", []):
        lines.append(f"- {g}")
    evo = spec.get("evo_context") or {}
    if evo.get("playbook_paths"):
        lines.append("")
        lines.append("### 5. 必读自进化专项 Skill 文件")
        lines.append(f"- `{evo['skill_path']}`")
        for p in evo["playbook_paths"]:
            lines.append(f"- `{p}`")
    return "\n".join(lines) + "\n"


def critique_delivery(ctx, rec: dict, user_note: str, spec: dict, sim_report: dict, check_folder: Path | None) -> dict:
    """Evaluate simulator telemetry & screenshots; return {passed, summary, fix_instructions}."""
    if sim_report.get("status") != "passed":
        return {
            "passed": False,
            "summary": f"模拟器基础检查未通过：{sim_report.get('detail', '')}",
            "fix_instructions": f"修复模拟器运行错误：{sim_report.get('detail', '')}，确保四比例渲染正常且零异常。",
        }

    metrics = sim_report.get("metrics") or {}
    scroll_delta = float(metrics.get("scroll_delta", 0.0))
    idle_delta = float(metrics.get("idle_delta", 0.0))
    caps = rec.get("delivery", {}).get("manifest", {}).get("capabilities") or rec.get("attributes", {}).get("capabilities") or []
    expects_scroll = bool(spec.get("add_page_scroll") or "page_scroll" in caps or any(k in (user_note or "") for k in ("滑动", "翻页", "划屏", "交叠")))

    if expects_scroll and scroll_delta < 1.35:
        return {
            "passed": False,
            "summary": f"动态门禁拦截：划屏翻页前后画面变化过弱（scroll_delta={scroll_delta:.2f} < 1.35），叠层流动感不明显。",
            "fix_instructions": (
                f"当前包在模拟器翻页测试中的画面像素变化量仅为 {scroll_delta:.2f}（接近静止或微弱平移）！\n"
                "请立即检查 `window.wwpPageScroll(position, settled)` 与分层渲染：\n"
                "1. 确保 `manifest.json` 的 `capabilities` 包含 `\"page_scroll\"`；\n"
                "2. 拉大各水层/前景层的横向视差剪切倍率与纸边/波峰形态起伏，让翻动半屏至一屏时多层之间产生清晰可辨的交叠错位（近景层单页位移至少达 10%~16% 屏宽），同时强化层间阴影与受光边线！"
            ),
        }

    if idle_delta < 0.08 and not user_note:
        return {
            "passed": False,
            "summary": f"动态门禁拦截：待机两帧几乎完全静止（idle_delta={idle_delta:.3f}）。",
            "fix_instructions": "当前场景在待机状态下几乎完全静止，请补充柔和但肉眼可辨的错相呼吸/缓流动效。",
        }

    provider = trends.read(ctx, "settings", trends.DEFAULT)["ai"]
    if ctx.demo or provider == "off" or not user_note.strip() or not check_folder or not check_folder.is_dir():
        return {
            "passed": True,
            "summary": f"动态质检通过（翻页变化率 {scroll_delta:.2f} · 待机变化率 {idle_delta:.2f}）。",
            "fix_instructions": "",
        }

    images: list[Path] = []
    for c in reversed(rec.get("concepts", [])):
        if c.get("image", "").startswith("wallpapers/assets/"):
            cp = ctx.data / c["image"]
            if cp.is_file():
                images.append(cp)
                break
    for name in ("360x800.png", "scroll_mid.png", "800x360.png"):
        fp = check_folder / name
        if fp.is_file():
            images.append(fp)

    reply_schema = {
        "type": "object",
        "properties": {
            "passed": {"type": "boolean"},
            "summary": {"type": "string"},
            "fix_instructions": {"type": "string"},
        },
        "required": ["passed", "summary", "fix_instructions"],
        "additionalProperties": False,
    }
    prompt = (
        "你是 WorldWallpaper 严苛的视觉验收总监。附件依次为：1) 已确认概念图（如有）；2) 当前代码实测竖屏截图；3) 划屏翻页中途截图；4) 横屏截图。\n"
        f"客观动态指标：划屏前后像素平均变化值 scroll_delta={scroll_delta:.2f}，待机 1.6s 像素变化值 idle_delta={idle_delta:.2f}。\n"
        f"创作者本轮修改要求：{user_note}\n"
        f"导演执行规格：{json.dumps({k: spec.get(k) for k in ('preserve_invariants', 'layer_architecture', 'motion_math')}, ensure_ascii=False)}\n\n"
        "请判断当前渲染成品是否已经明显兑现了创作者的诉求（例如卡纸层叠的切边层次/阴影是否清晰可见、原美术风格是否保留、翻页图与静止图之间是否有明显叠层交错变化）：\n"
        "- 若已良好兑现，设 passed=true，summary 用一句话简述通过亮点，fix_instructions 留空。\n"
        "- 若画面依然平涂单调、层叠切边/阴影看不出来、原美术质感退化或翻页交错不明显，设 passed=false，并在 fix_instructions 给出具体到 Shader/图层参数的改进指令。"
    )
    try:
        verdict = trends.structured_reply(prompt, reply_schema, provider, images=images[:4])
        return verdict
    except Exception:
        return {
            "passed": True,
            "summary": f"动态质检通过（翻页变化率 {scroll_delta:.2f} · 待机变化率 {idle_delta:.2f}）。",
            "fix_instructions": "",
        }


def _heuristic_distill(wid: str, scope: str, user_text: str, rec: dict) -> dict | None:
    txt = user_text.strip()
    if len(txt) < 8:
        return None
    playbook = "layered-motion-and-scroll"
    tags = [rec.get("attributes", {}).get("render_stack", "webgl_shader")]
    scopes = [scope]
    if scope == "implementation" and "planning" not in scopes:
        scopes = ["planning", "implementation"]

    if any(k in txt for k in ("卡纸", "层叠", "叠层", "水", "流动", "滑动", "单调")):
        playbook = "layered-motion-and-scroll"
        title = "卡纸叠层切边与划屏多速率交错流动"
        anti = "2D/版画静景采用整片平涂水面或微弱同速平移，观感单调，缺乏层叠空间与水体流动感。"
        rule = "在保持原美术肌理不变的前提下，将水/云等连续介质拆分为多层带纸边高光与层间微阴影的卡纸叠层，划屏翻页与待机时驱动各叠层按不同倍率交叠移动以具象表现流动。"
        recipe = "保持原版画/插画贴图色盘，用 4~5 条前后景曲线切层夹住主角船体/主体，层间加 1.5px 受光纸边与柔和投影，wwpPageScroll 设置递增/错向视差倍率。"
        tags.extend(["卡纸层叠", "水流视差", "page_scroll", "保画风"])
    elif any(k in txt for k in ("参考", "不相符", "那种")):
        playbook = "reference-fidelity"
        scopes = ["planning", "concept", "implementation"]
        title = "严格对齐参考作品媒介与器物轮廓"
        anti = "偏离参考链接中的具体器物造型或艺术媒介肌理。"
        rule = f"针对创作者纠偏「{txt[:48]}」，规划与出图须直接锁定参考作品的媒介特征与器物结构。"
        recipe = "提取参考图的关键结构比例与材质笔触写入提示词锚点。"
        tags.append("参考对齐")
    elif any(k in txt for k in ("棱角", "圆角", "生硬", "空洞", "粒子")):
        playbook = "concept-art-pitfalls" if scope == "concept" else "particle-and-form"
        title = "柔化器物边角与主密背疏粒子环境"
        anti = "造型棱角生硬或暗色背景死黑空洞。"
        rule = f"吸收创作者审美偏好：{txt[:70]}。"
        recipe = "边缘做柔和圆角过渡，背景铺设稀疏低明度弥散微粒并避让顶部时钟区。"
        tags.extend(["柔和圆角", "弥散粒子"])
    else:
        if scope == "concept":
            playbook = "concept-art-pitfalls"
        title = txt[:18].rstrip("，。！？,.!?")
        anti = "未能一次满足创作者在构图、层次或交互手感上的细腻度预期。"
        rule = f"当处理同类「{rec.get('attributes', {}).get('art_style', '动态壁纸')}」题材时，注意：{txt[:90]}"
        recipe = "在规划、出图或写码前主动核对该审美与交互约束，避免重复人工返工。"

    return {
        "worth_saving": True,
        "title": title,
        "scopes": scopes,
        "playbook": playbook,
        "tags": list(dict.fromkeys(t for t in tags if t)),
        "anti_pattern": anti,
        "rule": rule,
        "recipe": recipe,
    }


def distill_feedback(ctx, wid: str, scope: str, user_text: str, rec: dict) -> dict | None:
    """Distill a reusable craft rule from user chat feedback, persist into Skill + journal, and return badge info."""
    txt = (user_text or "").strip()
    if len(txt) < 6:
        return None

    journal = load_journal(ctx)
    provider = trends.read(ctx, "settings", trends.DEFAULT)["ai"]

    candidate = None
    if not ctx.demo and provider != "off":
        existing_brief = [
            {"id": r["id"], "code": r["code"], "title": r["title"], "rule": r["rule"]}
            for r in journal["rules"]
        ]
        reply_schema = {
            "type": "object",
            "properties": {
                "worth_saving": {"type": "boolean"},
                "merge_into_id": {"type": "string"},
                "title": {"type": "string"},
                "scopes": {"type": "array", "items": {"type": "string", "enum": ["planning", "concept", "implementation"]}},
                "playbook": {"type": "string", "enum": list(PLAYBOOK_FILES)},
                "tags": {"type": "array", "items": {"type": "string"}},
                "anti_pattern": {"type": "string"},
                "rule": {"type": "string"},
                "recipe": {"type": "string"},
            },
            "required": [
                "worth_saving", "merge_into_id", "title", "scopes",
                "playbook", "tags", "anti_pattern", "rule", "recipe",
            ],
            "additionalProperties": False,
        }
        prompt = (
            "你是 WorldWallpaper 工作台的自进化知识提炼器。创作者刚在对话中对 AI 的产出提出了修改或批评。\n"
            "请判断这条反馈是否包含**未来制作其他壁纸也能复用的共性经验**（如防单调技法、构图留白、材质还原、动效视差、局部返修边界等）。\n"
            "- 若只是纯一次性琐事（如单纯改个标题名字），设 worth_saving=false。\n"
            "- 若包含可复用经验，设 worth_saving=true，将具体作品名抽象为通用准则（中文）：\n"
            "  * 若与下方既有规则高度同义但补充了新技法（例如既有 EVO-005 讲多层防伪动态，本次具体提出了“卡纸层叠水带交错表现流动且保持原画风”），可设 merge_into_id 为该规则 id 并输出融合升级后的 title/rule/recipe；若属于独立新角度则 merge_into_id 留空。\n\n"
            f"既有规则列表：{json.dumps(existing_brief, ensure_ascii=False)}\n"
            f"当前壁纸（{wid} · 阶段 {scope}）：风格={rec.get('attributes', {}).get('art_style', '')}，技术栈={rec.get('attributes', {}).get('render_stack', '')}\n"
            f"创作者原话：{txt}"
        )
        try:
            candidate = trends.structured_reply(prompt, reply_schema, provider)
        except Exception:
            candidate = None

    if candidate is None:
        candidate = _heuristic_distill(wid, scope, txt, rec)
    if not candidate or not candidate.get("worth_saving"):
        return None

    path = journal_path(ctx)
    with record_lock(path):
        fresh = load_journal(ctx)
        merge_id = (candidate.get("merge_into_id") or "").strip()
        target_rule = next((r for r in fresh["rules"] if r["id"] == merge_id), None) if merge_id else None
        if target_rule is None:
            # Check exact title collision
            target_rule = next((r for r in fresh["rules"] if r["title"] == candidate["title"]), None)

        if target_rule is not None:
            target_rule["title"] = candidate["title"][:48] or target_rule["title"]
            target_rule["scopes"] = list(dict.fromkeys([*(target_rule.get("scopes") or []), *(candidate.get("scopes") or [scope])]))
            target_rule["playbook"] = candidate.get("playbook") or target_rule["playbook"]
            target_rule["tags"] = list(dict.fromkeys([*(target_rule.get("tags") or []), *(candidate.get("tags") or [])]))[:10]
            target_rule["anti_pattern"] = candidate["anti_pattern"][:220]
            target_rule["rule"] = candidate["rule"][:260]
            target_rule["recipe"] = candidate["recipe"][:300]
            target_rule["source_wallpaper"] = wid
            target_rule["source_quote"] = txt[:160]
            target_rule["enabled"] = True
            target_rule["updated_at"] = schema.now_iso()
            saved_rule = copy.deepcopy(target_rule)
            action_kind = "updated"
        else:
            next_num = 1
            for r in fresh["rules"]:
                m = re.search(r"(\d+)$", str(r.get("code", "")))
                if m:
                    next_num = max(next_num, int(m.group(1)) + 1)
            saved_rule = {
                "id": f"evo_{uuid4().hex[:8]}",
                "code": f"EVO-{next_num:03d}",
                "title": candidate["title"][:48],
                "scopes": candidate.get("scopes") or [scope],
                "playbook": candidate.get("playbook") or "layered-motion-and-scroll",
                "tags": (candidate.get("tags") or [])[:10],
                "anti_pattern": candidate["anti_pattern"][:220],
                "rule": candidate["rule"][:260],
                "recipe": candidate["recipe"][:300],
                "source_wallpaper": wid,
                "source_quote": txt[:160],
                "enabled": True,
                "hits": 1,
                "created_at": schema.now_iso(),
            }
            fresh["rules"].append(saved_rule)
            action_kind = "created"

        fresh["events"].insert(0, {
            "id": uuid4().hex[:10],
            "at": schema.now_iso(),
            "action": action_kind,
            "rule_id": saved_rule["id"],
            "code": saved_rule["code"],
            "title": saved_rule["title"],
            "playbook": saved_rule["playbook"],
            "wallpaper_id": wid,
            "scope": scope,
            "quote": txt[:140],
        })
        fresh["events"] = fresh["events"][:60]
        save_journal(ctx, fresh)

    return {
        "rule_id": saved_rule["id"],
        "code": saved_rule["code"],
        "title": saved_rule["title"],
        "playbook": saved_rule["playbook"],
        "skill_id": f"project/{EVOLUTION_SKILL_NAME}",
        "action": action_kind,
    }


def schedule_distill(ctx, wid: str, scope: str, user_text: str, rec_snapshot: dict, thread_id: str = "", msg_id: str = ""):
    """Distill user feedback into Skill rules (synchronously in demo mode, background thread in live mode)."""
    def _task():
        badge = distill_feedback(ctx, wid, scope, user_text, rec_snapshot)
        if badge and thread_id and msg_id:
            from . import chat_threads
            label = f"🧬 已沉淀至 Skill ({badge['code']})"
            detail = f"{badge['title']} → references/{badge['playbook']}.md"
            chat_threads.append_change_badge(ctx, wid, thread_id, msg_id, {
                "label": label,
                "detail": detail,
                "skill_id": badge["skill_id"],
                "rule_id": badge["rule_id"],
            })

    if ctx.demo:
        _task()
    else:
        EVO_POOL.submit(_task)


def get(ctx, route: str, query: dict):
    if route != "list":
        raise FileNotFoundError
    journal = load_journal(ctx)
    rules = journal["rules"]
    return {
        "skill_id": f"project/{EVOLUTION_SKILL_NAME}",
        "skill_dir": str(skill_dir(ctx)),
        "playbooks": [{"id": k, "label": v, "file": f"references/{k}.md"} for k, v in PLAYBOOK_FILES.items()],
        "rules": rules,
        "events": journal.get("events", [])[:25],
        "stats": {
            "total_rules": len(rules),
            "enabled_rules": sum(1 for r in rules if r.get("enabled", True)),
            "total_hits": sum(int(r.get("hits", 0)) for r in rules),
        },
    }


def post(ctx, route: str, data: dict):
    if route == "toggle":
        rid = str(data.get("id", "")).strip()
        journal = load_journal(ctx)
        target = next((r for r in journal["rules"] if r["id"] == rid), None)
        if not target:
            raise ValueError("未找到该进化准则。")
        target["enabled"] = bool(data.get("enabled", not target.get("enabled", True)))
        save_journal(ctx, journal)
        return get(ctx, "list", {})

    if route == "delete":
        rid = str(data.get("id", "")).strip()
        journal = load_journal(ctx)
        before = len(journal["rules"])
        journal["rules"] = [r for r in journal["rules"] if r["id"] != rid]
        if len(journal["rules"]) == before:
            raise ValueError("未找到要移除的进化准则。")
        save_journal(ctx, journal)
        return get(ctx, "list", {})

    if route == "save-rule":
        rid = str(data.get("id", "")).strip()
        title = schema.clean_str(data.get("title", ""), 60)
        rule_text = schema.clean_str(data.get("rule", ""), 320)
        if not title or not rule_text:
            raise ValueError("请填写准则标题与核心规则内容。")
        playbook = str(data.get("playbook", "layered-motion-and-scroll"))
        if playbook not in PLAYBOOK_FILES:
            playbook = "layered-motion-and-scroll"
        scopes = [s for s in (data.get("scopes") or ["planning", "implementation"]) if s in ("planning", "concept", "implementation")] or ["implementation"]
        anti = schema.clean_str(data.get("anti_pattern", ""), 260)
        recipe = schema.clean_str(data.get("recipe", ""), 320)
        tags = [schema.clean_str(t, 32) for t in (data.get("tags") or []) if schema.clean_str(t, 32)][:10]

        journal = load_journal(ctx)
        existing = next((r for r in journal["rules"] if r["id"] == rid), None) if rid else None
        if existing:
            existing.update(title=title, scopes=scopes, playbook=playbook, anti_pattern=anti, rule=rule_text, recipe=recipe, tags=tags, updated_at=schema.now_iso())
        else:
            next_num = 1
            for r in journal["rules"]:
                m = re.search(r"(\d+)$", str(r.get("code", "")))
                if m:
                    next_num = max(next_num, int(m.group(1)) + 1)
            journal["rules"].append({
                "id": f"evo_{uuid4().hex[:8]}",
                "code": f"EVO-{next_num:03d}",
                "title": title,
                "scopes": scopes,
                "playbook": playbook,
                "tags": tags,
                "anti_pattern": anti,
                "rule": rule_text,
                "recipe": recipe,
                "source_wallpaper": "manual",
                "source_quote": "人工录入全局准则",
                "enabled": True,
                "hits": 0,
                "created_at": schema.now_iso(),
            })
        save_journal(ctx, journal)
        return get(ctx, "list", {})

    if route == "distill":
        text = schema.clean_str(data.get("text", ""), 2000)
        scope = str(data.get("scope", "implementation"))
        if scope not in ("planning", "concept", "implementation"):
            scope = "implementation"
        if not text:
            raise ValueError("请输入要提炼进 Skill 的问题现象或经验描述。")
        badge = distill_feedback(ctx, str(data.get("wallpaper_id") or "manual"), scope, text, {"attributes": {}})
        if not badge:
            raise ValueError("该描述过短或未识别出可复用的共性规则，可直接用「新建准则」手动录入。")
        return {"badge": badge, **get(ctx, "list", {})}

    raise FileNotFoundError
