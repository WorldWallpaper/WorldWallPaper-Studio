/**
 * Domain tools for the WorldWallpaper agent.
 *
 * Tool names and parameter schemas are the agent-facing contract.
 * Division of labour: patch tools (revise_plan/revise_catalog) only
 * validate + persist structured patches produced by the *main* model — they
 * never run a hidden sub-model. Explicit draft tools (draft_plan/
 * draft_catalog) are the ONLY place a second model may generate a
 * candidate, returned in full for main-model review before any patch
 * persists it. Skill catalog (list_skills/load_skill) externalizes domain
 * craft rules; generate_concept takes an explicit main-model `prompt`.
 * Each tool's `execute` POSTs to the Python tool end:
 *   POST <WWP_STUDIO_BASE_URL>/studio-api/agent-tools/<tool_name>
 *   body: { _studio_token?, conversation_id, params }
 * and feeds the Python `{ ok, data?, error? }` envelope back to the model.
 *
 * Error protocol: errors are data, not exceptions. When the
 * Python end is unreachable the tool returns a structured
 * TOOL_UNAVAILABLE result — it never throws, so a dead Python backend can
 * never crash the sidecar.
 */
import { randomBytes } from 'node:crypto';
import { Type } from 'typebox';
import { defineTool, type ToolDefinition } from '@earendil-works/pi-coding-agent';


// NOTE (verified on 1.10.0): `Type` no longer lives in
// `@earendil-works/pi-ai`. The
// schema type used by ToolDefinition is `typebox` (pi-coding-agent deps:
// typebox 1.3.27), pinned exactly in package.json. `additionalProperties:
// false` on object schemas so the Python end rejects stray
// fields instead of silently ignoring them — same spirit as the LLM-facing
// contract, enforced here for every tool.

/** Envelope returned by the Python tool end (POST /studio-api/agent-tools/<name>). */
export interface PythonToolEnvelope {
  ok: boolean;
  data?: unknown;
  error?: {
    code: string;
    message: string;
    hint?: string;
    retryable?: boolean;
    field_errors?: Record<string, string>;
  };
}

/** Normalized result the sidecar reports per tool call in /agent/prompt responses. */
export interface ToolCallRecord {
  name: string;
  args: unknown;
  ok: boolean;
  error_code?: string;
  /**
   * Phase A (FINAL §5/A3): Pi toolCallId, threaded from the execute
   * callback's first argument so session.ts pairs tool_execution_end
   * events to THIS call instead of find-by-name.
   */
  tool_call_id?: string;
  /**
   * Phase A (FINAL §5/A2): whitelisted receipt extracted from a
   * successful Python envelope. The gateway attributes created/touched
   * works from this, never from a whole-library diff. Only wid/created/
   * job_id/version are copied; nothing else crosses.
   */
  receipt?: { wid?: string; created?: boolean; job_id?: string; version?: number };
  /** D-M6: success-path needs_approval payload (e.g. pending_interactions). */
  needs_approval?: unknown;
  /**
   * Choice-card (§1.4 third capture chain): normalized question_request
   * payload from a successful local ask_user_question call. Parallel to
   * needs_approval — a clarification question ("待答复"), NOT a gate
   * ("待确认"): no endpoint, no interaction_drafts, no resolve-interaction.
   */
  question_request?: unknown;
}

/**
 * Wire shape of the turn-end `question_request` (design §1.3). The sidecar
 * fills question_id/conversation_id/question/options/toggles; the Python
 * gateway backfills turn_id/created_at when persisting the assistant turn.
 * Length caps (question 300 / label 120 / description 300 / options 2~6)
 * are the shared contract with agent_gateway._sanitize_question_request —
 * keep both sides in sync.
 */
export interface QuestionRequest {
  question_id: string;
  conversation_id?: string;
  turn_id?: string;
  question: string;
  options: { id: string; label: string; description?: string }[];
  allow_multiple?: boolean;
  allow_custom_input?: boolean;
  default_option_id?: string;
  created_at?: string;
}

export interface ToolBridgeConfig {
  /** Base URL of the Python studio server, e.g. http://127.0.0.1:8787 (no trailing slash). */
  studioBaseUrl: string;
  /** Shared secret forwarded as `_studio_token` when set (env WWP_STUDIO_TOKEN). */
  studioToken?: string;
  /** Per-request timeout for Python tool calls (ms). */
  timeoutMs?: number;
}

/**
 * FINAL §4.4 attempt credential channel: per-turn trusted metadata set by
 * the registry from the gateway prompt payload (body-level only). The
 * raw `_attempt_token` is attached by callPythonTool at the body layer
 * and is NEVER placed in params, events, logs or model-visible text.
 */
export interface AttemptCredential {
  runId?: string;
  attemptId?: string;
  attemptToken?: string;
}

export type ToolCallObserver = (record: ToolCallRecord) => void;

const DEFAULT_TOOL_TIMEOUT_MS = 120_000;

/**
 * A single tool call against the Python end. Never throws: transport errors
 * and non-JSON responses are converted to a TOOL_UNAVAILABLE envelope so the
 * model (and the sidecar) always see structured data.
 */
