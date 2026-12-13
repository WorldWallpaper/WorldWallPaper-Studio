# 工作台前端状态层补齐方案（路由 / 服务端状态 / 客户端状态）

- 范围：`tools/workbench-web`（React 19 + TS + Vite 6 SPA）与 `tools/package.json`（依赖声明）。
- 硬约束（本方案全程遵守）：不换框架，保持 React + Vite + Tailwind + shadcn/Radix；
  后端接口与 `studio/` 数据契约不变；不改后端 Python 与 preview 原生页。
- 目标形态：路由层（类型化 hash 路由模块）+ 服务端状态层（TanStack Query）+ 客户端状态层（Zustand，仅装真值类状态），
  `lib/client.ts` 收缩为纯 fetch 封装，`ChatView.tsx` / `PipelineDetailView.tsx` 不再各自维护加载/轮询/失效逻辑。
- 本方案只描述施工步骤，不含已执行测试的结果；每阶段验收命令由施工与脚本统一执行回填。

## 1. 现状核查（先读代码的结论）

### 1.1 路由层：App.tsx 手写 hash 解析

- 解析入口 `parseRoute`：`tools/workbench-web/src/App.tsx:28-57`。职责包括：
  去 `#`、按 `?` 切 query、逐对 `decodeURIComponent`（失败回退原文，`:33-40`）、
  `subId` 解码失败回退原文（`:41-47`，注释明确「畸形 percent-encoding 不能白屏」）、
  旧深链 remap `#pipeline/<id>` → `chat` 视图（`:49-51`）、未知 section 回落 `chat`（`:56`）。
- 监听与导航：`hashchange` 监听 + 滚动回顶（`App.tsx:67-77`）；同 hash 再次 `navigate` 时不触发
  `hashchange`，改为本地 `setRoute` + `refreshTick++`（`App.tsx:89-97`）——这是现有「刷新」语义的一部分，
  迁移时必须保留等价行为（见 §5）。
- 路由 state 挂在 App：`route/demo/dark/toastMsg/refreshTick/prefill` 五个 `useState`
  （`App.tsx:60-65`），以 props 往下传：`navigate`、`notify`、`refreshTick`、`prefill`、
  `stageHint`、`skillHint`（`App.tsx:182-201`）。
- 已发现死参数：`stageHint` 在 `ChatView.tsx:153,162` 仅声明、从未被读取（对 ChatView 全文检索
  `stageHint` 仅命中声明两行）。而 `#chat/<id>?stage=...` 仍在被生成（`PipelineHubView.tsx:148`、
  `CatalogView.tsx:94,110,138`），`?stage=` 解析保留在 `App.tsx:116`。迁移时删 prop、留解析，行为不变。
- 服务方式约束：后端只对 `/`、`/studio/` 与 `/studio-api/`、`/studio-media/` 路径响应，其余路径返回
  未处理（`tools/workbench/server.py:184-185`），静态分发只从 `tools/workbench/dist` 取 `/studio/` 下文件
  （`server.py:248-252`）；构建 `base: "/studio/"`，产物输出到 `../workbench/dist`
  （`tools/workbench-web/vite.config.ts:7,17-22`）。**任何 History 路由方案都会与此冲突**（刷新/直达子路径 404），
  这是 §3.1 选型的否决项。
- 构建产物 `tools/workbench/dist/**` 在 git 跟踪中（`git ls-files` 可见），即「部署 = 提交 dist」，
  每阶段验收构建都会产生 dist 变更，须随该阶段一并提交（也是回滚单元的一部分，见 §6）。

### 1.2 数据层：lib/client.ts 手写 fetch 封装

- 仅两个函数：`studioGet`（`client.ts:290-295`）与 `studioPost`（`client.ts:297-310`）；
  非 JSON 响应（如 HTML 错误页）被转成明确错误信息（`client.ts:279-288`，这一保护要保留）。
- `studioPost` 每次都先 `GET session` 再带 `_studio_token` 提交（`client.ts:298,305`）：
  一次会话里每个 POST 多一次 session GET，且并发 POST 会重复拉取。服务端 token 是进程内随机值，
  经 `GET /studio-api/session` 下发（`server.py:113,199-200,212-224` 双通道校验：
  `_studio_token` 或 `X-Studio-Request: 1` 头 + Origin/Sec-Fetch-Site）。
- 调用面：`studioGet/studioPost` 在 src 内共约 91 处命中（ChatView 29、PipelineDetailView 32、
  SkillsView 9、ConfirmCard 6、TrendsView 6、其余视图各 2 处），全部是「组件内 async 函数 +
  `setX(next)`」的手写模式，没有缓存、没有去重、没有统一失效。
- 关键的失效语义现在靠手写纪律维持，且已经出现过坑：
  - 详情 mutation 普遍返回新 `WpDetail` 并整表替换本地 view（含新 `token`），token 过期会
    让后续 approve 必然 Conflict——`ConfirmCard.tsx:76-100,120-137` 专门做了「提交前 flush 草稿
    拿新鲜 token」的自愈，`PipelineDetailView.tsx:94-107` 与 `ChatView.tsx:1967-1979` 双写
    `view` 时还有序号 guard（`PipelineDetailView.tsx:82-84` 的 D-M11、ChatView 的 `viewSeqRef`）。
  - 全局刷新靠 `refreshTick` prop：App 顶栏刷新按钮 `setRefreshTick(t+1)`（`App.tsx:175`），
    各视图把 `refreshTick` 放在 effect 依赖里整表重拉（Hub `PipelineHubView.tsx:59-76`、
    Catalog `CatalogView.tsx:35-39`、Trends `TrendsView.tsx:49-51`、Skills `SkillsView.tsx:130-169`、
    Detail `PipelineDetailView.tsx:109-112`、ChatView `ChatView.tsx:398-403`）。
  - 轮询有三套手写实现：ChatView 详情指纹轮询 1600ms 且预览打开时暂停
    （`ChatView.tsx:453-503`，指纹含 token/running/queue/steps，`:460-472`）；
    PipelineDetailView 详情 token 轮询 1600ms（`:119-140`）；Trends 刷新中 3000ms 轮询到终态
    （`TrendsView.tsx:55-70`）。另有 1s 计时器只驱动「等待秒数」文案（`ChatView.tsx:505-512`）。
- 发送链路是命令式状态机而非普通请求：`agent_gateway/prompt` 带 `AbortSignal`
  （`ChatView.tsx:933-945`），停止走 `abortRef`（`:246`）；发送前对账 `reconcileTurn`
  先 GET 会话再决定重发（`:1087-1109`）。这部分不是「查询」，不能被 Query 的自动重试吞掉，
  迁移时只换读路径与缓存写入点（见 §4.3）。

### 1.3 状态层：全是组件 useState，含 localStorage 真值

- `ChatView.tsx`（2721 行）声明约 40 个 `useState`（`:166-230`）+ 约 25 个 `useRef`（`:231-258`），
  其中多枚 ref 是 state 的镜像（`convIdRef/draftRef/activeWidRef/...`，`:239-245`，
  同步 effect 在 `:260-264`）。状态可分五类：
  1. 服务端状态：`works/view/conversations/convMessages/workspace/skills`（`:166-172,217`）——应归 Query；
  2. 会话真值：`convId/activeWid/draft/localTurns/skillRefs/attachments/activeQuestion`，
     且 `draft` 与 `localTurns`(outbox) 已按会话桶落 localStorage（`:78-131` 的 key 规则、
     `:274-295` 的写入点、上限 50 条/桶 `:119-131`）——重挂载靠读 LS 恢复（`:433-438`）；
  3. 纯 UI 瞬态：`atOpen/slashOpen/*Query/*Hi/stickBottom/unreadBelow/showPreview/histIdx`（`:202-230`）；
  4. 时间线装饰：`partialSynthetic/partialErrors/confirmNotes/toolCallsByRow/placeholderSteps`（`:190-201`），
     代码注释明确其为本地-only、不跨设备（`:193-199`）；
  5. DOM/控制型 ref：滚动、焦点、AbortController、序号、定时器（`:231-258`）——必须留在组件内。
- `PipelineDetailView.tsx`（2022 行）：外壳 `view/step` 与加载/轮询在 `:74-140`；
  五个阶段子组件（`PlanningStage:376`、`ConceptStage:964`、`ImplementationStage:1220`、
  `TaggingStage:1716`、`ArchivedStage:1933`）各自持有表单草稿，规划表单带 dirty 守卫：
  脏时轮询/刷新不得覆盖表单，仅在 `view.token` 变化且未脏时同步（`:402-414`），
  step 切换/卸载时 flush 保存（`:86-92,428-439`）。**这套守卫是业务正确性而非样式，不能在迁移中丢失。**
  它只被 ChatView 内嵌引用两处（`ChatView.tsx:23,1967-1980`），没有独立路由落点，
  因此「详情数据层」必须与 ChatView 的读路径一起迁移、一起验收。
- 既有 localStorage 键全清单（迁移必须字节兼容，禁止改键名/格式）：
  `wwp-draft:<bucket>`、`wwp-outbox:<bucket>`（ChatView `:79-80`，bucket 为 convId 或 `pending`）、
  旧键 `wwp-draft` 一次性迁移（`:98-105`）、`wwp-qedit:<id>`（`:1647,1656,1664,1676`）、
  `wwp-confirm:<wid>`（`:445` 的恢复读点与 `:2323` 的写入键组装点）、
  `wwp-active-work`（`:626` **只写不读**：全仓 src 内无对应的 `getItem`，浏览器脚本仅在
  `test_workbench_browser.cjs:45` 用它清残留；阶段 6 决策见 §4.4）、
  `wwp-qcustom:<questionId>`（`QuestionCard.tsx:9,17-18`，其读写不在 ChatView 内），
  另：`convId/activeWid` **不落 LS**（仅 draft/outbox 按桶落盘，`:78-131`），
  重挂载恢复靠 wid effect 按作品在会话列表中匹配后回填 `convId`
  （`:565-585`，守卫 `!convIdRef.current`）——此事实决定 §4.4 的 store 边界（评审 B5），
  `wwp-draft:replaced:<bucket>`（`ChatView.tsx:2426,2456`）。
