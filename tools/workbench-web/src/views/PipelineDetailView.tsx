import React, { useEffect, useRef, useState } from "react";
import {
  ArrowLeft,
  ArrowUpRight,
  Check,
  ChevronDown,
  FileText,
  Loader2,
  Play,
  Plus,
  RefreshCw,
  Smartphone,
  Sparkles,
  Upload,
  Wifi,
  X,
} from "lucide-react";
import {
  studioGet,
  studioPost,
  type ChatScope,
  type StageKey,
  type WpAttributes,
  type WpCatalog,
  type WpDetail,
} from "@/lib/client";
import { cn, encodeLocalFile, humanBytes, resolveMedia, viewportCaption } from "@/lib/helpers";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Checkbox,
  Input,
  NativeSelect,
  Switch,
  Textarea,
} from "@/components/ui/primitives";
import { Collapsible, CollapsibleContent, CollapsibleTrigger, DialogModal } from "@/components/ui/overlays";

const STEPS: { id: StageKey; num: string; label: string }[] = [
  { id: "planning", num: "1", label: "规划与属性" },
  { id: "concept", num: "2", label: "概念图确认" },
  { id: "implementation", num: "3", label: "实施与自动测试" },
  { id: "tagging", num: "4", label: "标签与比例定稿" },
  { id: "archived", num: "5", label: "市场运营（预留）" },
];
const STAGE_ORDER: Record<StageKey, number> = {
  planning: 0,
  concept: 1,
  implementation: 2,
  tagging: 3,
  archived: 4,
};

export function PipelineDetailView({
  wid,
  navigate,
  notify,
  refreshTick,
  onDrawerPaddingChange,
  onViewUpdated,
}: {
  wid: string;
  navigate: (hash: string) => void;
  notify: (msg: string) => void;
  refreshTick: number;
  onDrawerPaddingChange?: (mode: "none" | "side" | "wide") => void;
  onViewUpdated?: (view: WpDetail) => void;
}) {
  const [view, setView] = useState<WpDetail | null>(null);
  const [step, setStep] = useState<StageKey | null>(null);
  const [simOpen, setSimOpen] = useState<boolean>(false);
  const [zoomItem, setZoomItem] = useState<{ title: string; url: string } | null>(null);
  const [briefModal, setBriefModal] = useState<{ title: string; text: string } | null>(null);
  const [jobFilter, setJobFilter] = useState<string>("all");
  const [jobQuery, setJobQuery] = useState<string>("");
  const flushRef = useRef<(() => Promise<void>) | undefined>(undefined);
  // D-M11: monotonic request sequence so slow stale responses cannot roll
  // back newer state (load + poll share the guard).
  const loadSeqRef = useRef(0);

  // D-M10: flush unsaved planning edits on unmount/step change instead of
  // silently dropping them (previously flushRef was written, never called).
  useEffect(() => {
    return () => {
      flushRef.current?.().catch(() => {});
    };
  }, [step]);

  const applyView = (next: WpDetail) => {
    setView(next);
    onViewUpdated?.(next);
  };

  const load = async (targetStep?: StageKey) => {
    const seq = ++loadSeqRef.current;
    const data = await studioGet<WpDetail>(`pipeline/detail?id=${encodeURIComponent(wid)}`);
    if (seq !== loadSeqRef.current) return; // D-M11: stale response
    // M15: initial load goes through applyView so the parent view/token in
    // ChatView never goes stale (previously setView bypassed onViewUpdated).
    applyView(data);
    setStep((prev) => targetStep || prev || data.record.stage);
  };

  useEffect(() => {
    setStep(null);
    load().catch((e) => notify(e.message));
  }, [wid, refreshTick]);

  useEffect(() => {
    onDrawerPaddingChange?.("none");
  }, []);

  // Live poll while any background job or chat thread is running
  useEffect(() => {
    if (!view) return;
    const rec = view.record;
    const running =
      view.thread_running ||
      ["draft", "concept", "build"].some((k) => rec.jobs[k as "draft"]?.status === "running");
    if (!running) return;
    const timer = window.setInterval(async () => {
      try {
        const seq = ++loadSeqRef.current;
        const fresh = await studioGet<WpDetail>(`pipeline/detail?id=${encodeURIComponent(wid)}`);
        if (seq !== loadSeqRef.current) return;
        if (fresh.token !== view.token) {
          applyView(fresh);
          if (fresh.record.stage !== view.record.stage) {
            setStep(fresh.record.stage);
          }
        }
      } catch {}
    }, 1600);
    return () => window.clearInterval(timer);
  }, [view?.token, view?.thread_running, wid]);

  if (!view) {
    return <p className="text-sm text-muted-foreground">正在加载壁纸详情…</p>;
  }

  const rec = view.record;
  const activeStage = rec.stage;
  const currentStep = step || activeStage;
  const activeIdx = STAGE_ORDER[activeStage];
  const defaultScope: ChatScope = currentStep === "archived" ? "tagging" : currentStep;
  const openChat = () => navigate(`chat/${encodeURIComponent(wid)}`);
  const jobRows = (view.job_history || []).filter((r) => {
    if (jobFilter !== "all" && r.status !== jobFilter) return false;
    const q = jobQuery.trim().toLowerCase();
    if (!q) return true;
    return `${r.label} ${r.detail || ""}`.toLowerCase().includes(q);
  });

  return (
    <div className="space-y-6">
      {/* Top Breadcrumb & Title Header */}
      <div className="space-y-3">
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          <button
            type="button"
            onClick={() => navigate(activeStage === "archived" ? "catalog" : "pipeline")}
            className="inline-flex items-center gap-1 hover:text-foreground"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            {activeStage === "archived" ? "成品壁纸库" : "在研壁纸库"}
          </button>
          <span>/</span>
          <code className="rounded bg-muted px-1.5 py-0.5">{wid}</code>
          <span>· V{rec.version}</span>
        </div>

        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="space-y-1 max-w-3xl">
            <h1 className="text-2xl font-semibold tracking-tight">{rec.plan.title}</h1>
            <p className="text-sm text-muted-foreground">{rec.plan.subtitle || rec.origin.idea}</p>
          </div>
          <div className="flex items-center gap-2">
            {view.preview_url ? (
              <Button variant="outline" size="sm" onClick={() => setSimOpen(true)}>
                <Play className="h-3.5 w-3.5" /> 打开桌面模拟器试玩
              </Button>
            ) : null}
            {currentStep !== activeStage && currentStep !== "archived" ? (
              <Button
                variant="secondary"
                size="sm"
                title="将清除相应确认态，重新进入该阶段"
                onClick={async () => {
                  if (!window.confirm("退回此阶段将清除相应确认态（规划/概念图需重新确认），确定？")) return;
                  try {
                    const next = await studioPost<WpDetail>("pipeline/reopen-stage", {
                      id: wid,
                      token: view.token,
                      stage: currentStep,
                    });
                    applyView(next);
                    setStep(currentStep);
                    notify("已退回该阶段，确认态已清除");
                  } catch (e: any) {
                    notify(e.message);
                  }
                }}
              >
                退回此阶段重新调整
              </Button>
            ) : null}
          </div>
        </div>
      </div>

      {/* Read-only stage band （只读投影 record.stage，不可点击切换；退回走小动作） */}
      <div className="flex flex-wrap items-center gap-1.5" aria-label="阶段带">
        {STEPS.map((s, idx) => {
          const isCurrent = s.id === activeStage;
          const isDone = idx < activeIdx;
          return (
            <span key={s.id} className={cn("inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium", isCurrent ? "border-primary bg-primary/5 text-foreground" : isDone ? "border-emerald-200 bg-emerald-50/60 text-emerald-900 dark:border-emerald-900 dark:bg-emerald-950/30 dark:text-emerald-200" : "bg-card text-muted-foreground")}>
              <span className={cn("flex h-4 w-4 items-center justify-center rounded-full text-[10px] font-bold", isCurrent ? "bg-primary text-primary-foreground" : isDone ? "bg-emerald-600 text-white" : "bg-muted text-muted-foreground")}>{isDone ? <Check className="h-2.5 w-2.5" /> : s.num}</span>
              {s.label}
              {isCurrent ? " · 进行中" : null}
            </span>
          );
        })}
        <button type="button" className="ml-auto text-xs underline text-muted-foreground hover:text-foreground" onClick={() => navigate(`chat/${encodeURIComponent(wid)}`)}>在对话中查看时间线 →</button>
      </div>

      {view.context_usage ? (
        <p className="text-xs text-muted-foreground">上下文用量 {view.context_usage.used_chars}/{view.context_usage.limit_chars} 字符{view.context_usage.near_limit ? "（接近上限，建议在对话框压缩）" : ""}</p>
      ) : null}

      {/* Active Stage Workspace */}
      {currentStep === "planning" ? (
        <PlanningStage
          view={view}
          registerFlush={(fn) => {
            flushRef.current = fn;
          }}
          onUpdated={(v, nextStep) => {
            applyView(v);
            if (nextStep) setStep(nextStep);
          }}
          onOpenChat={openChat}
          notify={notify}
        />
      ) : currentStep === "concept" ? (
        <ConceptStage
          view={view}
          onUpdated={(v, nextStep) => {
            applyView(v);
            if (nextStep) setStep(nextStep);
          }}
          onOpenChat={openChat}
          onZoom={(title, url) => setZoomItem({ title, url })}
          onViewBrief={async () => {
            const res = await studioGet<{ text: string }>(`pipeline/brief?id=${encodeURIComponent(wid)}&kind=concept`);
            setBriefModal({ title: "概念图制作指令稿", text: res.text });
          }}
          notify={notify}
        />
      ) : currentStep === "implementation" ? (
        <ImplementationStage
          view={view}
          onUpdated={(v, nextStep) => {
            applyView(v);
            if (nextStep) setStep(nextStep);
          }}
          onOpenSim={() => setSimOpen(true)}
          onOpenChat={openChat}
          onZoom={(title, url) => setZoomItem({ title, url })}
          onViewBrief={async () => {
            const res = await studioGet<{ text: string }>(`pipeline/brief?id=${encodeURIComponent(wid)}&kind=development`);
            setBriefModal({ title: "开发交接规格单", text: res.text });
          }}
          notify={notify}
        />
      ) : currentStep === "tagging" ? (
        <TaggingStage
          view={view}
          onUpdated={(v, nextStep) => {
            applyView(v);
            if (nextStep) setStep(nextStep);
          }}
          onOpenChat={openChat}
          notify={notify}
        />
      ) : (
        <ArchivedStage
          view={view}
          onEditTags={() => setStep("tagging")}
          onOpenChat={openChat}
        />
      )}

      {/* 作业历史（§4.5）：按状态筛选/搜索，失败可复制错误/重试，完成可查看产物 */}
      <Card className="p-4">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="text-sm font-semibold">作业历史</h3>
          <NativeSelect value={jobFilter} onChange={(e) => setJobFilter(e.target.value)} className="h-7 text-xs" aria-label="作业状态筛选">
            <option value="all">全部状态</option>
            <option value="queued">排队中</option>
            <option value="running">运行中</option>
            <option value="complete">完成</option>
            <option value="failed">失败</option>
          </NativeSelect>
          <Input value={jobQuery} onChange={(e) => setJobQuery(e.target.value)} placeholder="搜索作业…" className="h-7 w-44 text-xs" />
          <span className="ml-auto text-[11px] text-muted-foreground">共 {(view.job_history || []).length} 条</span>
        </div>
        <div className="mt-2 space-y-1">
          {jobRows.length === 0 ? <p className="py-3 text-center text-xs text-muted-foreground">暂无匹配作业</p> : null}
          {jobRows.map((r) => (
            <div key={r.id} className="flex flex-wrap items-center gap-2 rounded-lg border px-2.5 py-1.5 text-xs">
              <Badge variant={r.status === "failed" ? "destructive" : r.status === "running" ? "secondary" : "outline"}>{r.status}</Badge>
              <span className="font-medium">{r.label}</span>
              <span className="min-w-0 flex-1 truncate text-muted-foreground">{r.detail || r.error || ""}</span>
              {r.status === "failed" ? (
                <>
                  <Button type="button" size="xs" variant="ghost" onClick={() => { try { navigator.clipboard.writeText(r.error || r.detail || ""); notify("错误已复制"); } catch { notify("复制失败，请手动选中错误文本"); } }}>复制错误</Button>
                  <Button type="button" size="xs" variant="outline" onClick={() => load().catch((e) => notify(e.message))}>重试</Button>
                </>
              ) : null}
              {r.status === "queued" && r.id.startsWith("queue:") ? (
                <Button type="button" size="xs" variant="ghost" onClick={async () => { const qid = r.id.slice(6); const next = await studioPost<WpDetail>("pipeline/queue-remove", { id: wid, queue_id: qid }); applyView(next); notify("队列项已移除"); }}>移除</Button>
              ) : null}
            </div>
          ))}
        </div>
      </Card>

      {/* Interactive Simulator Modal */}
      <DialogModal
        open={simOpen}
        onOpenChange={setSimOpen}
        title={`${rec.plan.title} · 桌面模拟器`}
        wide
      >
        {view.preview_url ? (
          <iframe
            title="桌面模拟器"
            src={view.preview_url}
            className="pl-sim-frame h-[78vh] w-full rounded-lg border bg-zinc-950"
          />
        ) : null}
      </DialogModal>

      {/* Image Zoom Lightbox */}
      <DialogModal
        open={Boolean(zoomItem)}
        onOpenChange={(o) => !o && setZoomItem(null)}
        title={zoomItem?.title || "查看画面"}
        wide
      >
        {zoomItem ? (
          <img src={zoomItem.url} alt={zoomItem.title} className="mx-auto max-h-[78vh] rounded-lg object-contain" />
        ) : null}
      </DialogModal>

      {/* Brief Export Modal */}
      <DialogModal
        open={Boolean(briefModal)}
        onOpenChange={(o) => !o && setBriefModal(null)}
        title={briefModal?.title || "任务说明"}
        wide
      >
        {briefModal ? <Textarea rows={18} readOnly value={briefModal.text} className="font-mono text-xs" /> : null}
      </DialogModal>
    </div>
  );
}

