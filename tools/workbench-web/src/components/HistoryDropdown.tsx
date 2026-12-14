import * as React from "react";
import * as DropdownMenuPrimitive from "@radix-ui/react-dropdown-menu";
import { History, MoreHorizontal, Pin, PinOff, Plus, Search } from "lucide-react";
import { Badge, Button, Input } from "@/components/ui/primitives";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/overlays";
import type { ConversationSummary, WpSummary } from "@/lib/client";
import { cn, shortDate } from "@/lib/helpers";

/**
 * 历史下拉（前端重构痛点三，§3.3/§7.4）：主区左上角小图标唤出的 Popover，
 * 内含会话区 + 在研壁纸区 + 新建对话；数据由 ChatView 经 props 供给
 * （conversations / works 均为 react-query 既有数据），本组件不发请求。
 *
 * - 焦点模型：roving tabindex 于行 <button>（搜索框 ↓ / Tab 进首行，
 *   ↑↓ 环绕移行只调内容容器 scrollTop，Enter 选中关下拉回入口按钮）；
 *   DOM 序唯一一套（§3.3 [B5']）：
 *   搜索框 → 会话行 → 在研行 → ⋯ 按钮(tabIndex=-1，Menu/Shift+F10/Alt+↓ 呼出)
 *   → 归档复选框(histShowArchived，进 Tab 序) → 新建对话按钮（末尾）。
 * - ⋯ 二级菜单基座为 @radix-ui/react-dropdown-menu（§3.3 [B5'']）：
 *   外层 Popover onInteractOutside 只豁免 role="menu" 容器；
 *   四操作全部 inline（无 window.prompt/confirm）：置顶即时开关，
 *   改名菜单内文本框（onSelect preventDefault 留在菜单内并自动获焦，
 *   Enter 提交、Esc 逐层退），归档/删除菜单内二次确认行。
 * - 归档过滤 histShowArchived 与 @面板的 includeArchived 互不干扰（§3.3 [B5]）。
 */

export interface HistoryDropdownProps {
  conversations: ConversationSummary[];
  works: WpSummary[];
  activeConvId: string;
  activeWid: string;
  hasActiveQuestion: boolean;
  onSelectConversation: (c: ConversationSummary) => void;
  onSelectWork: (w: WpSummary) => void;
  onNewConversation: () => void;
  onPinConversation: (c: ConversationSummary) => Promise<void> | void;
  onRenameConversation: (c: ConversationSummary, title: string) => Promise<void> | void;
  onArchiveConversation: (c: ConversationSummary, archived: boolean) => Promise<void> | void;
  onDeleteConversation: (c: ConversationSummary) => Promise<void> | void;
}

type RowKind = "conv" | "work";
interface FlatRow { kind: RowKind; id: string }

function scrollRowIntoView(container: HTMLElement | null, row: HTMLElement | null | undefined) {
  if (!container || !row) return;
  const optTop = row.offsetTop;
  const optBottom = optTop + row.offsetHeight;
  if (optTop < container.scrollTop) container.scrollTop = optTop;
  else if (optBottom > container.scrollTop + container.clientHeight) {
    container.scrollTop = optBottom - container.clientHeight;
  }
}