- App 级状态：`dark`（`App.tsx:62,79-81`，当前不持久化）、`toastMsg`（`:63,205-212`，4.2s 自动消失）、
  `demo`（`:61,73-75`，来自 session）。
- 现有验收覆盖：浏览器 E2E `tools/test_workbench_browser.cjs` 走完整链路
  「新对话立项 → 规划卡 → 概念图 → 实施测试 → 定稿卡 → 成品库」（脚本头注 `:1-2`），
  且显式断言深链 `#chat/#pipeline/#trends/#catalog/#skills` 落点（`:49-62,156-161`）、
  灵感带到对话的 prefill（`:55-62`）、零 pageerror（`:41-43,163`）；
  它以 `--demo-dir` 临时数据起服务（`:24-28`），依赖同级 Hub 仓的样例包（`:96,127`，
  可用 `WWP_HUB_ROOT` 覆盖，`:13`）。`tools/package.json` 现有 scripts 只有 `dev/build`
  （`tools/package.json:4-7`），**没有 typecheck 脚本**，`tsc` 二进制在 `tools/node_modules/.bin` 中存在。

## 2. 目标与非目标

目标：
1. 路由解析收敛为单一模块（`lib/router.ts`），深链语义与现状逐字等价，额外补齐 `?`/`=` 的健壮性（§5）。
2. 所有服务端状态统一经 TanStack Query 读取与失效，终止 `refreshTick` 全局广播与三套手写轮询；
   mutation 返回的新 `WpDetail` 统一走 `adoptDetail` 写缓存，杜绝双写与陈旧 token。
3. 客户端全局状态只装「真值」：App 的 toast/主题/prefill 通道、ChatView 的会话真值；
   瞬态 UI 与时间线装饰留组件，表单草稿留 `PipelineDetailView` 子组件。
4. 每一步行为等价、可独立验收、可单独回退（一步一提交，含 dist 与 lockfile）。

非目标：不改后端与数据契约；不做 History 路由；不引入 SSR/构建改造；不拆分
`ChatView` 的发送状态机成独立文件（本轮只换状态归属，行为代码留在原处，见 §4.4）；
不给 `dark` 等现有内存态新增持久化（避免顺手改变行为）。

## 3. 选型决策（取舍理由与被否方案）

### 3.1 路由：保留手写 hash 路由并类型化增强（`lib/router.ts`）

| 方案 | 结论 | 理由 |
| --- | --- | --- |
| 保留 hash + 抽取 `lib/router.ts`（选中） | ✅ | 服务端只认 `/`、`/studio/`（`server.py:184,248-252`），hash 路由是唯一与现部署零冲突形态；现有深链语义（`#pipeline/<id>` remap 等）已在生产使用多年语义稳定，问题不在路由本身而在它埋在 215 行的 App.tsx 里不可测、不可复用。 |
| react-router（HashRouter 形态） | ❌ 被否 | 需 `basename`、`#pipeline/<id>` 必须先 remap 成 chat 再匹配，等于在库外面再写一层旧解析；且现有 `navigate(string)` 调用面约 20 处（Hub/Catalog/Trends/Skills/Detail/ChatView 内 `navigate(...)` 与 `href="#..."` 混用，如 `CatalogView.tsx:110`），迁库收益只是换皮，风险却在最高频路径上。不选。 |
| TanStack Router | ❌ 被否 | 类型化路由的收益在本应用只有 5 个 section、1 个 subId 时无法摊薄；其 hash history 方案同样要自写旧深链 remap 与 `<a href>` 桥接。团队已在 §3.2 引入 TanStack Query，但那是数据层，不构成顺带引入路由库的理由。 |
| History 路由（任意库 Browser 模式） | ❌ 否决 | 会破坏服务端路径白名单（`server.py:184-185`）：`#/pipeline/x` 之外的一切子路径直达/刷新即落空。改服务端不在本轮允许范围。 |

`lib/router.ts` 的职责边界：仅做纯函数 `parseHash(hash) -> ParsedRoute` 与
`buildHash({section, subId?, query?}) -> string`（产物**带 `#`**、对 subId/query 值 `encodeURIComponent`）。
`navigate` 与 `buildHash` 的协议写死为**半程协议**，两端各就一半：

- 调用点一律写 `navigate(buildHash(...))`，`buildHash` 产物带 `#`；
- App 的 `navigate` 收带 `#` 字符串，内部去掉既有逻辑里「再拼 `#`」的一步
  （现 `App.tsx:90` 的 `"#" + nextHash.replace(/^#/, "")` 改为归一化 trim 后直接使用），
  同 hash 判定与 `parseHash` 重算、滚动回顶保持不变。

（评审 B6）此处纠正上一版的错误表述：`navigate` 本身从不调用解析函数——解析只发生在
`hashchange` 回调与初始化（`App.tsx:60,69`）。buildHash 化后解析侧零改动，
受影响的只是产链侧。现有调用点传的是**已编码**字符串
（如 `` `chat/${encodeURIComponent(wid)}` ``，`PipelineDetailView.tsx:151`），
buildHash 化时必须同步改为传原始 id，否则二次编码（`%` 变 `%25`）。
`<a href="#...">` 直出点不走 navigate，直接把模板改为 `href={buildHash(...)}`；
调用点全量枚举见阶段 1（`rg 'navigate\(|href='` 口径）。

### 3.2 服务端状态：TanStack Query v5（`@tanstack/react-query`）

选中理由：
- 本应用的服务端状态问题正是 Query 的主场：按作品 id 的详情查询、列表查询、会话查询彼此独立，
  现状靠 `loadSeqRef/viewSeqRef/convSeqRef` 三处序号 guard 防旧响应覆新写
  （`PipelineDetailView.tsx:82-84,99-107`、`ChatView.tsx:337-342,383-396`）——Query 的 key 天然隔离，
  且自带请求去重与取消语义，可直接删掉这批手写 guard（详情与 Hub 两处随阶段 4 删除；
  `reconcileTurn` 内 convSeq 一处评估后处置，见阶段 7）。
- mutation 后服务端返回整表新 `WpDetail` 是本应用的既有契约（Detail 内 20+ 处
  `studioPost<WpDetail>(...)` 后 `applyView(next)`，如 `PipelineDetailView.tsx:431-437,943-948,1910-1917`；
  ChatView 同形态见 `:655-685,1997-1999`）。Query 范式下这正对应 `onSuccess` 里
  `setQueryData(detailKey, next)`——一个 `adoptDetail` 帮助函数收口全部写入点，
  token 永远来自最新服务端响应，从根上消除 §1.2 的陈旧 token 类故障。
- 轮询三处手写（§1.2）统一为 `refetchInterval` 条件函数；列表与详情共享缓存后，
  Hub/Catalog 共用的同一份 `pipeline/list` 不再各拉各的（现状 Hub 与 Catalog 各自
  `studioGet("pipeline/list")`，`PipelineHubView.tsx:61`、`CatalogView.tsx:36`）。

被否方案：
- SWR：能力足够，但其生态与 TanStack 的迁移路径（mutation 失效、结构共享、开发者工具）对本应用的
  「mutation 返回整表」模式更对位；且团队在后端 Python 侧更熟悉 TanStack 家族的 key 规范。
  更关键的是否决重复引入另一套缓存心智——二选一时选 TanStack Query。
- 继续手写 fetch 增强（在 `client.ts` 上加缓存 Map）：等于重写轮询/去重/失效/错误重试，
  且每加一个视图就多一处纪律风险；91 处调用面下不划算。不选。

版本：取当期与 React 19 兼容的 v5 大版本（`^5`），精确版本由 `tools/package-lock.json` 锁定并随阶段 2 提交；
安装时以 npm peer 校验通过为门禁（peer 不合则停在本阶段处理，不降级 React）。

`lib/client.ts` 在新架构下的定位：**只做传输层**，保留 `studioGet/studioPost` 签名、非 JSON
错误保护（`client.ts:279-310`），session 单例按评审 B7 校准为**模块级 promise**：

- `fetchSession()` 内部保存 `let sessionP: Promise<Session> | null`；首次调用发起 GET 并存 promise，
  在途/成功期间复用；**promise 被reject 时必须在 catch 中先 `sessionP = null` 再向上抛**
  （否则单例会永久持有已 reject 的 promise，之后每次 POST 都必失败）。
- `studioPost` 照常带 `X-Studio-Request: 1` 头与 `_studio_token` 字段一并发起（`client.ts:304-305`）。
  服务端是**双通道**放行（评审 B7）：`_studio_token` 校验通过 **或** trusted_headers
  （X-Studio-Request 头 + Origin/Sec-Fetch-Site 组合）任一成立即可（`server.py:212-223`）；
  因此 token 单例失效并不必然导致 403，**禁止按「失效即 403」的假设编写自动重试逻辑**。
- **错误对象须携带 status（评审 N3）**。现状 `studioGet/studioPost` 抛出的只是
  `new Error(body.error || ...)`（`client.ts:293,308`），不带 HTTP status，
  调用层无从区分 403 与业务错误。故明文要求：两个函数在 non-ok 抛错时给 Error 附加
  `status` 字段（或导出 `StudioAuthError` 子类），形如
  `Object.assign(new Error(msg), { status: resp.status })`，签名与文案不变；
  消费方（如 ConfirmCard 的 H2 自愈路径 `ConfirmCard.tsx:156-168`）可据此读到 status，
  但本轮不顺手改其错误分支。
- **POST 本身失败禁止自动重试**（发送类请求重发可能双写，ChatView 状态机本就把
  「结果未知」当一等状态处理，见 `settleUnknown` 调用链 `ChatView.tsx:946-953`）。
  token 相关处理只做一件事、且条件写死：**当 POST 抛出的 Error 满足
  `status === 403` 且 `message` 命中 `server.py:223` 的文案
  「无法确认提交来自当前工作台」时**，把 session 缓存置空（`sessionP = null`），
  供下一次 POST 重新拉取；当前这次 POST 不重发，用户按原有错误路径处理
  （H2 自愈的重试是用户可见的显式重试、不是 client 层自动重发）。
  之所以要 status 与文案双条件：`server.py:262` 的 403 来自 `PermissionError` 的兜底分支，
  来源不止鉴权一处（如 `:189` 的 Host 校验也抛 `PermissionError`），只看 status 会误清
  与 token 无关的连接问题（评审 N3）。
