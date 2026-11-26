---
name: worldwallpaper-evolution
description: >-
  Self-evolving craft rules, anti-pattern guardrails, and motion/visual recipes distilled from
  real creator critiques in WorldWallpaper Studio. Consult alongside worldwallpaper-authoring
  and wallpaper-concept-art during planning, concept generation, and scene implementation.
---

# WorldWallpaper 自进化经验总纲（Evolution Playbook）

本 Skill 由创作工作台从历次人工纠偏中**自动提炼并持续迭代**，旨在消除「单调伪动态、脱离参考神韵、造型生硬、返修推倒重来」四类高频共性问题。

---

## 一、全局最高优先级防翻车铁律

1. **忠于参考媒介与主体原型（严禁套用万金油模板）**
   - 当用户提供了具体参考作品/视频时，**直接继承参考作品的材质媒介、色调秩序与主体器物原型**（例如参考为吉田博木版画双帆木船，严禁擅自改成通用水彩画或现代钢壳轮渡）。
   - 详见：[references/reference-fidelity.md](./references/reference-fidelity.md)。

2. **拒绝「单张底图 1px 微晃」的伪动态，用前后景切层建立空间与流动**
   - 2D 插画 / 版画 / 静景 Shader 壁纸严禁只把整张画面做 `0.001~0.003` 的微弱正弦平移充当动态壁纸。
   - 必须将核心介质（水波、云海、雾带、林木、光尘）拆分为 **4～6 层具有明确前后遮挡次序的叠层（如卡纸切层剧场 Diorama）**，通过**层间边缘高光 + 微投影 + 划屏多倍率交错视差 + 待机错相运动**让“流动感”肉眼清晰可辨。
   - 详见：[references/layered-motion-and-scroll.md](./references/layered-motion-and-scroll.md)。

3. **翻页联动因题制宜：区分「固定主体舞台」与「多层横移视差」**
   - 并非所有壁纸翻页都要让主角跟着乱跑：器物/装置类主题（如八音盒、时计）可保持**主体固定机位**，翻页时重排局部几何框/光轨；风景/航行/街景类主题则通过远景稳、中景慢、前景快的**非线性分层剪切**表现空间流动。

4. **局部返修严守「不变量锁定」（保画风、改局部）**
   - 当创作者声明「仅改背景」「仅改动效，美术风格不变」或「保留已确认主体」时，**必须复用已有工作树、既有原画贴图与配色肌理**，只重构着色器分层/顶点/物理逻辑，严禁重绘底图导致画风退化。

5. **造型柔和与背景呼吸感（防生硬棱角、防死黑空洞）**
   - 器物与角色轮廓讲究圆润倒角与柔和过渡，避免生硬低多边形折角；深色背景不可死黑一片，应铺设低对比度连续色阶与稀疏弥散微粒（主体最密最亮、背景稀疏渐暗，顶部时钟区极简低对比），且环境微粒可与桌面图标碰撞互动。
   - 详见：[references/concept-art-pitfalls.md](./references/concept-art-pitfalls.md) 与 [references/particle-and-form.md](./references/particle-and-form.md)。

---

## 二、按需查阅专项进化子手册

- [references/reference-fidelity.md](./references/reference-fidelity.md) — 参考作品媒介、器物原型与机位锁定规范
- [references/concept-art-pitfalls.md](./references/concept-art-pitfalls.md) — 概念图高频翻车点与局部改图锚定准则
- [references/layered-motion-and-scroll.md](./references/layered-motion-and-scroll.md) — 卡纸层叠/多平面剪切视差、水流/云流表现与动态幅度红线
- [references/particle-and-form.md](./references/particle-and-form.md) — 柔和造型、稀疏弥散粒子场与桌面图标联动配方

---

<!-- AUTO-EVOLUTION-RULES:START -->
## 三、近期从创作对话沉淀的进化准则

- **[EVO-001 · 参考媒介与主体器物直承]**（`planning/concept/implementation`）有明确参考作品时直接继承参考的媒介肌理、套色秩序与具体器物原型，禁止泛化为万金油画风或现代替代物。 做法：在规划与生图提示词中显式写出参考媒介（如和纸纤维纹、套色刀痕）及主角轮廓结构特征（如双桅帆面比例）。
- **[EVO-002 · 固定主体舞台与局部框线重排]**（`planning/implementation`）单体器物/装置类壁纸优先保持主体固定机位，将翻页绑定到局部取景框/光轨重排，将音乐播放绑定到核心部件旋转与粒子散逸。 做法：固定相机与盒体世界坐标，在 wwpPageScroll/wwpStepView 时更新 UI 取景框阵列目标位姿并带阻尼插值过渡。
- **[EVO-003 · 柔和圆角倒角与非空洞弥散粒子背景]**（`planning/concept/implementation`）器物轮廓采用柔和圆角过渡；暗场背景用主密背疏的同源稀疏弥散微粒雾带铺陈空间（顶部时钟区极简低对比），并让环境粒子与桌面图标柔和碰撞。 做法：主体粒子高密高亮，中下部铺 2 层错开的低明度微粒雾带；开启 layout 时粒子绕流桌面图标外沿，进入隐藏桌面态自动解除图标碰撞。
- **[EVO-004 · 局部返修严格锁定已确认主体与美术风格]**（`concept/implementation`）二次返修必须复用上一版定稿图或已交付工作树中的原画贴图、色盘与主体结构，仅对用户指定的动效层或背景层做增量重构。 做法：代码返修时直接继承既有 worktree 的 tools/<id>_src 纹理资产，只升级 Shader/分层渲染与交互逻辑，严禁退化为纯程序色块。
- **[EVO-005 · 先用概念图确认保留原画风的卡纸叠层视差]**（`planning/implementation/concept`）水面等连续介质的动效显得单调时，保留原画的配色、纹理和主体构图，仅在动效层引入卡纸切层般的前后遮挡与差速滑移。先用概念图确认叠层关系及滑屏前后的变化，再实现动效。 做法：沿用定稿素材，把水面拆成几条保留原有纹理的带状层。先画出滑屏前、滑动中和滑动后三个状态，展示各层如何错位掠过，以及哪里被遮住、哪里重新露出。概念图确认后，将各层不同幅度的位移绑定到滑屏进度，检查层间交叠是否持续变化，流动感是否清晰。
<!-- AUTO-EVOLUTION-RULES:END -->
