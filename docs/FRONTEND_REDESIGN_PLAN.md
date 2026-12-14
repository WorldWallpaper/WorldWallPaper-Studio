# 前端界面重构方案（第二版 · 定版稿）

> 范围：`tools/workbench-web/`（React 19 + Vite + Tailwind + Radix）。后端 `tools/workbench/`、`tools/wwp_preview.py` 接口不变，本方案全部为前端改造。
> 状态：第二版定版稿，未落地（第一版审核 approved=false，10 条 blockers 已逐条定版，
> 见各节标注 [B1]-[B10]，与 §13 对照表）。落地顺序见 §9，每步带新增断言文件
> 与确切命令；每步验收未通过不得进入下一步（§9 步间门禁）。

---

## 0. 调研依据与取证说明

本节列出方案的规范依据。取证方式：2026-12-14 抓取官方规范页正文。
产品帮助页（OpenAI Help Center、Claude Help Center、Linear Docs、Raycast Docs）
经抓取未返回侧边栏/折叠等正文（404 或连接中断），**本方案不引用未经核实的
产品页细节**；涉及 ChatGPT / Claude 的描述仅限其公开通行的交互事实，
且每条都落实为下方可核实的规范或本仓库源码行号。

| # | 依据 | 来源 | 对本方案的决定性影响 |
|---|---|---|---|
| D1 | Radix Popover：`Portal` 挂载到 body；`Content` 支持 `side/align/sideOffset/avoidCollisions/collisionPadding/sticky`；`--radix-popover-content-available-height` 等 CSS 变量约束尺寸；`onOpenAutoFocus/onCloseAutoFocus/onEscapeKeyDown/onPointerDownOutside` 接管焦点与关闭；esc 关闭并把焦点移回 Trigger；`onOpenAutoFocus`/`onEscapeKeyDown`/`onInteractOutside` 均可 `event.preventDefault()` 阻止（[B2] 已核对官方页原文）；`modal` 默认 false 时无焦点陷阱 | https://www.radix-ui.com/primitives/docs/components/popover | 痛点六浮层、痛点三历史下拉、痛点四设置 Popover 的实现基座；禁止自研 portal/定位/碰撞逻辑 |
| D2 | WAI-ARIA APG Combobox 模式：焦点始终留在 combobox 上，弹出层为 listbox；`aria-expanded`、`aria-controls`、`aria-activedescendant`、`aria-selected`；↑↓ 移项（可绕回）、Enter 接受建议、Esc 关闭、Home/End 可选支持；弹出层与触发按钮不进 Tab 顺序 | https://www.w3.org/WAI/ARIA/apg/patterns/combobox/ | 痛点六的键盘模型（§7）：不把 DOM 焦点移入浮层，无第二套搜索输入框 |
| D3 | WAI-ARIA APG Listbox 模式：↓/↑ 移动、Home/End 在选项数 >5 时强烈推荐支持；**listbox 不是交互元素（按钮/链接/复选框）的无障碍容器**，选项内嵌交互元素应使用 Grid 模式；但 APG combobox 示例对「含单个按钮的 option」给出可接受形态。定版见 §3.6（[B3]） | https://www.w3.org/WAI/ARIA/apg/patterns/listbox/ | @ 面板行统一为单主动作按钮行；次动作走行内 `<button>`（tabIndex=-1，读屏不进 Tab 序，仅作指针/触屏补充，键盘走 Alt+Enter） |
| D4 | cmdk（Vercel 开源命令菜单，ChatGPT/Claude 类产品同源交互）：`Command.Input/List/Item/Group/Empty` 组合式 API，自动过滤排序、方向键选择、滚动跟随、ARIA combobox 语义 | https://github.com/pacocoursey/cmdk | 痛点六第二候选实现（备选，不默认引入，见 §8 决策表） |

D2/D3 的关键结论：**"选项内嵌多个交互按钮 + listbox role" 是无障碍反模式**。
现状 @ 面板每行含「继续制作 / 用作参考」双按钮（ChatView.tsx:2589-2591），
顺带在痛点六一并修正为单主动作行（次动作降级，见 §3.6 定版）。

> 取证补记：官方帮助页（ChatGPT/Claude/Linear/Raycast）2025-2026 年文档经
> WebFetch 与直抓多次返回 404/连接中断，未取得正文；本稿不引用未经核实的产品页细节，
> 侧边栏折叠键位（Ctrl+.）、命令面板键盘模型等通行事实仅以 D1-D4 支撑。

---

## 1. 现状盘点（源码事实）

### 1.1 全局布局（App.tsx）

- 左侧栏固定 `md:w-60`（240px），无任何折叠状态；
  主区靠 `md:pl-60` 让位（App.tsx:88,129）。
- 侧栏含品牌行、4 个一级导航（对话创作 / 在研壁纸库 / 灵感与热点 / 成品壁纸库）、
  底部状态点 + 主题切换。技能页 #skills 已是深链兼容（App.tsx:125 注）。
- 顶部 sticky header（h-14）含面包屑与两个动作按钮（独立模拟器、刷新）。
- 路由为 hash 路由：`lib/router.ts` 的 `parseHash/buildHash`，段落
  `chat/pipeline/trends/catalog/skills`，旧深链 `#pipeline/<id>` 重定向到 chat。
- 移动端（<768px）侧栏变横向顶栏（App.tsx:87-88,96）。

### 1.2 对话创作页（ChatView.tsx，2648 行）

内部三段：左会话栏 `lg:w-64`（256px）、中时间线、底输入区。
顶部作品条 + 可展开预览（`:1883-1915` 一带）之上。关键事实：

- 工作区框 `data-workspace-tree`（`:1722-1734`）：纯展示
  `workspace.label / workspace_id` 与三个计数，只读、无任何交互。
- 会话列表（`:1736-1830` 一带）与在研壁纸列表（`:1832-1852` 一带）在
  同一 aside 内：切换会话走 `switchConversation`（恢复草稿/outbox/绑定作品，
  `:1626-1646`），点在研作品走 `changeActiveWid + loadView + rememberWork`。
- 会话行内含置顶/改名/归档/删除四个小按钮，后端分别为
  `pipeline/conversation-pin|rename|archive|delete`，均已实现。
- 常驻参数栏（`:2391-2426` 一带）：只读的画幅/风格文本 + 开发者模式复选框
  （`devMode` 仅控制 steps 区是否展开，`:167,2018,2396`）+
  「@作品」「/命令」两个文字按钮。
- 输入区（`:2463-2647` 一带）：
  - `@`/`/` 面板是**内嵌展开的 div**（`atOpen/slashOpen`，`:2544,2575`），
    位于 form 内部输入框**下方**，展开即把上方消息区顶上去；
  - 面板各带一枚独立搜索 `<Input autoFocus>`（`:2550,2576`），
    焦点离开 textarea，关闭时靠 `closePanels` 手动回焦（`:488-496`）；
  - 键盘：↑↓ 环绕移项（`panelArrow`，`:1205-1213`，除零有防护），
    Enter 确认，Esc 关闭，Tab==Enter（`panelSearchKey`，`:1701-1718`）；
    textarea 侧 `onComposerKeyDown`（`:1666-1700`）处理历史召回与发送；
  - 高亮项**无 scrollIntoView**：列表容器 `max-h-72/80 overflow-y-auto`
    （`:2554,2578`），↑↓ 移项时容器不跟随——这正是痛点六所指的
    「内容要可滚动跟随选中项」缺失点；
  - 「手动打开 / 面板」按钮在输入框下方脚注行（`:2538`），
    点击只翻转 `slashOpen`，此时 textarea 内容通常没有 `/` 前缀；
    选技能走 `chooseSlash` 技能分支（`:1181-1188`），把 skill id 入
    `skillRefs` 并 `closePanels(true)` 回焦，但草稿里残留的 `/` 不会被清掉——
    已知不一致，痛点五方案在工具条「/」按钮定版中修复（§3.5）。
- 触发检测 `detectTrigger`（`:498-516`）**不看光标**：`text.slice(0,60)` 上
    正则 `/(^|\s)@([^\s@]*)$/`（`:501-502`）——@ 必须在整段前 60 字内且
    到文本末尾；`/` 须整段以 `/` 开头且无换行（`:506-507`）；onChange 传整段 value
    （`:2498`）。IME 组合期间不触发（`:499`，`:1667` 双守卫）。光标不在文末时
    面板不打开或查询词错误——这是痛点六的根因，§3.6 定版改光标模型。[B1]
  - 「@作品」按钮（`:2400-2411`）：`writeDraft(draft + "@")` **追加到文末**，
    再 `setSelectionRange(len,len)` 置光标到末尾——非光标插入。
    「/命令」按钮（`:2418-2423`）：`writeDraft("/")` **整稿覆盖为 "/"**，
    已写入的草稿被销毁（无确认、无留存）。两行为迁移规则见 §3.5。[B1]
- 状态：
  - 服务端状态在 react-query（`lib/query.ts`：`conversations/conversation/
    pipelineList/skillsList/workspace/session/detail` 等 key）；
  - 客户端状态在 zustand：`lib/stores/chat.ts`（仅 draft/localTurns
    + localStorage 恢复）、`lib/stores/ui.ts`（dark/toastMsg/prefill）；
  - 会话选中（convId/activeWid 等）为 ChatView 组件局部状态
    （`chat.ts:8-10` 注释明示这是有意设计，禁止跨作品污染）；
  - `heroOnly`（`:1431-1433`）已实现"无作品、无会话时隐藏左栏"，
    本方案的左上角入口须兼容它（见痛点三）。

### 1.3 后端接口约束（不改后端）

前端读取接口（`lib/query.ts` / `lib/client.ts`）：

| 接口 | 前端用途 | 本方案影响 |
|---|---|---|
| `GET pipeline/workspace` | 工作区数据（label/workspace_id） | 痛点二删框后**查询保留**（§3.2 保留清单）：`useWorkspaceQuery` 与 `workspaceRef` 不动（发消息/建对话/bind 三链路仍携带 workspace_id 的回填值）；注：空 workspace_id 后端回落当前工作区（pipeline.py:93-95），删查询不会 409，验证口径见 §3.2 [B7] |
| `GET pipeline/conversations` | 会话列表 | 痛点三直接复用，无新增请求 |
| `GET pipeline/list` | 在研/成品壁纸列表 | 痛点三直接复用（同一 query key） |
| `GET pipeline/detail?id=` | 作品详情（live 轮询 1600ms） | 不变 |
| `POST pipeline/conversation-{create,pin,rename,archive,delete,bind}` | 会话操作 | 痛点三下拉内原样复用 |
| `GET skills/list`、`POST pipeline/{approve-plan,generate-concept,run-check,compact,reopen-stage}` 等 | `/` 命令的技能与动作 | 痛点六原样复用，仅改触发与呈现层 |

注：`workspace_id` 仍被发消息路径使用（conversation-create/bind 等多处携带），
删除展示框**不触碰**这条数据流（见痛点二「保留」清单）。后端 `_validate_workspace_id`
在值为空时回落 `current_workspace`（pipeline.py:90-97），仅非空且不一致才 409
（pipeline.py:94-96）；故验收断言口径改为「workspace 查询为空时建对话成功并回填」，
见 §3.2。[B7]

### 1.4 依赖现状

`tools/package.json` 已含 `@radix-ui/react-dialog/collapsible/select/...`
（版本 `^1.1.x`），`overlays.tsx` 已封装 Dialog/Collapsible。
**未含**（实测 `grep -E "react-popover|react-dropdown" tools/package.json`
零命中，仅 `react-dialog ^1.1.6`）：按 §8 决策**新增两包**——
`@radix-ui/react-popover`（浮层基座，痛点三/四/六）与
`@radix-ui/react-dropdown-menu`（痛点三 ⋯ 二级菜单基座，§3.3）；
cmdk 不引入。两包与 react-dialog 同栈，版本对齐 `^1.1.x`。`[B5'']`
（决策见 §8，依赖申报见 §5。）