- 仅当 session **GET 本身**失败、且 POST 尚未发出时，才允许清缓存后重拉一次 token 再发
  （此时无双写风险；此条与上条互补，覆盖单例请求失败时整批 POST 的前置场景）。

### 3.3 客户端状态：Zustand v5（`zustand`），仅装真值状态

选中理由：接入成本最低（单 `create()`、选择器订阅、无 Provider 样板），
且天然提供 `getState()`——可替代 ChatView 中草稿类镜像 ref（`draftRef/localTurnsRef`，
`ChatView.tsx:242-243`）的同步 effect（`:260-264` 中对应行），异步回调统一读最新值，
消灭一类过期闭包 bug；`convId/activeWid/activeQuestion` 的镜像按 §4.4 边界 1 留组件不受影响。

被否方案：
- Redux Toolkit：样板与概念重量对当前约 6 个全局真值状态过重。不选。
- Jotai / Valtio：原子化模型更细，但团队读图成本更高，且与「按域分 store」的直觉不符。不选。
- 仅用 React Context：跨重挂载真值用 Context 需自建 reducer + 持久，容易把服务端状态混进来。本轮 Query 已接管服务端状态、store 只装真值，Context 方案省下的依赖不值得自写一致性逻辑。不选。

边界总原则（§4.4 展开）：**服务端状态一律不进 Zustand**（防双真值源）；
**不使用 Zustand `persist` 中间件接管 `wwp-draft:/wwp-outbox:`**——现有手写 LS 逻辑
（桶迁移、上限淘汰、损坏 JSON 丢弃，`ChatView.tsx:82-131`）已处理边界，按原样抽到
`lib/stores/draftStorage.ts`，键名与格式不变，回滚时零数据风险。

## 4. 目标架构

### 4.1 Query 层（`src/lib/query.ts`，新增）

QueryClient 默认值（本地单用户工作台，保守取向）：`retry: 1`、`refetchOnWindowFocus: false`
（避免窗口聚焦时与手写轮询叠加打爆本地服务）、`staleTime` 按查询逐个声明（下表），
`gcTime` 取默认。`staleTime` 不全局拉长：详情/会话类真值数据要第一时间新鲜，列表可短缓存。

| Query Key | QueryFn（复用 client.ts） | staleTime | 轮询/说明 |
| --- | --- | --- | --- |
| `['session']` | `fetchSession()`（单例 promise） | `Infinity`（进程内 token 不变） | App 的 demo 标记改读此查询（替 `App.tsx:73-75`） |
| `['workspace']` | `pipeline/workspace` | 60s | ChatView `:401` 读点迁移 |
| `['skillsList']` | `skills/list`，**queryFn 内归一化**：`Array.isArray(r) ? r : (r.items ?? [])` | 60s | ChatView `:402`（读 `.items` 并带数组兜底）与 SkillsView `:163`（按裸数组用）返回形状不一（评审非阻断 1），归一后统一为数组 |
| `['evolution']` | `evolution/list` | 30s | SkillsView `:163` |
| `['skillOne', skillId]` | `skills/one?id=` | 30s，`skillId==='new'` 时 disabled | SkillsView `:147`；灌入规则见下（评审非阻断 2） |
| `['pipelineList']` | `pipeline/list` | 15s | Hub/Catalog/ChatView works 三处合并一份（`PipelineHubView.tsx:61`、`CatalogView.tsx:36`、`ChatView.tsx:315`） |
| `['detail', wid]` | `pipeline/detail?id=` | 0 | 轮询见 §4.3；mutation 经 `adoptDetail` 写此 key |
| `['conversations']` | `pipeline/conversations` | 10s | ChatView `:326`；pin/rename/archive/delete 后失效 |
| `['conversation', cid]` | `pipeline/conversation?id=` | 0 | ChatView `:339,1103` 的读点；key 隔离替代 `refreshConvMessages` 内的 `convSeqRef`（`:337-342`）。注意 `reconcileTurn` 的对账读经它自己的命令式 GET + seq（`:1100-1105`），不走此查询（见规则 3） |
| `['trends']` | `trends/list` | 15s | `refreshing` 时 `refetchInterval: 3000`（替 `TrendsView.tsx:55-70`） |
| `['adbDevices']` | `pipeline/adb-devices` | 30s | `PipelineDetailView.tsx:1251` |

失效与写入规则（全仓统一，禁止各视图自创）：
1. mutation 返回新 `WpDetail` → `adoptDetail(queryClient, next)`：
   `setQueryData(['detail', next.id], next)` + 失效 `['pipelineList']`、`['conversations']`；
   若 mutation 的载荷带 `conversation_id`（如会话 pin/rename/archive/delete 影响的会话本体）
   或该作品在当前组件中正打开（cid 由 ChatView 组件状态持有，§4.4 边界 1、评审 B5 方案 (a)），
   调用方必须**先**执行 `invalidateQueries(['conversation', cid])`，再在同一 tick 失效其它 key，
   让派生 effect 经查询更新自然重跑——不依赖外部「当前会话」注册表。
2. mutation 不返回详情（pin/rename/archive/delete、trends 动作、skills 保存、
   evolution 开关/删除/保存）→ 只失效对应 key 前缀（如 `['conversations']`、`['trends']`、
   `['evolution']`+`['skillsList']`），不再整页 `refreshTick`。
3. 发送类（`agent_gateway/prompt`）**不进 `useMutation`**：保留命令式调用与 AbortController
   （`ChatView.tsx:933-956`），因为 settle/对账/状态机消费在外层，Query 的自动重试语义有害无益。
   settle 的缓存写入须按下表等价映射 `settleTurn` 现行顺序（`:772,820-845`），不得只写两个 key 就了事：

   | 现行 settle 步骤 | Query 等价写入（顺序不变） |
   | --- | --- |
   | `setConvMessages(sans)`（`:772`，含 partial 合成行消费的前置） | `setQueryData(['conversation', cid], {...prev, messages: sans})` |
   | `if (res.view) setView(res.view)`（`:820`） | `adoptDetail(view)`（内部规则 1） |
   | `newWid` 分支 `changeActiveWid + rememberWork + loadView(newWid)`（`:822-825`） | `changeActiveWid/rememberWork` 保留为 ChatView 组件 ref+state 命令式（评审 B5 采方案 (a) 后阶段 6 也不迁移，见 §4.4）；`loadView` 的拉取由 `fetchQuery(['detail', newWid])` 取代**并等待**（保留 `await`，等待本身不再需要数据副作用）；随后 `adoptDetail(取回值)` |
   | `res.pending_interaction` 时 `loadView(newWid \|\| activeWid)`（`:827`） | 同上：`fetchQuery` 等待 + `adoptDetail` |
   | `await loadWorks()`（`:843`，仅 current 分支内） | `invalidateQueries(['pipelineList'])` 并**等待完成**（现行 `await` 是「拉完再返回」、settle 后续 `pumpQueue`（`:846`）依赖其落定；默认失效不等拉取，须 `refetchQueries` 或 await 其 promise，语义逐字一致） |
   | `await loadConversations()`（`:845`，分支外恒执行） | 同上：`invalidateQueries(['conversations'])` 并等待完成 |

   读路径侧的另一半同等重要（评审 B4）：`refreshConvMessages` 除
   `setConvMessages` 外还有三个副作用，只换读不接这三个副作用，迁移后合成行重复、
   unknown 气泡不消、问题卡不重建。规则新增为：**ChatView 内新增一条派生 effect，
   订阅 `['conversation', cid]` 的查询数据，数据引用变化时按原序执行三件事**（原函数
   `ChatView.tsx:334-374`）：

   1. 过滤已被服务端确认的 `partialSynthetic` 行（原 `:345-347`）；
   2. 清理 tail 窗口内已被服务端确认的 `failed/unknown/stopped` 局部气泡并回写 outbox LS
      （原 `:350-358` 的 `commitTurns(..., outboxKeyFor(target))` 不变）；
   3. 从尾部 assistant 消息重建 `activeQuestion`（原 `:359-368`，守卫
      `!activeQuestionRef.current` 保持）。

   其触发面须覆盖 `refreshConvMessages` 的现行全部调用方：会话切换点击（`:1705`）
   改为 `fetchQuery(['conversation', cid])`（取数即触发派生 effect），
   以及 settle 的规则 1 等价写入（写缓存即触发）。`reconcileTurn` 的对账 GET
   （`:1103`）是命令式一次性读、且带独立 seq（`:1100-1105`），**不进 Query、原样保留**；
   它命中服务端时走 `removeTurn`（`:1120-1133`）的现行路径，不经派生 effect——
   两条路径职责不同，不得合并（派生 effect 只消费「当前会话查询数据」，
   对账消费的是「指定 turn 的快照读数」）。

`['skillOne', id]` 灌入规则（评审非阻断 2）：现状每次 `refreshTick` 变化都重灌编辑器
本地态冲掉未保存编辑（`SkillsView.tsx:147-169` 的 effect 依赖 `[skillId, refreshTick]`）。
迁移后顶栏刷新 = 全失效（§4.1 规则 4），灌入 effect 依赖查询数据引用后必然同理重灌——
**声明保留此语义、不借迁移收紧**（收紧需另行产品决策）：effect 依赖
`['skillOne', id]` 的数据引用，变化即按现行代码灌入 `detail/name/body/refBodies`。
但须留一条手查项：带未保存编辑时点顶栏刷新，确认编辑被冲掉的提示文案与现状一致
（如无提示则照实保持，收敛留后续轮次）。
4. 顶栏刷新按钮 = `queryClient.invalidateQueries()`（全失效重拉），
   等价于现 `setRefreshTick` 的用户可见语义（`App.tsx:175`、`PipelineDetailView.tsx:112` 的拉取链）；
   同 hash `navigate` 的旧「再点刷新」语义（`App.tsx:91-93`）映射为同样的一次全失效。

### 4.2 路由层（`src/lib/router.ts`，新增）

- `ParsedRoute` 类型不变（`App.tsx:22-26` 的 `{section, subId, query}`），`parseRoute` 原样搬入并补两处健壮性：
  query 按**首个** `?` 切分、键值按**首个** `=` 切分（现行 `split("?")` 解构与 `split("=")` 解构会吃掉
  第二个分隔符后的内容，属潜伏截断；改为 `indexOf` 切分是超集行为，旧链接不回退）。
