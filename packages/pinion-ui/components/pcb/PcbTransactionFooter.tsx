"use client";

import { useState } from "react";
import {
  Check,
  ChevronUp,
  CircleAlert,
  ClipboardList,
  LoaderCircle,
  RefreshCw,
  ShieldAlert,
} from "lucide-react";
import type { PcbInspectorTab, PcbTransactionManifest } from "@/lib/eda/pcb-workbench";
import { cn } from "@/lib/utils";

export function PcbTransactionFooter({
  stage,
  statusText,
  loading,
  isDemo,
  isTrialView,
  panel,
  movesCount,
  turnsCount,
  manifest,
  canRebind = false,
  activeClearanceRefs = [],
  onClearClearances,
  onRebind,
  onClose,
  onGoToPlan,
  onConfirm,
  onConfirmCombined,
}: {
  stage: string;
  statusText: string;
  loading: boolean;
  isDemo: boolean;
  isTrialView: boolean;
  panel: PcbInspectorTab;
  movesCount: number;
  turnsCount: number;
  manifest: PcbTransactionManifest;
  canRebind?: boolean;
  activeClearanceRefs?: string[];
  onClearClearances?: () => void;
  onRebind?: () => void;
  onClose: () => void;
  onGoToPlan: () => void;
  onConfirm: () => void;
  onConfirmCombined?: () => void;
}) {
  const [manifestOpen, setManifestOpen] = useState(false);
  const displayCopperCount = manifest.combinedCopperCount || manifest.addedCopperCount;

  return (
    <footer className="glass-chrome relative z-20 shrink-0 border-t px-4 py-2.5">
      {/* Expandable M4c Transaction Manifest Drawer */}
      {manifestOpen && (
        <div className="expand-reveal mb-2.5 rounded-xl border border-line-strong bg-panel/95 p-3 text-[12px] shadow-[0_12px_32px_-12px_var(--pinion-shadow-color)]">
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 font-semibold text-fg">
              <ClipboardList size={13.5} className="text-accent" />
              事务变更清单（M4c 分项核验）
            </span>
            <span
              className={cn(
                "rounded-md border px-2 py-0.5 text-[10.5px] font-medium",
                manifest.writeAllowed || manifest.combinedWriteAllowed
                  ? "border-success/35 bg-success/12 text-success"
                  : "border-warning/35 bg-warning/12 text-warning",
              )}
            >
              {manifest.combinedWriteAllowed
                ? "允许摆件+同层铜线原子写入"
                : manifest.writeAllowed
                  ? "允许纯摆件写入"
                  : "写保护中"}
            </span>
          </div>
          <div className="mt-2 grid grid-cols-2 gap-2 font-mono text-[11.5px] tabular-nums sm:grid-cols-4">
            <div className="rounded-lg border border-line bg-app/70 px-2.5 py-1.5">
              <div className="font-sans text-[10px] text-fg-subtle">拟移动器件</div>
              <div className="mt-0.5 text-fg">
                {manifest.moveCount} 件{manifest.rotateCount > 0 ? `（含转 ${manifest.rotateCount}）` : ""}
              </div>
            </div>
            <div className="rounded-lg border border-line bg-app/70 px-2.5 py-1.5">
              <div className="font-sans text-[10px] text-fg-subtle">拟新增铜线</div>
              <div className="mt-0.5 text-fg">{displayCopperCount} 条</div>
            </div>
            <div className="rounded-lg border border-line bg-app/70 px-2.5 py-1.5">
              <div className="font-sans text-[10px] text-fg-subtle">保留已有铜</div>
              <div className="mt-0.5 text-fg">{manifest.preservedCopperCount} 条</div>
            </div>
            <div className="rounded-lg border border-line bg-app/70 px-2.5 py-1.5">
              <div className="font-sans text-[10px] text-fg-subtle">待复核引线</div>
              <div className={cn("mt-0.5", manifest.unresolvedGuideCount > 0 ? "text-warning" : "text-success")}>
                {manifest.unresolvedGuideCount} 条
              </div>
            </div>
          </div>
          <p className="mt-2 text-[11.5px] text-fg-secondary">{manifest.scopeNote}</p>
          <p className="mt-0.5 text-[11px] text-fg-subtle">{manifest.undoNote}</p>
          {manifest.writeBlockReason && (
            <p className="mt-1.5 flex items-center gap-1.5 text-[11.5px] text-warning">
              <ShieldAlert size={12.5} className="shrink-0" />
              <span>{manifest.writeBlockReason}</span>
            </p>
          )}
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2.5">
        <div
          role="status"
          data-stage={stage}
          className={cn(
            "flex min-w-0 flex-1 items-center gap-2 text-[12.5px]",
            stage === "done"
              ? "text-success"
              : stage === "error" || stage === "expired"
                ? "text-warning"
                : isTrialView || isDemo
                  ? "text-accent"
                  : "text-fg-muted",
          )}
        >
          {stage === "done" ? (
            <Check size={15} className="shrink-0" />
          ) : stage === "error" || stage === "expired" ? (
            <CircleAlert size={15} className="shrink-0" />
          ) : loading ? (
            <LoaderCircle size={15} className="shrink-0 animate-spin" />
          ) : null}
          <span className="truncate">{statusText}</span>
        </div>

        <button
          type="button"
          aria-expanded={manifestOpen}
          onClick={() => setManifestOpen((v) => !v)}
          className="btn-press inline-flex items-center gap-1.5 rounded-lg border border-line bg-raised/70 px-2.5 py-1.5 text-[11.5px] font-medium text-fg-secondary transition hover:bg-active hover:text-fg"
        >
          <ClipboardList size={12.5} />
          <span className="font-mono tabular-nums">
            变更清单 · {manifest.moveCount}件/{displayCopperCount}铜
          </span>
          <ChevronUp
            size={12}
            className={cn("transition-transform", !manifestOpen && "rotate-180")}
          />
        </button>

        {activeClearanceRefs.length > 0 && onClearClearances && stage === "ready" && !isDemo && (
          <button
            type="button"
            onClick={onClearClearances}
            title="当前生效着持久装配留空（已在画布以虚线标出），点击一键清空并重算"
            className="btn-press inline-flex items-center gap-1 rounded-lg border border-warning/40 bg-warning/12 px-2.5 py-1.5 text-[11.5px] font-medium text-warning transition hover:bg-warning/20"
          >
            <span>清空留空 ({activeClearanceRefs.join("、")})</span>
          </button>
        )}

        <button
          type="button"
          disabled={loading}
          onClick={onClose}
          className="btn-press rounded-lg border border-line-strong bg-raised px-3.5 py-1.5 text-[12.5px] font-medium text-fg-secondary transition hover:bg-active hover:text-fg disabled:opacity-50"
        >
          {stage === "ready" ? "取消" : "关闭"}
        </button>

        {canRebind && onRebind ? (
          <button
            type="button"
            disabled={loading}
            onClick={onRebind}
            title="保留当前摆件方案，按嘉立创最新画布重新核验无碰后继续写入"
            className="btn-press inline-flex items-center gap-1.5 rounded-lg bg-primary px-4 py-1.5 text-[12.5px] font-semibold text-primary-fg transition hover:bg-primary-hover disabled:opacity-50"
          >
            <RefreshCw size={13.5} />
            <span>按当前画布重新核验</span>
          </button>
        ) : stage === "ready" && panel === "routes" && manifest.combinedWriteAllowed && onConfirmCombined ? (
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={onGoToPlan}
              className="btn-press inline-flex items-center gap-1.5 rounded-lg border border-line-strong bg-raised px-3.5 py-1.5 text-[12px] font-medium text-fg transition hover:bg-active"
            >
              仅确认摆件 ({movesCount})
            </button>
            <button
              type="button"
              title="将摆件与已核验同层铜线放入同一命令组原子写入，支持单次 Ctrl+Z 整组撤销"
              onClick={(e) => {
                if (e.isTrusted) onConfirmCombined();
              }}
              className="btn-press inline-flex items-center gap-1.5 rounded-lg bg-success px-4 py-1.5 text-[12.5px] font-semibold text-primary-fg transition hover:brightness-110"
            >
              <Check size={14} />
              <span>确认摆件 + {manifest.combinedCopperCount} 条同层铜线</span>
            </button>
          </div>
        ) : stage === "ready" && panel !== "plan" && movesCount > 0 ? (
          <button
            type="button"
            onClick={onGoToPlan}
            className="btn-press inline-flex items-center gap-1.5 rounded-lg bg-primary px-4 py-1.5 text-[12.5px] font-semibold text-primary-fg transition hover:bg-primary-hover"
          >
            核对摆放 {movesCount} 件
          </button>
        ) : (
          stage !== "done" && (
            <button
              type="button"
              disabled={stage !== "ready" || !manifest.writeAllowed}
              title={
                stage !== "ready"
                  ? "当前方案尚未就绪，请先重新核验或重新读取"
                  : manifest.writeBlockReason ?? "将当前方案整组写入嘉立创并回读"
              }
              onClick={(e) => {
                if (e.isTrusted) onConfirm();
              }}
              className="btn-press inline-flex items-center gap-1.5 rounded-lg bg-success px-4 py-1.5 text-[12.5px] font-semibold text-primary-fg transition hover:brightness-110 disabled:cursor-default disabled:opacity-45"
            >
              <Check size={14} />
              <span>
                {isDemo
                  ? "离线演示只读"
                  : `${turnsCount ? "确认摆放" : "确认平移"}${movesCount ? ` ${movesCount} 件` : ""}`}
              </span>
            </button>
          )
        )}
      </div>
    </footer>
  );
}
