# WorldWallPaper Studio 的 Pi Harness 工程化方案（最终方案）

2026-12-14 · 评估基线 `dev@ed62998`（含前端状态层补齐）· 本文件由方案讨论第 1 轮双独立初读修订而成，第 2 轮按 DeepSeek 未同意定稿的三条 required_changes 逐条写死唯一裁定（events 表归属、expected_version 归属、§0 Phase A 承诺分级，见第 0/3/6/8 节【第 2 轮】标记）后重新提交评审；第 3 轮（续跑复核）仅做基线口径修正与残余含糊闭合（见第 1 节末、第 4 节第 15-19 条、第 8 节第 6 条【第 3 轮】标记），无新增范围。原方案 `PI_HARNESS_ENGINEERING_PLAN.md` 未被复制改名，而是逐条处理了 DeepSeek 与 Muse 两份立场（接受者入正文，不接受者以代码证据反驳并写明理由）。本轮仅编辑本文件，未改任何代码；本轮所有行号均为第 3 轮静态复核所得，未运行任何测试（A0 复跑为实施前置，非本轮动作）。

**基线双口径（第 3 轮写死，纠正第 1/2 轮混写）**：下文行号与「现状」描述存在两套代码状态，必须分清，不得混用——①**已提交 HEAD `ed62998`**：原方案缺陷在此成立（如 gateway 全库差集 `agent_gateway.py:527-531,618-622`、iid 不含 proposal_id `pipeline.py:1727`、`_publish_package` 不核 job_key `development.py:246-265`、session 回调串轮/取消毒化 HEAD 版 `session.ts:432,649-650`）。②**当前未提交工作区（Phase A 半成品，`git status` 显示 9+ 文件已改）**：上述五项已分别被改（回执归属 `agent_gateway.py:647-668`、iid 后缀 `pipeline.py:1785-1788`、publish 核对 `development.py:255-256`、独立 TurnState/空闲取消 false `session.ts:749-756,877-878`、expected_version `agent_tools.py:457-480,511`、分桶 pump `ChatView.tsx:603-618`）。工作区行号（如 ChatView:241-258、:796、session.ts:788）在引用时须注明「工作区」；HEAD 行号须注明「HEAD」。第 2 节「双方共识」、第 3 节 D2/D7 等处混引两套行号的历史表述，以本段口径为准：**机理结论对 HEAD 成立，对工作区多已修复，Phase A 的剩余工作 = 验证工作区半成品 + 补齐未做部分（A0 门，见 §5），不是从 HEAD 重新实施一遍**。开工第一动作：评审确认工作区改动是否纳入本次交付并先行落盘（或明确丢弃重做）；在该决定前，本文件任何「已修」均指工作区静态走查、未经测试验证。

## 0. 结论与验收路径（修订后）

保留 Pi 作为单轮推理与工具运行时，Python 工作台逐步接管每轮任务的生命周期。用户提交后尽快拿到可查询的运行编号；切会话、切页、关浏览器只影响观察方式。**但“后台运行”分两步交付，本次工作流只做第一步的可独立验收子集**（见第 5 节），第二步（服务端托管）以明确的进入门槛后置（见第 6 节），不得用第一步的通过冒充第二步完成。

修订后的工程验收路径（分阶段口径，避免一步到位的误读）：

- **Phase A（本次，承诺分级）**：以下两组分开写，不混为一个承诺。①**无条件承诺（静态机理已核，仅待回归）**：首发不再假发送；作品归属不再被全库差集污染；同名新建不再误写旧档；偏好提案确认不错位；空闲取消不再毒化后续轮次；整页刷新后未受理条目明示“仅保存在本机，尚未提交”，禁止静默重放。②**条件承诺（须 A0 在当前 HEAD 复测确认后才生效，本轮不作定稿承诺）**：“同页面内排队第二条在切会话/切页面后仍能被派发”。代码走查只能证明机理上可行（见第 3 节 R2-D3 补证：全局 zustand store 在卸载后存活，`settleTurn` 闭包仍可调 `pumpQueue`，而 `switchConversation` 的 `restoreOutboxFor` 整表替换是已知的阻断点），但**在 dispatch 抢占修复后、App 条件渲染卸载下到底由谁继续 pump，未经当前 HEAD 实测证明**。A0 复测三分支（切会话、切 `#pipeline`、整页刷新）留输出回填本节附录后，该条才从“条件”升格为“承诺”；复测不通过则 Phase A 范围缩减为仅①组并在附录写明。
- **Phase B（后置，逐项过门）**：A 连发两条→切 B→关浏览器→重开后 A 仍有序完成。原方案 §1 的这条路径在本最终方案中**只属于 Phase B 目标**，Phase A 不承诺“关浏览器后继续执行”。

人工审核边界不变：规划与参考经人确认具体版本、概念图经人确认之后才允许进入相应阶段（AGENTS.md）；自动测试、选择卡、普通消息都不能替代人工签字。

## 1. 基线刷新（M0 开工前置门，两方一致）

原方案评估基线为 `dev@2ad325d`，当前 HEAD 为 `ed62998`（`git log --oneline -3` 实测：ed62998 → 2ad325d → 5ef1a51）。【第 3 轮更正】工作区 `tools/workbench/dist/assets/` 现有 `index-BllXe4Si.js`（未提交新构建）而非旧文所称「只剩 index-f6f7rX1_.js」，浏览器探针须以开工前重新构建的产物为准、不以文件名作基线依据。因此：

1. 原方案 §2.2 的浏览器三分支实测（对应旧构建 a9ngNe-O.js）在本最终方案中**降级为历史证据**，在当前 HEAD 重跑探针前不得写成既定事实。
2. 行号引用必须按当前 HEAD 复核。示例：原方案引“ChatView 约 982、1006、886 行”，当前 HEAD 对应函数实际在 `dispatchTurn` 的早退守卫（ChatView.tsx:779）、`insertTurn` 的 `status: inflight ? "queued" : "sending"`（ChatView.tsx:875）、`afterOptimisticInsert` 的发送分支（ChatView.tsx:899）。三处机理与原方案描述一致（双方独立静态核查结论相同），但正文一律改引函数名，行号仅作当前快照参考。
3. 开工前在当前 HEAD 重跑原方案 §11.1 三项并留存输出：`python -m unittest discover -s tools -p 'test_*.py'`、`node tools/agent-sidecar/scripts/smoke.mjs`、浏览器脚本。任一结果与原方案基线数字冲突时，以新输出为准修订预期，并重新确认 M0 是否仍成立（若假发送在当前构建不复现，须先重议 M0，这一点接受 DeepSeek 的前置条件）。
4. §11.1 两处口径澄清（双方核查）：后端 73 项 = 六个 `test_*.py` 中 `def test` 计数之和（4+11+8+5+22+23=73，本轮仅计数、未运行套件）；smoke “16 项”指 `smoke.mjs` 中 `await check(...)` 的调用次数（本轮 grep 计得 16 处），而“17 工具”是第 57 行一条断言内部校验的工具数（`tools.length === 17`、`DOMAIN_TOOL_NAMES.length === 17`）。原方案 §11.1 的 16 与 §6.1/§6.4 的 17 不矛盾，但原方案未写明口径，容易误读，本最终方案明确区分。

