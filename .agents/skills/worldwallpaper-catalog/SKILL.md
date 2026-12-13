---
name: worldwallpaper-catalog
description: 壁纸目录（标签与适配比例）规范：supported_aspects/aspect_note 与 style/subject/features/mood 四组标签的填写规则。
---

# WorldWallpaper 标签技能（目录规范）

本文件是「主模型产出标签/比例」时的领域规范（原 `_run_ai_tagging` 内嵌规则在此外置）。`draft_catalog` 工具内部同样使用这套规则的子模型提示词；主模型直接用 `revise_catalog` patch 落盘时，应先 `load_skill({name: "worldwallpaper-catalog"})` 再按下列规则填写 patch。

## 一、允许的 patch 键（与 `schema.normalize_catalog` 输入形态对齐）
- `aspect_note`：适配说明（字符串，≤1200 字）——写清主取景如何适配已启用比例（等比延展/安全区避让/裁切策略），不要只写“竖屏适配”。
- `supported_aspects`：比例启用列表，元素 {id, enabled, verified?}，id 只能取 `9:20`/`9:16`/`1:1`/`16:9`；verified 表示已实测通过（normalizer 会与实测结果取或，新 patch 不得伪造 verified）。
- `tags`：四组对象 {style, subject, features, mood}，每组为标签字符串数组（≤16 项、单项 ≤32 字）：
  - style：美术风格标签（如 手绘水彩插画/赛璐璐 3D 动漫），从 attributes.art_style 派生；
  - subject：题材/主体标签（如 治愈萌宠/三花猫），从 attributes.category + 主体派生；
  - features：卖点/联动标签（如 陀螺仪视差/桌面图标碰撞/昼夜光影），与 capabilities、interaction_mode 对齐；
  - mood：氛围标签（如 安静治愈/温暖陪伴），从 attributes.mood 派生。
- `archived_paths`：已归档交付路径列表（仅归档流程维护；常规 patch 不要乱填）。

不再接受 `confirmed`（定稿确认走 pipeline/confirm-catalog 的人工关卡，工具 patch 不得自证定稿）；也不再接受旧子模型字段名 `enabled_aspects/style_tags/...`——用上面的规范键。

## 二、合并语义
patch 与当前 catalog 深合并后 normalize：未传的键沿用现值；tags 按组替换（传某组则整组替换，未传组沿用）；supported_aspects 按 id 逐项合并 enabled，未传比例沿用现启用状态。

## 三、校验（工具与 confirm 前一致的底线）
- 至少一项比例 enabled（confirm-catalog 同款规则；全关时工具返回 VALIDATION_FAILED）。
- 标签至少保留一个（四组合计非空；confirm 前同款检查）。
- aspect_note 未传时沿用现说明；改比例时同步更新说明，避免“比例已改、说明未变”。

## 四、自查清单（落盘前）
- enabled 比例与 attributes.target_aspects 不矛盾（横屏题材才启用 16:9）。
- 四组标签合计非空（单组可空，与代码合计校验一致）且与 attributes/plan 一致（风格/题材/情绪不要与规划对着写）。
- aspect_note 与 enabled 比例列表一致。