- 畸形 percent-encoding 回退原文的 try/catch 一字不改（`App.tsx:35-39,43-47`），并增加
  `%25` 已解码保护说明：`buildHash` 只编码一次，调用点不得预编码（见 §3.1）。
- `#pipeline/<id>` 的 remap 保持**解析期 remap、不回写 URL**（现状 URL 条保持 `#pipeline/<id>`，
  `App.tsx:49-51`）：刻意不做 `replaceState` 规范化，避免用户分享/书签里的旧链被改写後
  再被其他版本客户端误读；主动跳转到对话由调用点经 `buildHash({section:'chat', subId: wid})`
  产出（`PipelineDetailView.tsx:151` 处，评审 B6 后口径）。
- `App.tsx` 保留 `navigate/navigateWithPrefill` 两个函数与其语义（`App.tsx:89-105`）：
  `navigateWithPrefill` 的「不重挂载 ChatView、走稳定 prop 通道」约束（注释 `App.tsx:100-102`）
  在阶段 6 后映射为 uiStore 的 `prefill + consumePrefill`（§4.4），语义不变。

### 4.3 详情轮询统一（`useLiveDetail`，位于 `query.ts`）——评审 B1/B2/B3 修订

**单一驱动源（B1）**。ChatView 与内嵌 PipelineDetailView 读的是同一个
`['detail', wid]` 查询；Query 语义下任一 observer 的 `refetchInterval` 都会驱动整个查询的
refetch，所以「两边各传 polling 开关、互相停掉对方」在 Query 模型里**不成立**。
现状互斥实际是靠两个独立 `setInterval` 的存在性：ChatView 的轮询 effect 依赖含 `showPreview`、
预览打开时整体 return（`ChatView.tsx:453-454,503`），内嵌 Detail 自有 interval 接管
（`PipelineDetailView.tsx:119-140`）。Query 模型下把这句话翻译为**唯一的驱动规则**：

**定版（评审 N4，删除上一段已作废的描述）**：不再有任何 per-observer `poll` 布尔贡献
interval 的说法（该机制与函数式判定互斥）。全应用只有一个驱动规则，全部 observer 共用同一函数：

**取舍写死：ChatView 是常驻驱动源，Detail 实例不贡献独立 interval；`refetchInterval` 为函数式判定。** 理由：
ChatView 的轮询带指纹门与 `placeholderSteps` 派生（`:460-496`），是详情实时性的真正消费者；
Detail 的轮询只是 token 同步（`:131-136`），在同一查询下是冗余的。落法：

  `refetchInterval: (query) => isLiveDetail(query.state.data) && !detailPreviewOpen(query.state.data?.id) ? 1600 : false`

其中「预览开合」是 ChatView 的组件本地态（`showPreview`，声明 `:229`、切换按钮 `:1957`、
渲染门 `:1965`），不在 Query cache 里，函数签名拿不到它。故用模块级标志桥接，载体与写入点写死（N4）：

- **标志载体**：`src/lib/query.ts` 导出模块级变量与存取函数，如
  `let _previewOpen = false; export const setDetailPreviewOpen = (v: boolean) => { _previewOpen = v; };`
  及内部读函数 `detailPreviewOpen(_wid?)`（单作品工作台，当前实现可忽略 wid 参数、仅作防串台占位，
  注释写明单作品语义）；`useLiveDetail` 的 `refetchInterval` 函数读该标志。
- **写入点一（开合变化）**：ChatView 内新增 effect，
  依赖 `[showPreview]`（声明 `:229`、切换点 `:1957`），体为
  `setDetailPreviewOpen(showPreview)`；
- **写入点二（卸载复位）**：ChatView 卸载 cleanup 中 `setDetailPreviewOpen(false)`
  （与现有卸载类 cleanup 同处挂载 effect，防标志残留导致回来后函数式判定恒假）。

任何 observer（ChatView 本体或内嵌 Detail 实例）都传同一个函数式 `refetchInterval`，
Query 内部对同一查询只维护一个计时器，整个应用同一时刻**只有一个** detail interval 在跑
（多 observer 取最小值但同查询单计时器，此为 Query 内建语义）。

「预览开时谁驱动」至此定版：**函数式判定返回 false 的间隙由 Detail 的挂载补位行为覆盖**——
Detail 挂载即以 `staleTime: 0` 触发一次 refetch，且其子组件的在跑任务（规划/概念图/实施）
完成后本就靠 §4.1 规则 1 的 `adoptDetail` 写缓存更新 UI，不依赖预览内轮询；
预览内唯一依赖轮询的场景是「外部（其他端/后台任务）在预览打开期间推进状态」，
原 Detail interval 会跟随而新模型下预览期间无轮询——**此分叉须在阶段 4 验收时实证**：
开预览后在外部触发任务推进，观察步骤/状态是否最终一致（允许滞后到关预览后的一次 refetch，
但不得永久停在旧状态）；若实证不一致，不回退到双驱动，改为 Detail 实例贡献
`refetchInterval: 1600` 并删除函数式判定（仍满足单计时器，同时保留互斥语义：
Detail 存在期间 ChatView 的函数式判定读 moduleFlag 返回 false，两路不并发）。
此分支二选一在施工阶段 4 的验收结论里落定，写入提交说明。

验证方法（B1 要求）：网络面板计数——构造「作品在跑 + 预览开合切换」场景，
在预览开与关的各 10 秒窗口内数 `pipeline/detail` 请求次数：
- 预期：任一窗口内请求节奏为单一 1600ms 节拍（≈6 次/10s），两个窗口**不叠加**
  （不出现 ~3 次/10s 的双速）。或代码级断言：grep 确认全仓只有 `useLiveDetail`
  一处 `refetchInterval` 赋值，`setInterval` 在详情路径为 0（阶段 7 rg 门禁）。

**指纹门（B2）**。Query v5 的 `queryFn` 上下文**没有** prevData 参数，在 queryFn 内无法返回旧引用。
正确落点二选一，写死取第一（更声明式）：

  `structuralSharing: (oldData, newData) => !oldData || fingerprint(oldData) === fingerprint(newData) ? (oldData ?? newData) : newData`

  其中 `!oldData` 守卫不可省（评审 N4）：首屏无旧数据时 `fingerprint(undefined)` 会在读
  `v.record.threads` 时抛错，须先判空直接采用 newData。

`fingerprint` 原样移植现行实现（含 queue 文本、steps 计数、running 标记，`ChatView.tsx:460-472`），
供 `['detail', wid]` 查询统一使用；ChatView 与 Detail 读到的引用因此同涨同稳，
`placeholderSteps` 改为对查询数据的纯派生（从最新 running 消息计算，替 `:488-496` 的 state 写入）；
renderRows memo（`:1359` 起）依赖数据引用不变，无实质变化时不再重渲染。

**pollErr（B2）**。背景 refetch 失败时 Query 保留旧 data、`status` 仍为 `success`、`isError` 为
false——上一版「由 isError 派生」不成立。横幅改以 **`failureCount > 0`** 派生
（Query v5 observer 结果含 `failureCount`，自上次成功后连续失败计数）：
`pollErr = query.failureCount > 0`，成功一次即归零。横幅文案与位置保持
（`ChatView.tsx:2026-2030` 的「状态刷新暂时失败，正在重试」）。

**step 跟随（B3）**。现行三条 step 同步路径，迁移后必须各有落点，缺一即阶段面板错位：

1. 初次加载：`setStep(null)` 后 `load()` 内 `setStep(data.record.stage)`（现
   `PipelineDetailView.tsx:106,110`）→ 外壳 effect：`wid` 或数据首次到达（`data` 由
   undefined 变有值）时 `setStep(null)` 复位、数据就绪后灌入 `data.record.stage`；
2. 轮询推进：stage 变化时跟随（现 `:133-135`）→ 同一外壳 effect 监听
   `data?.record.stage`：**stage 真变化时**才 `setStep(stage)`，同 stage 的轮询刷新不碰 step；
3. 手动跳步：子组件 `onUpdated(next, nextStep)` 后 `setStep(nextStep)`
   （`:243-285` 四处，含 approve 跳概念图 `:948`、approve-concept 跳实施 `:1204`、
   manual-override 跳 tagging `:1689`、confirm-catalog 跳 archived `:1917`）→
   保留 `onUpdated` 的跳步分支（接受 `nextStep` 参数后本地 `setStep`），
   但数据写入改为 `adoptDetail`（见阶段 4 改写）；外壳 effect 以「stage 是否真变化」为闸，
   手动选中的 step 在数据 stage 未变时不被轮询覆盖（手动点阶段 tab 同理，
   现 `currentStep` 与 `activeStage` 的双轨 `:147-150` 语义完整保留）。

PipelineDetailView 的 token 同步（`:131-136` 在数据层）由 Query 数据替换覆盖，
子组件 `view.token` 依赖的 dirty 守卫 effect（`:405-414`）保持原样不改。
阶段 4 手查项新增：跑动中外部推进 stage（或等本轮任务自然推进阶段）后，
确认阶段面板自动跳转；手动切到往期阶段后等下一轮轮询，确认 step **不**被拉回当前 stage。

### 4.4 客户端状态层（`src/lib/stores/`，新增）

