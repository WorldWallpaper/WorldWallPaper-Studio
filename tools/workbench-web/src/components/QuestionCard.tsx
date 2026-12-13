import React, { useCallback, useEffect, useRef, useState } from "react";
import type { QuestionRequest } from "@/lib/client";
import { isCoarsePointer, isImeComposing, motionOK } from "@/lib/helpers";
import { Button, Input } from "@/components/ui/primitives";
import { cn } from "@/lib/helpers";

function readQCustom(questionId: string): string {
  try {
    return localStorage.getItem(`wwp-qcustom:${questionId}`) || "";
  } catch {
    return "";
  }
}

function writeQCustom(questionId: string, text: string): void {
  try {
    if (text) localStorage.setItem(`wwp-qcustom:${questionId}`, text);
    else localStorage.removeItem(`wwp-qcustom:${questionId}`);
  } catch {}
}

/**
 * 选择卡（模型发起的澄清提问，design §3.2/§3.3）：新组件，不复用 ConfirmCard。
 * - 与门禁卡的关键差异：无 work_id/version/endpoint，不写 interaction_drafts、
 *   不调 pipeline/resolve-interaction；答复只是经 ChatView 发出的一条普通用户消息。
 * - 借用 ConfirmCard 的 IME 守卫与键盘骨架（isImeComposing + composingRef），
 *   两处 onKeyDown 都先过守卫——IME 组合中 Enter 只上屏。不自动抢焦点（D-M13 教训）。
 * - 与 ConfirmCard 的两点故意差异（design §3.3，必须在此声明）：
 *   1. 数字键 1~6 只移高亮/勾选、Enter 才提交（与门禁卡防呆语义一致）。
 *   2. 不处理 isCoarsePointer()：移动端以点击/tap 为主，卡内不另判粗指针。
 * - Esc 语义与门禁卡不同：门禁卡 Esc 只收起（onCancel→confirmCollapsed），
 *   本卡 Esc 是跳过并终结本卡（onDismiss）——用户在主输入框自由打字才是期望路径。
 * - 卡内自定义文本是纯组件 state，不跨挂载持久化、不读写主 draft（§3.4/§6.4）。
 */

export interface QuestionAnswer {
  optionIds: string[];
  customText?: string;
}

export type QuestionCardState = "active" | "answered" | "dismissed";

function initialSelectedIndex(question: QuestionRequest): number {
  const idx = question.default_option_id
    ? question.options.findIndex((o) => o.id === question.default_option_id)
    : -1;
  return idx >= 0 ? idx : 0;
}

