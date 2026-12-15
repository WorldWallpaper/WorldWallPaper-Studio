/**
 * Pi session management: conversation_id -> AgentSession, serialized prompts,
 * event projection, and model resolution.
 *
 * Verified against @earendil-works/pi-coding-agent@1.10.0 type declarations
 * (node_modules/.../dist/core/*.d.ts):
 * - `createAgentSession({ cwd, agentDir, model, modelRuntime, tools,
 *    excludeTools, customTools, sessionManager, resourceLoader,
 *    settingsManager })` -> `{ session }`.
 * - `SessionManager.inMemory(cwd?)` exists in 1.10.0; we pass only cwd.
 * - `DefaultResourceLoader({ cwd, agentDir, noExtensions, noSkills,
 *    noPromptTemplates, noThemes, noContextFiles, systemPromptOverride })`
 *   + `reload()`; `SettingsManager.inMemory({...})`.
 * - `session.prompt(text, { streamingBehavior })`, `session.subscribe(fn)`,
 *   `session.abort()`, `session.dispose()`, `session.agent` (Agent with
 *   `state.tools`, `streamFunction`), `session.messages`, `session.isStreaming`.
 * - Tools allowlist: `tools: string[]` (empty = none, like `noTools:"all"`);
 *   `excludeTools` applies after the allowlist (MCP included).
 * - Events: `message_update` (assistantMessageEvent `text_delta`),
 *   `message_end`, `tool_execution_start/update/end`, `agent_end`,
 *   `agent_settled`, `compaction_*`, `queue_update`, ...
 *
 * Model selection:
 * - `WWP_AGENT_MODEL=provider/model-id` (e.g. `anthropic/claude-sonnet-4-5`)
 *   resolved through a shared `ModelRuntime` created with `ModelRuntime.create()`.
 * - `WWP_AGENT_FAKE_MODEL=1` (local smoke/tests only): registers a faux
 *   provider via `registerFauxProvider` from pi-ai/compat and resolves its
 *   first model. The fake model never calls a real provider.
 * - Otherwise the local Codex Responses config is preferred, with Pi default
 *   resolution as fallback; when none is available `createAgentSession`
 *   rejects or the session has no usable model, which we surface as a
 *   structured MODEL_UNAVAILABLE error instead of crashing.
 *
 * Sessions are in-process only: a sidecar restart drops them. The Python
 * conversation store is the recovery authority — on restart the
 * Gateway replays history or the model re-reads state via tools.
 *
 * H-04 SPIKE CONCLUSION (Pi 1.10.0, FINAL §3-D6 / §6-M4 probe gate):
 * - `session.prompt(text, options?)` accepts TEXT ONLY (PromptOptions has
 *   no messages/history field: agent-session.d.ts:594,178) — paired
 *   history CANNOT go through prompt().
 * - `session.agent.state.messages = [...]` looks writable but the next
 *   projection refresh (`_refreshFinalizedContext`, agent-session.js:648)
 *   overwrites it from SessionManager entries; probe conv B proved the
 *   injected texts never reached the provider.
 * - `session.sessionManager.appendMessage(msg)` appends real session
 *   entries; probe conv C proved paired user/assistant texts DO reach
 *   the faux provider context (roles system,user,assistant,user,
 *   assistant,user) even without an explicit refresh.
 * CHOSEN PATH: gateway-built replay (WWP_REPLAY_TURNS, default 20) is
 * injected ONLY into a freshly created entry via appendMessage before
 * the live turn; existing entries ignore replay (double-inject guard).
 * This is the SINGLE cold-recovery path (frozen contract): no snapshot
 * read-back. History keeps truthful roles — never spliced into the
 * current user text (buildTurnContext stays hints-only; join happens
 * in the registry run() turn-text assembly).
 * dispose() first flushes {messages, loadedSkills} to stateDir (when
 * configured) BEFORE releasing memory — observability/backup only,
 * never read back; idle eviction reuses the H-08
 * `effectiveIdleEvictMs` floors (short >= 30min, long >= 2h).
 */
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentSession, AgentSessionEvent } from '@earendil-works/pi-coding-agent';
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from '@earendil-works/pi-coding-agent';
import { createProvider, fauxAssistantMessage, fauxProvider, fauxToolCall, type FauxProviderHandle } from '@earendil-works/pi-ai';
import { openAIResponsesApi } from '@earendil-works/pi-ai/api/openai-responses.lazy';

// The local provider shares Codex's file credential. A stale shell key must
// not override a valid login, including during Pi's per-request resolution.
function codexHome(): string {
  return process.env.CODEX_HOME?.trim() || join(homedir(), '.codex');
}
function localCodexCredential(): { apiKey: string; source: string } | undefined {
  const authPath = join(codexHome(), 'auth.json');
  try {
    const auth = JSON.parse(readFileSync(authPath, 'utf8')) as { OPENAI_API_KEY?: string };
    const key = typeof auth.OPENAI_API_KEY === 'string' ? auth.OPENAI_API_KEY.trim() : '';
    if (key) return { apiKey: key, source: authPath };
  } catch {
    // API-key-only environments may have no Codex login file.
  }
  const key = process.env.OPENAI_API_KEY?.trim();
  return key ? { apiKey: key, source: 'OPENAI_API_KEY' } : undefined;
}
function localCodexAuth() {
  return {
    name: 'Local Codex API key',
    resolve: async ({ signal }: { signal: AbortSignal }) => {
      signal.throwIfAborted();
      const credential = localCodexCredential();
      return credential ? { auth: { apiKey: credential.apiKey }, source: credential.source } : undefined;
    },
  };
}
import { BASE_SYSTEM_PROMPT, buildTurnContext, type TurnContextHints } from './prompt.js';
import {
  BUILTIN_TOOL_NAMES,
  DOMAIN_TOOL_NAMES,
  LoadedSkillRegistry,
  buildTools,
  type QuestionRequest,
  type ToolBridgeConfig,
  type ToolCallRecord,
} from './tools.js';

/** H-08: per-turn usage totals (five pi-ai classes; all zero when the
 * provider reports none). Cache hit rate is derived by consumers. */
export interface TurnUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cacheWrite1h: number;
}

/** H-08: idle-eviction floor per retention tier (exported for tests). */
export function effectiveIdleEvictMs(retention: 'short' | 'long', configured?: number): number {
  if (configured === 0) return 0;
  const floorMs = retention === 'long' ? 2 * 60 * 60 * 1000 : 30 * 60 * 1000;
  return Math.max(configured ?? floorMs, floorMs);
}