| Store | 装什么 | 来源（现位置） | 不装什么 |
| --- | --- | --- | --- |
| `ui.ts` | `dark`、`toastMsg`（+`notify()` 稳定函数）、`prefill`（+`setPrefill/consumePrefill`） | `App.tsx:61-65,99-105` | 路由本身（仍由 hash 驱动）、`refreshTick`（死后由 Query 失效替代） |
| `chat.ts` | **仅装带 LS 桶恢复路径的二字段**：`draft`（声明 `:176`，桶键 `wwp-draft:<bucket>`）、`localTurns`（声明 `:181`，桶键 `wwp-outbox:<bucket>`）。恢复路径：`:78-131` 的 key/persist 纯函数 + `:433-438` 挂载恢复。写回走 `draftStorage`（原 `:274-295` 签名） | 两者均有按会话桶落盘（`ChatView.tsx:79-80` 键规则、`:433-438` 重挂载恢复），故模块单例残留与 LS 恢复同义 | `skillRefs`（`:216`）、`attachments`（`:218`）、`queueEdit`（`:219`）、`histIdx`（`:230`）、`sendError`（`:173`）、`convId`（`:174`）、`activeWid`（`:170`）、`activeQuestion`（`:220-224`）—— **评审 N1 二选一写死：选 (a) 只装二字段，其余七者留组件**（见边界 1、1b） |
| `draftStorage.ts` | LS 读写纯函数：`readDraftKey/writeDraftKey/readOutbox/writeOutbox/migrateLegacyDraft/bucketOf/draftKeyFor/outboxKeyFor` + `wwp-qedit:` 键函数 | `ChatView.tsx:78-131,1645-1676` 原样抽取 | 不变键名、不变格式、不变 50 条淘汰策略；`wwp-active-work` 现状**只写不读**（`:626` 写、全仓无 `getItem`），阶段 6 决策：删此写入（零行为差）或原样保留——**保留**（零风险，且浏览器脚本 `:45` 有清残留逻辑，不动） |
| 不建 store | `PipelineDetailView` 的 `step/simOpen/zoomItem/briefModal/jobFilter/jobQuery` 与五阶段表单草稿 | `PipelineDetailView.tsx:74-80,391-400,981-983,1241-1248,1728-1736` | 留组件 `useState`：离开页面即失效是正确语义，全局化反而引入跨作品串扰 |
| 留 ChatView 组件 | `convId`（`:174`）、`activeWid`（`:170`）、`activeQuestion`（`:220-224`）、`skillRefs`（`:216`）、`attachments`（`:218`）、`queueEdit`（`:219`）、`histIdx`（`:230`）、`sendError`（`:173`）、全部时间线装饰态、DOM/控制型 ref | `useState` 原位保留 | 上述八字段中前七者卸载即归零是正确语义——进单例 store 会跨 section 残留污染发送载荷（评审 N1，见边界 1b） |

两条关键边界决策：
1. **重挂载语义不得漂移（评审 B5 落定为方案 (a)）**。实查现状（`ChatView.tsx:78-131`）：
   只有 draft/outbox 按会话桶落 LS（`wwp-draft:<bucket>`、`wwp-outbox:<bucket>`），
   `convId/activeWid` **不落 LS**，靠 wid effect 按作品在服务端会话列表中匹配一个未归档会话回填
   （`:565-585`，守卫「`!convIdRef.current` 才回填」）。若把 `convId/activeWid` 放进 Zustand，
   切走再回来（或回访另一个作品）时模块单例里残留的旧 `convId` 会让回填守卫恒假，
   新作品被错配到旧会话桶、draft/outbox 读到别人的桶——**这正是单例 store 与现守卫的根本冲突**。
   因此写死方案 (a)：`convId/activeWid/activeQuestion` 留 ChatView 组件 `useState`（含原五枚镜像 ref
   中 `convIdRef/activeWidRef/activeQuestionRef`，`:239-244`，与同步 effect `:260-264` 一并保留）；
   `chatStore` 只装 draft/localTurns——此二者是仅有的带 LS 桶恢复路径的真值，单例残留与
   卸载后 LS 重读完全同义（评审 N1 选 (a) 落定，见边界 1b）。
   切走 section 再回来，ChatView 卸载、仅靠 LS 恢复 draft/outbox（`:433-438` 注释确认此设计），
   时间线装饰态（`partialSynthetic` 等）重置——此生命周期全程不变。
   `activeQuestion` 的 dismissed/answered 中间态同样只活在内存、留组件，跨重挂载时由
   §4.1 规则 3 的派生 effect 按服务端消息重建（`:359-368` 同义）。
1b. **其余五字段为何也不进 store（评审 N1）**。逐字段实查（行号按现状声明处）：
   - `skillRefs`（`:216`）：纯组件态，由 `skillHint` effect 追加（`:420-422`），卸载即丢；
     若入单例 store，残留的技能引用会被下一作品的发送带走——`dispatchTurn` 发送载荷
     直接读 `turn.skillRefs`（`:941`），insertTurn 时从该 state 拷入每条 turn
     （`:963,977`），串扰会静默发生；
   - `attachments`（`:218`）：同上，随每条 turn 快照进入载荷（`:942,978`），单例残留即
     跨作品把上一个作品的附件带进新会话的发送；
   - `queueEdit`（`:219`）：组件内存真值；另有 `wwp-qedit:` LS 键仅是队列编辑的防抖落盘，
     不是组件态的恢复语义（恢复读点在 `:1656,1664` 的渲染期惰性读），进 store 只会让未存编辑跨卸载残留；
   - `histIdx`（`:230`）：与 `histRef`（`:249`，形如 `{key: 桶, idx, active}`）的桶键状态成对，
     桶键由内存 ref 持有（组件级、卸载重置），单独把 `histIdx` 放进单例会使二者脱钩、
     草稿历史导航的桶判定错乱；
   - `sendError`（`:173`）：纯报错文案，跨作品残留只会显示无关错误。
   故评审 N1 二选一写死为 **(a)**：`chatStore` 只装 `draft/localTurns`，五者留组件，
   无需字段级重置规则；阶段 6 手查以「切作品后首条发送不带前作品的 skillRefs/附件、历史导航桶正确」兜底验证结论。
2. **镜像 ref 部分退役、部分留守**。进 store 的草稿类字段（draft/localTurns）改为选择器订阅渲染、
   异步回调用 `useChatStore.getState()` 读最新值，`draftRef/localTurnsRef`（`:242-243`）及其
   同步 effect 随写通道（`writeDraft/commitTurns`，`:274-284`）的 store 化一并删除；
   `convIdRef/activeWidRef/activeQuestionRef` 按边界 1 继续留组件（发送状态机
   `stillCurrent/currentBucket` 等对 `convIdRef` 的读取点
   `:266,723-728` 不变）。Abort/dispatched/lock 留 store 模块普通变量，不参与订阅。
   发送状态机函数（`insertTurn/dispatchTurn/settleTurn/reconcileTurn` 等，
   `ChatView.tsx:697-1109`）本轮**留在 ChatView 组件内**只换读写通道（localTurns 经 store、
   view/conversation 经缓存），函数拆分留待后续单独一轮。

`notify` 改造：`ui.ts` 导出稳定的 `notify(msg)`，各视图不再接 `notify` prop
（现状每次渲染由 App 传入 `setToastMsg`，`App.tsx:186,194-200`），调用点文案与时机不变；
`ConfirmCard` 的 `onResolved/onViewRefreshed` 回调契约保留（`ConfirmCard.tsx:36-44`），
ChatView 侧实现改为 `adoptDetail`。

### 4.5 目标文件图

```
src/main.tsx            +QueryClientProvider
src/App.tsx             路由/外壳（改用 lib/router.ts；session/resume 走 Query）
src/lib/router.ts       新增：parseHash / buildHash（纯函数）
src/lib/query.ts        新增：QueryClient 工厂、keys、全部 useQuery 钩子、adoptDetail、useLiveDetail
src/lib/client.ts       改造：fetcher + fetchSession 单例去重（签名不变）
src/lib/stores/ui.ts    新增：dark/toast/prefill
src/lib/stores/chat.ts  新增：ChatView 草稿真值二字段（draft/localTurns；其余字段归属见 §4.4 边界 1/1b）
src/lib/stores/draftStorage.ts 新增：LS 纯函数（原样抽取）
src/views/*.tsx         逐个视图换读路径/失效（按阶段）
src/components/ConfirmCard.tsx  微调：回调改 adoptDetail；其兜底 studioGet 改 fetchQuery（:161-165）
src/components/QuestionCard.tsx 不动（wwp-qcustom 键逻辑原样）
```

## 5. 旧深链兼容策略

原则：解析语义逐字冻结（`App.tsx:28-57` 为准），只在两处做超集健壮化（首 `?`、首 `=`，§4.2）。
下列每行都必须在阶段 1 验收、阶段 7 终验时人工走一遍（浏览器验收脚本已覆盖其中五条，见右列）。

| 深链形态 | 落点（与现状一致） | 依据 | 浏览器脚本覆盖 |
| --- | --- | --- | --- |
| 空（无 hash、`#`） | chat 空对话 | `App.tsx:29` 默认 `chat` | `#chat` 等价路径 `:49-50` |
| `#chat` | chat | `App.tsx:52` | `:49` |
| `#chat/<wid>` | chat 载入该作品 | `App.tsx:53` + ChatView `:424-431` | 间接（创建后同页） |
| `#chat/<wid>?stage=<stage>` | chat（stage 被解析但现不参与渲染） | `App.tsx:116`；ChatView 未读（死 prop，阶段 1 删除传递，见 §1.1） | 否，需人工 |
| `#chat?skill=<id>` | chat 且 skill 加入引用 | `App.tsx:117` → `ChatView.tsx:420-422` | 否，需人工 |
| `#pipeline` | 作品库 Hub | `App.tsx:55` | `:51-52` |
| `#pipeline/<wid>` | **remap 到 chat/<wid>**（URL 不改写） | `App.tsx:49-51` | 否，需人工 |
| `#pipeline/`（空 subId） | Hub | `App.tsx:55`（subId 空走 hub 分支） | 否，需人工 |
| `#trends` / `#trends/<id>` | 热点列表 / 单条，未找到显示提示卡 | `TrendsView.tsx:103-114` | `#trends :56-57`（列表） |
| `#catalog` | 成品库 | `App.tsx:52` | `:156-157` |
| `#skills` | 技能中心 | `App.tsx:52` | `:160-161` |
| `#skills/<id>`、`#skills/new` | 技能编辑/新建 | `SkillsView.tsx:130-146,172-176` | 否，需人工 |
| 未知 `#foo/<x>` | 回落 chat（subId=x，ChatView 按 wid 尝试载入，失败提示） | `App.tsx:56` | 否，需人工 |
| 任意路径含畸形 `%`（如 `#chat/%`、`#chat/%E4%B8`、`?skill=%zz`） | 不白屏：解码失败用原文继续解析 | `App.tsx:35-39,43-47` | 否，需人工（阶段 1 新增手查项） |
| 带多余 `?`/`=`（如 `?skill=a=b`） | 健壮化后取全量值 `a=b`（超集，不回退） | §4.2 新规则 | 否 |

