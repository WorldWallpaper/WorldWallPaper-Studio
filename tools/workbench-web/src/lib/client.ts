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

export interface WpReference {
  kind: "visual" | "inspiration";
  url: string;
  title: string;
  borrow: string;
  image: string;
  credit?: string;
}

export interface WpPlan {
  title: string;
  subtitle: string;
  composition: string;
  motion: string;
  storyboard: string;
  linkages: string[];
  references: WpReference[];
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
}

export interface WpThread {
  id: string;
  title: string;
  scope: ChatScope;
  status: "idle" | "running" | "complete" | "failed";
  codex_thread_id: string;
  created_at: string;
  updated_at: string;
  messages: ChatTurnMessage[];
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
    updated: string;
  };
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

export async function studioGet<T = any>(endpoint: string): Promise<T> {
  const resp = await fetch(`/studio-api/${endpoint}`, { cache: "no-store", mode: "same-origin" });
  const body = await resp.json();
  if (!resp.ok) throw new Error(body.error || `请求异常 (${resp.status})`);
  return body as T;
}

export async function studioPost<T = any>(endpoint: string, payload: Record<string, any> = {}): Promise<T> {
  const session = await studioGet<{ demo: boolean; request_token: string }>("session");
  const resp = await fetch(`/studio-api/${endpoint}`, {
    method: "POST",
    cache: "no-store",
    mode: "same-origin",
    headers: { "Content-Type": "application/json", "X-Studio-Request": "1" },
    body: JSON.stringify({ ...payload, _studio_token: session.request_token }),
  });
  const body = await resp.json();
  if (!resp.ok) throw new Error(body.error || `提交失败 (${resp.status})`);
  return body as T;
}