---

## 2. 信息架构（桌面三区）

```
┌────────┬──────────────────────────────────────────────┬─────────────────┐
│ 左导航轨 │ 主对话区                                     │ 按需面板         │
│ 240/64px │ （消息时间线 + 底部输入区，弹性占满）          │ 280-384px       │
│        │                                              │ 仅作品预览展开时 │
└────────┴──────────────────────────────────────────────┴─────────────────┘
```

### 2.1 左导航轨（全局，App.tsx）

- 展开态 **240px**（现状值不变）；折叠态 **64px** 纯图标轨（痛点一）。
- 折叠态保留：品牌字标 `W`、4 个一级导航图标、底部主题按钮；
  隐藏全部文字标签与说明小字。
- 切换入口：导航轨底部、`header` 左侧（§3.1），以及快捷键
  `Ctrl+.`（Windows/Linux）/ `⌘+.`（macOS）——与 ChatGPT 等产品的通行折叠键。
- 折叠状态持久化到 `localStorage` key **`wwp-nav-collapsed`**（唯一键名，§4.2）。
- **移动端守卫**：`<768px` 时 Ctrl+. /⌘+. **禁用的**（不写状态、不加折叠类）；
  横向顶栏（App.tsx:87-96）与桌面侧栏共用同一 `aside`，折叠类若误加会污染顶栏。
  桌面写入的 `navCollapsed=true` 在移动端不渲染生效，切回 ≥768px 恢复。 §4.2。[B6]

### 2.2 主对话区（ChatView 主体）

- **不再常驻左会话栏。** 原 `lg:w-64` aside（会话列表+在研壁纸+轮次跳转三张卡）
  整体取消常驻。
- 会话切换入口收至页顶左上角小图标按钮（⧉），点击下拉浮层（痛点三）。
- 中部时间线与底部输入区结构不变；作品信息条、阶段带、预览展开保留原位
  （预览展开时仍在主区内以卡片形式出现，不进右栏，避免嵌套滚动）。
- 右侧「按需面板」位：本方案**不新建常驻右栏**。作品预览
  （`PipelineDetailView` 内嵌，现状 `max-h-[50vh]`，`:1912-1915` 一带）
  继续作为主区内的展开卡片；面板容器仅预留 `aside` 插槽与宽度 token，
  供后续（技能详情等）使用，不预留空列占位。
- **轮次跳转定版 [B9]**：原 `lg:w-64` aside 内的「轮次跳转」卡
  （`:1853-1869`，`jumpToTurn:1371-1374`）**删除，不迁移**。
  其导航职责由在 §3.6/§7.5 定版的「textarea 侧 Ctrl+End 等价链」
  承担：`onComposerKeyDown` 新增 Ctrl+End 分支（与时间线 div
  `onKeyDown:1941-1949` 同逻辑）。评审指出的事实缺口成立——
  时间线 div 虽有 `tabIndex={0}`（`:1951`），但正常打字焦点在
  textarea，事件不冒泡到兄弟 div，原 Ctrl+End 在打字状态不可达；
  定版后双入口（时间线焦点 / textarea 焦点）均可回底，
  并保留「回到底部」浮钮（`:2122-2123`）作指针路径。

### 2.3 按需面板（痛点三/四/六的浮层统一归属）

三类浮层全部走 Radix Popover + Portal，统一分层与尺寸（§2.4）：

1. 历史下拉（左上角图标唤出）：会话 + 在研壁纸双区列表（痛点三）。
2. 参数设置 Popover（输入区工具条按钮唤出）：画幅/风格只读行 +
   开发者模式开关等收纳项（痛点四）。
3. 命令浮层（`@`/`/` 触发，输入框正上方）：技能+动作 / 作品引用（痛点六）。

### 2.4 尺寸令牌（全局 CSS 变量，新增于 globals.css）

| token | 值 | 用途 |
|---|---|---|
| `--nav-w` | 240px | 左导航轨展开宽（现状值，改由变量驱动） |
| `--nav-w-collapsed` | 64px | 折叠图标轨宽（仅图标+左边距） |
| `--pop-max-h` | min(24rem, 60dvh) | 所有浮层最大高度（384px 与视口 60% 取小） |
| `--pop-w` | 336px | 历史下拉宽（会话标题可读） |
| `--cmd-w` | 宽公式唯一一条（见 §3.6）：`width: var(--radix-popper-anchor-width)`，桌面即父容器行宽，`<768px` 时上限 `calc(100vw - 16px)` | 命令浮层宽；变量名以已装 react-popper 实测为准（`tools/node_modules/@radix-ui/react-popper/dist/index.js:199` 的 `--radix-popper-anchor-width`），`--radix-popover-trigger-width` 在仓库无命中、禁止照抄 [R-2] |
| `--pop-z` | **40** | 一切 Portal 浮层层级：命令浮层 / 历史下拉 / 参数 Popover / **DropdownMenu Content** 同值（[建议3]）[B10] |

z 令牌引用与层级定版 [B10]：本项目层级现状为侧栏 `z-20`（App.tsx:88）、
header `z-10`（App.tsx:130）、toast 与 Dialog 均为 `z-50`
（App.tsx:172、overlays.tsx:29-32）。浮层统一取 **`z-[var(--pop-z)]`**
（Tailwind 任意值引用，值 40），确保 Dialog/toast 压在浮层之上。
CSS 变量本身不会被普通工具类自动引用，落地类名写死
`z-[var(--pop-z)]`，禁止直接写 `z-60`。

## 3. 六条痛点逐条方案

每条格式：用户诉求 → 方案 → 改良/质疑（如有）→ 验证方法。
「验证」指落地后如何证明达到预期，均为可执行检查。

### 痛点一：左侧导航可收缩，收缩后只留图标宽度

**方案**

- `App.tsx` 新增 `navCollapsed` 状态（zustand `ui.ts`，见 §4），
  `aside` 宽度在 `md:w-60` 与 `md:w-16` 间切换；
  主区 `md:pl-60` 改为由同一变量驱动的 `style={{ paddingLeft }}` 或
  CSS 变量（`--nav-w` 当前值），杜绝两处写死不一致。
- 折叠态渲染：每项只留图标（`h-4 w-4` 不变），`aria-label`/`title`
  挂原标签，选中项保留 `bg-sidebar-accent` 高亮 + 左侧 2px 指示条；
  底部状态点与主题按钮以图标保留，主题按钮 `title` 不变。
- 品牌行折叠态仅留 `W` 字标方块（28px），字标文字隐藏。
- 移动端（<768px）现有横向顶栏行为不变，折叠按钮不渲染、快捷键禁用
  （移动端无"收缩"概念，用汉堡展开下拉即现有横排导航）。[B6]
- 切换动效：宽度过渡 `transition-[width] 180ms ease-out`，
  且 `prefers-reduced-motion` 时由 globals.css 既有规则
  （globals.css:75-82）自动失效，无需额外处理。

**质疑/改良**：用户原话「不完全消失」——完全采纳，不做"滑出抽屉"式隐藏。
额外要求：折叠键必须有键盘入口（Ctrl+.），否则折叠后鼠标用户每次要找按钮，
键盘用户则完全失去切换路径。

**验证**

1. 桌面宽 ≥1024px 点击折叠按钮：侧栏宽 64px，主区无横向溢出，
   `document.scrollingElement.scrollWidth === innerWidth`；
2. 刷新页面：折叠态保持（localStorage 生效）；
3. 新增断言 `NAV-1..NAV-3`（`test_frontend_redesign.cjs`，见 §9）：
   折叠后 4 个导航项 `textContent` 为空且 `aria-label` 非空；
   320px 宽横排导航仍可横滑；`<768px` 按 Ctrl+. 后 aside 无折叠类、
   localStorage `wwp-nav-collapsed` 未被写。

### 痛点二：删除「工作区 · {label}」框

**方案**：删除 ChatView.tsx:1722-1734 的整个 `data-workspace-tree` 卡片
（标题、workspace_id、计数三行）。

**保留**（易误删项，逐项确认）：

- `useWorkspaceQuery()` 调用与 `workspaceRef`（`:112,181,212`）保留：
  发消息、建对话、bind 作品三条链路仍携带 `workspace_id`
  （`:442,527,857`），删展示框不等于删数据流；
- `queryKeys.workspace` 与 `pipeline/workspace` 接口不动；
- 对话新建时的 `res.workspace` 回填缓存逻辑（`:448-450`）不动。

**理由记录**：该框是纯信息展示（label+id+计数），无交互、无决策价值；
计数信息在痛点三下拉里以列表长度自然呈现。用户不理解它存在——按
「无交互、无信息增量即删」处理，不迁移、不改名。

**验证**

1. 页面文本搜索「工作区 ·」零命中，`data-workspace-tree` 零节点；
2. **验证口径更正 [B7]**：后端空 workspace_id 回落当前工作区
   （pipeline.py:93-95），删 `useWorkspaceQuery` 也不会 409，
   故抓包断言「workspace_id 仍携带」证伪不了误删，不作门禁。
   改为断言 `WS-1`（`test_frontend_redesign.cjs`）：拦截
   `pipeline/workspace` 使其返回 404/空时，新建对话成功、
   `res.workspace` 仍回填 `workspaceRef`（ChatView.tsx:448-451）、
   bind 后续发送仍携带由 create 回填的 workspace_id（抓
   `conversation-bind` 请求体断言 workspace_id 非空且等于回填值）；
   即「查询为空时 create 回填链路完整」——此断言可区分误删查询：
   若整删 `useWorkspaceQuery` 且回填被删，bind 将发空 id 而挂
   （仅断「建对话成功」则删光查询靠后端回落也能绿，无区分度）[建议1]；
3. `tools/test_workbench_browser.cjs` 与 `tools` 后端测试全绿。

### 痛点三：历史对话与在研壁纸改为左上角小图标下拉

**方案**

- 入口：对话页（section=chat）主区左上角，与现有作品信息条同行、
  其左侧放一枚 `History` 图标按钮（28×28px，`aria-haspopup="dialog"`、
  `aria-expanded`、`aria-label="历史对话与在研壁纸"`）。
  折叠导航轨时该按钮始终可见，因为它在主区内、不在导航轨上。
- 点击 → Radix Popover 下拉（side=bottom, align=start，`modal={false}`）：
  - 宽度 `min(336px, calc(100vw - 16px))`，最大高 `--pop-max-h`；
  - 内容两区：上「对话」列表（标题/置顶徽标/更新时间/「等你拍板」徽标，
    行内小操作收进 `⋯` 二级菜单，层级定版见下）；
    下「在研壁纸」列表（最近 8 件，点选恢复现场，逻辑同现状 `:1838-1850`）；
  - 底部「新建对话」按钮（原 aside 的新建按钮移入此处，位置不变语义）；
  - **归档过滤定版 [B5]**：现有 `includeArchived` 过滤的是壁纸
    `stage==="archived"`（ChatView.tsx:1139，复选框在 @面板 `:2549`），
    会话列表渲染全部 `conversations` 不按 `archived` 过滤（`:1746`，
    仅工作区计数处过滤，`:1729`）。会话归档过滤**需新状态/新过滤逻辑**，
    不能「沿用」。定版新增 `histShowArchived`（组件局部状态，默认 false），
    过滤条件 `histShowArchived || !c.archived`（`archived` 字段已在
    类型定义 `ConversationSummary.archived`，client.ts:126），
    区头复选框与之绑定，与 @面板的 `includeArchived`（壁纸）互不干扰。
