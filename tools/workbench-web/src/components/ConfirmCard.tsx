import React, { useCallback, useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { PendingInteraction, WpDetail } from "@/lib/client";
import { adoptDetail, fetchDetail, postJson } from "@/lib/query";
import { notify } from "@/lib/stores/ui";
import { isCoarsePointer, isImeComposing } from "@/lib/helpers";
import { Badge, Button, Textarea } from "@/components/ui/primitives";
import { cn } from "@/lib/helpers";

/**
 * 底部停靠确认卡（参考 ZCode PermissionDialog 语义，但按方案 §4.4 两段式改造）：
 * - 鼠标点未选中只聚焦、点已选中提交；↑/↓/Tab 循环移动；1/2/3 直达并提交当前项；
 *   Enter 确认高亮项；Esc 取消（只释放前景聚焦，不放弃交互）。
 * - 附言非空时提交的是「修改并重新展示」，不按旧版本开工（ZCode 原路径在通过时丢弃附言，本项目不照搬）。
 * - 必须遵守 IME 组合态守卫。确认卡出现时输入框始终保留（由外层布局保证）。
 * - R2：主输入永不代答确认卡（§8.3）；空草稿 Enter 答卡仅适用于选择卡，不适用于本卡。
 * - R1：提交成功时 onResolved 透传实际 kind/label，ChatView 据此写对应结果词留痕；Esc 收起不透传。
 */
function initialSelectedIndex(interaction: PendingInteraction): number {
  // H3: restore the server-saved draft selection; fall back to the first option.
  const saved = interaction.draft?.selected;
  const idx = saved ? interaction.options.findIndex((o) => o.id === saved) : -1;
  return idx >= 0 ? idx : 0;
}

export function ConfirmCard({
  interaction,
  view,
  catalog,
  onResolved,
  onCancel,
  onViewRefreshed,
  onAfterCardAction,
}: {
  interaction: PendingInteraction;
  view: WpDetail;
  catalog?: any;
  onResolved: (next: WpDetail, result?: { kind: string; label: string }) => void;
  onCancel: () => void;
  /** Legacy callback kept for contract stability; when omitted the card
   * adopts the fresh detail into the query cache itself. */
  onViewRefreshed?: (next: WpDetail) => void;
  /** §8.2-4: called on resolve/cancel so ChatView can return focus to the
   * composer only if focus is still inside this card. */
  onAfterCardAction?: () => void;
}) {
  const [selectedIndex, setSelectedIndex] = useState(() => initialSelectedIndex(interaction));
  const [note, setNote] = useState(interaction.draft?.note || "");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  const [draftSaveFailed, setDraftSaveFailed] = useState(false);
  const [riskConfirmed, setRiskConfirmed] = useState(false);
  // I-4/M3: roving anchor != checked until explicit pick.
  const [explicitPicked, setExplicitPicked] = useState(false);
  const queryClient = useQueryClient();
  const refreshView = useCallback(
    (next: WpDetail) => {
      if (next && typeof next === "object" && "token" in next) {
        if (onViewRefreshed) onViewRefreshed(next);
        else adoptDetail(queryClient, next);
      }
    },
    [onViewRefreshed, queryClient]
  );
  const composingRef = useRef(false);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const enteredRef = useRef(false);
  const blocked = submitting || Boolean(interaction.queue_blocked);
  const handleCancel = useCallback(() => {
    onCancel();
    onAfterCardAction?.();
  }, [onCancel, onAfterCardAction]);

  useEffect(() => {
    setSelectedIndex(initialSelectedIndex(interaction));
    setExplicitPicked(false);
    setNote(interaction.draft?.note || "");
    setError("");
    setDraftSaveFailed(false);
    enteredRef.current = false;
    setRiskConfirmed(false);
    // D-M13: do NOT steal focus after 60ms (user may be typing in the
    // composer); focus only when the card itself receives focus via click.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [interaction.interactionId]);

  // 草稿落服务端（按 interactionId），刷新/换端不丢。
  // H2(a): the response carries a fresh view/token — hand it to the parent so
  // the parent token never goes stale (otherwise submit always Conflict).
  // Local note/selectedIndex are NOT reset from the response, so in-flight
  // typing/selection is never rolled back.
  //
  // IMPORTANT (two-click fix): the debounced draft save must only fire
  // once the user has actually picked something (explicitPicked). The
  // effect previously fired on mount (selectedIndex initialised to 0),
  // which POSTed interaction-draft ~600ms later; its refreshView()
  // adopted a fresh detail object, replacing `view`/`firstPending` in the
  // parent (ChatView, no key on this component) and remounting the card.
  // The remount reset selectedIndex/explicitPicked mid-gesture, so the
  // Playwright/double-click sequence's first click was swallowed and the
  // second click landed while submitting/disabled (button disabled +
  // detached). Gating on explicitPicked keeps the card idle until a real
  // pick, while submit() still flushes the draft synchronously before
  // resolve-interaction, so no draft is lost.
  const draftTimer = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (!explicitPicked) return;
    const t = window.setTimeout(() => {
      postJson<WpDetail>("pipeline/interaction-draft", {
        id: view.id,
        interactionId: interaction.interactionId,
        selected: interaction.options[selectedIndex]?.id || "",
        note,
      })
        .then((next) => {
          setDraftSaveFailed(false);
          refreshView(next);
        })
        // §8.5: a failed note save must never be swallowed silently.
        .catch(() => setDraftSaveFailed(true));
    }, 600);
    draftTimer.current = t;
    return () => window.clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [note, selectedIndex, explicitPicked, interaction.interactionId, view.id, refreshView]);

  const submit = useCallback(
    async (optId: string, optKind: string) => {
      if (submitting) return;
      if (interaction.queue_blocked) {
        setError("存在未处理的排队意见，确认已置灰；请先处理或撤回排队消息。");
        return;
      }
      if (interaction.risk && optKind === "approve" && !riskConfirmed) {
        setError("高风险动作需先勾选风险确认。");
        return;
      }
      const trimmed = note.trim();
      if (optKind === "revise" && !trimmed) {
        setError("空白附言不能以「修改」目标提交：请写明修改意见，或回到对话框用自然语言修改。");
        return;
      }
      setSubmitting(true);
      setError("");
      // H2 self-heal: flush any pending draft first (its response updates the
      // parent token via onViewRefreshed), then submit with the freshest token
      // we can obtain — a slow user's submit must not die on a stale token.
      let submitToken = view.token;
      try {
        const flushed = await postJson<WpDetail>("pipeline/interaction-draft", {
          id: view.id,
          interactionId: interaction.interactionId,
          selected: optId,
          note: trimmed,
        }).catch(() => null);
        if (flushed && typeof flushed === "object" && "token" in flushed) {
          submitToken = flushed.token;
          refreshView(flushed);
        }
      } catch {
        /* draft flush is best-effort; submit below still uses the latest token */
      }
      try {
        const payload: Record<string, any> = {
          id: view.id,
          token: submitToken,
          interactionId: interaction.interactionId,
          selected: optId,
          note: trimmed,
          risk_confirmed: riskConfirmed,
          version: interaction.version,
        };
        if (interaction.endpoint.endsWith("confirm-catalog") && catalog) payload.catalog = catalog;
        const next = await postJson<WpDetail>("pipeline/resolve-interaction", payload);
        notify(optKind === "revise" ? "已按附言生成新版，请确认新版" : "已提交确认");
        onAfterCardAction?.();
        // R1: pass the actual submitted kind/label so ChatView writes the
        // matching result word into the trace (never a blanket 已确认).
        const chosenLabel = interaction.options.find((o) => o.id === optId)?.label || "";
        onResolved(next, { kind: optKind, label: chosenLabel });
      } catch (err: any) {
        // H2: on failure, refresh the view so a retry uses a fresh token
        // instead of deterministically re-Conflicting.
        setError(err.message || "提交失败，请重试。");
        notify(err.message || "确认提交失败");
        try {
          const fresh = await fetchDetail(queryClient, view.id);
          refreshView(fresh);
          setError((prev) => `${prev} 已刷新到最新状态，可直接重试。`);
        } catch {
          /* keep the original error visible */
        }
      } finally {
        setSubmitting(false);
      }
    },
    [interaction, view, note, riskConfirmed, submitting, catalog, onResolved, queryClient, refreshView]
  );

  const move = (dir: 1 | -1) => {
    const n = interaction.options.length;
    if (!n) return;
    setExplicitPicked(true);
    setSelectedIndex((i) => {
      const next = (i + dir + n) % n;
      // §8.2-2: inside the card, arrows move the real focus with the highlight.
      if (enteredRef.current) {
        requestAnimationFrame(() => optionRefs.current[next]?.focus({ preventScroll: true }));
      }
      return next;
    });
  };

  const onOptionKey = (e: React.KeyboardEvent<HTMLButtonElement>) => {
    if (isImeComposing(e) || composingRef.current) return;
    enteredRef.current = true;
    if (e.key === "ArrowUp" || e.key === "ArrowLeft") {
      e.preventDefault();
      move(-1);
    } else if (e.key === "ArrowDown" || e.key === "ArrowRight") {
      e.preventDefault();
      move(1);
    } else if (e.key === "Tab") {
      // §8.2-3: Tab travels naturally out of the card (no hijack).
      return;
    } else if (e.key === "Enter") {
      e.preventDefault();
      const opt = interaction.options[selectedIndex];
      if (opt) submit(opt.id, opt.kind);
    } else if (e.key === "Escape") {
      e.preventDefault();
      handleCancel();
    } else if (e.key === "1" || e.key === "2" || e.key === "3") {
      // D-M13: digit keys only select (never submit) — submitting on a stray
      // keypress while typing elsewhere was too easy to mis-trigger. Enter
      // remains the submit key, arrows move selection (Tab is natural).
      const idx = Number(e.key) - 1;
      if (interaction.options[idx]) {
        e.preventDefault();
        setExplicitPicked(true);
        setSelectedIndex(idx);
        if (enteredRef.current) requestAnimationFrame(() => optionRefs.current[idx]?.focus({ preventScroll: true }));
      }
    }
  };

  const preview = (() => {
    const p = interaction.payload || {};
    if (interaction.kind === "approve-plan") {
      return (
        <dl className="space-y-1 text-xs">
          {p.title ? <div><dt className="font-medium inline">标题：</dt><dd className="inline"> {p.title}</dd></div> : null}
          {p.subtitle ? <div><dt className="font-medium inline">卖点：</dt><dd className="inline"> {p.subtitle}</dd></div> : null}
        </dl>
      );
    }
    if (interaction.kind === "approve-concept") {
      return <p className="text-xs text-muted-foreground">待确认：{(p.concepts || []).join("、") || "概念图已生成"}</p>;
    }
    if (interaction.kind === "manual-override") {
      return <p className="text-xs">模拟器：{p.simulator || "—"} · 真机：{p.device || "—"}。放行将跳过自动测试门，请谨慎。</p>;
    }
    if (interaction.kind === "proposal-approval") {
      // L2: key-level diff of the structured preference proposal.
      const rows = (p.diff || []) as Array<{ label?: string; detail?: string } | string>;
      if (!rows.length) return <p className="text-xs text-muted-foreground">偏好提议（无字段级差异摘要）</p>;
      return (
        <ul className="space-y-1 text-xs">
          {rows.map((row, i) => (
            <li key={i}>
              <span className="font-medium">{typeof row === "string" ? row : row.label}</span>
              {typeof row !== "string" && row.detail ? <span className="text-muted-foreground">：{row.detail}</span> : null}
            </li>
          ))}
        </ul>
      );
    }
    if (interaction.kind === "confirm-catalog") {
      const enabled = (p.supported_aspects || []).join("、");
      const tagCount = Object.values(p.tags || {}).reduce<number>((n, v) => n + (Array.isArray(v) ? v.length : 0), 0);
      return <p className="text-xs text-muted-foreground">支持比例：{enabled || "—"} · 标签 {tagCount} 个</p>;
    }
    return null;
  })();

  return (
    <div
      role="group"
      aria-label={`待确认：${interaction.title}`}
      aria-describedby="confirm-card-footnote"
      data-confirm-card={interaction.interactionId}
      className="rounded-2xl border-2 border-amber-500/60 bg-card p-4 shadow-lg"
    >
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="text-sm font-semibold">{interaction.title}</h3>
        <Badge variant="outline">
          {view.record.plan.title} · V{interaction.version}
        </Badge>
        {interaction.risk ? <Badge variant="destructive">高风险</Badge> : null}
      </div>

      <div className="mt-2">{preview}</div>

      <div className="mt-3 space-y-1.5" role="radiogroup" aria-label="确认选项">
        {interaction.options.map((opt, idx) => {
          const isSel = idx === selectedIndex;
          return (
            <button
              key={opt.id}
              ref={(el) => {
                optionRefs.current[idx] = el;
              }}
              type="button"
              role="radio"
              aria-checked={explicitPicked && isSel}
              tabIndex={blocked ? -1 : isSel ? 0 : -1}
              disabled={blocked}
              onClick={(e) => {
                enteredRef.current = true;
                (e.currentTarget as HTMLButtonElement).focus({ preventScroll: true });
                // Two-click contract: a click submits ONLY an option the user
                // explicitly picked earlier. The roving anchor starts on
                // option 0, so before any pick isSel is true for index 0 yet
                // it is NOT explicit — clicking it must select (pick), not
                // submit. Previously the first click on the default-selected
                // first option submitted immediately (and a second click
                // then hung on the detached locator), while clicking any
                // other option correctly took two clicks.
                if (!explicitPicked || !isSel) {
                  setExplicitPicked(true);
                  setSelectedIndex(idx);
                } else submit(opt.id, opt.kind);
              }}
              onFocus={() => {
                enteredRef.current = true;
              }}
              onKeyDown={onOptionKey}
              className={cn(
                "flex min-h-11 w-full items-center gap-2 rounded-lg border px-3 py-2 text-left text-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1",
                isSel ? "border-primary bg-primary/5 font-medium" : "hover:bg-accent",
                blocked && "opacity-50"
              )}
            >
              <span className="w-5 shrink-0 text-xs text-muted-foreground">{idx + 1}.</span>
              <span className="flex-1">{opt.label}</span>
              {opt.kind === "revise" ? <Badge variant="secondary">需附言</Badge> : null}
            </button>
          );
        })}
      </div>

      <div className="mt-3">
        <label className="text-xs font-medium" htmlFor="confirm-note">
          附言（修改意见将先生成新版再确认，不会按旧版开工）
        </label>
        <Textarea
          id="confirm-note"
          value={note}
          maxLength={2000}
          rows={2}
          placeholder="例如：把猫缩小一点；或留空直接确认"
          onChange={(e) => setNote(e.target.value)}
          onCompositionStart={() => {
            composingRef.current = true;
          }}
          onCompositionEnd={() => {
            composingRef.current = false;
          }}
          onKeyDown={(e) => {
            if (isImeComposing(e) || composingRef.current) return;
            enteredRef.current = true;
            if (e.key === "Enter" && !e.shiftKey) {
              // §9.2: coarse pointers newline instead of submitting the gate.
              if (isCoarsePointer()) return;
              e.preventDefault();
              const opt = interaction.options[selectedIndex];
              if (opt) submit(opt.id, opt.kind);
            }
            if (e.key === "Escape") {
              e.preventDefault();
              handleCancel();
            }
          }}
          className="mt-1.5 min-h-11"
        />
      </div>

      {interaction.risk ? (
        <label className="mt-2 flex items-center gap-2 text-xs">
          <input
            type="checkbox"
            checked={riskConfirmed}
            onChange={(e) => setRiskConfirmed(e.target.checked)}
            className="h-4 w-4"
          />
          <span>我已知悉风险并确认（放行/推送高风险动作须勾选）</span>
        </label>
      ) : null}
      {interaction.risk ? (
        <p className="mt-1 text-[11px] text-muted-foreground">高风险确认不会被保存，刷新后需重新勾选。</p>
      ) : null}
      {draftSaveFailed ? (
        <p className="mt-2 text-xs text-muted-foreground" role="alert">
          附言未保存（网络问题），请勿刷新。
        </p>
      ) : null}

      {interaction.queue_blocked ? (
        <p className="mt-2 text-xs text-amber-700 dark:text-amber-300" role="status">
          存在未处理的排队意见：请先在下方队列处理或撤回，再确认。
        </p>
      ) : null}

      {error ? (
        <p role="alert" className="mt-2 rounded-lg border border-destructive/40 bg-destructive/5 px-3 py-2 text-xs text-destructive">
          {error}
        </p>
      ) : null}

      <div className="mt-3 flex items-center justify-between gap-3">
        <span id="confirm-card-footnote" className="text-[11px] text-muted-foreground">↑↓移动 · 数字直达 · Enter确认 · Esc收起</span>
        <div className="flex gap-2">
          <Button type="button" variant="outline" size="sm" onClick={handleCancel} disabled={submitting}>
            稍后处理
          </Button>
          <Button
            type="button"
            size="sm"
            className="min-h-11"
            disabled={blocked || (interaction.risk && !riskConfirmed) || submitting}
            onClick={() => {
              const opt = interaction.options[selectedIndex];
              if (opt) submit(opt.id, opt.kind);
            }}
          >
            {submitting ? "提交中…" : "确认"}
          </Button>
        </div>
      </div>
    </div>
  );
}