export async function callPythonTool(
  config: ToolBridgeConfig,
  toolName: string,
  conversationId: string,
  params: Record<string, unknown>,
  signal?: AbortSignal,
  attempt?: AttemptCredential,
  toolCallId?: string,
): Promise<PythonToolEnvelope> {
  const timeoutMs = config.timeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS;
  const controller = new AbortController();
  const onAbort = () => controller.abort(signal?.reason);
  if (signal) {
    if (signal.aborted) controller.abort(signal.reason);
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(new Error(`tool timeout after ${timeoutMs}ms`)), timeoutMs);
  try {
    const body: Record<string, unknown> = { conversation_id: conversationId, params };
    if (config.studioToken) body._studio_token = config.studioToken;
    // §4.4 body-layer attempt metadata (trusted channel only; params is
    // model-controlled and must never carry these keys — Python strips
    // same-named params keys before verifying).
    if (attempt?.runId) body._run_id = attempt.runId;
    if (attempt?.attemptId) body._attempt_id = attempt.attemptId;
    if (attempt?.attemptToken) body._attempt_token = attempt.attemptToken;
    if (toolCallId) body._tool_call_id = toolCallId;
    const res = await fetch(`${config.studioBaseUrl}/studio-api/agent-tools/${toolName}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const text = await res.text();
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return {
        ok: false,
        error: {
          code: 'TOOL_UNAVAILABLE',
          message: `Python 工具端返回非 JSON 响应 (HTTP ${res.status})`,
          hint: 'Python 工具端尚未启动或路径错误，请确认 WWP_STUDIO_BASE_URL',
          retryable: true,
        },
      };
    }
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && 'ok' in parsed) {
      return parsed as PythonToolEnvelope;
    }
    return {
      ok: false,
      error: {
        code: 'TOOL_UNAVAILABLE',
        message: `Python 工具端返回未知响应格式 (HTTP ${res.status})`,
        hint: 'Python 工具端尚未启动或契约不匹配，请确认 POST /studio-api/agent-tools/<tool_name>',
        retryable: true,
      },
    };
  } catch (err) {
    const aborted = controller.signal.aborted;
    const detail = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      error: {
        code: 'TOOL_UNAVAILABLE',
        message: aborted
          ? `调用 Python 工具 ${toolName} 超时或被取消: ${detail}`
          : `无法连接 Python 工具端 (${config.studioBaseUrl}): ${detail}`,
        hint: 'Python 工具端尚未启动',
        retryable: true,
      },
    };
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onAbort);
  }
}

/**
 * Phase A (FINAL §5/A2): extract the whitelisted attribution receipt
 * from a successful Python envelope. Only wid/created/job_id/version
 * cross; everything else stays in the tool result seen by the model.
 */
export function toolReceipt(envelope: PythonToolEnvelope): ToolCallRecord['receipt'] {
  if (!envelope.ok) return undefined;
  const data = (envelope as { data?: unknown }).data;
  if (!data || typeof data !== 'object') return undefined;
  const d = data as Record<string, unknown>;
  const receipt: NonNullable<ToolCallRecord['receipt']> = {};
  if (typeof d.wid === 'string' && d.wid) receipt.wid = d.wid;
  if (d.created === true) receipt.created = true;
  if (typeof d.job_id === 'string' && d.job_id) receipt.job_id = d.job_id;
  if (typeof d.version === 'number') receipt.version = d.version;
  return Object.keys(receipt).length ? receipt : undefined;
}

/**
 * H-06 truncation layer (FINAL-plan §5/A3 receipt parsing unaffected:
 * `details` always carries the ORIGINAL full envelope; only the model-
 * facing `content` text is capped).
 *
 * Calibration (measured against the demo-sealed envelopes, 2026-12-15):
 * a fresh-work get_wallpaper envelope is ~1.8k chars; a fully-planned
 * work reaches ~14k (plan field alone allows 12k). load_skill of the
 * authoring skill is ~12.3k chars and is explicitly resident (never
 * truncated). The 8000-char default therefore lets ordinary envelopes
 * pass whole while bounding the tail; get_wallpaper gets a tighter
 * 4000-char summary because its big fields (plan/attributes) are
 * re-fetchable by `fields` subset. Caps are in characters, matching the
 * wire format this layer bounds.
 */
const DEFAULT_RESULT_LIMIT = 8000;
const RESULT_LIMITS: Partial<Record<string, number>> = {
  get_wallpaper: 4000,
};
/** Judge-field whitelist for get_wallpaper summaries: these English keys
 * must survive truncation verbatim (revise_plan compares version/digest). */
const GET_WALLPAPER_KEEP = ['wid', 'stage', 'version', 'plan_digest'] as const;

/** Truncate an oversized envelope into a model-facing summary object. */
function summarizeOversized(toolName: string, envelope: PythonToolEnvelope, limit: number): Record<string, unknown> {
  const data = (envelope as { data?: unknown }).data;
  const summary: Record<string, unknown> = { ok: envelope.ok, truncated: true };
  if (toolName === 'get_wallpaper' && data && typeof data === 'object') {
    const d = data as Record<string, unknown>;
    for (const key of GET_WALLPAPER_KEEP) {
      if (key in d) summary[key] = d[key];
    }
    summary.hint = '结果过长已摘要：判据字段（wid/stage/version/plan_digest）已保全；用 fields 传子集取剩余字段（如 fields=["plan"]），不要凭摘要臆测大字段内容。';
  } else {
    summary.hint = `结果过长（>${limit} 字符）已截断；如需完整字段，请用更窄的查询参数或字段级工具再取。`;
  }
  if ((envelope as { error?: unknown }).error) summary.error = (envelope as { error?: unknown }).error;
  return summary;
}

/** Feed a Python envelope back to the model as a tool result. */
export function toToolResult(envelope: PythonToolEnvelope, toolName?: string): {
  content: { type: 'text'; text: string }[];
  details: PythonToolEnvelope;
  isError?: boolean;
} {
  const full = JSON.stringify(envelope);
  let text = full;
  let resident = false;
  if (toolName === 'load_skill' && envelope.ok) {
    // Resident skill bodies stay whole in history (they are the craft
    // rules the model must keep applying); the envelope is marked so
    // later metering (H-15) can account for them separately.
    resident = true;
    text = JSON.stringify({ ...(envelope as unknown as Record<string, unknown>), resident: true });
  } else if (toolName) {
    const limit = RESULT_LIMITS[toolName] ?? DEFAULT_RESULT_LIMIT;
    if (full.length > limit) {
      text = JSON.stringify(summarizeOversized(toolName, envelope, limit));
    }
  }
  void resident;
  return {
    content: [{ type: 'text', text }],
    details: envelope,
    ...(envelope.ok ? {} : { isError: true }),
  };
}

type ExecuteFn = (
  toolCallId: string,
  params: Record<string, unknown>,
  signal?: AbortSignal,
  onUpdate?: unknown,
  ctx?: unknown,
) => Promise<{ content: { type: 'text'; text: string }[]; details: PythonToolEnvelope; isError?: boolean }>;

/**
 * Skill guard: tools that need
 * domain craft rules require a successful `load_skill` in this conversation
 * first. State is per-conversation, in-memory only in the sidecar (a restart
 * simply requires re-loading — cheap and stateless on the Python side).
 *
 * Tradeoff: read-only tools and create-without-initial_patch stay unguarded
 * (fair skeleton / read-only / deterministic heuristic path), because blocking
 * them would deadlock basic flows. The guard's purpose is only to keep the main
 * model informed by the craft rules before it authors patches/prompts/drafts.
 * It now checks the *specific* skill each tool needs, not just any loaded
 * skill, so loading an unrelated skill cannot satisfy revise_plan.
 */
/** Skills that must be loaded before each guarded tool can auteur patches/prompts. */
export const REQUIRED_SKILL_BY_TOOL: Partial<Record<string, string>> = {
  draft_plan: 'worldwallpaper-planning',
  revise_plan: 'worldwallpaper-planning',
  draft_catalog: 'worldwallpaper-catalog',
  revise_catalog: 'worldwallpaper-catalog',
  generate_concept: 'wallpaper-concept-art',
};
// create_wallpaper is guarded only path-wise: see requiredSkillFor().
export const SKILL_GUARDED_TOOLS = [
  'draft_plan',
  'draft_catalog',
  'revise_plan',
  'revise_catalog',
  'generate_concept',
  'create_wallpaper',
] as const;
export type SkillGuardedTool = (typeof SKILL_GUARDED_TOOLS)[number];

/** H-05 unified skill id: accept bare names and ``scope/name`` (skills.py
 * entries() format the UI passes in), strip the scope prefix; the bare
 * name is the canonical guard key — mirrors agent_tools._normalize_skill_name. */
export function normalizeSkillName(raw: string): string {
  const text = (raw ?? '').trim();
  const slash = text.indexOf('/');
  return slash >= 0 ? text.slice(slash + 1) : text;
}

/** In-memory per-conversation loaded-skill registry (sidecar only). */
export class LoadedSkillRegistry {
  readonly #byConversation = new Map<string, Set<string>>();

  hasLoaded(conversationId: string, skillName?: string): boolean {
    const set = this.#byConversation.get(conversationId);
    if (!set || set.size === 0) return false;
    return skillName ? set.has(normalizeSkillName(skillName)) : true;
  }

  markLoaded(conversationId: string, name: string): void {
    let set = this.#byConversation.get(conversationId);
    if (!set) {
      set = new Set<string>();
      this.#byConversation.set(conversationId, set);
    }
    set.add(normalizeSkillName(name));
  }

  clear(conversationId: string): void {
    this.#byConversation.delete(conversationId);
  }

  loadedNames(conversationId: string): string[] {
    const set = this.#byConversation.get(conversationId);
    return set ? [...set] : [];
  }

  /** Build the structured guard error envelope (same shape as Python errors). */
  guardError(toolName: string, requiredSkill?: string): PythonToolEnvelope {
    const skill = requiredSkill ?? REQUIRED_SKILL_BY_TOOL[toolName];
    return {
      ok: false,
      error: {
        code: 'VALIDATION_FAILED',
        message: skill
          ? `工具 ${toolName} 需要先加载技能 ${skill}。`
          : `工具 ${toolName} 需要先加载领域规范技能。`,
        hint: skill
          ? `先用 load_skill 加载技能 ${skill}，再重试。只加载别的技能不能代替它。`
          : '先调用 list_skills 查看技能目录，再用 load_skill 加载相关技能，然后重试。',
        retryable: true,
        field_errors: { skill: `not_loaded: call load_skill ${skill ?? ''} first`.trim() },
      },
    };
  }
}

/** Which skill a call must have loaded, if any. create_wallpaper without initial_patch only builds a skeleton and stays unguarded. */
export function requiredSkillFor(toolName: string, args?: Record<string, unknown>): string | undefined {
  if (toolName === 'create_wallpaper') {
    const patch = args?.initial_patch;
    return patch != null && typeof patch === 'object' ? 'worldwallpaper-planning' : undefined;
  }
  return REQUIRED_SKILL_BY_TOOL[toolName];
}

/** H-07 hard circuit breaker: identical (tool, args) invocations beyond
 * this count in one conversation are refused with retryable:false so a
 * model loop cannot burn the turn budget re-hitting the same fault.
 * The counter lives in the makeTool closure (per buildTools instance,
 * i.e. per conversation session) and resets with the session. */
const SAME_ARG_BUDGET = 3;

function stableArgsKey(params: unknown): string {
  try {
    return JSON.stringify(params ?? {}, Object.keys(params as Record<string, unknown>).sort());
  } catch {
    return String(params ?? '');
  }
}

function makeTool(
  name: string,
  label: string,
  description: string,
  parameters: ReturnType<typeof Type.Object>,
  config: ToolBridgeConfig,
  conversationId: string,
  observe?: ToolCallObserver,
  skillGuard?: LoadedSkillRegistry,
  getAttempt?: () => AttemptCredential | undefined,
): ToolDefinition {
  const sameArgCounts = new Map<string, number>();
  const execute: ExecuteFn = async (toolCallId, params, signal) => {
    const argKey = stableArgsKey(params);
    const seen = (sameArgCounts.get(argKey) ?? 0) + 1;
    sameArgCounts.set(argKey, seen);
    if (seen > SAME_ARG_BUDGET) {
      const envelope: PythonToolEnvelope = {
        ok: false,
        error: {
          code: 'TOOL_UNAVAILABLE',
          message: `同参重复调用已熔断（第 ${seen} 次）：工具 ${name} 参数未变化，继续重试不会改变结果。`,
          hint: '停止以相同参数重复调用该工具；改参数、换工具，或向用户说明阻塞后结束本轮。',
          retryable: false,
        },
      };
      observe?.({
        name,
        args: params ?? {},
        ok: false,
        tool_call_id: toolCallId,
        error_code: 'TOOL_UNAVAILABLE',
      });
      return toToolResult(envelope, name);
    }
    const requiredSkill = requiredSkillFor(name, (params ?? {}) as Record<string, unknown>);
    if (requiredSkill && skillGuard && !skillGuard.hasLoaded(conversationId, requiredSkill)) {
      const envelope = skillGuard.guardError(name, requiredSkill);
      observe?.({
        name,
        args: params ?? {},
        ok: false,
        tool_call_id: toolCallId,
        error_code: envelope.error?.code ?? 'VALIDATION_FAILED',
      });
      return toToolResult(envelope, name);
    }
    const envelope = await callPythonTool(
      config, name, conversationId, params ?? {}, signal,
      getAttempt?.(), toolCallId,
    );
    if (name === 'load_skill' && envelope.ok && skillGuard) {
      const loadedName = typeof (params as { name?: unknown } | undefined)?.name === 'string' ? (params as { name: string }).name : '';
      if (loadedName) skillGuard.markLoaded(conversationId, loadedName);
    }
    observe?.({
      name,
      args: params ?? {},
      ok: envelope.ok,
      tool_call_id: toolCallId,
      receipt: toolReceipt(envelope),
      ...(envelope.ok ? {} : { error_code: envelope.error?.code ?? 'TOOL_UNAVAILABLE' }),
      // D-M6: success-path needs_approval (data.needs_approval / pending_interactions)
      ...(envelope.ok && (envelope as { data?: Record<string, unknown> }).data?.needs_approval
        ? { needs_approval: (envelope as { data?: Record<string, unknown> }).data }
        : {}),
    });
    return toToolResult(envelope, name);
  };
  return defineTool({
    name,
    label,
    description,
    parameters,
    // defineTool types execute strictly; our bridge is deliberately untyped
    // at this seam (params are validated by the Python end).
    execute: execute as never,
  });
}

const optionalStringArray = (description: string) =>
  Type.Optional(Type.Array(Type.String(), { description }));

// H-09: shared plan-patch schema (single module-level definition).
// create_wallpaper.initial_patch and revise_plan.patch reference THIS
// object, so the wire serializes one definition per tool from one source
// (previously each buildTools() call rebuilt it inline; hoisting keeps
// the serialized shape identical and makes drift impossible).
export const attributesSchema = Type.Object(
  {
    render_stack: Type.Optional(Type.String({ description: '渲染技术栈枚举，如 webgl_2d_sprite/webgl_three/webgl_splat/webgl_shader_2d/lua_canvas_2d5/star_signal_2d5/filament_glb' })),
    art_style: Type.Optional(Type.String({ description: '艺术风格，如 手绘水彩插画' })),
    category: Type.Optional(Type.String({ description: '题材分类，如 治愈萌宠' })),
    interaction_mode: Type.Optional(Type.String({ description: '交互模式枚举 tap_and_inspect/page_scroll/step_view/icon_physics' })),
    capabilities: Type.Optional(Type.Array(Type.String(), { description: '情境能力 time/media/weather/alert/layout/gyro' })),
    target_aspects: Type.Optional(Type.Array(Type.String(), { description: '目标适配比例，如 9:20/9:16/1:1/16:9' })),
    mood: Type.Optional(Type.String({ description: '情绪基调，如 安静治愈' })),
    requires_action_image: Type.Optional(Type.Boolean({ description: '是否需要动作图' })),
  },
  { additionalProperties: false },
);
export const planSchema = Type.Object(
  {
    title: Type.Optional(Type.String({ description: '壁纸名称' })),
    subtitle: Type.Optional(Type.String({ description: '一句话卖点' })),
    composition: Type.Optional(Type.String({ description: '桌面构图与取景留白' })),
    motion: Type.Optional(Type.String({ description: '动态反馈与待机微动' })),
    storyboard: Type.Optional(Type.String({ description: '转场分镜与图层拆分' })),
    linkages: Type.Optional(Type.Array(Type.String(), { description: '交互联动条目（触发→反馈→收束）' })),
    references: Type.Optional(
      Type.Array(Type.Record(Type.String(), Type.Unknown(), { description: '参考条目 {kind,url,title,borrow,image,role?}' }), {
        description: '参考资料（不传则保持现有值）',
      }),
    ),
    open_questions: Type.Optional(Type.Array(Type.Record(Type.String(), Type.Unknown()), { description: '待确认问题' })),
  },
  { additionalProperties: false },
);
/** Shared by create_wallpaper.initial_patch + revise_plan.patch (H-09). */
export const planPatchSchema = Type.Object(
  {
    attributes: Type.Optional(attributesSchema),
    plan: Type.Optional(planSchema),
  },
  { additionalProperties: false },
);

// --- ask_user_question: local choice card (design §1.2–§1.4) -----------------
// Deliberately NOT a makeTool/callPythonTool bridge: the card needs no
// server state (no archive write, no interaction_drafts row, no wid lookup),
// so execute() validates locally and hands the normalized payload to the
// session layer through the same observe() chain makeTool uses. It is also
// intentionally absent from SKILL_GUARDED_TOOLS / REQUIRED_SKILL_BY_TOOL:
// clarification questions happen *before* craft rules are loaded, and the
// guard exists to stop patch authoring, not questions.

/** Shared caps with the gateway sanitizer (§1.3/§6.2) — keep in sync. */
export const QUESTION_LIMITS = { questionMax: 300, optionsMin: 2, optionsMax: 6, idMax: 64, labelMax: 120, descriptionMax: 300 } as const;

export function validateQuestionParams(params: Record<string, unknown>): { request: Omit<QuestionRequest, 'question_id' | 'conversation_id'> } | { fieldErrors: Record<string, string> } {
  const fieldErrors: Record<string, string> = {};
  const rawQuestion = typeof params?.question === 'string' ? params.question.trim() : '';
  if (!rawQuestion) fieldErrors.question = 'question 必填且去空白后非空（一句话问题）';
  else if (rawQuestion.length > QUESTION_LIMITS.questionMax) fieldErrors.question = `question 超过 ${QUESTION_LIMITS.questionMax} 字上限`;
  const rawOptions = Array.isArray(params?.options) ? params.options : undefined;
  const options: QuestionRequest['options'] = [];
  if (!rawOptions || rawOptions.length < QUESTION_LIMITS.optionsMin || rawOptions.length > QUESTION_LIMITS.optionsMax) {
    fieldErrors.options = `需要 ${QUESTION_LIMITS.optionsMin}~${QUESTION_LIMITS.optionsMax} 项且 id 不重复`;
  } else {
    const seen = new Set<string>();
    rawOptions.forEach((raw, i) => {
      if (!raw || typeof raw !== 'object') {
        fieldErrors.options = `options[${i}] 必须是对象 {id, label}`;
        return;
      }
      const o = raw as Record<string, unknown>;
      const id = typeof o.id === 'string' ? o.id.trim() : '';
      const label = typeof o.label === 'string' ? o.label.trim() : '';
      const description = typeof o.description === 'string' && o.description.trim() ? o.description.trim() : undefined;
      if (!id || id.length > QUESTION_LIMITS.idMax) fieldErrors[`options[${i}].id`] = `id 必填且不超过 ${QUESTION_LIMITS.idMax} 字`;
      else if (seen.has(id)) fieldErrors.options = 'options 的 id 必须唯一';
      else seen.add(id);
      if (!label || label.length > QUESTION_LIMITS.labelMax) fieldErrors[`options[${i}].label`] = `label 必填且不超过 ${QUESTION_LIMITS.labelMax} 字`;
      if (description && description.length > QUESTION_LIMITS.descriptionMax) fieldErrors[`options[${i}].description`] = `description 不超过 ${QUESTION_LIMITS.descriptionMax} 字`;
      if (id && label) options.push({ id, label, ...(description ? { description } : {}) });
    });
  }
  const rawDefault = typeof params?.default_option_id === 'string' && params.default_option_id.trim() ? params.default_option_id.trim() : undefined;
  if (rawDefault && !options.some((o) => o.id === rawDefault)) {
    fieldErrors.default_option_id = 'default_option_id 必须是 options 之一';
  }
  if (Object.keys(fieldErrors).length > 0) return { fieldErrors };
  return {
    request: {
      question: rawQuestion,
      options,
      allow_multiple: params?.allow_multiple === true,
      allow_custom_input: params?.allow_custom_input !== false,
      ...(rawDefault ? { default_option_id: rawDefault } : {}),
    },
  };
}

function makeAskUserQuestionTool(conversationId: string, observe?: ToolCallObserver): ToolDefinition {
  const questionOptionSchema = Type.Object(
    {
      id: Type.String({ description: '稳定标识，如 heal_pet / photo / anime', maxLength: QUESTION_LIMITS.idMax }),
      label: Type.String({ description: '用户可见选项名，如「治愈萌宠」', maxLength: QUESTION_LIMITS.labelMax }),
      description: Type.Optional(Type.String({ description: '可选：一句话说明差异，如「软萌大眼、手绘水彩感」', maxLength: QUESTION_LIMITS.descriptionMax })),
    },
    { additionalProperties: false },
  );
  const parameters = Type.Object(
    {
      question: Type.String({ description: '澄清问题，一句话，如「这只猫想走哪个方向？」', maxLength: QUESTION_LIMITS.questionMax }),
      options: Type.Array(questionOptionSchema, {
        minItems: QUESTION_LIMITS.optionsMin,
        maxItems: QUESTION_LIMITS.optionsMax,
        description: '候选方向 2~6 项。id 由模型给定短 slug，label 为用户可见文案。',
      }),
      allow_multiple: Type.Optional(Type.Boolean({ description: '是否允许多选。缺失关键维度需组合时才 true，同一轮只问一件事时用 false', default: false })),
      allow_custom_input: Type.Optional(Type.Boolean({ description: '是否允许用户在卡内自定义输入。默认 true', default: true })),
      default_option_id: Type.Optional(Type.String({ description: '建议默认选中项的 id，必须是 options 之一；省略则默认选中第一项。仅影响高亮，不自动提交', maxLength: QUESTION_LIMITS.idMax })),
    },
    { additionalProperties: false },
  );
  const execute: ExecuteFn = async (toolCallId, params) => {
    const args = (params ?? {}) as Record<string, unknown>;
    const checked = validateQuestionParams(args);
    if ('fieldErrors' in checked) {
      const envelope: PythonToolEnvelope = {
        ok: false,
        error: {
          code: 'VALIDATION_FAILED',
          message: 'ask_user_question 参数不合法，请按 field_errors 修正后重试。',
          hint: 'question 一句话非空；options 给 2~6 项互斥候选且 id 唯一；default_option_id（如有）须在 options 内。一轮一问。',
          retryable: true,
          field_errors: checked.fieldErrors,
        },
      };
      observe?.({ name: 'ask_user_question', args, ok: false, tool_call_id: toolCallId, error_code: 'VALIDATION_FAILED' });
      return toToolResult(envelope, 'ask_user_question');
    }
    // turn_id is backfilled by the gateway at persist time (§2); the sidecar
    // only mints question_id (q_ + hex, same style as cmsg_ ids downstream).
    const questionRequest: QuestionRequest = {
      question_id: `q_${randomBytes(4).toString('hex')}`,
      conversation_id: conversationId,
      ...checked.request,
    };
    observe?.({ name: 'ask_user_question', args, ok: true, tool_call_id: toolCallId, question_request: questionRequest });
    return toToolResult({
      ok: true,
      data: { status: 'awaiting_user', question_id: questionRequest.question_id },
    }, 'ask_user_question');
  };
  return defineTool({
    name: 'ask_user_question',
    label: 'Ask user',
    // H-09 dedupe: full choice-card rules live ONLY in BASE_SYSTEM_PROMPT
    // rule 1b; this description carries a one-line pointer (same wire text
    // the model needs at call time, no second narration).
    description: '结构化澄清选择卡（规则见系统提示 1b）：一轮一问，question 一句话、options 2~6 项；调用后正文不要再列编号选项。',
    parameters,
    execute: execute as never,
  });
}

/**
 * Build the full customTools registry for one conversation.
 *
 * Only these domain tools are registered — the built-in coding tools
 * (read/write/edit/bash/...) are never added here; the session layer also
 * passes `tools: [...names]` + `excludeTools` for the built-ins as a belt
 * and braces measure.
 */
export function buildTools(
  config: ToolBridgeConfig,
  conversationId: string,
  observe?: ToolCallObserver,
  skillGuard?: LoadedSkillRegistry,
  getAttempt?: () => AttemptCredential | undefined,
): ToolDefinition[] {
  const ref = {
    url: Type.String({ description: '参考图 URL' }),
    title: Type.Optional(Type.String({ description: '参考图标题' })),
    borrow: Type.Optional(Type.String({ description: '要借鉴的构图/风格要素' })),
  };

  // H-09: attributesSchema/planSchema/planPatchSchema are the
  // module-level shared constants above (single definition).
  const aspectEntry = Type.Object(
    {
      id: Type.String({ description: '比例 id：9:20/9:16/1:1/16:9' }),
      enabled: Type.Optional(Type.Boolean({ description: '是否启用该比例' })),
      verified: Type.Optional(Type.Boolean({ description: '是否已实测通过' })),
    },
    { additionalProperties: false },
  );
  const catalogPatchSchema = Type.Object(
    {
      aspect_note: Type.Optional(Type.String({ description: '适配比例说明' })),
      supported_aspects: Type.Optional(Type.Array(aspectEntry, { description: '比例启用列表' })),
      tags: Type.Optional(
        Type.Object(
          {
            style: Type.Optional(Type.Array(Type.String(), { description: '风格标签' })),
            subject: Type.Optional(Type.Array(Type.String(), { description: '题材标签' })),
            features: Type.Optional(Type.Array(Type.String(), { description: '卖点标签' })),
            mood: Type.Optional(Type.Array(Type.String(), { description: '氛围标签' })),
          },
          { additionalProperties: false },
        ),
      ),
      archived_paths: Type.Optional(Type.Array(Type.String(), { description: '已归档交付路径' })),
    },
    { additionalProperties: false },
  );

  const tools: ToolDefinition[] = [];
  const add = (t: ToolDefinition) => { tools.push(t); return t; };
  add(makeTool(
      'list_wallpapers',
      'List wallpapers',
      '查找已有壁纸作品的第一入口。没有 wid 时必须先调它拿到 wid，再做任何修改。',
      Type.Object(
        {
          query: Type.Optional(Type.String({ description: '按标题/关键词过滤' })),
          stage: Type.Optional(Type.String({ description: '按阶段过滤，如 planning/concept/implementation/tagging/archived' })),
        },
        { additionalProperties: false },
      ),
      config,
      conversationId,
      observe,
      undefined,
      getAttempt,
    ));
  add(makeTool(
      'get_wallpaper',
      'Get wallpaper',
      '读取作品档案摘要（attributes/plan/concepts 元信息/stage/version/plan_digest/jobs）。修改前必须先读，避免版本冲突。结果过长时 sidecar 会摘要（保全 wid/stage/version/plan_digest 并置 truncated+hint），此时用 fields 只取需要的子集（判据字段恒带）。',
      Type.Object(
        {
          wid: Type.String({ description: '作品 wid，必须来自 list_wallpapers 或 create_wallpaper 的返回，不要臆造' }),
          fields: Type.Optional(Type.Array(Type.String(), {
            description: '可选字段子集（如 ["plan"]、["attributes","jobs"]）；缺省全量。wid/stage/version/plan_digest 恒返回。',
          })),
        },
        { additionalProperties: false },
      ),
      config,
      conversationId,
      observe,
      undefined,
      getAttempt,
    ));
  add(makeTool(
      'create_wallpaper',
      'Create wallpaper',
      '新建壁纸（wid 由工具生成）。带 initial_patch=完整结构化规划（技能/落盘语义见系统提示规则 4 与技能规则）；不带则只建骨架，draft_started 表明草稿是否在跑。',
      Type.Object(
        {
          idea: Type.String({ description: '创作想法（自然语言，写清主体/风格/比例等要素）' }),
          references: Type.Optional(
            Type.Array(Type.Object(ref, { additionalProperties: false }), {
              description: '参考图列表，每项 {url, title?, borrow?}',
            }),
          ),
          skill_refs: optionalStringArray('技能引用列表'),
          initial_patch: Type.Optional(planPatchSchema),
          suppress_auto_draft: Type.Optional(Type.Boolean({ description: '为 true 时不启动自动草稿（无 initial_patch 的显式抑制）' })),
        },
        { additionalProperties: false },
      ),
      config,
      conversationId,
      observe,
      skillGuard,
      getAttempt,
    ));
    add(makeTool(
      'revise_plan',
      'Revise plan',
      'planning 阶段以结构化 patch 修订属性与规划（守卫/落盘语义见系统提示规则 4 与技能规则；候选稿先调 draft_plan）。',
      Type.Object(
        {
          wid: Type.String({ description: '目标作品 wid（不得是引用作品）' }),
          patch: planPatchSchema,
          // Phase A (FINAL §5/A2): optional optimistic-lock baseline.
          expected_version: Type.Optional(Type.Integer({ description: '读时版本号（来自 get_wallpaper.version）；传入则版本不符拒绝套用旧基线补丁' })),
          reference_wids: optionalStringArray('仅作参考的作品 wid 列表，不得作为修改目标'),
        },
        { additionalProperties: false },
      ),
      config,
      conversationId,
      observe,
      skillGuard,
      getAttempt,
    ));
  add(makeTool(
      'draft_plan',
      'Draft plan',
      '显式草稿（异步句柄）：返回 job_id+pending，用 get_job_status 取 result（不落盘，落盘语义见系统提示规则 4/技能规则）。idea=新建或 wid+instruction=修订，二选一；审阅后用 revise_plan/initial_patch 落盘；句柄仅进程内存。',
      Type.Object(
        {
          idea: Type.Optional(Type.String({ description: '新建场景的创作想法（与 wid 二选一）' })),
          wid: Type.Optional(Type.String({ description: '修订场景的目标 wid（与 idea 二选一，须配 instruction）' })),
          instruction: Type.Optional(Type.String({ description: '修订场景的自然语言指令（配 wid）' })),
          reference_wids: optionalStringArray('仅作参考的作品 wid 列表，不得作为修改目标'),
        },
        { additionalProperties: false },
      ),
      config,
      conversationId,
      observe,
      skillGuard,
      getAttempt,
    ));
  add(makeTool(
      'generate_concept',
      'Generate concept',
      '为已确认规划生成概念图/动作图。prompt 必填完整生图提示词（拼法见技能规则；工具只加固定竖屏格式前缀）。长任务只返回句柄，状态以 get_job_status 为准。',
      Type.Object(
        {
          wid: Type.String({ description: '目标作品 wid' }),
          prompt: Type.String({ description: '主模型拼好的生图提示词（必填）' }),
          roles: Type.Optional(Type.Array(Type.String(), { description: "图种：['概念图'] 或 ['概念图','动作图']；缺省按 requires_action_image 决定" })),
          reference_wids: optionalStringArray('仅作参考的作品 wid 列表，不得作为修改目标'),
        },
        { additionalProperties: false },
      ),
      config,
      conversationId,
      observe,
      skillGuard,
      getAttempt,
    ));
  add(makeTool(
      'build_wallpaper',
      'Build wallpaper',
      '代码实施与打包。长任务：只返回 job 句柄；按已确认规划与概念图生成实施交接并启动实施任务。在 concept 阶段需要存在与当前规划版本匹配的概念图。状态以 get_job_status / 任务事件为准，不要声称已完成。',
      Type.Object(
        {
          wid: Type.String({ description: '目标作品 wid' }),
          note: Type.Optional(Type.String({ description: '实施说明（自然语言）' })),
        },
        { additionalProperties: false },
      ),
      config,
      conversationId,
      observe,
      undefined,
      getAttempt,
    ));
  add(makeTool(
      'revise_catalog',
      'Revise catalog',
      '以结构化 patch 修订标签与适配比例（守卫/落盘语义见系统提示规则 4 与技能规则；patch 只接受 aspect_note/supported_aspects/tags/archived_paths，confirmed 不要传）。',
      Type.Object(
        {
          wid: Type.String({ description: '目标作品 wid' }),
          patch: catalogPatchSchema,
          // Phase A (FINAL §5/A2): optional optimistic-lock baseline.
          expected_version: Type.Optional(Type.Integer({ description: '读时版本号（来自 get_wallpaper.version）；传入则版本不符拒绝套用旧基线补丁' })),
        },
        { additionalProperties: false },
      ),
      config,
      conversationId,
      observe,
      skillGuard,
      getAttempt,
    ));
  add(makeTool(
      'draft_catalog',
      'Draft catalog',
      '显式草稿（异步句柄）：用 get_job_status 取 result.catalog（不落盘，语义见 revise_catalog）。aspect_note/supported_aspects/tags 子集可直接作 revise_catalog 的 patch。句柄仅进程内存。',
      Type.Object(
        {
          wid: Type.String({ description: '目标作品 wid' }),
          instruction: Type.String({ description: '修订指令（自然语言）' }),
        },
        { additionalProperties: false },
      ),
      config,
      conversationId,
      observe,
      skillGuard,
      getAttempt,
    ));
  add(makeTool(
      'run_checks',
      'Run checks',
      '运行模拟器/真机实测。结果结构化返回。',
      Type.Object(
        {
          wid: Type.String({ description: '目标作品 wid' }),
          mode: Type.Union([Type.Literal('simulator'), Type.Literal('device')], {
            description: '测试模式：simulator 或 device',
          }),
        },
        { additionalProperties: false },
      ),
      config,
      conversationId,
      observe,
      undefined,
      getAttempt,
    ));
  add(makeTool(
      'get_job_status',
      'Get job status',
      '查询长任务状态与产物索引。',
      Type.Object(
        {
          wid: Type.String({ description: '目标作品 wid' }),
          job_id: Type.Optional(Type.String({ description: '任务 id；省略时查该作品最近任务' })),
        },
        { additionalProperties: false },
      ),
      config,
      conversationId,
      observe,
      undefined,
      getAttempt,
    ));
  add(makeTool(
      'cancel_job',
      'Cancel job',
      '取消正在运行的生成/实施/测试任务。',
      Type.Object(
        {
          wid: Type.String({ description: '目标作品 wid' }),
          job_id: Type.Optional(Type.String({ description: '任务 id；省略时取消该作品当前任务' })),
        },
        { additionalProperties: false },
      ),
      config,
      conversationId,
      observe,
      undefined,
      getAttempt,
    ));
  add(makeTool(
      'propose_preferences',
      'Propose preferences',
      '提议修改已确认偏好（attributes/plan/catalog 的 patches）。必须经用户确认后才落档案，不要直接写。',
      Type.Object(
        {
          wid: Type.String({ description: '目标作品 wid' }),
          patches: Type.Record(Type.String(), Type.Unknown(), {
            description: '偏好补丁对象，如 {attributes:{...}, plan:{...}, catalog:{...}}',
          }),
        },
        { additionalProperties: false },
      ),
      config,
      conversationId,
      observe,
      undefined,
      getAttempt,
    ));
  add(makeTool(
      'get_preferences',
      'Get preferences',
      '读取当前已确认的 attributes/plan/catalog 摘要。与 propose 分开，避免把未确认内容当事实。',
      Type.Object(
        {
          wid: Type.String({ description: '目标作品 wid' }),
        },
        { additionalProperties: false },
      ),
      config,
      conversationId,
      observe,
      undefined,
      getAttempt,
    ));
  add(makeTool(
      'list_skills',
      'List skills',
      '列出可用领域技能目录（仅 name+description+path，不含全文）。规划/改标签/拟生图提示前先用它查看目录。',
      Type.Object({}, { additionalProperties: false }),
      config,
      conversationId,
      observe,
      skillGuard,
      getAttempt,
    ));
    add(makeTool(
      'load_skill',
      'Load skill',
      '按 name 加载技能全文（返回 instruction）。只接受 list_skills 返回过的 name，不接受任意文件路径。',
      Type.Object(
        {
          name: Type.String({ description: '技能名，须来自 list_skills 的返回' }),
        },
        { additionalProperties: false },
      ),
      config,
      conversationId,
      observe,
      skillGuard,
      getAttempt,
    ));
  // Choice card: local-only tool (no Python round-trip, no skill guard) —
  // see makeAskUserQuestionTool. Captured via observe into
  // ToolCallRecord.question_request and projected by session.ts (§1.4).
  add(makeAskUserQuestionTool(conversationId, observe));
    return tools;
  }

/** Names of the built-in coding tools that must stay disabled (belt & braces exclusion). */
export const BUILTIN_TOOL_NAMES = ['read', 'write', 'edit', 'bash', 'grep', 'find', 'ls'] as const;

export const DOMAIN_TOOL_NAMES = [
  'list_wallpapers',
  'get_wallpaper',
  'create_wallpaper',
  'revise_plan',
  'draft_plan',
  'generate_concept',
  'build_wallpaper',
  'revise_catalog',
  'draft_catalog',
  'run_checks',
  'get_job_status',
  'cancel_job',
  'propose_preferences',
  'get_preferences',
  'list_skills',
  'load_skill',
  'ask_user_question',
] as const;
