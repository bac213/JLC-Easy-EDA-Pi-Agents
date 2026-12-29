"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  Check,
  ChevronDown,
  ChevronUp,
  Info,
  Pause,
  Timer,
  X,
} from "lucide-react";
import {
  parseAskUserBatch,
  resolveRecommendedSelection,
  type AskUserBatchPayload,
  type AskUserBatchQuestion,
} from "@/lib/ask-user-afk";
import { cn } from "@/lib/utils";
import type { ExtensionUiRequest } from "@/lib/control/types";
import type { Toast } from "@/hooks/usePiSession";
import { AwaitingDot } from "./AttentionStrip";
import { useI18n } from "./I18nProvider";

export { parseAskUserBatch, type AskUserBatchPayload, type AskUserBatchQuestion };

interface QuestionDraft {
  selected: string[];
  useCustom: boolean;
  custom: string;
}

const EMPTY_Q_DRAFT: QuestionDraft = { selected: [], useCustom: false, custom: "" };
const NO_ANSWER_TEXT = "用户没有对这个问题做回答。";

function isQuestionAnswered(draft: QuestionDraft | undefined): boolean {
  if (!draft) return false;
  if (draft.selected.length > 0) return true;
  return draft.useCustom && draft.custom.trim().length > 0;
}

function formatQuestionAnswerSummary(draft: QuestionDraft | undefined, isZh: boolean): string {
  if (!draft) return isZh ? "未回答（将跳过）" : "No answer (skipped)";
  const parts = [...draft.selected];
  if (draft.useCustom && draft.custom.trim()) {
    parts.push(draft.custom.trim());
  }
  return parts.length > 0 ? parts.join("；") : isZh ? "未回答（将跳过）" : "No answer (skipped)";
}

