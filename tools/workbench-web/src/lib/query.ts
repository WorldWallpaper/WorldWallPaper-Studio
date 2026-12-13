import { QueryClient, useQuery } from "@tanstack/react-query";
import {
  fetchSession,
  studioGet,
  studioPost,
  type ConversationSummary,
  type WpDetail,
  type WpSummary,
  type WorkspaceInfo,
} from "./client";

export function createQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        retry: 1,
        refetchOnWindowFocus: false,
      },
      mutations: {
        retry: false,
      },
    },
  });
}

export const queryKeys = {
  session: ["session"] as const,
  workspace: ["workspace"] as const,
  skillsList: ["skillsList"] as const,
  evolution: ["evolution"] as const,
  skillOne: (id: string) => ["skillOne", id] as const,
  pipelineList: ["pipelineList"] as const,
  detail: (wid: string) => ["detail", wid] as const,
  conversations: ["conversations"] as const,
  conversation: (cid: string) => ["conversation", cid] as const,
  trends: ["trends"] as const,
  adbDevices: ["adbDevices"] as const,
};

export function normalizeSkillsList(r: any): any[] {
  if (Array.isArray(r)) return r;
  if (Array.isArray(r?.items)) return r.items;
  return [];
}

export interface PipelineListResult {
  items: WpSummary[];
  taxonomy?: any;
}

// --- Query hooks (plan §4.1 key table) ---

export function useSessionQuery() {
  return useQuery({
    queryKey: queryKeys.session,
    queryFn: () => fetchSession(),
    staleTime: Infinity,
  });
}

export function useWorkspaceQuery() {
  return useQuery<WorkspaceInfo>({
    queryKey: queryKeys.workspace,
    queryFn: () => studioGet<WorkspaceInfo>("pipeline/workspace"),
    staleTime: 60_000,
  });
}

export function useSkillsListQuery() {
  return useQuery<any[]>({
    queryKey: queryKeys.skillsList,
    queryFn: async () => normalizeSkillsList(await studioGet<any>("skills/list")),
    staleTime: 60_000,
  });
}

export function useEvolutionQuery<T = any>() {
  return useQuery<T>({
    queryKey: queryKeys.evolution,
    queryFn: () => studioGet<T>("evolution/list"),
    staleTime: 30_000,
  });
}

export function useSkillOneQuery(skillId: string) {
  return useQuery<any>({
    queryKey: queryKeys.skillOne(skillId),
    queryFn: () => studioGet<any>(`skills/one?id=${encodeURIComponent(skillId)}`),
    staleTime: 30_000,
    enabled: Boolean(skillId) && skillId !== "new",
  });
}

export function usePipelineListQuery() {
  return useQuery<PipelineListResult>({
    queryKey: queryKeys.pipelineList,
    queryFn: () => studioGet<PipelineListResult>("pipeline/list"),
    staleTime: 15_000,
  });
}

export function useConversationsQuery() {
  return useQuery<{ items: ConversationSummary[] }>({
    queryKey: queryKeys.conversations,
    queryFn: () => studioGet<{ items: ConversationSummary[] }>("pipeline/conversations"),
    staleTime: 10_000,
  });
}

export function useConversationQuery(cid: string) {
  return useQuery<any>({
    queryKey: queryKeys.conversation(cid),
    queryFn: () => studioGet<any>(`pipeline/conversation?id=${encodeURIComponent(cid)}`),
    staleTime: 0,
    enabled: Boolean(cid),
  });
}

export function useTrendsQuery() {
  return useQuery<any>({
    queryKey: queryKeys.trends,
    queryFn: () => studioGet<any>("trends/list"),
    staleTime: 15_000,
    refetchInterval: (query) => (query.state.data?.refreshing ? 3000 : false),
  });
}

export function useAdbDevicesQuery() {
  return useQuery<{ devices: { serial: string; model: string; wireless: boolean }[] }>({
    queryKey: queryKeys.adbDevices,
    queryFn: () => studioGet<{ devices: { serial: string; model: string; wireless: boolean }[] }>("pipeline/adb-devices"),
    staleTime: 30_000,
  });
}

// --- Detail live query (plan §4.3: single driver + fingerprint sharing) ---

let _previewOpen = false;
export function setDetailPreviewOpen(v: boolean): void {
  _previewOpen = v;
}
/** Single-workbench placeholder: the preview flag is global, wid kept for future per-work use. */
export function detailPreviewOpen(_wid?: string): boolean {
  return _previewOpen;
}

export function isLiveDetail(v: WpDetail | undefined | null): boolean {
  if (!v) return false;
  const rec: any = (v as any).record;
  return Boolean(
    (v as any).thread_running ||
      ["draft", "concept", "build"].some((k) => rec?.jobs?.[k]?.status === "running")
  );
}