## 2. 双方共识（直接入正文）

以下结论经两方独立核查且代码证据一致，不再赘述反驳过程，行号以当前 HEAD 为准：

- **首发假发送**：`insertTurn` 无 inflight 时直接标 `sending`（ChatView.tsx:875）→ `afterOptimisticInsert` 见 `sending` 调 `dispatchTurn`（:899）→ `dispatchTurn` 见 `sending` 直接返回（:779）。`submitQuestionAnswer`（:955-956）、`reconcileTurn`（先标 sending 再置 queued-paused 后 dispatch，:992/1028-1029）走同一路径。修法：统一先 `queued` 插入、唯一派发入口在任何 await 前同步抢占 `queued→sending`。
- **作品归属污染**：`agent_gateway.py` 调 Pi 前后以全库 list 差集算 `created_ids`（当前 :527-531、:618-622），`_save_assistant` 以 touched 末项改写会话当前指针（:480-482），并发下可将 A 的指针改到 B 新建作品。删差集、改用工具回执。
- **偏好提案串位**：`derive_pending_interactions` 的 `iid = f"{wid}:{kind}:v{version}:{stage}"` 不含 `proposal_id`（pipeline.py:1727，proposal_id 仅在 payload :1784），`_interaction_for` 首个匹配即返回（:1819-1823）。确认 ID 必须含 proposal_id。
- **sidecar 单轮隔离两缺陷**：`#getOrCreate` 在排队前改写 `entry.onEvent`（session.ts:425、432），订阅回调在事件到达时读该可变字段（session.ts:510-512），同会话并发必串回调；`cancel()` 对已存在 entry 无条件置 `fatal=CANCELLED` 并返回 true（session.ts:741-751），下一轮 `run` 见 `priorFatal` 直接返回 CANCELLED 且不清除（session.ts:649-658），后续轮次被毒化。修法：每轮独立执行对象、空闲取消返回 `cancelled:false` 不置 fatal、fatal 在队列排空时清除。
- **工具关联缺失**：`tools.ts` 的 `execute` 忽略首参 `_toolCallId`（tools.ts:294、416），`session.ts` 以工具名+ok 状态 `find` 配对（session.ts:549）。必须透传 toolCallId 按 ID 配对。
- **作业查询/取消不精确**：`get_job_status` 子串/kind 匹配（agent_tools.py:677）、`_job_status` 的 `latest` 取拼接末项（agent_tools.py:123）、`cancel_job` 不读 job_id 而取消该 wid 全部运行作业（agent_tools.py:682 起）。`generate_concept` 提交线程池后立即回读 job（agent_tools.py:550-552），真实 job_id 在 worker 内逐图生成；`run_checks` 只回 thread_id（agent_tools.py:663-667）。`_publish_package` 锁内不核对 job_key 即覆盖 delivery（development.py:246-265，对比 `update_job` :170-177 有核对 + 抛错）。以上为 Phase A 附带修复与 Phase B 作业体系的共同依据。
- **上下文断裂**：网关发往 sidecar 的 payload 无历史（agent_gateway.py:541-549），`index.ts` 的 hints 从不传 `skills`（index.ts:192-197），故 `prompt.ts` 的 `formatSkillCatalog` 在生产路径是死代码（双方核查一致）；`session.ts` 以 `SessionManager.inMemory`（:489）+30 分钟空闲驱逐（:236）维持会话，`compact_conversation`（pipeline.py:1903）压的是作品 threads 而非网关会话。历史回放问题真实存在，但其解法受 Pi 接口限制，须过探针门（见第 3 节 D7）。
- **流程与回滚分层**：先轮询后流式、功能开关逐个放行、出问题先停写任务再降并发/退回轮询，方向保留（原方案 §5.1/§10.1），但开关只在 Phase B 引入。

## 3. 分歧逐条处理（含反驳）

编号 D 为 DeepSeek 立场，M 为 Muse 立场；处理结论分为**接受**（入正文）、**反驳**（代码证据不成立）、**折衷**（修正后接受，并写明最终口径）。

### D1/M8（部分）人日估算不认同 —— 接受

原方案 §10 的 9-15 人日（M0-M2）低估了 M2：SQLite 与作品 JSON 无联合提交，`needs_reconciliation` 对账面、投影幂等、server 状态码扩展、前端订阅都是实打实的新面。最终处理：**删除原方案的总人日区间作为排期承诺**；改为分阶段滚动重估——Phase A 完成一只用实际耗时回填，Phase B 每项以进入门槛（第 6 节）触发后重新估算。M0 的“按桶 outbox 完整重构”亦拆小：Phase A 只做“合并而非整表替换 + 统一 queued 入口”（见第 5 节），完整发件箱重构若无测试驱动不再捆绑进 M0。

### D2/M1 build_wallpaper 门禁表述 —— 双方一致，接受并改写（代码核查结论：原方案表述不准）

代码证据：`agent_tools.py:560-576` 的 `build_wallpaper` 已有四道门——stage 须为 concept/implementation（:560-561）、`pending_queue` 非空拒绝（:566-567）、stage==concept 且存在 pending `approve-concept` 拒绝（:568-571）、须有 `plan_digest` 匹配的概念主图（:572-574，变量名 `has_main`）。原方案 §2.4“从 concept 或 implementation 判断可用性、缺少统一批准证据校验”与 §6.1“首次实施由人工动作触发、工具只读不建”均不准确：工具门禁已存在，真实缺口是 (a) 这组判断只活在工具层，`_launch_build_worker` 本体不查（:562-564 注释自认“does NOT check … unconditionally starts”）；(b) stage==implementation 时跳过概念批准复核；(c) 批准证据未持久绑定到资产哈希，图被同版重绘替换后旧批准仍可能放行。

最终口径（改写 §6.1 该行）：**不新建第二套门**。Phase A 在 `_launch_build_worker` 入口补同一组判断（pending_queue + 存在 pending approve-concept 时拒绝，stage 已是 implementation 的直达批准路径不受影响——`approve-concept` 端点先改 stage 再调 `_launch_build_worker`，pipeline.py:2718），工具层门禁保留作快速失败；Phase B 再补 `concept_asset_digest` 绑定与 `_publish_package` 的任务核对。删除“工具不得首次实施、只读”表述，改为“工具发起实施须满足与人工端点相同的批准证据，否则拒绝”（保留用户在对话中说“开始实施”的现有合法路径）。

### D3 单实例所有权无机制 —— 接受，机制现在写死（Phase B M2 前置，不后置）

原方案 §4.1 只写原则。最终方案定型：调度所有权锁放在**数据目录内**（`ctx.data/.runtime/scheduler.lock`），复用仓库已有跨平台文件锁模式——`server.record_lock`（server.py:124-165，Win 用 msvcrt.locking、POSIX 用 fcntl.flock）与 `trends.file_lock` 的非阻塞变体（trends.py:62-75：同一模式 `LOCK_EX|LOCK_NB`，抢不到即抛 Conflict）。M2 实现取非阻塞变体：第二个进程打开同一数据目录时立即失败并提示“已有工作台实例在运行”，不排队等待假成功。WSL 下数据目录若位于 `/mnt/d`（NTFS），flock 语义须在 M2 前做探针验证；探针不通过时锁文件改放本机临时目录并按数据目录路径哈希命名（与 `record_lock` 的临时锁同风格），该回退路径写进 M2 验收。sidecar 端口命名空间与此锁是两件事，分别处理（见 D9）。

