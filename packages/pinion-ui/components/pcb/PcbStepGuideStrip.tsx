"use client";

import {
  AlertTriangle,
  CheckCircle2,
  ChevronRight,
  Compass,
  Sparkles,
} from "lucide-react";
import type { PcbInspectorTab } from "@/lib/eda/pcb-workbench";
import type { WorkbenchStepGuide } from "@/lib/eda/pcb-workflow";
import { cn } from "@/lib/utils";

const STEP_NUMS = ["①", "②", "③", "④"] as const;

export function PcbStepGuideStrip({
  guide,
  onSelectTab,
}: {
  guide: WorkbenchStepGuide;
  onSelectTab: (tab: PcbInspectorTab) => void;
}) {
  const ToneIcon =
    guide.tone === "success"
      ? CheckCircle2
      : guide.tone === "warning" || guide.tone === "danger"
        ? AlertTriangle
        : guide.tone === "accent"
          ? Sparkles
          : Compass;

  const toneClasses =
    guide.tone === "success"
      ? "border-success/30 bg-success/10 text-success"
      : guide.tone === "warning"
        ? "border-warning/35 bg-warning/10 text-warning"
        : guide.tone === "danger"
          ? "border-danger/35 bg-danger/10 text-danger"
          : guide.tone === "accent"
            ? "border-accent/35 bg-accent/10 text-accent"
            : "border-line bg-raised/70 text-fg-muted";

  return (
    <div
      aria-label="局部布局步骤指引"
      className="relative z-10 flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-line bg-panel/80 px-3.5 py-1.5 backdrop-blur-sm sm:px-4"
    >
      {/* 4-step breadcrumb */}
      <nav aria-label="操作步骤" className="flex flex-wrap items-center gap-1">
        {guide.steps.map((step, idx) => {
          const clickable = Boolean(step.targetTab);
          const chipClass = cn(
            "inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] font-medium transition",
            step.state === "done"
              ? "text-success"
              : step.state === "active"
                ? "border border-accent/35 bg-accent/12 text-accent"
                : "text-fg-subtle",
            clickable && "cursor-pointer hover:bg-raised hover:text-fg",
          );
          return (
            <div key={step.index} className="flex items-center gap-0.5">
              {idx > 0 && <ChevronRight size={11} className="text-fg-subtle" />}
              {clickable && step.targetTab ? (
                <button
                  type="button"
                  onClick={() => onSelectTab(step.targetTab!)}
                  className={chipClass}
                >
                  {step.state === "done" ? (
                    <CheckCircle2 size={11} className="shrink-0" />
                  ) : (
                    <span className="font-mono text-[10.5px]">{STEP_NUMS[step.index - 1]}</span>
                  )}
                  <span>{step.label}</span>
                  {step.optional && (
                    <span className="hidden text-[10px] opacity-75 xl:inline">（可选）</span>
                  )}
                </button>
              ) : (
                <span className={chipClass}>
                  {step.state === "done" ? (
                    <CheckCircle2 size={11} className="shrink-0" />
                  ) : (
                    <span className="font-mono text-[10.5px]">{STEP_NUMS[step.index - 1]}</span>
                  )}
                  <span>{step.label}</span>
                </span>
              )}
            </div>
          );
        })}
      </nav>

      {/* Live next-action sentence */}
      <div
        className={cn(
          "flex min-w-0 flex-1 items-center gap-1.5 rounded-lg border px-2.5 py-1 text-[11.5px] sm:max-w-[68%]",
          toneClasses,
        )}
      >
        <ToneIcon size={12.5} className="shrink-0" />
        <span className="truncate font-medium" title={guide.headline}>
          {guide.headline}
        </span>
      </div>
    </div>
  );
}
