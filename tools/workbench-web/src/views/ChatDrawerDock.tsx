import React, { useEffect, useRef, useState } from "react";
import {
  CheckCircle2,
  Loader2,
  Maximize2,
  Minimize2,
  PanelRightClose,
  Pencil,
  Plus,
  Send,
  Sparkles,
  Square,
  Trash2,
  XCircle,
} from "lucide-react";
import { studioPost, type ChatScope, type WpDetail } from "@/lib/client";
import { cn, resolveMedia, shortTime } from "@/lib/helpers";
import { Badge, Button, Input, NativeSelect, Textarea } from "@/components/ui/primitives";
import { DialogModal } from "@/components/ui/overlays";

const SCOPE_LABELS: Record<ChatScope, string> = {
  planning: "① 规划",
  concept: "② 概念图",
  implementation: "③ 代码实施",
  tagging: "④ 标签比例",
};

const QUICK_PROMPTS: Record<ChatScope, string[]> = {
  planning: [
    "把主体焦点往下调一点，给顶部时钟留出更多空白",
    "增加陀螺仪重力视差与音乐律动能力",
    "将艺术风格改为赛璐璐 3D 动漫并适配 16:9 横屏",
  ],
  concept: [
    "整体光影色调再温暖治愈一点",
    "降低顶部背景对比度，避免干扰白色系统时钟",
    "让角色姿态更有互动呼吸感",
  ],
  implementation: [
    "改成卡纸层叠动效（美术风格不变），划屏时让多层水波交叠滑移表现流动感",
    "优化待机呼吸帧率与翻页落位缓冲手感",
    "调整桌面图标碰撞边界，避免遮挡角色面部",
  ],
  tagging: [
    "补充适合小红书搜索的 #治愈桌面 #动态萌宠 标签",
    "更新比例适配说明，强调全面屏与折叠屏取景优势",
  ],
};