### D4 GET 鉴权缺失 —— 接受（本轮新增代码核查，证据比反馈更强）

核查结论：`server.handle` 对 GET 的唯一校验是 Host 头（server.py:188-189），POST 才校验 token/可信头（server.py:205-219）。前端 `studioGet` 连可信头都不发（client.ts:327-332，只有 `cache:no-store, mode:same-origin`），`studioPost` 才带 `X-Studio-Request: 1` 与 `_studio_token`（client.ts:348-349）。因此原方案 §5 的 `GET run/lookup/activity/events` 若按原样上线，run_id/ client_request_id 可枚举读到输入快照。最终方案定型：

- 所有新增 GET 接口要求与 POST 相同的可信头组合（`X-Studio-Request: 1` 且 Origin/Sec-Fetch-Site 合格），不把 token 放进 URL（避免进日志）。`studioGet` 增加可选的 trusted 选项（默认兼容现有只读接口，新增运行接口opt-in）；浏览器同源 fetch 天然带 Origin 与 Fetch-Metadata，后端按现有 `trusted_headers` 规则判定。
- `lookup` 防枚举：命中需同时匹配 `client_request_id + conversation_id + input_hash`，任一不符返回与“未找到”相同的响应形态，不泄露会话是否存在。
- 旧 GET 接口（会话/作品列表）本次不收紧，避免破坏既有前端路径；收紧范围单独登记为 Phase B 安全项。Phase A 不新增任何 GET 接口，故此约束只约束 Phase B 契约冻结（第 4 节）。

### D5 队列上限语义冲突 —— 接受并定型

代码事实：前端已有上限 20——`submitComposer` 在入队前统计同 bucket 的 `queued+queued-paused`（ChatView.tsx:913-915），超限只给提示不入队。本最终方案定型：服务端每会话排队上限与前端对齐为 **20（含已受理未执行的 Run）**，超出返回 429；前端收到 429 时把该条目置 `queued-paused` 并保留原 `client_request_id`（不换键），后续恢复先走 lookup（M2）/对账（Phase A 过渡）再决定是否重发。原方案 §4.3 的“上限 8”删除。全局并发：先 1，待 R04（归属部分）在真实工具链上连续通过后再试 2，并发 2 的开启条件写进 M2 进入门（第 6 节），不再与 R03 的断言混写。原 §1“ B 可独立提交”改口径为“**受理并行、执行可串行**：B 提交即得 run_id 与排队位，不保证立刻执行”，R03 断言相应改为“受理编号可查 + 最终有序完成”，不要求 B1 立刻运行。

### D6/M7 历史注入污染用户轮次 —— 接受，升级为 M4 进入门

代码证据：`session.ts:665` 将 `buildTurnContext(hints)` 以 `\n\n` 拼在用户 message 之前作为单条用户文本发送。摘要若以同样方式拼入，会以“用户口吻”出现，污染轮次归属。最终方案定型：M4 开工前先做 **Pi 历史注入 spike**（验证 1.10 版 `session.prompt` 是否支持注入成对历史/系统消息；当前接口只接受文本，session.ts:681）——结论写入方案附录后才能估算 M4。spike 不通过时的回退定型为：摘要以明确的系统/上下文标记段落注入，**禁止拼在用户 message 之前冒充用户发言**；此回退本身需改 `session.ts:665` 的拼接方式并补一条断言（注入段不含用户轮次标记）。原方案 §7.1 的表格保留为方向描述，不再直接排期。

### R2-D3（第 2 轮）“切页面后仍派发”承诺的机理补证 —— 部分接受 DeepSeek 降级要求

DeepSeek 指出：A1 仅靠 bucket 合并 + queued 入口仍依赖已挂载组件下的 pump 是否被触发，App 条件渲染卸载后谁继续 pump 未说明。代码走查结论：机理上存在一条不以挂载为必要条件的路径，但其成立依赖两个当前 HEAD 的具体实现细节，故承诺降级为条件承诺（第 0 节已改）而非直接删条：

1. `localTurns` 在模块级 zustand store 中（`lib/stores/chat.ts` 的 `useChatStore`，store 定义于组件树外，unmount 不销毁）；`commitTurnsToStore` 只写 store + localStorage。App.tsx:150 条件渲染卸载 ChatView 后，store 数据仍在。
2. `dispatchTurn` 的 await 链在卸载后不被取消：它捕获 `studioPost(..., { signal: controller.signal })`（ChatView.tsx:826-838），`controller` 由 `abortRef` 持有；卸载不触发 abort（`stopWaiting` 才 abort，:1047-1054）。链尾 `settleTurn → pumpQueue()`（:653、:739）在闭包中调用——已卸载组件的闭包函数在 JS 内存模型下仍可执行（React 卸载只阻止 setState 生效与渲染，不会杀死已在途的 Promise 续体；续体内的 `setState` 调用在已卸载组件上是空操作警告，store 写入经 `useChatStore.getState()` 不依赖组件状态）。
3. 因此现状下“去 #pipeline 后续派发成功”在机理上可由“已在途 settle 的闭包续体在卸载后继续 pump”解释，与原方案 §2.2 的旧观察无矛盾；但同理，`switchConversation` 调 `restoreOutboxFor`（ChatView.tsx:1593），其现状实现整表替换 `localTurns` 并把 `queued→queued-paused`（:241-249），这会让续体 pump 时找不到 `status==="queued"` 的条目（`pumpQueue` :594-598 只找 queued、且有全局 sending 守卫）——即“切会话”分支的阻断点是 restore 的整表替换，而非卸载本身。

结论：Phase A 的 A1 设计（queued 统一入口 + restore 改按 bucket 合并）正对阻断点 3；但“续体闭包在卸载后继续工作到什么边界”（如 settleTurn 内 `setConvMessages` 等组件态在卸载后的行为、`stillCurrent` 守卫是否误吞）未经实测。按 DeepSeek 要求，该条承诺在 A0 复测三分支留输出回填附录前只作条件承诺（第 0 节①/②分级）。

### D7 基线与行号漂移 —— 双方一致，处理见第 1 节

补充核查（本轮）：原方案引用的 ChatView 982/1006/886 行在当前 HEAD 分别对应 `reconcileTurn` 的sending 守卫（ChatView.tsx:982 仍同名近似位置）、`dispatchTurn` 的 queued-paused 重发（:1028-1029）等——行号巧合接近但函数已移动，必须逐处以函数名复核（第 1 节已写死）。

### D8 §11.1 结果未复跑 —— 接受

本最终方案通篇标注：原方案 §11.1 的三项结果为“原方案声称，本轮未独立复核”；Phase A 开工前按第 1 节第 3 条在当前 HEAD 重跑并留输出。任何引用 §11.1 数字的地方（73 项、16 项）都附计数口径（第 1 节第 4 条）。