function AskUserBatchBody({
  dialogId,
  batch,
  isZh,
  onAnswer,
  onInteract,
}: {
  dialogId: string;
  batch: AskUserBatchPayload;
  isZh: boolean;
  onAnswer: (id: string, payload: { value?: string; confirmed?: boolean; cancelled?: boolean }) => void;
  onInteract?: () => void;
}) {
  const { t } = useI18n();
  const questions = batch.questions;
  const isMulti = questions.length > 1;
  const confirmStep = questions.length;
  const [step, setStep] = useState(0);
  const [drafts, setDrafts] = useState<Record<string, QuestionDraft>>({});
  const [note, setNote] = useState("");

  const recommendedByQid = useMemo(() => {
    const map = new Map<string, Set<string>>();
    for (const q of questions) {
      map.set(q.id, new Set(resolveRecommendedSelection(q)));
    }
    return map;
  }, [questions]);

  const answeredCount = useMemo(
    () => questions.filter((q) => isQuestionAnswered(drafts[q.id])).length,
    [questions, drafts],
  );
  const allAnswered = answeredCount === questions.length;

  const updateDraft = (qId: string, updater: (prev: QuestionDraft) => QuestionDraft) => {
    onInteract?.();
    setDrafts((prev) => ({
      ...prev,
      [qId]: updater(prev[qId] ?? EMPTY_Q_DRAFT),
    }));
  };

  const toggleOption = (q: AskUserBatchQuestion, opt: string) => {
    updateDraft(q.id, (prev) => {
      if (q.multi_select) {
        const exists = prev.selected.includes(opt);
        return {
          ...prev,
          selected: exists ? prev.selected.filter((x) => x !== opt) : [...prev.selected, opt],
        };
      }
      const alreadySelected = prev.selected.length === 1 && prev.selected[0] === opt;
      return {
        ...prev,
        selected: alreadySelected ? [] : [opt],
        useCustom: false,
      };
    });
  };

  const toggleCustom = (q: AskUserBatchQuestion) => {
    updateDraft(q.id, (prev) => {
      if (q.multi_select) {
        return { ...prev, useCustom: !prev.useCustom };
      }
      return {
        ...prev,
        selected: [],
        useCustom: !prev.useCustom,
      };
    });
  };

  const submitAll = () => {
    const answers = questions.map((q) => {
      const d = drafts[q.id] ?? EMPTY_Q_DRAFT;
      const customText = d.useCustom ? d.custom.trim() : "";
      const unanswered = d.selected.length === 0 && !customText;
      return {
        id: q.id,
        question: q.question,
        selected: d.selected,
        ...(customText ? { custom: customText } : {}),
        ...(unanswered ? { answer: NO_ANSWER_TEXT } : {}),
      };
    });
    const trimmedNote = note.trim();
    onAnswer(dialogId, {
      value: JSON.stringify({
        answers,
        ...(trimmedNote ? { note: trimmedNote } : {}),
      }),
    });
  };

  const currentQuestion = step < questions.length ? questions[step] : null;
  const currentDraft = currentQuestion ? (drafts[currentQuestion.id] ?? EMPTY_Q_DRAFT) : EMPTY_Q_DRAFT;

  return (
    <div className="px-3.5 py-3">
      {/* Stepper tabs for multi-question mode */}
      {isMulti && (
        <div className="mb-3 flex flex-wrap items-center gap-1.5">
          {questions.map((q, idx) => {
            const done = isQuestionAnswered(drafts[q.id]);
            const active = step === idx;
            return (
              <button
                key={q.id}
                type="button"
                onClick={() => setStep(idx)}
                className={cn(
                  "flex items-center gap-1 rounded-lg border px-2 py-1 text-[11px] font-medium transition",
                  active
                    ? "border-primary bg-primary/15 text-primary"
                    : done
                      ? "border-success/35 bg-success/10 text-success hover:bg-success/15"
                      : "border-line-strong/80 bg-app/70 text-fg-subtle hover:bg-raised hover:text-fg",
                )}
              >
                {done && <Check size={11} />}
                <span>Q{idx + 1}</span>
              </button>
            );
          })}
          <button
            type="button"
            onClick={() => setStep(confirmStep)}
            className={cn(
              "ml-auto flex items-center gap-1 rounded-lg border px-2.5 py-1 text-[11px] font-medium transition",
              step === confirmStep
                ? "border-primary bg-primary text-primary-fg"
                : allAnswered
                  ? "border-primary/50 bg-primary/10 text-primary hover:bg-primary/20"
                  : "border-line-strong/80 bg-app/70 text-fg-subtle hover:bg-raised hover:text-fg",
            )}
          >
            <span>{isZh ? "确认提交" : "Confirm"}</span>
            <span className="font-mono text-[10px] opacity-80">
              {answeredCount}/{questions.length}
            </span>
          </button>
        </div>
      )}

      {/* Question step */}
      {currentQuestion && (
        <div>
          {(isMulti || currentQuestion.question !== batch.title) && (
            <div className="mb-2 flex items-start gap-2">
              {isMulti && (
                <span className="mt-0.5 shrink-0 rounded bg-raised px-1.5 py-0.5 font-mono text-[10px] font-medium text-fg-subtle">
                  Q{step + 1}/{questions.length}
                </span>
              )}
              <p className="flex-1 text-[12.5px] font-medium leading-snug text-fg">
                {currentQuestion.question}
              </p>
              <span className="shrink-0 rounded bg-raised/80 px-1.5 py-0.5 text-[10px] text-fg-subtle">
                {currentQuestion.multi_select
                  ? isZh ? "多选" : "Multi"
                  : isZh ? "单选" : "Single"}
              </span>
            </div>
          )}

          {!isMulti && currentQuestion.question === batch.title && currentQuestion.multi_select && (
            <div className="mb-1.5 text-[11px] text-fg-subtle">
              {isZh ? "可多选，选好后在下方补充说明并确认提交" : "Select one or more, then confirm below"}
            </div>
          )}

          <div className="max-h-52 space-y-1.5 overflow-y-auto pr-0.5">
            {currentQuestion.options.map((opt, idx) => {
              const checked = currentDraft.selected.includes(opt);
              const isRec = recommendedByQid.get(currentQuestion.id)?.has(opt) ?? false;
              return (
                <button
                  key={`${idx}-${opt}`}
                  type="button"
                  onClick={() => toggleOption(currentQuestion, opt)}
                  className={cn(
                    "group btn-press flex w-full items-start gap-2.5 rounded-xl border px-3 py-2 text-left text-[12.5px] leading-snug transition duration-150",
                    checked
                      ? "border-attention/70 bg-attention/12 text-fg shadow-[0_2px_10px_-6px_var(--pinion-attention)]"
                      : "border-line-strong/80 bg-app/70 text-fg hover:border-attention/45 hover:bg-raised",
                  )}
                >
                  <span
                    className={cn(
                      "mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center border text-[10px] font-mono transition",
                      currentQuestion.multi_select ? "rounded" : "rounded-full",
                      checked
                        ? "border-attention bg-attention text-attention-fg"
                        : "border-line-strong bg-raised text-fg-subtle group-hover:border-attention/50",
                    )}
                  >
                    {checked ? <Check size={10} /> : idx + 1}
                  </span>
                  <span className="min-w-0 flex-1">{opt}</span>
                  {isRec && (
                    <span className="mt-0.5 shrink-0 rounded border border-accent/35 bg-accent/12 px-1.5 py-px text-[10px] font-medium text-accent">
                      {t("afk.recommended")}
                    </span>
                  )}
                </button>
              );
            })}

            {currentQuestion.allow_custom !== false && (
              <div
                className={cn(
                  "rounded-xl border transition",
                  currentDraft.useCustom
                    ? "border-primary bg-primary/10"
                    : "border-line-strong/80 bg-app/70 hover:border-primary/45 hover:bg-raised",
                )}
              >
                <button
                  type="button"
                  onClick={() => toggleCustom(currentQuestion)}
                  className="flex w-full items-center gap-2.5 px-3 py-2 text-left text-[12.5px] text-fg"
                >
                  <span
                    className={cn(
                      "flex h-4 w-4 shrink-0 items-center justify-center border text-[10px] font-mono",
                      currentQuestion.multi_select ? "rounded" : "rounded-full",
                      currentDraft.useCustom
                        ? "border-primary bg-primary text-primary-fg"
                        : "border-line-strong bg-raised text-fg-subtle",
                    )}
                  >
                    {currentDraft.useCustom ? <Check size={10} /> : "+"}
                  </span>
                  <span>{isZh ? "其他（自定义输入）" : "Other (custom answer)"}</span>
                </button>
                {currentDraft.useCustom && (
                  <div className="px-3 pb-2.5">
                    <input
                      autoFocus
                      value={currentDraft.custom}
                      onChange={(e) =>
                        updateDraft(currentQuestion.id, (prev) => ({
                          ...prev,
                          useCustom: true,
                          custom: e.target.value,
                        }))
                      }
                      placeholder={isZh ? "请输入你的自定义方案…" : "Type your custom answer…"}
                      className="w-full rounded-lg border border-line-strong bg-app px-2.5 py-1.5 text-[12px] text-fg placeholder:text-fg-faint focus:border-line-focus focus:outline-none"
                    />
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Single-question mode: always show supplementary note + explicit Confirm button */}
          {!isMulti && (
            <div className="mt-3 space-y-2 border-t border-line/70 pt-2.5">
              <textarea
                value={note}
                onChange={(e) => {
                  onInteract?.();
                  setNote(e.target.value);
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
                    e.preventDefault();
                    submitAll();
                  }
                }}
                rows={2}
                placeholder={
                  isZh
                    ? "补充说明（可选）：附加参数约束、特殊要求或备注…"
                    : "Additional notes (optional)…"
                }
                className="w-full resize-none rounded-xl border border-line-strong/80 bg-app px-3 py-2 text-[12px] text-fg placeholder:text-fg-faint focus:border-line-focus focus:outline-none"
              />
              <div className="flex items-center justify-between gap-2">
                <span className="truncate text-[11px] text-fg-subtle">
                  {allAnswered
                    ? isZh
                      ? "确认无误后点击提交（Ctrl+Enter）"
                      : "Click confirm to submit (Ctrl+Enter)"
                    : isZh
                      ? "可留空直接提交，或选择方案后提交（Ctrl+Enter）"
                      : "You can submit blank or choose an option (Ctrl+Enter)"}
                </span>
                <button
                  type="button"
                  onClick={submitAll}
                  className="flex shrink-0 items-center gap-1.5 rounded-xl bg-primary px-4 py-1.5 text-[12.5px] font-medium text-primary-fg transition hover:bg-primary-hover"
                >
                  <Check size={13} />
                  {isZh ? "确认提交" : "Confirm & Submit"}
                </button>
              </div>
            </div>
          )}

          {/* Multi-question mode footer navigation */}
          {isMulti && (
            <div className="mt-3 flex items-center justify-between gap-2 border-t border-line/70 pt-2.5">
              <button
                type="button"
                disabled={step === 0}
                onClick={() => setStep((s) => Math.max(0, s - 1))}
                className="flex items-center gap-1 rounded-xl border border-line-strong px-3 py-1.5 text-[12px] text-fg-secondary transition hover:bg-raised disabled:cursor-not-allowed disabled:opacity-40"
              >
                <ArrowLeft size={13} />
                {isZh ? "上一题" : "Prev"}
              </button>
              <span className="text-[11px] text-fg-subtle">
                {isZh ? `已选 ${answeredCount} / ${questions.length} 题` : `${answeredCount}/${questions.length} answered`}
              </span>
              <button
                type="button"
                onClick={() => setStep((s) => Math.min(confirmStep, s + 1))}
                className="flex items-center gap-1 rounded-xl bg-primary px-3.5 py-1.5 text-[12px] font-medium text-primary-fg transition hover:bg-primary-hover"
              >
                {step === questions.length - 1
                  ? isZh ? "去确认" : "Review"
                  : isZh ? "下一题" : "Next"}
                <ArrowRight size={13} />
              </button>
            </div>
          )}
        </div>
      )}

      {/* Multi-question final confirmation + supplementary note step */}
      {isMulti && step === confirmStep && (
        <div className="space-y-2.5">
          <div className="max-h-40 space-y-1.5 overflow-y-auto pr-0.5">
            {questions.map((q, idx) => {
              const d = drafts[q.id];
              const done = isQuestionAnswered(d);
              return (
                <button
                  key={q.id}
                  type="button"
                  onClick={() => setStep(idx)}
                  className={cn(
                    "flex w-full items-start gap-2 rounded-xl border px-3 py-2 text-left text-[12px] transition hover:bg-raised",
                    done
                      ? "border-line-strong/80 bg-app/60"
                      : "border-warning/40 bg-warning/[0.06]",
                  )}
                >
                  <span
                    className={cn(
                      "mt-0.5 shrink-0 rounded px-1.5 py-0.5 font-mono text-[10px] font-medium",
                      done ? "bg-success/15 text-success" : "bg-warning/20 text-warning",
                    )}
                  >
                    Q{idx + 1}
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-[11.5px] text-fg-muted">{q.question}</div>
                    <div
                      className={cn(
                        "mt-0.5 text-[12px] font-medium",
                        done ? "text-fg" : "text-warning",
                      )}
                    >
                      {formatQuestionAnswerSummary(d, isZh)}
                    </div>
                  </div>
                  <span className="shrink-0 text-[10.5px] text-fg-subtle">
                    {isZh ? "修改" : "Edit"}
                  </span>
                </button>
              );
            })}
          </div>

          <textarea
            autoFocus
            value={note}
            onChange={(e) => {
              onInteract?.();
              setNote(e.target.value);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
                e.preventDefault();
                submitAll();
              }
            }}
            rows={2}
            placeholder={
              isZh
                ? "补充说明（可选）：统一补充约束条件、优先级或额外要求…"
                : "Additional notes for all answers (optional)…"
            }
            className="w-full resize-none rounded-xl border border-line-strong/80 bg-app px-3 py-2 text-[12px] text-fg placeholder:text-fg-faint focus:border-line-focus focus:outline-none"
          />

          <div className="flex items-center justify-between gap-2 border-t border-line/70 pt-2">
            <button
              type="button"
              onClick={() => setStep(questions.length - 1)}
              className="flex items-center gap-1 rounded-xl border border-line-strong px-3 py-1.5 text-[12px] text-fg-secondary transition hover:bg-raised"
            >
              <ArrowLeft size={13} />
              {isZh ? "返回" : "Back"}
            </button>
            <span className="truncate text-[11px] text-fg-subtle">
              {allAnswered
                ? isZh
                  ? "Ctrl+Enter 快速确认"
                  : "Ctrl+Enter to submit"
                : isZh
                  ? `${questions.length - answeredCount} 题未答（直接提交将视为跳过）`
                  : `${questions.length - answeredCount} unanswered (will be skipped)`}
            </span>
            <button
              type="button"
              onClick={submitAll}
              className="flex shrink-0 items-center gap-1.5 rounded-xl bg-primary px-4 py-1.5 text-[12.5px] font-medium text-primary-fg transition hover:bg-primary-hover"
            >
              <Check size={13} />
              {isZh ? "确认并提交" : "Confirm & Submit"}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

export function DialogModal({
  dialog,
  totalCount = 1,
  onAnswer,
  onPauseAfk,
}: {
  dialog: ExtensionUiRequest;
  totalCount?: number;
  onAnswer: (id: string, payload: { value?: string; confirmed?: boolean; cancelled?: boolean }) => void;
  onPauseAfk?: (id: string) => void;
}) {
  const { locale, t } = useI18n();
  const isZh = locale === "zh-CN";
  const [collapsed, setCollapsed] = useState(false);
  const batch = useMemo(() => parseAskUserBatch(dialog), [dialog]);
  const [value, setValue] = useState(
    dialog.method === "editor" && !batch ? (dialog.prefill ?? "") : "",
  );
  const titleText = batch?.title || dialog.title || (isZh ? "Agent 决策请求" : "Agent request");

  const afkDeadline =
    typeof dialog.afkDeadline === "number" && Number.isFinite(dialog.afkDeadline)
      ? dialog.afkDeadline
      : null;
  const [now, setNow] = useState(() => Date.now());
  const afkPausedSentRef = useRef(false);

  useEffect(() => {
    afkPausedSentRef.current = false;
  }, [dialog.id, afkDeadline]);

  useEffect(() => {
    if (afkDeadline == null) return;
    const id = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(id);
  }, [afkDeadline]);

  const handlePauseAfk = () => {
    if (afkDeadline == null || afkPausedSentRef.current) return;
    afkPausedSentRef.current = true;
    onPauseAfk?.(dialog.id);
  };

  const remainingSec =
    afkDeadline != null ? Math.max(0, Math.ceil((afkDeadline - now) / 1000)) : null;

  return (
    <div
      role="region"
      aria-label={titleText}
      data-glass-glare=""
      className="ack-dock-enter ack-border-glow glass-card relative mb-2.5 overflow-hidden rounded-2xl border border-attention/45 shadow-[0_14px_38px_-16px_var(--pinion-attention),0_8px_24px_-12px_var(--pinion-shadow-color)]"
    >
      <div className="flex items-center gap-2 border-b border-attention/20 bg-attention-surface/75 px-3.5 py-2.5">
        <AwaitingDot />
        <span className="shrink-0 rounded-md border border-attention/30 bg-attention/15 px-1.5 py-0.5 text-[10.5px] font-semibold text-attention">
          {isZh ? "待你拍板" : "Input needed"}
        </span>
        {batch && batch.questions.length > 1 && (
          <span className="shrink-0 rounded-md bg-raised px-1.5 py-0.5 text-[10px] font-medium text-fg-subtle">
            {isZh ? `${batch.questions.length} 题` : `${batch.questions.length} Qs`}
          </span>
        )}
        {totalCount > 1 && (
          <span className="shrink-0 rounded-md bg-raised px-1.5 py-0.5 text-[10px] font-medium text-fg-subtle">
            1/{totalCount}
          </span>
        )}
        <button
          type="button"
          onClick={() => setCollapsed((c) => !c)}
          className="min-w-0 flex-1 truncate text-left text-[13px] font-semibold text-fg transition hover:text-attention"
          title={titleText}
        >
          {titleText}
        </button>
        {remainingSec !== null && (
          <span className="inline-flex shrink-0 items-center gap-1 rounded-full border border-accent/35 bg-accent/12 px-2 py-0.5 font-mono text-[10.5px] font-medium tabular-nums text-accent">
            <Timer size={11} />
            <span>{t("afk.autoIn", { sec: remainingSec })}</span>
            {onPauseAfk && (
              <button
                type="button"
                onClick={handlePauseAfk}
                className="ml-0.5 inline-flex items-center gap-0.5 rounded px-1 py-px text-[10px] font-sans font-semibold text-fg transition hover:bg-raised"
              >
                <Pause size={9} />
                {t("afk.pauseAuto")}
              </button>
            )}
          </span>
        )}
        <button
          type="button"
          onClick={() => setCollapsed((c) => !c)}
          className="btn-press rounded-lg p-1 text-fg-subtle transition hover:bg-raised hover:text-fg"
          title={collapsed ? (isZh ? "展开选项" : "Expand") : (isZh ? "收起以查看对话" : "Collapse")}
          aria-expanded={!collapsed}
        >
          {collapsed ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
        </button>
        <button
          type="button"
          onClick={() => onAnswer(dialog.id, { cancelled: true })}
          className="btn-press rounded-lg px-2 py-1 text-[11.5px] text-fg-subtle transition hover:bg-raised hover:text-fg"
        >
          {isZh ? "暂不处理" : "Dismiss"}
        </button>
      </div>

      {!collapsed && batch && (
        <div className="expand-reveal">
          <AskUserBatchBody
            dialogId={dialog.id}
            batch={batch}
            isZh={isZh}
            onAnswer={onAnswer}
            onInteract={handlePauseAfk}
          />
        </div>
      )}

      {!collapsed && !batch && (
        <div className="expand-reveal px-3.5 py-3">
          {dialog.message && (
            <p className="mb-2.5 whitespace-pre-wrap text-[12px] leading-relaxed text-fg-muted">
              {dialog.message}
            </p>
          )}
          {dialog.method === "select" && (
            <div className="max-h-56 space-y-1.5 overflow-y-auto pr-0.5">
              {(dialog.options ?? []).map((opt, idx) => (
                <button
                  key={`${idx}-${opt}`}
                  type="button"
                  onClick={() => onAnswer(dialog.id, { value: opt })}
                  className="group flex w-full items-start gap-2.5 rounded-xl border border-line-strong/80 bg-app/70 px-3 py-2 text-left text-[12.5px] leading-snug text-fg transition hover:border-primary/50 hover:bg-raised"
                >
                  <span className="mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-md bg-raised text-[10px] font-mono text-fg-subtle group-hover:bg-primary/20 group-hover:text-primary">
                    {idx + 1}
                  </span>
                  <span className="min-w-0 flex-1">{opt}</span>
                </button>
              ))}
            </div>
          )}
          {dialog.method === "confirm" && (
            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => onAnswer(dialog.id, { confirmed: true })}
                className="flex flex-1 items-center justify-center gap-1.5 rounded-xl bg-primary px-4 py-2 text-[12.5px] font-medium text-primary-fg hover:bg-primary-hover"
              >
                <Check size={14} /> {isZh ? "确认" : "Confirm"}
              </button>
              <button
                type="button"
                onClick={() => onAnswer(dialog.id, { confirmed: false })}
                className="flex-1 rounded-xl border border-line-strong px-4 py-2 text-[12.5px] text-fg-secondary hover:bg-raised"
              >
                {isZh ? "取消" : "Cancel"}
              </button>
            </div>
          )}
          {(dialog.method === "input" || dialog.method === "editor") && (
            <div className="space-y-2">
              {dialog.method === "input" ? (
                <div className="flex gap-2">
                  <input
                    autoFocus
                    value={value}
                    onChange={(e) => setValue(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                        onAnswer(dialog.id, { value });
                      }
                    }}
                    placeholder={dialog.placeholder ?? (isZh ? "请输入你的决定或修改要求…" : "Type a value…")}
                    className="min-w-0 flex-1 rounded-xl border border-line-strong bg-app px-3 py-2 text-[12.5px] text-fg placeholder:text-fg-faint focus:border-line-focus focus:outline-none"
                  />
                  <button
                    type="button"
                    onClick={() => onAnswer(dialog.id, { value })}
                    className="shrink-0 rounded-xl bg-primary px-4 py-2 text-[12.5px] font-medium text-primary-fg hover:bg-primary-hover"
                  >
                    {isZh ? "提交" : "Submit"}
                  </button>
                </div>
              ) : (
                <>
                  <textarea
                    autoFocus
                    value={value}
                    onChange={(e) => setValue(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
                        e.preventDefault();
                        onAnswer(dialog.id, { value });
                      }
                    }}
                    rows={5}
                    className="w-full resize-y rounded-xl border border-line-strong bg-app px-3 py-2 font-mono text-[12px] text-fg placeholder:text-fg-faint focus:border-line-focus focus:outline-none"
                  />
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[11px] text-fg-faint">
                      {isZh ? "Ctrl+Enter 提交" : "Ctrl+Enter to submit"}
                    </span>
                    <button
                      type="button"
                      onClick={() => onAnswer(dialog.id, { value })}
                      className="rounded-xl bg-primary px-4 py-1.5 text-[12.5px] font-medium text-primary-fg hover:bg-primary-hover"
                    >
                      {isZh ? "提交" : "Submit"}
                    </button>
                  </div>
                </>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export function Toasts({ toasts, onDismiss }: { toasts: Toast[]; onDismiss: (id: string) => void }) {
  return (
    <div className="pointer-events-none fixed inset-x-4 bottom-4 z-[80] flex flex-col gap-2 sm:left-auto sm:right-5 sm:w-[340px]">
      {toasts.map((t) => (
        <div
          key={t.id}
          className={cn(
            "panel-pop glass-popover pointer-events-auto flex items-start gap-2.5 rounded-xl border px-3.5 py-2.5 text-[12.5px]",
            t.kind === "error" && "border-danger/35 bg-danger-surface/85 text-danger-soft",
            t.kind === "warning" && "border-warning/35 bg-warning-surface/85 text-warning-soft",
            t.kind === "info" && "text-fg-secondary",
          )}
        >
          {t.kind === "error" ? (
            <AlertTriangle size={14} className="mt-0.5 shrink-0" />
          ) : (
            <Info size={14} className="mt-0.5 shrink-0" />
          )}
          <span className="flex-1">{t.message}</span>
          <button onClick={() => onDismiss(t.id)} className="opacity-60 hover:opacity-100">
            <X size={13} />
          </button>
        </div>
      ))}
    </div>
  );
}
