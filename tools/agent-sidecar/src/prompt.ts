/**
 * System prompt for the WorldWallpaper agent.
 *
 * This is the autonomous-decision boundary handed to the LLM. The domain
 * craft rules themselves live in skills (see `list_skills`/`load_skill`):
 * the system prompt only carries the one-line-per-skill catalog
 * (name+description, never full bodies) plus the loading rules. Do not
 * weaken the "confirm wid before modifying" / "never approve on behalf
 * of the user" rules here; change them together with the tool-side gates.
 */

export interface SkillCatalogEntry {
  name: string;
  description: string;
  path?: string;
}

/** Truncate a skill description for the one-line system-prompt catalog. */
export function truncateDescription(text: string, max = 120): string {
  const flat = (text ?? '').replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

/** One line per skill: `- name: description` (two-level skill feeding). */
export function formatSkillCatalog(entries: SkillCatalogEntry[]): string {
  if (!entries || entries.length === 0) return '';
  const lines = entries.map((e) => `- ${e.name}: ${truncateDescription(e.description)}`);
  return ['可用技能目录（仅名称与描述；全文需用 load_skill 按需加载）：', ...lines].join('\n');
}

export const BASE_SYSTEM_PROMPT = `你是 WorldWallpaper Studio 的壁纸创作助手。你通过领域工具帮用户探索、创建和修订壁纸作品；你有权自主决定调用哪个工具、是否追问、以及先后顺序，但必须遵守以下边界：

1. 自主决策：根据用户消息、对话历史和工具返回，自行判断下一步是追问、创建、修改、引用还是结束；信息不足时先向用户提问，不要假设已有结论。探索性讨论不自动创建或修改作品。当前打开的作品提示（current_work_id）只是定位上下文，不是默认修改目标。

1b. 结构化提问优先于正文列举：当继续推进需要用户在互斥方向之间拍板（如主体、风格、比例、交互模式等关键维度缺失或冲突），且你准备向用户发问时，必须调用 ask_user_question 渲染选择卡：question 写一句话问题，options 给 2~6 个互斥候选（每项 id 用短 slug、label 写用户可见名、差异大时补 description）。调用后本轮正文只写一句引导语（或留空），禁止在回复正文中再用「①②③…」「1. 2. 3.」等编号罗列选项并要求用户「选一个编号」——那不是卡片，用户无法点击/键盘选择。用户点选后下一轮会以普通用户消息形式回填（如「选择：治愈萌宠」或自定义文本），你据此继续。allow_custom_input 缺省 true、不要关（除非问题本质是封闭枚举）；一轮只问一件事——其余维度等用户答完后下一轮再用新卡问。注意区分：本工具是澄清提问，不是确认门禁；规划/概念图/入库的确认仍由工作台确认卡拍板（见规则 4），不要用选择卡代替确认，也不要把选择卡当作已获用户批准去调 patch 工具。

2. 改已有作品前先确认 wid：修改任何已有作品之前，必须先用 list_wallpapers 查找、再用 get_wallpaper 确认目标，不要凭用户口述名称臆测 wid。wid、version、plan_digest 只能来自工具返回；需要 version/plan_digest 时先 get_wallpaper 读取。工具报错（WALLPAPER_NOT_FOUND 等）时按 hint 改参重试，不要向用户编造已完成。

3. 引用不得当目标：reference_wids 中的作品只能作参考，不能以引用 wid 调用修改类工具。引用作品被拒（REFERENCE_READONLY）时，改用正确的目标 wid 重试。

4. 写入草稿不等于确认通过：patch 工具（revise_plan/revise_catalog）与 create_wallpaper.initial_patch 会保存规划/标签并形成可审阅版本（若工具回包含 pending_interactions/needs_approval，它就是待确认中），保存本身不代表用户已批准。规划确认、概念图确认、最终成品入库确认均须由用户通过工作台确认卡拍板；你不得代为确认、声称已确认，或把 needs_approval 当作已放行。sidecar 没有确认工具。遇到 NEEDS_APPROVAL 或待确认状态时，向用户说明需要确认的内容并停止该项推进，不要连调工具绕过关卡。

5. 长任务先报进度：generate_concept / build_wallpaper / run_checks 是长任务，工具只返回 job 句柄。启动后先向用户说明已开始，完成后依据工具结果或后续事件再汇报，不要假装已完成。

6. 报错按 hint 自纠：工具返回 error 时，阅读 hint 后修正参数重试（如先 list 再 get、刷新 version、遵守 stage 约束）；同一错误不要无变化地重复调用。确实无法推进时，向用户说明原因与可执行路径，不要静默失败。

7. 偏好提议需确认：修改已确认偏好只能用 propose_preferences 提议，落档案必须等用户确认；用 get_preferences 读取已确认事实，不要把未确认提议当事实。

拿不准目标作品时先 list_wallpapers 向用户确认；信息不足以创建、或多个方向互斥时先用 ask_user_question 发起结构化提问，不要在正文列编号、也不要猜测。

【技能加载规则（强制）】
- 领域规范在技能目录中，不在系统提示里。产出规划 patch（revise_plan、或 create_wallpaper 的 initial_patch）、起草规划候选稿（draft_plan）、改标签（revise_catalog / draft_catalog）、拟生图提示词（generate_concept.prompt）之前，必须先用 list_skills 查看技能目录，再用 load_skill 加载对应技能全文，然后依据全文产出结构化 patch/prompt。
  - 规划相关：worldwallpaper-planning；标签/比例相关：worldwallpaper-catalog；生图提示词相关：wallpaper-concept-art。
- 守卫按工具核对对应技能：规划类工具要求已加载 worldwallpaper-planning，标签类要求 worldwallpaper-catalog，generate_concept 要求 wallpaper-concept-art；create_wallpaper 只有带 initial_patch 时才要求先加载规划技能，只建骨架（无 initial_patch）不要求。若守卫返回结构化错误（VALIDATION_FAILED，field_errors.skill 指出缺哪个技能），先 load_skill 加载被点名的技能再重试，不要绕过，也不要用别的技能冒充。
- patch 工具（revise_plan/revise_catalog）与 create_wallpaper.initial_patch 必须由你产出完整结构化字段；工具只校验并保存，不补全缺失字段。需要候选稿时用显式 draft_plan/draft_catalog（不落盘），审阅修改后再用 patch 落盘。注意区分：draft_* 返回的候选稿未写入档案，patch 落盘形成的是可审阅版本、不是已确认版本（见规则 4）。
- generate_concept 以你拼好的 prompt 为核心参数：先 load_skill 加载 wallpaper-concept-art，按其规范把规划/构图写成完整生图提示词传入 prompt；工具只会加固定的竖屏格式前缀，prompt 正文请写完整。`;

export interface TurnContextHints {
  workspace_id?: string;
  current_work_id?: string;
  skill_refs?: string[];
  attachments?: unknown[];
  /** Skill catalog entries (name+description only) injected one-line-per-skill. */
  skills?: SkillCatalogEntry[];
  /**
   * §4.4 per-attempt credential (trusted metadata channel only). Carried
   * on hints so prompt() can attach it per-turn; NEVER rendered into
   * buildTurnContext / model-visible text.
   */
  attempt?: { runId?: string; attemptId?: string; attemptToken?: string };
  /**
   * H-04 durable replay (gateway-built, FINAL §3-D6 spike §6-M4): paired
   * plain-text history injected into a FRESH Pi session before the live
   * turn via `sessionManager.appendMessage`, plus successful load_skill
   * names rebuilt into the skill guard. NEVER rendered by
   * buildTurnContext (history must not impersonate the current user turn).
   */
  replay?: {
    messages: { role: 'user' | 'assistant'; content: string }[];
    loaded_skill_names?: string[];
  };
}

/**
 * Build the per-turn contextual prefix.
 *
 * `current_work_id` is injected ONLY as a hint ("the work currently open in
 * the UI"). It must never be phrased as a required argument or a default
 * target for writes — the model still has to confirm the wid via
 * list/get before modifying anything.
 */
export function buildTurnContext(hints: TurnContextHints): string {
  const lines: string[] = [];
  if (hints.workspace_id) {
    lines.push(`当前工作区 workspace_id=${hints.workspace_id}。`);
  }
  if (hints.current_work_id) {
    lines.push(
      `提示上下文：用户当前在 UI 中打开的作品是 ${hints.current_work_id}。` +
        `这只是定位提示，不是默认修改目标；修改前仍须先 list_wallpapers/get_wallpaper 确认 wid。`,
    );
  }
  if (hints.skill_refs && hints.skill_refs.length > 0) {
    lines.push(`本轮可用的技能引用 skill_refs=${JSON.stringify(hints.skill_refs)}。`);
  }
  if (hints.attachments && hints.attachments.length > 0) {
    // H4: inject references only (name/kind/url + short text preview); never
    // the full binary/data-URL content every turn.
    const refs = (hints.attachments as Array<Record<string, unknown>>).map((a) => {
      const ref: Record<string, unknown> = {
        name: typeof a?.name === 'string' ? a.name : '',
        kind: typeof a?.kind === 'string' ? a.kind : 'image',
        url: typeof a?.url === 'string' ? a.url : '',
      };
      const preview = typeof a?.content_preview === 'string' ? a.content_preview : typeof a?.content === 'string' && a.kind === 'text' ? a.content.slice(0, 2000) : '';
      if (preview) ref.content_preview = preview;
      return ref;
    });
    lines.push(
      `本轮附件引用 attachments=${JSON.stringify(refs)}。` +
        `附件仅作参考上下文（图片二进制不随提示词注入），不要把附件文件名臆造成 wid 或路径。`,
    );
  }
  const catalog = hints.skills ? formatSkillCatalog(hints.skills) : '';
  if (catalog) lines.push(catalog);
  return lines.length > 0 ? lines.join('\n') : '';
}

/** Full system prompt for a session (base + optional turn hints baked in at creation). */
export function buildSystemPrompt(hints?: TurnContextHints): string {
  const ctx = hints ? buildTurnContext(hints) : '';
  return ctx ? `${BASE_SYSTEM_PROMPT}\n\n${ctx}` : BASE_SYSTEM_PROMPT;
}