### D9/M10-D2 §8.1 进程隔离排期 —— 折衷：提前到 M2 前置，不进 Phase A 功能范围

反驳其“必须进 Phase A”部分，接受其“不能排到 M5”部分。代码证据：sidecar 端口由环境变量决定（agent_gateway.py:31-34，默认 4319），pidfile/log 按端口命名于 /tmp（agent_gateway.py:48-53），已有 `_token_matches` 握手（agent_gateway.py:117-124）能识别“同端口但属于旧实例”的孤儿进程再决定杀或复用（_ensure_sidecar :213-239）。即同端口默认冲突属实，但演示/测试实例可用不同 `WWP_AGENT_SIDECAR_PORT` 隔离（原方案 §11.4 已如此要求），故 Phase A 的测试卫生用环境变量即可，不必先做命名空间改造。最终定型：**M1.5 = M2 的前置里程碑**（在调度器之前）：pidfile/log 按 `ctx.data` 路径哈希命名（不再按端口单命名空间）、每实例独立端口分配（从实例的 Studio 端口派生或空闲探测）、健康握手回 `instance_id`（= 数据目录哈希 + token 尾缀）并由 gateway 核对；双演示实例并行启停的验收落 R13 的对应部分（见第 5/6 节拆分）。

### D10/M6 数值门槛无标定 —— 接受

原方案 §8.3（12 次工具调用、连错 2 次、7 天保留）与 §11.3（P95<500ms、恢复 2s、100 轮零串写）全部改标为**待标定假设**，并逐项注明标定所需样本与责任阶段：工具次数/连错 → Phase B 观测任务（先记录分布）；受理延迟 → M2 上线后的演示夹具计时；串写零容忍改为“Phase A/B 回归集中该类断言为 0”而非上线门数字。未标定前不得写入发布门槛。

### M2 六表过度设计 —— 折衷（与 D 建议三表之争，在此一并裁定）【第 2 轮写死】

DeepSeek 建议 M2 先落 runs/attempts/events 三表、job_links 推 M3、projections 只留待写 ID+水位；Muse 建议先 runs+attempts、events 推迟。**第 2 轮裁定写死（唯一口径，删除第 8 节旧未决表述）：M2 落 runs + attempts + events 三表（采 DeepSeek 口径）**，理由修订如下（第 1 轮“轮询不需要游标”的理由不成立，予以撤回）：M2 的恢复矩阵（原方案 §4.4）要求“受理已提交但响应丢失后按原键查回”“已写助手消息但最终响应丢失后按 Run 查终态”——这两条的判定源是已落盘的事件/终态记录而非内存状态；轮询快照的“步骤摘要/部分文本”在多进程重启后只能来自持久化事件。两表方案要靠从作品 JSON 与 runs.result 反推，恰好重蹈第 5 节状态拼接的覆辙。故 events 与 runs/attempts 同期落盘，游标字段 `(run_id, seq)` 唯一约束与工作区单调 `event_id` 按第 4 节第 6 条冻结；`job.updated`（Run 终态后到达）以父 run_id（可空）+ 单调游标登记，去重键 `(wid, job_id, job 状态版本)`。`operations` 维持轻量形态（作品 JSON 内 `operation_id + receipt`），M3 视需要升格。`job_links`、`projections` 表仍推迟，各自启用触发条件不变（job_links：出现“同一 Run 启动多个 Job 且需跨页追踪”的真实需求；projections：出现“助手消息投影失败需重启续写”的真实故障）。workspace_id 维度裁定不变：代码证据表明单数据目录只有一个工作区（`current_workspace` 按 ctx.data 持久化一份 id，pipeline.py:59-82；会话 load 时直接改写为当前 id，pipeline.py:1567-1568），故 runs 表**不以 workspace_id 作唯一键**，落盘目录即边界，activity 只查本实例数据目录——此限制在 Phase B 契约里写死，不再为多工作区模型付键复杂度。第 1 轮“Muse 两阶段门 vs DeepSeek 三表并存”的不一致由此消除：表数采三表，M2 进入门同时包含两阶段门（见第 6 节 M2 行已补“Phase A 全绿 + 轻量 R02 回归稳定”），两者是同一裁定的两个侧面，不是两个可选口径。

### M3 双队列语义未闭合 —— 接受，补状态归属表（Phase B 契约冻结的前置产出）

现状两套队列：作品级 `pending_queue`（pipeline.py:1805-1807 批准前须清空、:1826 `drain_pending_queue` 按件消费）与拟议的 Run 队列。最终方案补一张归属表作为 Phase B 开工条件（未补齐不得实现“排队意见阻塞审批”的新逻辑）：文本消息经受理进 Run 队列后**不自动**登记为 pending_queue 意见；仅当消息被识别为“针对某作品待审稿的修改意见”且用户在界面确认归位时，才由领域动作写入 pending_queue（沿用现有 chat 路径的写入点，pipeline.py:2481-2485），Run 取消与意见撤回**不联动**，审批阻塞只认 pending_queue 本身（保留 `_assert_no_unhandled_queue` 现有语义）。Phase A 不动该语义。

### M4 token 乐观锁错误 —— 接受

代码证据：`save_record` 返回的 token 是整文件内容哈希（pipeline.py:108-112，`revision(raw)`），jobs 心跳与 step 都写同一 JSON（development.py 的 `update_job` 高频落盘），以 token 作 `revise_plan` 期望凭据必误冲突。定型：乐观锁用业务单调字段 **`version` + `plan_digest`**（`get_wallpaper` 已返回，agent_tools.py:347-348）；`revise_plan/revise_catalog` 增加可选 `expected_version`，Python 在 `record_lock` 内比对，不符返 `VERSION_CONFLICT` 并附最新 version/digest。token 只作 UI 刷新信号，不入写条件。**【第 2 轮写死，方向不变】expected_version 必进 Phase A**（删除第 8 节旧表述）。**【第 3 轮按 DeepSeek 复核更正为双口径已落地态（纠正第 2 轮「grep 无命中」错误陈述，该陈述基于 HEAD 而误作工作区现状）】**：①已提交 HEAD `ed62998` 无 `expected_version`（`git show HEAD:tools/workbench/agent_tools.py` 与 HEAD 版 tools.ts 均 grep 无命中），`VERSION_CONFLICT` 错误码存在（agent_tools.py:29）；②当前工作区已实现——`_expected_version/_check_expected_version`（agent_tools.py:457-480），`revise_plan` 在 :488 取参、:511 锁内核对，`revise_catalog` 在 :647/:662 同构，类型定义在 tools.ts:637 与 :707 已登记可选参数。**Phase A 剩余工作改为「回归+补测」而非从零新增**：A0 复跑须覆盖三断言——同版本重复提交（版本已变）被 `VERSION_CONFLICT` 拒绝且档案不变；异键同文（未传 expected_version）老路径行为不变；工具 Schema 与 Python 校验一致（tools.ts 声明 ↔ agent_tools.py 461-480）。若工作区改动经评审决定丢弃重做，则恢复「从零新增」口径并以本条行号为验收基线，不得静默自定。兼容性论证不变：可选字段，旧模型不传行为不变。

### M5 回执传递关键环缺失 —— 双方一致（DeepSeek 建议查漏后明确化），接受并写成硬前置