/* ==================== Step 1: 规划与结构化属性 ==================== */
function PlanningStage({
  view,
  registerFlush,
  onUpdated,
  onOpenChat,
  notify,
}: {
  view: WpDetail;
  registerFlush: (fn: () => Promise<void>) => void;
  onUpdated: (v: WpDetail, next?: StageKey) => void;
  onOpenChat: () => void;
  notify: (m: string) => void;
}) {
  const rec = view.record;
  const tax = view.taxonomy;
  const [attrs, setAttrs] = useState<WpAttributes>(rec.attributes);
  const [title, setTitle] = useState(rec.plan.title);
  const [subtitle, setSubtitle] = useState(rec.plan.subtitle);
  const [composition, setComposition] = useState(rec.plan.composition);
  const [motion, setMotion] = useState(rec.plan.motion);
  const [storyboard, setStoryboard] = useState(rec.plan.storyboard);
  const [linkages, setLinkages] = useState<string[]>(rec.plan.linkages.length ? rec.plan.linkages : [""]);
  const [refUrl, setRefUrl] = useState("");
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);

  // D-M9: when the user has unsaved edits, a poll/server refresh must not
  // clobber the form. Skip syncing fields while dirty (the parent view/token
  // still advances via applyView); clear dirty only on explicit save.
  useEffect(() => {
    if (dirty) return;
    setAttrs(rec.attributes);
    setTitle(rec.plan.title);
    setSubtitle(rec.plan.subtitle);
    setComposition(rec.plan.composition);
    setMotion(rec.plan.motion);
    setStoryboard(rec.plan.storyboard);
    setLinkages(rec.plan.linkages.length ? rec.plan.linkages : [""]);
  }, [view.token]);

  const buildPayload = () => ({
    attributes: attrs,
    plan: {
      title: title.trim(),
      subtitle: subtitle.trim(),
      composition: composition.trim(),
      motion: motion.trim(),
      storyboard: storyboard.trim(),
      linkages: linkages.map((x) => x.trim()).filter(Boolean),
    },
  });

  useEffect(() => {
    registerFlush(async () => {
      if (!dirty) return;
      const saved = await studioPost<WpDetail>("pipeline/save-plan", {
        id: view.id,
        token: view.token,
        ...buildPayload(),
      });
      setDirty(false);
      onUpdated(saved);
    });
  });

  const toggleList = (list: string[], val: string) =>
    list.includes(val) ? (list.length > 1 ? list.filter((x) => x !== val) : list) : [...list, val];

  const draftRunning = rec.jobs.draft?.status === "running";

  return (
    <div className="space-y-5">
      {draftRunning ? (
        <div className="flex items-center justify-between rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-900">
          <span className="flex items-center gap-2">
            <Loader2 className="h-4 w-4 animate-spin" />
            {rec.jobs.draft.detail || "AI 正在起草规划与结构化属性…"}
          </span>
          <div className="flex items-center gap-2">
            <Button size="xs" variant="outline" onClick={onOpenChat}>
              查看过程
            </Button>
            <Button
              size="xs"
              variant="destructive"
              onClick={async () => {
                try {
                  const updated = await studioPost<WpDetail>("pipeline/cancel-turn", { id: view.id });
                  onUpdated(updated);
                  notify("已终止当前规划任务");
                } catch (e: any) {
                  notify(e.message);
                }
              }}
            >
              终止
            </Button>
          </div>
        </div>
      ) : null}

      <div className="grid gap-5 lg:grid-cols-[380px_1fr] items-start">
        {/* Left: Structured Attributes Card */}
        <Card>
          <CardHeader className="pb-3">
            <div className="flex items-center justify-between">
              <CardTitle>核心属性设定</CardTitle>
              <Badge variant="outline">点按即改</Badge>
            </div>
            <CardDescription>规划阶段即敲定渲染路线、情境联动与目标比例</CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="space-y-1.5">
              <label className="text-xs font-medium">渲染技术栈</label>
              <NativeSelect
                value={attrs.render_stack}
                onChange={(e) => {
                  setAttrs({ ...attrs, render_stack: e.target.value });
                  setDirty(true);
                }}
                className="w-full"
              >
                {tax.render_stacks.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.label}
                  </option>
                ))}
              </NativeSelect>
            </div>

            <div className="space-y-1.5">
              <label className="text-xs font-medium">题材分类</label>
              <div className="flex flex-wrap gap-1.5">
                {tax.categories.map((c) => (
                  <Button
                    key={c}
                    type="button"
                    size="xs"
                    data-pick-cat={c}
                    variant={attrs.category === c ? "default" : "outline"}
                    onClick={() => {
                      setAttrs({ ...attrs, category: c });
                      setDirty(true);
                    }}
                  >
                    {c}
                  </Button>
                ))}
              </div>
              <Input
                value={attrs.category}
                onChange={(e) => {
                  setAttrs({ ...attrs, category: e.target.value });
                  setDirty(true);
                }}
                placeholder="自定义题材分类"
                className="h-8 text-xs"
              />
            </div>

            <div className="space-y-1.5">
              <label className="text-xs font-medium">艺术风格</label>
              <div className="flex flex-wrap gap-1.5">
                {tax.art_styles.map((s) => (
                  <Button
                    key={s}
                    type="button"
                    size="xs"
                    data-pick-style={s}
                    variant={attrs.art_style === s ? "default" : "outline"}
                    onClick={() => {
                      setAttrs({ ...attrs, art_style: s });
                      setDirty(true);
                    }}
                  >
                    {s}
                  </Button>
                ))}
              </div>
              <Input
                value={attrs.art_style}
                onChange={(e) => {
                  setAttrs({ ...attrs, art_style: e.target.value });
                  setDirty(true);
                }}
                placeholder="自定义画面风格"
                className="h-8 text-xs"
              />
            </div>

            <div className="space-y-1.5">
              <label className="text-xs font-medium">主交互模式</label>
              <div className="flex flex-wrap gap-1.5">
                {tax.interaction_modes.map((m) => (
                  <Button
                    key={m.id}
                    type="button"
                    size="xs"
                    variant={attrs.interaction_mode === m.id ? "default" : "outline"}
                    onClick={() => {
                      setAttrs({ ...attrs, interaction_mode: m.id });
                      setDirty(true);
                    }}
                  >
                    {m.label}
                  </Button>
                ))}
              </div>
            </div>

            <div className="space-y-1.5">
              <label className="text-xs font-medium">六路实时情境联动（多选）</label>
              <div className="flex flex-wrap gap-1.5">
                {tax.capabilities.map((c) => (
                  <Button
                    key={c.id}
                    type="button"
                    size="xs"
                    data-toggle-cap={c.id}
                    variant={attrs.capabilities.includes(c.id) ? "default" : "outline"}
                    onClick={() => {
                      setAttrs({ ...attrs, capabilities: toggleList(attrs.capabilities, c.id) });
                      setDirty(true);
                    }}
                  >
                    {c.label}
                  </Button>
                ))}
              </div>
            </div>

            <div className="space-y-1.5">
              <label className="text-xs font-medium">目标适配画幅比例（多选）</label>
              <div className="flex flex-wrap gap-1.5">
                {tax.aspects.map((a) => (
                  <Button
                    key={a.id}
                    type="button"
                    size="xs"
                    variant={attrs.target_aspects.includes(a.id) ? "default" : "outline"}
                    onClick={() => {
                      setAttrs({ ...attrs, target_aspects: toggleList(attrs.target_aspects, a.id) });
                      setDirty(true);
                    }}
                  >
                    {a.id} · {a.orientation}
                  </Button>
                ))}
              </div>
            </div>

            <div className="space-y-1.5">
              <label className="text-xs font-medium">情绪基调</label>
              <div className="flex flex-wrap gap-1.5">
                {tax.moods.map((m) => (
                  <Button
                    key={m}
                    type="button"
                    size="xs"
                    variant={attrs.mood === m ? "default" : "outline"}
                    onClick={() => {
                      setAttrs({ ...attrs, mood: m });
                      setDirty(true);
                    }}
                  >
                    {m}
                  </Button>
                ))}
              </div>
            </div>

            <div className="flex items-center justify-between rounded-lg border p-3">
              <div className="space-y-0.5">
                <div className="text-xs font-medium">同时生成关键动作图</div>
                <div className="text-[11px] text-muted-foreground">动态分镜较复杂时建议开启</div>
              </div>
              <Switch
                checked={attrs.requires_action_image}
                onCheckedChange={(v) => {
                  setAttrs({ ...attrs, requires_action_image: v });
                  setDirty(true);
                }}
              />
            </div>
          </CardContent>
        </Card>

        {/* Right: Creative Spec & Optional References */}
        <div className="space-y-5">
          <Card>
            <CardHeader className="flex-row items-center justify-between space-y-0 pb-3">
              <div>
                <CardTitle>画面与动态规划</CardTitle>
                <CardDescription className="mt-1">可直接修改文字，或用右下角 AI 对话面板多轮打磨</CardDescription>
              </div>
              <Button
                type="button"
                variant={dirty ? "default" : "outline"}
                size="sm"
                disabled={saving}
                onClick={async () => {
                  setSaving(true);
                  try {
                    const saved = await studioPost<WpDetail>("pipeline/save-plan", {
                      id: view.id,
                      token: view.token,
                      ...buildPayload(),
                    });
                    setDirty(false);
                    onUpdated(saved);
                    notify("规划与属性已保存");
                  } catch (e: any) {
                    notify(e.message);
                  } finally {
                    setSaving(false);
                  }
                }}
              >
                {dirty ? "保存手动修改 ●" : "保存修改"}
              </Button>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="grid gap-3 sm:grid-cols-[1fr_1.5fr]">
                <div className="space-y-1.5">
                  <label className="text-xs font-medium">壁纸名称</label>
                  <Input
                    name="title"
                    value={title}
                    onChange={(e) => {
                      setTitle(e.target.value);
                      setDirty(true);
                    }}
                  />
                </div>
                <div className="space-y-1.5">
                  <label className="text-xs font-medium">一句话卖点（副标题）</label>
                  <Input
                    name="subtitle"
                    value={subtitle}
                    onChange={(e) => {
                      setSubtitle(e.target.value);
                      setDirty(true);
                    }}
                  />
                </div>
              </div>

              <div className="space-y-1.5">
                <label className="text-xs font-medium">桌面构图与多比例取景（视线焦点、时钟与图标避让）</label>
                <Textarea
                  rows={4}
                  value={composition}
                  onChange={(e) => {
                    setComposition(e.target.value);
                    setDirty(true);
                  }}
                />
              </div>

              <div className="space-y-2">
                <label className="text-xs font-medium">动态反馈与待机节奏</label>
                <Textarea
                  rows={3}
                  value={motion}
                  onChange={(e) => {
                    setMotion(e.target.value);
                    setDirty(true);
                  }}
                />
                <div className="space-y-2 pt-1">
                  <div className="text-xs text-muted-foreground">核心交互联动（触发 → 可见反馈 → 结束状态）：</div>
                  {linkages.map((line, idx) => (
                    <div key={idx} className="flex items-center gap-2">
                      <Input
                        value={line}
                        onChange={(e) => {
                          const next = [...linkages];
                          next[idx] = e.target.value;
                          setLinkages(next);
                          setDirty(true);
                        }}
                        placeholder="例如：轻触小猫 → 翻身抖落云朵微粒 → 1.2s 后回落趴卧呼吸"
                      />
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        onClick={() => {
                          const next = linkages.filter((_, i) => i !== idx);
                          setLinkages(next.length ? next : [""]);
                          setDirty(true);
                        }}
                      >
                        <X className="h-4 w-4" />
                      </Button>
                    </div>
                  ))}
                  {linkages.length < 4 ? (
                    <Button
                      type="button"
                      variant="outline"
                      size="xs"
                      onClick={() => {
                        setLinkages([...linkages, ""]);
                        setDirty(true);
                      }}
                    >
                      <Plus className="h-3 w-3" /> 添加一条联动
                    </Button>
                  ) : null}
                </div>
              </div>

              <div className="space-y-1.5">
                <label className="text-xs font-medium">转场分镜与独立素材清单</label>
                <Textarea
                  rows={3}
                  value={storyboard}
                  onChange={(e) => {
                    setStoryboard(e.target.value);
                    setDirty(true);
                  }}
                />
              </div>
            </CardContent>
          </Card>

          <Card>
            <CardHeader className="flex-row items-center justify-between space-y-0 pb-3">
              <div>
                <CardTitle>参考资料（选填）</CardTitle>
                <CardDescription className="mt-1">支持粘贴 B 站 / 小红书 / 网页链接自动抽帧，或上传本地参考图</CardDescription>
              </div>
              <Button variant="outline" size="xs" asChild>
                <label className="cursor-pointer">
                  <Upload className="h-3.5 w-3.5" /> 上传参考图
                  <input
                    type="file"
                    accept="image/png,image/jpeg,image/webp"
                    hidden
                    onChange={async (e) => {
                      const f = e.target.files?.[0];
                      if (!f) return;
                      try {
                        const content = await encodeLocalFile(f);
                        const next = await studioPost<WpDetail>("pipeline/upload-reference", {
                          id: view.id,
                          token: view.token,
                          title: f.name,
                          content,
                        });
                        onUpdated(next);
                        notify("参考图已上传");
                      } catch (err: any) {
                        notify(err.message);
                      }
                    }}
                  />
                </label>
              </Button>
            </CardHeader>
            <CardContent className="space-y-3">
              <form
                className="flex gap-2"
                onSubmit={async (e) => {
                  e.preventDefault();
                  if (!refUrl.trim()) return;
                  try {
                    const next = await studioPost<WpDetail>("pipeline/add-reference", {
                      id: view.id,
                      token: view.token,
                      url: refUrl.trim(),
                    });
                    setRefUrl("");
                    onUpdated(next);
                    notify("参考链接已添加");
                  } catch (err: any) {
                    notify(err.message);
                  }
                }}
              >
                <Input
                  value={refUrl}
                  onChange={(e) => setRefUrl(e.target.value)}
                  placeholder="粘贴作品或视频链接…"
                />
                <Button type="submit" variant="secondary">
                  添加
                </Button>
              </form>

              {rec.plan.references.length > 0 ? (
                <div className="grid gap-2 sm:grid-cols-2">
                  {rec.plan.references.map((r, idx) => {
                    const rf = r.url ? view.reference_frames?.[r.url] : null;
                    const thumb = r.image
                      ? resolveMedia(r.image)
                      : rf?.frames?.[0]?.image
                      ? resolveMedia(rf.frames[0].image)
                      : "";
                    return (
                      <div key={idx} className="flex items-center gap-2.5 rounded-lg border p-2.5 text-xs">
                        {thumb ? (
                          <img src={thumb} alt="" referrerPolicy="no-referrer" className="h-11 w-11 rounded object-cover shrink-0" />
                        ) : null}
                        <div className="min-w-0 flex-1">
                          {r.url ? (
                            <a
                              href={r.url}
                              target="_blank"
                              rel="noreferrer"
                              className="block truncate font-medium hover:underline"
                            >
                              {r.title || rf?.title || r.url} ↗
                            </a>
                          ) : (
                            <div className="truncate font-medium">{r.title || "本地参考图"}</div>
                          )}
                          <div className="truncate text-muted-foreground">
                            {r.borrow || (rf?.status === "ready" ? `已提取 ${rf.frames.length} 帧` : "参考素材")}
                          </div>
                        </div>
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon"
                          onClick={async () => {
                            const next = await studioPost<WpDetail>("pipeline/remove-reference", {
                              id: view.id,
                              token: view.token,
                              index: idx,
                            });
                            onUpdated(next);
                          }}
                        >
                          <X className="h-3.5 w-3.5" />
                        </Button>
                      </div>
                    );
                  })}
                </div>
              ) : null}
            </CardContent>
          </Card>
        </div>
      </div>

      {/* Clean Stage Footer */}
      <Card className="p-4 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          <span>想让 AI 帮你改构图或属性？</span>
          <Button type="button" variant="secondary" size="xs" onClick={onOpenChat}>
            <Sparkles className="h-3 w-3" /> 打开 AI 对话面板
          </Button>
        </div>
        <Button
          type="button"
          data-approve-plan
          disabled={saving || draftRunning}
          onClick={async () => {
            setSaving(true);
            try {
              const saved = await studioPost<WpDetail>("pipeline/save-plan", {
                id: view.id,
                token: view.token,
                ...buildPayload(),
              });
              const approved = await studioPost<WpDetail>("pipeline/approve-plan", {
                id: view.id,
                token: saved.token,
              });
              notify("规划已确认，进入概念图阶段");
              onUpdated(approved, "concept");
            } catch (err: any) {
              notify(err.message);
            } finally {
              setSaving(false);
            }
          }}
        >
          确认规划，生成概念图 →
        </Button>
      </Card>
    </div>
  );
}

