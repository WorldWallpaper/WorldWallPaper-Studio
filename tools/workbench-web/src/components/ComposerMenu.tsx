import * as React from "react";
import { BookOpenText, Sparkles } from "lucide-react";
import { Button } from "@/components/ui/primitives";
import { Popover, PopoverAnchor, PopoverContent } from "@/components/ui/overlays";
import type { ConversationSummary, WpSummary } from "@/lib/client";
import { cn, shortDate } from "@/lib/helpers";

/**
 * 命令浮层壳（前端重构痛点六，§3.6/§7.2）：@ / 共用容器，逻辑回调仍在 ChatView。
 * - Radix Popover + Portal 受控 open（panelOpen 单一真相源），side=top 浮在输入框上方，
 *   Anchor 为输入区父容器行（.flex.items-end），宽度公式唯一一条：
 *   min(var(--radix-popper-anchor-width), calc(100vw - 16px))，max-height 再引
 *   --radix-popper-available-height 与 --pop-max-h 取小；
 * - 焦点始终留在 textarea：onOpenAutoFocus preventDefault、Content 内无搜索 Input，
 *   Esc 单点走 textarea 侧（Content onEscapeKeyDown preventDefault 防双关）；
 * - combobox 语义：容器 role=listbox，行 div role=option（id 即 aria-activedescendant
 *   目标），选中行 aria-selected=true；
 * - 滚动跟随只调内层 scrollTop（panelArrow 的 useEffect 驱动），禁止 scrollIntoView；
 * - @ 行：div(option) 内主/次并列兄弟按钮（继续制作 / 用作参考，次按钮 tabIndex=-1，
 *   键盘 Alt+Enter 等价）；/ 行：技能行/动作行均为 div(option) 内单主按钮；
 *   distill（提炼经验）为 / 列表第 10 项普通动作，键盘 ↑↓+Enter 可达；
 * - 「打开技能编辑」为浮层脚注固定行，仅指针/触屏可达（§7.2），键盘走 #skills 深链。
 */

export interface ComposerMenuProps {
  open: boolean;
  kind: "at" | "slash" | null;
  menuId: string;
  atHi: number;
  slashHi: number;
  filteredWorks: WpSummary[];
  slashSkills: any[];
  slashActions: { id: string; label: string }[];
  slashCount: number;
  skillsEmpty?: boolean;
  includeArchived: boolean;
  onToggleIncludeArchived: (v: boolean) => void;
  onChooseAt: (index: number) => void;
  onChooseAtSecondary: (index: number) => void;
  onHoverAt: (index: number) => void;
  onChooseSlash: (index: number) => void;
  onHoverSlash: (index: number) => void;
  onClose: () => void;
  onOpenSkills: () => void;
  /** 输入区父容器行元素（虚拟锚，行容器本身已在 form 内渲染）。 */
  anchorEl?: HTMLElement | null;
}

function scrollOptionIntoView(container: HTMLElement | null, row: HTMLElement | null | undefined) {
  if (!container || !row) return;
  const optTop = row.offsetTop;
  const optBottom = optTop + row.offsetHeight;
  if (optTop < container.scrollTop) container.scrollTop = optTop;
  else if (optBottom > container.scrollTop + container.clientHeight) {
    container.scrollTop = optBottom - container.clientHeight;
  }
}