代码证据：`tools.ts` 的 observe 记录只有 name/args/ok/error_code（tools.ts:311-320），成功数据（wid/job_id）不进记录，`session.ts:549` 的 find 无从取真实 wid；若只删 gateway 差集而不扩记录，`created_work_ids` 将恒空。硬前置（Phase A）：`ToolCallRecord` 增加 `toolCallId`（透传 execute 首参，tools.ts:294）与结果摘要字段（成功时从 envelope.data 提取 `wid/created/job_id/version` 白名单）；`session.ts` 配对改按 toolCallId；gateway 改从摘要取 created/touched。

### M9 估算未计环境成本 —— 接受

WSL 验收的 Node 约束是代码写死的（`_find_node` 跳过 `.exe`，agent_gateway.py:68-105），前端构建走 studio.sh 的 Linux/Windows 双路径（studio.sh `ensure_frontend_built`），sidecar 构建产物 `dist/index.js` 为本地生成（agent_gateway.py:243 缺失即报错）。Phase A 排期须单列：sidecar 重建、前端重建、WSL/Windows Node 路径各验证一次的工时，不计入“纯编码速率”推算。

## 4. 理解不一致点的澄清结论（汇总裁定）

以下为两方复述/立场中不一致或含糊之处的最终裁定，正文后续章节以此为准：

1. **“B 能否独立提交”**：定型为受理并行、执行可串行（D5）。原方案 §1 表格与 R03 措辞按此修订，Phase A 不承诺关浏览器执行。
2. **turn_seq 分配权**：服务端在受理事务内按 `(cid)` 单调递增分配，客户端不声明；FIFO 顺序 = turn_seq。(cid, turn_seq) 唯一约束防分配竞态。同键同文得 1 个 Run（幂等命中），异键同文得 2 个 Run 且顺序以 turn_seq 为准（裁定 D-含糊-1）。
3. **input_hash 字段清单（冻结）**：覆盖 `conversation_id、message 原文、work_refs（wid+role 列表）、attachments（asset_id+sha256，无 sha 时 name+kind+内容长度）、skill_refs（排序后）、question_id 与所选 option_ids/自定义文本、workspace_id`；排除一切认证信息（token、Origin）。同键同哈希→幂等返回原 Run；同键异哈希→409（裁定 D-含糊-3 的契约部分，凭据注入机制见下）。**【第 3 轮补 workspace 来源，闭合含糊】**hash 内的 `workspace_id` 一律取服务端派生值 `current_workspace(ctx)`（pipeline.py:62-89：按 `ctx.data/.workspace.json` 持久化/路径摘要派生），经 `_validate_workspace_id`（pipeline.py:90-98）校验；客户端传入值（现 gateway 在 agent_gateway.py:587 直接取 `data.get("workspace_id","")` 且不校验）仅作一致性比对：为空则用派生值补齐，非空且与派生值不一致 → 409 拒绝（沿用 `_validate_workspace_id` 现有语义），不得进入 hash 覆盖集。理由：Phase B runs 键不含 workspace_id（单数据目录单工作区，§3 M2 条），若 hash 信任客户端值则同键异熵可绕过 409 判定。
4. **per-attempt 凭据**：Phase A 只做 toolCallId + 结果摘要（不引入凭据，单实例内已有 `_studio_token` 认证 sidecar→Python，tools.ts:121-126 的 body 形态不变）；Phase B 定型：调度器签发 attempt 凭据（随机值、库里存哈希），经 sidecar prompt payload 的可信元数据通道下发（不进模型可见文本、不进工具 params），`tools.ts` 的 `callPythonTool` 在 body 层附加 `_run_id/_attempt_id/_attempt_token/_tool_call_id`，Python 入口先剥离 params 中同名键（防模型伪造）再验权：凭据须对应活跃 attempt 且工具名在该 run 允许集内，过期代次一律拒绝写操作。人工 UI 直达路径不经此凭据，改由其原有 token 校验（server.py POST 面）负责，两条路径互不冒充（裁定双方含糊点）。**【第 3 轮补通道约束】**：attempt 凭据的下发通道 Python→sidecar 必须走现有认证通道——gateway 以 `_gateway_token` 派生头发 `X-WWP-Sidecar-Token`（agent_gateway.py:598，sidecar 侧 index.ts:133-139 校验），sidecar 凭据仅经 env `WWP_STUDIO_TOKEN` 持有（index.ts:69、agent_gateway.py:252）、工具回调 body 以 `_studio_token` 字段传递（tools.ts:133）；attempt 凭据**不得明文进入 NDJSON 事件流、日志或模型可见文本**，事件 payload 只允许出现其哈希或尾缀标识符。此约束在 Phase B 实现时须有单测（断言事件流与日志中无明文凭据）方算满足本条。
5. **question 落存**：留在会话 JSON（现状 `_save_assistant` 以助手消息承载 `question_request.turn_id` 回填，agent_gateway.py:471-476），runs/attempts 只存 `question_id` 引用与回答关联键（question_id + option_ids）。Phase B 不迁移到库；“普通消息 vs 卡片答案”的判定键 = 提交是否携带匹配的 question_id 且该题未被消费（防重复点选，沿用前端已有的 `questionId` 去重，ChatView.tsx:949-952 的思路搬到服务端校验）。
6. **events 游标与长作业**：**随 M2 三表引入（第 2 轮裁定，详见第 3 节 M2 条）**，不再与流式版绑定；流式版（M4）消费同一张表做断线回放。Run 终态后到达的 `job.updated` 以父 run_id（可空）+ 工作区单调游标登记，去重键 `(wid, job_id, job 状态版本)`。删会话边界定型：删会话时删除其 run 快照与事件，**保留作品档案内的审核/作业引用**（审核依据不随会话删除，§8.2 原则）；job_links 表启用后再补关联清理（裁定 D-含糊-5）。
7. **取消三入口映射表（定型）**：`stopWaiting`（ChatView.tsx:1047-1054）= 只 abort 本地读等待，永不向服务端发取消（M2 后保留该语义，UI 改名“停止查看”）；`pipeline/cancel-turn`（pipeline.py:2268）= 作品线程级取消，语义不变，供非 Run 作业使用；`POST runs cancel`（M2 新增）= Run 级取消，重复取消返回当前终态。R06 只测 sidecar 注册表级取消（空闲/运行中/超时后），不与上面三入口混测（裁定 D-含糊-6）。
8. **selection_revision**：Phase A 不引入新字段。用可验证的等价规则代替：网关写会话当前指针时，在 `record_lock` 内重读会话，仅当当前指针仍等于本轮提交的 `work_id_hint` 时才更新；真正由用户手势触发的 `conversation-bind`（ChatView.tsx:517-521 的“继续制作”）保持无条件。工具内的隐式绑定（agent_tools.py:421）删除。修订号机制推迟 Phase B，且其字段须进新字段保留清单（下条）。
9. **新字段保留清单（硬性，防静默丢弃）**：`schema.normalize_record`（schema.py:413 起逐字段重建）与 `pipeline._normalize_conversation`（pipeline.py:1501-1513 重建 messages）都是白名单式重建，未登记字段保存即丢。Phase A 新增的任何字段（消息的 `client_request_id`、记录的 `operation_id/receipt`、将来的 `run_id/selection_revision`）必须同步登记两处白名单，并补一条 normalize 往返测试（写入→load→save→load 字段不丢）。回归落点：`test_workbench_agent_tools.py` 或 schema 相关既有用例（本轮未核既有 schema 测试文件是否存在，实施时先查）。
10. **R05 故障注入点（定型）**：工具已在 Python 侧 `save_record` 落盘、sidecar fetch 尚未收到响应时断开（注入点 = sidecar `callPythonTool` 的 fetch 中止，tools.ts:124-130 的超时通道可复用）；判定源 = 作品 JSON 内的 operation 记录（Phase A 的 receipt），库只是索引。网关 urlopen 断开、杀进程两种注入推迟 Phase B（裁定 D-含糊-8）。
11. **超时参数串联与 Session 废弃（第 3 轮二选一写死：采与工作区实现一致的「epoch 隔离+懒 dispose」，10s 宽限方案降级为未实现待办登记）**：工具 HTTP 120s（tools.ts:96）自调用起算不变；sidecar 单轮 170s（工作区 session.ts 超时常量，`turnTimeoutMs ?? 170_000`）自出队起算不变（M2 后此计时仍由 sidecar 本地负责，Python 传剩余预算仅作提示字段，不强行对齐）；gateway 180s（agent_gateway.py:606 工作区版 urlopen）在同步路径（Phase A）保持，M2 后只约束受理请求本身。**Session 废弃口径（唯一，删除旧「主动 abort 后 waitForIdle 至多 10s、超限 dispose」表述）**：超时触发时置 `entry.fatal=TURN_TIMEOUT`、epoch++ 隔离迟到事件、调用 `session.abort()`、以 `timeoutPromise` reject 结束本轮 race（session.ts:794-806 工作区版；HEAD 版无 epoch++）；**无 10s 计时、超时分支不 await waitForIdle（race 中 waitForIdle 无界）**；Session 本体由注释自认的懒路径处理（「disposed lazily by the next prompt if it never goes idle」，session.ts:798-799），但当前 `#getOrCreate`（session.ts:488-500 工作区版）对已存在 entry 直接返回、未实现该 entry-check——此缺口登记为 Phase A 待办（落点：`#getOrCreate` 返回已存在 entry 前，若 `epoch` 已 bump 且 `session.isStreaming` 仍为真或废弃标记在案，则先 `dispose` 该 entry 再新建）。**R06 超时断言据此改为三项可测**：①超时轮以 `turn.failed + TURN_TIMEOUT` 终态返回、不产生助手正常回复；②下一轮（同会话新 prompt）可成功完成；③超时后迟到事件被 epoch 丢弃、不串入下一轮累加器。原「10s 宽限后废弃 Session」断言作废，不得再据此验收。
12. **制图规格版本**：规格的唯一落点定在 `pipeline._run_concept_generation`（pipeline.py:990-1007 两条路径已共用同一竖屏前缀，差异只剩 prompt_override 与默认路径的文案拼接，核查属实）；统一规格文档化为一份常量（比例、避让、参考顺序、不得烘焙桌面 UI），`prompt_version` 进 Phase B 的 run 记录字段清单；Pi 侧 prompt.ts 只负责创意细节，不复制规格（裁定 D-含糊-9）。
13. **429 后状态映射**：见 D5（置 `queued-paused`、保留原键、恢复先 lookup/对账）。
14. **server.py 注册清单（硬性）**：新模块须同时登记 `MODULES`（server.py:21）与 `_load_module` 的 deps 闭包（server.py:89 附近元组），否则热重载下调度器用旧代码。本条约束 Phase B；Phase A 不新增模块（gateway/agent_tools 均为既有模块）。