兼容性附加约束：
- `navigate`/`buildHash` 协议：阶段 1 在 §3.1 半程协议下改造（调用点传原始 id 经
  `navigate(buildHash(...))`、href 直出点直用 `buildHash`），调用点三类枚举与
  `SkillsView.tsx:230` 编码收紧声明见阶段 1；产出的 hash 须与旧拼法逐字一致
  （含两处 href 直出：`CatalogView.tsx:110`、`TrendsView.tsx:264`；`SkillsView.tsx:230` 为唯一声明例外）。
- 同 hash 再次导航触发刷新（`App.tsx:91-93`）：映射为 Query 全失效（§4.1 规则 4），
  并保留 `parseRoute` 重算；校验点是「连续点击当前导航项不应无响应、且不应重复挂载 ChatView」。
- `hashchange` 回滚到顶（`App.tsx:70`）保留在 App 监听中；
  ChatView 内部时间线滚动是容器级（`helpers.ts:97-108` 的 `scrollContainerTo`），两者不混。

## 6. 分阶段迁移（每步独立验收、独立回退）

通用门禁（每阶段必跑，命令在 `tools/` 目录下）：
`npm run build`（现有脚本 `tools/package.json:6`，产物写 `tools/workbench/dist`）、
`npm run typecheck`（阶段 0 新增）、
`node tools/test_workbench_browser.cjs`（仓库根运行；需同级 Hub 样例或 `WWP_HUB_ROOT`，
`test_workbench_browser.cjs:9,13,96,127`；脚本自起 `--demo-dir` 临时服务 `:24-28`）。
阶段验收时构建产物 dist 一并提交（§1.1）。

### 阶段 0：基线护栏（无行为变更）

- 改动：`tools/package.json` 增加 `"typecheck": "tsc --noEmit -p workbench-web/tsconfig.json"`。
- 动作：跑一次 build + typecheck + 浏览器验收，记录基线结果；
  若 typecheck 存在既有错误，登记清单（路径+行号）作为后续阶段的「只许减少、不许新增」门禁，
  本阶段不顺手修复无关错误。
- 验收：基线三命令可复现；记录写入阶段提交说明。
- 回滚：还原 `tools/package.json` 一行。

### 阶段 1：路由模块抽取 + 调用点去预编码（行为等价）

- 新增：`src/lib/router.ts`（`parseHash`/`buildHash`，含 §4.2 的两处超集健壮化，
  其余逻辑与 `App.tsx:28-57` 逐字对应，含畸形编码回退）。
- 改动：`src/App.tsx` 删除内联 `parseRoute` 改引模块（`hashchange` 逻辑不变；
  `navigate` 按 §3.1 半程协议改为收带 `#` 产物，拼 `#` 一步去除）；
  全部调用点按 `rg 'navigate\(|href='` 全量枚举改造，分为三类（评审 B6）：
  - **navigate 型（带 id，改为传原始 id 经 buildHash）**：
    `PipelineHubView.tsx:148`（`chat/<id>?stage=`）；
    `TrendsView.tsx:91,152,241,280`（`chat/` 与 `trends/` 两种形态）；
    `PipelineDetailView.tsx:151,229`（`chat/<wid>`）；
    `SkillsView.tsx:360,391,481,549`（`skills/<id>`）；
    `CatalogView.tsx:94,138`（`chat/<id>?stage=archived`）。
  - **navigate 型（纯 section 级，无 id，改为 `navigate(buildHash({section}))` 保持一致）**：
    `PipelineHubView.tsx:107,110,138`、`CatalogView.tsx:60`、`TrendsView.tsx:109,117,318`、
    `SkillsView.tsx:180,330`（含字面量 `skills/new`，subId=`new`）、
    `PipelineDetailView.tsx:166`（`catalog`/`pipeline` 条件）、
    `ChatView.tsx:1959`（`pipeline`）、`ChatView.tsx:2709`（`skills`）。
  - **`navigateWithPrefill` 协议（评审 N2 补列，上一版漏）**：签名与内部转发一并改收带 `#` 产物：
    - 调用点 `TrendsView.tsx:317`（``navigateWithPrefill("chat", pre)``，评审 N2 指出上一版
      阶段 1 清单只列了同处 `:318` 的 else 分支 `navigate("chat")`、漏了 `:317`）
      改为 ``navigateWithPrefill(buildHash({section:'chat'}), pre)``；
      同块的 else 分支（`:318` 的 `navigate("chat")`）一并改 `navigate(buildHash({section:'chat'}))`；
    - App 内签名 `App.tsx:99` 的 `navigateWithPrefill(hash: string, text)` 改名义为
      `navigateWithPrefill(hashWithSharp: string, text)`，内部直接 `navigate(hashWithSharp)`
      （`App.tsx:104`），不再经 `navigate` 的拼 `#` 路径；
    - `navigate` 归一口径写死（`App.tsx:89-97` 同步改）：入参**必须带 `#`**，
      先 trim 首 `#` 再统一拼回恰好一个 `#` 参与同 hash 判定（`App.tsx:91`），
      杜绝入参双形（`'#chat'` 与 `'chat'`）并存导致同 hash 误判——半程协议两端
      （调用点的 `buildHash` 产物、href 直出）全程带 `#`，双形入口在归一层被收敛为单形；
    - TrendsView 的 prop 类型声明（`:28,34` 的 `navigateWithPrefill?: (hash, text) => void`）
      可不改名，但注释写明入参为带 `#` 的 buildHash 产物。
    此条并入阶段 1 深链手查：**灵感「带到对话」prefill 链路回归**
    （浏览器脚本 `:55-62` 已覆盖该链路，须在本阶段回归确认无 `#` 双形后同 hash 判定与预填仍正常）。
  - **href 直出型（不走 navigate，模板改为 `href={buildHash(...)}`）**：
    `CatalogView.tsx:110`（`#chat/<id>?stage=archived`）、
    `TrendsView.tsx:264`（`#trends/<id>`）；侧边导航的 section 链接
    （`App.tsx:135` 的 ``href={`#${item.key}`}``）改为 `href={buildHash({section: item.key})}`
    以统一口径（产物逐字相同）。
  - **声明**（评审 B6）：`SkillsView.tsx:230` 的 ``navigate(`skills/${saved.id}`)``
    现状**未编码** `saved.id`——buildHash 化后由 `encodeURIComponent` 编码，属**有意收紧**，
    并入本阶段产链改造一起做。此收紧只影响「含 URL 特殊字符的技能 id」一类存量数据，
    而同文件其余四处早已编码，产链形态由此统一；深链验收时含 id 的技能保存后跳回编辑页须可达。
  删除未用的 `stageHint` prop 传递（`App.tsx:116,189`、`ChatView.tsx:153,162`，见 §1.1），`?stage=` 解析保留。
- 验收：build + typecheck（无新增）+ 浏览器脚本（覆盖五条深链与全链路，含 `:55-62` 的
  带到对话 prefill 链路——N2 要求回归）+
  §5 表中人工项逐条手查（`#pipeline/<wid>`、畸形 `%`、 `#skills/new`、同 hash 复点导航、
  以及「灵感带到对话」后确认预填文案落入输入区且当前 hash 与侧边导航高亮一致——双形 `#` 会在此处现形）。
- 回滚：单提交 revert；无状态/数据变更。

### 阶段 2：Query 地基 + client.ts 收缩（行为等价）

- 改动：`tools/package.json` 增加 `@tanstack/react-query`（`^5`，lockfile 锁定，React 19 peer 校验通过）；
  新增 `src/lib/query.ts`（QueryClient 工厂、§4.1 的 key 表与默认策略）；
  `src/main.tsx` 包 `QueryClientProvider`（`main.tsx:6-10`，StrictMode 保留）；
  `src/lib/client.ts` 增加 `fetchSession()` 单例去重（`studioPost` 改用之，签名与错误处理不变，§3.2）；
  `src/App.tsx` 的 demo/session 读取改走 `['session']` 查询，顶栏刷新在此时同时保留
  `refreshTick++` 并**追加** `invalidateQueries()`（双轨，过渡期老视图仍吃 tick）。
- 验收：build + typecheck + 浏览器脚本；另在浏览器网络面板确认
  「连续两个 POST」只发出一次 session GET（现状每次一发，`client.ts:298`）。
- 回滚：revert 提交（含 lockfile）即摘依赖；`client.ts` 的单例可独立保留（纯优化、无行为差）。

### 阶段 3：只读列表视图接 Query（Hub / Catalog / Trends 列表 / Skills 列表）

- 改动：`PipelineHubView.tsx`、`CatalogView.tsx` 改读 `['pipelineList']`（派生 `stacks`/分组逻辑由缓存数据计算，
  `PipelineHubView.tsx:64-73` 的自动切 tab 规则保留在组件内）；`TrendsView.tsx` 改读 `['trends']`，
  3000ms 终态轮询改 `refetchInterval`（`TrendsView.tsx:53-70` 的取消与终态语义保留）；
  `SkillsView.tsx` 列表段改读 `['evolution']`+`['skillsList']`、`skills/one` 改 `['skillOne', id]`
  （`SkillsView.tsx:147-169`；`new` 的本地初始表单不变，编辑器本地态不动；灌入规则与顶栏刷新重灌语义见 §4.1 节末）；
  `['skillsList']` 的 queryFn 按 §4.1 表做数组归一化（后端裸数组与 `{items}` 双形状同吃）。
  **refreshTick prop 在本阶段一并删除**（评审 B8 选项一：随阶段 3 删，不留死 prop 到阶段 5）：
  删三视图及 SkillsView 的 `refreshTick` 形参声明与 effect 依赖
  （`PipelineHubView.tsx:43-49,76`、`CatalogView.tsx:24-28,39`、`TrendsView.tsx:30-36,51`、
  `SkillsView.tsx:82-87,169`），并删 App 侧对应传参（`App.tsx:194,196,198,200` 中
  Hub/Trends/Catalog/Skills 四处）。本阶段后 `refreshTick` 仅剩 ChatView 与
  PipelineDetailView 两处传参链（`App.tsx:187` → `ChatView.tsx:1971` →
  `PipelineDetailView.tsx:63,70,112`），阶段 5 删尽（见阶段 5）。
