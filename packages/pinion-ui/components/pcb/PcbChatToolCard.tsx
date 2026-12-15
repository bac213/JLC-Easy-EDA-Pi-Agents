"use client";

import {
  AlertTriangle,
  CheckCircle2,
  CircuitBoard,
  ExternalLink,
  FileArchive,
  LockKeyhole,
  Route,
  Sparkles,
} from "lucide-react";
import { cn } from "@/lib/utils";

const PCB_CARD_TOOLS = new Set([
  "eda_pcb_inspect_selection",
  "eda_pcb_trial_edit",
  "eda_pcb_preview_copper",
  "eda_pcb_export_module_digest",
  "eda_pcb_constraints",
  "eda_pcb_handoff_scan",
  "eda_pcb_save_brief",
]);

export function isPcbToolName(name: string): boolean {
  return PCB_CARD_TOOLS.has(name);
}

interface DegradationView {
  code?: string;
  severity?: "blocker" | "warn";
  summary?: string;
}

interface ParsedPcbPayload {
  ok?: boolean;
  workbench_url?: string;
  anchor?: { ref?: string; name?: string };
  anchor_ref?: string;
  summary?: string | Record<string, unknown>;
  warning?: string | null;
  metrics?: {
    moveCount?: number;
    maxMm?: number;
    crossings?: number;
    affectedExits?: number;
    unresolvedExits?: number;
    unresolvedLocal?: number;
  };
  metrics_diff?: {
    badges?: string[];
  };
  degradations?: DegradationView[];
  degradations_after?: DegradationView[];
  proposed_count?: number;
  unsupported_count?: number;
  exits?: number;
  unresolved_exits?: number;
  rules_mm?: { width?: number; pad_clearance?: number; track_clearance?: number; edge_clearance?: number };
  module_id?: string;
  relative_path?: string;
  exit_port_count?: number;
  local_copper_status?: { placed_count?: number; connected_local_nets?: string[]; unresolved_nets?: string[] };
  detected_source?: string;
  pcb?: { total_parts?: number; total_nets?: number; decoupling_candidates?: Array<{ needs_ownership_confirm?: boolean }> };
  constraints?: {
    locked_refs?: unknown[];
    assembly_clearances?: unknown[];
    protected_exits?: unknown[];
    priority_targets?: unknown[];
  };
}