## 5. 本次工作流实施范围（Phase A）与验收

范围 = 双方 implementation_scope 的并集去重，按可验收性排序。明确不做：SQLite RunStore、调度线程、流式事件、父子作业体系、上下文重建、双实例自动隔离、预算阈值。

**A0 基线门**：当前 HEAD 重跑原方案 §11.1 三项留输出（第 1 节）；若假发送不复现，停下重议 M0，不得在陈旧前提上开工。

**A1 首发与发件箱（对应 R01）**：`insertTurn` 一律先 `queued`；`pumpQueue→dispatchTurn` 在任何 await 前同步抢占（先 patch 状态再发请求）；`submitComposer/submitQuestionAnswer/reconcileTurn/manualDispatch` 四入口统一走该入口；`restoreOutboxFor` 改为按 bucket 合并（只更新目标会话条目，不整表替换全局 localTurns——现状整表替换在 ChatView.tsx:241-249，恢复逻辑保留 `sending→unknown`、`queued→queued-paused` 的降级映射）；`heroOnly`（ChatView.tsx:1390）时保留已有探索会话的入口（现状侧栏在 heroOnly 时被隐藏，:1677）。断言：空工作区与已有会话各经点击/Enter/选择卡，恰好 1 次网关 POST、1 条服务端用户消息、1 个终态；同文连发得 2 次 POST。**附带断言（对应第 0 节条件承诺②，A0 复测后生效）**：同页面入口排队第二条后，切会话、切 `#pipeline`、整页刷新三分支各得第 2 次 POST 与第 2 条服务端消息，第二条终态为已完成；三分支复测输出回填第 0 节附录（销项条件见第 8 节第 5 条）。机理依据与风险见第 3 节 R2-D3（store 在卸载后存活、settle 闭包可续 pump、restore 整表替换为已知阻断点）。

**A1 的浏览器验收前置**：确定性假模型须先补“按 conversation 分桶的脚本”（能创建作品、起草、弹卡、延迟、重复调用、写后断流）。此项单独立项排在 A1 之前或并行，否则 R01 只能用探针断言（POST 次数 + 服务端消息数）验收，不以完整创作流程通过为准；现有 `test_workbench_browser.cjs` 的固定等待病灶（原方案 §11.1 已指出）同步改为状态等待。

**A2 归属与写保护（对应 R04 归属部分、R05 工具侧、R10 提案部分）**：
- 删 gateway 全库差集（agent_gateway.py:527-531、:618-622），改从 A3 的工具结果摘要取 created/touched；`_save_assistant` 写指针规则按第 4 节第 8 条（hint 仍匹配才更新）。
- 去掉 `create_wallpaper` 内无条件绑定（agent_tools.py:419-423）；`create_wallpaper` 返回 `created` 标志；已存在 slug 时不套用 `initial_patch`（`create_from_idea` 在文件已存在时直接返回视图，pipeline.py:1096-1097——热点 trend slug 的既有去重语义保持，只拦“新建语义误写旧档”）；同名新建无显式策略时分配新编号或明确报错，二选一写进工具返回契约。
- `derive_pending_interactions` 的 iid 纳入 `proposal_id`（pipeline.py:1727 与 :1819 联动；旧记录只在能唯一匹配时迁移，同版本多提案歧义时刷新重选）。
- `revise_plan/revise_catalog` 的可选 `expected_version`（第 3 节 M4 裁定）：工作区已实现（agent_tools.py:457-480,488/511,647/662 与 tools.ts:637,707），Phase A 剩余 = A0 回归补测三断言（同版本重复提交被拒且档案不变、未传参老路径不变、Schema↔校验一致），不再从零新增代码；若评审决定丢弃工作区改动则按 §3 M4 双口径恢复从零实施。