export function ComposerMenu(props: ComposerMenuProps) {
  const { open, kind } = props;
  const scrollRef = React.useRef<HTMLDivElement | null>(null);
  const rowRefs = React.useRef<Map<string, HTMLElement>>(new Map());

  const activeId =
    kind === "at"
      ? props.filteredWorks[props.atHi]
        ? `at-opt-${props.filteredWorks[props.atHi].id}`
        : undefined
      : kind === "slash"
        ? `slash-opt-${props.slashHi}`
        : undefined;

  React.useEffect(() => {
    if (!open || !activeId) return;
    const t = window.requestAnimationFrame(() => {
      scrollOptionIntoView(scrollRef.current, rowRefs.current.get(activeId));
    });
    return () => window.cancelAnimationFrame(t);
  }, [open, activeId, props.atHi, props.slashHi]);

  return (
    <Popover
      open={open}
      onOpenChange={(v) => { if (!v) props.onClose(); }}
      modal={false}
    >
      <PopoverAnchor virtualRef={{ current: props.anchorEl ?? null } as React.RefObject<any>} />
      <PopoverContent
        side="top"
        align="start"
        sideOffset={8}
        collisionPadding={8}
        avoidCollisions
        onOpenAutoFocus={(e) => e.preventDefault()}
        onEscapeKeyDown={(e) => e.preventDefault()}
        onInteractOutside={(e: any) => {
          const t = (e.detail?.originalEvent?.target ?? e.target) as HTMLElement | null;
          // FOC-3（§3.6 第 4 条）：点击回 textarea 打字是常态路径，目标在 textarea/锚行容器内不关浮层。
          if (t?.closest?.("textarea")) { e.preventDefault(); return; }
          if (t?.closest?.('[data-composer-anchor]')) { e.preventDefault(); return; }
        }}
        className="w-[min(var(--radix-popper-anchor-width),calc(100vw-16px))] max-h-[min(var(--pop-max-h),var(--radix-popper-available-height))] overflow-hidden rounded-xl border bg-popover p-0 text-popover-foreground shadow-lg outline-none"
      >
        {kind === "at" ? (
          <div role="listbox" id={props.menuId} aria-label="可引用的在研壁纸" className="flex max-h-[inherit] flex-col">
            <div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto p-2">
              {props.filteredWorks.length === 0 ? (
                <p className="py-4 text-center text-xs text-muted-foreground">暂无可引用作品</p>
              ) : null}
              {props.filteredWorks.map((w, wi) => {
                const rowId = `at-opt-${w.id}`;
                const active = wi === props.atHi;
                return (
                  <div
                    key={w.id}
                    ref={(el) => { if (el) rowRefs.current.set(rowId, el); else rowRefs.current.delete(rowId); }}
                    id={rowId}
                    role="option"
                    aria-selected={active}
                    data-active={active || undefined}
                    className={cn(
                      "flex min-h-10 items-center gap-2.5 rounded-lg border px-2.5 py-2 hover:bg-accent",
                      active && "border-primary bg-primary/5"
                    )}
                    onMouseEnter={() => props.onHoverAt(wi)}
                  >
                    {w.cover_url ? (
                      <img src={w.cover_url} alt="" className="h-10 w-8 shrink-0 rounded object-cover" />
                    ) : (
                      <span className="flex h-10 w-8 shrink-0 items-center justify-center rounded bg-muted text-[10px]">待生成</span>
                    )}
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-sm font-medium">{w.title}</p>
                      <p className="text-[11px] text-muted-foreground">
                        {w.stage_label} · V{w.version} · {shortDate(w.updated)}
                        {w.action_needed ? " · 等拍板" : w.thread_running ? " · AI 处理中…" : ""}
                      </p>
                    </div>
                    <Button type="button" size="xs" variant="outline" className="shrink-0" onClick={() => props.onChooseAt(wi)}>
                      继续制作
                    </Button>
                    <Button type="button" size="xs" variant="ghost" className="shrink-0" tabIndex={-1} onClick={(e) => { e.stopPropagation(); props.onChooseAtSecondary(wi); }}>
                      用作参考
                    </Button>
                  </div>
                );
              })}
              {props.filteredWorks.length === 0 ? (
                <p className="py-1 text-center text-[11px] text-muted-foreground">没有匹配项，按 Esc 关闭</p>
              ) : null}
            </div>
            <div className="flex items-center justify-between gap-2 border-t px-3 py-1.5 text-[11px] text-muted-foreground">
              <label className="flex items-center gap-1.5">
                <input type="checkbox" checked={props.includeArchived} onChange={(e) => props.onToggleIncludeArchived(e.target.checked)} />
                含已归档作品
              </label>
              <span>↑↓ 选择 · Enter 确认 · Alt+Enter 用作参考 · Esc 关闭</span>
            </div>
          </div>
        ) : (
          <div role="listbox" id={props.menuId} aria-label="技能与动作" className="flex max-h-[inherit] flex-col">
            <div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto p-2">
              <p className="px-1.5 pb-1 text-xs font-semibold text-muted-foreground">技能（发送时注入本轮）</p>
              {props.slashSkills.map((s: any, si: number) => {
                const rowId = `slash-opt-${si}`;
                const active = si === props.slashHi;
                return (
                  <div
                    key={s.id}
                    ref={(el) => { if (el) rowRefs.current.set(rowId, el); else rowRefs.current.delete(rowId); }}
                    id={rowId}
                    role="option"
                    aria-selected={active}
                    data-active={active || undefined}
                    className={cn("rounded-lg border px-1 py-0.5", active && "border-primary bg-primary/5")}
                    onMouseEnter={() => props.onHoverSlash(si)}
                  >
                    <button
                      type="button"
                      className="flex min-h-10 w-full items-center gap-2 rounded px-2 py-1.5 text-left text-xs hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                      onClick={() => props.onChooseSlash(si)}
                    >
                      <span className="min-w-0 flex-1 truncate">{s.name}</span>
                      {s.scope ? <span className="shrink-0 rounded border px-1.5 py-0.5 text-[10px] leading-none">{s.scope}</span> : null}
                    </button>
                  </div>
                );
              })}
              {props.slashSkills.length === 0 && props.skillsEmpty ? (
                <p className="px-2 py-1 text-xs text-muted-foreground">暂无可用技能</p>
              ) : null}

              <p className="px-1.5 pb-1 pt-2 text-xs font-semibold text-muted-foreground">动作（即时命令）</p>
              <div className="grid grid-cols-2 gap-1.5">
                {props.slashActions.map((a, ai) => {
                  const idx = props.slashSkills.length + ai;
                  const rowId = `slash-opt-${idx}`;
                  const active = idx === props.slashHi;
                  return (
                    <div
                      key={a.id}
                      ref={(el) => { if (el) rowRefs.current.set(rowId, el); else rowRefs.current.delete(rowId); }}
                      id={rowId}
                      role="option"
                      aria-selected={active}
                      data-active={active || undefined}
                      className={cn("rounded-lg border", active && "border-primary bg-primary/5")}
                      onMouseEnter={() => props.onHoverSlash(idx)}
                    >
                      <button
                        type="button"
                        className="flex min-h-10 w-full items-center justify-center gap-1.5 rounded px-2 py-1.5 text-left text-xs hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                        onClick={() => props.onChooseSlash(idx)}
                      >
                        {a.id === "distill" ? <Sparkles className="h-3.5 w-3.5 shrink-0" /> : null}
                        <span className="truncate">{a.label}</span>
                      </button>
                    </div>
                  );
                })}
              </div>
              {props.slashCount === 0 ? (
                <p className="py-2 text-center text-[11px] text-muted-foreground">没有匹配项，按 Esc 关闭</p>
              ) : null}
            </div>
            <div className="flex items-center justify-between gap-2 border-t px-3 py-1.5 text-[11px] text-muted-foreground">
              <span>↑↓ 选择 · Enter 确认 · Esc 关闭</span>
              <Button type="button" variant="outline" size="xs" onClick={props.onOpenSkills}>
                <BookOpenText className="h-3 w-3" /> 打开技能编辑
              </Button>
            </div>
          </div>
        )}
      </PopoverContent>
    </Popover>
  );
}
