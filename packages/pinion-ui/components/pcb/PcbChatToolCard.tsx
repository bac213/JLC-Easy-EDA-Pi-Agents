"use client";

import { memo, useMemo } from "react";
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
  "eda_pcb_overview",
  "eda_pcb_set_board_outline",
  "eda_pcb_floorplan_draft",
  "eda_pcb_inspect_selection",
  "eda_pcb_trial_edit",
  "eda_pcb_preview_copper",
  "eda_pcb_export_module_digest",
  "eda_pcb_constraints",
  "eda_pcb_handoff_scan",
  "eda_pcb_save_brief",
  "eda_pcb_topology_matrix",
  "eda_pcb_floorplan_preview",
  "eda_pcb_save_floorplan",
  "eda_pcb_load_module_digests",
  "eda_pcb_trunk_route_preview",
  "eda_pcb_full_audit",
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
  degradations_unchanged?: boolean;
  degradations_count?: { blocker?: number; warn?: number };
  _offloaded?: {
    path?: string;
    original_bytes?: number;
    total_lines?: number;
  };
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
    locked_refs_count?: number;
    assembly_clearances?: unknown[];
    assembly_clearances_count?: number;
    protected_exits?: unknown[];
    protected_exits_count?: number;
    priority_targets?: unknown[];
    priority_targets_count?: number;
  };
  coupling_edges?: unknown[];
  coupling_edges_count?: number;
  power_tree?: unknown[];
  power_tree_count?: number;
  current_macro_crossings?: unknown[];
  current_macro_crossings_count?: number;
  zone_count?: number;
  anchor_count?: number;
  proposed_macro_crossings?: number;
  baseline_macro_crossings?: number;
  weighted_manhattan_mm?: number;
  issues?: DegradationView[];
  digest_count?: number;
  missing_modules?: string[];
  inter_module_pairs?: unknown[];
  inter_module_pairs_count?: number;
  planned_count?: number;
  blocked_count?: number;
  total_vias?: number;
  verdict?: "pass" | "needs_fix";
  counts?: { blocker?: number; warn?: number; info?: number };
  findings?: Array<{ severity?: "blocker" | "warn" | "info"; title?: string; detail?: string }>;
  dispatch_queue?: Array<{ target_role?: string; target_module?: string; blocker_count?: number; warn_count?: number }>;
  // P0/P1 PCB Orchestrator & Macro fields
  active_board?: {
    has_board_outline?: boolean;
    outline_status?: string;
    board_outline_kind?: string;
    part_count?: number;
    board_mm?: { width?: number; height?: number };
    total_footprint_area_mm2?: number;
    recommended_board_sizes_mm?: Array<{ label?: string; widthMm?: number; heightMm?: number }>;
  };
  shape?: string;
  cornerMm?: number;
  board_mm?: { width?: number; height?: number };
  boardOutlineKind?: string;
  usedMacroNeural?: boolean;
  usedSchematicPriors?: boolean;
  feasible?: boolean;
  lockable?: boolean;
  baselineStatus?: string;
  asciiMap?: string;
  modules?: Array<{ moduleId?: string }>;
  workOrders?: Array<{ moduleId?: string }>;
  macroAdvice?: { metrics?: { strategy?: string; refinerSteps?: number; macroCrossings?: number } };
  metrics_macro?: { strategy?: string; refinerSteps?: number; macroCrossings?: number };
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

export function canParsePcbPayload(text: string): boolean {
  return tryParseJson(text) !== null;
}