- 空状态：无会话且无在研时只显示「新建对话」引导（兼顾 heroOnly）。

**⋯ 二级菜单层级定版 [B5] + 嵌套与 DOM 顺序定版 [B5']**：

- **基座定版**：用 **`@radix-ui/react-dropdown-menu`**（Menu 原语），
  非 Popover。Popover 嵌 Popover 时外层 Content 的
  `onInteractOutside` 会把内层 Portal 点击判为外部交互而关外层——
  DropdownMenu 的菜单模型（方向键、类型查找、Escape 逐层）
  正是行内动作的通行语义，且其 Portal 与外层 Popover 的
  DismissableLayer 栈天然分层（内层在上）。基座不再二选一。
- **嵌套豁免定版 `[B5'']`**：外层历史下拉 Popover 挂
  `onInteractOutside={(e)=>{ const t = e.target as HTMLElement;
  if (t.closest('[role="menu"]')) e.preventDefault(); }}`——
  **只豁免内层菜单容器本身**（`role="menu"`，DropdownMenu Content
  的固有语义）。删除旧版 `[data-state]` 条件：该属性为 Radix
  trigger/content/checkbox 等多处通用值，匹配过宽会把任意
  带 data-state 的页面点击都判为「不关外层」，豁免失去边界。
  内层菜单开关由其自身 DismissableLayer 管理；
  落地断言 `HIST-5`：菜单打开时点击菜单项，外层下拉不关。
- 现状四操作用 `window.prompt/confirm`（改名 `:1777`、归档 `:1791`、
  删除 `:1806`）。定版：**四操作全部改 Radix inline 确认/输入**
  （菜单内 inline 表单，不用 window.*）：改名→菜单内文本框+确认；
  归档/删除→菜单内二次确认行；置顶为即时开关（现状即时，保留）。
- **inline 输入焦点定版 `[R-5]`**：DropdownMenu 项默认选中即关菜单
  并回焦 trigger；菜单内文本输入会被 Menu 的 typeahead/方向键模型
  拦截。故改名/确认项**必须** `onSelect={(e)=>e.preventDefault()}`
  阻止关菜单，输入框（`data-menu-input`）留在菜单 Portal 内
  并自动获焦；方向键在输入框内为文本光标移动（不走 Menu 导航，
  输入框 `onKeyDown` 拦截 ↑↓ 并转发至菜单项移动）；
  Enter 提交改名并回 ⋯ 按钮；Esc 按 §7.4 逐层退（输入框 Esc →
  取消编辑回菜单首项 → 再 Esc 关菜单回 ⋯）。
- **层级定版 `[建议3]`**：DropdownMenu Content 与参数 Popover
  同挂 `className` 含 `z-[var(--pop-z)]`（§2.4 令牌），与外层
  Popover 同值、后挂载居上；参数 Popover 同此 z，禁止裸 z-60。
- 焦点链：⋯ 按钮 → 菜单首项 → 操作完成/取消 → 焦点回 ⋯ 按钮；
  Esc 关菜单回 ⋯，再 Esc 关历史下拉回入口按钮（逐层）。

**历史下拉内 DOM 顺序定版 [B5']**（roving tabindex 不改 DOM 序，
Tab 流向由 DOM 序决定，**只保留下述一套** `[B1']`）：

1. 搜索框 Input（打开时获焦，DOM 第 1）
2. 会话行按钮（roving 当前行 `tabIndex=0`，其余 `-1`）
3. 在研作品行按钮（同组 roving，↓/↑ 环绕衔接会话行）
4. ⋯ 按钮（行内 `tabIndex=-1`，不进 Tab 序；行获焦时 `Menu`/`Shift+F10`/`Alt+↓` 呼出，见 §7.4）
5. 归档复选框 `histShowArchived`（**进 Tab 序**，位于行组之后、新建之前）
6. 新建对话按钮（DOM 末尾）

此为唯一 DOM 序。**删除旧版「复选框置于搜索框同行右侧 + tabIndex=-1
+ Ctrl+A 替代」**——Ctrl+A 在搜索框内是原生全选语义，劫持为切换
归档无从发现，且与 §7.4 表无对应行，属不可执行规格；复选框进
Tab 序后键盘路径为 Tab 自然到达（§7.4），无须发明断路键。`[B1']`
**质疑/改良（两处）**

1. **入口位置从"左上角"收敛为"主区左上角"**：全局左上角是导航轨的
   品牌行（App.tsx:89-95），把会话图标塞进品牌行会与全局导航混层级；
   且导航折叠后品牌行只剩 28px 字标，图标无处可放。主区左上角
   （与作品条同行）才是"当前对话页"的语境位置。
2. **heroOnly 时入口落点定版 `[建议2]`**：全新建用户（无作品无会话）
   时 aside 现状整体隐藏（`:1431-1433`），hero 分支（`:1873-1877`）
   无作品条。定版：入口按钮落在 **hero 标题行左侧**
   （与「新建对话」h1 同行、左对齐于 max-w 容器左沿），不另起一行、
   不与居中 hero 输入区撞位；下拉内只有「新建对话」一项引导文案，
   避免用户找不到历史恢复路径。

**交互细节（键盘定版 [B4]，细则见 §7.4）**

- 打开焦点：落到搜索框（下拉顶部一枚过滤输入，过滤会话标题/作品标题）；
- 列表内焦点模型：**roving tabindex 于行 `<button>`**（非
  aria-activedescendant——行含徽标与 ⋯ 按钮，真实焦点利于读屏播报行内容）：
  搜索框 ↓ / Tab → 首行（当前会话行或首行）获真实焦点 `tabIndex=0`，
  其余行 `tabIndex=-1`；↑↓ 在行间移动（真实焦点转移），
  行高亮 = 焦点行（不再有独立的虚高亮索引）。
  **⋯ 呼出键**：行获焦时按 `Menu` 键 / `Shift+F10` / `Alt+↓`
  打开该行 ⋯ 菜单（⋯ 按钮本身 `tabIndex=-1`，不进 Tab 序）。
- 打开路径定版：点击入口（焦点在搜索框）→ ↓ 进首行 → ↑↓ 移行 →
  Enter 选中并关下拉、焦点回入口按钮 → Esc 关下拉、焦点回入口按钮。
- 窄窗（<640px）下拉宽 `calc(100vw - 16px)`，贴边距 8px。

**验证**

1. 打开下拉：会话行、徽标、在研行与改造前 aside 内容一一对应；
2. 点会话：草稿恢复、outbox 气泡恢复、作品绑定与现状一致
   （对照 `switchConversation:1626-1646` 行为回归）；
3. 点在研作品：`changeActiveWid/loadView` 生效，作品条更新；
4. 折叠导航轨后入口仍可见且可点；
5. 浏览器测试断言 `HIST-0..HIST-5`（`test_frontend_redesign.cjs`）：
   下拉打开时 aside 节点不存在；键盘路径（↓/Tab 进首行→Enter）选中会话；
   ⋯ 菜单打开时改名 inline 表单出现且无 window.prompt 调用
   （断言无原生对话框挂起）；inline 输入框键盘可打字、Enter 提交、
   Esc 逐层退（`HIST-3` 补键盘三断言，`[R-5]`）；
   菜单打开时点菜单项外层下拉不关（`HIST-5`，豁免见 §3.3）；
   归档过滤复选框切换只影响会话区、不影响 @面板壁纸区。
### 痛点四：删除对话框上方「常驻参数」栏

**方案**：删除 ChatView.tsx:2391-2426 一带整条（只读画幅/风格文本、
开发者模式复选框、「@作品」「/命令」文字按钮）。其中三类内容分开安置：

| 原内容 | 去向 | 理由 |
|---|---|---|
| 画幅、风格只读文本 | 输入区工具条「参数」按钮的 Popover 只读行（展示当前作品 `target_aspects/art_style`） | 信息只在有作品时有意义（现状无作品时显示默认文案 "9:20 / 9:16 / 1:1"、"待定"，是噪音）；有作品时它的位置在作品条（`view.record.plan.title` 一行，`:1883-1895`）已可承载，此处做只读详情即可 |
| 开发者模式复选框 | 同上 Popover 内的开关（`devMode` 状态不变） | 低频开关，不配常驻一行；其作用（steps 展开，`:2018`）不变 |
| 「@作品」「/命令」按钮 | 输入区工具条图标按钮（`@`/`/` 纯图标，见痛点五） | 触屏无键盘时唯一的面板入口，不能随常驻栏一起删掉 |

**质疑**：用户说「删掉」——删除的是"常驻栏"这个形态，不是其中的功能。
若连 devMode 开关与 @// 按钮一并删，触屏用户失去引用作品与开发调试的
唯一入口（痛点五已指出无键盘场景）。故改为收纳，不真删。

**验证**

1. 输入区上方不再渲染常驻栏 DOM；
2. 参数 Popover 内：无作品时显示「暂无作品参数」，
   有作品时画幅/风格与作品条一致；开关 devMode 后 steps 展开行为不变；
3. 触屏模拟（coarse pointer）：@// 图标按钮可唤出浮层（痛点六）；
   断言 `PAR-1`：常驻栏 DOM 不存在，参数 Popover 内 devMode 开关与
   只读行存在（`test_frontend_redesign.cjs`，coarse 档）。

### 痛点五：删除「手动打开 / 面板」按钮

**现状核对（本稿首版的事实错误，此处更正 [B1]）**

- 「@作品」按钮（`:2400-2411`）：`writeDraft(draft + "@")` **追加到
  草稿末尾**，`setSelectionRange(len,len)` 置光标于末尾。不是光标插入。
- 「/命令」按钮（`:2418-2423`）：`writeDraft("/")` **整稿覆盖**，
  已有草稿被无声销毁。这是首版漏交代的兼容 release 点。
- 「手动打开 / 面板」按钮（`:2538`）：仅翻转 `slashOpen`，与光标无关。

**定版方案**

1. **删 `:2538` 按钮**（用户诉求，采纳）。可达性由常驻参数栏迁移到
   工具条的 `@`/`/` 纯图标按钮承担（§3.4 去向表），删除的仅是它那个
   与光标语义脱节的字面入口。
2. **插入点规则定版——一律光标插入，禁止文末追加与整稿覆盖** `[B1]`：
   - `@` 按钮：解析要求 `@` 前为行首或空白（与旧正则
     `/(^|\s)@/）`（ChatView.tsx:501）对齐，§3.5 解析定版）。
     插入点规则与之对齐——**仅当光标前一字符为行首/空白时插入**；
     否则拒绝插入并给弱提示（复用现有 `weakHint` 状态，
     ChatView.tsx:129、渲染 `:2292-2293`），草稿与光标不动。
     插后光标置于 `@` 之后；有选区时以选区起点为插入点、替换选区，
     且选区起点前字符同样须为行首/空白，否则整单拒绝。[B1'']
   - `/` 按钮：查询词是**空串**——仅当**光标所在行行首至光标间全为空白**
     时插入 `/`，插后光标置于 `/` 之后、查询词 `""`，浮层以全量
     技能+动作呈现；若行首至光标间有非空白文本，该行开头并非命令
     起点，**拒绝插入**并给弱提示（通知「/ 命令须在行首输入」），
     草稿与光标不动。**删除旧版「移光标到行首再插入」**——那样
     查询词会瞬间吞入整行既有文本（查询词截断定义随此一并废除，
     不再需要截断规则）。`[B1']`
   - **旧行为迁移**：原 `@` 按钮文末追加 → 改光标插入（文末追加只是
     光标在文末时的特例）；原 `/` 按钮整稿覆盖 → 废弃，草稿只增不毁。
     迁移后已有草稿（含多行）在任何路径不被冲掉。
3. **触发检测改法定版 [B1]**：`detectTrigger` 改**光标模型**，双路触发：
   - **解析函数只依赖 `selectionStart`**：输入事件（onChange 读
     `e.target.selectionStart`）与**选区事件**（textarea `onSelect`）
     共用同一函数——点击定位到 `@xyz` 中间不触发 onChange 时，
     onSelect 路径同样重解析，光标位置即时决定开合与查询词
     （上行插入文本亦经 onSelect 落位后重算）。`[B1']`
   - 取 `selectionStart` 之前文本、且**只看光标所在行行首至光标**：
     - 行内尾部匹配 `@([^\s@]*)$`（@ 前为行首或空白）→ 开 @ 浮层，
       查询词 = 捕获组；
     - 行内为 `/query` 且 `/` 位于行首 → 开 / 浮层，
       查询词 = 光标前 `/` 之后文本；
     - 否则关闭。
   - 关键差异（相对旧 `:501-507`）：不再依赖整段末尾或前 60 字，
     光标在文中任意位置打 @// 均按行级规则触发；工具条插入后
     光标在符号之后，以同一解析开对应浮层（无需再 setState 强开）。
   - 选中关闭后光标恢复：插入文本替换触发段时以代码点索引定位
     （`insertWorkRef:535` 的 `replace(/@[^\s]*$/,'')` 改为按
     触发段 `[start,end)` 索引替换，见 §3.6），并以 §3.6 的
     triggerEnd 守卫（打字同步/作废）保证索引仍有效。
   - **段中替换规则 `[R-3]`**：光标点进 `@xyz` 中段（如 `|xyz` 在
     `@x|yz`）时，触发段定义为 `[triggerStart, 光标)`——替换仅
     覆盖触发符至光标段，**光标之后的尾巴 `yz` 保留原位**
     （结果 `@标题 yz`，不吞不孤儿化）；尾巴若含空白以下文本同理保留。
   - **回路抑制 `[R-3]`**：新增 `suppressSelectRef` 标志——
     `closePanels` 的程序化 `setSelectionRange` 前置 `true`、
     rAF 回调后清 `false`；解析器在 onSelect 路径上
     `if (suppressSelectRef.current) return;`，不重开浮层、
     不改查询词。`setSelectionRange` 触发的 select 事件被吞。
4. 键盘直打 `/`/`@` 与按钮路径共用同一解析器，不再有两套开合来源。

**验证**

1. 页面文本「手动打开"零命中（断言 `MAN-1`）；
2. 草稿="你好 世界"（含空格）、光标在「你好 |世界」（空格后）点 @ 按钮：
   空格在前、满足行首/空白条件，草稿变「你好 @世界」、光标在 @ 之后、
   @ 浮层打开（断言 `INS-1`）；草稿="你好世界"、光标在「你好」
   后点 @ 按钮：@ 前为汉字「好」，**拒绝插入**且 `weakHint` 出现
   拒绝文案，草稿不变（断言 `INS-1b`）；
3. 草稿非空点 `/` 按钮（光标在行中且行首至光标有文本）：**拒绝插入**（弱提示通道同 @，`weakHint`，[建议4]）、
   草稿与光标不动、弱提示出现，**已写入文本不丢失**
   （断言 `INS-2`，对照旧整稿覆盖回归；行首空白时正常插入并开浮层）；
4. 光标在文中行内打 @：按行级规则开 @ 浮层、查询词为 @ 之后文本
   （断言 `TRG-1`）；跨行文本以 `/` 结尾不误判、@ 在行中命中行内触发；
5. 选技能后草稿不残留孤立 `/`（`skillRefs` 徽标正常出现，断言 `INS-3`）。
### 痛点六：`/` 与 `@` 列表改为输入框上方浮层 + 方向键滚动跟随

**现状缺陷（两条）**

1. 面板是嵌在 form 内的内嵌 div（`:2544,2575`），展开把消息区顶上去；
2. ↑↓ 只改高亮索引（`panelArrow:1205-1213`），容器不滚动，高亮项
   滚出可视区时用户看不见选了什么。
另：触发解析不看光标（§1.2、[B1]），面板各带 `autoFocus` 搜索框
（`:2547,2576`），textarea 无 combobox 语义（`:2486-2498` 仅
aria-label/describedby），`closePanels` 回焦仅 `focus()` 无选区恢复
（`:487-495`）——一并定版更正。

**呈现层定版 [B2]**

- 用 Radix Popover + Portal：**受控** `open={panelOpen}` /
  `onOpenChange` 同步（打字驱动的开关是唯一真相源，见下），
  **`modal={false}`**（默认；官方原文：modal=true 时才禁用外部交互
  并只对读屏暴露内容，见 D1 取证）；
- **Anchor 定版 [B2']**：只用**父容器 div**（textarea 与附件/回形针钮
  同级的 `.flex.items-end` 行容器，`:2475`），
  `Popover.Anchor asChild` 包裹之。删除旧版「或 form 为锚」备选——
  两锚宽不同会让 `--radix-popper-anchor-width` 不确定：
  父容器宽 = 输入区行宽（不含下方脚注行），form 宽含脚注行。
  定版：`--radix-popper-anchor-width` 即父容器宽，浮层与
  文本行等宽（附件钮不计入），`POP-1` 按此断言（浮层宽 =
  父容器宽 ±2px，而非 form 宽）；**焦点策略靠回调而非锚点**（见下）。
- `Content`：`side="top"`、`align="start"`、
  `sideOffset=8`、`collisionPadding=8`、`avoidCollisions` 打开；
  **宽度公式唯一一条 `[R-2]`**：
  `width: min(var(--radix-popper-anchor-width), calc(100vw - 16px))`
  ——桌面即父容器行宽（`POP-1` 按父容器宽 ±2px 断言），
  `<768px` 时上限收至 `calc(100vw - 16px)`；
  删除旧版「<768 宽 = calc(100vw - 16px)」单置表述（§6 同步改此公式）；
  `max-height: min(var(--pop-max-h), var(--radix-popper-available-height))`
  ——除 `--pop-max-h` 外再引用 Radix 实际下发的 available-height，
  防 side=top 且输入区偏上时溢出视口 [建议4]。
  变量名以**本机已装 react-popper 1.4.0 实测**为准（`tools/node_modules/@radix-ui/react-popper/dist/index.js:199` 的 `--radix-popper-anchor-width`；available 变量同文件 `size` 中间件下发 `--radix-popper-available-width/height`，二者均无 `content` 中缀），
  `--radix-popover-trigger-width` 仓库无命中、禁止照抄。[R-2]

**焦点与状态同步定版 [B2]**（不补此处，必在焦点抢夺/浮层闪退上返工）

1. **守焦**：`onOpenAutoFocus={(e)=>e.preventDefault()}`——官方原文
   该回调「can be prevented by calling event.preventDefault()」，
   阻止 Radix 把焦点移入浮层；DOM 焦点始终留在 textarea。
   同时浮层内**不渲染搜索 Input**（删除现状两枚 autoFocus Input），
   文本即查询词（§3.5 光标解析）。
2. **状态同步**：Radix 的 open 只由 `open={panelOpen}` 受控；
   打字解析（§3.5）改 `panelOpen` → Radix 同步开合；
   `onOpenChange(false)` 的回路（Esc/外部点击触发）统一走
   `closePanels`（回焦 + 选区恢复），不另设第二套状态更新路径。
3. **Esc 单点处理防双重关闭**：textarea 的 `onComposerKeyDown`
   （`:1666-1699`）已处理 Esc→`closePanels` 并 `preventDefault`；
   浮层 Content 上再挂
   `onEscapeKeyDown={(e)=>e.preventDefault()}` 阻止 Radix 默认
   「关闭并移焦 Trigger」——Esc 的文档流只走 textarea 一处，
   无双重关闭、无焦点漂移。
4. **textarea 唯一拦截点与分支序定版 `[R-4]`**（现存 Tab==Enter 实现在
   将被删除的搜索 Input 上 `panelSearchKey:1709-1715`，不是 textarea；
   方案删除该 Input，故 Tab/Alt/Home-End 分支必须新加到
   `onComposerKeyDown`（`:1666-1699`，现无 Tab/Home/End/Alt 分支），
   且分支序写死：
   1. IME 守卫首行（现状 `:1668`）；
   2. `Escape && panelOpen` → closePanels；
   3. **`Alt+Enter && panelOpen`** → 次动作（`panelAltEnter()`），
      **必须在普通 Enter 分支（`:1674` 的 `e.key==='Enter' && !e.shiftKey`）之前**
      ——Alt+Enter 同样命中普通 Enter 条件，序错则落主动作；
   4. `Enter && !shiftKey && panelOpen` → `panelEnter()`（主动作）；
   5. `panelOpen && (ArrowUp|ArrowDown)` → `panelArrow` + `preventDefault`；
   6. **`panelOpen && Tab`** → `preventDefault` + 确认当前项（Tab==Enter）；
   7. **`panelOpen && (Home|End)`** → `preventDefault` + 跳首/末项
      + 内层 scrollTop 跟随——不 preventDefault 时光标先跳行首/行末、
      onSelect 重解析立刻关浮层，跳项达不到；
   其余（历史召回、发送）分支不动。断言 `TAB-1`（Tab 确认）、
   `KEY-1`（Home/End）、`KEY-2`（Alt+Enter 序在前）补入步 4；§9 步 4 清单同步含 `TAB-1`。
   目标在 textarea / 工具条按钮上时 `preventDefault()` 不关
   （点击回 textarea 打字是常态路径）；目标在浮层内选项上仅当
   该点击同时完成选中（由 option 的 onClick 统一处理）；
   其余外部点击才关。`onPointerDownOutside` 不另挂（与上一条同源，防双关）。
5. **combobox ARIA 落位**（textarea 现仅有 aria-label，`:2487-2489`）：
   textarea 加 `role="combobox"`、`aria-expanded={panelOpen}`、
   `aria-controls={menuId}`、`aria-activedescendant={activeOptionId}`；
   浮层容器 `role="listbox"`（id=menuId），选项 `role="option"`
   且选中项 `aria-selected=true`。
6. **选区恢复与 triggerEnd 守卫 [B2']**：解析时记录
   `triggerStart/triggerEnd`（光标模型，§3.5）。
   - **打字同步**：浮层开期间每次输入事件，若光标仍在
     `[triggerStart, 之后]` 且文本在 `[triggerEnd, 光标)` 区间
     增删（即查询词被改写），解析器**同步更新 `triggerEnd`**
     （= 当前光标位）——锚点始终与查询词同界；
   - **作废规则**：光标移出当前行、或触发符被删除、或 IME 组合
     期间文本变动使 `[triggerStart,triggerEnd)` 子串不再以
     `@`/`/` 开头 → **作废恢复**：`closePanels` 只 `focus()`、
     不 `setSelectionRange`（不强行把光标弹回旧位置）；
   - `closePanels` 升级：`focus({preventScroll:true})` 后于
     `requestAnimationFrame` 中——仅当锚点未作废时
     `setSelectionRange(triggerEnd, triggerEnd)`；
     作废时跳过。**抑制回路 `[R-3]`**：恢复选区前置
     `suppressSelectRef=true`、rAF 后清零，解析器在 onSelect
     路径上吞掉该次 select 事件（§3.5 第 3 条），
     杜绝「关→选区恢复触发 select→按光标在触发符后重开」回路。
     `FOC-1` 断言：Esc 后 `selectionStart=triggerEnd` 且浮层保持关闭。

**滚动跟随定版**（采纳建议 1，只调内层 scrollTop）

- 按 ↓/↑ 移项后**只调整浮层列表容器的 `scrollTop`**，
  使当前 option 完整进入可视区；**禁止** `element.scrollIntoView`
  （Portal 在 body、时间线是独立滚动容器，scrollIntoView 会连带
  滚动外层页面），跟随算法 = 若 optTop < scrollTop 则
  `scrollTop = optTop`；若 optBottom > scrollTop+clientHeight 则
  `scrollTop = optBottom - clientHeight`。
- 验证同断言外层 `scrollRef.scrollTop` 不变（§3.6 验证 2）。

**单动作行结构定版 [B3 修正]**（合法 HTML，禁止嵌套按钮）

- 容器 `role="listbox"`；**行基底为 `<div role="option">`**（非 button），
  行内放**两个并列兄弟按钮**（现状 `@` 行结构 ChatView.tsx:2559-2566：
  行容器 div 内并排「继续制作」「用作参考」两枚 Button，
  沿用该结构、不嵌套）：
  - 主按钮（「继续制作」）：点击 = `insertWorkRef(w,'continue')`；
  - 次按钮（「用作参考」`tabIndex={-1}`）：点击 = `insertWorkRef(w,'reference')`，
    `stopPropagation` 防冒泡到行 div（点击模型定版，无长按/二级确认）。
- 高亮：视觉高亮跟 `atHi/slashHi`（行 div 的 `border-primary bg-primary/5`）；
  键盘 Enter（焦点在 textarea 时）= 主动作（「继续制作」）；
  **Alt+Enter** = 次动作（「用作参考」）。
- **activedescendant 落位定版 `[B4'']`**：`aria-activedescendant` 指向**行 div(option) 的 id**（如 `at-opt-<workId>`），**不指向主按钮**——activedescendant 必须指向同一 composite 控件所控制的子元素 id（option 本身）；指向本身可聚焦的 `<button>` 会让读屏预期错位。主按钮可点击语义由指针点击/Enter 主动作承担。
  次按钮 `tabIndex=-1` 不进 Tab 序；选项行 id 即 activedescendant 目标）。读屏取舍明示：option 内嵌次按钮
  与 APG「选项不放交互元素」相悖，但键盘有 Alt+Enter 等价路径、
  触屏可点次按钮，属**已知可接受偏差**（偏差记录在案，不再以
  「读屏不暴露」豁免结构问题——结构本身已合法）。
- `/` 面板定版：技能行 = div(option) 内单主按钮（技能名 + scope 徽标）；
  动作行 = div(option) 内单主按钮；高亮索引沿 `slashHi` 环绕逻辑。
**「经验」区与浮层脚注定版 [B3]**（含键盘退化登记 [建议4]）

现状浮层底部「经验」区含「提炼经验（window.prompt）」与
「打开技能编辑」两动作（`:2612-2638`）。定版：

- 「打开技能编辑」：保留为浮层脚注固定行（列表区外、常驻可见），
  `<button>`——但其键盘可达性须如实定版：命令浮层焦点在 textarea、
  其 Tab 在 textarea 侧被拦截为确认（§7.3），脚注按钮永得不到
  键盘焦点，**仅指针/触屏可达，不得宣称「Tab 可达」**；
  键盘路径以 #skills 深链为准（既有能力，同 §7.2）。`[B2']`
- 「提炼经验」：改为 `/` 浮层动作列表内第 10 项普通动作 `distill`，
  点/Enter 后先 `closePanels` 再走现状 prompt→`evolution/distill`
  流程（`:2618-2634` 的请求体不变）。键盘随方向键+Enter 可达——
  现状键盘可达（`:2612-2638` 面板内按钮），本版不让其退化为指针-only。
  （删除旧版「Alt+Enter 次动作规则同样适用于 distill 行」误植句：
  distill 行是列表项本身、无「次动作」对象。）
- 风险表中显式登记：若后续把 distill 移出列表，键盘路径即断，须同 PR 更新 §11。
**触发段替换定版 [B1]**

- @ 选中：按 §3.5 记录的 `[triggerStart,triggerEnd)` 代码点索引替换
  触发段为 `@标题 `（弃现状 `insertWorkRef:535` 的尾部正则替换；
  仅当光标在文末时两者等价）；
- / 选技能：删除行首 `/`+查询词段，skill id 入 `skillRefs`
  （逻辑沿 `:1181-1188`，补删 `/` 段，修复残留）；
- / 选动作：删除 `/`+查询词段后执行 `runSlashAction`（`:539-587` 不变）。

**Ctrl+End 补位定版 [B9]（与 §2.2 对应）**

`onComposerKeyDown`（`:1666-1699`）新增分支：Ctrl+End → 既有
`stickToBottomNow()` 链（时间线 div `:1941-1949` 的逻辑：置
`stickBottomRef`、清 `unreadBelow`、stickToBottomNow），
textarea 焦点下同样可达；与打字历史召回的组合键不冲突
（Ctrl 修饰优先于 ↑/↓ 分支判定）。

**验证（可执行；断言编号见 §9 测试文件）**

1. 输入 `/`：浮层出现在输入框**上方**，消息区位置/高度不变
   （断言 `POP-1`：开关浮层前后 `scrollRef` rect 不变）；
2. 浮层内按 ↓ 20 次：每次高亮项在容器可视区内且**只调内层
   scrollTop**（断言 `SCR-1`：option 在容器
   `scrollTop..+clientHeight` 内 + 外层 `scrollTop` 未变）；
3. ↑ 在首项回绕到末项、↓ 在末项回绕到首项，滚动跟随同样成立（`SCR-2`）；
4. 搜索词过滤后高亮重置到首项（现状 `useEffect setSlashHi(0)`）；
5. Esc 关闭后焦点回 textarea 且光标在触发点之后（断言 `FOC-1`：
   `selectionStart` = 触发段末）；
6. IME 组合中输入 `@` 不唤出（现状 `:499,1667` 双守卫回归，`IME-1`）；
7. 无匹配时显示空态文案，Enter 只给弱提示不发送正文
   （现状 `weakHint` 语义保留，`EMP-1`）；
8. Radix 约束：打开浮层后 `document.activeElement` 仍为 textarea
   （断言 `FOC-2`）；点 textarea 不误关浮层（断言 `FOC-3`，
   onInteractOutside 定版）。
---

## 4. 状态管理

### 4.1 分层（沿用现有模式，不新造体系）

| 状态 | 归属 | 位置 | 现状/新增 |
|---|---|---|---|
| 服务端数据（works/conversations/skills/workspace/detail） | react-query | `lib/query.ts` 既有 hooks | 不变，痛点二/三均复用 |
| 草稿、localTurns（需 localStorage 恢复） | zustand | `lib/stores/chat.ts` | 不变 |
| 主题、toast、prefill | zustand | `lib/stores/ui.ts` | 不变 |
| **navCollapsed** | zustand | `lib/stores/ui.ts` 新增字段 | 新增；初始化读 `localStorage` **`wwp-nav-collapsed`**（[B6] 唯一键名），切换时回写；SSR 不存在，无服务端注水问题 |
| 会话选中 convId/activeWid、发送状态机 | ChatView 组件局部 | 不提全局 | 不变（`chat.ts:8-10` 的隔离注释继续成立） |
| 浮层开合、高亮索引、搜索词 | ChatView 组件局部（`atOpen/slashOpen/atHi/slashHi` 已有） | 不提全局 | 不变；仅呈现层换组件、焦点应用 combobox 语义（§3.3/§3.6） |
| 历史下拉开合 | ChatView 组件局部新 state | 随下拉组件 | 新增，组件内管理，不入 store |

### 4.2 navCollapsed 持久化细节

- key：**`wwp-nav-collapsed`**（唯一键名；首版 §4.1 的 `ww-nav` 为误写，已统一 [B6]），
  值`"1"/"0"`；读失败（隐私模式）静默回落展开态；
- 不进 URL（路由是服务端/深链语义，导航折叠是纯本地偏好）；
- **移动端守卫 [B6]**：`<768px` 时 Ctrl+. /⌘+. **禁用**——监听里判断
  `matchMedia('(min-width: 768px)')`，不命中直接 return：不写 localStorage、
  不加折叠类；已存的 `navCollapsed=true` 在横向顶栏（App.tsx:87-96）下
  不渲染生效（组件层按断点忽略该值），切回 ≥768px 恢复桌面折叠态。
  底部区 `hidden md:flex`（App.tsx:115）现状不变。

### 4.3 浮层焦点管理（统一规则）

1. 打开：textarea 保持 DOM 焦点——靠 `onOpenAutoFocus preventDefault`
   （§3.6，[B2]）/ 历史下拉搜索框获焦（痛点三）；
2. 关闭：**仅历史下拉用 `onCloseAutoFocus`** 回入口按钮
   （Radix 官方原文该回调可 preventDefault 接管，[B2']）；
   **命令浮层不用 `onCloseAutoFocus`**——其 Esc 路径已由
   `onEscapeKeyDown preventDefault` 阻止 Radix 默认回焦（§3.6 第 3 条），
   回焦统一走 textarea 侧 `closePanels`（focus + 选区恢复，
   §3.6 第 6 条）；两路互斥，禁止混用。
- Esc 优先级：活动浮层（textarea 侧单点，§3.6 第 3 条） >
   QuestionCard 跳过终结（QuestionCard.tsx:31-33，[建议3]） >
   ConfirmCard 收起（ConfirmCard.tsx:230 `handleCancel`）；逐层不双关。
   历史下拉的 Esc 走其 Content 的 `onCloseAutoFocus` 回入口（[B2']），
   不经 textarea 路径。

---

## 5. 组件拆分

原则：ChatView.tsx（2648 行）只拆**本次触碰的区段**，不全文件重构；
新组件为纯展示 + 回调受控，数据请求仍由 ChatView 经 query hooks 供给。

| 文件 | 动作 | 内容 |
|---|---|---|
| `tools/workbench-web/src/App.tsx` | 改 | navCollapsed 接入、宽度变量驱动、折叠态渲染、折叠按钮+快捷键 |
| `tools/workbench-web/src/lib/stores/ui.ts` | 改 | 新增 `navCollapsed/toggleNav` + localStorage 读写 |
| `tools/workbench-web/src/globals.css` | 改 | 新增尺寸令牌（§2.4）、浮层阴影/边框工具类 |
| `tools/workbench-web/src/components/ui/overlays.tsx` | 改 | 新增 Popover 封装（Root/Trigger/Content 的统一封装，基于 `@radix-ui/react-popover`） |
| `tools/workbench-web/src/views/ChatView.tsx` | 改 | 删工作区框、删常驻栏、删手动按钮、左栏收敛为下拉入口、面板换浮层、devMode/@// 入口迁移 |
| `tools/workbench-web/src/components/HistoryDropdown.tsx` | **新建** | 痛点三下拉（会话区+在研区+新建按钮），props 受控：items/选中回调/新建回调；**依赖新增 `@radix-ui/react-dropdown-menu`**（§1.4 申报 [B5'']） |
| `tools/workbench-web/src/components/ComposerSettings.tsx` | **新建** | 痛点四收纳 Popover（只读参数行 + devMode 开关） |
| `tools/workbench-web/src/components/ComposerMenu.tsx` | **新建** | 痛点六浮层容器（@// 共用壳：列表滚动、空态、底部提示行），逻辑回调仍在 ChatView |

| `tools/test_frontend_redesign.cjs` | **新建** | 本方案全部新增断言的落点（NAV/HIST/INS/TRG/POP/SCR/FOC/IME/EMP/WS/MAN/PAR 编号，§9 清单）；独立于既有 e2e，与 §9 命令同跑 [B8] |

不拆：发送状态机、时间线渲染、确认卡/QuestionCard——本次不动。
HistoryDropdown 与 ComposerMenu 的数据供给方写清在各自 props 注释中。

---

## 6. 响应式与窄窗口

| 视口 | 左导航轨 | 历史下拉 | 命令浮层 | 输入区 |
|---|---|---|---|---|
| ≥1280px | 240/64px 两态 | 336px，贴主区左上 | 父容器行宽（公式见 §3.6），max-h 384px | 现状横排 |
| 768-1279px | 同上（断点为 md） | 同上 | 同上 | 现状 |
| <768px | 现状横向顶栏（不变） | `calc(100vw-16px)`，距边 8px | 宽公式同 §3.6 唯一一条（`min(var(--radix-popper-anchor-width), calc(100vw - 16px))`），max-h `50dvh`，side=top 优先、空间不足时 Radix 翻面 | 现状（脚注文案换 coarse 版） |

细则：

- 「窄窗口」（窗口拉窄而非移动设备，如分屏 600px）走 <768 档：
  导航横排、浮层限宽限高防溢出；不依赖 `md` 断点以上的折叠态。
- ChatView 根为 `h-[calc(100dvh-7rem)]`（`:1719`）；`<768px` 时横向
  顶栏+横排导航（App.tsx:87-96）占位改变可用高，320px 档须实测
  输入区不被挤压（[建议4]，验收 `RSP-1`）。浮层 `max-h` 用 dvh 令牌；
- 粗指针（触屏，现有 `isCoarsePointer`，`:155`、`:1689` 先例）：@// 工具条按钮
  点击区域 ≥36px（现状 `h-10` 发送钮先例），浮层行高 ≥40px；
  Enter 不发送、走发送按钮（现状 `onComposerKeyDown:1689` coarse 分支保留）。
- 浮层最大高度统一 `min(24rem, 60dvh)`（桌面）/ `50dvh`（<768），
  列表区内部滚动，页脚提示行（Esc 说明/空态）固定不滚。

---

## 7. 键盘交互规范（定版）

适用范围：痛点三下拉、痛点六浮层、全局导航折叠。

### 7.1 全局

| 键 | 行为 |
|---|---|
| `Ctrl+.` / `⌘+.` | 折叠/展开左导航轨（痛点一） |
| `Esc` | 按打开顺序逐层关闭（浮层→下拉→卡片）。逐卡语义不同，勿混引 [建议3]：**QuestionCard** 的 Esc 是跳过并终结本卡（`handleDismiss`，QuestionCard.tsx:31-33 注、`:199-210`）；**ConfirmCard** 的 Esc 才是收起（`handleCancel`，ConfirmCard.tsx:230）。浮层打开时 Esc 只关浮层，两卡在底层不受扰动 |

### 7.2 命令浮层（@ /，焦点在 textarea，combobox 模型）

| 键 | 行为 |
|---|---|
| ↓ / ↑ | 移项（环绕），只调浮层容器 `scrollTop` 跟随（§3.6 算法） |
| Enter | 确认当前项（Alt+Enter = 用作参考，见 §3.6）；浮层开时 Enter 不发送正文（`panelEnter` 现状保留） |
| Esc | 关闭浮层，焦点留 textarea，光标原位 |
| Home / End | 跳首/末项，必须先在 textarea 侧 `preventDefault`（§3.6 第 4 条第 7 项），否则 onSelect 重解析关浮层（`KEY-1`） |
| Alt+Enter | 次动作（插入序在普通 Enter 之前，§3.6 第 4 条第 3 项）；无次动作的行回落为无操作（`KEY-2`） |
| Tab | 见 §7.3 |

- IME 守卫：组合中不触发面板、 ↑↓/Enter/Esc 不被浮层劫持
（现状 `isImeComposing` + `composingRef` 双守卫保留，
`onComposerKeyDown` 行段统一以 `:1666-1699` 引用 [建议3]）；
- Alt+Enter = 「用作参考」（§3.6 次动作定版）；
- Home/End = 首/末项（>5 项时按 D3；@ 列表可达 filteredWorks 全量）；
  两键分支均在 `onComposerKeyDown`（`:1666-1699`）新增，序见 §3.6 第 4 条 `[R-4]`。
- 浮层脚注两按钮键盘可达性定版 `[B2']`：**「提炼经验」已进 `/` 列表**
  第 10 项（distill），方向键+Enter 可达；**「打开技能编辑」仅指针/触屏
  可达**（脚注按钮永得不到键盘焦点，§7.3 Tab 拦截），键盘替代路径为
  #skills 深链（既有）。删除旧句「键盘默认不可达」笼统表述——两按钮
  可达性不同，不可并述。

### 7.3 Tab 语义定版（[B2] 已更正首版错误断言）

**首版错误更正**：首版称「Radix 非模态 Popover 默认不逸出焦点」是错的——
`modal={false}`（默认）不做焦点陷阱（D1：modal=true 时才禁用外部交互），
Tab 会流出到背景页。定版如下，两类浮层分别处理：

- **命令浮层（痛点六）**：Tab **拦截为确认**（Tab==Enter，沿用现状
  `panelSearchKey:1711-1717`），在 textarea 侧 `preventDefault` 后
  `chooseAt/chooseSlash(当前项)` 并回焦 textarea。拦截点唯一，
  浮层 Content 不设 Tab 处理，避免与 Radix 的外部交互判定叠床。
  理由：与现存测试/用户习惯一致；APG Combobox 示例的 Tab 离焦会把
  「输入中确认」变成「丢弃上下文」，代价高于收益。
- **历史下拉（痛点三）**：Tab **自然流出**（Popover 非模态默认行为，
  不加拦截）：搜索框 → 会话行（roving 焦点行）→ 在研行 →
  归档复选框 → 新建对话 → 背景页（§3.3 DOM 序定版，`[B1']`）；
  Esc 随时关下拉回入口按钮。§12/§7.4 键盘路径据此可走通（[B4]）。

### 7.4 历史下拉（焦点模型定版 [B4]）

焦点模型：**roving tabindex 于行 `<button>`**（行含徽标，真实焦点
利于读屏整行播报；不用 aria-activedescendant，见 §3.3）。

| 进入路径 | 行为 |
|---|---|
| 点击入口按钮打开 | 焦点 → 搜索框 |
| 搜索框 ↓ 或 Tab | 焦点 → 首行（当前会话行，无则首行）获真实焦点（该行 `tabIndex=0`，余行 `-1`） |
| 行内 ↑/↓ | 焦点在行间环绕移动，滚动跟随只调内容容器 `scrollTop`（同 §3.6 算法，禁 scrollIntoView） |
| Enter（行上） | 选中会话/作品，关下拉，焦点回入口按钮 |
| Esc | 关下拉，焦点回入口按钮；⋯ 菜单打开时 Esc 先关菜单回 ⋯ 按钮（逐层）；菜单内 inline 输入框获焦时 Esc 先取消编辑回菜单首项（`onSelect preventDefault` 阻止菜单先行关闭，§3.3 `[R-5]`） |
| 输入（inline 改名框） | Menu typeahead 被 `onSelect preventDefault` 旁路：打字入框、↑↓ 转发菜单移动、Enter 提交（`HIST-3` 补键盘断言） |
| Tab（行内/搜索框） | 自然流出：搜索框→行→归档复选框→新建→背景（§3.3 DOM 序），不拦截 |
| Space（复选框上） | 切换 `histShowArchived`（原生复选框语义，无断路键） |

### 7.5 textarea 侧 Ctrl+End（[B9] 补位，与 §2.2/§3.6 对应）

| 键 | 焦点位置 | 行为 |
|---|---|---|
| Ctrl+End | textarea（打字中） | `onComposerKeyDown` 新分支：置 stickBottom + `stickToBottomNow()`（与时间线 `:1941-1949` 同逻辑） |
| Ctrl+End | 时间线 div（已聚焦） | 现状 `:1941-1949` 不变 |

双入口覆盖修复了首版依据不实之处；轮次跳转常驻卡删除（§2.2）后，
长会话回底路径仍完整可达。

## 8. 关键决策表

| 决策 | 选择 | 备选与不选理由 |
|---|---|---|
| 浮层基座 | **Radix Popover**（新增 `@radix-ui/react-popover`，§1.4/§5 申报） | cmdk：其强项是独立 Dialog 命令面板；本场景焦点须留 textarea 且内容与草稿解析绑定，自研轻量菜单可控性更高，依赖更小。Radix 与现有 overlays.tsx 同栈。受控 open + onOpenAutoFocus 守焦（[B2]，见 §3.6） |
| ⋯ 菜单基座 | **Radix DropdownMenu**（新增 `@radix-ui/react-dropdown-menu`，§1.4/§5 申报 [B5'']） | Popover 嵌套：外层 onInteractOutside 会把内层 Portal 点击误判外部交互而关外层（§3.3 豁免定版）；Menu 的方向键/逐层 Esc 语义与行内动作匹配 |
| 焦点模型（痛点六） | combobox 留焦 textarea（D2）+ listbox/option 语义、次动作 Alt+Enter（[B3]，含触屏次按钮 tabIndex=-1 的如实取舍） | 移焦入面板：须另建搜索框、管回焦， IME 与光标恢复成本高，且与现状 `closePanels` 回焦逻辑冲突 |
| 历史下拉（痛点三） | 主区左上角图标按钮 + Popover | 塞导航轨品牌行：折叠态无处放、多一层全局/页内混合（§3.3 已述） |
| 常驻参数（痛点四） | 收纳进参数 Popover | 真删：触屏 @// 入口与 devMode 开关无替代（§3.4 已述） |
| Tab（浮层内） | Tab==Enter 确认（保留现状） | APG 示例的 Tab 离焦：理由见 §7.3 |

---

## 9. 分步落地顺序与验收

### 9.0 前置更正 [B8]

既有 `tools/test_workbench_browser.cjs`（266 行）是端到端流程脚本，
头部要求特定环境变量 `PYTHON`/`WWP_CHROME`/`WWP_AGENT_FAKE_MODEL`/
`WWP_AGENT_SIDECAR_PORT` 与 Linux 原生 node（test_workbench_browser.cjs:1-19），
且全文无浮层/手动打开/scrollIntoView 相关断言——它**不是现成门禁**，
本节为其补上落点：

- **新建 `tools/test_frontend_redesign.cjs`**（Playwright，依赖同
  `tools/package.json` 已含的 `playwright` 1.65.1），承载本方案全部
  新增断言，按编号组织（NAV/HIST/INS/TRG/POP/SCR/FOC/IME/EMP/WS/MAN/PAR/RSP）；
- 既有 e2e 与后端测试继续全绿（回归门禁），但方案级验收以新断言为准。

**测试种子定版 `[R-6]`**：断言（HIST-2/SCR-1/WS-1）需要的
conversations/works/skills 数据，脚本自举时**不依赖 demo-dir 拷贝**
（既有 bootstrap 仅拷 `studio/wallpapers|trends|checks`
，test_workbench_browser.cjs:27-33，demo-dir 启动后会话清单为空）：
脚本启动后经**真实 API**造种子——
① `POST pipeline/conversation-create` ×2（标题「种子会话 A/B」）；
② 首条消息经真实发送链路建种子对话（复用既有 e2e 的 textarea 输入+发送路径，不单造 send 端点）；
③ 作品：以 skills/既有 studio 拷贝为据（不虚构 works 造法，
无作品时 HIST 的在研区断言降级为「为 0 时显示空态」）。
`WS-1` 同样以同一 create 接口拦截 workspace 404。
脚本头内写明种子步骤与清理（临时 demo-dir 随进程退出销毁）。

**IME-1 测法定版 `[R-6]`**：Playwright `keyboard.type` 不能产生
`isComposing=true`（守卫读 `e.isComposing`/keyCode 229，
helpers.ts:82-88），故 IME-1 改用 **CDP `Input.imeSetComposition`**
注入组合态后断言浮层不唤出；CDP 不可用时降级为合成事件
（`dispatchEvent` 造 `isComposing:true` 的 keydown 亦不足以过守卫
——守卫读原生事件的 `isComposing`/229，须经 CDP 真实 IME 通道），
不可用则该条标记 skip 并在报告中注明未测，不假绿。

**本节更正依据 [B8']**：`tools/test_workbench_browser.py` 不存在
（`ls tools/test_*.py` 实测只有 test_studio_http.py /
test_workbench_pipeline.py / test_workbench_agent_tools.py /
test_workbench_evolution.py / test_workbench_trends.py / test_wwp_preview.py 六个），
旧命令中该文件名为笔误，本节改为枚举真实文件。

**新脚本自举定版（脚本头闭环，命令不带占位符）**：新脚本
`tools/test_frontend_redesign.cjs` 复制既有脚本的自举逻辑并写明于文件头：
- 端口：服务以 `--port 0` 启动（wwp_preview.py 自动分配空闲端口，
  脚本从 stdout 读取实际 `http://127.0.0.1:<port>/`，test_workbench_browser.cjs:58-68）
  ——**不依赖 `WWP_AGENT_SIDECAR_PORT`**（新脚本的前端断言不触发
  agent 侧执行，见第 3 点）；
- Chrome：优先 `WWP_CHROME` 环境变量给出的可执行文件路径；
  未设时回落 Playwright 默认渠道——**不写死任何机器路径**（旧命令里的
  `/tmp/wwp-auth-diagnostic/...` 是本机诊断路径，不入命令）；
- 模型侧：设 `WWP_AGENT_FAKE_MODEL=1`（与既有脚本同），
  新脚本不发真实模型请求，仅页面结构/焦点/键盘断言；
- Python：优先 `$PWD/.venv/bin/python`，回落 `PYTHON` 环境变量；
  `.exe`/win32 前置守卫同既有脚本（test_workbench_browser.cjs:38-55），
  不满足直接报错退出，不静默超时。

**确切运行命令**（无占位符；`<chromium>` 由 `WWP_CHROME` 指向本机已装
的 chromium 可执行文件，为脚本头既定约定而非占位符）：

```bash
# 方案断言（自举，无端口/路径占位符）
node tools/test_frontend_redesign.cjs

# 构建与类型（tools/package.json scripts）
npm --prefix tools run build
npm --prefix tools run typecheck

# 后端回归（枚举真实文件，与本方案相关的六个全跑；解释器须用仓库 .venv——
# 裸 python 缺 cryptography，见 test_workbench_browser.cjs:5-11）
$PWD/.venv/bin/python -I -m pytest tools/test_studio_http.py tools/test_workbench_pipeline.py tools/test_workbench_agent_tools.py tools/test_workbench_evolution.py tools/test_workbench_trends.py tools/test_wwp_preview.py -q

# 既有 e2e 回归（环境变量为脚本既定约定，见其文件头 :5-9；
# $WWP_CHROME 为脚本约定的「指向 chromium 可执行文件的环境变量」，
# 由运行者按其机器取值传入，脚本据此行内判断，非文档占位符）
PYTHON=$PWD/.venv/bin/python WWP_AGENT_FAKE_MODEL=1 WWP_CHROME=$WWP_CHROME node tools/test_workbench_browser.cjs
```

**`WWP_CHROME` 未设时新脚本回落行为 [B9']**（实测溯源既有脚本
test_workbench_browser.cjs:73-78，该段为 Phase A R2 定版逻辑，新脚本同规）：
未设 `WWP_CHROME` 时脚本回落 `chromium.launch({ channel: process.env.WWP_BROWSER || 'chrome' })`——即走 Playwright 默认渠道/`chrome` channel，不写死任何机器路径；旧命令里的 `/tmp/wwp-auth-diagnostic/...` 为本机诊断路径，已按此从命令中移除。`
`z-[var(--pop-z)]` 同挂 DropdownMenu Content 与参数 Popover（[建议3]），步 5 断言 `HIST-6` 菜单 z 等于历史下拉 z。

### 9.1 步序与每步断言 [B8]

| 步 | 内容 | 新增断言（落点：`test_frontend_redesign.cjs`）+ 回归门禁 |
|---|---|---|
| 1 | 痛点一：导航折叠（ui.ts 状态+`wwp-nav-collapsed`+App.tsx 渲染+Ctrl+.+<768 守卫） | `NAV-1` 折叠图标轨 aria/label；`NAV-2` 持久化回读；`NAV-3` <768 Ctrl+. 不写状态（[B6]）；回归：build/typecheck |
| 2 | 痛点二：删工作区框（渲染删，查询/数据流保留） | `WS-1` workspace 404 时建对话成功+回填（[B7]）；`MAN-0` 工作区框 DOM 零节点 |
| 3 | 痛点五/四：删手动按钮与常驻栏，工具条 @//（光标插入）+参数 Popover；**触发解析改光标模型分两步**：步 3 只落地「光标解析函数 + onSelect 双路 + suppress 抑制标志」（查询词来源切换），呈现层仍为内嵌面板 | `MAN-1` 手动按钮零命中；`INS-1/1b/2/3` 光标插入/拒绝/无残符；`TRG-1` 行级触发（步 3 只测查询词与开合，浮层断言归步 4）；`PAR-1` 参数 Popover |
| 4 | 痛点六：浮层化（受控 Popover+Anchor 单锚父容器+守焦+combobox 语义+内层 scrollTop 跟随+单动作行；textarea 唯一拦截点分支序 §3.6 第 4 条） | `POP-1` 上浮不顶动消息区（且浮层宽=父容器宽，断言对象为 `--radix-popper-anchor-width` 实测值）；`TAB-1` Tab 确认不发送正文；`SCR-1/2` 跟随+外层 scrollTop 不变；`FOC-1/2/3` 回焦/守焦/点 textarea 不误关；`IME-1` CDP imeSetComposition 不唤出（不可用则 skip 注明）；`EMP-1` 空态不发送；`KEY-1` Home/End；`KEY-2` Alt+Enter 用作参考；`TRG-2` 行首非空时 `/` 拒绝插入（[S3]） |
| 5 | 痛点三：HistoryDropdown（roving 焦点+⋯ inline 操作+归档新过滤）+左常驻栏下线（含轮次跳转卡按 §2.2 删、textarea Ctrl+End 补位） | `HIST-0` 轮次卡 DOM 零节点（与步2 `MAN-0` 对齐，[建议2] 采纳）；`HIST-1` 常驻栏不存在；`HIST-2` 键盘进首行路径（§7.4）；`HIST-3` ⋯ inline 无 window.prompt；`HIST-4` 归档过滤独立于 @面板；`HIST-6` DropdownMenu 与历史下拉同 z（[建议3]）；`B9-1` textarea Ctrl+End 回底 |
| 6 | 响应式/无障碍收口（320px 档实测、读屏播报烟测——仓库未装 axe，不以 axe 为门禁，改手动读屏+断言 aria 属性） | `RSP-1` 320px 输入区不被挤压（[建议4]）；`A11Y-1` activedescendant 指向 option 行 id（非主按钮）+ aria-selected 断言 |

步序理由：先立浮层基座（步 4 的 Popover 封装）的前置步是 1-3 的
纯删除/收纳，先删后加、风险递增；步 5 最后是因为它替换常驻列表，
须待 4 的浮层模式验证稳定。
## 10. 无障碍要点

- 所有图标按钮 `aria-label` 必填（现有 Pin/附件等先例已齐全，
  新增按钮逐一落实）；折叠态导航项靠 `aria-label` 承担名称。
- 焦点可见：统一 `focus-visible:ring-ring ring-1`（仓库现行约定），
  浮层行高亮同时用背景 + 边框双通道，不靠颜色单独传达（D2 的
  `aria-selected` 与视觉高亮一致）。
- 对比度：侧栏次要文字走既有 `--sidebar-foreground`/`text-muted-foreground`，
  11px 小字不低于 muted 的既有对比度档位，不新设更淡的字色。
- 浮层打开时 `aria-expanded` 同步，`aria-activedescendant` 指向
  行 div(option) 的 id（`at-opt-<workId>` / `slash-opt-<idx>`）；
  **不指向主按钮**（§3.6 落位定版 [B4''] 及 §9 `A11Y-1`），读屏预期
  与视觉高亮一致。
- `prefers-reduced-motion`：globals.css:75-82 既有全量降级规则覆盖
  浮层/宽度过渡；浮层跟随走内层 `scrollTop` 直调（§3.6，禁
  scrollIntoView，[建议1]），无 smooth 分支可言；
- Esc 逐卡语义（[建议3]）：QuestionCard 跳过终结（QuestionCard.tsx:31-33）、
  ConfirmCard 收起（ConfirmCard.tsx:230），浮层 Esc 不穿透至卡（§7.1）。

---

## 11. 风险与回滚

| 风险 | 影响 | 缓解/回滚 |
|---|---|---|
| Radix Popover 与现有 Dialog 混叠层级 | 浮层被 Dialog 遮罩盖住或反之 | z 令牌统一（§2.4）；实测 Dialog 打开时浮层关闭 |
| 焦点丢失（Esc/选中后） | 键盘用户流落到 body | 历史下拉 `onCloseAutoFocus` / 命令浮层 `closePanels` 两路分工（§4.3，[B2']）+ 每步键盘回归（§7） |
| 左栏下线（步 5）后用户找不到会话切换 | 创作流断裂 | 入口钮在主区左上常驻 + heroOnly 引导文案双保险 |
| Radix 焦点抢夺/双重 Esc（[B2]） | 浮层闪退、焦点漂移 | onOpenAutoFocus 守焦 + Esc 单点（§3.6）；`FOC-1/2/3` 断言；回滚 = revert 步 4 commit 回内嵌面板 |
| `workspace_id` 数据流误删（痛点二）[B7] | **不会 409**：空值后端回落（pipeline.py:93-95），抓包断言「仍携带」证伪不了误删。真实回归面是建对话响应 `res.workspace` 回填丢失（ChatView.tsx:448-451） | §3.2 保留清单 + `WS-1` 断言（workspace 404 时建对话成功且回填）；409 仅在非空不一致时触发（pipeline.py:94-96），不作本步门禁 |
| 轮次跳转卡下线（[B9]，决策已定版，不再悬空） | 长对话跳轮入口丢失 | **删除不迁移**（§2.2）：回底职责由 textarea 侧新增 Ctrl+End（§7.5）+ 既有「回到底部」浮钮（`:2122-2123`）承担；`jumpToTurn:1371-1374` 随卡一并删，其唯一调用点（轮次卡 `:1862`）同步删除；`scrollElCentered` **保留**（`:748` QuestionCard 定位在用），`B9-1` 断言覆盖 |
| 提炼经验键盘退化（[S4]） | 现状键盘可达（`:2612-2638`），改版若仅留指针路径即功能退化 | distill 已定版为 `/` 列表第 10 项（§3.6），键盘可达；后续任何移出列表的改动须同 PR 更新本表 |
| 回滚 | — | 每步独立 commit（沿用仓库 feat 风格）；任一步验收不过，revert 该步 commit 即回到上一步全绿状态；ui.ts 的 navCollapsed 为纯新增字段，回滚无数据迁移 |

---

## 12. 验收总表（全部落地后一次性复核）

1. 六个改造点在页面上逐一点检：导航可折叠且仅剩图标 / 工作区框消失 /
   左上图标下拉可达会话与作品 / 常驻参数栏消失 /
   「手动打开」消失 / 浮层在输入框上方且 ↑↓ 滚动跟随；
   键盘全路径可走（[B4]）：Ctrl+. 折叠 → 开历史（焦点搜索框）→
   ↓ 进首行 → ↑↓ 移行 → Enter 选中回入口按钮 → 输入 @ → ↓ 跟随 →
   Enter 确认回 textarea → Esc 关浮层，均有确定落点（§7.2/§7.4）。
2. `npm run build`、`npm run typecheck` 绿（`npm --prefix tools run …`）；
3. 新增 `tools/test_frontend_redesign.cjs` 全编号断言绿（§9.1）+
   既有 `tools/test_workbench_browser.cjs` 与后端测试绿（回归）[B8]；
4. 320px、768px、1440px 三档宽截图巡检无溢出；
5. 关键词：`wwp-nav-collapsed` 全文唯一（`ww-nav` 零命中）。

---

## 附：与用户六条的对应关系速查

| 痛点 | 处置 | 章节 |
|---|---|---|
| 一 导航可收缩仅留图标 | 采纳，另加 Ctrl+. 与持久化 | §3.1 |
| 二 删工作区框 | 采纳（数据流保留） | §3.2 |
| 三 左上角图标下拉 | 采纳，入口位置改良为主区左上角 | §3.3 |
| 四 删常驻参数栏 | 删形态，内容收纳至参数 Popover | §3.4 |
| 五 删手动打开按钮 | 采纳，入口由工具条图标承担并修复残符 | §3.5 |
| 六 浮层 + 滚动跟随 | 采纳，另按 D2/D3 做 combobox 留焦与单动作行 | §3.6 |

---

## 13. 审核意见处理对照

### 13.1 Blockers [B1]-[B10] 定版落点

| # | 问题 | 定版（章节） |
|---|---|---|
| B1 | 触发/插入：按钮非光标插入、整稿覆盖、detectTrigger 不看光标 | §1.2 更正 + §3.5（光标插入规则、两按钮迁移、行级光标解析）+ §3.6 触发段索引替换 |
| B2 | Radix 焦点/受控/Esc 双处理未定版 | §3.6 呈现层与焦点定版七条（受控 open、modal=false、onOpenAutoFocus preventDefault、Anchor、Escape 单点、InteractOutside 规则、选区恢复）+ §7.3 更正 |
| B3 | listbox 自相矛盾、次动作二选一悬空、经验区去向缺失 | §3.6 单动作定版（Alt+Enter+触屏 tabIndex=-1 次按钮，已知偏差明示）+ 经验/技能编辑脚注定版 |
| B4 | 历史下拉键盘规格错误（非模态无陷阱）且路径缺失 | §7.3 更正 + §7.4 roving tabindex 定版路径表 |
| B5 | includeArchived 语义误述 + ⋯ 层级/原生对话框未交代 | §3.3 新增 `histShowArchived`（两套过滤互不干扰）+ ⋯ 同层 Portal 与 inline 操作定版 |
| B6 | 持久化键矛盾、移动端快捷键守卫缺失 | §2.1/§4.1/§4.2 统一 `wwp-nav-collapsed`；<768 Ctrl+. 禁用不写状态不加类 |
| B7 | workspace_id 409 口径与后端矛盾、验证无效 | §1.3/§3.2/§11 更正（空值回落 pipeline.py:93-95）；验证改 `WS-1`（查询空时建对话+回填） |
| B8 | §9/§12 验收不可执行（既有脚本无相关断言、无落点命令） | §5/§9 新建 `test_frontend_redesign.cjs` + 全编号断言与确切命令；axe 改手动读屏（仓库未装，不作门禁） |
| B9 | 轮次跳转下线依据不实（Ctrl+End 打字不可达）且决策悬空 | §2.2 定版删除不迁移 + §3.6/§7.5 textarea Ctrl+End 补位，`B9-1` 断言 |
| B10 | --pop-z 60 与 z-40 自相矛盾、引用方式缺失 | §2.4 删表行改定版：值 40、类名 `z-[var(--pop-z)]` 写死，禁止 z-60 |

### 13.2 Suggestions 采纳情况

| # | 建议 | 处置 |
|---|---|---|
| 1 | 禁 scrollIntoView，只调内层 scrollTop 并断言外层不变 | **采纳**（§3.6 滚动定版 + `SCR-1`） |
| 2 | 行号小漂移随落地修正 | 采纳为落地要求：本版引用行号以复核日 grep 为准，常驻栏起行更正为 :2391 |
| 3 | Esc 逐卡区分（Question 跳过终结 / Confirm 收起） | **采纳**（§4.3/§7.1/§10 更正引用） |
| 4 | 根容器 h-[calc(100dvh-7rem)] 与 320px 挤压、复用 isCoarsePointer | **采纳**（§6 细则 + `RSP-1`） |
| 5 | `--cmd-w` 改 `min(320px, calc(100vw - 16px))` | **采纳**（§2.4） |

### 13.3 第三版处理（6 blockers + 4 suggestions）

| # | 问题 | 定版（章节） |
|---|---|---|
| B3' | button 嵌 button 非法 HTML | §3.6 改定版：行基底 div(option) + 主/次并列兄弟按钮（沿现状 ChatView.tsx:2559-2566），activedescendant 初版指向主按钮 id（已被 R-1/B4'' 推翻，现行以行 option id 为准） |
| B1' | / 移行首插入吞整行 + 光标移动无重解析 | §3.5：/ 插入改「行首空白才插入、否则拒绝」；解析双路触发（onChange 读 selectionStart + onSelect）；triggerEnd 同步/作废守卫（§3.6 第 6 条） |
| B2' | Anchor 两备选未定、triggerEnd 失效、onCloseAutoFocus 互斥 | §3.6：Anchor 只用父容器 div（`:2475`），删 form 备选；triggerEnd 守卫三则；§4.3/§11：onCloseAutoFocus 仅历史下拉，命令浮层走 closePanels |
| B8' | §9.0 命令含不存在文件 + 占位符 | §9.0 更正：枚举真实六个 py 测试文件；新脚本自举定版（--port 0、WWP_CHROME 回落、fake model、.venv python 守卫），命令无占位符 |
| B5' | Popover 嵌 Popover 误关 + 基座二选一 + DOM 序未定 | §3.3：基座定版 DropdownMenu + onInteractOutside 豁免内层 Portal；DOM 顺序定版（搜索框→首行→…→复选框/新建末尾，复选框进 Tab 序（第四版更正）） |
| B6' | aria-activelabel 无效字面量与唯一语境矛盾 | §10 删除该句，定版指向 activedescendant |

Suggestions 处置：S1 行号统一 :2391（容器起行）/:1689（coarse 分支）—采纳；
S2 §2.2 已点名清理 `jumpToTurn` 调用链（`scrollElCentered:748` 保留）—采纳；
S3 步4 补 `KEY-1/KEY-2/TRG-2` 断言—采纳；S4 提炼经验退化登记 §11 并保留键盘路径—采纳。

### 13.4 第四版处理（6 blockers + 4 suggestions）

| # | 问题 | 定版（章节） |
|---|---|---|
| B1' | §3.3 DOM 序两套互斥 + Ctrl+A 断路键无 §7.4 行 + ⋯ Tab 路径冲突 | §3.3 只保留一套 DOM 序（搜索框→行→复选框→新建，复选框进 Tab 序），删 Ctrl+A；§7.3/§7.4 路径改一致（⋯ tabIndex=-1 快捷键呼出、复选框 Space 原生切换） |
| B2' | §3.6 脚注「Tab 可达」与 §7.2 旧句、§7.3 Tab 拦截矛盾 | §3.6：脚注明示仅指针/触屏、删「Tab 可达」；distill 进列表第 10 项键盘可达；§7.2 删笼统旧句，两按钮可达性分述 |
| B5'' | DropdownMenu 依赖未申报 + `[data-state]` 豁免过宽 | §1.4/§5/§8 正式新增 `@radix-ui/react-dropdown-menu`（实测 package.json 仅 react-dialog）；豁免收窄为 `closest('[role="menu"]')` |
| B1'' | @ 按钮光标插入与 (^|\s)@ 解析互斥、INS-1 断言不成立 | §3.5 @ 插入与解析对齐：仅 @ 前为行首/空白可插入，否则拒绝（weakHint）；INS-1 改空格后草稿并新增 `INS-1b` 拒绝断言 |
| B4'' | activedescendant 落位指向 button 与规范不符 + distill 误植句 | §3.6 改向行 div(option) id；删「Alt+Enter 同样适用于 distill」误植句；A11Y-1 据此断言 |
| B9' | §9.0「无占位符」名不副实 + 裸 python | §9.0：后端改 `$PWD/.venv/bin/python`；既有 e2e 用 `$WWP_CHROME`（脚本约定变量名）并删本机诊断路径；新脚本 WWP_CHROME 未设回落 channel:chrome（溯源 test_workbench_browser.cjs:73-78） |

Suggestions：S1 删 DOM 序残句代码块—采纳；S2 步5 补 `HIST-0` 轮次卡零节点—采纳；
S3 `onComposerKeyDown` 行段统一 :1666-1699—采纳；S4 弱提示通道定版 weakHint（ChatView.tsx:129/2292）并 INS-1b/INS-2 断言文本—采纳。

### 13.5 第五版处理（独立评审 6 条 + 建议类）

| # | 问题 | 定版（章节） |
|---|---|---|
| R-1 | §10「始终指向主按钮 id」与 §3.6/A11Y-1 互斥 | §10 改为指向行 div(option) id，与 §3.6/§9 `A11Y-1` 一致 |
| R-2 | 宽度三处互斥 + `--radix-popover-trigger-width` 无命中 | §2.4/§3.6/§6 统一为一条公式 `min(var(--radix-popper-anchor-width), calc(100vw - 16px))`；变量名以已装 react-popper 实测（`dist/index.js:199`）为准；Content max-height 再引 `--radix-popper-available-height` [建议4] |
| R-3 | onSelect 重解析回路 + 段中替换尾巴未定 | §3.5 新增 `suppressSelectRef` 抑制开关、段中替换「只换 [triggerStart,光标)、尾巴保留」；§3.6 closePanels 同步吞 select |
| R-4 | Tab/Alt/Home-End 拦截点与分支序未定，Currrent handler 误触 | §3.6 新增第 4 条唯一拦截点分支序七项（IME→Esc→Alt+Enter→Enter→↑↓→Tab→Home/End），Alt 支插 Enter 前；§7.2 表与步 4 `TAB-1/KEY-1/KEY-2` 断言同步 |
| R-5 | ⋯ inline 输入焦点/层级一笔带过 | §3.3 定版 `onSelect preventDefault` 旁路 Menu、输入框留 Portal 自获焦、↑↓ 转发、Esc 逐层；DropdownMenu 与参数 Popover 同挂 `z-[var(--pop-z)]`；§7.4/HIST-3 补键盘断言 [建议3] |
| R-6 | §9 无种子、IME-1 无测法、步序错位 | §9.0 新增种子定版（真实 create/send API）与 CDP `Input.imeSetComposition` 测法；步 3/步 4 拆分：先解析后浮层，`TRG-1` 步 3 只测查询词、浮层断言归步 4 |

建议类：S1-WS 断言改「bind 携带回填 workspace_id」有区分度（§3.2）；S2 heroOnly 入口落 hero 标题行左侧（§3.3）；S3 z 同挂与步5 层级断言（§3.3/§9）；S4 available-height 变量（§3.6）；§1.3 与 §3.2 workspace 口径统一为保留（R6）。
