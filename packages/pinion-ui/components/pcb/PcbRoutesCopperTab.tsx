"use client";

import { AlertCircle, CheckCircle2, Layers, RefreshCw, Route } from "lucide-react";
import { editWarnings, routeSummary, type Review } from "@/lib/eda/pcb-layout";
import type { PcbCopperPreview, PcbCopperSegment } from "@/lib/eda/pcb-workbench";
import { cn } from "@/lib/utils";

export function PcbRoutesCopperTab({
  details,
  isHoverPreview,
  copperSegments,
  copper,
  copperMessage,
  copperLoading,
  onRefreshCopper,
  onFocusNet,
}: {
  details: Review;
  isHoverPreview: boolean;
  copperSegments: PcbCopperSegment[];
  copper?: PcbCopperPreview;
  copperMessage?: string;
  copperLoading?: boolean;
  onRefreshCopper?: () => void;
  onFocusNet: (net: string) => void;
}) {
  const warnings = editWarnings(details);
  const proposed = copperSegments.filter((s) => s.status === "proposed");
  const preserved = copperSegments.filter((s) => s.status === "preserved");
  const unsupported = copperSegments.filter((s) => s.status === "unsupported");
  const legs = proposed.flatMap(s => s.points.slice(1).map((p, i) =>
    Math.hypot(p.xNm - s.points[i].xNm, p.yNm - s.points[i].yNm) / 1e6));

  return (
    <div className="flex flex-col divide-y divide-line" onMouseLeave={() => onFocusNet("")}>
      {/* Section A: M3e-2m / M4a Route Guides (reference only) */}
      <div>
        <div className="sticky top-0 z-10 flex items-center justify-between bg-raised/90 px-4 py-1.5 text-[11px] font-medium text-fg-muted backdrop-blur-sm">
          <span className="inline-flex items-center gap-1.5">
            <Route size={12} className="text-warning" />
            规划引线（仅预估，不写铜）
          </span>
          {details.routes && (
            <span className="font-mono text-[10.5px] text-fg-secondary">
              {routeSummary(details.routes)}
            </span>
          )}
        </div>

        <div className="px-4 py-2.5 text-[12px]">
          <div className="font-medium text-fg">
            {isHoverPreview && "试放 · "}
            {details.routes
              ? routeSummary(details.routes)
              : details.access
                ? `直连遮挡 ${details.access.blocked.length} · 飞线交叉 ${details.access.crossings}`
                : "暂无引线评估"}
          </div>
          {details.routes && (
            <div className="mt-1.5 flex flex-wrap items-center gap-3 text-[11px] text-fg-muted">
              <span className="inline-flex items-center gap-1">
                <span className="pcb-legend-dot-guide inline-block h-2 w-2 rounded-full" />
                黄色接焊盘
              </span>
              <span className="inline-flex items-center gap-1">
                <span className="pcb-legend-dot-exit inline-block h-2 w-2 rounded-full" />
                蓝色至外缘
              </span>
              <span className="inline-flex items-center gap-1">
                <span className="pcb-legend-dot-danger inline-block h-2 w-2 rounded-full" />
                红圈待复核
              </span>
            </div>
          )}
          {warnings && (
            <p className="mt-2 rounded-lg border border-warning/30 bg-warning/10 px-2.5 py-1.5 text-[11.5px] leading-relaxed text-warning">
              {warnings}
            </p>
          )}
          {details.access && (
            <div className="mt-2 font-mono text-[11px] text-fg-subtle">
              直线估计 · 遮挡 {details.access.blocked.length} · 交叉 {details.access.crossings} · 受阻邻脚{" "}
              {details.access.affected.length}
            </div>
          )}
        </div>

        {details.routes && details.routes.length > 0 && (
          <div className="divide-y divide-line/60 border-t border-line/60">
            {details.routes.map((r, i) => (
              <div
                key={i}
                onMouseEnter={() => onFocusNet(r.net)}
                className="flex items-center justify-between gap-2 px-4 py-2 text-[12px] transition hover:bg-raised/60"
              >
                <div className="min-w-0">
                  <div className="truncate font-mono text-fg">
                    {r.ref}.{r.pin} · {r.net}
                  </div>
                  {r.reason && <div className="text-[11px] text-danger-soft">{r.reason}</div>}
                </div>
                <span
                  className={cn(
                    "shrink-0 rounded-md border px-1.5 py-0.5 text-[10.5px] font-medium",
                    r.reason
                      ? "border-danger/35 bg-danger/12 text-danger"
                      : r.kind === "exit"
                        ? "border-info/35 bg-info/12 text-info"
                        : "border-warning/35 bg-warning/12 text-warning",
                  )}
                >
                  {r.reason ? "待复核" : r.kind === "exit" ? "外引" : "局部"}
                </span>
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="order-first">
        <div className="sticky top-0 z-10 flex items-center justify-between gap-2 bg-raised/95 px-4 py-1.5 text-[11px] font-medium text-fg-muted">
          <span className="inline-flex items-center gap-1.5">
            <Layers size={12} className="text-success" />
            {copper?.engine === "rust-3d" ? "3D 实体走线与过孔" : "局部实体走线预览"}
          </span>
          <span className="inline-flex items-center gap-2">
            <span className="font-mono text-[10px] text-fg-subtle">
              拟增 {proposed.length} 线{(copper?.vias?.length ?? 0) > 0 ? ` · ${copper?.vias?.length} 孔` : ""} · 待处理 {unsupported.length}
            </span>
            {onRefreshCopper && (
              <button
                type="button"
                disabled={copperLoading}
                onClick={onRefreshCopper}
                title="拉取当前 ticket 最新 3D 走线与 route_hints"
                className="inline-flex items-center gap-1 rounded-md border border-line bg-panel/90 px-1.5 py-0.5 text-[10px] text-fg-secondary transition hover:border-line-strong hover:text-fg disabled:opacity-50"
              >
                <RefreshCw size={10} className={cn(copperLoading && "animate-spin")} />
                重算
              </button>
            )}
          </span>
        </div>

        {copper && (
          <div className="space-y-1 border-b border-line px-4 py-2.5 text-[11.5px] leading-relaxed text-fg-muted">
            <p className="font-mono text-fg">
              {legs.length} 条实体线段 · {legs.reduce((a, b) => a + b, 0).toFixed(2)} mm
              {(copper.vias?.length ?? 0) > 0 ? ` · ${copper.vias?.length} 个换层过孔` : " · 全同层直出"}
            </p>
            <p className="font-mono text-fg">
              规则 (mm)：线宽 {copper.widthMm} · 焊盘距 ≥ {copper.padMm} · 线距 ≥ {copper.trackMm} · 板边 {copper.edgeMm}
            </p>
            <p className="font-mono text-fg-subtle">
              外引 {copper.exits}（未解 {copper.unresolvedExits}）
            </p>
            {copper.note && <p className="text-[11px] text-fg-secondary">{copper.note}</p>}
            <p className="text-[11px] text-fg-subtle">
              橙线 = TopLayer · 蓝线 = BottomLayer · 紫线 = 内层信号 · 双环 = 换层过孔。
            </p>
          </div>
        )}
        {copperSegments.length === 0 ? (
          <p role="status" className="px-4 py-3 text-[11.5px] leading-relaxed text-fg-muted">
            {copperMessage || "没有可核对的同层局部连接。"}
          </p>
        ) : (
          <div className="divide-y divide-line/60">
            {[...unsupported, ...proposed, ...preserved].map((seg) => (
              <div
                key={seg.id}
                onMouseEnter={() => onFocusNet(seg.net)}
                className="px-4 py-2.5 text-[12px] transition hover:bg-raised/55"
              >
                <div className="flex items-center gap-1.5">
                  {seg.status === "unsupported" ? (
                    <AlertCircle size={12} className="shrink-0 text-danger" />
                  ) : (
                    <CheckCircle2
                      size={12}
                      className={cn(
                        "shrink-0",
                        seg.status === "proposed" ? "text-warning" : "text-fg-muted",
                      )}
                    />
                  )}
                  <span className="font-mono font-semibold text-fg">{seg.net}</span>
                  <span className="rounded bg-app/70 px-1.5 py-px font-mono text-[10px] text-fg-muted">
                    {seg.layer === "top" ? "Top" : seg.layer === "bottom" ? "Bot" : `Inner${seg.layerId ? seg.layerId - 14 : ""}`} · {seg.widthMm} mm
                  </span>
                  <span
                    className={cn(
                      "ml-auto shrink-0 rounded-md border px-1.5 py-px text-[10px] font-medium",
                      seg.status === "proposed"
                        ? "border-warning/35 bg-warning/12 text-warning"
                        : seg.status === "preserved"
                          ? "border-line bg-raised text-fg-muted"
                          : "border-danger/35 bg-danger/12 text-danger",
                    )}
                  >
                    {seg.status === "proposed"
                      ? "拟新增铜"
                      : seg.status === "preserved"
                        ? "保留已有铜"
                        : "待处理"}
                  </span>
                </div>
                <div className="mt-1 font-mono text-[11px] text-fg-subtle">
                  {seg.status === "preserved" ? "原线保留，不拆改、不计入新连通" :
                    `${seg.fromRef}.${seg.fromPin} → ${seg.toRef ? seg.toRef+"."+seg.toPin : "待定"}`}
                </div>
                {seg.status !== "preserved" && <div className="mt-1.5 flex flex-wrap gap-1 text-[10px]">
                  <CheckChip ok={seg.checks.sameLayer} label="同层" />
                  <CheckChip ok={seg.checks.clearanceOk} label="间距" />
                  <CheckChip ok={seg.checks.boardEdgeOk} label="板边" />
                  <CheckChip ok={seg.checks.connected} label="预览连通" />
                </div>}
                {seg.reason && <p className="mt-1 text-[11px] text-danger-soft">{seg.reason}</p>}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

function CheckChip({ ok, label }: { ok: boolean; label: string }) {
  return (
    <span
      className={cn(
        "rounded border px-1.5 py-px font-medium",
        ok
          ? "border-success/25 bg-success/10 text-success"
          : "border-warning/30 bg-warning/10 text-warning",
      )}
    >
      {ok ? "✓ " : "· "}
      {label}
    </span>
  );
}