export interface SidecarConfig {
  studioBaseUrl: string;
  studioToken?: string;
  /** e.g. "anthropic/claude-sonnet-4-5" (env WWP_AGENT_MODEL). */
  modelRef?: string;
  /** Local-dev fake provider (env WWP_AGENT_FAKE_MODEL=1). Never use in production. */
  fakeModel?: boolean;
  /** Max queued prompts per conversation before rejecting with QUEUE_FULL. */
  maxQueue?: number;
  /** Idle eviction threshold ms (D-M8); 0 disables. Default 30 min. */
  idleEvictMs?: number;
  /**
   * H-08 prompt-cache retention knob. Enforcement path (chosen):
   * PI_CACHE_RETENTION env passthrough — pi-ai's anthropic-messages
   * resolves it itself (cacheRetention param > env > "short"), and
   * CreateAgentSessionOptions has no session-level cacheRetention, so a
   * per-request param would need plumbing through every prompt() call.
   * The gateway injects the env at spawn; this field only drives the
   * idle-eviction alignment below (eviction must not kill sessions the
   * cache layer is still warming). Default stays "short" until usage
   * metering (this same item) justifies flipping the default.
   */
  cacheRetention?: 'short' | 'long';
  /** Per-turn timeout ms (D-H5); default 170s < gateway 180s so the sidecar aborts first. */
  turnTimeoutMs?: number;
  /** Working directory handed to Pi sessions (project-local discovery). */
  cwd?: string;
  /**
   * H-04: directory for durable Pi-session snapshots
   * (`<stateDir>/<conversationId>.json`, written by dispose() BEFORE
   * memory release). Observability/backup ONLY — never read back for
   * cold recovery (gateway replay is the single cold path). Unset =
   * no snapshot (legacy/tests). Gateway injects WWP_AGENT_STATE_DIR.
   */
  stateDir?: string;
}

/** Read the local Responses endpoint; credentials are resolved at request time. */
interface LocalCodexConfig {
  baseUrl: string;
  model: string;
  providerId: string;
}

function readLocalCodexConfig(): LocalCodexConfig | undefined {
  // Explicit overrides first (tests / non-default machines).
  const envBase = process.env.WWP_CODEX_BASE_URL?.trim();
  const envModel = process.env.WWP_CODEX_MODEL?.trim();
  if (envBase && envModel) return { baseUrl: envBase, model: envModel, providerId: 'wwp-codex' };
  try {
    const raw = readFileSync(join(codexHome(), 'config.toml'), 'utf8');
    const model = /^model\s*=\s*"([^"]+)"/m.exec(raw)?.[1];
    const providerId = /^model_provider\s*=\s*"([^"]+)"/m.exec(raw)?.[1];
    if (!model || !providerId) return undefined;
    // [model_providers.<id>] section -> base_url
    const sectionRe = new RegExp(`\\[model_providers\\.${providerId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\]([\\s\\S]*?)(?:\\n\\[|\n*$)`);
    const section = sectionRe.exec(raw)?.[1] ?? '';
    const baseUrl = /base_url\s*=\s*"([^"]+)"/.exec(section)?.[1];
    if (!baseUrl) return undefined;
    return { baseUrl, model, providerId: 'wwp-codex' };
  } catch {
    return undefined;
  }
}

export type NormalizedEvent =
  | { type: 'message.delta'; conversation_id: string; delta: string }
  | { type: 'message.completed'; conversation_id: string; text: string }
  | { type: 'tool.started'; conversation_id: string; name: string; args: unknown }
  | { type: 'tool.completed'; conversation_id: string; name: string; ok: boolean; error_code?: string }
  | { type: 'approval.requested'; conversation_id: string; tool: string; error: { code: string; message: string; hint?: string } }
  // Choice card (§1.4): reserved for streaming subscribers; the gateway's
  // current path collects the terminal `done` result instead.
  | { type: 'question.requested'; conversation_id: string; question_request: QuestionRequest }
  | { type: 'turn.failed'; conversation_id: string; error_code: string; message: string }
  | { type: 'turn.cancelled'; conversation_id: string };

export interface PromptResult {
  reply: string;
  tool_calls: ToolCallRecord[];
  /** H-08: five-class usage totals for the turn (absent when no message
   * carried usage). Log-only downstream — never persisted to records. */
  usage?: TurnUsage;
  pending_interaction?: { kind: 'approval'; tool: string; error: { code: string; message: string; hint?: string } } | Record<string, unknown>;
  /**
   * Choice card (§1.3): parallel top-level field to pending_interaction —
   * a turn may carry both (gate card below, question card in the timeline).
   * The sidecar fills question_id/conversation_id/question/options/toggles;
   * turn_id is backfilled by the gateway when it persists the assistant turn.
   */
  question_request?: QuestionRequest;
  error?: { code: string; message: string; hint?: string };
}

export class SidecarError extends Error {
  readonly code: string;
  readonly hint?: string;
  constructor(code: string, message: string, hint?: string) {
    super(message);
    this.code = code;
    this.hint = hint;
  }
}

interface TurnState {
  text: string;
  toolCalls: ToolCallRecord[];
  /** §4.4 per-attempt credential for THIS turn only (body-layer; never emitted/logged). */
  attempt?: { runId?: string; attemptId?: string; attemptToken?: string };
  pending?: PromptResult['pending_interaction'];
  needsApproval?: PromptResult['pending_interaction'];
  question?: PromptResult['question_request'];
  usage?: TurnUsage;
}

interface ConversationEntry {
  session: AgentSession;
  unsubscribe: () => void;
  queue: Promise<void>;
  queued: number;
  /** Accumulates the current turn's streamed text + tool calls. */
  turn: TurnState;
  /**
   * Phase A (FINAL §5/A3): the currently-RUNNING turn's execution object.
   * The session subscription projects only to this object, so a queued
   * prompt can never steal the running turn's callback or accumulator.
   * Each prompt() run() captures its own TurnState and installs it here
   * when it starts executing.
   */
  activeTurn?: TurnState;
  /**
   * Phase A R2 (FINAL §4.11): isolation epoch. dispose()/timeout bumps it;
   * events stamped with an older epoch are late events from a dead turn
   * and are dropped at the subscription, while events of the CURRENT
   * epoch with no activeTurn (e.g. the tail message_update of a turn
   * that just settled, before the next run installs its sink) still
   * project through the entry's last sink instead of being swallowed.
   */
  epoch: number;
  /** Set when the current/next prompt must fail fast (model unavailable, cancelled). */
  fatal?: { code: string; message: string; hint?: string };
  /** M13: replaceable per-turn event sink (rebound on every prompt()). */
  onEvent?: (e: NormalizedEvent) => void;
  /** M17: in-flight creation promise (filled before first await). */
  creating?: Promise<ConversationEntry>;
}