export function ChatDrawerDock({
  view,
  open,
  onOpenChange,
  wide,
  onWideChange,
  defaultScope,
  beforeSend,
  onUpdated,
  onZoomImage,
  notify,
}: {
  view: WpDetail;
  open: boolean;
  onOpenChange: (o: boolean) => void;
  wide: boolean;
  onWideChange: (w: boolean) => void;
  defaultScope: ChatScope;
  beforeSend?: () => Promise<void>;
  onUpdated: (nextView: WpDetail, activeThreadId?: string) => void;
  onZoomImage: (title: string, url: string) => void;
  notify: (msg: string) => void;
}) {
  const threads = view.record.threads || [];
  const [selectedId, setSelectedId] = useState<string>(() => threads.at(-1)?.id || "@new");
  const [newScope, setNewScope] = useState<ChatScope>(defaultScope);
  const [draft, setDraft] = useState<string>("");
  const [sending, setSending] = useState<boolean>(false);
  const [stopping, setStopping] = useState<boolean>(false);
  const [renameOpen, setRenameOpen] = useState<boolean>(false);
  const [renameText, setRenameText] = useState<string>("");
  const scrollRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    setNewScope(defaultScope);
  }, [defaultScope]);

  useEffect(() => {
    if (selectedId !== "@new" && !threads.some((t) => t.id === selectedId)) {
      setSelectedId(threads.at(-1)?.id || "@new");
    }
  }, [view.id, threads.length]);

  const activeThread =
    selectedId === "@new" ? null : threads.find((t) => t.id === selectedId) || threads.at(-1) || null;
  const currentScope: ChatScope = activeThread ? activeThread.scope : newScope;
  const anyRunning = view.thread_running || threads.some((t) => t.status === "running");

  useEffect(() => {
    if (open && scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [open, activeThread?.id, activeThread?.messages.length, view.token]);

  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 136)}px`;
  }, [draft, open]);

  if (!open) {
    return (
      <Button
        type="button"
        data-open-drawer
        onClick={() => {
          if (!selectedId || (selectedId === "@new" && threads.length > 0)) {
            const match = [...threads].reverse().find((t) => t.scope === defaultScope) || threads.at(-1);
            if (match) setSelectedId(match.id);
          }
          onOpenChange(true);
        }}
        className="fixed bottom-6 right-7 z-30 h-11 rounded-full px-5 shadow-lg gap-2"
      >
        {anyRunning ? (
          <>
            <Loader2 className="h-4 w-4 animate-spin text-emerald-400" />
            <span>AI 正在修改…</span>
          </>
        ) : (
          <>
            <Sparkles className="h-4 w-4 text-emerald-400" />
            <span>AI 对话修改</span>
          </>
        )}
        {threads.length > 0 ? (
          <span className="ml-0.5 rounded-full bg-primary-foreground/20 px-2 py-0.5 text-xs">
            {threads.length}
          </span>
        ) : null}
      </Button>
    );
  }

  const submitChat = async (e: React.FormEvent) => {
    e.preventDefault();
    const message = draft.trim();
    if (!message || sending || activeThread?.status === "running") return;
    setSending(true);
    try {
      if (beforeSend) await beforeSend();
      const res = await studioPost<{ thread_id: string; view: WpDetail }>("pipeline/chat", {
        id: view.id,
        thread_id: activeThread ? activeThread.id : "",
        scope: currentScope,
        message,
      });
      setDraft("");
      setSelectedId(res.thread_id);
      onUpdated(res.view, res.thread_id);
    } catch (err: any) {
      notify(err.message);
    } finally {
      setSending(false);
    }
  };

  const stopTurn = async (targetTid?: string) => {
    const tid = targetTid ?? activeThread?.id ?? "";
    if (stopping) return;
    setStopping(true);
    try {
      const updated = await studioPost<WpDetail>("pipeline/cancel-turn", {
        id: view.id,
        thread_id: tid,
      });
      onUpdated(updated, tid || undefined);
      notify("已终止当前会话任务");
    } catch (err: any) {
      notify(err.message);
    } finally {
      setStopping(false);
    }
  };

  const deleteActiveThread = async () => {
    if (!activeThread) return;
    try {
      const targetId = activeThread.id;
      const updated = await studioPost<WpDetail>("pipeline/delete-thread", {
        id: view.id,
        thread_id: targetId,
      });
      const remaining = updated.record.threads || [];
      setSelectedId(remaining.at(-1)?.id || "@new");
      onUpdated(updated);
      notify("已移除该对话标签页");
    } catch (err: any) {
      notify(err.message);
    }
  };

  return (
    <>
      <aside
        aria-label="AI 对话与修改过程侧边栏"
        className={cn(
          "pl-chat-drawer fixed right-0 top-14 bottom-0 z-30 flex flex-col border-l bg-background shadow-2xl transition-all",
          wide ? "w-full sm:w-[560px]" : "w-full sm:w-[420px]"
        )}
      >
        {/* Top Header Bar */}
        <div className="flex h-11 shrink-0 items-center justify-between gap-2 border-b bg-muted/30 px-3.5">
          <div className="flex items-center gap-1.5 text-xs font-semibold">
            <Sparkles className="h-3.5 w-3.5 text-emerald-600" />
            <span>AI 协作对话</span>
            {threads.length > 0 ? (
              <Badge variant="secondary" className="px-1.5 py-0 text-[10px]">
                {threads.length}
              </Badge>
            ) : null}
          </div>
          <div className="flex items-center gap-1">
            {activeThread ? (
              <>
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  onClick={() => {
                    setRenameText(activeThread.title);
                    setRenameOpen(true);
                  }}
                  title="重命名当前线程"
                >
                  <Pencil className="h-3 w-3" /> 重命名
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="h-7 w-7 text-muted-foreground hover:text-destructive"
                  onClick={deleteActiveThread}
                  title="关闭并移除当前对话线程（若在运行会自动终止）"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </Button>
              </>
            ) : null}
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="h-7 w-7"
              onClick={() => onWideChange(!wide)}
              title={wide ? "恢复标准侧栏宽度" : "加宽侧边对话框"}
            >
              {wide ? <Minimize2 className="h-3.5 w-3.5" /> : <Maximize2 className="h-3.5 w-3.5" />}
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="xs"
              data-close-drawer
              onClick={() => onOpenChange(false)}
              title="收起侧边对话框"
            >
              <PanelRightClose className="h-3.5 w-3.5" /> 收起
            </Button>
          </div>
        </div>

        {/* Thread Tabs Strip */}
        <div
          role="tablist"
          aria-label="对话线程标签页"
          className="flex shrink-0 items-end gap-1 overflow-x-auto border-b bg-muted/50 px-2.5 pt-1.5"
        >
          {threads.map((th) => {
            const isSelected = activeThread?.id === th.id;
            return (
              <button
                key={th.id}
                type="button"
                role="tab"
                aria-selected={isSelected}
                onClick={() => setSelectedId(th.id)}
                className={cn(
                  "inline-flex shrink-0 items-center gap-1.5 rounded-t-md border border-b-0 px-2.5 py-1.5 text-xs font-medium transition-colors",
                  isSelected
                    ? "border-border bg-background text-foreground shadow-sm relative top-[1px]"
                    : "border-transparent bg-muted/60 text-muted-foreground hover:bg-muted hover:text-foreground"
                )}
              >
                {th.status === "running" ? (
                  <Loader2 className="h-3 w-3 animate-spin text-emerald-600" />
                ) : null}
                <span className="rounded bg-secondary px-1 py-0.5 text-[10px] text-secondary-foreground">
                  {SCOPE_LABELS[th.scope]?.split(" ")[0] || "①"}
                </span>
                <span className="max-w-[132px] truncate">{th.title}</span>
              </button>
            );
          })}
          <button
            type="button"
            data-new-thread
            onClick={() => {
              setSelectedId("@new");
              setNewScope(defaultScope);
              setTimeout(() => inputRef.current?.focus(), 20);
            }}
            className={cn(
              "mb-1 inline-flex shrink-0 items-center gap-1 rounded-md border border-dashed px-2 py-1 text-xs transition-colors",
              !activeThread
                ? "border-primary bg-background font-medium text-foreground"
                : "border-border text-muted-foreground hover:text-foreground"
            )}
          >
            <Plus className="h-3 w-3" /> 新建对话
          </button>
        </div>

        {/* Vertical Conversation & Live Modification Stream */}
        <div ref={scrollRef} className="flex-1 overflow-y-auto bg-muted/15 p-4 space-y-3.5">
          {!activeThread || activeThread.messages.length === 0 ? (
            <div className="flex h-full flex-col items-center justify-center text-center px-3 gap-3.5">
              <div className="space-y-1">
                <p className="text-sm font-semibold">
                  新建「{SCOPE_LABELS[currentScope]}」对话线程
                </p>
                <p className="text-xs text-muted-foreground leading-relaxed">
                  在下方输入修改想法，AI 会在侧栏实时展示上下文读取、执行步骤与前后对比摘要，左侧主界面同步更新。
                </p>
              </div>
              <div className="flex flex-col w-full gap-1.5">
                {(QUICK_PROMPTS[currentScope] || QUICK_PROMPTS.planning).map((p) => (
                  <button
                    key={p}
                    type="button"
                    onClick={() => {
                      setDraft(p);
                      inputRef.current?.focus();
                    }}
                    className="rounded-lg border bg-card px-3 py-2 text-left text-xs text-muted-foreground transition-colors hover:border-foreground/30 hover:text-foreground"
                  >
                    “{p}”
                  </button>
                ))}
              </div>
            </div>
          ) : (
            activeThread.messages.map((m, idx) => {
              if (m.role === "user") {
                return (
                  <div key={m.id} className="flex justify-end">
                    <div className="max-w-[86%] rounded-2xl rounded-br-sm bg-primary px-3.5 py-2.5 text-xs leading-relaxed text-primary-foreground shadow-sm">
                      <p className="whitespace-pre-wrap">{m.content}</p>
                      <span className="mt-1 block text-right text-[10px] opacity-70">
                        {shortTime(m.at)}
                      </span>
                    </div>
                  </div>
                );
              }
              const isLatest = idx === activeThread.messages.length - 1;
              return (
                <div key={m.id} className="flex justify-start">
                  <div
                    className={cn(
                      "w-full rounded-2xl rounded-tl-sm border bg-card p-3.5 shadow-sm space-y-2.5",
                      m.status === "failed" && "border-destructive/40 bg-destructive/5"
                    )}
                  >
                    {m.steps?.length > 0 ? (
                      <details
                        open={m.status === "running" || isLatest}
                        className="rounded-lg border bg-muted/40 px-2.5 py-2 text-xs"
                      >
                        <summary className="flex cursor-pointer items-center justify-between gap-1.5 font-medium text-foreground">
                          <span className="flex items-center gap-1.5">
                            {m.status === "running" ? (
                              <>
                                <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-emerald-600" />
                                <span>正在执行修改（第 {m.steps.length} 步）…</span>
                              </>
                            ) : m.status === "failed" ? (
                              <>
                                <XCircle className="h-3.5 w-3.5 shrink-0 text-destructive" />
                                <span>执行中断（共 {m.steps.length} 步）</span>
                              </>
                            ) : (
                              <>
                                <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-600" />
                                <span>修改过程记录（共 {m.steps.length} 步）</span>
                              </>
                            )}
                          </span>
                          {m.status === "running" ? (
                            <Button
                              type="button"
                              size="xs"
                              variant="destructive"
                              disabled={stopping}
                              onClick={(e) => {
                                e.preventDefault();
                                e.stopPropagation();
                                stopTurn(activeThread.id);
                              }}
                              className="h-6 px-2 text-[11px]"
                            >
                              <Square className="h-2.5 w-2.5 fill-current" /> 终止
                            </Button>
                          ) : null}
                        </summary>
                        <ul className="mt-2 space-y-1.5 border-t pt-2 text-[11px] text-muted-foreground">
                          {m.steps.map((s, si) => (
                            <li key={si} className="flex items-baseline gap-1.5">
                              <span className="font-semibold text-foreground">
                                {s.status === "running" ? "⟳" : s.status === "failed" ? "✕" : "✓"}
                              </span>
                              <span className="flex-1 break-words">{s.text}</span>
                              <time className="shrink-0 text-[10px] opacity-70">{shortTime(s.at)}</time>
                            </li>
                          ))}
                        </ul>
                      </details>
                    ) : null}

                    {m.content ? (
                      <p className="whitespace-pre-wrap text-xs leading-relaxed text-foreground">
                        {m.content}
                      </p>
                    ) : null}

                    {m.changes?.length > 0 ? (
                      <div className="flex flex-wrap gap-1.5">
                        {m.changes.map((ch, ci) => {
                          const isEvo = Boolean(ch.skill_id || ch.label.startsWith("🧬"));
                          return (
                            <Badge
                              key={ci}
                              variant={isEvo ? "outline" : "success"}
                              onClick={
                                isEvo
                                  ? () => {
                                      window.location.hash = "#skills";
                                    }
                                  : undefined
                              }
                              title={isEvo ? "点击查看已沉淀的自进化 Skill 准则与子手册" : undefined}
                              className={cn(
                                "pl-change-badge font-normal text-[11px] whitespace-normal text-left",
                                isEvo &&
                                  "cursor-pointer border-emerald-500/40 bg-emerald-500/10 text-emerald-700 hover:bg-emerald-500/20 dark:text-emerald-300"
                              )}
                            >
                              <strong className="font-semibold shrink-0">{ch.label}</strong>
                              <span className="line-clamp-1">{ch.detail}</span>
                            </Badge>
                          );
                        })}
                      </div>
                    ) : null}

                    {m.images?.length > 0 ? (
                      <div className="flex flex-wrap gap-2 pt-1">
                        {m.images.map((im, ii) => (
                          <img
                            key={ii}
                            src={resolveMedia(im)}
                            alt="生成画面"
                            onClick={() => onZoomImage("对话生成的画面", resolveMedia(im))}
                            className="h-28 cursor-zoom-in rounded-md border object-cover"
                          />
                        ))}
                      </div>
                    ) : null}
                  </div>
                </div>
              );
            })
          )}
        </div>

        {/* Bottom Vertical Composer */}
        <form onSubmit={submitChat} className="pl-drawer-composer shrink-0 border-t bg-card p-3 space-y-2">
          <div className="flex items-center justify-between gap-2">
            <NativeSelect
              value={currentScope}
              disabled={Boolean(activeThread)}
              onChange={(e) => setNewScope(e.target.value as ChatScope)}
              title={activeThread ? "当前线程已绑定阶段；点「＋ 新建对话」可切换目标阶段" : "选择本次修改的目标阶段"}
              className="h-7 px-2 py-0 text-xs"
            >
              {(Object.entries(SCOPE_LABELS) as [ChatScope, string][]).map(([k, v]) => (
                <option key={k} value={k}>
                  作用阶段：{v}
                </option>
              ))}
            </NativeSelect>
            <span className="text-[11px] text-muted-foreground">Enter 发送 · Shift+Enter 换行</span>
          </div>
          <div className="flex items-end gap-2">
            <Textarea
              ref={inputRef}
              name="chat_message"
              rows={2}
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  e.currentTarget.form?.requestSubmit();
                }
              }}
              placeholder="输入修改想法（动效导演拆解执行 · 共性问题自动沉淀进 Skill）…"
              className="min-h-[54px] max-h-36 flex-1 resize-none py-2 text-xs leading-relaxed"
            />
            {activeThread?.status === "running" ? (
              <Button
                type="button"
                variant="destructive"
                size="sm"
                data-stop-turn
                className="h-9 shrink-0"
                disabled={stopping}
                onClick={() => stopTurn(activeThread.id)}
              >
                <Square className="h-3 w-3 fill-current" /> {stopping ? "终止中…" : "停止"}
              </Button>
            ) : (
              <Button
                type="submit"
                size="sm"
                className="h-9 shrink-0"
                disabled={!draft.trim() || sending}
              >
                <Send className="h-3.5 w-3.5" /> 发送
              </Button>
            )}
          </div>
        </form>
      </aside>

      <DialogModal open={renameOpen} onOpenChange={setRenameOpen} title="重命名对话线程">
        <form
          className="space-y-4"
          onSubmit={async (e) => {
            e.preventDefault();
            if (!activeThread || !renameText.trim()) return;
            try {
              const updated = await studioPost<WpDetail>("pipeline/rename-thread", {
                id: view.id,
                thread_id: activeThread.id,
                title: renameText.trim(),
              });
              setRenameOpen(false);
              onUpdated(updated, activeThread.id);
            } catch (err: any) {
              notify(err.message);
            }
          }}
        >
          <Input value={renameText} onChange={(e) => setRenameText(e.target.value)} maxLength={60} required />
          <div className="flex justify-end">
            <Button type="submit" size="sm">
              保存标题
            </Button>
          </div>
        </form>
      </DialogModal>
    </>
  );
}