**A3 sidecar 隔离与配对（对应 R06）**：`#getOrCreate` 不再提前改写 `entry.onEvent`，订阅回调改为读本轮捕获的执行对象（文本、工具表、deadline、取消信号逐轮隔离）；`tools.ts` 透传 toolCallId 并扩结果摘要（M5）；`session.ts:549` 改按 toolCallId 配对；空闲 `cancel` 返回 `cancelled:false` 且不置 fatal，运行中取消后 fatal 在队列排空时清除。断言五组：同会话并发提交、单轮两次同名工具、空闲取消、运行中取消、超时后新发（超时口径按 §4 第 11 条第 3 轮裁定：epoch 隔离+懒 dispose，含 `#getOrCreate` 入口的废弃检查待办），逐组核对回调归属、调用 ID 与终态。

**A4 迟到发布一行修复（对应 R11 的 publish 部分，不宣称 R11 全量）**：`_publish_package`（development.py:246-265）在 `record_lock` 内核对当前 `jobs.build.id == job_key` 且批准快照仍有效，不符则留档为历史包、不改当前交付（对齐 `update_job` 的 :173-174 语义）。

**A5 R02 轻量版（不宣称 R02 全量）**：gateway prompt 接受 `client_request_id`（前端现成的 localId，ChatView.tsx:868，当前提交体 :826-838 未发送）；`_save_turn`/`_normalize_conversation` 保存并按 `(cid, client_request_id)` 去重——命中且已有助手回复则短路返回已存结果，命中但无回复则只补调 Pi 不重复写用户消息；异键同文视为两轮。跨进程响应丢失对账须待 Phase B 的 runs 表，本条验收只到单元级断言。

**验收命令（实施阶段执行，本轮未跑）**：`python -m unittest discover -s tools -p 'test_*.py'`；sidecar 构建后 `node tools/agent-sidecar/scripts/smoke.mjs`（须补“取消后新发一条成功”的断言，原 smoke 的 cancel 用例未续测下一条）；浏览器探针/脚本断言 R01 的 POST 次数。全部使用 `--demo-dir` + 假模型 + 独立端口，不调用真实付费模型/生图/开发构建/真机，不写真实 `studio/` 数据。

**R 编号阶段归属（定型）**：R01=A1；R02=Phase B（A5 为轻量前置）；R03=Phase B；R04=A2（归属部分）；R05=A2 工具侧 + 第 4 节第 10 条注入点；R06=A3；R07=Phase B 流式阶段；R08=Phase B；R09=Phase B M3；R10=A2 提案唯一性部分（其余审批失效语义 Phase B）；R11=A4 部分（全量 Phase B，并补一条“无批准证据触发 build 被拒”）；R12=Phase B（且须过 D6 探针门）；R13=A0 验收卫生（环境变量分端口）+ Phase B M1.5 自动隔离。

## 6. 推迟项与进入门槛（Phase B）

| 里程碑 | 内容 | 进入门槛 |
| --- | --- | --- |
| M1.5 进程隔离 | 按数据目录哈希命名 pidfile/log、独立端口、握手 `instance_id`（D9） | Phase A 全绿；双演示实例并行启停可复现互替故障（或以代码走查+端口冲突探针代替） |
| M2 服务端托管第一片 | runs+attempts+events 三表（迁移+schema_version；第 2 轮裁定，见第 3 节 M2 条）、202 受理、GET 鉴权（D4）、turn_seq/input_hash 冻结契约（第 4 节 1-4）、数据目录所有权锁（D3）、单调度线程+轮询、旧 prompt 同步适配 | 第 4 节全部裁定落纸；双队列归属表（M3 条）完成；**Phase A 全绿**（A1-A5 断言与 A0 基线门全过）**且轻量 R02 回归稳定**（A5 的双提交/异键同文/命中短路三断言连续通过）**且 R04/R05/R06 回归集稳定**；flock 在目标文件系统探针通过 |
| M2b 并发 2 | 全局并发 1→2 | R04 在真实工具链连续通过（冲突与归属断言无失败）后才开 |
| M3 作业与待办 | 父子作业、精确定位/取消（按 (wid, job_id)）、迟到防护全量、长任务跨页追踪 | 出现真实复现（迟到覆盖或部分失败需补图）；job_links 表在此评估启用 |
| M4 流式与上下文 | NDJSON 规范化、SSE 单连接、context_builder（events 表已于 M2 建，M4 只做消费与回放） | Pi 历史注入 spike 结论落附录（D6） |
| M5 质量与运维 | 工具契约清单统一、技能拆分、制图规格文档化、启动自检、评测集 | §8.3/§11.3 数值完成标定（D10）；行为评测样本的脱敏来源与授权写明（原含糊点未决，不得先行采集） |

## 7. 对发布与回滚的影响

- **Phase A 发布**：前端改动需重建 `tools/workbench/dist`（studio.sh 启动时自动比对构建，见 studio.sh `frontend_needs_build`）；sidecar 改动需 `npm run build --prefix tools/agent-sidecar` 生成 `dist/index.js`，否则运行的是旧构建。网关/工具为 Python 源码，`_load_module` 按 mtime 热重载（server.py:89-105），重启即生效。`client_request_id` 与各类新字段均为纯新增，前端旧版不发送时行为不变（去重自然不命中）。
- **Phase A 回滚风险（重点）**：新字段写入会话/作品 JSON 后，若回退到旧二进制，旧 `normalize_*` 白名单会**静默丢弃**这些字段（第 4 节第 9 条）。回滚规程：回退前先导出含新字段的会话/作品清单；或先发布“仅扩白名单、不改行为”的兼容读版再回退。规划/概念批准凭据、wid、签名包哈希一律不因回滚而迁移或变更（沿用原方案 §10.1 第 1 条）。
- **Phase B 发布门**：运行库在 `ctx.data/.runtime/` 下（真实环境落在 `studio/.runtime/`，演示独立目录），须加入版本控制排除（当前 `.gitignore` 无此条，M2 时补）并纳入备份（已受理未执行的输入只存在库里）。功能开关 `runs_v1 → parallel_runs → stream_events` 依次放行；流式可退回轮询、并发可降为 1、整体回退先停新受理再导出未决清单。禁止双跑有副作用的工具（新旧两套队列只许一套受理，§5 契约冻结时写死盘点表：`conversation-send`、`pipeline/chat`、`pending_queue` 与新 runs 的调用方清单）。

## 4 附. 补充裁定（第 3 轮补，归 §4 序列管辖）

