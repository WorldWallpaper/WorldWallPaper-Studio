import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AtSign,
  CheckCircle2,
  Loader2,
  Paperclip,
  Pin,
  PinOff,
  Plus,
  Search,
  Send,
  Slash,
  Square,
  Trash2,
  XCircle,
} from "lucide-react";
import { useQueryClient } from "@tanstack/react-query";
import { studioGet, studioPost, type ChatScope, type ConversationSummary, type QuestionRequest, type StageKey, type WpDetail, type WpSummary } from "@/lib/client"; // studioGet/studioPost retained only for the two plan-sanctioned imperative sites (dispatchTurn send, reconcileTurn read).
import { buildHash } from "@/lib/router";
import {
  adoptDetail,
  fetchAndAdoptDetail,
  fetchConversation,
  fetchConversationsList,
  postJson,
  queryKeys,
  setDetailPreviewOpen,
  useConversationQuery,
  useConversationsQuery,
  useLiveDetail,
  usePipelineListQuery,
  useSkillsListQuery,
  useWorkspaceQuery,
} from "@/lib/query";
import { commitTurnsToStore, useChatStore, writeDraftToStore } from "@/lib/stores/chat";
import { bucketOf, confirmKeyFor, draftKeyFor, outboxKeyFor, qeditKeyFor, readDraftKey, readOutbox, writeDraftKey, writeOutbox } from "@/lib/stores/draftStorage";
import { notify } from "@/lib/stores/ui";
import { encodeChatAttachment, isCoarsePointer, isImeComposing, motionOK, resolveMedia, scrollContainerTo, shortDate, shortTime } from "@/lib/helpers";
import { Badge, Button, Card, Input, Textarea } from "@/components/ui/primitives";
import { cn } from "@/lib/helpers";
import { ConfirmCard } from "@/components/ConfirmCard";
import { QuestionCard, type QuestionAnswer, type QuestionCardState } from "@/components/QuestionCard";
import { PipelineDetailView } from "@/views/PipelineDetailView";

const SCOPE_LABELS: Record<ChatScope, string> = {
  planning: "规划",
  concept: "概念图",
  implementation: "实施",
  tagging: "标签",
};

const STAGE_ORDER: StageKey[] = ["planning", "concept", "implementation", "tagging", "archived"];

interface GatewayPromptResult {
  ok: boolean;
  reply?: string;
  tool_calls?: Array<{ name: string; ok: boolean; error_code?: string; args?: Record<string, any> }>;
  pending_interaction?: any;
  question_request?: QuestionRequest | null;
  created_work_ids?: string[];
  touched_work_ids?: string[];
  conversation?: ConversationSummary;
  view?: WpDetail | null;
  error?: string;
}

// ---- Frontend interaction redesign (frontend-interaction-redesign.md §3–§11) ----
// Local (client-only) turn state machine. `done`/`partial` turns are removed
// and replaced by the adopted server rows (§5.3 explicit consumption); the
// remaining statuses render as local bubbles in the timeline tail.
import type { LocalTurn, TurnStatus } from "@/views/ChatViewTypes";

