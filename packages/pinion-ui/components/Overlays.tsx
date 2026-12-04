"use client";

import { useState } from "react";
import { AlertTriangle, Check, ChevronDown, ChevronUp, Info, X } from "lucide-react";
import { cn } from "@/lib/utils";
import type { ExtensionUiRequest } from "@/lib/control/types";
import type { Toast } from "@/hooks/usePiSession";
import { useI18n } from "./I18nProvider";

export function DialogModal({
  dialog,
  totalCount = 1,
  onAnswer,
}: {
  dialog: ExtensionUiRequest;
  totalCount?: number;
  onAnswer: (id: string, payload: { value?: string; confirmed?: boolean; cancelled?: boolean }) => void;
}) {
  const { locale } = useI18n();
  const isZh = locale === "zh-CN";
  const [collapsed, setCollapsed] = useState(false);
  const [value, setValue] = useState(
    dialog.method === "editor" ? (dialog.prefill ?? "") : "",
  );

  return (
    <div
      role="region"
      aria-label={dialog.title ?? (isZh ? "Agent 决策请求" : "Agent request")}
      className="fade-up mb-2.5 overflow-hidden rounded-2xl border border-primary/40 bg-panel shadow-lg"
    >
      <div className="flex items-center gap-2 border-b border-line/80 bg-primary/[0.06] px-3.5 py-2.5">
        <span className="streaming-dot h-2 w-2 shrink-0 rounded-full bg-primary" />
        <span className="shrink-0 rounded-md bg-primary/15 px-1.5 py-0.5 text-[10.5px] font-medium text-primary">
          {isZh ? "待你拍板" : "Input needed"}
        </span>
        {totalCount > 1 && (
          <span className="shrink-0 rounded-md bg-raised px-1.5 py-0.5 text-[10px] font-medium text-fg-subtle">
            1/{totalCount}
          </span>
        )}
        <button
          type="button"
          onClick={() => setCollapsed((c) => !c)}
          className="min-w-0 flex-1 truncate text-left text-[13px] font-semibold text-fg hover:text-primary"
          title={dialog.title ?? (isZh ? "Agent 决策请求" : "Agent request")}
        >
          {dialog.title ?? (isZh ? "Agent 决策请求" : "Agent request")}
        </button>
        <button
          type="button"
          onClick={() => setCollapsed((c) => !c)}
          className="rounded-lg p-1 text-fg-subtle transition hover:bg-raised hover:text-fg"
          title={collapsed ? (isZh ? "展开选项" : "Expand") : (isZh ? "收起以查看对话" : "Collapse")}
          aria-expanded={!collapsed}
        >
          {collapsed ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
        </button>
        <button
          type="button"
          onClick={() => onAnswer(dialog.id, { cancelled: true })}
          className="rounded-lg px-2 py-1 text-[11.5px] text-fg-subtle transition hover:bg-raised hover:text-fg"
        >
          {isZh ? "暂不处理" : "Dismiss"}
        </button>
      </div>

      {!collapsed && (
        <div className="px-3.5 py-3">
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
            "fade-up pointer-events-auto flex items-start gap-2.5 rounded-xl border px-3.5 py-2.5 text-[12.5px] shadow-xl backdrop-blur",
            t.kind === "error" && "border-danger/30 bg-danger-surface/90 text-danger-soft",
            t.kind === "warning" && "border-warning/30 bg-warning-surface/90 text-warning-soft",
            t.kind === "info" && "border-line-strong bg-panel/95 text-fg-secondary",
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