function tryParseJson(text: string): ParsedPcbPayload | null {
  if (!text) return null;
  const trimmed = text.trim();
  if (!trimmed.startsWith("{")) return null;
  try {
    const parsed = JSON.parse(trimmed) as ParsedPcbPayload;
    if (!parsed || typeof parsed !== "object" || parsed.ok === false) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function PcbChatToolCard({
  toolName,
  resultText,
  previewSrc,
  onOpenImage,
}: {
  toolName: string;
  resultText: string;
  previewSrc?: string;
  onOpenImage?: () => void;
}) {
  if (!isPcbToolName(toolName)) return null;
  const data = tryParseJson(resultText);
  if (!data) return null;

  const anchorRef = data.anchor_ref ?? data.anchor?.ref ?? "";
  const degradations = data.degradations_after ?? data.degradations ?? [];
  const blockers = degradations.filter((d) => d.severity === "blocker");
  const warns = degradations.filter((d) => d.severity !== "blocker");
  const diffBadges = data.metrics_diff?.badges ?? [];

  const workbenchHref =
    typeof data.workbench_url === "string" && data.workbench_url.startsWith("/pcb-layout")
      ? data.workbench_url
      : toolName === "eda_pcb_inspect_selection" ||
          toolName === "eda_pcb_trial_edit" ||
          toolName === "eda_pcb_preview_copper"
        ? "/pcb-layout"
        : null;

  const badgeMeta = (() => {
    switch (toolName) {
      case "eda_pcb_trial_edit":
        return { label: "Stage 3 · 沙盒试排", cls: "border-accent/35 bg-accent/12 text-accent", icon: Sparkles };
      case "eda_pcb_inspect_selection":
        return { label: "Stage 3 · 局部体检", cls: "border-info/35 bg-info/12 text-info", icon: CircuitBoard };
      case "eda_pcb_preview_copper":
        return { label: "M4b · 只读铜线预览", cls: "border-success/35 bg-success/12 text-success", icon: Route };
      case "eda_pcb_export_module_digest":
        return { label: "Stage 3 → 4 压缩摘要", cls: "border-accent/35 bg-accent/12 text-accent", icon: FileArchive };
      case "eda_pcb_constraints":
        return { label: "持久化约束同步", cls: "border-info/35 bg-info/12 text-info", icon: LockKeyhole };
      default:
        return { label: "Stage 1 · PCB 交接", cls: "border-info/35 bg-info/12 text-info", icon: CircuitBoard };
    }
  })();
  const StageIcon = badgeMeta.icon;

  const headline = (() => {
    if (typeof data.summary === "string" && data.summary.trim()) return data.summary;
    if (toolName === "eda_pcb_inspect_selection" && anchorRef) {
      return `${anchorRef} 局部选区：拟放 ${data.metrics?.moveCount ?? 0} 件 · 最大脚距 ${(data.metrics?.maxMm ?? 0).toFixed(2)} mm · 交叉 ${data.metrics?.crossings ?? 0}`;
    }
    if (toolName === "eda_pcb_preview_copper") {
      return `可核验铜线 ${data.proposed_count ?? 0} 段 · 待处理 ${data.unsupported_count ?? 0} 段 · 外引 ${data.exits ?? 0}（受阻 ${data.unresolved_exits ?? 0}）`;
    }
    if (toolName === "eda_pcb_export_module_digest") {
      return `已压缩导出 ${data.module_id ?? anchorRef} → ${data.relative_path ?? ".eda-agent/pcb-modules/"}（${data.exit_port_count ?? 0} 个外引出口）`;
    }
    if (toolName === "eda_pcb_constraints" && data.constraints) {
      return `锁定 ${data.constraints.locked_refs?.length ?? 0} · 装配留空 ${data.constraints.assembly_clearances?.length ?? 0} · 保护出口 ${data.constraints.protected_exits?.length ?? 0}`;
    }
    if (toolName === "eda_pcb_handoff_scan") {
      const uncertainCaps = (data.pcb?.decoupling_candidates ?? []).filter((c) => c.needs_ownership_confirm).length;
      return `交接模式：${data.detected_source ?? "unknown"} · 器件 ${data.pcb?.total_parts ?? 0} · 网络 ${data.pcb?.total_nets ?? 0}${uncertainCaps ? ` · 待确认退耦 ${uncertainCaps}` : ""}`;
    }
    if (toolName === "eda_pcb_save_brief" && data.summary && typeof data.summary === "object") {
      const s = data.summary as Record<string, unknown>;
      return `已落盘 pcb-brief.yaml · 模块 ${String(s.modules ?? 0)} · 网络 ${String(s.nets ?? 0)} · 退耦/外围 ${String(s.peripherals ?? 0)}`;
    }
    return "PCB 沙盒分析完成（零画布写入）";
  })();

  return (
    <div className="mb-2.5 overflow-hidden rounded-xl border border-line-strong/80 bg-panel/90">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line/80 bg-raised/55 px-3 py-2">
        <div className="flex min-w-0 items-center gap-2">
          <span
            className={cn(
              "inline-flex shrink-0 items-center gap-1 rounded-md border px-1.5 py-0.5 text-[10.5px] font-medium",
              badgeMeta.cls,
            )}
          >
            <StageIcon size={11} />
            {badgeMeta.label}
          </span>
          {anchorRef && (
            <span className="rounded bg-panel px-1.5 py-0.5 font-mono text-[11px] font-semibold text-fg">
              {anchorRef}
            </span>
          )}
        </div>
        {workbenchHref && (
          <a
            href={workbenchHref}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-accent/40 bg-accent/12 px-2.5 py-1 text-[11px] font-medium text-accent transition hover:bg-accent/20"
          >
            <span>打开工作台审阅</span>
            <ExternalLink size={11} />
          </a>
        )}
      </div>

      <div className="space-y-2 px-3 py-2.5">
        <div className="text-[12px] font-medium leading-relaxed text-fg">{headline}</div>

        {diffBadges.length > 0 && (
          <div className="flex flex-wrap gap-1.5">
            {diffBadges.map((b, i) => (
              <span
                key={i}
                className="rounded-md border border-line bg-raised px-2 py-0.5 font-mono text-[11px] text-fg-secondary"
              >
                {b}
              </span>
            ))}
          </div>
        )}

        {data.rules_mm && (
          <div className="flex flex-wrap gap-1.5 font-mono text-[10.5px] text-fg-muted">
            <span className="rounded border border-line bg-app/70 px-1.5 py-0.5">
              线宽 {data.rules_mm.width} mm
            </span>
            <span className="rounded border border-line bg-app/70 px-1.5 py-0.5">
              焊盘距 {data.rules_mm.pad_clearance} mm
            </span>
            <span className="rounded border border-line bg-app/70 px-1.5 py-0.5">
              线距 {data.rules_mm.track_clearance} mm
            </span>
            <span className="rounded border border-line bg-app/70 px-1.5 py-0.5">
              板边距 {data.rules_mm.edge_clearance} mm
            </span>
          </div>
        )}

        {data.warning && (
          <div className="flex items-start gap-1.5 rounded-lg border border-warning/35 bg-warning/10 px-2.5 py-1.5 text-[11.5px] text-warning">
            <AlertTriangle size={13} className="mt-0.5 shrink-0" />
            <span>试排复核警告：{data.warning}</span>
          </div>
        )}

        {blockers.length > 0 && (
          <div className="space-y-1 rounded-lg border border-danger/35 bg-danger/10 px-2.5 py-2 text-[11.5px] text-danger">
            {blockers.map((d, i) => (
              <div key={i} className="flex items-start gap-1.5">
                <AlertTriangle size={13} className="mt-0.5 shrink-0" />
                <span>{d.summary}</span>
              </div>
            ))}
          </div>
        )}

        {warns.length > 0 && (
          <div className="space-y-1 rounded-lg border border-warning/30 bg-warning/10 px-2.5 py-1.5 text-[11px] text-warning">
            {warns.slice(0, 3).map((d, i) => (
              <div key={i} className="flex items-start gap-1.5">
                <AlertTriangle size={12} className="mt-0.5 shrink-0" />
                <span>{d.summary}</span>
              </div>
            ))}
          </div>
        )}

        {(toolName === "eda_pcb_inspect_selection" || toolName === "eda_pcb_trial_edit") &&
          degradations.length === 0 &&
          !data.warning && (
            <div className="inline-flex items-center gap-1 rounded-md border border-success/30 bg-success/10 px-2 py-0.5 text-[11px] text-success">
              <CheckCircle2 size={12} />
              <span>未检出启发式降质项</span>
            </div>
          )}

        {previewSrc && (
          <button
            type="button"
            onClick={onOpenImage}
            className="block w-full overflow-hidden rounded-lg border border-line-strong/75 bg-code transition hover:border-accent/60"
            title="点击放大查看 PCB 局部图"
          >
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              src={previewSrc}
              alt={`${anchorRef || "PCB"} 局部预览`}
              className="max-h-64 w-full object-contain"
            />
          </button>
        )}
      </div>
    </div>
  );
}