const DEFAULT_MAX_QUEUE = 8;
/** H-04: durable snapshot caps (plain-text window; mirrors gateway replay). */
const SNAPSHOT_MAX_MESSAGES = 240;
const SNAPSHOT_MAX_CONTENT = 8000;
const SNAPSHOT_MAX_SKILLS = 16;

interface SessionSnapshot {
  version: 1;
  conversation_id: string;
  saved_at: number;
  messages: { role: 'user' | 'assistant'; content: string }[];
  loaded_skills: string[];
}

/** H-04: build the plain-text snapshot from live Pi messages (system
 * excluded; only user/assistant text survives — tool internals are not
 * replayed, matching the gateway's pure-text replay contract). */
export function snapshotFromMessages(
  messages: readonly unknown[],
  loadedSkills: readonly string[],
): { messages: { role: 'user' | 'assistant'; content: string }[]; loaded_skills: string[] } {
  const out: { role: 'user' | 'assistant'; content: string }[] = [];
  for (const raw of messages ?? []) {
    if (!raw || typeof raw !== 'object') continue;
    const m = raw as { role?: unknown; content?: unknown };
    if (m.role !== 'user' && m.role !== 'assistant') continue;
    const text = typeof m.content === 'string'
      ? m.content
      : Array.isArray(m.content)
        ? m.content
            .filter((p): p is { type: 'text'; text: string } => !!p && typeof p === 'object' && (p as { type?: unknown }).type === 'text')
            .map((p) => p.text)
            .join('')
        : '';
    const content = text.slice(0, SNAPSHOT_MAX_CONTENT);
    if (content) out.push({ role: m.role, content });
  }
  return {
    messages: out.slice(-SNAPSHOT_MAX_MESSAGES),
    loaded_skills: [...new Set((loadedSkills ?? []).filter((s) => typeof s === 'string' && s.trim()))].slice(0, SNAPSHOT_MAX_SKILLS),
  };
}

function assistantText(message: unknown): string {
  if (!message || typeof message !== 'object') return '';
  const m = message as { role?: unknown; content?: unknown };
  if (m.role !== 'assistant') return '';
  if (typeof m.content === 'string') return m.content;
  if (!Array.isArray(m.content)) return '';
  return m.content
    .filter((p): p is { type: 'text'; text: string } => !!p && typeof p === 'object' && (p as { type?: unknown }).type === 'text')
    .map((p) => p.text)
    .join('');
}

function needsApprovalFromResult(result: unknown): { code: string; message: string; hint?: string } | undefined {
  // Tool results carry the Python envelope in `details`.
  const details = (result as { details?: unknown } | undefined)?.details as
    | { ok?: boolean; error?: { code: string; message: string; hint?: string } }
    | undefined;
  if (details?.ok === false && details.error?.code === 'NEEDS_APPROVAL') return details.error;
  return undefined;
}

/**
 * Per-conversation session registry. Prompts to the same conversation are
 * serialized via a promise chain: a prompt arriving while a turn streams is
 * queued and delivered as `followUp` once the current turn settles (Pi's own
 * queue semantics); use POST /agent/cancel to abort instead of queueing.
 */
export class SessionManagerRegistry {
  readonly #map = new Map<string, ConversationEntry>();
  /** D-M8: last-activity per conversation for idle eviction. */
  readonly #lastActive = new Map<string, number>();
  /** M17: conversationId -> in-flight creation (concurrent first turns dedupe). */
  readonly #creating = new Map<string, Promise<ConversationEntry>>();
  readonly #config: SidecarConfig;
  readonly #cwd: string;
  readonly #agentDir: string;
  /** Per-conversation loaded-skill guard state (in-memory only; see tools.ts). */
  readonly skillGuard = new LoadedSkillRegistry();
  #modelRuntime: Promise<ModelRuntime> | undefined;
  #resolvedModel: { provider: string; id: string } | undefined;
  #modelError: string | undefined;
  #faux: FauxProviderHandle | undefined;

  constructor(config: SidecarConfig) {
    this.#config = config;
    this.#cwd = config.cwd ?? process.cwd();
    this.#agentDir = mkdtempSync(join(tmpdir(), 'wwp-agent-sidecar-'));
    // D-M8: periodic idle eviction (default 30 min, never evict busy/queued).
    // H-08: eviction aligns with the cache retention tier — a "long" (1h)
    // cache warmed by the library must not be abandoned by a 30-minute
    // business eviction that regenerates sessionId/prefix. Floors:
    // short >= 30min, long >= 2h. An explicit idleEvictMs still wins,
    // but never below its tier floor unless 0 (disabled).
    const retention = config.cacheRetention ?? (process.env.PI_CACHE_RETENTION === 'long' ? 'long' : 'short');
    const idleMs = effectiveIdleEvictMs(retention, config.idleEvictMs);
    if (idleMs > 0) {
      this.#evictTimer = setInterval(() => this.evictIdle(idleMs), Math.min(idleMs, 5 * 60 * 1000));
      this.#evictTimer.unref?.();
    }
  }

  #evictTimer: ReturnType<typeof setInterval> | undefined;

  /** Evict idle (not streaming, no queued) conversations older than idleMs. */
  evictIdle(idleMs: number): number {
    const now = Date.now();
    let evicted = 0;
    for (const [id, entry] of [...this.#map]) {
      const last = this.#lastActive.get(id) ?? 0;
      if (entry.queued === 0 && !entry.session.isStreaming && now - last > idleMs) {
        this.dispose(id);
        evicted++;
      }
    }
    return evicted;
  }

  get size(): number {
    return this.#map.size;
  }

  /** H-04: live conversation ids (gateway health probe for replay gating). */
  liveConversationIds(): string[] {
    return [...this.#map.keys()];
  }

  #stateDir(): string | undefined {
    const dir = this.#config.stateDir?.trim();
    return dir ? dir : undefined;
  }

  #snapshotPath(conversationId: string): string | undefined {
    const dir = this.#stateDir();
    if (!dir || !/^[\w.-]+$/.test(conversationId)) return undefined;
    return join(dir, `${conversationId}.json`);
  }

  /** H-04: flush-before-release. Writes the plain-text snapshot + loaded
   * skills atomically (tmp+rename). Returns true when a file landed;
   * failures are swallowed (dispose must never throw) and reported by
   * the false return for tests/logging. */
  #flushSnapshot(conversationId: string, entry: ConversationEntry): boolean {
    const target = this.#snapshotPath(conversationId);
    if (!target) return false;
    try {
      // Read from the SessionManager projection (source of truth):
      // agent.state.messages can lag entries appended without a refresh
      // (H-04 probe: replay entries reach the provider but may not yet
      // be mirrored into state). Single typed path via the projection;
      // empty when unavailable (snapshot is observability-only anyway).
      let liveMsgs: readonly unknown[] = [];
      try {
        const proj = entry.session.sessionManager.buildSessionProjection() as { messages?: readonly unknown[] };
        if (Array.isArray(proj.messages)) liveMsgs = proj.messages;
      } catch { /* keep empty */ }
      const snap = snapshotFromMessages(liveMsgs, this.skillGuard.loadedNames(conversationId));
      const payload: SessionSnapshot = {
        version: 1,
        conversation_id: conversationId,
        saved_at: Date.now(),
        messages: snap.messages,
        loaded_skills: snap.loaded_skills,
      };
      mkdirSync(this.#stateDir()!, { recursive: true });
      const tmp = `${target}.tmp-${process.pid}`;
      writeFileSync(tmp, `${JSON.stringify(payload)}\n`, 'utf8');
      renameSync(tmp, target);
      return true;
    } catch {
      return false;
    }
  }