15. **错误码↔下一步映射（第 3 轮补，闭合 DeepSeek 建议）**：`agent_tools.py:27-36` 已有稳定码表，§6 错误策略一律以此为准，不得另造：`VALIDATION_FAILED`（按 field_errors 修正，有变化才重试一次）/ `VERSION_CONFLICT`（重读 get_wallpaper 取新 version+plan_digest；同字段冲突或改变审核依据→交用户）/ `STAGE_NOT_ALLOWED`（说明阻塞、停止该动作）/ `NEEDS_APPROVAL`（retryable=False，:32；向用户说明待确认对象并停止，模型不得代签——与 AGENTS.md 两道人工门一致）/ `JOB_RUNNING`（返回已有 job 句柄禁止重发，见 §3 作业条）/ `REFERENCE_READONLY`（提示改选目标 wid）/ `WALLPAPER_NOT_FOUND`（先 list 再操作）/ `TOOL_UNAVAILABLE`（瞬时性只读失败限次退避，写入失败转 §4 第 10 条对账面）。`next_action/effect_state/field_errors` 扩展字段只在 Phase B 契约冻结时定义，Phase A 继续沿用现有 envelope（`_err`，agent_tools.py:55-61）。
16. **draft_session_id 生命周期（第 3 轮补，闭合含糊点）**：Phase A 不引入服务端 `draft_session_id`。现状是前端本地草稿桶——`ensureConversation`（ChatView.tsx:425，HEAD 版）失败时走 `settleUnknown` 且不建服务端会话；`pipeline/conversation-create`（pipeline.py:2204）无去重键。裁定：Phase A 的「先查后建」时序 = 前端先以本地桶标记创建意图，建档成功后把返回 cid 回填到该桶全部条目（工作区已有此回填，ChatView.tsx:839-845）；建档响应丢失时不自动重建，条目停在 `unknown` 态走人工对账按钮（沿用 §0 ①组「禁止静默重放」），不得用草稿键自动补建以免空会话重复。服务端 `draft_session_id` 去重列为 Phase B 可选项，仅当出现「建档响应丢失」真实复现时才立项；届时与 lookup 的衔接键 = cid + draft_session_id 双键。
17. **技能版本来源（第 3 轮补，闭合 R12 子含糊）**：`list_skills/load_skill`（agent_tools.py:292-317）现无 version 字段。裁定：Phase B 的技能版本 = 技能文件内容 SHA256（`skills` 模块读文件时计算，随目录一起返回，缓存键 = name+sha）；版本变更判定 = sha 变化即失效已加载会话副本、强制重载。R12 的「技能版本变更后继续创作」断言以 sha 变化为触发点，不另造版本号体系。
18. **心跳/过期窗口数字（第 3 轮补，闭合 §4.4 含糊）**：定型为可调常量——调度线程每 5s 更新 `attempts.heartbeat_at`；过期窗口 30s（6 次心跳未更新且 owner 进程不在存活集合内 → 标 `interrupted`、撤销该 attempt 写权）；Pi 存活判定不以 `/agent/health` 为准（该口只证进程活着，agent_gateway.py:216-225 自述 ok 仅模型就绪），须以「该 attempt 的 prompt 请求未返回」为在飞标记。R08 以「杀 sidecar 子进程→30s 内转 interrupted」为可测断言，数字在演示夹具上标定后回填本条。
19. **cancel 映射与 429/lookup 衔接（第 3 轮补）**：三入口映射见第 4 节第 7 条，另补迁移口径——前端 `stopWaiting` 改名「停止查看」时同步废弃旧文案调用点（工作区 ChatView.tsx:1047-1054 区段），`pipeline/cancel-turn` 在 M2 后仅服务非 Run 作业且不再被聊天页调用。429 衔接见 D5：前端置 `queued-paused`、保留 `client_request_id`；恢复流程固定为「先 lookup（M2）/先点对账（Phase A）→ 确认服务端无此键才以同键重发」，禁止换键重发（换键即双 Run）。并发 2 开启条件见第 6 节 M2b 行（R04 真实工具链连续通过），与 R03 无关。
20. **attention 越队规则（第 3 轮写死，闭合 DeepSeek 未决登记要求；原稿 grep attention 零命中确有遗漏）**：同一会话 FIFO 为默认顺序（§4 第 2 条 turn_seq）；当在途 Run 进入 `attention`（等用户选择/审规划/审画面）而释放执行槽时，后续 Run 的豁免规则定型为：①**只读讨论与他作查询可越队**（不触碰待审作品的 list/get、普通讨论、向 B 提交受理）；②**触碰同一待审作品（同 wid 且涉写）的后续 Run 不得越队**，仍按 turn_seq 排队等待，且该 Run 若被识别为对在审稿的修改意见，按 §3 M3 归属表处理（不自动登记 pending_queue）；③不同作品的写型 Run 在全局并发 1 下仍串行执行、不因越队获得并行。Phase A 无 Run 队列，本条只约束 Phase B 调度器实现与 R03 断言（R03 的 A2 须声明其类型：讨论型可先行、写型待审作品须阻塞）。

## 8. 仍未决与待探针（明确记录，不假装解决）

1. 【第 2 轮已裁定，销项】events 表归属：进 M2 三表（runs+attempts+events），M4 只消费不新建（见第 3 节 M2 条、第 6 节 M2/M4 行）。原“两表 vs 三表”分歧关闭；M2 进入门同时含两阶段门（Phase A 全绿 + 轻量 R02 回归稳定 + R04/R05/R06 回归集稳定），不存在第二口径。
2. 【第 2 轮已裁定，销项】`expected_version` 阶段归属：必进 Phase A（见第 3 节 M4 条），删除原“可降级 Phase B、实施自定”的表述。若实施中确需延期，须作为显式变更记录写入 PR 并同步降级 R04 断言范围，不得静默自定。
3. Pi 历史注入、flock-on-NTFS、双标签 selector 修订号的可行性均待探针，结论以附录实测为准，不以本方案任何一方的推测为准。
4. §11.1 三项基线结果在本方案中仅作“原方案声称”引用；A0 重跑输出（含“切页面后仍派发”三分支复测）归档回填附录后，第 0 节条件承诺②与本节第 4 条一并销项。
5. 【第 2 轮新增待确认】第 0 节条件承诺②的复测口径：A0 复测须覆盖“切会话（恢复 ChatView）/切 #pipeline（卸载）/整页刷新（重挂+restore）”三分支且保留网关 POST 计数与服务端消息数截图/日志；复测通过的判定 = 修复后三分支各得 2 次 POST、2 条服务端消息，第二条状态为已完成而非 `queued-paused`。此口径若有异议在评审时提出，写入附录锁定。
6. 【第 3 轮降级更正：删除旧「无剩余实质分歧，自称已全部裁定」表述】原第 3 轮稿自称双模型不一致点已全部裁定，与 DeepSeek 复核不符（attention 越队原文无裁定、expected_version 与 10s 宽限两处现状陈述双口径矛盾，均见 §3 M4 条与 §4 第 11 条第 3 轮更正）；现降级为：**Phase A 范围内分歧已清零（events 三表、进入门、build 门缺口定位、R05 注入点、制图规格落点均已裁定，见 §3/§4），Phase B 开工前仍须过探针门**——Pi 历史注入、flock-on-NTFS、修订号可行性（§8 第 3 条）与 A0 三分支复测（§8 第 4-5 条）未回填前，不得宣称 Phase B 可开工；attention 越队规则已于 §4 第 20 条写死，不再列未决。workspace 维度与错误码映射见 §3 M2 条与 §4 第 15 条。

（完）