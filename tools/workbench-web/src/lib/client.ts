export type StageKey = "planning" | "concept" | "implementation" | "tagging" | "archived";
export type ChatScope = "planning" | "concept" | "implementation" | "tagging";

export interface WpAttributes {
  render_stack: string;
  scene_type: string;
  art_style: string;
  category: string;
  interaction_mode: string;
  capabilities: string[];
  target_aspects: string[];
  mood: string;
  requires_action_image: boolean;
}

export type ReferenceRole = "style" | "composition" | "base" | "subject";

export interface WpReference {
  kind: "visual" | "inspiration";
  url: string;
  title: string;
  borrow: string;
  image: string;
  role?: ReferenceRole;
  credit?: string;
}

export interface OpenQuestionOption {
  value: string;
  label: string;
  note?: string;
  recommended?: boolean;
}

export interface OpenQuestion {
  id: string;
  question: string;
  field?: string;
  multi?: boolean;
  options: OpenQuestionOption[];
}

export interface WpAttachment {
  name: string;
  kind: "image" | "text";
  url?: string;
  content?: string;
}

export interface PendingOption {
  id: string;
  label: string;
  kind: string;
}

export interface PendingInteraction {
  interactionId: string;
  kind: string;
  work_id: string;
  version: number;
  stage: StageKey;
  digest?: string;
  title: string;
  endpoint: string;
  options: PendingOption[];
  payload?: Record<string, any>;
  risk?: boolean;
  queue_blocked?: boolean;
  draft?: { selected?: string; note?: string; updated_at?: string };
}

/**
 * Choice-card payload (design §1.3) — parallel to PendingInteraction, never
 * merged with it: a clarification question ("待答复") with no work_id,
 * version or endpoint; answering sends one ordinary user message.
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

export interface ContextUsage {
  used_chars: number;
  limit_chars: number;
  ratio: number;
  near_limit?: boolean;
  over_limit?: boolean;
}

export interface JobHistoryRow {
  id: string;
  kind: string;
  label: string;
  status: string;
  detail?: string;
  at?: string;
  thread_id?: string;
  version?: number;
  error?: string;
}

export interface WorkspaceInfo {
  workspace_id: string;
  label: string;
  data_root?: string;
  root?: string;
  demo?: boolean;
}

export interface ConversationSummary {
  id: string;
  workspace_id?: string;
  title: string;
  /** Legacy mirror of current_work_id; ownership is workspace_id. */
  active_work_id: string;
  current_work_id?: string;
  referenced_work_ids?: string[];
  pinned?: boolean;
  archived?: boolean;
  unread?: boolean;
  pending_count?: number;
  draft?: string;
  created_at: string;
  updated_at: string;
  messages?: any[];
}

export interface WpPlan {
  title: string;
  subtitle: string;
  composition: string;
  motion: string;
  storyboard: string;
  linkages: string[];
  references: WpReference[];
  open_questions?: OpenQuestion[];
}

export interface ChatStepItem {
  text: string;
  status: "done" | "running" | "failed";
  at: string;
}

export interface ChatTurnMessage {
  id: string;
  role: "user" | "assistant";
  status: "done" | "running" | "failed";
  content: string;
  steps: ChatStepItem[];
  changes: { label: string; detail: string; skill_id?: string; rule_id?: string }[];
  images: string[];
  at: string;
  work_id?: string;
  work_refs?: string[];
  skill_refs?: string[];
  attachments?: WpAttachment[];
}

export interface WpThread {
  id: string;
  title: string;
  scope: ChatScope;
  status: "idle" | "running" | "complete" | "failed";
  codex_thread_id: string;
  created_at: string;
  updated_at: string;
  pinned?: boolean;
  archived?: boolean;
  messages: ChatTurnMessage[];
}

export interface PendingQueueItem {
  id: string;
  message: string;
  work_id?: string;
  skill_refs?: string[];
  attachments?: WpAttachment[];
  at: string;
}

export interface WpCatalog {
  confirmed: boolean;
  supported_aspects: { id: string; label: string; enabled: boolean; verified: boolean }[];
  aspect_note: string;
  tags: { style: string[]; subject: string[]; features: string[]; mood: string[] };
  archived_paths: string[];
}

export interface WpSummary {
  id: string;
  title: string;
  subtitle: string;
  stage: StageKey;
  stage_label: string;
  version: number;
  action_needed: boolean;
  attributes: WpAttributes;
  cover_url: string;
  preview_url: string;
  verified: boolean;
  sha: string;
  size_bytes: number;
  checks: { simulator: string; device: string };
  supported_aspects: string[];
  tags: string[];
  jobs: Record<"draft" | "concept" | "build", { id: string; status: string; detail: string; at: string; role?: string }>;
  thread_count: number;
  thread_running: boolean;
  workspace_id?: string;
  pending_count?: number;
  queue_count?: number;
  updated: string;
}