  /** Bridge config handed to every tool's execute(). */
  toolBridge(): ToolBridgeConfig {
    return {
      studioBaseUrl: this.#config.studioBaseUrl,
      ...(this.#config.studioToken ? { studioToken: this.#config.studioToken } : {}),
    };
  }

  async #runtime(): Promise<ModelRuntime> {
    if (!this.#modelRuntime) {
      const creation = (async () => {
        const runtime = await ModelRuntime.create({ refreshOnCreate: false });
        if (this.#config.fakeModel) {
          // Local smoke/tests only (pi-ai 1.10.0 exports fauxProvider from
          // the main entry). Default script: user turn -> list_wallpapers
          // tool call (exercises the TOOL_UNAVAILABLE path when Python is
          // down); tool result -> short text reply. The smoke test overrides
          // session.agent.streamFunction with its own script.
          const faux: FauxProviderHandle = fauxProvider({
            provider: 'wwp-fake',
            api: 'wwp-fake-api',
            models: [{ id: 'wwp-fake-model', name: 'WWP Fake Model', reasoning: false }],
          });
          this.#faux = faux;
          // Phase A R2 (FINAL §9.2): per-conversation scripted buckets so
          // browser e2e can drive a deterministic create->plan flow
          // instead of the default list-only script. Buckets:
          //  - msg contains "WWP_FAKE_CREATE": load_skill(planning) ->
          //    create_wallpaper(initial_patch) -> text (multi-step via
          //    toolResult counting, tracked per conversation key below)
          //  - default: list_wallpapers (smoke TOOL_UNAVAILABLE path)
          // The counter lives on the registry so concurrent conversations
          // never share step state.
          const fakeSteps = new Map<string, number>();
          const script = (
            context: Parameters<Parameters<FauxProviderHandle['setResponses']>[0][number] extends never ? never : (c: { messages: readonly { role?: string }[] }) => unknown>[0],
          ): ReturnType<typeof fauxAssistantMessage> => {
            const msgs = context.messages as readonly { role?: string; content?: unknown }[];
            const last = msgs.at(-1) as { role?: string } | undefined;
            const flatten = (c: unknown): string => typeof c === 'string'
              ? c
              : Array.isArray(c)
                ? c.map((p) => (p && typeof p === 'object' && 'text' in (p as any)) ? String((p as any).text ?? '') : '').join('')
                : '';
            // Match against ALL user texts in the window (the harness
            // prepends turn context; the marker may not be in the first
            // user message if a system-style prefix intervenes).
            const allUserText = msgs.filter((m) => m.role === 'user').map((m) => flatten(m.content)).join('\n');
            const firstText = allUserText;
            const key = firstText.slice(0, 80);
            if (firstText.includes('WWP_FAKE_CREATE')) {
              // Stateless step derivation from the transcript itself:
              // count toolResults already in context. (A Map counter
              // keyed by text slice raced Pi's per-call queue shift:
              // each stream() call consumes one queued script fn, so
              // step increments could skip or repeat across calls.)
              const toolResults = msgs.filter((m) => m.role === 'toolResult').length;
              const step = toolResults;
              if (last?.role === 'toolResult') {
                fakeSteps.set(key, step + 1);
                if (step === 1) {
                  return fauxAssistantMessage([fauxToolCall('create_wallpaper', {
                    idea: '雨夜城市动态壁纸（fake 确定性脚本）',
                    suppress_auto_draft: true,
                    initial_patch: {
                      attributes: { mood: '安静治愈', art_style: '手绘水彩', category: '城市与铁道', interaction_mode: '陀螺仪视差', render_stack: 'webgl' },
                      plan: { title: '雨夜霓虹（fake）', composition: '竖屏主体居中偏下，顶部留时钟区，前景雨滴层。', motion: '雨滴缓降，视差轻移。', storyboard: '待机呼吸 -> 触发雨势 -> 平滑收束。' },
                    },
                  })], { stopReason: 'toolUse' });
                }
                return fauxAssistantMessage('（fake model）已创建作品并生成规划，等待确认卡。');
              }
              fakeSteps.set(key, step);
              return fauxAssistantMessage([fauxToolCall('load_skill', { name: 'worldwallpaper-planning' })], { stopReason: 'toolUse' });
            }
            if (last?.role === 'toolResult') return fauxAssistantMessage('（fake model）已收到工具结果。');
            return fauxAssistantMessage([fauxToolCall('list_wallpapers', {})], { stopReason: 'toolUse' });
          };
          // faux queues are consumed per call; repeat the script so later
          // prompts on the same registry still get a full turn.
          faux.setResponses(Array.from({ length: 32 }, () => script));
          runtime.registerNativeProvider(faux.provider);
          this.#resolvedModel = { provider: 'wwp-fake', id: 'wwp-fake-model' };
        } else {
          // Reuse the local Responses endpoint and prefer its file credential.
          // Registration does not persist credentials in Pi or the repository.
          const local = readLocalCodexConfig();
          if (local) {
            const provider = createProvider({
              id: 'wwp-codex',
              name: 'Local Codex',
              baseUrl: local.baseUrl,
              auth: { apiKey: localCodexAuth() },
              models: [
                {
                  id: local.model,
                  name: local.model,
                  api: 'openai-responses',
                  provider: 'wwp-codex',
                  baseUrl: local.baseUrl,
                  reasoning: true,
                  input: ['text', 'image'],
                  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                  contextWindow: 272000,
                  maxTokens: 128000,
                } as never,
              ],
              api: openAIResponsesApi(),
            });
            runtime.registerNativeProvider(provider);
            this.#resolvedModel = { provider: 'wwp-codex', id: local.model };
          }
        }
        return runtime;
      })();
      this.#modelRuntime = creation;
      // D-M3: never cache a rejected runtime promise forever — clear on
      // failure so the next caller retries (concurrent first callers still
      // share `creation` and cannot double-create).
      creation.catch(() => {
        if (this.#modelRuntime === creation) this.#modelRuntime = undefined;
      });
    }
    return this.#modelRuntime;
  }

  /**
   * Resolve the model for new sessions.
   * - fake mode: the faux provider's model.
   * - WWP_AGENT_MODEL=provider/id: that catalog model (auth checked lazily by Pi).
   * - unset: prefer local Codex config, otherwise let createAgentSession pick
   *   a Pi default; a rejection becomes MODEL_UNAVAILABLE.
   */
  async resolveModel(): Promise<{ provider: string; id: string } | undefined> {
    if (this.#config.fakeModel) {
      await this.#runtime();
      return this.#resolvedModel;
    }
    const ref = this.#config.modelRef?.trim();
    if (ref) {
      const slash = ref.indexOf('/');
      if (slash <= 0 || slash === ref.length - 1) {
        this.#modelError = `WWP_AGENT_MODEL 格式应为 provider/model-id，当前为 "${ref}"`;
        throw new SidecarError('MODEL_UNAVAILABLE', this.#modelError, '例如 WWP_AGENT_MODEL=anthropic/claude-sonnet-4-5');
      }
      const provider = ref.slice(0, slash);
      const id = ref.slice(slash + 1);
      const runtime = await this.#runtime();
      const model = runtime.getModel(provider, id);
      if (!model) {
        this.#modelError = `模型 ${ref} 不在 Pi 目录中（provider 未知或 id 不存在）`;
        throw new SidecarError('MODEL_UNAVAILABLE', this.#modelError, '确认 provider 与 model id，或改用 WWP_AGENT_MODEL 的默认解析');
      }
      this.#resolvedModel = { provider, id };
      return this.#resolvedModel;
    }
    // No explicit model: prefer the locally registered Codex endpoint.
    await this.#runtime();
    if (this.#resolvedModel) return this.#resolvedModel;
    return undefined;
  }

  /** Check local model/credential configuration, without a billable API request. */
  /** H-04: live ids ride health so the gateway replays only when the
   * sidecar holds no live session for the conversation. */
  async health(): Promise<{ ok: boolean; model?: string; error?: string; conversations?: string[] }> {
    const live = this.liveConversationIds();
    try {
      const runtime = await this.#runtime();
      if (this.#config.fakeModel) {
        return { ok: true, model: this.#resolvedModel ? `${this.#resolvedModel.provider}/${this.#resolvedModel.id}` : 'wwp-fake/wwp-fake-model', conversations: live };
      }
      const ref = this.#config.modelRef?.trim();
      if (ref) {
        await this.resolveModel();
        const ok = this.#resolvedModel ? Boolean(await runtime.checkAuth(this.#resolvedModel.provider)) : false;
        return ok
          ? { ok: true, model: ref, conversations: live }
          : { ok: false, model: ref, conversations: live, error: `模型 ${ref} 未配置凭据/未登录（provider=${this.#resolvedModel?.provider}）` };
      }
      // Default: report the locally registered Codex endpoint when present
      // (it is the intended production path), else the Pi catalog default.
      if (this.#resolvedModel) {
        const ok = Boolean(await runtime.checkAuth(this.#resolvedModel.provider));
        return ok
          ? { ok: true, model: `${this.#resolvedModel.provider}/${this.#resolvedModel.id}`, conversations: live }
          : { ok: false, model: `${this.#resolvedModel.provider}/${this.#resolvedModel.id}`, conversations: live, error: `本地 Codex 模型未配置凭据（provider=${this.#resolvedModel.provider}），请确认 CODEX_HOME 下的 auth.json 或 OPENAI_API_KEY` };
      }
      const available = await runtime.getAvailable();
      if (available.length === 0) {
        return {
          ok: false,
          error:
            '无可用模型：未设置 WWP_AGENT_MODEL 且 Pi 默认目录中没有已配置凭据的模型。请登录 provider 或设置 WWP_AGENT_MODEL=provider/model-id',
        };
      }
      const first = available[0]!;
      return { ok: true, model: `${first.provider}/${first.id}`, conversations: live };
    } catch (err) {
      return { ok: false, conversations: live, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async #getOrCreate(
    conversationId: string,
    hints: TurnContextHints,
    onEvent: (e: NormalizedEvent) => void,
  ): Promise<ConversationEntry> {
    const existing = this.#map.get(conversationId);
    if (existing) {
      // FINAL §4.11 lazy-dispose entry check (the timeout branch defers
      // here): a timed-out turn bumped the epoch and left TURN_TIMEOUT in
      // entry.fatal, but the Pi session may still be streaming (abort is
      // best-effort). Never reuse that session for the next prompt —
      // dispose it (same teardown as dispose(): epoch-isolate, drop the
      // map slot, clear the skill guard, unsubscribe, dispose) and fall
      // through to create a fresh entry below.
      const fatal = (existing as { fatal?: { code: string } }).fatal;
      // The timeout branch sets this fatal together with the epoch++; its
      // presence is the abandoned mark. (If the session already went
      // idle, recreating is still the lazy-dispose contract.)
      if (fatal?.code === 'TURN_TIMEOUT') {
        this.dispose(conversationId);
      } else {
        // Phase A (FINAL §5/A3): do NOT rebind here. The running turn owns
        // the subscription sink via activeTurn; rebinding on arrival let a
        // queued second prompt steal the first turn's events. Each run()
        // installs its own sink when it starts executing.
        return existing;
      }
    }
    // M17: concurrent first turns for one conversation share one creation.
    const inflight = this.#creating.get(conversationId);
    if (inflight) {
      const entry = await inflight;
      return entry;
    }
    const creation = this.#createEntry(conversationId, hints, onEvent);
    this.#creating.set(conversationId, creation);
    try {
      return await creation;
    } finally {
      this.#creating.delete(conversationId);
    }
  }

  async #createEntry(
    conversationId: string,
    hints: TurnContextHints,
    onEvent: (e: NormalizedEvent) => void,
  ): Promise<ConversationEntry> {
    const runtime = await this.#runtime();
    let model: Awaited<ReturnType<ModelRuntime['getModel']>> | undefined;
    const resolved = await this.resolveModel().catch((err: unknown) => {
      if (err instanceof SidecarError) throw err;
      throw new SidecarError('MODEL_UNAVAILABLE', err instanceof Error ? err.message : String(err), '请先登录 provider 或设置 WWP_AGENT_MODEL');
    });
    if (resolved) {
      model = runtime.getModel(resolved.provider, resolved.id);
    }

    const bridge = this.toolBridge();
    // Observer wired after entry creation so tool records land in the current turn.
    let entryRef: ConversationEntry | undefined;
    const tools = buildTools(bridge, conversationId, (rec) => {
      // Record into the entry's CURRENT accumulator. entry.turn always
      // aliases the running turn (run() installs it before prompting),
      // so no activeTurn gate is needed here: a settled turn's late
      // observer lands in whatever accumulator is current — which is
      // exactly the running turn's, since tools only execute mid-turn.
      if (entryRef) entryRef.turn.toolCalls.push(rec);
    }, this.skillGuard, () => entryRef?.turn?.attempt);

    const loader = new DefaultResourceLoader({
      cwd: this.#cwd,
      agentDir: this.#agentDir,
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      // M14: bake BASE only (no current_work_id); the current work travels
      // per-turn via buildTurnContext, so switching works never conflicts.
      systemPromptOverride: () => BASE_SYSTEM_PROMPT,
    });
    await loader.reload();

    const { session } = await createAgentSession({
      cwd: this.#cwd,
      agentDir: this.#agentDir,
      ...(model ? { model } : {}),
      modelRuntime: runtime,
      resourceLoader: loader,
      settingsManager: SettingsManager.inMemory({
        retry: { enabled: false, provider: { maxRetries: 0 } },
      }),
      sessionManager: SessionManager.inMemory(this.#cwd),
      // Domain tools ONLY. Empty allowlist would disable custom tools too
      // (sdk.d.ts: "An empty list, like noTools:'all', disables MCP tools too"
      // and only matching tools are enabled), so list exactly our tools and
      // denylist every built-in coding tool as a second guard.
      tools: [...DOMAIN_TOOL_NAMES],
      excludeTools: [...BUILTIN_TOOL_NAMES],
      customTools: tools,
      thinkingLevel: 'off',
    });

    const entry: ConversationEntry = {
      session,
      unsubscribe: () => {},
      queue: Promise.resolve(),
      queued: 0,
      turn: { text: '', toolCalls: [] },
      epoch: 0,
      onEvent,
    };
    entryRef = entry;

    const unsubscribe = session.subscribe((event: AgentSessionEvent) => {
      // Phase A R3 (FINAL §4.11): judge by activeTurn at the subscription.
      // Pi events carry no epoch stamp, so isolation is decided here:
      // project ONLY while a turn is running (activeTurn set, installed
      // by run() before it calls session.prompt). Consequences:
      //  - a queued second prompt's followUp events are generated only
      //    after its own run() calls session.prompt — by then its own
      //    TurnState is active, so they land in its accumulator, never
      //    the first turn's;
      //  - events arriving after dispose/timeout (epoch bumped, active
      //    cleared) are dropped instead of leaking into a successor;
      //  - tail deltas of a settled turn arrive before waitForIdle
      //    resolves, i.e. while activeTurn is still set — nothing
      //    legitimate is swallowed.
      if ((event as { __wwpEpoch?: number }).__wwpEpoch !== undefined
        && (event as { __wwpEpoch?: number }).__wwpEpoch !== entry.epoch) return;
      if (!entry.activeTurn) return;
      const emit = entry.onEvent;
      if (!emit) return;
      this.#project(entry, conversationId, event, emit);
    });
    entry.unsubscribe = unsubscribe;
    // H-04 cold recovery (spike-proven path only, FINAL §3-D6): replay
    // paired plain-text history into the FRESH session via
    // sessionManager.appendMessage entries (state.messages assignment is
    // overwritten by the next projection refresh — probe conv B), and
    // rebuild the skill guard from history facts (successful load_skill
    // names only — never a persisted session boolean). Existing entries
    // never reach here, so replay can never double-inject. SINGLE cold
    // path (frozen contract): gateway-built hints.replay only. The
    // dispose snapshot (#flushSnapshot) is observability/backup ONLY —
    // it is never read back here (it would bypass the gateway window
    // and current-turn exclusion, re-injecting the flushed live turn).
    const replayMsgs = hints.replay?.messages;
    const replaySkills = hints.replay?.loaded_skill_names;
    if (replayMsgs?.length) {
      const now = Date.now();
      for (const [i, m] of replayMsgs.entries()) {
        const content = String(m.content ?? '').slice(0, SNAPSHOT_MAX_CONTENT);
        if (!content) continue;
        const ts = now - (replayMsgs.length - i) * 1000;
        try {
          if (m.role === 'assistant') {
            session.sessionManager.appendMessage({
              role: 'assistant',
              content: [{ type: 'text', text: content }],
              api: 'wwp-replay',
              provider: 'wwp-replay',
              model: 'wwp-replay',
              usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
              stopReason: 'stop',
              timestamp: ts,
            } as never);
          } else if (m.role === 'user') {
            session.sessionManager.appendMessage({ role: 'user', content, timestamp: ts } as never);
          }
        } catch {
          /* replay is best-effort context; a bad entry must not kill the turn */
        }
      }
    }
    for (const name of replaySkills ?? []) {
      if (typeof name === 'string' && name.trim()) this.skillGuard.markLoaded(conversationId, name);
    }
    this.#map.set(conversationId, entry);
    return entry;
  }

  #project(
    entry: ConversationEntry,
    conversationId: string,
    event: AgentSessionEvent,
    emit: (e: NormalizedEvent) => void,
  ): void {
    switch (event.type) {
      case 'message_update': {
        const ame = event.assistantMessageEvent as { type?: string; delta?: string } | undefined;
        if (ame?.type === 'text_delta' && typeof ame.delta === 'string') {
          entry.turn.text += ame.delta;
          emit({ type: 'message.delta', conversation_id: conversationId, delta: ame.delta });
        }
        break;
      }
      case 'message_end': {
        const message = event.message as {
          role?: string;
          stopReason?: string;
          errorMessage?: string;
          usage?: Partial<Record<keyof TurnUsage, number>>;
        };
        // H-08: harvest usage into the running turn's accumulator.
        if (message.role === 'assistant' && message.usage && entry.turn) {
          const u = message.usage;
          const acc = (entry.turn.usage ??= { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0 });
          acc.input += Number(u.input ?? 0) || 0;
          acc.output += Number(u.output ?? 0) || 0;
          acc.cacheRead += Number(u.cacheRead ?? 0) || 0;
          acc.cacheWrite += Number(u.cacheWrite ?? 0) || 0;
          acc.cacheWrite1h += Number(u.cacheWrite1h ?? 0) || 0;
        }
        if (message.role === 'assistant' && (message.stopReason === 'error' || message.stopReason === 'aborted')) {
          entry.fatal ??= {
            code: message.stopReason === 'aborted' ? 'CANCELLED' : 'TURN_FAILED',
            message: message.errorMessage || '模型请求未完成',
          };
        }
        break;
      }
      case 'tool_execution_start': {
        emit({ type: 'tool.started', conversation_id: conversationId, name: event.toolName, args: event.args });
        break;
      }
      case 'tool_execution_end': {
        const approval = event.isError ? needsApprovalFromResult((event as { result?: unknown }).result) : undefined;
        // Phase A (FINAL §5/A3): pair by Pi toolCallId when present;
        // fall back to most-recent unconsumed same-name record only for
        // events that carry no id (older Pi builds).
        const evId = (event as { toolCallId?: string }).toolCallId;
        const rec = (evId
          ? entry.turn.toolCalls.find((t) => t.tool_call_id === evId)
          : [...entry.turn.toolCalls].reverse().find((t) => t.name === event.toolName && t.ok === !event.isError))
          ?? entry.turn.toolCalls.find((t) => t.name === event.toolName && t.ok === !event.isError && !t.tool_call_id);
        emit({
          type: 'tool.completed',
          conversation_id: conversationId,
          name: event.toolName,
          ok: !event.isError,
          ...(event.isError ? { error_code: rec?.error_code ?? approval?.code ?? 'TOOL_ERROR' } : {}),
        });
        if (approval) {
          entry.turn.pending = { kind: 'approval', tool: event.toolName, error: approval };
          emit({ type: 'approval.requested', conversation_id: conversationId, tool: event.toolName, error: approval });
        }
        // Choice card (§1.4, third capture chain): independent of approval —
        // a turn may carry a gate card AND a question card. Same-turn repeat
        // calls are last-wins (earlier records stay in tool_calls as trace).
        if (!event.isError && rec?.question_request) {
          entry.turn.question = rec.question_request as QuestionRequest;
          emit({ type: 'question.requested', conversation_id: conversationId, question_request: entry.turn.question });
        } else if (!event.isError && rec?.needs_approval) {
          // D-M6 success path: tool succeeded but flags needs_approval —
          // surface it as pending_interaction instead of dropping it.
          const data = rec.needs_approval as Record<string, unknown>;
          const pend = (data?.pending_interactions as unknown[])?.[0] ?? (data?.pending_interaction as unknown);
          entry.turn.needsApproval = (pend && typeof pend === 'object'
            ? pend
            : { kind: 'needs_approval', tool: event.toolName, data }) as PromptResult['pending_interaction'];
          emit({ type: 'approval.requested', conversation_id: conversationId, tool: event.toolName, error: { code: 'NEEDS_APPROVAL', message: '工具返回需要用户确认（needs_approval）' } });
        }
        break;
      }
      case 'agent_end': {
        // D-L4(B-B64): only adopt agent_end text when the accumulated stream
        // is empty — overwriting loses tool-loop intermediate text deltas.
        if (!entry.turn.text) {
          const messages = (event as { messages?: unknown[] }).messages ?? [];
          for (let i = messages.length - 1; i >= 0; i--) {
            const text = assistantText(messages[i]);
            if (text) {
              entry.turn.text = text;
              break;
            }
          }
        }
        break;
      }
      default:
        break;
    }
  }

  /**
   * Run one user turn. Same-conversation prompts are serialized; a prompt
   * arriving mid-stream is queued and delivered with Pi's `followUp`
   * streamingBehavior once the current turn settles. The returned promise
   * resolves with that turn's reply + tool calls (never throws for model /
   * tool failures — those are structured `error` fields).
   */
  async prompt(
    conversationId: string,
    message: string,
    hints: TurnContextHints,
    onEvent: (e: NormalizedEvent) => void,
  ): Promise<PromptResult> {
    const maxQueue = this.#config.maxQueue ?? DEFAULT_MAX_QUEUE;
    // Create/resolve first so queue accounting is per live session.
    let entry: ConversationEntry;
    try {
      entry = await this.#getOrCreate(conversationId, hints, onEvent);
    } catch (err) {
      if (err instanceof SidecarError) {
        return { reply: '', tool_calls: [], error: { code: err.code, message: err.message, ...(err.hint ? { hint: err.hint } : {}) } };
      }
      return {
        reply: '',
        tool_calls: [],
        error: {
          code: 'MODEL_UNAVAILABLE',
          message: err instanceof Error ? err.message : String(err),
          hint: '无可用模型或未登录：请登录 provider（如 PI 登录）或设置 WWP_AGENT_MODEL=provider/model-id 后重试',
        },
      };
    }

    if (entry.queued >= maxQueue) {
      return {
        reply: '',
        tool_calls: [],
        error: {
          code: 'QUEUE_FULL',
          message: `会话 ${conversationId} 排队已满 (>${maxQueue})`,
          hint: '等待当前轮次完成，或 POST /agent/cancel 取消后再发',
        },
      };
    }

    const run = async (): Promise<PromptResult> => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      // Phase A (FINAL §5/A3): this run owns its TurnState. entry.turn is
      // kept as a live alias for #project (which writes streamed deltas
      // into entry.turn); cleanup in the finally below restores it so a
      // settled turn never leaks events into the next queued prompt.
      const turnState: TurnState = {
        text: '', toolCalls: [], pending: undefined,
        // §4.4: this turn's attempt credential from trusted hints (never
        // rendered into model text by buildTurnContext).
        ...(hints.attempt ? { attempt: hints.attempt } : {}),
      };
      entry.turn = turnState;
      entry.activeTurn = turnState;
      entry.onEvent = onEvent;
      const myEpoch = entry.epoch;
      const finishRun = () => {
        if (entry.activeTurn === turnState) {
          entry.activeTurn = undefined;
          // Keep entry.onEvent pointing at THIS turn's sink: tail events
          // of the settled turn (same epoch) still project to it. The
          // next run overwrites entry.onEvent when it installs its own.
          // Epoch bump (timeout/dispose) is what isolates late events.
        }
      };
      // D-H4 (Phase A revised): a queued turn still honours a cancel that
      // landed while it waited — but the fatal is consumed HERE, at this
      // turn's start, so it cannot poison turns queued after it. The old
      // behaviour poisoned every later prompt forever.
      const priorFatal = (entry as { fatal?: { code: string } }).fatal;
      if (priorFatal?.code === 'CANCELLED') {
        entry.fatal = undefined;
        finishRun();
        onEvent({ type: 'turn.cancelled', conversation_id: conversationId });
        return {
          reply: '',
          tool_calls: [],
          error: { code: 'CANCELLED', message: '已被用户取消' },
        };
      }
      entry.fatal = undefined;
      // Read through a typed alias: TS narrows `entry.fatal` to `undefined`
      // after the assignment above and would refuse later reads in this
      // closure, even though cancel() mutates it concurrently.
      const readFatal = (): { code: string; message: string; hint?: string } | undefined =>
        (entry as { fatal?: { code: string; message: string; hint?: string } }).fatal;
      const text = buildTurnContext(hints) ? `${buildTurnContext(hints)}\n\n${message}` : message;
      // D-H5: per-turn timeout (configurable; default 170s, just under the
      // gateway's 180s) so an abandoned turn aborts instead of squatting the
      // queue until QUEUE_FULL. Request-close also aborts (see index.ts).
      const timeoutMs = this.#config.turnTimeoutMs ?? 170_000;
      const timeoutPromise = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          entry.fatal = { code: 'TURN_TIMEOUT', message: `本轮已超时（${Math.round(timeoutMs / 1000)}s）已自动取消` };
          // Isolate this turn's late events: bump the epoch so anything
          // Pi still emits for it is dropped at the subscription, then
          // abort. The session itself is disposed lazily by the next
          // prompt if it never goes idle (see prompt() entry check).
          if (entry.epoch === myEpoch) entry.epoch += 1;
          entry.session.abort().catch(() => {});
          reject(new Error('TURN_TIMEOUT'));
        }, timeoutMs);
      });
      try {
        const streaming = entry.session.isStreaming;
        await Promise.race([
          (async () => {
            await entry.session.prompt(text, streaming ? { streamingBehavior: 'followUp' } : undefined);
            await entry.session.waitForIdle();
          })(),
          timeoutPromise,
        ]);
      } catch (err) {
        const fatalNow = readFatal();
        const code = fatalNow?.code ?? 'TURN_FAILED';
        const msg = fatalNow?.message ?? (err instanceof Error ? err.message : String(err));
        if (code === 'CANCELLED') onEvent({ type: 'turn.cancelled', conversation_id: conversationId });
        else onEvent({ type: 'turn.failed', conversation_id: conversationId, error_code: code, message: msg });
        return {
          reply: turnState.text,
          tool_calls: turnState.toolCalls,
          ...(turnState.usage ? { usage: turnState.usage } : {}),
          ...(turnState.pending ? { pending_interaction: turnState.pending } : {}),
          ...(turnState.needsApproval ? { pending_interaction: turnState.needsApproval } : {}),
          ...(turnState.question ? { question_request: turnState.question } : {}),
          error: { code, message: msg, ...(fatalNow?.hint ? { hint: fatalNow.hint } : {}) },
        };
      } finally {
        if (timer) clearTimeout(timer);
        finishRun();
      }
      const fatalAfter = readFatal();
      if (fatalAfter) {
        const fatalNow: { code: string; message: string; hint?: string } = fatalAfter;
        if (fatalNow.code === 'CANCELLED') onEvent({ type: 'turn.cancelled', conversation_id: conversationId });
        else onEvent({ type: 'turn.failed', conversation_id: conversationId, error_code: fatalNow.code, message: fatalNow.message });
        return {
          reply: turnState.text,
          tool_calls: turnState.toolCalls,
          ...(turnState.usage ? { usage: turnState.usage } : {}),
          ...(turnState.pending ? { pending_interaction: turnState.pending } : {}),
          // Parity fix (§1.4): this fatal path previously dropped
          // needsApproval (present in the other two assemblies) — a
          // cancelled/timed-out turn could swallow a gate card. Carry all
          // three so timeout/cancel never eats the question card either.
          ...(turnState.needsApproval ? { pending_interaction: turnState.needsApproval } : {}),
          ...(turnState.question ? { question_request: turnState.question } : {}),
          error: { code: fatalNow.code, message: fatalNow.message, ...(fatalNow.hint ? { hint: fatalNow.hint } : {}) },
        };
      }
      return {
        reply: turnState.text,
        tool_calls: turnState.toolCalls,
        ...(turnState.usage ? { usage: turnState.usage } : {}),
        ...(turnState.pending ? { pending_interaction: turnState.pending } : {}),
        ...(turnState.needsApproval ? { pending_interaction: turnState.needsApproval } : {}),
        ...(turnState.question ? { question_request: turnState.question } : {}),
      };
    };

    this.#lastActive.set(conversationId, Date.now());
    entry.queued += 1;
    const resultPromise = entry.queue.then(run, run);
    entry.queue = resultPromise.then(
      () => { entry.queued -= 1; },
      () => { entry.queued -= 1; },
    );
    return resultPromise;
  }

  /** Abort the current turn for a conversation (and drop its queued prompts' runs). */
  async cancel(conversationId: string): Promise<boolean> {
    const entry = this.#map.get(conversationId);
    if (!entry) return false;
    // Phase A (FINAL §5/A3): cancelling an IDLE session must not poison
    // future prompts. Only a running turn (activeTurn set / streaming)
    // earns the CANCELLED fatal; an idle cancel is a no-op returning
    // false so callers can simply retry sending.
    const idle = !entry.activeTurn && !entry.session.isStreaming && entry.queued === 0;
    if (idle) return false;
    entry.fatal = { code: 'CANCELLED', message: '已被用户取消' };
    try {
      await entry.session.abort();
    } catch {
      /* abort is best-effort; the turn promise still settles via waitForIdle */
    }
    return true;
  }

  /** Active tool names on a session (smoke test: built-ins must be absent). */
  activeToolNames(conversationId: string): string[] | undefined {
    const entry = this.#map.get(conversationId);
    if (!entry) return undefined;
    return entry.session.agent.state.tools.map((t) => t.name);
  }

  /** Live AgentSession for a conversation (smoke tests override streamFunction). */
  getSession(conversationId: string): AgentSession | undefined {
    return this.#map.get(conversationId)?.session;
  }

  /** Script the fake provider's next responses (WWP_AGENT_FAKE_MODEL=1 only). */
  setFakeResponses(responses: Parameters<FauxProviderHandle['setResponses']>[0]): void {
    this.#faux?.setResponses(responses);
  }

  /** Dispose and forget one conversation's session. */
  dispose(conversationId: string): void {
    const entry = this.#map.get(conversationId);
    if (!entry) return;
    // H-04: flush BEFORE releasing memory (idle eviction included) so a
    // restart/eviction never loses the durable snapshot. Best-effort:
    // #flushSnapshot never throws; stateDir unset -> no-op false.
    this.#flushSnapshot(conversationId, entry);
    // Isolate in-flight events before teardown so a late callback can
    // never project into any successor session reusing this entry slot.
    entry.epoch += 1;
    this.#map.delete(conversationId);
    this.#lastActive.delete(conversationId);
    this.skillGuard.clear(conversationId);
    try {
      entry.unsubscribe();
    } catch {
      /* noop */
    }
    try {
      entry.session.dispose();
    } catch {
      /* noop */
    }
  }

  disposeAll(): void {
    for (const id of [...this.#map.keys()]) this.dispose(id);
    if (this.#evictTimer) { clearInterval(this.#evictTimer); this.#evictTimer = undefined; }
    // D-M8: remove the temp agentDir created in the constructor.
    try {
      rmSync(this.#agentDir, { recursive: true, force: true });
    } catch {
      /* best-effort cleanup */
    }
  }
}