export function HistoryDropdown(props: HistoryDropdownProps) {
  const triggerRef = React.useRef<HTMLButtonElement | null>(null);
  const searchRef = React.useRef<HTMLInputElement | null>(null);
  const scrollBoxRef = React.useRef<HTMLDivElement | null>(null);
  const rowRefs = React.useRef<Map<string, HTMLButtonElement>>(new Map());
  const menuButtonRefs = React.useRef<Map<string, HTMLButtonElement>>(new Map());
  const [open, setOpen] = React.useState(false);
  const [query, setQuery] = React.useState("");
  const [focusIdx, setFocusIdx] = React.useState(0);
  const [histShowArchived, setHistShowArchived] = React.useState(false);
  const [editingId, setEditingId] = React.useState<string | null>(null);
  const [openMenuId, setOpenMenuId] = React.useState<string | null>(null);
  const [editTitle, setEditTitle] = React.useState("");
  const [confirmAction, setConfirmAction] = React.useState<{ id: string; kind: "archive" | "delete" } | null>(null);

  const q = query.trim().toLowerCase();
  const visibleConvs = React.useMemo(() => {
    let list = props.conversations.filter((c) => histShowArchived || !c.archived);
    if (q) list = list.filter((c) => c.title.toLowerCase().includes(q));
    const pinned = list.filter((c) => c.pinned);
    const rest = list.filter((c) => !c.pinned);
    return [...pinned, ...rest];
  }, [props.conversations, histShowArchived, q]);

  const visibleWorks = React.useMemo(() => {
    let list = props.works.filter((w) => w.stage !== "archived");
    if (q) list = list.filter((w) => `${w.title} ${w.subtitle} ${w.id}`.toLowerCase().includes(q));
    return list.slice(0, 8);
  }, [props.works, q]);

  const flatRows = React.useMemo<FlatRow[]>(() => {
    const rows: FlatRow[] = [];
    for (const c of visibleConvs) rows.push({ kind: "conv", id: c.id });
    for (const w of visibleWorks) rows.push({ kind: "work", id: w.id });
    return rows;
  }, [visibleConvs, visibleWorks]);

  const clampIdx = React.useCallback(
    (idx: number) => (flatRows.length ? ((idx % flatRows.length) + flatRows.length) % flatRows.length : 0),
    [flatRows.length]
  );

  React.useEffect(() => { setFocusIdx(0); }, [query, histShowArchived, open]);

  const focusRow = React.useCallback((idx: number) => {
    const next = clampIdx(idx);
    setFocusIdx(next);
    const fid = flatRows[next]?.id;
    window.requestAnimationFrame(() => {
      const el = fid ? rowRefs.current.get(fid) : null;
      el?.focus({ preventScroll: true });
      scrollRowIntoView(scrollBoxRef.current, el);
    });
  }, [clampIdx, flatRows]);

  const handleRowKeyDown = (e: React.KeyboardEvent, idx: number, r: FlatRow) => {
    // Alt+↓ 呼出 ⋯ 必须先于普通 ↓ 分支判定（§3.3/§7.4），否则被移行吞掉。
    if (e.key === "Menu" || (e.shiftKey && e.key === "F10") || (e.altKey && e.key === "ArrowDown")) {
      e.preventDefault();
      setOpenMenuId(r.id);
    } else if (e.key === "ArrowDown") { e.preventDefault(); focusRow(idx + 1); }
    else if (e.key === "ArrowUp") { e.preventDefault(); focusRow(idx - 1); }
    else if (e.key === "Enter") {
      e.preventDefault();
      selectRow(r);
    }
  };

  const selectRow = (r: FlatRow) => {
    if (r.kind === "conv") {
      const c = props.conversations.find((x) => x.id === r.id);
      if (c) props.onSelectConversation(c);
    } else {
      const w = props.works.find((x) => x.id === r.id);
      if (w) props.onSelectWork(w);
    }
    setOpen(false);
    window.requestAnimationFrame(() => triggerRef.current?.focus({ preventScroll: true }));
  };

  const handleActionKeyDown = (e: React.KeyboardEvent, idx: number) => {
    if (e.key === "Enter") { e.preventDefault(); }
  };

  return (
    <Popover
      open={open}
      onOpenChange={(v) => {
        setOpen(v);
        if (!v) { setEditingId(null); setConfirmAction(null); setOpenMenuId(null); }
      }}
    >
      <PopoverTrigger asChild>
        <Button
          ref={triggerRef}
          type="button"
          variant="ghost"
          size="icon-sm"
          className="h-7 w-7 shrink-0 border bg-background shadow-sm"
          aria-label="历史对话与在研壁纸"
          aria-haspopup="dialog"
          title="历史对话与在研壁纸"
          onClick={() => { setQuery(""); setEditingId(null); setConfirmAction(null); }}
        >
          <History className="h-4 w-4" />
        </Button>
      </PopoverTrigger>
      <PopoverContent
        side="bottom"
        align="start"
        sideOffset={8}
        collisionPadding={8}
        onOpenAutoFocus={(e) => { e.preventDefault(); window.requestAnimationFrame(() => searchRef.current?.focus({ preventScroll: true })); }}
        onEscapeKeyDown={(e) => {
          // inline 编辑时 Esc 由输入框先取消编辑（逐层退第一层）；菜单单独打开时由菜单自身层处理，外层兜底不先行关闭。
          if (editingId) { e.preventDefault(); setEditingId(null); }
          else if (openMenuId) { e.preventDefault(); setOpenMenuId(null); }
        }}
        onCloseAutoFocus={(e) => { e.preventDefault(); triggerRef.current?.focus({ preventScroll: true }); }}
        onInteractOutside={(e: any) => {
          const t = (e.detail?.originalEvent?.target ?? e.target) as HTMLElement | null;
          if (t?.closest?.('[role="menu"]')) e.preventDefault();
        }}
        className="w-[min(var(--pop-w),calc(100vw-16px))] max-h-[var(--pop-max-h)] overflow-hidden rounded-xl border bg-popover p-0 text-popover-foreground shadow-lg outline-none"
      >
        <div className="flex items-center gap-2 border-b px-3 py-2">
          <Search className="h-4 w-4 shrink-0 text-muted-foreground" />
          <Input
            ref={searchRef}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "ArrowDown" || e.key === "Tab") {
                e.preventDefault();
                const curIdx = flatRows.findIndex((r) => r.kind === "conv" && r.id === props.activeConvId);
                focusRow(curIdx >= 0 ? curIdx : 0);
              }
            }}
            placeholder="搜索对话标题 / 作品标题…"
            aria-label="搜索历史对话与在研壁纸"
            className="h-8 flex-1 border-0 shadow-none focus-visible:ring-0"
          />
        </div>

        <div ref={scrollBoxRef} className="max-h-[calc(var(--pop-max-h)-7.5rem)] overflow-y-auto p-2" data-history-scroll>
          <p className="px-1.5 pb-1 text-[11px] font-medium text-muted-foreground">对话</p>
          {visibleConvs.length === 0 ? (
            <p className="px-2 py-2 text-xs text-muted-foreground">{props.conversations.length === 0 ? "暂无已保存对话" : "没有匹配的对话"}</p>
          ) : null}
          {visibleConvs.map((c, ci) => {
            const flatIdx = flatRows.findIndex((r) => r.kind === "conv" && r.id === c.id);
            const isEditing = editingId === c.id;
            const isConfirming = confirmAction?.id === c.id;
            return (
              <div
                key={c.id}
                className={cn("group rounded-lg border px-2 py-1.5 text-xs", props.activeConvId === c.id && "border-primary bg-primary/5", flatIdx === focusIdx && "border-primary/60")}
              >
                <div className="flex items-center gap-1">
                  <button
                    ref={(el) => { if (el) rowRefs.current.set(c.id, el); else rowRefs.current.delete(c.id); }}
                    type="button"
                    tabIndex={flatIdx === focusIdx ? 0 : -1}
                    className="flex min-w-0 flex-1 items-center gap-1.5 text-left font-medium focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                    onClick={() => selectRow({ kind: "conv", id: c.id })}
                    onFocus={() => setFocusIdx(flatIdx)}
                    onKeyDown={(e) => handleRowKeyDown(e, flatIdx, { kind: "conv", id: c.id })}
                  >
                    <span className="min-w-0 flex-1 truncate">{c.title}</span>
                    {c.pinned ? <Pin className="h-3 w-3 shrink-0" /> : null}
                    {(c.pending_count || 0) > 0 ? <Badge variant="destructive" className="shrink-0">等你拍板</Badge> : null}
                    {props.activeConvId === c.id && props.hasActiveQuestion ? <Badge variant="outline" className="shrink-0">等你选择</Badge> : null}
                  </button>

                  <DropdownMenuPrimitive.Root open={openMenuId === c.id} onOpenChange={(v) => setOpenMenuId(v ? c.id : null)}>
                    <DropdownMenuPrimitive.Trigger asChild>
                      <Button
                        ref={(el) => { if (el) menuButtonRefs.current.set(c.id, el); else menuButtonRefs.current.delete(c.id); }}
                        type="button"
                        variant="ghost"
                        size="icon-sm"
                        className="h-6 w-6 shrink-0 opacity-70 hover:opacity-100"
                        tabIndex={-1}
                        aria-label={`对话「${c.title}」的操作`}
                        title="更多操作（置顶 / 改名 / 归档 / 删除）"
                        onKeyDown={(e) => { handleActionKeyDown(e, flatIdx); if (e.key === "Menu" || (e.shiftKey && e.key === "F10") || (e.altKey && e.key === "ArrowDown")) { e.preventDefault(); setOpenMenuId(c.id); } }}
                      >
                        <MoreHorizontal className="h-3.5 w-3.5" />
                      </Button>
                    </DropdownMenuPrimitive.Trigger>
                    <DropdownMenuPrimitive.Portal>
                      <DropdownMenuPrimitive.Content
                        data-history-menu
                        onEscapeKeyDown={(e) => {
                          // §3.3 [R-5]：编辑态 Esc 先取消编辑（逐层退），阻止菜单先行关闭。
                          if (editingId === c.id) { e.preventDefault(); setEditingId(null); }
                        }}
                        side="bottom"
                        align="end"
                        sideOffset={4}
                        collisionPadding={8}
                        loop
                        className="z-[var(--pop-z)] min-w-44 rounded-lg border bg-popover p-1 text-popover-foreground shadow-lg outline-none"
                        onCloseAutoFocus={(e) => { e.preventDefault(); menuButtonRefs.current.get(c.id)?.focus({ preventScroll: true }); }}
                      >
                        <DropdownMenuPrimitive.Item
                          className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 text-xs outline-none focus:bg-accent"
                          onSelect={() => { void props.onPinConversation(c); }}
                        >
                          {c.pinned ? <PinOff className="h-3.5 w-3.5" /> : <Pin className="h-3.5 w-3.5" />}
                          {c.pinned ? "取消置顶" : "置顶"}
                        </DropdownMenuPrimitive.Item>

                        {isEditing ? (
                          <DropdownMenuPrimitive.Item
                            data-menu-editing
                            className="rounded px-1 py-1 outline-none"
                            onSelect={(e) => e.preventDefault()}
                            onPointerDown={(e) => e.stopPropagation()}
                          >
                            <div className="flex items-center gap-1">
                              <Input
                                data-menu-input
                                autoFocus
                                value={editTitle}
                                onChange={(e) => setEditTitle(e.target.value)}
                                onKeyDownCapture={(e) => {
                                  if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); }
                                }}
                                onKeyDown={(e) => {
                                  e.stopPropagation();
                                  if (e.key === "Escape") {
                                    // §3.3 [R-5]：输入框 Esc 先取消编辑回菜单（后一次 Esc 才关菜单回 ⋯）。
                                    e.preventDefault();
                                    setEditingId(null);
                                    window.requestAnimationFrame(() => {
                                      const first = document.querySelector('[role="menuitem"]') as HTMLElement | null;
                                      first?.focus({ preventScroll: true });
                                    });
                                  } else if (e.key === "Enter") {
                                    e.preventDefault();
                                    const title = editTitle.trim();
                                    setEditingId(null);
                                    if (title) void props.onRenameConversation(c, title);
                                    window.requestAnimationFrame(() => menuButtonRefs.current.get(c.id)?.focus({ preventScroll: true }));
                                  } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                                    e.preventDefault();
                                  }
                                }}
                                onPointerDown={(e) => e.stopPropagation()}
                                aria-label="新的对话标题"
                                className="h-7 flex-1 text-xs"
                              />
                              <Button type="button" size="xs" onPointerDown={(e) => e.stopPropagation()} onClick={() => {
                                const title = editTitle.trim();
                                setEditingId(null);
                                if (title) void props.onRenameConversation(c, title);
                              }}>确认</Button>
                            </div>
                          </DropdownMenuPrimitive.Item>
                        ) : (
                          <DropdownMenuPrimitive.Item
                            className="cursor-pointer rounded px-2 py-1.5 text-xs outline-none focus:bg-accent"
                            onSelect={(e) => {
                              e.preventDefault();
                              setConfirmAction(null);
                              setEditingId(c.id);
                              setEditTitle(c.title);
                            }}
                          >
                            改名
                          </DropdownMenuPrimitive.Item>
                        )}

                        {isConfirming && confirmAction?.kind === "archive" ? (
                          <DropdownMenuPrimitive.Item className="rounded px-2 py-1.5 text-xs outline-none" onSelect={(e) => e.preventDefault()} onPointerDown={(e) => e.stopPropagation()}>
                            <span className="block">归档该对话？归档后可恢复。</span>
                            <span className="mt-1 flex gap-1">
                              <Button type="button" size="xs" variant="destructive" onPointerDown={(e) => e.stopPropagation()} onClick={() => { setConfirmAction(null); void props.onArchiveConversation(c, true); }}>确认归档</Button>
                              <Button type="button" size="xs" variant="outline" onPointerDown={(e) => e.stopPropagation()} onClick={() => setConfirmAction(null)}>取消</Button>
                            </span>
                          </DropdownMenuPrimitive.Item>
                        ) : (
                          <DropdownMenuPrimitive.Item
                            className="cursor-pointer rounded px-2 py-1.5 text-xs outline-none focus:bg-accent"
                            onSelect={(e) => { e.preventDefault(); setEditingId(null); setConfirmAction({ id: c.id, kind: "archive" }); }}
                          >
                            归档
                          </DropdownMenuPrimitive.Item>
                        )}

                        {isConfirming && confirmAction?.kind === "delete" ? (
                          <DropdownMenuPrimitive.Item className="rounded px-2 py-1.5 text-xs outline-none" onSelect={(e) => e.preventDefault()} onPointerDown={(e) => e.stopPropagation()}>
                            <span className="block">删除该对话？此操作不可恢复。</span>
                            <span className="mt-1 flex gap-1">
                              <Button type="button" size="xs" variant="destructive" onPointerDown={(e) => e.stopPropagation()} onClick={() => { setConfirmAction(null); void props.onDeleteConversation(c); }}>确认删除</Button>
                              <Button type="button" size="xs" variant="outline" onPointerDown={(e) => e.stopPropagation()} onClick={() => setConfirmAction(null)}>取消</Button>
                            </span>
                          </DropdownMenuPrimitive.Item>
                        ) : (
                          <DropdownMenuPrimitive.Item
                            className="cursor-pointer rounded px-2 py-1.5 text-xs text-destructive outline-none focus:bg-accent"
                            onSelect={(e) => { e.preventDefault(); setEditingId(null); setConfirmAction({ id: c.id, kind: "delete" }); }}
                          >
                            删除
                          </DropdownMenuPrimitive.Item>
                        )}
                      </DropdownMenuPrimitive.Content>
                    </DropdownMenuPrimitive.Portal>
                  </DropdownMenuPrimitive.Root>
                </div>
                <p className="mt-0.5 px-0.5 text-[11px] text-muted-foreground">{shortDate(c.updated_at)}{c.archived ? " · 已归档" : ""}</p>
              </div>
            );
          })}

          <p className="px-1.5 pb-1 pt-2 text-[11px] font-medium text-muted-foreground">在研壁纸</p>
          {visibleWorks.length === 0 ? (
            <p className="px-2 py-2 text-xs text-muted-foreground">{props.works.filter((w) => w.stage !== "archived").length === 0 ? "暂无在研壁纸" : "没有匹配的作品"}</p>
          ) : null}
          {visibleWorks.map((w) => {
            const flatIdx = flatRows.findIndex((r) => r.kind === "work" && r.id === w.id);
            return (
              <button
                key={w.id}
                ref={(el) => { if (el) rowRefs.current.set(w.id, el); else rowRefs.current.delete(w.id); }}
                type="button"
                tabIndex={flatIdx === focusIdx ? 0 : -1}
                className={cn("flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring", props.activeWid === w.id && "bg-primary/5", flatIdx === focusIdx && "ring-1 ring-primary/40")}
                onClick={() => selectRow({ kind: "work", id: w.id })}
                onFocus={() => setFocusIdx(flatIdx)}
                onKeyDown={(e) => handleRowKeyDown(e, flatIdx, { kind: "work", id: w.id })}
              >
                <span className="min-w-0 flex-1 truncate">{w.title}</span>
                {w.action_needed ? <Badge className="shrink-0">等拍板</Badge> : null}
              </button>
            );
          })}
        </div>

        <div className="flex items-center justify-between gap-2 border-t px-3 py-2">
          <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <input type="checkbox" checked={histShowArchived} onChange={(e) => setHistShowArchived(e.target.checked)} />
            显示已归档对话
          </label>
          <Button type="button" size="xs" variant="outline" onClick={() => { props.onNewConversation(); setOpen(false); window.requestAnimationFrame(() => triggerRef.current?.focus({ preventScroll: true })); }}>
            <Plus className="h-3 w-3" /> 新建对话
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  );
}