function newLocalId(): string {
  try {
    const c: any = (globalThis as any).crypto;
    if (c?.randomUUID) return c.randomUUID();
  } catch {}
  return `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

const normalizeMsgText = (v: any) => String(v ?? "").trim();

/** §5.3 explicit-consumption match: a user row in the tail window (last 3
 * rows) whose normalized content equals the snapshot text. */
function findServerUserIndex(messages: any[], text: string): number {
  const want = normalizeMsgText(text);
  const from = Math.max(0, messages.length - 3);
  for (let i = messages.length - 1; i >= from; i--) {
    const m = messages[i];
    if (m?.role === "user" && normalizeMsgText(m.content) === want) return i;
  }
  return -1;
}

export function ChatView({
  wid,
  navigate,
  prefill,
  skillHint,
  onConsumePrefill,
}: {
  wid?: string;
  /** Receives buildHash(...) output (with "#"). */
  navigate: (hash: string) => void;
  prefill?: string;
  skillHint?: string;
  onConsumePrefill?: () => void;
}) {
  const queryClient = useQueryClient();
  const worksQuery = usePipelineListQuery();
  const works: WpSummary[] = worksQuery.data?.items || [];
  const workspaceQuery = useWorkspaceQuery();
  const workspace = workspaceQuery.data ?? null;
  const conversationsQuery = useConversationsQuery();
  const conversations: ConversationSummary[] = conversationsQuery.data?.items || [];
  const skillsQuery = useSkillsListQuery();
  const skills: any[] = skillsQuery.data || [];
  const [activeWid, setActiveWid] = useState<string>("");
  const [convMessages, setConvMessages] = useState<any[]>([]);
  const [sendError, setSendError] = useState<string>("");
  const [convId, setConvId] = useState<string>("");
  // Draft + local bubbles are true-value state in the chat store (plan §4.4a):
  // they carry per-bucket localStorage recovery, so single-residue == LS re-read.
  const draft = useChatStore((st) => st.draft);
  const localTurns = useChatStore((st) => st.localTurns);
  const [stopWaitPending, setStopWaitPending] = useState(false);
  const [stopTaskConfirm, setStopTaskConfirm] = useState(false);
  const [stopErr, setStopErr] = useState("");
  const [weakHint, setWeakHint] = useState("");
  const [skipFlash, setSkipFlash] = useState(false);
  const [urlUndo, setUrlUndo] = useState<{ index: number; url: string } | null>(null);
  const [nowTick, setNowTick] = useState(() => Date.now());
  const [partialErrors, setPartialErrors] = useState<Record<string, string>>({});
  const [partialSynthetic, setPartialSynthetic] = useState<any[]>([]);
  // I-3/R1: approve-plan/approve-concept/revise are persisted by the server
  // as new thread turns/steps, while manual-override/confirm-catalog/
  // proposal/reopen only write history (which the timeline never renders).
  // We append a local synthetic trace row at the timeline tail to record the
  // gate result. Source of truth remains the server pending_interactions
  // and stage advancement; this row is local-only and is lost on browser
  // switch or localStorage clear.
  const [confirmNotes, setConfirmNotes] = useState<Record<string, any[]>>({});
  const [toolCallsByRow, setToolCallsByRow] = useState<Record<string, any[]>>({});
  const [anchorId, setAnchorId] = useState("");
  const [prefillNotice, setPrefillNotice] = useState<"filled" | "">("");
  const [prefillConflict, setPrefillConflict] = useState("");
  const [showRecoverReplaced, setShowRecoverReplaced] = useState(false);
  const [stoppingTask, setStoppingTask] = useState(false);
  const [atOpen, setAtOpen] = useState(false);
  const [slashOpen, setSlashOpen] = useState(false);
  const [slashQuery, setSlashQuery] = useState("");
  const [atQuery, setAtQuery] = useState("");
  const [atHi, setAtHi] = useState(0);
  const [slashHi, setSlashHi] = useState(0);
  const [coarse, setCoarse] = useState(() => isCoarsePointer());
  const [includeArchived, setIncludeArchived] = useState(false);
  const [recentWorks, setRecentWorks] = useState<string[]>([]);
  const [skillRefs, setSkillRefs] = useState<string[]>([]);
  const [attachments, setAttachments] = useState<any[]>([]);
  const [queueEdit, setQueueEdit] = useState<Record<string, string>>({});
  const [activeQuestion, setActiveQuestion] = useState<{
    question: QuestionRequest;
    state: QuestionCardState;
    answer?: QuestionAnswer | null;
  } | null>(null);
  const [confirmCollapsed, setConfirmCollapsed] = useState<string>("");
  const [devMode, setDevMode] = useState(false);
  const [stickBottom, setStickBottom] = useState(true);
  const [unreadBelow, setUnreadBelow] = useState(0);
  const [showPreview, setShowPreview] = useState(false);
  const [histIdx, setHistIdx] = useState(-1);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const questionCardRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const confirmDockRef = useRef<HTMLDivElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const composingRef = useRef(false);
  const convSeqRef = useRef(0);
  const convIdRef = useRef("");
  const activeWidRef = useRef("");
  const workspaceRef = useRef<typeof workspace>(null);
  const activeQuestionRef = useRef<typeof activeQuestion>(null);
  // Live detail: single query shared with the embedded PipelineDetailView.
  const liveDetail = useLiveDetail(activeWid);
  const view: WpDetail | null = liveDetail.data ?? null;
  const pollErr = liveDetail.failureCount > 0;
  const placeholderSteps = useMemo<{ n: number; text: string } | null>(() => {
    let best: { n: number; text: string } | null = null;
    for (const th of view?.record.threads || []) {
      for (const m of th.messages || []) {
        if (m.status === "running" && (m.steps || []).length) {
          best = { n: m.steps.length, text: m.steps[m.steps.length - 1].text || "" };
        }
      }
    }
    return best;
  }, [view]);
  const stickBottomRef = useRef(true);
  const abortRef = useRef<Map<string, AbortController>>(new Map());
  const dispatchedIdsRef = useRef<Set<string>>(new Set());
  const dispatchLockRef = useRef(false);
  const histRef = useRef<{ key: string; idx: number; active: boolean }>({ key: "pending", idx: -1, active: false });
  const dismissedCardRef = useRef<{ qid: string; bucket: string } | null>(null);
  const qSubmitRef = useRef<(() => void) | null>(null);
  const animLockRef = useRef(false);
  const animTimerRef = useRef<number | undefined>(undefined);
  const prevLastRowRef = useRef("");
  const lastPrefillRef = useRef<string | undefined>(undefined);
  const qeditTimersRef = useRef<Map<string, number>>(new Map());

  useEffect(() => { convIdRef.current = convId; }, [convId]);
  useEffect(() => { workspaceRef.current = workspace; }, [workspace]);
  useEffect(() => { activeQuestionRef.current = activeQuestion; }, [activeQuestion]);
  useEffect(() => { setDetailPreviewOpen(showPreview); }, [showPreview]);
  useEffect(() => {
    return () => setDetailPreviewOpen(false);
  }, []);
  // Surface background detail fetch failures (plan §4.3 pollErr banner uses failureCount).
  useEffect(() => {
    if (liveDetail.isError && liveDetail.error) notify((liveDetail.error as Error).message);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [liveDetail.isError]);
  useEffect(() => { stickBottomRef.current = stickBottom; }, [stickBottom]);

  const currentBucket = useCallback(() => bucketOf(convIdRef.current), []);

  function changeActiveWid(id: string) {
    activeWidRef.current = id;
    setActiveWid(id);
  }

  /** §10.2 single draft entry point: store + per-conversation LS key. */
  const writeDraft = useCallback((text: string, _source: "typing" | "history" | "insert-ref" | "enhance" | "restore-queue" | "prefill" = "typing") => {
    writeDraftToStore(text, convIdRef.current || null);
  }, []);

  function commitTurns(next: LocalTurn[], bucketKey?: string) {
    commitTurnsToStore(next, bucketKey || outboxKeyFor(convIdRef.current || null));
  }

  function restoreOutboxFor(cid: string | null) {
    // Phase A (FINAL §5/R2-D3): merge per-bucket instead of replacing the
    // single global localTurns array. Switching conversation used to wipe
    // the previous bucket's queued bubbles (they became queued-paused and
    // pumpQueue could no longer see them).
    const targetBucket = bucketOf(cid);
    const restored = readOutbox<LocalTurn>(outboxKeyFor(cid)).map((t) => {
      if (t.status === "sending" || t.status === "awaiting") {
        return { ...t, status: "unknown" as TurnStatus, unknownNote: "上次发送结果未确认（刷新中断）" };
      }
      if (t.status === "queued") return { ...t, status: "queued-paused" as TurnStatus };
      return t;
    });
    const current = useChatStore.getState().localTurns;
    const others = current.filter((t) => bucketOf(t.convId) !== targetBucket);
    // Preserve in-memory order: other buckets first (unchanged), restored bucket appended.
    const merged = [...others, ...restored];
    commitTurnsToStore(merged, outboxKeyFor(cid));
  }

  const focusComposerEnd = useCallback(() => {
    const el = inputRef.current;
    if (!el) return;
    el.focus({ preventScroll: true });
    try {
      const v = el.value;
      el.setSelectionRange(v.length, v.length);
    } catch {}
  }, []);

  /** §8.2-4: return focus only when it is still inside a card. */
  const cardAfterAction = useCallback(() => {
    const ae = document.activeElement as HTMLElement | null;
    if (ae?.closest?.("[data-question-card],[data-confirm-card]")) focusComposerEnd();
  }, [focusComposerEnd]);

  const loadConversations = useCallback(async (): Promise<ConversationSummary[]> => {
    try {
      const res = await queryClient.fetchQuery({
        queryKey: queryKeys.conversations,
        queryFn: () => fetchConversationsList(),
        staleTime: 0,
      });
      return res.items || [];
    } catch {
      return conversationsQuery.data?.items || ([] as ConversationSummary[]);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [queryClient]);

  // Derived effect (plan §4.1 rule 3 / B4): when the current conversation
  // query data changes, consume partial synthetics, drop server-confirmed
  // local bubbles, and rebuild the active question card — in original order.
  // Reactive subscription (plan §4.1 rule 3): fetchQuery/setQueryData writes
  // to ['conversation', convId] rerender this component and retrigger the
  // derived effect below — a getQueryData() snapshot would not.
  const conversationQuery = useConversationQuery(convId);
  const convDataForEffect = conversationQuery.data;
  const convMessagesForEffect = Array.isArray(convDataForEffect?.messages) ? convDataForEffect.messages : null;
  const prevConvMessagesRef = useRef<any[] | null>(null);
  useEffect(() => {
    if (!convId || !convMessagesForEffect) return;
    if (prevConvMessagesRef.current === convMessagesForEffect) return;
    prevConvMessagesRef.current = convMessagesForEffect;
    const messages = convMessagesForEffect;
    setConvMessages(messages);
    setPartialSynthetic((prev) =>
      prev.filter((syn) => !messages.some((m: any) => m?.role === "assistant" && String(m.content) === String(syn.content)))
    );
    const currentTurns = useChatStore.getState().localTurns;
    const droppable = currentTurns.filter((t) => ["failed", "unknown", "stopped"].includes(t.status));
    if (droppable.length) {
      const dropIds = new Set(
        droppable.filter((t) => findServerUserIndex(messages, t.text) >= 0).map((t) => t.localId)
      );
      if (dropIds.size) {
        commitTurns(currentTurns.filter((t) => !dropIds.has(t.localId)), outboxKeyFor(convId));
      }
    }
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i];
      if (m?.role === "assistant" && m?.question_request) {
        const hasLaterUser = messages.slice(i + 1).some((x: any) => x?.role === "user");
        if (!hasLaterUser && !activeQuestionRef.current) {
          setActiveQuestion({ question: m.question_request as QuestionRequest, state: "active" });
        }
        break;
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [convId, convMessagesForEffect]);

  const loadView = useCallback(
    async (targetWid: string) => {
      setActiveQuestion(null);
      if (!targetWid) {
        return null;
      }
      try {
        const data = await fetchAndAdoptDetail(queryClient, targetWid);
        changeActiveWid(targetWid);
        return data;
      } catch (e: any) {
        notify(e.message);
        return null;
      }
    },
    [queryClient]
  );

  // §10.2 prefill: never remount; empty draft fills, non-empty conflicts.
  useEffect(() => {
    if (!prefill || prefill === lastPrefillRef.current) return;
    lastPrefillRef.current = prefill;
    const cur = useChatStore.getState().draft;
    if (!cur) {
      writeDraft(prefill, "prefill");
      setPrefillNotice("filled");
      focusComposerEnd();
    } else {
      setPrefillConflict(prefill);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [prefill]);

  useEffect(() => {
    if (skillHint && !skillRefs.includes(skillHint)) setSkillRefs((p) => [...p, skillHint]);
  }, [skillHint]);

  useEffect(() => {
    const target = wid || "";
    if (target && target !== activeWidRef.current) {
      setActiveQuestion(null);
      loadView(target);
      setRecentWorks((p) => [target, ...p.filter((x) => x !== target)].slice(0, 5));
    }
  }, [wid]);

  // §4.5: restore the pending bucket on mount (re-mounted ChatView keeps
  // unconfirmed bubbles + drafts; only scroll/focus are lost).
  useEffect(() => {
    if (!convIdRef.current) restoreOutboxFor(null);
    else writeDraft(readDraftKey(convIdRef.current), "typing");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // I-3: restore confirm traces for the active work after refresh/switch.
  useEffect(() => {
    const widNow = activeWidRef.current;
    if (!widNow) return;
    try {
      const parsed = JSON.parse(localStorage.getItem(confirmKeyFor(widNow)) || "[]");
      const list = Array.isArray(parsed) ? parsed : [];
      setConfirmNotes((p) => ({ ...p, [widNow]: list }));
    } catch {}
  }, [activeWid]);

  // 1s ticker drives the awaiting elapsed-seconds copy (§4.4).
  const hasInflight = localTurns.some((t) => t.status === "sending" || t.status === "awaiting");
  useEffect(() => {
    if (!hasInflight) return;
    setNowTick(Date.now());
    const timer = window.setInterval(() => setNowTick(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [hasInflight]);

  // Coarse-pointer hint copy must track window-mode changes (§9.2/F-B29).
  useEffect(() => {
    const mq = window.matchMedia?.("(pointer: coarse)");
    if (!mq) return;
    const onChange = () => setCoarse(mq.matches);
    mq.addEventListener?.("change", onChange);
    return () => mq.removeEventListener?.("change", onChange);
  }, []);

  // §9.4 auto-grow: rows=2 up to 8 lines / 40vh, then internal scroll.
  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = "auto";
    const max = Math.max(72, Math.floor(window.innerHeight * 0.4));
    el.style.height = `${Math.min(el.scrollHeight, max)}px`;
  }, [draft]);

  const ensureConversation = async (): Promise<string> => {
    if (convIdRef.current) return convIdRef.current;
    try {
      const items = await loadConversations();
      const targetWid = wid || activeWidRef.current;
      const existing = targetWid
        ? items.find((c) => !c.archived && (c.current_work_id === targetWid || c.active_work_id === targetWid))
        : undefined;
      if (existing) {
        setConvId(existing.id);
        convIdRef.current = existing.id;
        setConvMessages(Array.isArray(existing.messages) ? existing.messages : []);
        return existing.id;
      }
    } catch {}
    try {
      const res = await postJson<{ conversation: ConversationSummary; workspace?: any }>("pipeline/conversation-create", {
        workspace_id: workspaceRef.current?.workspace_id || "",
        current_work_id: activeWidRef.current || wid || "",
        active_work_id: activeWidRef.current || wid || "",
      });
      setConvId(res.conversation.id);
      convIdRef.current = res.conversation.id;
      if (res.workspace) {
        queryClient.setQueryData(queryKeys.workspace, res.workspace);
        workspaceRef.current = res.workspace;
      }
      await loadConversations();
      return res.conversation.id;
    } catch (e: any) {
      notify(e.message);
      return "";
    }
  };

  useEffect(() => {
    if (!wid) return;
    let cancelled = false;
    (async () => {
      const items = await loadConversations();
      if (cancelled) return;
      const existing = items.find((c) => !c.archived && (c.current_work_id === wid || c.active_work_id === wid));
      if (existing && !convIdRef.current) {
        setConvId(existing.id);
        convIdRef.current = existing.id;
        setConvMessages(Array.isArray(existing.messages) ? existing.messages : []);
        // Align draft to the backfilled bucket's LS value (plan §4.4/§6 B5):
        // the chat store may still hold a previous bucket's draft on remount.
        writeDraft(readDraftKey(existing.id), "typing");
        if (!useChatStore.getState().localTurns.length) restoreOutboxFor(existing.id);
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wid]);

  const rememberWork = (id: string) => setRecentWorks((p) => [id, ...p.filter((x) => x !== id)].slice(0, 5));

  const panelOpen = atOpen || slashOpen;

  const closePanels = useCallback((returnFocus = true) => {
    setAtOpen(false);
    setSlashOpen(false);
    setAtQuery("");
    setSlashQuery("");
    if (returnFocus) {
      requestAnimationFrame(() => inputRef.current?.focus({ preventScroll: true }));
    }
  }, []);

  const detectTrigger = (text: string) => {
    // §8.4: no panel while IME composing.
    if (composingRef.current) return;
    const head = text.slice(0, 60);
    if (/(^|\s)@([^\s@]*)$/.test(head) || text.endsWith("@")) {
      const m = text.match(/@([^\s@]*)$/);
      setAtQuery(m?.[1] || "");
      setAtOpen(true);
      setSlashOpen(false);
    } else if (text.startsWith("/") && !text.includes("\n")) {
      setSlashQuery(text.slice(1));
      setSlashOpen(true);
      setAtOpen(false);
    } else {
      setAtOpen(false);
      setSlashOpen(false);
    }
  };

  const insertWorkRef = (item: WpSummary, mode: "continue" | "reference") => {
    rememberWork(item.id);
    if (mode === "continue") {
      changeActiveWid(item.id);
      loadView(item.id);
      try {
        localStorage.setItem("wwp-active-work", item.id);
      } catch {}
      if (convIdRef.current) {
        postJson("pipeline/conversation-bind", {
          conversation_id: convIdRef.current,
          workspace_id: workspaceRef.current?.workspace_id || "",
          current_work_id: item.id,
        }).catch(() => {});
      }
      notify(`已切换到「${item.title}」，将在同一对话继续制作`);
    } else {
      notify(`已将「${item.title}」作为参考引用（不切换当前作品）`);
    }
    writeDraft(useChatStore.getState().draft.replace(/@[^\s]*$/, "") + `@${item.title} `, "insert-ref");
    closePanels(true);
  };

  const runSlashAction = async (actionId: string) => {
    setSlashOpen(false);
    setSlashQuery("");
    if (!view?.id) {
      notify("请先选择或创建一件在研壁纸");
      closePanels(true);
      return;
    }
    const id = view.id;
    const token = view.token;
    try {
      if (actionId === "approve-plan") {
        const next = await postJson<WpDetail>("pipeline/approve-plan", { id, token });
        adoptDetail(queryClient, next);
        notify("规划已确认，进入概念图阶段");
      } else if (actionId === "generate-concept") {
        const next = await postJson<WpDetail>("pipeline/generate-concept", { id, token });
        adoptDetail(queryClient, next);
        notify("已启动概念图生成");
      } else if (actionId === "run-simulator") {
        const next = await postJson<WpDetail>("pipeline/run-check", { id, mode: "simulator", retry: true });
        adoptDetail(queryClient, next);
        notify("模拟器测试已执行");
      } else if (actionId === "run-device") {
        const next = await postJson<WpDetail>("pipeline/run-check", { id, mode: "device", retry: true });
        adoptDetail(queryClient, next);
        notify("真机测试已执行");
      } else if (actionId === "enhance-prompt") {
        const base = useChatStore.getState().draft.trim() || view.record.origin.idea || "";
        const expanded = `镜头：竖-screen 主视觉，前景/中景/远景三层分离；光影：${base}，顶部时钟区保持纯净留白；质感：细腻纸纹与柔和边缘光；运动：待机呼吸微动 → 触发反馈 60fps → 平滑收束；情绪：${view.record.attributes.mood || "安静治愈"}。请在此基础上继续深化。`;
        writeDraft(expanded, "enhance");
        notify("已扩写为可执行描述，回填输入区供复审");
        closePanels(true);
        return;
      } else if (actionId === "compact") {
        const next = await postJson<WpDetail>("pipeline/compact", { id, token });
        adoptDetail(queryClient, next);
        notify("已生成上下文压缩摘要（锚定当前 stage/version）");
      } else if (actionId.startsWith("reopen:")) {
        const stage = actionId.slice(7);
        const next = await postJson<WpDetail>("pipeline/reopen-stage", { id, token, stage, confirm_clear: true });
        adoptDetail(queryClient, next);
        notify(`已退回「${stage}」阶段，相应确认态已清除`);
      } else if (actionId === "use-as-reference") {
        notify("已将当前作品设为参考引用");
      } else {
        notify("动作已识别");
      }
    } catch (e: any) {
      notify(e.message);
    }
    closePanels(true);
  };

  // ---------- send state machine (§4–§7) ----------

  function patchTurn(localId: string, patch: Partial<LocalTurn>) {
    commitTurns(useChatStore.getState().localTurns.map((t) => (t.localId === localId ? { ...t, ...patch } : t)));
  }

  function removeTurn(localId: string) {
    commitTurns(useChatStore.getState().localTurns.filter((t) => t.localId !== localId));
  }

  function pumpQueue() {
    // Phase A (FINAL §3 R2-D3): bucket-scoped pump. The previous global
    // inflight check let any bucket's sending turn block every other
    // bucket; now each bucket (conversation) pumps independently.
    const list = useChatStore.getState().localTurns;
    const queued = list.filter((t) => t.status === "queued");
    for (const nextTurn of queued) {
      const bucket = bucketOf(nextTurn.convId);
      const inflight = list.some(
        (t) => bucketOf(t.convId) === bucket && (t.status === "sending" || t.status === "awaiting"),
      );
      if (!inflight) {
        void dispatchTurn(nextTurn.localId);
        break;
      }
    }
  }

  function scrollElCentered(el: HTMLElement | null) {
    const c = scrollRef.current;
    if (!c || !el) return;
    const cr = c.getBoundingClientRect();
    const r = el.getBoundingClientRect();
    const top = c.scrollTop + (r.top - cr.top) - Math.max(0, (c.clientHeight - r.height) / 2);
    scrollContainerTo(c, top);
  }

  // §5.4 guard: a late response for another conversation must not write
  // view/draft/card state into the current one.
  function stillCurrent(turn: LocalTurn): boolean {
    if (!turn.convId) return true;
    return convIdRef.current === turn.convId;
  }

  function rollbackCardAfterFailure(turn: LocalTurn, res?: GatewayPromptResult | null) {
    if (turn.answerPresent) {
      setActiveQuestion((q) =>
        q && q.question.question_id === turn.questionId ? { ...q, state: "active", answer: null } : q
      );
      return;
    }
    const dismissed = dismissedCardRef.current;
    if (!dismissed || res?.question_request) return;
    if (dismissed.bucket !== currentBucket()) return;
    setActiveQuestion((q) =>
      q && q.question.question_id === dismissed.qid && q.state === "dismissed" ? { ...q, state: "active" } : q
    );
  }

  async function settleTurn(turn: LocalTurn, res: GatewayPromptResult) {
    dispatchedIdsRef.current.delete(turn.localId);
    abortRef.current.delete(turn.localId);
    setStopWaitPending(false);
    const sans: any[] | null = Array.isArray((res as any).conversation?.messages) ? (res as any).conversation.messages : null;
    const userIdx = sans ? findServerUserIndex(sans, turn.text) : -1;
    const hasUser = userIdx >= 0;
    const assistantAfter = hasUser ? sans!.slice(userIdx + 1).find((m) => m?.role === "assistant") : undefined;
    const partial = !res.ok && hasUser && Boolean(res.reply || (res.tool_calls || []).length || assistantAfter);
    const current = stillCurrent(turn);
    const errMsg = String(res.error || "智能体调用失败。").slice(0, 300);

    if (!res.ok && !partial) {
      // F1: server rolled the user turn back — keep the bubble, never
      // auto-refill the composer (§7.4).
      patchTurn(turn.localId, { status: "failed", error: errMsg });
      if (current) {
        setSendError(errMsg);
        notify(errMsg);
        rollbackCardAfterFailure(turn, res);
      }
      pumpQueue();
      return;
    }

    // done / partial: consume the optimistic bubble, adopt server rows (§5.3).
    removeTurn(turn.localId);
    if (sans && current) {
      const cidNow = turn.convId || convIdRef.current;
      if (cidNow) {
        queryClient.setQueryData(queryKeys.conversation(cidNow), (prev: any) => ({ ...(prev || {}), id: cidNow, messages: sans }));
      }
      setConvMessages(sans);
    }
    const rowForTools = sans
      ? [...sans].reverse().find((m) => m?.role === "assistant")
      : undefined;
    if ((res.tool_calls || []).length) {
      if (partial && !sans) {
        setToolCallsByRow((p) => ({ ...p, [`partial-${turn.localId}`]: res.tool_calls || [] }));
      } else if (rowForTools?.id) {
        setToolCallsByRow((p) => ({ ...p, [rowForTools.id]: res.tool_calls || [] }));
      }
    }
    if (partial) {
      if (assistantAfter?.id) {
        setPartialErrors((p) => ({ ...p, [assistantAfter.id]: errMsg }));
      } else if (!sans) {
        setPartialSynthetic((prev) => [
          ...prev,
          {
            id: `partial-${turn.localId}`,
            role: "assistant",
            content: res.reply || "（本轮部分完成）",
            at: new Date().toISOString(),
            _partialError: errMsg,
            _synthetic: true,
          },
        ]);
      } else {
        setPartialErrors((p) => ({ ...p, [`partial-${turn.localId}`]: errMsg }));
        setPartialSynthetic((prev) => [
          ...prev,
          {
            id: `partial-${turn.localId}`,
            role: "assistant",
            content: res.reply || "（本轮部分完成）",
            at: new Date(turn.at).toISOString(),
            _partialError: errMsg,
            _synthetic: true,
          },
        ]);
      }
      if (current) {
        setSendError(errMsg);
        notify(`本轮部分完成：${errMsg}`);
      }
    }

    if (current) {
      // §5.4 guarded view adoption (never write another conversation's view).
      if (res.view) adoptDetail(queryClient, res.view);
      const newWid = res.created_work_ids?.[0] || res.touched_work_ids?.[res.touched_work_ids.length - 1];
      if (newWid) {
        changeActiveWid(newWid);
        rememberWork(newWid);
        await loadView(newWid).catch(() => {});
      }
      if (res.pending_interaction) await loadView(newWid || activeWidRef.current || "").catch(() => {});
      if (res.question_request) {
        setActiveQuestion({ question: res.question_request, state: "active" });
        // §10.3/M2: card locate only in the follow zone; off-bottom the new
        // card is announced (role=alert below) and counted, never scrolled.
        if (stickBottomRef.current) {
          window.setTimeout(() => {
            const el = scrollRef.current?.querySelector(`[data-question-card="${res.question_request!.question_id}"]`) as HTMLElement | null;
            scrollElCentered(el);
          }, 80);
        }
        // R3: off-bottom counting is owned solely by the lastRowId effect
        // below (exactly +1 per new tail row); no second increment here.
      } else if (partial && turn.answerPresent) {
        // F2 card answers stay answered (§7.5).
      }
      await queryClient.refetchQueries({ queryKey: queryKeys.pipelineList });
    }
    await queryClient.refetchQueries({ queryKey: queryKeys.conversations }).catch(() => {});
    pumpQueue();
  }

  function settleUnknown(turn: LocalTurn, message: string, note: string) {
    dispatchedIdsRef.current.delete(turn.localId);
    abortRef.current.delete(turn.localId);
    setStopWaitPending(false);
    patchTurn(turn.localId, { status: "unknown", error: message, unknownNote: note });
    if (stillCurrent(turn)) {
      setSendError(message);
      notify(message);
    }
    pumpQueue();
  }


  function settleStopped(turn: LocalTurn) {
    dispatchedIdsRef.current.delete(turn.localId);
    abortRef.current.delete(turn.localId);
    setStopWaitPending(false);
    // Freeze the local queue (§7.2): queued -> queued-paused, no auto-dispatch.
    commitTurns(
      useChatStore.getState().localTurns.map((t) =>
        t.localId === turn.localId
          ? { ...t, status: "stopped" as TurnStatus }
          : t.status === "queued"
            ? { ...t, status: "queued-paused" as TurnStatus }
            : t
      )
    );
    if (turn.answerPresent && stillCurrent(turn)) {
      setActiveQuestion((q) =>
        q && q.question.question_id === turn.questionId ? { ...q, state: "active", answer: null } : q
      );
    }
  }

  async function dispatchTurn(localId: string) {
    const turn0 = useChatStore.getState().localTurns.find((t) => t.localId === localId);
    if (!turn0) return;
    // Phase A (FINAL §5/A1): claim queued->sending synchronously, before
    // any await, via patchTurn. The previous flow dispatched a turn
    // already marked "sending" which this guard then rejected (fake send).
    // Also accept queued-paused here ONLY as an internal entry from
    // reconcile/manualDispatch, which flip it to queued first; a stray
    // queued-paused must still go through manualDispatch.
    if (turn0.status === "sending" || turn0.status === "awaiting") return;
    if (turn0.status !== "queued" && turn0.status !== "queued-paused") return;
    if (dispatchLockRef.current) return;
    if (dispatchedIdsRef.current.has(localId)) return;
    dispatchLockRef.current = true;
    dispatchedIdsRef.current.add(localId);
    const controller = new AbortController();
    abortRef.current.set(localId, controller);
    patchTurn(localId, { status: "sending", error: undefined });
    let turn = { ...turn0, status: "sending" as TurnStatus };

    // Resolve the conversation bucket first (§4.2 step 5/6).
    let cid = turn.convId || "";
    try {
      if (!cid) {
        cid = await ensureConversation();
        if (!cid) throw new Error("会话存储暂不可用，消息未发送。");
        // Migrate the pending draft bucket now (§10.2) in the same frame.
        try {
          const pendingDraft = localStorage.getItem(draftKeyFor(null));
          if (pendingDraft && !localStorage.getItem(draftKeyFor(cid))) {
            localStorage.setItem(draftKeyFor(cid), pendingDraft);
          }
          localStorage.removeItem(draftKeyFor(null));
        } catch {}
        patchTurn(localId, { convId: cid });
        // Move persisted outbox from pending to the real bucket.
        const pendingOutbox = readOutbox<LocalTurn>(outboxKeyFor(null));
        if (pendingOutbox.length) {
          const merged = [...readOutbox<LocalTurn>(outboxKeyFor(cid)), ...pendingOutbox.map((t) => ({ ...t, convId: cid }))];
          writeOutbox(outboxKeyFor(cid), merged);
          try {
            localStorage.removeItem(outboxKeyFor(null));
          } catch {}
          commitTurns(useChatStore.getState().localTurns.map((t) => (t.convId ? t : { ...t, convId: cid })));
        }
        turn = { ...turn, convId: cid };
      }
    } catch (e: any) {
      dispatchLockRef.current = false;
      const latest = useChatStore.getState().localTurns.find((t) => t.localId === localId) || turn;
      settleUnknown(latest, e?.message || "发送失败。", "会话未建立，发送结果未确认");
      return;
    }
    dispatchLockRef.current = false;

    let res: GatewayPromptResult;
    try {
      res = await studioPost<GatewayPromptResult>(
        "agent_gateway/prompt",
        {
          conversation_id: cid,
          workspace_id: workspaceRef.current?.workspace_id || "",
          // Phase A (FINAL §5/A5): send the stable client key so the
          // gateway can dedupe a lost-response retry (same key+text =
          // one server turn; different key = a new turn even for same text).
          client_request_id: turn.clientRequestId || turn.localId,
          message: turn.text,
          work_id: turn.workId || activeWidRef.current,
          current_work_id: turn.workId || activeWidRef.current,
          skillRefs: turn.answerPresent ? [] : turn.skillRefs,
          attachments: turn.answerPresent ? [] : turn.attachments,
        },
        { signal: controller.signal }
      );
    } catch (e: any) {
      const latest = useChatStore.getState().localTurns.find((t) => t.localId === localId) || turn;
      if (e?.name === "AbortError") {
        settleStopped(latest);
      } else {
        settleUnknown(latest, e?.message || "网络中断，发送结果未确认。", "网络中断，发送结果未确认");
      }
      return;
    }
    const latest = useChatStore.getState().localTurns.find((t) => t.localId === localId) || turn;
    await settleTurn({ ...latest, convId: cid }, res);
  }

  /** §4.2 snapshot+insert+clear. Returns the inserted turn. */
  function insertTurn(input: {
    text: string;
    skillRefs?: string[];
    attachments?: any[];
    answerPresent?: boolean;
    questionId?: string;
    fromServerQueue?: boolean;
    at?: number;
  }): LocalTurn {
    const bucket = currentBucket();
    const inBucket = useChatStore.getState().localTurns.filter((t) => bucketOf(t.convId) === bucket);
    const inflight = inBucket.some((t) => t.status === "sending" || t.status === "awaiting");
    const localId = newLocalId();
    const turn: LocalTurn = {
      localId,
      clientRequestId: localId,
      text: input.text,
      skillRefs: input.skillRefs ? [...input.skillRefs] : [],
      attachments: input.attachments ? [...input.attachments] : [],
      convId: convIdRef.current || null,
      workId: activeWidRef.current || wid || "",
      at: input.at ?? Date.now(),
      // Phase A (FINAL §5/A1): always insert as queued. The old
      // "sending when idle" fast-path made afterOptimisticInsert dispatch
      // a turn that dispatchTurn then rejected as already-sending
      // (the first-message fake-send bug).
      status: "queued",
      answerPresent: input.answerPresent,
      questionId: input.questionId,
      fromServerQueue: input.fromServerQueue,
    };
    commitTurns([...useChatStore.getState().localTurns, turn]);
    return turn;
  }

  function clearComposerAfterSnapshot() {
    writeDraft("", "typing");
    setSkillRefs([]);
    setAttachments([]);
    histRef.current = { key: currentBucket(), idx: -1, active: false };
    setHistIdx(-1);
    setWeakHint("");
    setUrlUndo(null);
  }

  function afterOptimisticInsert(turn: LocalTurn) {
    // Self-send always sticks to bottom (§10.3).
    stickBottomRef.current = true;
    setStickBottom(true);
    setUnreadBelow(0);
    // Phase A (FINAL §5/A1): single dispatch entry. insertTurn now always
    // lands as queued; pumpQueue synchronously claims it. Never call
    // dispatchTurn directly from here (it would bypass the queue claim).
    void turn;
    pumpQueue();
  }

  function submitComposer() {
    const text = useChatStore.getState().draft.trim();
    if (!text) {
      if (skillRefs.length || attachments.length) setWeakHint("写点文字再发送（附件将随这条消息一起发）");
      return;
    }
    if (panelOpen) {
      panelEnter();
      return;
    }
    const bucket = currentBucket();
    if (useChatStore.getState().localTurns.filter((t) => bucketOf(t.convId) === bucket && ["queued", "queued-paused"].includes(t.status)).length >= 20) {
      setWeakHint("排队过多（20 条），先等当前轮完成或撤回");
      return;
    }
    // §7.5/§8.3: a composer send dismisses the active question card at
    // optimistic up-screen time (earlier than the old gateway-call point).
    const aq = activeQuestionRef.current;
    if (aq?.state === "active") {
      dismissedCardRef.current = { qid: aq.question.question_id, bucket };
      setSkipFlash(true);
      window.setTimeout(() => setSkipFlash(false), 1200);
      setActiveQuestion({ ...aq, state: "dismissed" });
    }
    const turn = insertTurn({ text, skillRefs, attachments });
    clearComposerAfterSnapshot();
    afterOptimisticInsert(turn);
  }

  const submitQuestionAnswer = useCallback(
    (answer: QuestionAnswer) => {
      const current = activeQuestionRef.current;
      if (!current || current.state !== "active") return;
      const q = current.question;
      if (qSubmitRef.current === null && useChatStore.getState().localTurns.some((t) => t.questionId === q.question_id && ["sending", "awaiting", "queued"].includes(t.status))) return;
      const labels = (answer.optionIds || [])
        .map((id) => q.options.find((o) => o.id === id)?.label)
        .filter(Boolean) as string[];
      const custom = (answer.customText || "").trim();
      let text = "";
      if (q.allow_multiple) {
        if (labels.length) text = `选择：${labels.join("、")}`;
        if (custom) text = text ? `${text}；补充：${custom}` : custom;
      } else {
        text = custom || (labels[0] ? `选择：${labels[0]}` : "");
      }
      if (!text) return;
      const already = useChatStore.getState().localTurns.some(
        (t) => t.questionId === q.question_id && ["sending", "awaiting", "queued"].includes(t.status)
      );
      if (already) return;
      // Card answers ride the same pipeline but never read/write the draft.
      setActiveQuestion({ ...current, state: "answered", answer });
      const turn = insertTurn({ text, skillRefs: [], attachments: [], answerPresent: true, questionId: q.question_id });
      afterOptimisticInsert(turn);
    },
    // insertTurn/afterOptimisticInsert are stable-enough closures over refs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    []
  );

  /** §6.2/§7.1 [编辑]/[撤回]: restore snapshot into composer, remove bubble. */
  function editTurn(turn: LocalTurn, hint: string) {
    removeTurn(turn.localId);
    dispatchedIdsRef.current.delete(turn.localId);
    abortRef.current.delete(turn.localId);
    const cur = useChatStore.getState().draft;
    writeDraft(cur ? `${cur}\n${turn.text}` : turn.text, "restore-queue");
    setAttachments((prev) => {
      const seen = new Set(prev.map((a) => `${a.name}|${a.kind}`));
      return [...prev, ...turn.attachments.filter((a) => !seen.has(`${a.name}|${a.kind}`))];
    });
    setSkillRefs((prev) => [...prev, ...turn.skillRefs.filter((s) => !prev.includes(s))]);
    setWeakHint(hint);
    focusComposerEnd();
    pumpQueue();
  }

  /** §5.5 reconcile-before-retry: GET first, resend only if absent server-side. */
  async function reconcileTurn(turn: LocalTurn) {
    if (turn.status === "sending" || turn.status === "awaiting") return;
    const cid = turn.convId || (await ensureConversation());
    if (!cid) {
      setWeakHint("无法确认发送结果：会话尚未建立，请稍后再试");
      return;
    }
    // Re-read the live copy (the click may carry a stale snapshot), and
    // never stomp a concurrent bucket change.
    const live = useChatStore.getState().localTurns.find((t) => t.localId === turn.localId);
    if (!live || (live.status !== "failed" && live.status !== "unknown" && live.status !== "stopped")) return;
    patchTurn(turn.localId, { status: "sending", error: undefined });
    const seq = ++convSeqRef.current;
    let messages: any[] = [];
    try {
      const conv = await studioGet<any>(`pipeline/conversation?id=${encodeURIComponent(cid)}`);
      if (seq !== convSeqRef.current) return;
      messages = Array.isArray(conv?.messages) ? conv.messages : [];
    } catch (e: any) {
      patchTurn(turn.localId, { status: turn.status === "failed" ? "failed" : "unknown", error: e?.message || "对账请求失败。" });
      if (stillCurrent(turn)) setWeakHint("对账请求失败，请检查网络后重试");
      pumpQueue();
      return;
    }
    if (!stillCurrent(turn)) return;
    // Imperative reconcile read only (plan §4.1:280-284): intentionally NOT
    // written to the ['conversation'] cache — the derived effect must not
    // also fire for this snapshot read. convSeqRef above stays the sole
    // late-response guard for this path.
    setConvMessages(messages);
    const idx = findServerUserIndex(messages, live.text);
    if (idx >= 0) {
      // Already persisted server-side: adopt, never resend (§5.5).
      removeTurn(turn.localId);
      dispatchedIdsRef.current.delete(turn.localId);
      const after = messages.slice(idx + 1).find((m) => m?.role === "assistant");
      if (after?.id) {
        setPartialErrors((p) => {
          const next = { ...p };
          delete next[after.id];
          return next;
        });
      }
      pumpQueue();
      return;
    }
    // Confirmed absent: resend the same snapshot (§7.4 F1 same path).
    // Phase A (FINAL §5/A1): go through queued + dispatchTurn claim;
    // dispatchedIdsRef was cleared on failure so the claim can proceed.
    patchTurn(turn.localId, { status: "queued" });
    await dispatchTurn(turn.localId);
  }

  function manualDispatch(turn: LocalTurn) {
    const live = useChatStore.getState().localTurns.find((t) => t.localId === turn.localId);
    if (!live || live.status !== "queued-paused") return;
    const bucket = bucketOf(live.convId);
    const inflight = useChatStore.getState().localTurns.some(
      (t) => bucketOf(t.convId) === bucket && (t.status === "sending" || t.status === "awaiting")
    );
    if (inflight) {
      setWeakHint("等当前轮完成后再发送这一条");
      return;
    }
    patchTurn(live.localId, { status: "queued" });
    void dispatchTurn(live.localId);
  }

  /** §7.2 stop-waiting: abort the local gateway wait only (no server claim). */
  function stopWaiting() {
    const turn = useChatStore.getState().localTurns.find((t) => t.status === "sending" || t.status === "awaiting");
    if (!turn) return;
    setStopWaitPending(true);
    setStopErr("");
    abortRef.current.get(turn.localId)?.abort();
  }

  /** §7.2/§7.3 stop-task: snapshot server queue first, restore as bubbles. */
  async function stopTask() {
    if (!view || stoppingTask) return;
    const snapshot = [...(view.record.pending_queue || [])];
    setStoppingTask(true);
    setStopErr("");
    try {
      const next = await postJson<WpDetail>("pipeline/cancel-turn", { id: view.id });
      adoptDetail(queryClient, next);
      setStopTaskConfirm(false);
      if (snapshot.length) {
        const restored: LocalTurn[] = snapshot.map((q, i) => ({
          localId: newLocalId(),
          clientRequestId: "",
          text: q.message,
          skillRefs: q.skill_refs ? [...q.skill_refs] : [],
          attachments: q.attachments ? [...q.attachments] : [],
          convId: convIdRef.current || null,
          workId: view.id,
          at: Date.now() + i,
          status: "queued-paused" as TurnStatus,
          fromServerQueue: true,
        }));
        restored.forEach((r) => {
          r.clientRequestId = r.localId;
        });
        commitTurns([...useChatStore.getState().localTurns, ...restored]);
        setWeakHint(`服务端队列已退回为下方 ${restored.length} 条本机气泡，可逐条发送/编辑/撤回`);
      } else {
        setWeakHint("已停止任务；保留的产物见时间线（已确认部分不受影响）");
      }
    } catch (e: any) {
      setStopErr(e?.message || "停止任务失败，请重试。");
      setSendError(e?.message || "停止任务失败，请重试。");
    } finally {
      setStoppingTask(false);
    }
  }

  // ---------- input surfaces (§8–§9) ----------

  const filteredWorks = useMemo(() => {
    let list = works.filter((w) => includeArchived || w.stage !== "archived");
    const q = atQuery.trim().toLowerCase();
    if (q) list = list.filter((w) => `${w.title} ${w.subtitle} ${w.id}`.toLowerCase().includes(q));
    const recent = recentWorks.filter((id) => list.some((w) => w.id === id));
    const rest = list.filter((w) => !recent.includes(w.id));
    const byRecent = recent.map((id) => list.find((w) => w.id === id)!).filter(Boolean);
    return [...byRecent, ...rest];
  }, [works, atQuery, includeArchived, recentWorks]);

  const slashSkills = useMemo(
    () => skills.filter((s: any) => !slashQuery || `${s.name} ${s.id}`.toLowerCase().includes(slashQuery.toLowerCase())).slice(0, 6),
    [skills, slashQuery]
  );
  const slashActions = useMemo(
    () =>
      [
        { id: "approve-plan", label: "确认规划" },
        { id: "generate-concept", label: "生成概念图" },
        { id: "run-simulator", label: "跑模拟器测试" },
        { id: "run-device", label: "跑真机测试" },
        { id: "enhance-prompt", label: "增强提示词" },
        { id: "compact", label: "压缩上下文" },
        { id: "reopen:planning", label: "退回规划" },
        { id: "reopen:concept", label: "退回概念图" },
        { id: "use-as-reference", label: "用作当前参考" },
      ].filter((a) => !slashQuery || a.label.includes(slashQuery)),
    [slashQuery]
  );
  const slashCount = slashSkills.length + slashActions.length;

  useEffect(() => { setAtHi(0); }, [atQuery, atOpen]);
  useEffect(() => { setSlashHi(0); }, [slashQuery, slashOpen]);

  function chooseAt(index: number) {
    const w = filteredWorks[index];
    if (!w) {
      setWeakHint("先在列表里选一项");
      return;
    }
    insertWorkRef(w, "continue");
  }

  function chooseSlash(index: number) {
    if (index < slashSkills.length) {
      const s = slashSkills[index];
      if (s && !skillRefs.includes(s.id)) setSkillRefs((p) => [...p, s.id]);
      closePanels(true);
      if (s) notify(`技能「${s.name}」将在下一条消息生效`);
      return;
    }
    const a = slashActions[index - slashSkills.length];
    if (!a) {
      setWeakHint(slashCount === 0 ? "没有匹配项，按 Esc 关闭" : "先在列表里选一项");
      return;
    }
    void runSlashAction(a.id);
  }

  /** §8.3/K2: while a panel is open, Enter belongs to the panel, never the body. */
  function panelEnter() {
    if (atOpen) chooseAt(atHi);
    else if (slashOpen) chooseSlash(slashHi);
  }

  function panelArrow(dir: 1 | -1) {
    if (atOpen) {
      const n = filteredWorks.length;
      if (n) setAtHi((i) => (i + dir + n) % n);
    } else if (slashOpen) {
      const n = slashCount;
      if (n) setSlashHi((i) => (i + dir + n) % n);
    }
  }

  const onPaste = async (e: React.ClipboardEvent) => {
    const text = e.clipboardData.getData("text");
    if (text && text.length > 2000) {
      e.preventDefault();
      // §9.3: over-long pastes always become attachments (no hard reject).
      setAttachments((p) => [...p, { name: `paste-${Date.now()}.txt`, kind: "text", content: text }]);
      setWeakHint("长文本已作为附件");
      return;
    }
    const url = text.match(/https?:\/\/[^\s<>"，。]+/)?.[0];
    if (url && view?.id) {
      try {
        const beforeLen = (view.record.plan.references || []).length;
        const next = await postJson<WpDetail>("pipeline/add-reference", { id: view.id, token: view.token, url });
        adoptDetail(queryClient, next);
        const refs = next.record.plan.references || [];
        let idx = refs.findIndex((r, i) => i >= beforeLen);
        if (idx < 0) idx = refs.length - 1;
        if (idx >= 0) setUrlUndo({ index: idx, url });
      } catch (err: any) {
        notify(err.message);
      }
    }
    const files = Array.from(e.clipboardData.files || []);
    if (files.length) {
      e.preventDefault();
      const take = files.slice(0, 3);
      for (const file of take) {
        try {
          const att = await encodeChatAttachment(file);
          setAttachments((p) => [...p, att]);
        } catch (err: any) {
          notify(err.message);
        }
      }
      if (files.length > 3) setWeakHint("已取前 3 个，其余请分次添加");
    }
  };

  const onDropFiles = async (files: FileList | null) => {
    if (!files?.length) return;
    const all = Array.from(files);
    for (const f of all.slice(0, 3)) {
      try {
        const att = await encodeChatAttachment(f);
        setAttachments((p) => [...p, att]);
      } catch (e: any) {
        notify(e.message);
      }
    }
    if (all.length > 3) setWeakHint("已取前 3 个，其余请分次添加");
    else setWeakHint("附件已加入附件架");
  };

  // §10.1/§10.3/§10.4: container-bound scrolling keyed on row identity.
  const beginAnimLock = () => {
    animLockRef.current = true;
    window.clearTimeout(animTimerRef.current);
    animTimerRef.current = window.setTimeout(() => {
      animLockRef.current = false;
    }, 600);
  };

  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    if (animLockRef.current) return;
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    if (nearBottom !== stickBottomRef.current) {
      stickBottomRef.current = nearBottom;
      setStickBottom(nearBottom);
      if (nearBottom) setUnreadBelow(0);
    }
  };

  const stickToBottomNow = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    beginAnimLock();
    scrollContainerTo(el, el.scrollHeight, { mode: "bottom" });
  }, []);

  // ---------- merged timeline (§5.3) ----------

  const renderRows = useMemo(() => {
    type Row = any;
    const serverRows: Row[] = [];
    const seen = new Map<string, number>();
    const pushServer = (m: Row) => {
      if (m._synthetic && serverRows.some((r) => r.role === "assistant" && String(r.content) === String(m.content))) return;
      const key = m.id ? `id:${m.id}` : `rc:${m.role}|${m.content || ""}|${m.at || ""}`;
      const existing = seen.get(key);
      if (existing !== undefined) {
        // §5.3: id-less duplicates keep the last row (counted, not silent in code).
        if (key.startsWith("rc:")) serverRows[existing] = m;
        return;
      }
      seen.set(key, serverRows.length);
      serverRows.push(m);
    };
    if (view) {
      for (const th of view.record.threads || []) {
        if (th.archived) continue;
        for (const m of th.messages || []) pushServer({ ...m, thread: th });
      }
    }
    for (const m of convMessages) {
      pushServer({ ...m, status: m.status || "done", steps: m.steps || [], thread: m.thread || null });
    }
    for (const m of partialSynthetic) pushServer(m);
    const atNum = (r: Row) => {
      const n = typeof r.at === "number" ? r.at : Date.parse(String(r.at || ""));
      return Number.isNaN(n) ? 0 : n;
    };
    serverRows.sort((a, b) => atNum(a) - atNum(b));
    const locals: Row[] = [];
    for (const t of localTurns) {
      locals.push({
        _kind: "local",
        _rowId: t.localId,
        id: t.localId,
        role: "user",
        content: t.text,
        skill_refs: t.skillRefs,
        attachments: t.attachments,
        at: t.at,
        _turn: t,
      });
      if (t.status === "sending" || t.status === "awaiting") {
        locals.push({ _kind: "placeholder", _rowId: `ph-${t.localId}`, id: `ph-${t.localId}`, role: "assistant", at: t.at + 1, _turn: t });
      }
    }
    const combined = [...serverRows.map((r, i) => ({ r, k: 0, seq: i })), ...locals.map((r, i) => ({ r, k: atNum(r) > 0 ? 1 : 2, seq: i }))];
    combined.sort((a, b) => {
      const na = a.r._kind ? atNum(a.r) : atNum(a.r);
      const nb = b.r._kind ? atNum(b.r) : atNum(b.r);
      if (na !== nb) return na - nb;
      return a.seq - b.seq;
    });
    return combined.map((c) => c.r);
  }, [view, convMessages, partialSynthetic, localTurns]);

  const lastRowId = renderRows.length ? String(renderRows[renderRows.length - 1]._rowId || renderRows[renderRows.length - 1].id || "") : "";
  const userRows = renderRows.filter((m) => m.role === "user");

  useEffect(() => {
    if (!lastRowId) return;
    const prev = prevLastRowRef.current;
    prevLastRowRef.current = lastRowId;
    if (!prev) return;
    if (stickBottomRef.current) {
      stickToBottomNow();
    } else {
      setUnreadBelow((n) => n + 1);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lastRowId]);

  const jumpToTurn = (rowId: string) => {
    const el = scrollRef.current?.querySelector(`#turn-${CSS.escape(rowId)}`) as HTMLElement | null;
    scrollElCentered(el);
  };

  // §9.5 history recall: enter only from an empty draft; typing exits.
  // I-5: only server rows recallable; local non-terminal bubbles excluded.
  const historyItems = useMemo(
    () =>
      (convMessages || [])
        .filter((m: any) => m?.role === "user" && String(m.content || "").trim())
        .map((m: any) => String(m.content)),
    [convMessages]
  );
  const historyRecall = (dir: 1 | -1): boolean => {
    const key = currentBucket();
    if (histRef.current.key !== key) histRef.current = { key, idx: -1, active: false };
    const items = historyItems;
    if (!items.length) return false;
    if (histRef.current.active) {
      if (dir === -1) {
        if (histRef.current.idx > 0) {
          histRef.current.idx -= 1;
          setHistIdx(histRef.current.idx);
          writeDraft(items[histRef.current.idx], "history");
        }
        return true;
      }
      if (histRef.current.idx < items.length - 1) {
        histRef.current.idx += 1;
        setHistIdx(histRef.current.idx);
        writeDraft(items[histRef.current.idx], "history");
      } else {
        histRef.current = { key, idx: -1, active: false };
        setHistIdx(-1);
        writeDraft("", "history");
      }
      return true;
    }
    if (useChatStore.getState().draft !== "") return false;
    const idx = dir === -1 ? items.length - 1 : 0;
    histRef.current = { key, idx, active: true };
    setHistIdx(idx);
    writeDraft(items[idx], "history");
    return true;
  };

  const firstPending = view?.pending_interactions?.[0];
  const pendingCount = view?.pending_interactions?.length || 0;
  const showConfirm = firstPending && confirmCollapsed !== firstPending.interactionId;
  const usage = view?.context_usage;
  const isBusy = Boolean(view && (view.thread_running || renderRows.some((m) => m.status === "running")));
  // S-3/M4 presentation priority (single main state at a time):
  // 等待确认 > 错误/未知 > 生成占位 > 排队 > 空闲. In practice cards only
  // arrive on terminal turns and errors stay in their bubbles, so the
  // placeholder never competes with an active card/error line.
  const inflightTurn = localTurns.find((t) => t.status === "sending" || t.status === "awaiting");
  const cardAnswerInflight = Boolean(
    activeQuestion && localTurns.some((t) => t.questionId === activeQuestion.question.question_id && ["sending", "awaiting", "queued"].includes(t.status))
  );
  // Phase A (FINAL §5/A1): heroOnly hides the sidebar when there are no
  // works, but an existing exploration conversation must stay reachable.
  const heroOnly = worksQuery.isSuccess && works.length === 0 && !view && !wid && conversations.length === 0 && !convId;

  // §8.1 anchor: a fresh pending interaction announces itself in the timeline.
  useEffect(() => {
    if (firstPending && firstPending.interactionId !== anchorId) setAnchorId(firstPending.interactionId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [firstPending?.interactionId]);

  const attLabel = (a: any) => `${a.name}${a.kind === "image" && !a.url ? "（未上传）" : ""}`;

  function elapsedLabel(turn: LocalTurn): string {
    const secs = Math.max(0, Math.floor((nowTick - turn.at) / 1000));
    if (placeholderSteps && inflightTurn?.localId === turn.localId) {
      return `正在执行（第 ${placeholderSteps.n} 步）：${placeholderSteps.text}`;
    }
    if (secs < 10) return "正在思考…";
    if (secs <= 60) return `正在思考…（已等待 ${secs}s）`;
    if (secs <= 180) return `仍在处理…（已等待 ${secs}s，复杂任务可能需要一两分钟）`;
    return `仍在处理…（已等待 ${secs}s，等待异常长，可点停止等待后刷新核对）`;
  }

  function renderLocalTurn(turn: LocalTurn) {
    const queueSiblings = localTurns.filter((t) => ["queued", "queued-paused"].includes(t.status));
    const queueIdx = queueSiblings.findIndex((t) => t.localId === turn.localId) + 1;
    const statusLabel =
      turn.status === "sending" || turn.status === "awaiting"
        ? "发送中…"
        : turn.status === "queued"
          ? `排队中 · 第 ${queueIdx} 条（本机）`
          : turn.status === "queued-paused"
            ? `${turn.fromServerQueue ? "服务端队列退回 · " : ""}已暂停 · 第 ${queueIdx} 条`
            : turn.status === "failed"
              ? "发送失败"
              : turn.status === "unknown"
                ? "发送结果未确认"
                : turn.status === "stopped"
                  ? "已停止等待"
                  : "";
    const borderCls =
      turn.status === "failed"
        ? "border-destructive/60 bg-destructive/5 text-destructive-foreground [&_p]:text-destructive"
        : turn.status === "unknown"
          ? "border-dashed border-amber-500/70"
          : turn.status === "sending" || turn.status === "awaiting" || turn.status === "queued" || turn.status === "queued-paused"
            ? "opacity-80"
            : "";
    return (
      <div key={turn.localId} id={`turn-${turn.localId}`} data-local-id={turn.localId} className="flex justify-end">
        <div className={cn("max-w-[86%] rounded-2xl rounded-br-sm border bg-primary px-3.5 py-2.5 text-xs leading-relaxed text-primary-foreground shadow-sm", turn.status === "failed" && "bg-card text-foreground", borderCls)}>
          {turn.skillRefs?.length ? (
            <div className="mb-1 flex flex-wrap gap-1">
              {turn.skillRefs.map((s) => (
                <Badge key={s} variant="secondary" className="text-[10px]">{s}</Badge>
              ))}
            </div>
          ) : null}
          <p className="whitespace-pre-wrap">{turn.text}</p>
          {turn.attachments?.length ? (
            <div className="mt-1 flex flex-wrap gap-1">
              {turn.attachments.map((a: any, i: number) => (
                <span key={i} className="rounded bg-primary-foreground/20 px-1.5 py-0.5 text-[10px]">📎 {attLabel(a)}</span>
              ))}
            </div>
          ) : null}
          {statusLabel ? <p className="mt-1 text-right text-[10px] opacity-80">{statusLabel}</p> : null}
          {turn.status === "failed" && turn.error ? (
            <p role="alert" className="mt-1.5 rounded border border-destructive/40 bg-destructive/5 px-2 py-1 text-[11px] text-destructive">
              发送失败：{turn.error}
            </p>
          ) : null}
          {turn.status === "unknown" ? (
            <p role="alert" className="mt-1.5 text-[11px] text-amber-700 dark:text-amber-300">
              {turn.unknownNote || "发送结果未确认"}{turn.error ? `：${turn.error}` : ""}
            </p>
          ) : null}
          {turn.status === "stopped" ? (
            <p className="mt-1.5 text-[11px] opacity-80">本地已停止等待，服务端可能仍在生成，刷新后以时间线为准对账。</p>
          ) : null}
          {turn.status === "queued-paused" ? (
            <p className="mt-1 text-[10px] opacity-80">点击发送逐条发出、编辑改写或撤回{turn.fromServerQueue ? "（服务端未提供附件/技能信息时气泡会标注）" : ""}。</p>
          ) : null}
          <div className="mt-1.5 flex flex-wrap justify-end gap-1.5">
            {turn.status === "failed" ? (
              <>
                <Button type="button" size="xs" variant="outline" className="min-h-9" onClick={() => void reconcileTurn(turn)}>重试</Button>
                <Button type="button" size="xs" variant="outline" className="min-h-9" onClick={() => editTurn(turn, "已把失败的这条放回输入框，可修改后发送")}>编辑</Button>
              </>
            ) : null}
            {turn.status === "unknown" || turn.status === "stopped" ? (
              <>
                <Button type="button" size="xs" variant="outline" className="min-h-9" onClick={() => void reconcileTurn(turn)}>对账重试</Button>
                <Button type="button" size="xs" variant="outline" className="min-h-9" onClick={() => editTurn(turn, "已把这条放回输入框；未确认前编辑重发可能与服务端已有轮并存")}>编辑</Button>
              </>
            ) : null}
            {turn.status === "queued-paused" ? (
              <Button type="button" size="xs" className="min-h-9" onClick={() => manualDispatch(turn)}>发送</Button>
            ) : null}
            {turn.status === "queued" || turn.status === "queued-paused" ? (
              <>
                <Button type="button" size="xs" variant="outline" className="min-h-9" onClick={() => editTurn(turn, "已退回输入框")}>编辑</Button>
                <Button type="button" size="xs" variant="ghost" className="min-h-9" onClick={() => editTurn(turn, "已退回输入框")}>撤回</Button>
              </>
            ) : null}
          </div>
          <span className="mt-1 block text-right text-[10px] opacity-70">{shortTime(new Date(turn.at).toISOString())}</span>
        </div>
      </div>
    );
  }

  function renderPlaceholder(turn: LocalTurn) {
    return (
      <div key={`ph-${turn.localId}`} className="flex justify-start" data-placeholder={turn.localId}>
        <div className="w-full rounded-2xl rounded-tl-sm border bg-card p-3.5 shadow-sm" role="status">
          <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <Loader2 className="h-3.5 w-3.5 animate-spin motion-reduce:animate-none" />
            <span>{elapsedLabel(turn)}</span>
          </p>
        </div>
      </div>
    );
  }

  function renderToolSummary(rowId: string) {
    const tcs = toolCallsByRow[rowId];
    if (!tcs?.length) return null;
    const names = [...new Set(tcs.map((c) => String(c?.name || "工具")))];
    return (
      <details className="mt-2 rounded-lg border bg-muted/40 px-2.5 py-1.5 text-[11px] text-muted-foreground">
        <summary className="cursor-pointer font-medium">
          本轮调用：{names.join("、")}（{tcs.length} 次）
        </summary>
        <ul className="mt-1.5 space-y-0.5 border-t pt-1.5">
          {tcs.map((c, i) => {
            const args = c?.args && typeof c.args === "object" ? Object.entries(c.args).map(([k, v]) => `${k}: ${String(v).slice(0, 40)}`).join(", ").slice(0, 120) : "";
            return (
              <li key={i} className="break-words">
                {String(c?.name || "工具")}{c?.ok === false ? "（失败）" : ""}{args ? ` — ${args}` : ""}
              </li>
            );
          })}
        </ul>
      </details>
    );
  }

  const updateQueueEdit = (id: string, val: string) => {
    setQueueEdit((p) => ({ ...p, [id]: val }));
    const prev = qeditTimersRef.current.get(id);
    if (prev) window.clearTimeout(prev);
    qeditTimersRef.current.set(
      id,
      window.setTimeout(() => {
        try {
          localStorage.setItem(qeditKeyFor(id), val);
        } catch {}
      }, 300)
    );
  };

  const queueEditValue = (q: any): string => {
    if (queueEdit[q.id] !== undefined) return queueEdit[q.id];
    try {
      const saved = localStorage.getItem(qeditKeyFor(q.id));
      if (saved !== null) return saved;
    } catch {}
    return q.message;
  };

  const queueEditDirty = (q: any): boolean => {
    try {
      const saved = localStorage.getItem(qeditKeyFor(q.id));
      return saved !== null && saved !== q.message;
    } catch {
      return false;
    }
  };

  const clearQueueEdit = (id: string) => {
    const t = qeditTimersRef.current.get(id);
    if (t) window.clearTimeout(t);
    qeditTimersRef.current.delete(id);
    try {
      localStorage.removeItem(qeditKeyFor(id));
    } catch {}
    setQueueEdit((p) => {
      const next = { ...p };
      delete next[id];
      return next;
    });
  };

  function switchConversation(c: ConversationSummary) {
    setActiveQuestion(null);
    dismissedCardRef.current = null;
    setConvId(c.id);
    convIdRef.current = c.id;
    setSendError("");
    histRef.current = { key: c.id, idx: -1, active: false };
    setHistIdx(-1);
    setAttachments([]);
    setSkillRefs([]);
    writeDraft(readDraftKey(c.id), "typing");
    restoreOutboxFor(c.id);
    const pointer = c.current_work_id || c.active_work_id;
    if (pointer) {
      changeActiveWid(pointer);
      loadView(pointer);
    } else {
      changeActiveWid("");
    }
    void fetchConversation(queryClient, c.id).catch(() => {});
  }

  function newConversation() {
    setActiveQuestion(null);
    dismissedCardRef.current = null;
    setConvId("");
    convIdRef.current = "";
    setConvMessages([]);
    setSendError("");
    histRef.current = { key: "pending", idx: -1, active: false };
    setHistIdx(-1);
    setAttachments([]);
    setSkillRefs([]);
    changeActiveWid("");
    setShowPreview(false);
    writeDraft("", "typing");
    // Keep pending-bucket outbox bubbles (§10.2: new conversation must not
    // silently drop unconfirmed sends); an explicit New clears the draft key.
    notify("已新建本地草稿对话；发送首条消息后正式建档");
  }

  const onComposerKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    // §8.4 IME guard first, on every input surface.
    if (isImeComposing(e) || composingRef.current) return;
    if (e.key === "Escape" && panelOpen) {
      e.preventDefault();
      closePanels(true);
      return;
    }
    if (e.key === "Enter" && !e.shiftKey && panelOpen) {
      e.preventDefault();
      panelEnter();
      return;
    }
    if (panelOpen && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
      e.preventDefault();
      panelArrow(e.key === "ArrowUp" ? -1 : 1);
      return;
    }
    if (e.key === "ArrowUp" || e.key === "ArrowDown") {
      if (historyRecall(e.key === "ArrowUp" ? -1 : 1)) e.preventDefault();
      return;
    }
    if (e.key === "Enter" && !e.shiftKey) {
      if (isCoarsePointer()) return; // coarse: newline, send via button (§9.2)
      e.preventDefault();
      const aq = activeQuestionRef.current;
      // §8.3: empty draft + active question card => answer the card.
      if (aq?.state === "active" && !useChatStore.getState().draft.trim() && !skillRefs.length && !attachments.length) {
        qSubmitRef.current?.();
        return;
      }
      submitComposer();
    }
  };

  const panelSearchKey = (which: "at" | "slash") => (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (isImeComposing(e) || composingRef.current) return;
    if (e.key === "Escape") {
      e.preventDefault();
      closePanels(true);
    } else if (e.key === "ArrowUp" || e.key === "ArrowDown") {
      e.preventDefault();
      panelArrow(e.key === "ArrowUp" ? -1 : 1);
    } else if (e.key === "Enter" || e.key === "Tab") {
      // §9.1/M6: panel Tab == Enter (insert highlighted, refocus composer) —
      // unlike card Tab which travels naturally (§8.2-3). Never sends body.
      e.preventDefault();
      if (which === "at") chooseAt(atHi);
      else chooseSlash(slashHi);
    }
  };

  return (
    <div className="flex h-[calc(100dvh-7rem)] min-h-0 flex-col gap-3 lg:flex-row">
      {!heroOnly ? (
        <aside className="w-full shrink-0 overflow-y-auto lg:w-64 lg:self-stretch">
          {workspace ? (
            <Card className="mb-3 p-3" data-workspace-tree>
              <p className="text-xs font-semibold">工作区 · {workspace.label}</p>
              <p className="mt-0.5 truncate font-mono text-[10px] text-muted-foreground" title={workspace.workspace_id}>
                {workspace.workspace_id}
              </p>
              <div className="mt-2 space-y-1 text-xs text-muted-foreground">
                <p>├ 对话（{conversations.filter((c) => !c.archived).length}）</p>
                <p>├ 在研作品（{works.filter((w) => w.stage !== "archived").length}）</p>
                <p>└ 成品（{works.filter((w) => w.stage === "archived").length}）</p>
              </div>
            </Card>
          ) : null}
          <Card className="p-3">
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-semibold">对话列表</h2>
              <Button type="button" size="xs" variant="outline" onClick={newConversation}>
                <Plus className="h-3 w-3" /> 新建
              </Button>
            </div>
            <div className="mt-2 space-y-1">
              {conversations.length === 0 ? (
                <p className="text-xs text-muted-foreground">暂无已保存对话</p>
              ) : (
                conversations.map((c) => (
                  <div key={c.id} className={cn("rounded-lg border px-2.5 py-2 text-xs", convId === c.id && "border-primary bg-primary/5")}>
                    <button
                      type="button"
                      className="flex w-full items-center gap-1.5 text-left font-medium"
                      onClick={() => switchConversation(c)}
                    >
                      <span className="flex-1 truncate">{c.title}</span>
                      {c.pinned ? <Pin className="h-3 w-3" /> : null}
                      {(c.pending_count || 0) > 0 ? <Badge variant="destructive">等你拍板</Badge> : null}
                      {convId === c.id && activeQuestion?.state === "active" ? <Badge variant="outline">等你选择</Badge> : null}
                    </button>
                    <div className="mt-1 flex items-center gap-1 text-[11px] text-muted-foreground">
                      <span>{shortDate(c.updated_at)}</span>
                      <button
                        type="button"
                        aria-label={c.pinned ? "取消置顶" : "置顶"}
                        title={c.pinned ? "取消置顶" : "置顶"}
                        className="ml-auto hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                        onClick={async () => {
                          try { await postJson("pipeline/conversation-pin", { conversation_id: c.id, pinned: !c.pinned }); } catch (e: any) { notify(e.message); return; }
                          await queryClient.invalidateQueries({ queryKey: queryKeys.conversation(c.id) });
                          await queryClient.invalidateQueries({ queryKey: queryKeys.conversations });
                        }}
                      >
                        {c.pinned ? <PinOff className="h-3 w-3" /> : <Pin className="h-3 w-3" />}
                      </button>
                      <button
                        type="button"
                        className="hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                        onClick={async () => {
                          const t = window.prompt("对话标题", c.title);
                          if (t?.trim()) {
                            try { await postJson("pipeline/conversation-rename", { conversation_id: c.id, title: t.trim() }); } catch (e: any) { notify(e.message); return; }
                            await queryClient.invalidateQueries({ queryKey: queryKeys.conversation(c.id) });
                            await queryClient.invalidateQueries({ queryKey: queryKeys.conversations });
                          }
                        }}
                      >
                        改名
                      </button>
                      <button
                        type="button"
                        className="hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                        onClick={async () => {
                          if (window.confirm("归档该对话？归档后可恢复。")) {
                            try { await postJson("pipeline/conversation-archive", { conversation_id: c.id, archived: true }); } catch (e: any) { notify(e.message); return; }
                            await queryClient.invalidateQueries({ queryKey: queryKeys.conversation(c.id) });
                            await queryClient.invalidateQueries({ queryKey: queryKeys.conversations });
                          }
                        }}
                      >
                        归档
                      </button>
                      <button
                        type="button"
                        aria-label="删除对话"
                        title="删除"
                        className="hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                        onClick={async () => {
                          if (window.confirm("删除该对话？此操作不可恢复。")) {
                            await postJson("pipeline/conversation-delete", { conversation_id: c.id });
                            await queryClient.refetchQueries({ queryKey: queryKeys.conversation(c.id) }).catch(() => {});
                            await queryClient.invalidateQueries({ queryKey: queryKeys.conversations });
                            writeDraftKey(c.id, "");
                            try {
                              localStorage.removeItem(outboxKeyFor(c.id));
                            } catch {}
                            if (c.id === convId) {
                              setConvId("");
                              convIdRef.current = "";
                              setConvMessages([]);
                              changeActiveWid("");
                              setAttachments([]);
                              setSkillRefs([]);
                              setActiveQuestion(null);
                              setSendError("");
                              commitTurns([], outboxKeyFor(null));
                              writeDraft("", "typing");
                            }
                          }
                        }}
                      >
                        <Trash2 className="h-3 w-3" />
                      </button>
                    </div>
                  </div>
                ))
              )}
            </div>
            <div className="mt-3 border-t pt-3">
              <p className="text-xs font-medium text-muted-foreground">在研壁纸（点选恢复现场）</p>
              <div className="mt-1.5 space-y-1">
                {works.filter((w) => w.stage !== "archived").slice(0, 8).map((w) => (
                  <button
                    key={w.id}
                    type="button"
                    className={cn("flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs hover:bg-accent", activeWid === w.id && "bg-primary/5")}
                    onClick={() => {
                      changeActiveWid(w.id);
                      loadView(w.id);
                      rememberWork(w.id);
                    }}
                  >
                    <span className="flex-1 truncate">{w.title}</span>
                    {w.action_needed ? <Badge>等拍板</Badge> : null}
                  </button>
                ))}
              </div>
            </div>
          </Card>
          {userRows.length > 1 ? (
            <Card className="mt-3 p-3">
              <p className="text-xs font-medium text-muted-foreground">轮次跳转</p>
              <div className="mt-1.5 flex flex-wrap gap-1">
                {userRows.map((m, i) => (
                  <button key={m._rowId || m.id} type="button" className="rounded border px-1.5 py-0.5 text-[11px] hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring" onClick={() => jumpToTurn(m._rowId || m.id)}>
                    第{i + 1}轮
                  </button>
                ))}
              </div>
            </Card>
          ) : null}
        </aside>
      ) : null}

      <section className="flex min-h-0 min-w-0 flex-1 flex-col">
        {heroOnly ? (
          <div className="shrink-0 pb-2 text-center">
            <h1 className="text-2xl font-semibold">新建对话</h1>
            <p className="mt-2 text-sm text-muted-foreground">先讨论方向，表达明确制作意图后自动建档起草规划。</p>
          </div>
        ) : view ? (
          <>
            <div className="mb-3 flex shrink-0 flex-wrap items-center gap-2 rounded-xl border bg-card px-3 py-2.5">
              {view.cover_url ? <img src={view.cover_url} alt="" className="h-10 w-8 rounded object-cover" /> : null}
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-semibold">{view.record.plan.title}</p>
                <p className="text-xs text-muted-foreground">
                  {view.stage_label} · V{view.record.version}
                  {usage ? ` · 上下文 ${usage.used_chars}/${usage.limit_chars}` : ""}
                </p>
              </div>
              <div className="flex items-center gap-1.5">
                <div className="hidden items-center gap-1 sm:flex" role="list" aria-label="阶段带">
                  {STAGE_ORDER.map((s, i) => (
                    <span key={s} className={cn("rounded-full px-2 py-0.5 text-[11px]", view.stage === s ? "bg-primary text-primary-foreground" : "bg-muted text-muted-foreground")}>
                      {i + 1}
                    </span>
                  ))}
                </div>
                <Button type="button" size="xs" variant="outline" onClick={() => setShowPreview((v) => !v)}>
                  {showPreview ? "收起预览" : "查看当前作品"}
                </Button>
                <Button type="button" size="xs" variant="ghost" onClick={() => navigate(buildHash({ section: "pipeline" }))}>
                  在研库
                </Button>
              </div>
            </div>

            {showPreview ? (
              <div className="mb-3 max-h-[50vh] shrink-0 overflow-y-auto rounded-xl border bg-muted/20 p-3">
                <PipelineDetailView wid={view.id} navigate={navigate} />
              </div>
            ) : null}
          </>
        ) : (
          <p className="mb-3 shrink-0 text-sm text-muted-foreground">当前无作品：先在下方探索，表达制作意图后将自动立项。</p>
        )}

        {usage?.near_limit ? (
          <div className="mb-2 flex shrink-0 items-center justify-between rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900 dark:border-amber-800 dark:bg-amber-950/30 dark:text-amber-200">
            <span>上下文接近上限（{usage.used_chars}/{usage.limit_chars}），建议压缩。</span>
            <Button
              type="button"
              size="xs"
              variant="outline"
              onClick={async () => {
                if (!view) return;
                const next = await postJson<WpDetail>("pipeline/compact", { id: view.id, token: view.token });
                adoptDetail(queryClient, next);
                notify("已压缩上下文（锚定当前 stage/version 与已确认规划）");
              }}
            >
              /compact 压缩
            </Button>
          </div>
        ) : null}

        <div
          ref={scrollRef}
          data-timeline="chat"
          role="log"
          aria-label="对话时间线"
          onScroll={handleScroll}
          onKeyDown={(e) => {
            // S-1/M2: Ctrl+End restores follow from anywhere in the timeline.
            if (e.ctrlKey && e.key === "End") {
              e.preventDefault();
              stickBottomRef.current = true;
              setStickBottom(true);
              setUnreadBelow(0);
              stickToBottomNow();
            }
          }}
          tabIndex={0}
          className="relative min-h-0 flex-1 space-y-3 overflow-y-auto rounded-xl border bg-muted/10 p-4"
        >
          {pollErr ? (
            <p className="rounded-lg border border-amber-300 bg-amber-50 px-3 py-1.5 text-[11px] text-amber-900 dark:border-amber-800 dark:bg-amber-950/30 dark:text-amber-200" role="status">
              状态刷新暂时失败，正在重试
            </p>
          ) : null}
          {renderRows.length === 0 ? (
            <div className="flex h-full flex-col items-center justify-center text-center" data-empty-state="true">
              <p className="text-sm font-semibold">{view ? `与「${view.record.plan.title}」开始对话` : "开始一段新对话"}</p>
              <p className="mt-1 max-w-md text-xs text-muted-foreground">直接说想法即可；用 @ 引用在研壁纸继续制作或用作参考，用 / 唤出技能与动作。无需学习特殊命令。</p>
              {/* S-2/M5: clickable fill-only examples (writeDraft, never sends). */}
              <div className="mt-3 flex flex-wrap justify-center gap-1.5">
                {["做一张雨夜城市壁纸，顶部给时钟留白", "做一张春日樱花动态壁纸，柔和呼吸微动", "检查当前作品的构图与动效，给优化建议"].map((ex) => (
                  <button
                    key={ex}
                    type="button"
                    className="rounded-full border bg-card px-3 py-1.5 text-[11px] hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                    onClick={() => {
                      writeDraft(ex, "prefill");
                      focusComposerEnd();
                    }}
                  >
                    {ex}
                  </button>
                ))}
              </div>
            </div>
          ) : (
            renderRows.map((m, idx) => {
              if (m._kind === "local") return renderLocalTurn(m._turn as LocalTurn);
              if (m._kind === "placeholder") return renderPlaceholder(m._turn as LocalTurn);
              if (m.role === "user") {
                return (
                  <div key={m._rowId || m.id} id={`turn-${m._rowId || m.id}`} className="flex justify-end">
                    <div className="max-w-[86%] rounded-2xl rounded-br-sm bg-primary px-3.5 py-2.5 text-xs leading-relaxed text-primary-foreground shadow-sm">
                      {m.skill_refs?.length ? (
                        <div className="mb-1 flex flex-wrap gap-1">
                          {m.skill_refs.map((s: string) => (
                            <Badge key={s} variant="secondary" className="text-[10px]">{s}</Badge>
                          ))}
                        </div>
                      ) : null}
                      <p className="whitespace-pre-wrap">{m.content}</p>
                      {m.attachments?.length ? (
                        <div className="mt-1 flex flex-wrap gap-1">
                          {m.attachments.map((a: any, i: number) => (
                            <span key={i} className="rounded bg-primary-foreground/20 px-1.5 py-0.5 text-[10px]">📎 {attLabel(a)}</span>
                          ))}
                        </div>
                      ) : null}
                      <span className="mt-1 block text-right text-[10px] opacity-70">{shortTime(m.at)}</span>
                    </div>
                  </div>
                );
              }
              const isLatest = idx === renderRows.length - 1;
              const partialErr = m._partialError || partialErrors[m.id];
              return (
                <div key={m._rowId || m.id} className="flex justify-start">
                  <div className={cn("w-full rounded-2xl rounded-tl-sm border bg-card p-3.5 shadow-sm", m.status === "failed" && "border-destructive/40 bg-destructive/5")}>
                    <div className="mb-1.5 flex items-center gap-1.5">
                      <Badge variant="outline" className="text-[10px]">{SCOPE_LABELS[m.thread?.scope as ChatScope] || "对话"}</Badge>
                      {m.thread?.title ? <span className="text-[11px] text-muted-foreground">{m.thread.title}</span> : null}
                    </div>
                    {m.steps?.length > 0 ? (
                      devMode || m.status === "running" ? (
                        <details open={m.status === "running" || isLatest} className="rounded-lg border bg-muted/40 px-2.5 py-2 text-xs">
                          <summary className="flex cursor-pointer items-center justify-between font-medium">
                            <span className="flex items-center gap-1.5">
                              {m.status === "running" ? <><Loader2 className="h-3.5 w-3.5 animate-spin text-emerald-600 motion-reduce:animate-none" /><span>正在执行（第 {m.steps.length} 步）…</span></> : m.status === "failed" ? <><XCircle className="h-3.5 w-3.5 text-destructive" /><span>执行中断（共 {m.steps.length} 步）</span></> : <><CheckCircle2 className="h-3.5 w-3.5 text-emerald-600" /><span>修改过程（共 {m.steps.length} 步）</span></>}
                            </span>
                          </summary>
                          <ul className="mt-2 space-y-1 border-t pt-2 text-[11px] text-muted-foreground">
                            {m.steps.map((s: any, si: number) => (
                              <li key={si} className="flex items-baseline gap-1.5">
                                <span className="font-semibold text-foreground">{s.status === "running" ? "⟳" : s.status === "failed" ? "✕" : "✓"}</span>
                                <span className="flex-1 break-words">{s.text}</span>
                                <time className="shrink-0 text-[10px] opacity-70">{shortTime(s.at)}</time>
                              </li>
                            ))}
                          </ul>
                        </details>
                      ) : (
                        <p className="text-xs text-muted-foreground">执行完成（{m.steps.length} 步）· 开启开发者模式可看细节</p>
                      )
                    ) : null}
                    {m.content ? <p className="mt-1 whitespace-pre-wrap text-xs leading-relaxed">{m.content}</p> : null}
                    {partialErr ? (
                      <p role="alert" className="mt-2 rounded-lg border border-destructive/40 bg-destructive/5 px-2.5 py-1.5 text-[11px] text-destructive">
                        本轮部分完成，生成已中断：{partialErr}（已完成的部分不会重复执行，请在输入框发新消息续接）
                      </p>
                    ) : null}
                    {renderToolSummary(m.id)}
                    {m.changes?.length > 0 ? (
                      <div className="mt-1.5 flex flex-wrap gap-1.5">
                        {m.changes.map((ch: any, ci: number) => (
                          <Badge key={ci} variant="success" className="pl-change-badge font-normal text-[11px]">
                            <strong className="font-semibold">{ch.label}</strong>
                            <span className="line-clamp-1">{ch.detail}</span>
                          </Badge>
                        ))}
                      </div>
                    ) : null}
                    {m.images?.length > 0 ? (
                      <div className="mt-1.5 flex flex-wrap gap-2">
                        {m.images.map((im: string, ii: number) => (
                          <img key={ii} src={resolveMedia(im)} alt="生成画面" className="h-28 rounded-md border object-cover" />
                        ))}
                      </div>
                    ) : null}
                    {(() => {
                      const q = m.question_request as QuestionRequest | undefined;
                      if (!q?.options?.length) return null;
                      const isMine = q.turn_id ? q.turn_id === m.id : isLatest;
                      if (!isMine) {
                        const laterUser = renderRows.slice(idx + 1).find((x) => x.role === "user");
                        if (!laterUser) return null;
                        const content = String(laterUser.content || "");
                        const chosen = q.options.find((o) => content === `选择：${o.label}` || content.startsWith(`选择：${o.label}、`) || content.startsWith(`选择：${o.label}；`));
                        return (
                          <p className="mt-2 text-xs text-muted-foreground" role="status">
                            {chosen ? `已选：${chosen.label}` : content.startsWith("选择：") ? content : "已跳过本次选择，可在下方直接回复"}
                          </p>
                        );
                      }
                      if (activeQuestion && activeQuestion.question.question_id === q.question_id) {
                        return activeQuestion.state === "active" ? (
                          <div ref={questionCardRef} className="scroll-mt-4">
                            <QuestionCard
                              question={q}
                              state={activeQuestion.state}
                              answer={activeQuestion.answer}
                              disabled={cardAnswerInflight}
                              onAnswer={submitQuestionAnswer}
                              onDismiss={() => setActiveQuestion((cur) => (cur ? { ...cur, state: "dismissed" } : cur))}
                              onAfterCardAction={cardAfterAction}
                              submitSignalRef={qSubmitRef}
                            />
                          </div>
                        ) : (
                          <QuestionCard
                            question={q}
                            state={activeQuestion.state}
                            answer={activeQuestion.answer}
                            disabled={cardAnswerInflight}
                            onAnswer={submitQuestionAnswer}
                            onDismiss={() => setActiveQuestion((cur) => (cur ? { ...cur, state: "dismissed" } : cur))}
                            onAfterCardAction={cardAfterAction}
                            submitSignalRef={qSubmitRef}
                          />
                        );
                      }
                      return null;
                    })()}
                  </div>
                </div>
              );
            })
          )}
          {/* I-3: durable confirm traces at the timeline tail (title + result
              + time), persisted per work and restored on switch/refresh. */}
          {(confirmNotes[activeWid || ""] || []).map((n: any) => (
            <p key={n.id} className="rounded-lg border border-emerald-300/60 bg-emerald-50/60 px-3 py-1.5 text-[11px] text-emerald-900 dark:border-emerald-800 dark:bg-emerald-950/30 dark:text-emerald-200" role="status" data-confirm-note={n.interactionId}>
              {n.text} · {shortDate(n.at)}
            </p>
          ))}
          {!stickBottom ? (
            <button
              type="button"
              title="回到底部（Ctrl+End）"
              aria-label="回到底部（Ctrl+End）"
              className="sticky bottom-2 mx-auto block rounded-full bg-foreground px-3 py-1.5 text-xs text-background shadow focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              onClick={() => {
                stickBottomRef.current = true;
                setStickBottom(true);
                setUnreadBelow(0);
                stickToBottomNow();
              }}
            >
              回到底部 ↓{unreadBelow > 0 ? ` · ${unreadBelow} 条新消息` : ""}
            </button>
          ) : null}
        </div>

        {view && (view.record.pending_queue?.length || 0) > 0 ? (
          <div className="mt-2 shrink-0 rounded-xl border bg-card p-3">
            <p className="text-xs font-medium">待处理队列（将在当前步骤结束后处理 · 服务端队列）</p>
            <div className="mt-2 space-y-1.5">
              {(view.record.pending_queue || []).map((q) => {
                const val = queueEditValue(q);
                const unchanged = val === q.message;
                const empty = !val.trim();
                const dirty = queueEditDirty(q);
                return (
                  <div key={q.id} className="flex items-start gap-2 rounded-lg border px-2.5 py-1.5 text-xs">
                    <span className="min-h-7 min-w-0 flex-1">
                      <span className="block max-h-16 overflow-y-auto whitespace-pre-wrap break-words" title={q.message}>{q.message}</span>
                      {dirty ? <span className="mt-0.5 block text-[10px] text-amber-600 dark:text-amber-400">有未保存的修改</span> : null}
                      {!unchanged && !empty ? (
                        <span className="mt-0.5 block truncate text-[10px] text-muted-foreground" title={q.message}>原文：{q.message}</span>
                      ) : null}
                      {empty ? <span className="mt-0.5 block text-[10px] text-muted-foreground">内容不能为空，清空请用撤回</span> : unchanged && queueEdit[q.id] !== undefined ? <span className="mt-0.5 block text-[10px] text-muted-foreground">没有改动</span> : null}
                    </span>
                    <Input
                      value={val}
                      onChange={(e) => updateQueueEdit(q.id, e.target.value)}
                      onKeyDown={(e) => {
                        if (isImeComposing(e) || composingRef.current) return;
                        if (e.key === "Enter" && !e.shiftKey && isCoarsePointer()) return; // §9.2 textarea-like: newline
                      }}
                      aria-label="编辑队列项"
                      className="h-8 w-40 shrink-0 text-xs"
                    />
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      disabled={unchanged || empty}
                      onClick={async () => {
                        const next = await postJson<WpDetail>("pipeline/queue-edit", { id: view.id, queue_id: q.id, message: val });
                        adoptDetail(queryClient, next);
                        clearQueueEdit(q.id);
                        notify("队列项已更新");
                      }}
                    >
                      保存
                    </Button>
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      onClick={async () => {
                        const next = await postJson<WpDetail>("pipeline/queue-remove", { id: view.id, queue_id: q.id });
                        adoptDetail(queryClient, next);
                        clearQueueEdit(q.id);
                        notify("队列项已撤回");
                      }}
                    >
                      撤回
                    </Button>
                  </div>
                );
              })}
            </div>
          </div>
        ) : null}

        {anchorId && firstPending && anchorId === firstPending.interactionId ? (
          <button
            type="button"
            role="alert"
            className="mt-2 shrink-0 rounded-xl border border-amber-400 bg-amber-50 px-3 py-2 text-left text-xs font-medium text-amber-900 dark:bg-amber-950/30 dark:text-amber-200"
            onClick={() => {
              setConfirmCollapsed("");
              setAnchorId("");
              requestAnimationFrame(() => confirmDockRef.current?.scrollIntoView({ behavior: motionOK() ? "smooth" : "auto", block: "nearest" }));
            }}
          >
            待确认：{firstPending.title}（见输入框上方）
          </button>
        ) : null}
        {/* I-1: off-bottom card arrivals announce once via this alert row. */}
        {activeQuestion?.state === "active" && !stickBottom ? (
          <p role="alert" className="mt-2 shrink-0 rounded-xl border border-primary/40 bg-primary/5 px-3 py-2 text-xs font-medium" data-card-alert={activeQuestion.question.question_id}>
            有问题等你选择（时间线内，滚到底部查看）
          </p>
        ) : null}

        <div ref={confirmDockRef} className="sticky bottom-0 z-10 mt-2 shrink-0">
          {showConfirm && firstPending ? (
            <>
              {pendingCount > 1 ? (
                <p className="mb-1.5 text-[11px] text-muted-foreground">
                  待你拍板 1/{pendingCount} · 其余：{(view?.pending_interactions || []).slice(1).map((p) => p.title).join("、")}
                </p>
              ) : null}
              <ConfirmCard
                key={firstPending.interactionId}
                interaction={firstPending}
                view={view!}
                catalog={firstPending.kind === "confirm-catalog" ? view!.record.catalog : undefined}
                onResolved={(next, result) => {
                  // R1/I-3: durable confirm trace with the actual result word
                  // (Esc collapse never reaches here, so it leaves no trace).
                  try {
                    const kind = result?.kind || "";
                    const label = result?.label || "";
                    const resultWord =
                      kind === "revise"
                        ? "已按附言修改"
                        : kind === "reopen"
                          ? "已退回"
                          : kind === "reject"
                            ? "已拒绝"
                            : label.includes("退回")
                              ? "已退回"
                              : label.includes("拒绝") || label.includes("驳回")
                                ? "已拒绝"
                                : "已确认";
                    const key = confirmKeyFor(activeWidRef.current || view!.id);
                    const prev = JSON.parse(localStorage.getItem(key) || "[]");
                    const list = Array.isArray(prev) ? prev : [];
                    const note = {
                      id: `cnote-${firstPending.interactionId}`,
                      interactionId: firstPending.interactionId,
                      text: label ? `「${firstPending.title}」${resultWord}（${label}）` : `「${firstPending.title}」${resultWord}`,
                      at: new Date().toISOString(),
                    };
                    const merged = [...list.filter((x: any) => x.interactionId !== note.interactionId), note].slice(-20);
                    localStorage.setItem(key, JSON.stringify(merged));
                    setConfirmNotes((p) => ({ ...p, [activeWidRef.current || view!.id]: merged }));
                  } catch {}
                  adoptDetail(queryClient, next);
                }}
                onCancel={() => setConfirmCollapsed(firstPending.interactionId)}
                onAfterCardAction={cardAfterAction}
              />
            </>
          ) : firstPending ? (
            <button
              type="button"
              className="rounded-xl border border-amber-400 bg-amber-50 px-3 py-2 text-left text-xs font-medium text-amber-900 dark:bg-amber-950/30 dark:text-amber-200"
              onClick={() => setConfirmCollapsed("")}
            >
              「{firstPending.title}」待你拍板（已收起）· 点击展开
            </button>
          ) : null}
        </div>

        {sendError ? (
          <div role="alert" className="mt-2 flex shrink-0 items-start justify-between gap-2 rounded-lg border border-destructive/40 bg-destructive/5 px-3 py-2 text-xs text-destructive">
            <span>{sendError}</span>
            <button type="button" aria-label="关闭错误提示" className="shrink-0 underline focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring" onClick={() => setSendError("")}>关闭</button>
          </div>
        ) : null}

        {skipFlash ? (
          <p className="mt-2 shrink-0 text-[11px] text-muted-foreground" role="status">发送新消息将跳过这张选择卡</p>
        ) : null}
        {weakHint ? (
          <p className="mt-2 shrink-0 text-[11px] text-muted-foreground" role="status">{weakHint}</p>
        ) : null}
        {urlUndo ? (
          <p className="mt-2 flex shrink-0 items-center gap-2 text-[11px] text-muted-foreground" role="status">
            <span>已把链接加入作品引用</span>
            <button
              type="button"
              className="underline focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
              onClick={async () => {
                if (!view) return;
                try {
                  const next = await postJson<WpDetail>("pipeline/remove-reference", { id: view.id, token: view.token, index: urlUndo.index });
                  adoptDetail(queryClient, next);
                  setUrlUndo(null);
                  notify("已撤销链接关联");
                } catch (e: any) {
                  notify(e.message);
                }
              }}
            >
              撤销关联
            </button>
          </p>
        ) : null}
        {prefillNotice === "filled" ? (
          <p className="mt-2 flex shrink-0 items-center gap-2 text-[11px] text-muted-foreground" role="status">
            <span>已填入带入的问题</span>
            <button
              type="button"
              className="underline focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
              onClick={() => {
                writeDraft("", "prefill");
                setPrefillNotice("");
                onConsumePrefill?.();
              }}
            >
              撤销填入
            </button>
          </p>
        ) : null}
        {prefillConflict ? (
          <div className="mt-2 flex shrink-0 flex-wrap items-center gap-2 rounded-lg border border-amber-400 bg-amber-50 px-3 py-2 text-xs text-amber-900 dark:bg-amber-950/30 dark:text-amber-200" role="alert">
            <span>带入问题与正在输入的草稿冲突</span>
            <Button
              type="button" size="xs" variant="outline"
              onClick={() => {
                writeDraft(useChatStore.getState().draft ? `${useChatStore.getState().draft}\n${prefillConflict}` : prefillConflict, "prefill");
                setPrefillConflict("");
                onConsumePrefill?.();
              }}
            >
              追加到末尾
            </Button>
            <Button
              type="button" size="xs" variant="outline"
              onClick={() => {
                try {
                  localStorage.setItem(`wwp-draft:replaced:${bucketOf(convIdRef.current)}`, useChatStore.getState().draft);
                } catch {}
                writeDraft(prefillConflict, "prefill");
                setPrefillConflict("");
                setShowRecoverReplaced(true);
                onConsumePrefill?.();
              }}
            >
              替换草稿
            </Button>
            <Button
              type="button" size="xs" variant="ghost"
              onClick={() => {
                setPrefillConflict("");
                onConsumePrefill?.();
              }}
            >
              忽略
            </Button>
          </div>
        ) : null}
        {showRecoverReplaced ? (
          <p className="mt-2 flex shrink-0 items-center gap-2 text-[11px] text-muted-foreground" role="status">
            <span>原草稿已暂存</span>
            <button
              type="button"
              className="underline focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
              onClick={() => {
                let saved = "";
                try {
                  saved = localStorage.getItem(`wwp-draft:replaced:${bucketOf(convIdRef.current)}`) || "";
                } catch {}
                if (saved) writeDraft(useChatStore.getState().draft ? `${useChatStore.getState().draft}\n${saved}` : saved, "prefill");
                setShowRecoverReplaced(false);
              }}
            >
              找回被替换的草稿
            </button>
          </p>
        ) : null}

        <div className="mt-2 flex shrink-0 flex-wrap items-center gap-2 rounded-xl border bg-card px-3 py-2 text-xs">
          <span className="font-medium text-muted-foreground">常驻参数：</span>
          <span>画幅 {view?.record.attributes.target_aspects.join("、") || "9:20 / 9:16 / 1:1"}</span>
          <span>风格 {view?.record.attributes.art_style || "待定"}</span>
          <label className="ml-auto flex items-center gap-1.5">
            <input type="checkbox" checked={devMode} onChange={(e) => setDevMode(e.target.checked)} /> 开发者模式
          </label>
          <button
            type="button"
            className="inline-flex items-center gap-1 underline focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            onClick={() => {
              writeDraft(useChatStore.getState().draft + "@", "insert-ref");
              setAtOpen(true);
              setSlashOpen(false);
              const el = inputRef.current;
              if (el) {
                el.focus({ preventScroll: true });
                const v = el.value.length;
                try { el.setSelectionRange(v, v); } catch {}
              }
            }}
          >
            <AtSign className="h-3.5 w-3.5" /> @作品
          </button>
          <button
            type="button"
            className="inline-flex items-center gap-1 underline focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            onClick={() => {
              writeDraft("/", "insert-ref");
              setSlashOpen(true);
              setAtOpen(false);
              inputRef.current?.focus({ preventScroll: true });
            }}
          >
            <Slash className="h-3.5 w-3.5" /> /命令
          </button>
        </div>

        {attachments.length > 0 ? (
          <div className="mt-2 flex shrink-0 flex-wrap gap-1.5">
            {attachments.map((a, i) => (
              <span key={i} className="inline-flex items-center gap-1 rounded-full border bg-muted px-2 py-1 text-xs">
                📎 {attLabel(a)}
                <button type="button" aria-label={`移除附件 ${a.name}`} className="focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring" onClick={() => setAttachments((p) => p.filter((_, x) => x !== i))}>×</button>
              </span>
            ))}
          </div>
        ) : null}

        {skillRefs.length > 0 ? (
          <div className="mt-2 flex shrink-0 flex-wrap gap-1.5">
            {skillRefs.map((s) => (
              <Badge key={s} variant="secondary" className="gap-1">
                技能：{s}
                <button type="button" aria-label={`移除技能 ${s}`} className="focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring" onClick={() => setSkillRefs((p) => p.filter((x) => x !== s))}>×</button>
              </Badge>
            ))}
          </div>
        ) : null}

        {stopErr ? (
          <p role="alert" className="mt-2 shrink-0 rounded-lg border border-destructive/40 bg-destructive/5 px-3 py-2 text-xs text-destructive">{stopErr}</p>
        ) : null}
        {stopTaskConfirm ? (
          <div className="mt-2 flex shrink-0 flex-wrap items-center gap-2 rounded-lg border border-destructive/40 bg-destructive/5 px-3 py-2 text-xs text-destructive" role="alert">
            <span>将终止当前任务并清掉服务端队列，队列文本会退回为时间线尾部的本机气泡。</span>
            <Button type="button" size="xs" variant="destructive" disabled={stoppingTask} onClick={() => void stopTask()}>
              {stoppingTask ? "停止中…" : "确认停止任务"}
            </Button>
            <Button type="button" size="xs" variant="outline" onClick={() => setStopTaskConfirm(false)}>取消</Button>
          </div>
        ) : null}

        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (panelOpen) panelEnter();
            else submitComposer();
          }}
          className="sticky bottom-0 z-10 mt-2 shrink-0 rounded-2xl border bg-card p-3"
          onDragOver={(e) => e.preventDefault()}
          onDrop={(e) => { e.preventDefault(); onDropFiles(e.dataTransfer.files); }}
        >
          <div className="flex items-end gap-2">
            <Button type="button" variant="ghost" size="icon" className="h-10 w-10 shrink-0 data-[coarse]:h-11" aria-label="添加附件（图片/文本）" title="添加附件（图片/文本）" onClick={() => fileRef.current?.click()}>
              <Paperclip className="h-4 w-4" />
            </Button>
            <input
              ref={fileRef}
              type="file"
              accept="image/png,image/jpeg,image/webp,.txt"
              hidden
              multiple
              onChange={(e) => { onDropFiles(e.target.files); e.target.value = ""; }}
            />
            <Textarea
              ref={inputRef}
              value={draft}
              rows={2}
              aria-label="输入消息"
              aria-describedby="composer-key-hint"
              placeholder={heroOnly ? "例如：做一张适合手机的雨夜城市动态壁纸，顶部给时钟留白" : view ? `给「${view.record.plan.title}」发消息…（@ 选作品 · / 命令 · Enter 发送）` : "先探索或直接说想法：做一张适合手机的雨夜城市动态壁纸，顶部给时钟留白"}
              onChange={(e) => {
                const v = e.target.value;
                if (histRef.current.active) {
                  histRef.current = { key: currentBucket(), idx: -1, active: false };
                  setHistIdx(-1);
                }
                writeDraft(v, "typing");
                if (!composingRef.current) detectTrigger(v);
              }}
              onPaste={onPaste}
              onCompositionStart={() => {
                composingRef.current = true;
              }}
              onCompositionEnd={() => {
                composingRef.current = false;
              }}
              onKeyDown={onComposerKeyDown}
              className="max-h-[40vh] flex-1 resize-none py-2 text-sm leading-relaxed"
            />
            {inflightTurn ? (
              <Button type="button" variant="outline" size="sm" className={cn("h-10 shrink-0", coarse && "min-h-11")} disabled={stopWaitPending} onClick={stopWaiting}>
                <Square className="h-3.5 w-3.5 fill-current" /> {stopWaitPending ? "停止中…" : "停止等待"}
              </Button>
            ) : null}
            {isBusy ? (
              <Button
                type="button"
                variant="destructive"
                size="sm"
                className={cn("h-10 shrink-0", coarse && "min-h-11")}
                disabled={stoppingTask}
                onClick={() => {
                  setStopErr("");
                  setStopTaskConfirm((v) => !v);
                }}
              >
                <Square className="h-3.5 w-3.5 fill-current" /> 停止任务
              </Button>
            ) : null}
            <Button type="submit" size="sm" className={cn("h-10 shrink-0", coarse && "min-h-11")} disabled={!draft.trim()}>
              <Send className="h-3.5 w-3.5" /> {inflightTurn ? "排队" : "发送"}
            </Button>
          </div>
          <div className="mt-1.5 flex items-center justify-between text-[11px] text-muted-foreground">
            <span id="composer-key-hint">{coarse ? "点发送按钮发送 · 回车换行" : "Enter 发送 · Shift+Enter 换行 · ↑/↓ 历史召回（空输入）· 粘贴链接自动关联 · 长文本转附件"}</span>
            <button type="button" className="underline focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring" onClick={() => setSlashOpen((v) => !v)}>手动打开 / 面板</button>
          </div>
          {isBusy ? <p className="mt-1 text-[11px] text-muted-foreground">停止任务将终止当前任务并清掉服务端队列，本机排队气泡不受影响。</p> : null}
          {inflightTurn ? <p className="mt-1 text-[11px] text-muted-foreground">停止等待只停止本地等待，服务端可能仍在生成。</p> : null}

          {atOpen ? (
            <div className="mt-3 rounded-xl border bg-popover p-3 shadow-lg">
              <div className="flex items-center gap-2">
                <Search className="h-4 w-4 text-muted-foreground" />
                <Input value={atQuery} onChange={(e) => setAtQuery(e.target.value)} onKeyDown={panelSearchKey("at")} placeholder="搜索在研壁纸…" className="h-8 flex-1" autoFocus />
                <label className="flex items-center gap-1.5 text-xs">
                  <input type="checkbox" checked={includeArchived} onChange={(e) => setIncludeArchived(e.target.checked)} /> 含已归档
                </label>
              </div>
              <div className="mt-2 max-h-72 space-y-1 overflow-y-auto">
                {filteredWorks.length === 0 ? <p className="py-4 text-center text-xs text-muted-foreground">暂无可引用作品</p> : null}
                {filteredWorks.map((w, wi) => (
                  <div key={w.id} className={cn("flex items-center gap-2.5 rounded-lg border px-2.5 py-2 hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring", wi === atHi && "border-primary bg-primary/5")} tabIndex={-1}>
                    {w.cover_url ? <img src={w.cover_url} alt="" className="h-10 w-8 rounded object-cover" /> : <span className="flex h-10 w-8 items-center justify-center rounded bg-muted text-[10px]">待生成</span>}
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-sm font-medium">{w.title}</p>
                      <p className="text-[11px] text-muted-foreground">
                        {w.stage_label} · V{w.version} · {shortDate(w.updated)}
                        {w.action_needed ? " · 等拍板" : w.thread_running ? " · AI 处理中…" : ""}
                      </p>
                    </div>
                    <Button type="button" size="xs" variant="outline" onClick={() => insertWorkRef(w, "continue")}>继续制作</Button>
                    <Button type="button" size="xs" variant="ghost" onClick={() => insertWorkRef(w, "reference")}>用作参考</Button>
                  </div>
                ))}
                {filteredWorks.length === 0 ? <p className="text-center text-[11px] text-muted-foreground">没有匹配项，按 Esc 关闭</p> : null}
              </div>
              <Button type="button" size="xs" variant="ghost" className="mt-2" onClick={() => closePanels(true)}>关闭</Button>
            </div>
          ) : null}

          {slashOpen ? (
            <div className="mt-3 rounded-xl border bg-popover p-3 shadow-lg">
              <Input value={slashQuery} onChange={(e) => setSlashQuery(e.target.value)} onKeyDown={panelSearchKey("slash")} placeholder="搜索技能或动作…" className="h-8" autoFocus />
              <div className="mt-2 max-h-80 space-y-3 overflow-y-auto">
                <div>
                  <p className="text-xs font-semibold text-muted-foreground">技能（发送时注入本轮）</p>
                  <div className="mt-1 space-y-1">
                    {slashSkills.map((s: any, si: number) => (
                      <button
                        key={s.id}
                        type="button"
                        className={cn("flex w-full items-center gap-2 rounded-lg border px-2.5 py-2 text-left text-xs hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring", si === slashHi && "border-primary bg-primary/5")}
                        onClick={() => chooseSlash(si)}
                      >
                        <span className="flex-1 truncate">{s.name}</span>
                        <Badge variant="outline">{s.scope}</Badge>
                      </button>
                    ))}
                    {skills.length === 0 ? <p className="text-xs text-muted-foreground">暂无可用技能</p> : null}
                  </div>
                </div>
                <div>
                  <p className="text-xs font-semibold text-muted-foreground">动作（即时命令）</p>
                  <div className="mt-1 grid grid-cols-2 gap-1.5">
                    {slashActions.map((a, ai) => (
                      <Button
                        key={a.id}
                        type="button"
                        variant="outline"
                        size="sm"
                        className={cn(slashSkills.length + ai === slashHi && "border-primary bg-primary/5")}
                        onClick={() => chooseSlash(slashSkills.length + ai)}
                      >
                        {a.label}
                      </Button>
                    ))}
                  </div>
                </div>
                <div>
                  <p className="text-xs font-semibold text-muted-foreground">经验</p>
                  <div className="mt-1 flex gap-1.5">
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      onClick={async () => {
                        const text = window.prompt("要提炼的经验描述");
                        if (!text?.trim() || !view) return;
                        try {
                          const res = await postJson<any>("evolution/distill", { text: text.trim(), scope: "planning", wallpaper_id: view.id });
                          if (res && typeof res === "object" && "stats" in res) {
                            queryClient.setQueryData(queryKeys.evolution, res);
                          }
                          notify(res?.badge ? `已提炼：${res.badge.title || "规则已确认落盘"}` : "已提炼进规则库");
                          closePanels(true);
                        } catch (e: any) {
                          notify(e.message);
                        }
                      }}
                    >
                      提炼经验
                    </Button>
                    <Button type="button" variant="outline" size="sm" onClick={() => navigate(buildHash({ section: "skills" }))}>打开技能编辑</Button>
                  </div>
                </div>
                {slashCount === 0 ? <p className="text-center text-[11px] text-muted-foreground">没有匹配项，按 Esc 关闭</p> : null}
              </div>
              <Button type="button" size="xs" variant="ghost" className="mt-2" onClick={() => closePanels(true)}>关闭</Button>
            </div>
          ) : null}
        </form>
      </section>
    </div>
  );
}
