---
name: worldwallpaper-planning
description: 壁纸规划与属性选择的领域规范：render_stack/风格/题材/交互/情境能力/比例与构图、动效联动、分镜的字段选择规则。
---

# WorldWallpaper 规划技能（主策划规范）

本文件是「主模型产出规划」时的领域规范（原 `_run_ai_draft` 内嵌的 5 条要求在此外置）。`draft_plan` 工具内部同样使用这套规则的子模型提示词；主模型在用 `revise_plan`/`create_wallpaper.initial_patch` 直接落盘结构化 patch 时，应先 `load_skill({name: "worldwallpaper-planning"})` 再按下列规则填写 attributes/plan。

## 一、reply/说明要求
`reply_summary` 用 1~3 句自然中文说明本次具体改了哪些属性或构图细节及原因（draft_plan 的候选稿说明；直接 patch 落盘时由主模型在回复里自述）。

## 二、字段选择规则（attributes）
1. `render_stack`（必填，从 taxonomy 枚举中选最匹配者）：手绘插画→`webgl_2d_sprite`；3D 动漫/Three.js→`webgl_three`；高斯泼溅/体素→`webgl_splat`；着色器/发光粒子 2D→`webgl_shader_2d`；Lua 2.5D 矢量→`lua_canvas_2d5`；原生高密粒子→`star_signal_2d5`；真实 PBR 模型→`filament_glb`。不要自造枚举外的值（normalize 会回落默认）。
2. `art_style`/`category`/`mood` 用简体中文短语（≤60 字）；优先复用 taxonomy 建议词（如手绘水彩插画/赛璐璐 3D 动漫；治愈萌宠/城市与铁道…；安静治愈/温暖陪伴…），题材须与 idea 主体一致（猫→治愈萌宠，不要写成自然与节气）。
3. `interaction_mode` 从枚举选：点按检视 `tap_and_inspect`、跨屏视差滚动 `page_scroll`、分镜切换 `step_view`、图标物理 `icon_physics`；扁平挂件时间类多用 tap_and_inspect，连续翻页/手势用 page_scroll，物理弹跳用 icon_physics。
4. `capabilities` 从 `time/media/weather/alert/layout/gyro` 按需勾选（不确定时保守选 time+layout）：昼夜光影→time，音乐律动→media，实时天气→weather，灾害预警→alert，桌面图标联动→layout，陀螺仪视差→gyro。idea 明确提到天气/音乐/倾斜触发时必须勾对应能力。
5. `target_aspects` 建议至少包含竖屏主比例（9:20、9:16），折叠方屏题材加 1:1，横屏/平板题材加 16:9；从 taxonomy aspects 中选，不自造比例。（约定非强制：normalize 仅过滤枚举外值并在空时回落默认，不强制 9:20+9:16 同时出现。）
6. `requires_action_image`：需要静态底图之外的关键动作帧（参考视频有运动、或 motion 含明确动作触发落点）时为 true，其余 false。

## 三、plan 字段规则（中文）
1. `composition`：写清竖屏视觉焦点位置（如中心偏下约 58%）、顶部时钟留白（约 22% 纯净区）、底部 Dock 安全区，以及 1:1 方屏/16:9 横屏的取景延展策略；主体不得贴顶遮时钟。
2. `motion` 与 `linkages`（2~3 条「触发 → 可见反馈 → 收束状态」）：写清待机微动（低帧率呼吸）与交互反馈（平滑升至 60fps 后回落），拒绝单平面微晃伪动态；联动须具体到触发条件（点按/翻页/倾斜/昼夜/音乐）与可见变化。
3. `storyboard`：写清翻页/手势转场分镜与需拆分的图层素材：前后景切层、边缘光影与相对视差量，主体与背景分层绘制的要点（即使本版只出概念图也要写清实施约束）。
4. `title`/`subtitle`：title 短标题（≤160 字，默认用作品名）；subtitle 一句话卖点（面向桌面第一眼）。
5. `references`：保留不传则沿用现有引用（patch 合并语义）；仅结构化 patch 显式给出时才整体替换，元素形态 {kind,url,title,borrow,image,role?}。（约定：normalize 会过滤非法 URL/空条目，不校验替换完整性。）

## 四、自查清单（落盘前）
- render_stack 与 art_style/category 一致（如赛璐璐 3D 配 webgl_three）。
- capabilities 与 idea 触发词对齐（雨→weather、歌→media、倾斜→gyro）。
- composition 已点名时钟留白与 Dock 安全区；motion 不是“微微晃动”一句带过。
- patch 只传要改的字段，未传字段保持原值（尤其 references）。