export const PcbChatToolCard = memo(function PcbChatToolCard({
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
  const isPcb = isPcbToolName(toolName);
  const data = useMemo(() => (isPcb ? tryParseJson(resultText) : null), [isPcb, resultText]);
  if (!isPcb || !data) return null;

  const anchorRef = data.anchor_ref ?? data.anchor?.ref ?? "";
  const auditFindings: DegradationView[] = (data.findings ?? [])
    .filter((f) => f.severity === "blocker" || f.severity === "warn")
    .map((f) => ({
      severity: f.severity === "blocker" ? "blocker" : "warn",
      summary: [f.title, f.detail].filter(Boolean).join("："),
    }));
  const degradations =
    data.degradations_after ?? data.degradations ?? data.issues ?? auditFindings;
  const blockers = degradations.filter((d) => d.severity === "blocker");
  const warns = degradations.filter((d) => d.severity !== "blocker");
  const degCountObj =
    data.degradations_count !== null && typeof data.degradations_count === "object"
      ? data.degradations_count
      : null;
  const unchangedDegHasCount =
    data.degradations_unchanged === true &&
    degCountObj !== null &&
    typeof degCountObj.blocker === "number" &&
    Number.isInteger(degCountObj.blocker) &&
    degCountObj.blocker >= 0 &&
    typeof degCountObj.warn === "number" &&
    Number.isInteger(degCountObj.warn) &&
    degCountObj.warn >= 0;
  const unchangedDegBlocker = unchangedDegHasCount ? degCountObj!.blocker! : 0;
  const unchangedDegWarn = unchangedDegHasCount ? degCountObj!.warn! : 0;
  const hasUnchangedDegradations =
    data.degradations_unchanged === true && (!unchangedDegHasCount || unchangedDegBlocker + unchangedDegWarn > 0);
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
      case "eda_pcb_overview":
        return { label: "P0 · PCB 实板概览", cls: "border-info/35 bg-info/12 text-info", icon: CircuitBoard };
      case "eda_pcb_set_board_outline":
        return { label: "P0 · 板框绘制", cls: "border-accent/35 bg-accent/12 text-accent", icon: CircuitBoard };
      case "eda_pcb_floorplan_draft":
        return { label: "P1 · Macro 宏观草案", cls: "border-accent/35 bg-accent/12 text-accent", icon: Sparkles };
      case "eda_pcb_topology_matrix":
      case "eda_pcb_floorplan_preview":
      case "eda_pcb_save_floorplan":
        return { label: "P1 · 整板规划", cls: "border-accent/35 bg-accent/12 text-accent", icon: CircuitBoard };
      case "eda_pcb_load_module_digests":
      case "eda_pcb_trunk_route_preview":
        return { label: "Stage 4 · 跨模组干线", cls: "border-success/35 bg-success/12 text-success", icon: Route };
      case "eda_pcb_full_audit":
        return {
          label: data.verdict === "pass" ? "Stage 5 · 终审通过" : "Stage 5 · 终审整改单",
          cls:
            data.verdict === "pass"
              ? "border-success/35 bg-success/12 text-success"
              : "border-warning/35 bg-warning/12 text-warning",
          icon: CheckCircle2,
        };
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
      const lockedLen = data.constraints.locked_refs_count ?? data.constraints.locked_refs?.length ?? 0;
      const asmLen = data.constraints.assembly_clearances_count ?? data.constraints.assembly_clearances?.length ?? 0;
      const exitLen = data.constraints.protected_exits_count ?? data.constraints.protected_exits?.length ?? 0;
      return `锁定 ${lockedLen} · 装配留空 ${asmLen} · 保护出口 ${exitLen}`;
    }
    if (toolName === "eda_pcb_handoff_scan") {
      const uncertainCaps = (data.pcb?.decoupling_candidates ?? []).filter((c) => c.needs_ownership_confirm).length;
      return `交接模式：${data.detected_source ?? "unknown"} · 器件 ${data.pcb?.total_parts ?? 0} · 网络 ${data.pcb?.total_nets ?? 0}${uncertainCaps ? ` · 待确认退耦 ${uncertainCaps}` : ""}`;
    }
    if (toolName === "eda_pcb_save_brief" && data.summary && typeof data.summary === "object") {
      const s = data.summary as Record<string, unknown>;
      return `已落盘 pcb-brief.yaml · 模块 ${String(s.modules ?? 0)} · 网络 ${String(s.nets ?? 0)} · 退耦/外围 ${String(s.peripherals ?? 0)}`;
    }
    if (toolName === "eda_pcb_topology_matrix") {
      const edgesLen = data.coupling_edges?.length ?? data.coupling_edges_count ?? 0;
      const powerLen = data.power_tree?.length ?? data.power_tree_count ?? 0;
      const crossLen = data.current_macro_crossings?.length ?? data.current_macro_crossings_count;
      return `耦合边 ${edgesLen} 条 · 电源树 ${powerLen} 轨${crossLen !== undefined ? ` · 现状宏观交叉 ${crossLen}` : ""}`;
    }
    if (toolName === "eda_pcb_overview" && data.active_board) {
      const ab = data.active_board;
      if (ab.has_board_outline && ab.board_mm) {
        return `实板就绪 · ${ab.board_mm.width ?? 0}×${ab.board_mm.height ?? 0} mm（${ab.board_outline_kind ?? "rect"}）· 器件 ${ab.part_count ?? 0}`;
      }
      const rec = ab.recommended_board_sizes_mm?.[1] ?? ab.recommended_board_sizes_mm?.[0];
      return `板框未就绪（${ab.outline_status ?? "missing"}）· 器件 ${ab.part_count ?? 0}${rec ? ` · 推荐参考 ${rec.widthMm}×${rec.heightMm} mm` : ""}`;
    }
    if (toolName === "eda_pcb_set_board_outline" && data.board_mm) {
      return `板框已绘制并回读 · ${data.board_mm.width ?? 0}×${data.board_mm.height ?? 0} mm · ${data.shape ?? data.boardOutlineKind ?? "rect"}${data.cornerMm ? `（倒/圆角 ${data.cornerMm} mm）` : ""}`;
    }
    if (toolName === "eda_pcb_floorplan_draft") {
      const modCount = data.modules?.length ?? data.workOrders?.length ?? 0;
      const mode = data.usedMacroNeural
        ? `Macro+ref4${data.usedSchematicPriors ? "+SCH" : ""}`
        : "几何回退";
      return `${mode} · ${modCount} 模块 · ${data.feasible ? "几何可行" : "不可行"} · ${data.lockable ? "可锁单" : `基线:${data.baselineStatus ?? "待核对"}`}`;
    }
    if (toolName === "eda_pcb_floorplan_preview" || toolName === "eda_pcb_save_floorplan") {
      const cross =
        data.baseline_macro_crossings !== undefined
          ? `宏观交叉 ${data.baseline_macro_crossings} → ${data.proposed_macro_crossings ?? 0}`
          : `宏观交叉 ${data.proposed_macro_crossings ?? 0}`;
      return `分区 ${data.zone_count ?? 0} · 主件 ${data.anchor_count ?? 0} · ${cross}${data.weighted_manhattan_mm !== undefined ? ` · 加权距 ${data.weighted_manhattan_mm} mm` : ""}`;
    }
    if (toolName === "eda_pcb_load_module_digests") {
      const pairsLen = data.inter_module_pairs?.length ?? data.inter_module_pairs_count ?? 0;
      return `已加载 ${data.digest_count ?? 0} 份压缩摘要 · 跨模组端口对 ${pairsLen}${data.missing_modules?.length ? ` · 缺口模块：${data.missing_modules.join(", ")}` : ""}`;
    }
    if (toolName === "eda_pcb_trunk_route_preview") {
      return `跨模组干线已规划 ${data.planned_count ?? 0} 条 · 受阻 ${data.blocked_count ?? 0} 条 · 建议过孔 ${data.total_vias ?? 0} 个`;
    }
    if (toolName === "eda_pcb_full_audit") {
      return `终审结论：${data.verdict === "pass" ? "PASS" : "NEEDS FIX"} · 阻断 ${data.counts?.blocker ?? 0} · 警告 ${data.counts?.warn ?? 0} · 回派单 ${data.dispatch_queue?.length ?? 0} 份（已落盘 .eda-agent/pcb-review-report.md）`;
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

        {typeof data.asciiMap === "string" && data.asciiMap.trim() && (
          <pre className="overflow-x-auto rounded-lg border border-line bg-app/80 p-2 font-mono text-[10px] leading-tight text-fg-secondary">
            {data.asciiMap}
          </pre>
        )}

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

        {hasUnchangedDegradations && (
          <div className="inline-flex items-center gap-1.5 rounded-md border border-warning/30 bg-warning/10 px-2 py-0.5 text-[11px] text-warning">
            <AlertTriangle size={12} />
            <span>
              {unchangedDegHasCount
                ? `降质项与上一步一致（阻断 ${unchangedDegBlocker} · 警告 ${unchangedDegWarn}）`
                : "降质项与上一步一致（数量未知）"}
            </span>
          </div>
        )}

        {(toolName === "eda_pcb_inspect_selection" || toolName === "eda_pcb_trial_edit") &&
          degradations.length === 0 &&
          !hasUnchangedDegradations &&
          !data.warning && (
            <div className="inline-flex items-center gap-1 rounded-md border border-success/30 bg-success/10 px-2 py-0.5 text-[11px] text-success">
              <CheckCircle2 size={12} />
              <span>未检出启发式降质项</span>
            </div>
          )}

        {data._offloaded?.path && (
          <div className="inline-flex flex-wrap items-center gap-1.5 rounded-md border border-line bg-app/75 px-2 py-0.5 font-mono text-[10.5px] text-fg-muted">
            <FileArchive size={11} className="shrink-0 text-accent" />
            <span>完整明细已卸载至 {data._offloaded.path}</span>
            {typeof data._offloaded.original_bytes === "number" && (
              <span>({(data._offloaded.original_bytes / 1024).toFixed(1)} KB)</span>
            )}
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
              loading="lazy"
              decoding="async"
              className="max-h-64 w-full object-contain"
            />
          </button>
        )}
      </div>
    </div>
  );
});