/* ==================== Step 2: 概念图确认 ==================== */
function ConceptStage({
  view,
  onUpdated,
  onOpenChat,
  onZoom,
  onViewBrief,
  notify,
}: {
  view: WpDetail;
  onUpdated: (v: WpDetail, next?: StageKey) => void;
  onOpenChat: () => void;
  onZoom: (title: string, url: string) => void;
  onViewBrief: () => void;
  notify: (m: string) => void;
}) {
  const rec = view.record;
  const job = rec.jobs.concept;
  const [overlay, setOverlay] = useState(true);
  const [manualOpen, setManualOpen] = useState(false);
  const [busy, setBusy] = useState(false);

  const currentConcepts = rec.concepts
    .filter((c) => c.plan_digest === rec.plan_digest)
    .sort((a, b) => (a.role === "概念图" ? -1 : b.role === "概念图" ? 1 : 0));
  const hasMain = currentConcepts.some((c) => c.role === "概念图");

  return (
    <div className="space-y-5">
      {job.status === "running" ? (
        <div className="flex items-center justify-between rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-900">
          <span className="flex items-center gap-2">
            <Loader2 className="h-4 w-4 animate-spin" />
            {job.detail || "AI 正在根据确认规划绘制概念图…"}
          </span>
          <div className="flex items-center gap-2">
            <Button size="xs" variant="outline" onClick={onOpenChat}>
              查看绘制过程
            </Button>
            <Button
              size="xs"
              variant="destructive"
              onClick={async () => {
                try {
                  const updated = await studioPost<WpDetail>("pipeline/cancel-turn", { id: view.id });
                  onUpdated(updated);
                  notify("已终止当前制图任务");
                } catch (e: any) {
                  notify(e.message);
                }
              }}
            >
              终止
            </Button>
          </div>
        </div>
      ) : null}

      <Card>
        <CardHeader className="flex-row flex-wrap items-center justify-between gap-4 space-y-0">
          <div>
            <CardTitle>竖屏桌面概念预览</CardTitle>
            <CardDescription className="mt-1">核对主体构图、色彩氛围，以及与系统时钟、图标层的遮挡关系</CardDescription>
          </div>
          <label className="flex items-center gap-2 text-xs font-medium cursor-pointer">
            <Switch checked={overlay} onCheckedChange={setOverlay} />
            <span>叠加模拟时钟与桌面图标层</span>
          </label>
        </CardHeader>
        <CardContent className="space-y-6">
          {currentConcepts.length > 0 ? (
            <div className="flex flex-wrap justify-center gap-8 py-4">
              {currentConcepts.map((c, idx) => (
                <div key={idx} className="flex flex-col items-center gap-2.5">
                  <div
                    onClick={() => onZoom(c.title, resolveMedia(c.image))}
                    className="pl-phone-frame relative w-[268px] aspect-[9/19.5] cursor-zoom-in overflow-hidden rounded-[28px] border-[6px] border-zinc-900 bg-zinc-950 shadow-xl"
                  >
                    <img src={resolveMedia(c.image)} alt={c.title} className="h-full w-full object-cover" />
                    {overlay ? (
                      <div className="pointer-events-none absolute inset-0 flex flex-col justify-between p-5 pt-7 text-white drop-shadow">
                        <div className="text-center">
                          <div className="text-4xl font-semibold tracking-tight">09:41</div>
                          <div className="text-[11px] opacity-90">11月25日 星期三</div>
                        </div>
                        <div className="space-y-3">
                          <div className="grid grid-cols-4 gap-3">
                            {[0, 1, 2, 3].map((n) => (
                              <span key={n} className="aspect-square rounded-xl border border-white/40 bg-white/25 backdrop-blur-sm" />
                            ))}
                          </div>
                          <div className="grid grid-cols-4 gap-3 rounded-2xl bg-black/30 p-2.5 backdrop-blur-md">
                            {[0, 1, 2, 3].map((n) => (
                              <span key={n} className="aspect-square rounded-xl border border-white/40 bg-white/25" />
                            ))}
                          </div>
                        </div>
                      </div>
                    ) : null}
                  </div>
                  <div className="flex items-center gap-1.5">
                    <Badge variant="outline">
                      {c.role} · V{c.plan_version}
                    </Badge>
                    {view.image_service.enabled && job.status !== "running" ? (
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        disabled={busy}
                        onClick={async () => {
                          setBusy(true);
                          try {
                            const next = await studioPost<WpDetail>("pipeline/generate-concept", {
                              id: view.id,
                              token: view.token,
                              role: c.role,
                            });
                            notify(`已启动「${c.role}」同步重绘`);
                            onUpdated(next);
                          } catch (e: any) {
                            notify(e.message);
                          } finally {
                            setBusy(false);
                          }
                        }}
                        title={`以最新设定重绘这张${c.role}`}
                      >
                        <RefreshCw className="h-3 w-3" /> 重绘此张
                      </Button>
                    ) : null}
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <div className="py-12 text-center space-y-3">
              <p className="text-sm text-muted-foreground">
                {job.status === "running"
                  ? "正在生成本版概念预览图，完成后自动显示…"
                  : view.image_service.enabled
                  ? "当前版本尚无概念图。"
                  : view.image_service.reason}
              </p>
              {view.image_service.enabled && job.status !== "running" ? (
                <Button
                  disabled={busy}
                  onClick={async () => {
                    setBusy(true);
                    try {
                      const next = await studioPost<WpDetail>("pipeline/generate-concept", {
                        id: view.id,
                        token: view.token,
                      });
                      onUpdated(next);
                    } catch (e: any) {
                      notify(e.message);
                    } finally {
                      setBusy(false);
                    }
                  }}
                >
                  立即让 AI 生成概念图
                </Button>
              ) : null}
            </div>
          )}

          <Collapsible open={manualOpen} onOpenChange={setManualOpen}>
            <div className="rounded-lg border">
              <CollapsibleTrigger asChild>
                <button
                  type="button"
                  className="flex w-full items-center justify-between px-4 py-2.5 text-xs font-medium text-muted-foreground hover:text-foreground"
                >
                  <span>手动接管选项（上传本地画稿 / 单张补生 / 导出制图指令）</span>
                  <ChevronDown className={cn("h-4 w-4 transition-transform", manualOpen && "rotate-180")} />
                </button>
              </CollapsibleTrigger>
              <CollapsibleContent>
                <div className="flex flex-wrap items-center gap-2 border-t px-4 py-3">
                  {(["概念图", "动作图"] as const).map((role) => (
                    <Button key={role} variant="outline" size="xs" asChild>
                      <label className="cursor-pointer">
                        <Upload className="h-3.5 w-3.5" /> 上传{role}
                        <input
                          type="file"
                          data-upload-concept={role}
                          accept="image/png,image/jpeg,image/webp"
                          hidden
                          onChange={async (e) => {
                            const f = e.target.files?.[0];
                            if (!f) return;
                            try {
                              const content = await encodeLocalFile(f);
                              const next = await studioPost<WpDetail>("pipeline/upload-concept", {
                                id: view.id,
                                token: view.token,
                                role,
                                title: f.name,
                                content,
                              });
                              onUpdated(next);
                              notify(`已载入本地${role}`);
                            } catch (err: any) {
                              notify(err.message);
                            }
                          }}
                        />
                      </label>
                    </Button>
                  ))}
                  <Button type="button" variant="outline" size="xs" onClick={onViewBrief}>
                    <FileText className="h-3.5 w-3.5" /> 查看制图指令稿
                  </Button>
                </div>
              </CollapsibleContent>
            </div>
          </Collapsible>
        </CardContent>
      </Card>

      <Card className="p-4 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          <span>若画面色彩或姿态有偏差：</span>
          <Button type="button" variant="secondary" size="xs" onClick={onOpenChat}>
            <Sparkles className="h-3 w-3" /> 打开 AI 对话重绘
          </Button>
        </div>
        <Button
          type="button"
          data-approve-concept
          disabled={!hasMain || busy || job.status === "running"}
          onClick={async () => {
            setBusy(true);
            try {
              const next = await studioPost<WpDetail>("pipeline/approve-concept", {
                id: view.id,
                token: view.token,
              });
              notify("已确认画面并启动独立工作树编码实施");
              onUpdated(next, "implementation");
            } catch (e: any) {
              notify(e.message);
            } finally {
              setBusy(false);
            }
          }}
        >
          确认画面，开始编码实施 →
        </Button>
      </Card>
    </div>
  );
}

/* ==================== Step 3: 实施与全客观自动测试 ==================== */
function ImplementationStage({
  view,
  onUpdated,
  onOpenSim,
  onOpenChat,
  onZoom,
  onViewBrief,
  notify,
}: {
  view: WpDetail;
  onUpdated: (v: WpDetail, next?: StageKey) => void;
  onOpenSim: () => void;
  onOpenChat: () => void;
  onZoom: (title: string, url: string) => void;
  onViewBrief: () => void;
  notify: (m: string) => void;
}) {
  const rec = view.record;
  const deliv = rec.delivery;
  const sim = view.checks_detail?.simulator || {};
  const dev = view.checks_detail?.device || {};
  const [runningMode, setRunningMode] = useState<string>("");
  const [manualOpen, setManualOpen] = useState(false);
  const [adbDevices, setAdbDevices] = useState<{ serial: string; model: string; wireless: boolean }[]>([]);
  const [selectedSerial, setSelectedSerial] = useState<string>("");
  const [wifiOpen, setWifiOpen] = useState(false);
  const [wifiAddr, setWifiAddr] = useState("");
  const [pairAddr, setPairAddr] = useState("");
  const [pairCode, setPairCode] = useState("");

  const refreshDevices = () => {
    studioGet<{ devices: { serial: string; model: string; wireless: boolean }[] }>("pipeline/adb-devices")
      .then((res) => {
        const list = res.devices || [];
        setAdbDevices(list);
        if (list.length > 0 && !list.some((d) => d.serial === selectedSerial)) {
          setSelectedSerial(list[0].serial);
        }
      })
      .catch(() => {});
  };

  useEffect(() => {
    refreshDevices();
  }, [view.id]);

  const readyForTagging =
    deliv.verified &&
    (sim.status === "passed" || dev.status === "passed" || deliv.manual_override?.status === "passed");

  const renderStatus = (st?: string) => {
    if (st === "passed") return <Badge variant="success">✓ 自动测试通过</Badge>;
    if (st === "failed") return <Badge variant="warning">✕ 测试未通过</Badge>;
    if (st === "unavailable") return <Badge variant="outline">待连接测试环境</Badge>;
    return <Badge variant="secondary">{deliv.verified ? "待运行自动测试" : "等待签名包"}</Badge>;
  };

  const runCheck = async (mode: "simulator" | "device") => {
    setRunningMode(mode);
    try {
      const fresh = await studioPost<WpDetail>("pipeline/run-check", {
        id: view.id,
        mode,
        retry: true,
        serial: mode === "device" ? selectedSerial : "",
      });
      const st = fresh.checks_detail?.[mode]?.status;
      notify(st === "passed" ? "测试通过！" : fresh.checks_detail?.[mode]?.detail || "测试已执行");
      onUpdated(fresh, fresh.record.stage === "tagging" ? "tagging" : undefined);
    } catch (e: any) {
      notify(e.message);
    } finally {
      setRunningMode("");
    }
  };

  return (
    <div className="space-y-5">
      {rec.jobs.build?.status === "running" ? (
        <div className="flex items-center justify-between rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-900">
          <span className="flex items-center gap-2">
            <Loader2 className="h-4 w-4 animate-spin" />
            {rec.jobs.build.detail || "AI 正在独立工作树编写代码并打包…"}
          </span>
          <div className="flex items-center gap-2">
            <Button size="xs" variant="outline" onClick={onOpenChat}>
              查看实时编码日志
            </Button>
            <Button
              size="xs"
              variant="destructive"
              onClick={async () => {
                try {
                  const updated = await studioPost<WpDetail>("pipeline/cancel-turn", { id: view.id });
                  onUpdated(updated);
                  notify("已终止当前编码任务");
                } catch (e: any) {
                  notify(e.message);
                }
              }}
            >
              终止
            </Button>
          </div>
        </div>
      ) : null}

      <div className="grid gap-4 lg:grid-cols-3">
        {/* Card 1: Package Verification */}
        <Card className="flex flex-col">
          <CardHeader className="pb-3">
            <CardTitle>1. 编译打包与验签</CardTitle>
            <CardDescription>WWPK v2 单文件加密签名校验</CardDescription>
          </CardHeader>
          <CardContent className="flex-1 space-y-3">
            {deliv.verified ? (
              <>
                <div className="flex flex-wrap items-center gap-2">
                  <Badge variant="success">VALID_WWPK_V2</Badge>
                  <span className="text-xs font-medium">{humanBytes(deliv.size_bytes)}</span>
                  <code className="rounded bg-muted px-1.5 py-0.5 text-[11px]">
                    {deliv.manifest.scene_type || "webgl_shader"}
                  </code>
                </div>
                <p className="text-xs text-muted-foreground font-mono">SHA: {deliv.sha.slice(0, 18)}…</p>
                <div className="flex flex-wrap gap-2 pt-2">
                  {view.preview_url ? (
                    <Button size="sm" data-play-pkg onClick={onOpenSim}>
                      <Play className="h-3.5 w-3.5" /> 打开模拟器试玩
                    </Button>
                  ) : null}
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={async () => {
                      const fresh = await studioPost<WpDetail>("pipeline/rescan-delivery", { id: view.id });
                      onUpdated(fresh);
                      notify("已重新扫描本地产物");
                    }}
                  >
                    <RefreshCw className="h-3.5 w-3.5" /> 重扫产物
                  </Button>
                </div>
              </>
            ) : (
              <div className="space-y-3">
                <p className="text-xs text-muted-foreground">
                  尚未发现已验签的 <code>{view.id}.wwp.webp</code> 成品包。
                </p>
                <div className="flex flex-wrap gap-2">
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={async () => {
                      const fresh = await studioPost<WpDetail>("pipeline/rescan-delivery", { id: view.id });
                      onUpdated(fresh);
                      notify("已扫描工作树目录");
                    }}
                  >
                    扫描工作树产物
                  </Button>
                  <Button size="sm" variant="secondary" asChild>
                    <label className="cursor-pointer">
                      <Upload className="h-3.5 w-3.5" /> 导入签名包
                      <input
                        type="file"
                        data-upload-pkg
                        accept=".webp,image/webp"
                        hidden
                        onChange={async (e) => {
                          const f = e.target.files?.[0];
                          if (!f) return;
                          try {
                            const content = await encodeLocalFile(f);
                            const fresh = await studioPost<WpDetail>("pipeline/upload-package", {
                              id: view.id,
                              token: view.token,
                              content,
                            });
                            notify("签名包已导入并验签通过");
                            onUpdated(fresh);
                          } catch (err: any) {
                            notify(err.message);
                          }
                        }}
                      />
                    </label>
                  </Button>
                </div>
              </div>
            )}
          </CardContent>
        </Card>

        {/* Card 2: Multi-Aspect Simulator Check */}
        <Card className="flex flex-col">
          <CardHeader className="flex-row items-start justify-between space-y-0 pb-3">
            <div className="space-y-1">
              <CardTitle>2. 多比例模拟器测试</CardTitle>
              <CardDescription>自动验证四种画幅、翻页与熄屏恢复</CardDescription>
            </div>
            {deliv.verified ? (
              <Button
                size="xs"
                variant="outline"
                data-run-check="simulator"
                disabled={runningMode === "simulator"}
                onClick={() => runCheck("simulator")}
              >
                {runningMode === "simulator" ? <Loader2 className="h-3 w-3 animate-spin" /> : "重测模拟器"}
              </Button>
            ) : null}
          </CardHeader>
          <CardContent className="flex-1 space-y-3">
            <div className="flex flex-wrap items-center gap-1.5">
              {renderStatus(sim.status)}
              {sim.metrics?.scroll_delta !== undefined ? (
                <Badge variant="outline" className="text-[10px]">
                  划屏视差 Δ {sim.metrics.scroll_delta}
                </Badge>
              ) : null}
              {sim.metrics?.idle_delta !== undefined ? (
                <Badge variant="outline" className="text-[10px]">
                  待机流动 Δ {sim.metrics.idle_delta}
                </Badge>
              ) : null}
            </div>
            <p className="text-xs text-muted-foreground leading-relaxed">
              {sim.detail || "自动采集 9:20、9:16、1:1、20:9 四种屏幕比例实测画面并核对零脚本异常。"}
            </p>
            {sim.images?.length ? (
              <div className="grid grid-cols-2 gap-2 pt-1">
                {sim.images.map((img, idx) => {
                  const src = `/studio-api/pipeline/evidence/${encodeURIComponent(view.id)}/${encodeURIComponent(
                    sim.sha || ""
                  )}/simulator/${encodeURIComponent(sim.run || "")}/${encodeURIComponent(img)}`;
                  const cap = viewportCaption(sim.sizes?.[idx] || img);
                  return (
                    <button
                      key={idx}
                      type="button"
                      onClick={() => onZoom(cap, src)}
                      className="rounded-md border bg-muted/30 p-1.5 text-center hover:border-foreground/40"
                    >
                      <img src={src} alt={cap} loading="lazy" className="h-24 w-full rounded bg-zinc-950 object-contain" />
                      <span className="mt-1 block truncate text-[10px] text-muted-foreground">{cap}</span>
                    </button>
                  );
                })}
              </div>
            ) : null}
          </CardContent>
        </Card>

        {/* Card 3: Real Android Device Hot-Push Check (USB & Wireless ADB) */}
        <Card className="flex flex-col">
          <CardHeader className="flex-row items-start justify-between space-y-0 pb-3">
            <div className="space-y-1">
              <CardTitle>3. Android 真机自动实测</CardTitle>
              <CardDescription>支持无线调试与有线 ADB 热投递诊断</CardDescription>
            </div>
            {deliv.verified ? (
              <Button
                size="xs"
                variant="outline"
                data-run-check="device"
                disabled={runningMode === "device"}
                onClick={() => runCheck("device")}
              >
                {runningMode === "device" ? <Loader2 className="h-3 w-3 animate-spin" /> : "自动推包实测"}
              </Button>
            ) : null}
          </CardHeader>
          <CardContent className="flex-1 space-y-3">
            {/* Live Connected Handset Status */}
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border bg-muted/40 px-2.5 py-1.5 text-xs">
              {adbDevices.length > 0 ? (
                adbDevices.length === 1 ? (
                  <span className="inline-flex items-center gap-1.5 font-medium text-emerald-700 dark:text-emerald-400">
                    <span className="h-2 w-2 rounded-full bg-emerald-500" />
                    {adbDevices[0].model} ({adbDevices[0].wireless ? `无线 ${adbDevices[0].serial}` : `USB ${adbDevices[0].serial}`})
                  </span>
                ) : (
                  <NativeSelect
                    value={selectedSerial}
                    onChange={(e) => setSelectedSerial(e.target.value)}
                    className="h-7 flex-1 text-xs"
                  >
                    {adbDevices.map((d) => (
                      <option key={d.serial} value={d.serial}>
                        {d.model} · {d.wireless ? "无线" : "USB"} {d.serial}
                      </option>
                    ))}
                  </NativeSelect>
                )
              ) : (
                <span className="text-muted-foreground">暂未检测到在线设备</span>
              )}
              <div className="flex items-center gap-1">
                <Button type="button" variant="ghost" size="xs" onClick={refreshDevices} title="刷新设备列表">
                  <RefreshCw className="h-3 w-3" />
                </Button>
                <Button type="button" variant="ghost" size="xs" onClick={() => setWifiOpen(!wifiOpen)}>
                  <Wifi className="h-3 w-3" /> 无线连接
                </Button>
              </div>
            </div>

            {wifiOpen ? (
              <form
                className="space-y-2 rounded-lg border bg-card p-2.5 text-xs"
                onSubmit={async (e) => {
                  e.preventDefault();
                  if (!wifiAddr.trim()) return;
                  setRunningMode("wifi");
                  try {
                    const res = await studioPost<{ message: string; devices: any[] }>("pipeline/adb-connect", {
                      address: wifiAddr.trim(),
                      pair_address: pairAddr.trim(),
                      pair_code: pairCode.trim(),
                    });
                    setAdbDevices(res.devices || []);
                    if (res.devices?.[0]) setSelectedSerial(res.devices[0].serial);
                    setWifiOpen(false);
                    notify(res.message || "无线调试已连接");
                  } catch (err: any) {
                    notify(err.message);
                  } finally {
                    setRunningMode("");
                  }
                }}
              >
                <Input
                  value={wifiAddr}
                  onChange={(e) => setWifiAddr(e.target.value)}
                  placeholder="无线调试 IP:端口（如 192.168.31.38:42171）"
                  className="h-8 text-xs"
                  required
                />
                <div className="grid grid-cols-2 gap-1.5">
                  <Input
                    value={pairAddr}
                    onChange={(e) => setPairAddr(e.target.value)}
                    placeholder="配对 IP:端口（首次选填）"
                    className="h-8 text-xs"
                  />
                  <Input
                    value={pairCode}
                    onChange={(e) => setPairCode(e.target.value)}
                    placeholder="6位配对码（选填）"
                    className="h-8 text-xs"
                  />
                </div>
                <Button type="submit" size="xs" className="w-full" disabled={runningMode === "wifi"}>
                  {runningMode === "wifi" ? <Loader2 className="h-3 w-3 animate-spin" /> : "连接无线设备"}
                </Button>
              </form>
            ) : null}

            <div className="flex items-center gap-2">
              {renderStatus(dev.status)}
              {dev.device ? <span className="text-xs text-muted-foreground">{dev.device}</span> : null}
            </div>
            <p className="text-xs text-muted-foreground leading-relaxed">
              {dev.detail || "支持无线调试（Wi-Fi ADB）或 USB 连接，无需手工填表或预先装包，自动热投递并采样实机截图与崩溃日志。"}
            </p>
            {deliv.verified ? (
              <Button
                size="xs"
                variant="secondary"
                disabled={runningMode === "push"}
                onClick={async () => {
                  setRunningMode("push");
                  try {
                    const res = await studioPost<{ pushed: { device: string } }>("pipeline/push-device", {
                      id: view.id,
                      serial: selectedSerial,
                    });
                    notify(`已通过无线/ADB 热推送至 ${res.pushed.device} 并调起预览页`);
                  } catch (e: any) {
                    notify(e.message);
                  } finally {
                    setRunningMode("");
                  }
                }}
              >
                <Smartphone className="h-3.5 w-3.5" /> 仅推送到手机亲自把玩
              </Button>
            ) : null}
            {dev.images?.length ? (
              <div className="pt-1">
                {dev.images.map((img, idx) => {
                  const src = `/studio-api/pipeline/evidence/${encodeURIComponent(view.id)}/${encodeURIComponent(
                    dev.sha || ""
                  )}/device/${encodeURIComponent(dev.run || "")}/${encodeURIComponent(img)}`;
                  const cap = `${dev.device || "真机"} (${dev.sizes?.[idx] || ""})`;
                  return (
                    <button
                      key={idx}
                      type="button"
                      onClick={() => onZoom(cap, src)}
                      className="w-full rounded-md border bg-muted/30 p-1.5 text-center hover:border-foreground/40"
                    >
                      <img src={src} alt={cap} loading="lazy" className="h-28 w-full rounded bg-zinc-950 object-contain" />
                      <span className="mt-1 block truncate text-[10px] text-muted-foreground">{cap}</span>
                    </button>
                  );
                })}
              </div>
            ) : null}
          </CardContent>
        </Card>
      </div>

      {/* Collapsible Manual Escape Hatch */}
      <Collapsible open={manualOpen} onOpenChange={setManualOpen}>
        <Card>
          <CollapsibleTrigger asChild>
            <button
              type="button"
              className="flex w-full items-center justify-between p-4 text-xs font-medium text-muted-foreground hover:text-foreground"
            >
              <span>手动接管与人工兜底选项（本地导入包 / 查看交接单 / 人工确认放行）</span>
              <ChevronDown className={cn("h-4 w-4 transition-transform", manualOpen && "rotate-180")} />
            </button>
          </CollapsibleTrigger>
          <CollapsibleContent>
            <div className="flex flex-wrap items-center gap-2 border-t p-4">
              <Button variant="outline" size="xs" asChild>
                <label className="cursor-pointer">
                  <Upload className="h-3.5 w-3.5" /> 手动导入 .wwp.webp
                  <input
                    type="file"
                    accept=".webp,image/webp"
                    hidden
                    onChange={async (e) => {
                      const f = e.target.files?.[0];
                      if (!f) return;
                      try {
                        const content = await encodeLocalFile(f);
                        const fresh = await studioPost<WpDetail>("pipeline/upload-package", {
                          id: view.id,
                          token: view.token,
                          content,
                        });
                        notify("签名包已导入");
                        onUpdated(fresh);
                      } catch (err: any) {
                        notify(err.message);
                      }
                    }}
                  />
                </label>
              </Button>
              <Button variant="outline" size="xs" onClick={onViewBrief}>
                <FileText className="h-3.5 w-3.5" /> 查看开发交接规格单
              </Button>
              {deliv.verified ? (
                <Button
                  variant="secondary"
                  size="xs"
                  onClick={async () => {
                    const next = await studioPost<WpDetail>("pipeline/manual-override", {
                      id: view.id,
                      token: view.token,
                      status: "passed",
                      note: "人工确认通过",
                    });
                    notify("已进入标签与比例定稿阶段");
                    onUpdated(next, "tagging");
                  }}
                >
                  人工确认通过（进入打标）
                </Button>
              ) : null}
            </div>
          </CollapsibleContent>
        </Card>
      </Collapsible>

      <Card className="p-4 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          <span>试玩后想调整动态细节？</span>
          <Button type="button" variant="secondary" size="xs" onClick={onOpenChat}>
            <Sparkles className="h-3 w-3" /> 打开 AI 对话返修代码
          </Button>
        </div>
        <Button type="button" disabled={!readyForTagging} onClick={() => onUpdated(view, "tagging")}>
          前往标签与比例定稿 →
        </Button>
      </Card>
    </div>
  );
}

/* ==================== Step 4: 标签与画面比例定稿 ==================== */
function TaggingStage({
  view,
  onUpdated,
  onOpenChat,
  notify,
}: {
  view: WpDetail;
  onUpdated: (v: WpDetail, next?: StageKey) => void;
  onOpenChat: () => void;
  notify: (m: string) => void;
}) {
  const sim = view.checks_detail?.simulator || {};
  const [cat, setCat] = useState<WpCatalog>(view.record.catalog);
  const [inputs, setInputs] = useState<Record<string, string>>({
    style: "",
    subject: "",
    features: "",
    mood: "",
  });
  const [bundleApk, setBundleApk] = useState(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    setCat(view.record.catalog);
  }, [view.token]);

  const shotMap: Record<string, string> = {};
  const sizeToAspect: Record<string, string> = {
    "360x800": "9:20",
    "360x640": "9:16",
    "600x600": "1:1",
    "800x360": "16:9",
  };
  if (sim.status === "passed" && sim.images?.length) {
    sim.sizes?.forEach((sz, idx) => {
      const aid = sizeToAspect[sz];
      if (aid && sim.images?.[idx]) {
        shotMap[aid] = `/studio-api/pipeline/evidence/${encodeURIComponent(view.id)}/${encodeURIComponent(
          sim.sha || ""
        )}/simulator/${encodeURIComponent(sim.run || "")}/${encodeURIComponent(sim.images[idx])}`;
      }
    });
  }

  const addTag = (group: keyof WpCatalog["tags"], raw: string) => {
    const val = raw.trim().replace(/^#+/, "").trim();
    if (!val) return;
    if (!cat.tags[group].includes(val)) {
      setCat({
        ...cat,
        tags: { ...cat.tags, [group]: [...cat.tags[group], val] },
      });
    }
    setInputs({ ...inputs, [group]: "" });
  };

  const groups: { key: keyof WpCatalog["tags"]; label: string; placeholder: string }[] = [
    { key: "style", label: "艺术风格标签", placeholder: "输入风格按回车添加，如：手绘水彩" },
    { key: "subject", label: "题材分类标签", placeholder: "输入题材按回车添加，如：云端萌猫" },
    { key: "features", label: "互动与情境卖点标签", placeholder: "输入卖点按回车添加，如：桌面图标互动" },
    { key: "mood", label: "氛围与情绪标签", placeholder: "输入氛围词按回车添加，如：治愈助眠" },
  ];

  return (
    <div className="space-y-5">
      <Card>
        <CardHeader>
          <CardTitle>1. 适配画面比例定稿</CardTitle>
          <CardDescription>对照多比例实测截图，勾选正式对外标注支持的屏幕比例</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            {cat.supported_aspects.map((item, idx) => {
              const verified = item.verified || Boolean(shotMap[item.id]);
              return (
                <label
                  key={item.id}
                  className={cn(
                    "flex cursor-pointer flex-col gap-2 rounded-xl border p-3.5 transition-colors",
                    item.enabled ? "border-primary bg-primary/5" : "border-border bg-card"
                  )}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="flex items-center gap-2 text-sm font-semibold">
                      <Checkbox
                        checked={item.enabled}
                        onCheckedChange={(v) => {
                          const next = [...cat.supported_aspects];
                          next[idx] = { ...item, enabled: Boolean(v) };
                          setCat({ ...cat, supported_aspects: next });
                        }}
                      />
                      {item.id}
                    </span>
                    {verified ? <Badge variant="success">✓ 实测已过</Badge> : <Badge variant="outline">按规划</Badge>}
                  </div>
                  <span className="text-xs text-muted-foreground">{item.label}</span>
                  {shotMap[item.id] ? (
                    <img
                      src={shotMap[item.id]}
                      alt={item.label}
                      className="h-28 w-full rounded-md bg-zinc-950 object-contain"
                    />
                  ) : null}
                </label>
              );
            })}
          </div>

          <div className="space-y-1.5">
            <label className="text-xs font-medium">比例适配与取景说明</label>
            <Input
              value={cat.aspect_note}
              onChange={(e) => setCat({ ...cat, aspect_note: e.target.value })}
              placeholder="说明不同画面比例下的留白或自适应策略"
            />
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="flex-row items-center justify-between space-y-0">
          <div>
            <CardTitle>2. 作品多维标签定稿</CardTitle>
            <CardDescription className="mt-1">点击 × 移除标签，输入新词按 Enter 添加</CardDescription>
          </div>
          <Button type="button" variant="outline" size="xs" onClick={onOpenChat}>
            <Sparkles className="h-3 w-3" /> 让 AI 补充标签
          </Button>
        </CardHeader>
        <CardContent className="space-y-4">
          {groups.map((g) => (
            <div key={g.key} className="space-y-1.5">
              <label className="text-xs font-medium">{g.label}</label>
              <div className="flex flex-wrap items-center gap-1.5 rounded-lg border bg-background px-2.5 py-2">
                {cat.tags[g.key].map((t, ti) => (
                  <Badge key={ti} variant="secondary" className="gap-1 pr-1">
                    #{t}
                    <button
                      type="button"
                      onClick={() => {
                        const next = cat.tags[g.key].filter((_, i) => i !== ti);
                        setCat({ ...cat, tags: { ...cat.tags, [g.key]: next } });
                      }}
                      className="rounded hover:bg-muted p-0.5"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </Badge>
                ))}
                <input
                  data-add-tag={g.key}
                  value={inputs[g.key]}
                  onChange={(e) => setInputs({ ...inputs, [g.key]: e.target.value })}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === ",") {
                      e.preventDefault();
                      addTag(g.key, inputs[g.key]);
                    }
                  }}
                  onBlur={() => {
                    if (inputs[g.key].trim()) addTag(g.key, inputs[g.key]);
                  }}
                  placeholder={g.placeholder}
                  className="min-w-[180px] flex-1 bg-transparent text-xs focus:outline-none"
                />
              </div>
            </div>
          ))}
        </CardContent>
      </Card>

      <Card className="p-4 flex flex-wrap items-center justify-between gap-3">
        <label className="flex items-center gap-2 text-xs cursor-pointer">
          <Checkbox checked={bundleApk} onCheckedChange={(v) => setBundleApk(Boolean(v))} />
          <span>
            定稿时同步写入 APK 内置资源目录 (<code>assets/wallpapers/</code>)，默认归档至{" "}
            <code>samples/{view.id}.wwp.webp</code>
          </span>
        </label>
        <Button
          type="button"
          data-confirm-catalog
          disabled={saving}
          onClick={async () => {
            setSaving(true);
            try {
              const finalTags = { ...cat.tags };
              for (const k of ["style", "subject", "features", "mood"] as const) {
                const pending = inputs[k].trim().replace(/^#+/, "").trim();
                if (pending && !finalTags[k].includes(pending)) {
                  finalTags[k] = [...finalTags[k], pending];
                }
              }
              const archived = await studioPost<WpDetail>("pipeline/confirm-catalog", {
                id: view.id,
                token: view.token,
                catalog: { ...cat, tags: finalTags },
                bundle_in_apk: bundleApk,
              });
              notify("已完成标签与画面比例定稿，正式归档入库！");
              onUpdated(archived, "archived");
            } catch (e: any) {
              notify(e.message);
            } finally {
              setSaving(false);
            }
          }}
        >
          确认标签与适配，定稿入库 ✓
        </Button>
      </Card>
    </div>
  );
}

/* ==================== Step 5: 出厂铭牌 & 市场运营预留 ==================== */
function ArchivedStage({
  view,
  onEditTags,
  onOpenChat,
}: {
  view: WpDetail;
  onEditTags: () => void;
  onOpenChat: () => void;
}) {
  const cat = view.record.catalog;
  const enabledAspects = cat.supported_aspects.filter((a) => a.enabled);
  const allTags = Object.values(cat.tags).flat();

  return (
    <div className="space-y-5">
      <Card>
        <CardHeader className="flex-row flex-wrap items-start justify-between gap-4 space-y-0">
          <div>
            <CardTitle>已定稿出厂铭牌</CardTitle>
            <CardDescription className="mt-1">{cat.aspect_note}</CardDescription>
          </div>
          <div className="flex items-center gap-2">
            <Button variant="outline" size="xs" onClick={onOpenChat}>
              <Sparkles className="h-3 w-3" /> AI 对话微调标签
            </Button>
            <Button variant="secondary" size="xs" onClick={onEditTags}>
              手动修改标签或比例
            </Button>
          </div>
        </CardHeader>
        <CardContent className="space-y-3">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-xs font-medium mr-1">适配画幅：</span>
            {enabledAspects.map((a) => (
              <Badge key={a.id} variant="success">
                {a.id} · {a.label}
              </Badge>
            ))}
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-xs font-medium mr-1">作品标签：</span>
            {allTags.map((t, i) => (
              <Badge key={i} variant="secondary">
                #{t}
              </Badge>
            ))}
          </div>
          {cat.archived_paths?.length > 0 ? (
            <p className="text-xs text-muted-foreground pt-1">
              正式归档路径：{cat.archived_paths.map((p) => <code key={p} className="mr-2 rounded bg-muted px-1.5 py-0.5">{p}</code>)}
            </p>
          ) : null}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>市场运营工坊 · 视频与商品图（预留）</CardTitle>
          <CardDescription>
            已移除旧版冗长的排期与竞品手工表单；此模块预留承接后续规划的宣传短视频与商品详情图自动化管线。
          </CardDescription>
        </CardHeader>
        <CardContent>
          {view.marketing_files?.length > 0 ? (
            <div className="grid gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
              {view.marketing_files.map((f) => (
                <a
                  key={f.rel}
                  href={f.url}
                  target="_blank"
                  rel="noreferrer"
                  className="flex items-center justify-between rounded-lg border p-3 text-xs hover:bg-accent"
                >
                  <span className="truncate font-medium">{f.name}</span>
                  <span className="ml-2 shrink-0 text-muted-foreground">
                    {humanBytes(f.bytes)} <ArrowUpRight className="inline h-3 w-3" />
                  </span>
                </a>
              ))}
            </div>
          ) : (
            <div className="rounded-lg border border-dashed p-8 text-center text-xs text-muted-foreground">
              壁纸元数据、多比例实测截图与多维标签均已就绪，待下一阶段接入视频与商品图自动化导出。
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