export function detailFingerprint(v: WpDetail): string {
  let steps = 0;
  let lastStep = "";
  for (const th of v.record.threads || []) {
    for (const m of th.messages || []) {
      steps += (m.steps || []).length;
      const ls = (m.steps || [])[(m.steps || []).length - 1];
      if (ls) lastStep = `${ls.status}:${ls.text}`;
    }
  }
  const q = (v.record.pending_queue || []).map((x) => `${x.id}:${x.message}`).join("|");
  return `${v.token}#${v.thread_running ? 1 : 0}#${q}#${steps}#${lastStep}`;
}

/**
 * Fingerprint gate (plan §4.3 B2), typed for useQuery's structuralSharing
 * option: keep the old reference when the fingerprint is unchanged so
 * renderRows memo does not rerun; first load (!oldData) adopts newData.
 */
export function detailStructuralSharing(oldData: WpDetail | undefined, newData: WpDetail): WpDetail {
  if (!oldData) return newData;
  return detailFingerprint(oldData) === detailFingerprint(newData) ? oldData : newData;
}

export function useLiveDetail(wid: string) {
  // structuralSharing is passed via a typed options object: TanStack v5's
  // useQuery overloads type the option against unknown, so the exported
  // detailStructuralSharing helper is applied through UseQueryOptions here.
  const options: import("@tanstack/react-query").UseQueryOptions<WpDetail, Error, WpDetail, readonly unknown[]> = {
    queryKey: queryKeys.detail(wid),
    queryFn: () => studioGet<WpDetail>(`pipeline/detail?id=${encodeURIComponent(wid)}`),
    staleTime: 0,
    enabled: Boolean(wid),
    structuralSharing: detailStructuralSharing as never,
    refetchInterval: (query) =>
      isLiveDetail(query.state.data) && !detailPreviewOpen(query.state.data?.id) ? 1600 : false,
  };
  return useQuery(options);
}

// --- Cache writes (plan §4.1 rules 1-2) ---

export function adoptDetail(queryClient: QueryClient, next: WpDetail): void {
  if (!next || typeof next !== "object" || !("token" in next) || !(next as any).id) return;
  // Two-click confirm-card fix: fingerprint-identical adopts keep the cached
  // reference (same rule as fetchAndAdoptDetail). Without this, every
  // interaction-draft response adopted a brand-new detail object, swapping
  // `view` in ChatView and remounting ConfirmCard mid-gesture (selectedIndex
  // / explicitPicked reset), which swallowed the first of the contractual
  // select-then-submit double click.
  const cached = queryClient.getQueryData<WpDetail>(queryKeys.detail((next as any).id));
  queryClient.setQueryData(queryKeys.detail((next as any).id), detailStructuralSharing(cached, next));
  void queryClient.invalidateQueries({ queryKey: queryKeys.pipelineList });
  void queryClient.invalidateQueries({ queryKey: queryKeys.conversations });
}

export async function fetchDetail(queryClient: QueryClient, wid: string): Promise<WpDetail> {
  return queryClient.fetchQuery<WpDetail>({
    queryKey: queryKeys.detail(wid),
    queryFn: () => studioGet<WpDetail>(`pipeline/detail?id=${encodeURIComponent(wid)}`),
    staleTime: 0,
  });
}

/**
 * Plan §4.1 rule 3 settle/loadView equivalence: fetch the detail, adopt the
 * fetched value into cache (setQueryData + invalidate the two list keys),
 * and return it. Fingerprint-identical results keep the existing cache
 * reference via detailStructuralSharing, so adopting never swaps in a
 * duplicate reference and forces unrelated rerenders.
 */
export async function fetchAndAdoptDetail(queryClient: QueryClient, wid: string): Promise<WpDetail> {
  const data = await fetchDetail(queryClient, wid);
  const cached = queryClient.getQueryData<WpDetail>(queryKeys.detail(wid));
  adoptDetail(queryClient, detailStructuralSharing(cached, data));
  return data;
}

export async function fetchConversation(queryClient: QueryClient, cid: string): Promise<any> {
  return queryClient.fetchQuery<any>({
    queryKey: queryKeys.conversation(cid),
    queryFn: () => studioGet<any>(`pipeline/conversation?id=${encodeURIComponent(cid)}`),
    staleTime: 0,
  });
}

/**
 * Imperative POST used inside event handlers (retry: false per plan §4.1 R6).
 * Wraps studioPost so views never call the transport layer directly
 * (stage-7 rg gate allows only the send/reconcile sites in ChatView).
 */
export async function postJson<T = any>(
  endpoint: string,
  payload: Record<string, any> = {},
  opts?: { signal?: AbortSignal }
): Promise<T> {
  return studioPost<T>(endpoint, payload, opts);
}

/** One-shot text reads (pipeline/brief) stay imperative; routed here so views
 * never import the raw transport layer (stage-7 rg gate). */
export async function studioGetForBrief<T = any>(endpoint: string): Promise<T> {
  return studioGet<T>(endpoint);
}

export async function fetchConversationsList(): Promise<{ items: ConversationSummary[] }> {
  return studioGet<{ items: ConversationSummary[] }>("pipeline/conversations");
}