export interface WpDetail extends WpSummary {
  token: string;
  record: {
    id: string;
    version: number;
    stage: StageKey;
    origin: { kind: string; idea: string; trend_id: string };
    attributes: WpAttributes;
    plan: WpPlan;
    plan_digest: string;
    concepts: { role: "概念图" | "动作图"; title: string; image: string; plan_version: number; plan_digest: string }[];
    jobs: WpSummary["jobs"];
    delivery: {
      sha: string;
      path: string;
      size_bytes: number;
      verified: boolean;
      manifest: Record<string, any>;
      manual_override: { status: string; note: string; at: string };
    };
    catalog: WpCatalog;
    threads: WpThread[];
    pending_queue?: PendingQueueItem[];
    interaction_drafts?: Record<string, { selected?: string; note?: string; updated_at?: string }>;
    updated: string;
  };
  pending_interactions?: PendingInteraction[];
  interaction_drafts?: Record<string, { selected?: string; note?: string; updated_at?: string }>;
  job_history?: JobHistoryRow[];
  context_usage?: ContextUsage;
  workspace?: WorkspaceInfo;
  checks_detail: Record<"simulator" | "device", {
    sha?: string;
    run?: string;
    status?: string;
    device?: string;
    detail?: string;
    sizes?: string[];
    images?: string[];
    metrics?: { idle_delta?: number; scroll_delta?: number };
  }>;
  reference_frames: Record<string, any>;
  marketing_files: { name: string; rel: string; ext: string; bytes: number; url: string }[];
  taxonomy: {
    stages: { id: StageKey; label: string }[];
    render_stacks: { id: string; label: string; scene_type: string }[];
    interaction_modes: { id: string; label: string }[];
    capabilities: { id: string; label: string }[];
    aspects: { id: string; label: string; size: string; orientation: string }[];
    art_styles: string[];
    categories: string[];
    moods: string[];
  };
  image_service: { enabled: boolean; reason: string; model: string; host: string };
}

async function readJsonBody(resp: Response): Promise<any> {
  const text = await resp.text();
  if (!text.trim()) throw new Error(`空响应 (${resp.status})`);
  try {
    return JSON.parse(text);
  } catch {
    // HTML error pages must not surface as raw SyntaxError.
    throw new Error(`响应不是 JSON (${resp.status})`);
  }
}

export interface StudioSession {
  demo: boolean;
  request_token: string;
}

let sessionP: Promise<StudioSession> | null = null;

/**
 * Singleton session fetch: concurrent callers share one in-flight GET.
 * On rejection the cache is cleared BEFORE rethrowing so a failed promise
 * never poisons later POSTs (plan §3.2).
 */
export function fetchSession(): Promise<StudioSession> {
  if (!sessionP) {
    sessionP = studioGet<StudioSession>("session").catch((e) => {
      sessionP = null;
      throw e;
    });
  }
  return sessionP;
}

export function invalidateSessionCache(): void {
  sessionP = null;
}

export class StudioAuthError extends Error {
  status?: number;
}

function httpError(body: any, status: number, fallback: string): Error {
  const err = Object.assign(new Error(body?.error || fallback), { status });
  return err;
}

const AUTH_403_MESSAGE = "无法确认提交来自当前工作台";

export async function studioGet<T = any>(
  endpoint: string,
  opts?: { signal?: AbortSignal; trusted?: boolean },
): Promise<T> {
  // FINAL §3-D4: `trusted` opts a GET into the POST-identical trusted
  // header combination (X-Studio-Request: 1; same-origin fetch already
  // carries Origin/Sec-Fetch-Site). Default (absent/false) keeps the
  // legacy read-only shape for existing conversation/work getters.
  // Token is never put in the URL.
  const headers: Record<string, string> = {};
  if (opts?.trusted) headers["X-Studio-Request"] = "1";
  const resp = await fetch(`/studio-api/${endpoint}`, {
    cache: "no-store",
    mode: "same-origin",
    signal: opts?.signal,
    ...(opts?.trusted ? { headers } : {}),
  });
  const body = await readJsonBody(resp);
  if (!resp.ok) throw httpError(body, resp.status, `请求异常 (${resp.status})`);
  return body as T;
}

export async function studioPost<T = any>(endpoint: string, payload: Record<string, any> = {}, opts?: { signal?: AbortSignal }): Promise<T> {
  let session: StudioSession;
  try {
    session = await fetchSession();
  } catch (e) {
    // Session GET failed before any POST was sent: clear + retry once (no double-write risk).
    invalidateSessionCache();
    session = await fetchSession();
  }
  const resp = await fetch(`/studio-api/${endpoint}`, {
    method: "POST",
    cache: "no-store",
    mode: "same-origin",
    signal: opts?.signal,
    headers: { "Content-Type": "application/json", "X-Studio-Request": "1" },
    body: JSON.stringify({ ...payload, _studio_token: session.request_token }),
  });
  const body = await readJsonBody(resp);
  if (!resp.ok) {
    const err = httpError(body, resp.status, `提交失败 (${resp.status})`);
    // Double-condition auth handling (plan §3.2): only the exact trusted-header
    // 403 message clears the session cache; never auto-retry this POST.
    if (resp.status === 403 && String((err as Error).message).includes(AUTH_403_MESSAGE)) {
      invalidateSessionCache();
    }
    throw err;
  }
  return body as T;
}