export function QuestionCard({
  question,
  state,
  answer,
  disabled,
  onAnswer,
  onDismiss,
  onAfterCardAction,
  submitSignalRef,
}: {
  question: QuestionRequest;
  state: QuestionCardState;
  answer?: { optionIds: string[]; customText?: string } | null;
  /** Sending in flight (ChatView per-card-answer inflight) — grey out to prevent double-send. */
  disabled?: boolean;
  onAnswer: (a: QuestionAnswer) => void;
  onDismiss: () => void;
  /** §8.2-4: called when the card submits/dismisses so ChatView can return
   * focus to the composer only if focus is still inside this card. */
  onAfterCardAction?: () => void;
  /** §8.3: ChatView assigns a () => void here so an empty-draft Enter in
   * the composer can answer the highlighted option without stealing focus. */
  submitSignalRef?: React.MutableRefObject<(() => void) | null>;
}) {
  const multiple = Boolean(question.allow_multiple);
  const customAllowed = question.allow_custom_input !== false;
  const [selectedIndex, setSelectedIndex] = useState(() => initialSelectedIndex(question));
  const [checkedIds, setCheckedIds] = useState<string[]>(() =>
    multiple && question.options[initialSelectedIndex(question)] ? [question.options[initialSelectedIndex(question)].id] : []
  );
  const [custom, setCustom] = useState(() => readQCustom(question.question_id));
  const [customRestored, setCustomRestored] = useState(() => Boolean(readQCustom(question.question_id)));
  // I-4/M3: roving anchor != checked. Single-select starts unchecked until
  // the user explicitly picks (click/arrows/digits/Enter-submit).
  const [explicitPicked, setExplicitPicked] = useState(false);
  const composingRef = useRef(false);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const enteredRef = useRef(false);
  const blocked = state !== "active" || Boolean(disabled);

  useEffect(() => {
    setSelectedIndex(initialSelectedIndex(question));
    setExplicitPicked(false);
    const saved = readQCustom(question.question_id);
    setCustom(saved);
    setCustomRestored(Boolean(saved));
    enteredRef.current = false;
    setCheckedIds(
      multiple && question.options[initialSelectedIndex(question)] ? [question.options[initialSelectedIndex(question)].id] : []
    );
    // §8.5: custom text persists per question_id across remount/refresh.
    // Deliberately keyed on question_id only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [question.question_id]);

  // §8.5: persist custom text (debounced 300ms; flush on unmount).
  const qcustomTimer = useRef<number | undefined>(undefined);
  useEffect(() => {
    window.clearTimeout(qcustomTimer.current);
    qcustomTimer.current = window.setTimeout(() => writeQCustom(question.question_id, custom), 300);
    return () => window.clearTimeout(qcustomTimer.current);
  }, [custom, question.question_id]);
  useEffect(() => () => writeQCustom(question.question_id, custom), [custom, question.question_id]);

  const move = useCallback(
    (dir: 1 | -1) => {
      const n = question.options.length;
      if (!n) return;
      // I-4: arrow navigation is an explicit pick for single-select.
      if (!multiple) setExplicitPicked(true);
      setSelectedIndex((i) => {
        const next = (i + dir + n) % n;
        // §8.2-2: once the user is inside the card, arrows move the real
        // focus (roving tabindex), highlight and focus ring stay together.
        if (enteredRef.current) {
          requestAnimationFrame(() => optionRefs.current[next]?.focus({ preventScroll: true }));
        }
        return next;
      });
    },
    [question.options.length, multiple]
  );

  const clearQCustom = useCallback(() => writeQCustom(question.question_id, ""), [question.question_id]);

  const submitHighlighted = useCallback(() => {
    if (blocked) return;
    const trimmed = custom.trim();
    // Custom text wins over the highlighted preset (single-select, §3.4).
    if (!multiple && trimmed) {
      clearQCustom();
      onAnswer({ optionIds: [], customText: trimmed });
      onAfterCardAction?.();
      return;
    }
    if (multiple) {
      const ids = checkedIds.length ? checkedIds : question.options[selectedIndex] ? [question.options[selectedIndex].id] : [];
      if (!ids.length) return;
      clearQCustom();
      onAnswer({ optionIds: ids, ...(trimmed ? { customText: trimmed } : {}) });
      onAfterCardAction?.();
      return;
    }
    const opt = question.options[selectedIndex];
    if (opt) {
      clearQCustom();
      onAnswer({ optionIds: [opt.id] });
      onAfterCardAction?.();
    }
  }, [blocked, custom, multiple, checkedIds, question.options, selectedIndex, onAnswer, clearQCustom, onAfterCardAction]);

  const handleDismiss = useCallback(() => {
    clearQCustom();
    onDismiss();
    onAfterCardAction?.();
  }, [clearQCustom, onDismiss, onAfterCardAction]);

  const pickOption = useCallback(
    (idx: number) => {
      // §3.4 rule 2: picking a preset clears card-local custom text so the
      // feedback is unambiguous (no stale text silently wins later).
      // §8.4: never clear the IME flag here — only a real compositionend may.
      if (!multiple) setExplicitPicked(true);
      setCustom("");
      setCustomRestored(false);
      setSelectedIndex(idx);
      if (multiple) {
        const id = question.options[idx]?.id;
        if (id) setCheckedIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
      }
    },
    [multiple, question.options]
  );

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
      submitHighlighted();
    } else if (e.key === "Escape") {
      e.preventDefault();
      // §8.3 K5 mitigation: with non-empty custom text the first Esc only
      // retreats focus to the composer and keeps the half-written text.
      if (custom.trim()) {
        onAfterCardAction?.();
        return;
      }
      handleDismiss();
    } else if (/^[1-6]$/.test(e.key)) {
      // Digit keys only move highlight/toggle (never submit) — see header.
      const idx = Number(e.key) - 1;
      if (question.options[idx]) {
        e.preventDefault();
        pickOption(idx);
        if (enteredRef.current) requestAnimationFrame(() => optionRefs.current[idx]?.focus({ preventScroll: true }));
      }
    }
  };

  const onCustomKey = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (isImeComposing(e) || composingRef.current) return;
    enteredRef.current = true;
    if (e.key === "Enter") {
      e.preventDefault();
      submitHighlighted();
    } else if (e.key === "Escape") {
      e.preventDefault();
      // §8.3: first Esc with non-empty custom text only retreats focus.
      if (custom.trim()) {
        onAfterCardAction?.();
        return;
      }
      handleDismiss();
    }
  };

  // §8.3 empty-draft Enter in the composer answers the highlighted option.
  useEffect(() => {
    if (!submitSignalRef) return;
    submitSignalRef.current = submitHighlighted;
    return () => {
      if (submitSignalRef.current === submitHighlighted) submitSignalRef.current = null;
    };
  }, [submitSignalRef, submitHighlighted]);

  if (state === "answered") {
    const labels = (answer?.optionIds || [])
      .map((id) => question.options.find((o) => o.id === id)?.label)
      .filter(Boolean) as string[];
    const text = answer?.customText
      ? multiple && labels.length
        ? `已选：${labels.join("、")}；补充：${answer.customText}`
        : answer.customText
      : labels.length
        ? `已选：${labels.join("、")}`
        : "已答复";
    return (
      <p className="mt-2 text-xs text-muted-foreground" role="status">
        {text}
      </p>
    );
  }
  if (state === "dismissed") {
    return (
      <p className="mt-2 text-xs text-muted-foreground" role="status">
        已跳过本次选择，可在下方直接回复
      </p>
    );
  }

  return (
    <div
      role={multiple ? "group" : "radiogroup"}
      aria-multiselectable={multiple || undefined}
      aria-label={question.question}
      aria-describedby="question-card-footnote"
      data-question-card={question.question_id}
      className="mt-2 rounded-xl border-2 border-primary/40 bg-card p-3"
    >
      <h3 className="text-sm font-semibold">{question.question}</h3>
      <div className="mt-2 space-y-1.5">
        {question.options.map((opt, idx) => {
          const isSel = idx === selectedIndex;
          // I-4: single-select anchor (isSel) is not checked until explicit.
          const isChecked = multiple ? checkedIds.includes(opt.id) : explicitPicked && isSel;
          return (
            <button
              key={opt.id}
              ref={(el) => {
                optionRefs.current[idx] = el;
              }}
              type="button"
              role={multiple ? "checkbox" : "radio"}
              aria-checked={isChecked}
              tabIndex={blocked ? -1 : isSel ? 0 : -1}
              disabled={blocked}
              onClick={(e) => {
                enteredRef.current = true;
                // Keep real focus on the clicked option (roving tabindex).
                (e.currentTarget as HTMLButtonElement).focus({ preventScroll: true });
                if (multiple) {
                  pickOption(idx);
                } else if (!isSel) {
                  pickOption(idx);
                } else {
                  // Clicking the already-highlighted preset submits it
                  // (custom text was cleared by pickOption on move; if the
                  // user typed custom text while highlighted, custom wins).
                  submitHighlighted();
                }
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
              <span className="flex-1">
                {opt.label}
                {opt.description ? <span className="block text-xs font-normal text-muted-foreground">{opt.description}</span> : null}
              </span>
              {multiple && isChecked ? <span aria-hidden>✓</span> : null}
            </button>
          );
        })}
      </div>

      {customAllowed ? (
        <div className="mt-2">
          <Input
            value={custom}
            maxLength={500}
            placeholder="或直接写你的方向…"
            aria-label="自定义方向"
            disabled={blocked}
            onChange={(e) => {
              setCustom(e.target.value);
              if (customRestored && e.target.value) setCustomRestored(false);
            }}
            onCompositionStart={() => {
              composingRef.current = true;
            }}
            onCompositionEnd={() => {
              composingRef.current = false;
            }}
            onKeyDown={onCustomKey}
          />
        </div>
      ) : null}

      {customRestored ? <p className="mt-1.5 text-[11px] text-muted-foreground" role="status">草稿已恢复</p> : null}
      <div className="mt-3 flex items-center justify-between gap-3">
        <span id="question-card-footnote" className="text-[11px] text-muted-foreground">
          ↑↓移动 · 数字直达 · Enter确认 · Esc跳过{customAllowed ? " · 回车即提交" : ""} · 输入框为空时回车＝提交高亮项
        </span>
        <div className="flex gap-2">
          <Button type="button" variant="outline" size="sm" onClick={handleDismiss} disabled={blocked}>
            跳过
          </Button>
          {multiple ? (
            <Button type="button" size="sm" onClick={submitHighlighted} disabled={blocked}>
              确认选择
            </Button>
          ) : null}
        </div>
      </div>
    </div>
  );
}