- 验收：build + typecheck + 浏览器脚本；人工核查四页直达/切换/顶栏刷新，
  以及 `#trends/<不存在 id>` 仍显示提示卡（`TrendsView.tsx:105-114`）、
  带未保存编辑时点顶栏刷新确认 `skillOne` 重灌语义与现状一致（§4.1 节末手查项）。
- 回滚：按文件 revert 对应视图（含被删的 prop）；Query 基座保留。

### 阶段 4：详情读路径统一（ChatView + PipelineDetailView 只换读与 adopt）

- 改动：`src/lib/query.ts` 补 `['detail', wid]`、`['conversations']`、`['conversation', cid]`、
  `['workspace']` 与 `useLiveDetail`（§4.3：单一驱动源、structuralSharing 指纹、
  `failureCount` 派生 pollErr、三条 step 同步落点）；
  `ChatView.tsx` 的 `loadWorks/loadConversations/loadView` 及首屏拉取（`:313-396,398-403`）
  与详情轮询（`:453-503`）改为读查询，`view/works/conversations` 的 `useState` 删除改为查询数据派生；
  **双写环整体删除**（评审 B9，上一版「保留回调形态」作废）：
  - `PipelineDetailView` 删 `onViewUpdated` prop 与内部 `applyView` 的双写
    （声明 `PipelineDetailView.tsx:65,72`、回调体 `:94-97`、两处 applyView 调用
    `:105,132` 与回环注释 `:103-105`），全部改由 `adoptDetail` 写同一缓存；
    其内全部 `studioPost<WpDetail>` 收尾点（`:196-201` 起共 20+ 处）统一经 `adoptDetail`，
    子组件 `onUpdated(next, step?)` 的**跳步**半边保留（`nextStep` 时本地 `setStep`，`:243-285` 四处）、
    数据半边改 adopt；
  - `ChatView.tsx:1972-1979` 的 `onViewUpdated={(v)=>{viewSeqRef.current+=1; setView(v); loadWorks();}}`
    回调删除（内嵌 Detail 不再回传 view，改读同一缓存）；`viewSeqRef`（`:237`）随本阶段删除
    （评审 B9：不留到阶段 7）；
  - `loadSeqRef`（`PipelineDetailView.tsx:84`）与 `PipelineHubView.tsx:56` 的 load 序号 guard
    随各自读路径失效在本阶段删除（`loadSeqRef` 的三处判据 `:102,130` 一并消失）。
  **`refreshConvMessages` 的三副作用落派生 effect**（评审 B4、§4.1 规则 3）：
  `refreshConvMessages` 函数本体删除，订阅 `['conversation', cid]` 数据的派生 effect 按原序承担
  partialSynthetic 过滤（`:345-347`）、已确认气泡清理+outbox 回写（`:350-358`）、
  activeQuestion 重建（`:359-368`）；其两处触发面（会话切换点击 `:1705` 改
  `fetchQuery(['conversation', cid])`、settle 的 §4.1 规则 3 等价写入）见 §4.1。
  `convSeqRef` 在此只删 `refreshConvMessages` 内的用途（`:337,340`），
  `reconcileTurn` 内的 seq（`:1100-1105`）原样保留至阶段 7 评估（对账 GET 不走 Query，
  该 seq 是它唯一的迟到响应防护，不得在本阶段连带删除）。
  `ConfirmCard.tsx` 的 `onViewRefreshed` 侧改为 `adoptDetail`（组件 prop 契约不变，
  `:36-44,82-100,120-137`），其失败兜底 `studioGet`（`:161-165`）改 `fetchQuery(['detail', id])`。
  **不动**：发送状态机骨架、settle 的规则 3 等价顺序替换之外、对账命令式读、
  PlanningStage 表单守卫与 flush、阶段子组件内部逻辑。
- 验收：build + typecheck + 浏览器脚本全链路（这是最关键的一关：立项→规划卡→概念图→实施→定稿）；
  人工核查（评审 B1/B3/B4 增补，浏览器脚本不覆盖的分叉必须人看）：
  - **单一驱动源实证**（B1）：跑动中作品开/关预览各 10 秒，网络面板数 `pipeline/detail`
    请求节奏为单节拍（约 6 次/10s、不叠加出双速）；外部分支（预览开启期间外部推进任务）后
    关预览，确认状态最终一致（落定 §4.3 的二选一分支并写入提交说明）；
  - running 期步骤文案滚动更新（指纹派生 placeholder，`ChatView.tsx:488-496` 同义）；
  - **step 跟随三路**（B3）：外部推进 stage 后面板自动跳；手动切到往期阶段后等下一轮轮询，
    step 不被拉回；approve 跳步（规划→概念图→实施）仍正确；
  - **派生 effect 三副作用**（B4）：partial 完成后合成行不再重复出现；
    unknown 气泡在刷新会话数据后被消解且 outbox LS 不残留；切回合后问题卡由服务端消息重建；
  - 规划表单输入中途保存不被轮询覆盖（`PipelineDetailView.tsx:405-414` dirty 场景）、
    确认卡附言输入不被查询刷新回滚（`ConfirmCard.tsx:76-80` 语义）、
    轮询失败时「状态刷新暂时失败」横幅仍出现（`failureCount` 派生，`ChatView.tsx:2026-2030` 同义）。
- 回滚：回退本阶段提交（读路径与 adopt 一起退）；`client.ts` 与列表查询不受影响；
  无数据格式变更，LS 键不变。

### 阶段 5：写路径全量收口 + 删除 refreshTick

- 改动：`TrendsView.tsx` 的 adopt/ignore/restore/refresh/settings（`:82-101,200,379`）改 mutation +
  失效 `['trends']`；`SkillsView.tsx` 的 save/save-reference/toggle/delete/distill/save-rule
  （`:224-232,407-428,577,632`）改失效 `['evolution']`/`['skillsList']`/`['skillOne', id]`；
  `ChatView.tsx` 的 conversation pin/rename/archive/delete（`:1828-1884`）改失效 `['conversations']`
  （delete 是当前会话时的本地清理 `setConvId/setView/...`（`:1872-1884`）保留为本地语义、
  且 `convId/activeQuestion` 按 §4.4 仍在组件内，阶段 6 不迁移；
  顺序为先失效再清本地，`writeDraftKey/removeItem(outbox)` 字节不变）；
  **`refreshTick` 删尽**（评审 B8 清单补齐）：App 删 state 与顶栏递增
  （`App.tsx:64,175`）、删 ChatView 传参（`App.tsx:187`），ChatView 删对内嵌
  PipelineDetailView 的传参（`ChatView.tsx:1971`），PipelineDetailView 删形参声明与依赖
  （`:63,70,112`）；Hub/Trends/Catalog/Skills 的 prop 已在阶段 3 删除。
  同 hash `navigate` 改为全失效（§4.1 规则 4）。
- 验收：build + typecheck + 浏览器脚本；人工核查各 mutation 后的列表/徽标即时性
  （如 pin 后会话列表顺序、trends 采纳后跳 chat、skills 保存后回编辑页 `SkillsView.tsx:230`）。
- 回滚：本阶段 revert 后 `refreshTick` 双轨需在代码中短暂共存容忍（阶段 4 已兼容），直接回退干净。

### 阶段 6：Zustand 双 store（ui + chat 二字段真值，评审 B5/N1 方案 (a)）

- 新增：`src/lib/stores/ui.ts`、`src/lib/stores/chat.ts`、`src/lib/stores/draftStorage.ts`
  （LS 纯函数自 `ChatView.tsx:78-131,1645-1676` 原样抽取）。
- 改动（6a ui）：`App.tsx` 的 `dark/toastMsg/prefill` 进 uiStore（`notify` 改为导入的稳定函数，
  各视图删 `notify` prop；`navigateWithPrefill` 改为写 store + navigate，`consumePrefill` 供 ChatView 清除，
  保留 `ChatView.tsx:405-418` 的 filled/conflict 规则）。
  改动（6b chat，按 §4.4 方案 (a) + N1 落定二字段）：仅 `draft`（`:176`）与 `localTurns`（`:181`）
  进 chatStore；`skillRefs`（`:216`）/`attachments`（`:218`）/`queueEdit`（`:219`）/
  `histIdx`（`:230`）/`sendError`（`:173`）五者留组件原位（N1 理由见 §4.4 边界 1b）。
  `draftRef/localTurnsRef`（`:242-243`）与同步 effect（`:260-264` 中仅此两枚的行）删除，
  写通道 `writeDraft/commitTurns/restoreOutboxFor` 改为「store 赋值 + draftStorage 落盘」
  （`:274-295` 签名与各调用点文案不变），异步路径读 `useChatStore.getState()`；
  **`convId/activeWid/activeQuestion` 与其镜像 ref（`:239-244`，同步 effect `:260-264` 中对应行）原样留组件**，
  故 wid 变更时的会话回填守卫（`:565-585` 的 `!convIdRef.current`）与桶匹配语义逐字不变。
  `wwp-active-work`（`:626`，只写不读）本阶段**保留写入**（§4.4 决策，零行为差、无需迁移）。
  装饰态与 DOM ref 留组件（§4.4 边界 1、1b、2）。
- 验收：build + typecheck + 浏览器脚本；人工核查：发送中切视图回来草稿/气泡恢复（LS 路径）；
  **回访他作品不串会话桶**（B5 核心回归面：作品 A 建会话 → 切走 → 进作品 B，
  确认 draft/outbox 读 B 的桶、问题卡不残留 A 的）；
  **切作品后首条发送不带前作品引用/附件**（N1 回归面：A 作品挂技能引用+附件后切走，
  进 B 发送首条，确认载荷的 `skillRefs/attachments` 为空、草稿历史导航桶键正确——
  因五字段留组件，此结论应天然成立，手查只为留痕）；
  断网发送失败转 unknown 可见且可重发（`:946-953,1087-1109`）、
  pending 桶自动建档后 draft/outbox 迁移（`:902-920`）；刷新页面后对话与未发草稿恢复。
- 回滚：6a/6b 分两提交分别可 revert；LS 格式全程未变，无数据回滚问题。

### 阶段 7：收尾门禁（零行为变更的清理）

- 改动：删除剩余的 `convSeqRef`（仅剩 `reconcileTurn` 的 seq，`:1100-1105`——
  先确认其迟到响应防护已被「按 turn 的 `stillCurrent`（`:725-728`）+ patchTurn 读最新列表」
  覆盖再删；若覆盖不成立则**保留**并更新本节清单，不强删带防护功能的代码）
  与 `lastFingerprintRef/lastPollForRef`（`ChatView.tsx:254-255`，其职责已由 §4.3 的
  structuralSharing 与函数式判据接管）。
  注：`viewSeqRef`（`:237`）、两处 `loadSeqRef`（`PipelineDetailView.tsx:84`、
  `PipelineHubView.tsx:56`）已在阶段 4 删除，不在此重列（评审 B9）。
- **rg 门禁改为允许列表精确枚举**（评审 B9：不以注释豁免）：
  - `rg "refreshTick" src` 应为 0（阶段 3 删四视图、阶段 5 删 Chat/Detail 链，至此归零）；
  - `rg "studioGet|studioPost" src/views src/components` 的命中必须**逐行**属于下表，
    表外任何一行即门禁失败（发送链常驻在 views 内是设计内例外，必须枚举在案，不靠注释开脱）：

    | 文件:行（阶段 7 时点口径） | 允许保留的调用 | 依据 |
    | --- | --- | --- |
    | `ChatView.tsx` 的 `dispatchTurn` 内（现 `:933-945`） | `studioPost("agent_gateway/prompt", ..., {signal})` 命令式发送 | §4.1 规则 3：不进 useMutation（Abort 与 settle 状态机） |
    | `ChatView.tsx` 的 `reconcileTurn` 内（现 `:1103`） | `studioGet("pipeline/conversation?id=...")` 一次性对账读 | §4.1 规则 3：快照读与派生 effect 职责不同，不走 Query |
    | 其余全部命中 | **应为 0** | 读走 `lib/query.ts` 的 queryFn、写走 mutation/adoptDetail |

  - `rg "setInterval" src` 应仅命中 1s 等待秒数计时器（`ChatView.tsx:505-512`）一处；
    详情/Trends 轮询均已由 Query `refetchInterval` 接管（单计时器校验见阶段 4）。
- 验收：build + typecheck + 浏览器脚本 + §5 深链表全量人工复走 + 刷新/前进后退。
- 回滚：清理类提交，revert 无风险。

## 7. 风险与回滚点

| # | 风险 | 触发点 | 缓解 |
| --- | --- | --- | --- |
| R1 | 双写 view 导致 token 陈旧、approve 必 Conflict | `ChatView.tsx:1967-1979` 与 `PipelineDetailView.tsx:94-107` 双来源；各 mutation 读 `view.token`（`ChatView.tsx:652` 等） | 阶段 4 删除双写环（`onViewUpdated` 回调与 `applyView` 全删），单数据源 `adoptDetail` 只写服务端整表；mutation 取 token 一律读缓存最新值，不取闭包旧值 |
| R2 | 指纹轮询丢失后时间线闪烁/更新滞后；单驱动源判定失误致预览期状态停更 | `ChatView.tsx:460-496`、双观察者的 `refetchInterval` 语义（§4.3） | 指纹门落 `structuralSharing(old,new)` 函数（不进 queryFn）；驱动源二选一在阶段 4 实证落定（开/关预览各 10 秒数请求节奏 + 外部推进一致性），双驱动形态被明文禁止 |
| R3 | 规划表单被轮询覆盖（dirty 守卫失效）／stage 跟随丢落点致面板错位 | `PipelineDetailView.tsx:402-414,428-439`、`:106,110,133-135,243-285` | 表单与守卫不改结构；外壳 effect 三路 step 同步规则写死（§4.3），手动 step 以「stage 真变化才跟随」为闸；阶段 4 人工三路核查（脚本不覆盖） |
| R4 | 发送状态机在 store 化后闭包过期、桶迁移出错／convId 残留致回访错配会话桶／skillRefs·attachments 残留串载荷 | `ChatView.tsx:697-1109`、`:565-585` 回填守卫、`:941-942` 发送载荷读点 | 阶段 6 用 `getState()` 读二字段草稿真值，convId/activeWid 与 skillRefs/attachments/queueEdit/histIdx/sendError 七字段全留组件（§4.4 方案 a + 边界 1b）；分 6a/6b 两步；验收含断网/unknown/迁移/回访不串桶/不串载荷五叉 |
| R5 | session 单例 promise 永久 reject／假定 403 即 token 失效而误清缓存、乱序重试 | 模块级 promise 承接（`client.ts:298` 现行每次拉取）；`client.ts:293,308` Error 无 status | catch 先置空再抛；Error 附加 `status` 后以 `status===403 && message 命中 server.py:223 文案` 双条件才清缓存（Host 校验等其他 PermissionError 不误清）；当前 POST 永不自动重发（§3.2） |
| R6 | Query 默认策略与本地高频读写互相踩踏（聚焦重拉风暴） | 全局 defaults | `refetchOnWindowFocus:false`、逐 key `staleTime`、mutation `retry:false` 语义由 §4.1 表统一，不逐视图发挥 |
| R7 | `buildHash` 与旧调用点双重编码、漏 href 点、或 `saved.id` 收紧破坏含特殊字符的存量技能 id | `CatalogView.tsx:110`、`TrendsView.tsx:264` 已编码拼法；`SkillsView.tsx:230` 未编码 | 阶段 1 按 `rg 'navigate\(|href='` 三类枚举逐点改（navigate/href 分开处置）；`SkillsView.tsx:230` 编码收紧为有意声明；深链表复走含中文/特殊字符 id |
| R8 | Zustand 单例使瞬态在重挂载后残留跨作品污染 | §4.4 边界 1 | 装饰态与 convId/activeWid/activeQuestion 坚决留组件；进 store 的仅 draft/localTurns 等 LS 同桶真值，并做「回访他作品不串桶」手查 |
| R9 | dist 跟踪导致每阶段 diff 巨大、回滚需整提 | `vite.config.ts:17-22`、`server.py:248-252` | 每阶段一提交含 dist+lockfile，回滚以提交为单位；评审时按 src diff 读、dist 只验存在 |
| R10 | 施工机无 node 或 registry 不可达，阶段 2 受阻 | `tools/package.json` 无 engines | 阶段 1 在依赖前先行（零新增依赖可独立完成）；阶段 2 开始前以 `npm install` peer 通过为启动条件，不合格即停在阶段门 |
| R11 | 浏览器脚本环境耦合（Hub 样例/本机 Chrome）致验收假阴性 | `test_workbench_browser.cjs:9,13,39,96,127` | 每阶段记录环境变量口径（`WWP_HUB_ROOT/WWP_BROWSER/WWP_PLAYWRIGHT`）与基线（阶段 0）；失败先与基线比对再判回归 |
| R12 | ConfirmCard 草稿回写与查询刷新互相回滚附言 | `ConfirmCard.tsx:63-100,120-137` | 保留其「按 interactionId 重置、响应不回填本地 note」语义；`onViewRefreshed` 只 adopt 不重置本地态；验收含附言输入手查 |
| R13 | `refreshConvMessages` 三副作用（合成行过滤／气泡清理+outbox／问题卡重建）迁移后无人承担 | `ChatView.tsx:334-374` | §4.1 规则 3 派生 effect（订阅 `['conversation', cid]`、按原序执行三件事）；阶段 4 人工三叉核查（合成行不重复、unknown 消解、切回合后卡重建） |
| R14 | settle 等价顺序被压缩、阶段间 prop 未清干净致死代码与双轨残留 | `ChatView.tsx:772,820-845`；`refreshTick` 传参链（`App.tsx:187`、`ChatView.tsx:1971`） | §4.1 规则 3 映射表逐行等价（含等待语义）；阶段 3 删四视图 prop、阶段 5 删 Chat/Detail 链；阶段 7 rg 允许列表门禁逐行对账 |

回滚总则：每阶段一个可独立 revert 的提交；全程无后端、无数据格式、无 LS 键变更，
故不存在数据迁移回滚。唯一需警惕的跨阶段耦合是阶段 4 的 adopt 写入点与阶段 5 的 refreshTick 删除
构成先后依赖——回滚顺序须按阶段逆序，不可跳级混提。

## 8. 验证方式总览

| 时机 | 命令（`tools/` 下执行，构建/检查类） | 浏览器验收 | 人工深链/分叉 |
| --- | --- | --- | --- |
| 阶段 0 | `npm run build`；`npm run typecheck`（新增） | `node tools/test_workbench_browser.cjs`（仓库根） | 记录基线 |
| 阶段 1 | 同上 | 同上 | §5 全表 |
| 阶段 2 | 同上 + 网络面板 session 次数核查 | 同上 | — |
| 阶段 3 | 同上 | 同上 | 四页直达与坏 id、skillOne 重灌语义 |
| 阶段 4 | 同上 | 同上（全链路主关） | 单驱动实证（网络面板计数）、轮询/step 三路、脏表单、附言、failureCount 横幅、派生 effect 三副作用 |
| 阶段 5 | 同上 | 同上 | 各 mutation 即时性、refreshTick 链删尽后顶栏刷新 |
| 阶段 6 | 同上 | 同上 | 发送/断网/迁移/刷新恢复、回访不串会话桶（B5） |
| 阶段 7 | 同上 + §6 阶段 7 的 rg 门禁 | 同上 | §5 全表 + 前进后退 |

后端 Python 测试不在每阶段门禁内：本方案不改任何后端文件与接口契约
（硬约束），脚本方可在终验时按 `AGENTS.md` 的流程要求补跑
`tools/` 下后端测试套件作最终回归；其失败若与基线一致则与本方案无关。

## 9. 预期收益（定性，不预承诺行数）

- `lib/client.ts` 从「被 91 处直接调用的请求层」收缩为传输层，读/写语义全仓单一出处；
  `refreshTick` 与三套手写轮询退役，视图不再关心「拉取时机」只关心「渲染数据」。
- ChatView/PipelineDetailView 的状态声明显著减少（真值与装饰分离），后续任何新视图
  默认走 Query + store 边界，不再复制 loadSeq 时代的纪律。
- 深链与畸形编码等兼容性从 App 内联逻辑变为可单独阅读/手查的路由模块。
