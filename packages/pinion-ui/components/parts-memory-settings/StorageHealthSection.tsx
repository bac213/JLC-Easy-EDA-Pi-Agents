"use client";

import { useEffect, useRef, useState } from "react";
import {
  AlertCircle,
  Check,
  ChevronDown,
  Database,
  Download,
  Layers,
  Loader2,
  RefreshCw,
  RotateCcw,
  Sparkles,
  Upload,
  Wrench,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { formatBytes } from "./presets";
import type {
  ExportPrivateResult,
  MaintenanceAction,
  MemoryConfigView,
  MemorySpaceInfo,
  MemoryStatsView,
  MergePackageResult,
  UnifiedReindexJobView,
} from "./types";
import { ACTION_BTN_CLS, INPUT_CLS, LABEL_CLS, SECTION_CLS } from "./ui";
import { VectorSpacesList } from "./VectorSpacesList";

export function StorageHealthSection({
  config,
  onConfigChange,
  stats,
  daemonOnline,
  activeReindexJob,
  saving,
  maintaining,
  switchingSpaceId,
  deletingSpaceId,
  spaceBanner,
  onDismissBanner,
  mergeResult,
  exportResult,
  onOpenLibrary,
  onSwitchSpace,
  onResetAutoSpace,
  onDeleteSpace,
  onRunMaintenance,
  onMergePackageFile,
  onExportPrivate,
  isZh,
}: {
  config: MemoryConfigView;
  onConfigChange: (next: MemoryConfigView) => void;
  stats: MemoryStatsView | null;
  daemonOnline: boolean;
  activeReindexJob: UnifiedReindexJobView | null;
  saving: boolean;
  maintaining: string | null;
  switchingSpaceId: string | null;
  deletingSpaceId: string | null;
  spaceBanner: { ok: boolean; text: string } | null;
  onDismissBanner: () => void;
  mergeResult: MergePackageResult | null;
  exportResult: ExportPrivateResult | null;
  onOpenLibrary?: () => void;
  onSwitchSpace: (sp: MemorySpaceInfo, alignEmbedding: boolean) => Promise<void>;
  onResetAutoSpace: () => Promise<void>;
  onDeleteSpace: (sp: MemorySpaceInfo) => Promise<void>;
  onRunMaintenance: (action: MaintenanceAction) => Promise<void>;
  onMergePackageFile: (file: File) => Promise<void>;
  onExportPrivate: () => Promise<void>;
  isZh: boolean;
}) {
  const [reindexMenuOpen, setReindexMenuOpen] = useState(false);
  const reindexMenuRef = useRef<HTMLDivElement>(null);
  const mergeFileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!reindexMenuOpen) return;
    const onDown = (e: MouseEvent) => {
      if (!reindexMenuRef.current?.contains(e.target as Node)) {
        setReindexMenuOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setReindexMenuOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [reindexMenuOpen]);

  const totalCatalogParts = stats?.totalCatalogParts ?? stats?.catalogPartsCount ?? 0;
  const totalPrivateParts = stats?.totalPrivateParts ?? stats?.totalParts ?? 0;
  const totalSeries = stats?.totalSeries ?? stats?.catalogSeriesCount ?? 0;
  const totalModules = stats?.totalModules ?? 0;
  const totalLessons = stats?.totalLessons ?? 0;

  const phaseLabel = (phase?: string): string => {
    switch (phase) {
      case "parts":
        return isZh ? "私有料" : "Private parts";
      case "modules":
        return isZh ? "模组" : "Modules";
      case "lessons":
        return isZh ? "经验卡" : "Lessons";
      case "series":
        return isZh ? "系列" : "Series";
      case "done":
        return isZh ? "全部完成" : "Done";
      default:
        return isZh ? "同步中" : "Syncing";
    }
  };

  const triggerMaintenance = (action: MaintenanceAction) => {
    setReindexMenuOpen(false);
    void onRunMaintenance(action);
  };

  return (
    <section className={SECTION_CLS}>
      <div className="mb-3 flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-success/15 text-success">
            <Wrench size={15} />
          </span>
          <div>
            <div className="flex items-center gap-2">
              <span className="text-[13px] font-semibold text-fg">
                {isZh ? "SQLite 存储健康与维护（向量空间与离线包）" : "SQLite Storage Health, Vector Spaces & Packages"}
              </span>
              <span
                className={cn(
                  "rounded px-1.5 py-0.5 text-[10.5px]",
                  daemonOnline ? "bg-success/15 text-success" : "bg-warning/15 text-warning",
                )}
              >
                {daemonOnline
                  ? isZh
                    ? "守护进程在线"
                    : "Daemon online"
                  : isZh
                    ? "守护进程离线"
                    : "Daemon offline"}
              </span>
            </div>
            <div className="text-[11.5px] text-fg-muted">
              {isZh
                ? "统一 1-SQL (parts-memory.db) 存公有目录与私有资产，1-Vector (parts-vectors.db) 存四类实体向量"
                : "Unified 1-SQL (parts-memory.db) for catalog & private assets; 1-Vector (parts-vectors.db) for all entity vectors"}
            </div>
          </div>
        </div>
        {onOpenLibrary && (
          <button type="button" onClick={onOpenLibrary} className={ACTION_BTN_CLS}>
            <Database size={12} />
            {isZh ? "打开统一器件库" : "Open parts library"}
          </button>
        )}
      </div>

      {!daemonOnline || !stats ? (
        <div className="rounded-lg border border-dashed border-line px-3 py-2.5 text-[11.5px] text-fg-subtle">
          {isZh
            ? "守护进程未连接，暂无法读取库体积与向量空间统计。配置仍可保存，连接恢复后自动显示。"
            : "Daemon unreachable — sizes and vector spaces are unavailable. Config still saves."}
        </div>
      ) : (
        <div className="space-y-3">
          {/* Unified Storage Metrics */}
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            <div className="rounded-lg border border-line bg-panel/60 px-2.5 py-2">
              <div className="text-[10.5px] text-fg-faint">parts-memory.db</div>
              <div className="mt-0.5 font-mono text-[12.5px] text-fg">
                {formatBytes(stats.dbBytes ?? stats.coreDbBytes)}
              </div>
              <div className="mt-0.5 text-[10px] text-fg-subtle">
                {isZh
                  ? `${totalCatalogParts} 公有 · ${totalPrivateParts} 私有`
                  : `${totalCatalogParts} catalog · ${totalPrivateParts} private`}
              </div>
            </div>
            <div className="rounded-lg border border-line bg-panel/60 px-2.5 py-2">
              <div className="text-[10.5px] text-fg-faint">parts-vectors.db</div>
              <div className="mt-0.5 font-mono text-[12.5px] text-fg">
                {formatBytes(stats.vectorDbBytes)}
              </div>
              <div className="mt-0.5 text-[10px] text-fg-subtle">
                {isZh
                  ? `${(stats.spaces ?? []).length} 个向量空间`
                  : `${(stats.spaces ?? []).length} vector spaces`}
              </div>
            </div>
            <div className="rounded-lg border border-line bg-panel/60 px-2.5 py-2">
              <div className="text-[10.5px] text-fg-faint">
                {isZh ? "本地系列 / 模组 / 经验" : "Series / Modules / Lessons"}
              </div>
              <div className="mt-0.5 font-mono text-[12.5px] text-fg">
                {totalSeries} / {totalModules} / {totalLessons}
              </div>
              <div className="mt-0.5 text-[10px] text-fg-subtle">
                {totalSeries > 0
                  ? isZh
                    ? "已安装离线参数包"
                    : "Offline catalog installed"
                  : isZh
                    ? "零 SQL 模式（种子向量）"
                    : "Zero-SQL (seed vectors)"}
              </div>
            </div>
            <div className="rounded-lg border border-line bg-panel/60 px-2.5 py-2">
              <div className="text-[10.5px] text-fg-faint">
                {isZh ? "系列指针 / 待补向量" : "Series refs / Missing"}
              </div>
              {(() => {
                const mb = stats.missingByEntityForActiveSpace;
                const totalMissing =
                  mb?.total ??
                  (stats.missingVectorsForActiveSpace ?? 0) +
                    (stats.missingCatalogSeriesForActiveSpace ?? 0);
                const gapParts: string[] = [];
                if (mb) {
                  if (mb.part_series > 0) gapParts.push(isZh ? `系列缺 ${mb.part_series}` : `ser -${mb.part_series}`);
                  if (mb.part > 0) gapParts.push(isZh ? `常用料缺 ${mb.part}` : `part -${mb.part}`);
                  if (mb.module > 0) gapParts.push(isZh ? `模组缺 ${mb.module}` : `mod -${mb.module}`);
                  if (mb.lesson > 0) gapParts.push(isZh ? `经验缺 ${mb.lesson}` : `les -${mb.lesson}`);
                }
                return (
                  <>
                    <div className="mt-0.5 font-mono text-[12.5px] text-fg">
                      {stats.seriesRefsCount ?? 0} /{" "}
                      <span className={totalMissing > 0 ? "text-warning" : "text-success"}>
                        {totalMissing}
                      </span>
                    </div>
                    <div
                      className={cn(
                        "mt-0.5 truncate text-[10px]",
                        totalMissing > 0 ? "text-warning" : "text-success",
                      )}
                      title={gapParts.join(" · ") || stats.activeSpaceId || ""}
                    >
                      {totalMissing > 0
                        ? gapParts.join(" · ") || (isZh ? `待同步 ${totalMissing} 条` : `${totalMissing} pending`)
                        : isZh
                          ? "当前空间四类已全同步"
                          : "All 4 entity types synced"}
                    </div>
                  </>
                );
              })()}
            </div>
          </div>

          {/* Private asset trust counts */}
          <div className="flex flex-wrap items-center gap-1.5 text-[11.5px]">
            <span className="rounded bg-accent/15 px-1.5 py-0.5 text-accent">
              {isZh ? "置顶" : "Pinned"} {stats.byTrust?.pinned ?? 0}
            </span>
            <span className="rounded bg-success/15 px-1.5 py-0.5 text-success">
              {isZh ? "已验证" : "Verified"} {stats.byTrust?.verified ?? 0}
            </span>
            <span className="rounded bg-warning/15 px-1.5 py-0.5 text-warning">
              {isZh ? "待验" : "Candidate"} {stats.byTrust?.candidate ?? 0}
            </span>
            <span className="rounded bg-danger/15 px-1.5 py-0.5 text-danger">
              {isZh ? "拉黑" : "Blacklisted"} {stats.blacklisted ?? 0}
            </span>
          </div>

          {/* Lite / 0-series hint */}
          {totalSeries === 0 && (
            <div className="flex items-start gap-2 rounded-lg border border-info/30 bg-info/10 px-3 py-2 text-[11.5px] text-info">
              <AlertCircle size={13} className="mt-0.5 shrink-0" />
              <span>
                {isZh
                  ? "当前本地数据库无离线系列目录（0 系列）：料找料系列雷达将继续使用随包预存种子向量；私有料 / 模组 / 经验卡跟随当前所选 Embedding 模型。如需自定义重算系列向量，可点击下方「导入/合并离线参数包 (.db)」。"
                  : "No local catalog series installed (0 series): series radar continues using bundled seed vectors while private parts, modules, and lessons follow your active embedding model."}
              </span>
            </div>
          )}

          {/* Unified Reindex Live Progress Card */}
          {activeReindexJob && activeReindexJob.status !== "idle" && (
            <div
              className={cn(
                "rounded-lg border px-3 py-2.5 text-[11.5px]",
                activeReindexJob.status === "error"
                  ? "border-danger/40 bg-danger/10 text-danger"
                  : activeReindexJob.status === "done"
                    ? "border-success/40 bg-success/10 text-success"
                    : "border-accent/40 bg-accent/10 text-fg",
              )}
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="flex items-center gap-1.5 font-medium">
                  {activeReindexJob.status === "running" && (
                    <Loader2 size={12} className="animate-spin text-accent" />
                  )}
                  {activeReindexJob.status === "running"
                    ? isZh
                      ? `正在同步全部向量空间 · 当前阶段：${phaseLabel(activeReindexJob.phase)}`
                      : `Syncing all vector spaces · phase: ${phaseLabel(activeReindexJob.phase)}`
                    : activeReindexJob.status === "done"
                      ? isZh
                        ? "当前模型全部向量空间已同步完成（已自动切换为当前推理空间）"
                        : "Unified vector space synced & activated"
                      : isZh
                        ? `向量同步失败：${activeReindexJob.error ?? "未知错误"}`
                        : `Vector sync failed: ${activeReindexJob.error ?? "unknown"}`}
                </span>
                <span className="font-mono text-[11px]">
                  {activeReindexJob.done}/{activeReindexJob.total}
                  {isZh
                    ? `（新算 ${activeReindexJob.embedded} · 复用 ${activeReindexJob.skipped}）`
                    : ` (new ${activeReindexJob.embedded} · reused ${activeReindexJob.skipped})`}
                  {activeReindexJob.elapsedMs
                    ? ` · ${(activeReindexJob.elapsedMs / 1000).toFixed(1)}s`
                    : ""}
                </span>
              </div>

              {activeReindexJob.total > 0 && (
                <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-raised">
                  <div
                    className="h-full bg-accent transition-all"
                    style={{
                      width: `${Math.min(100, Math.round((activeReindexJob.done / activeReindexJob.total) * 100))}%`,
                    }}
                  />
                </div>
              )}

              {activeReindexJob.breakdown && (
                <div className="mt-2 flex flex-wrap items-center gap-1.5 font-mono text-[10.5px]">
                  {(
                    [
                      ["part", isZh ? "私有料" : "Parts"],
                      ["module", isZh ? "模组" : "Modules"],
                      ["lesson", isZh ? "经验卡" : "Lessons"],
                      ["part_series", isZh ? "系列" : "Series"],
                    ] as const
                  ).map(([key, label]) => {
                    const b = activeReindexJob.breakdown?.[key];
                    if (!b) return null;
                    return (
                      <span
                        key={key}
                        className="rounded border border-line/70 bg-panel/70 px-1.5 py-0.5 text-fg-secondary"
                      >
                        {label} {b.done}/{b.total}
                      </span>
                    );
                  })}
                </div>
              )}

              {activeReindexJob.seriesNote && (
                <div className="mt-1.5 text-[11px] opacity-85">{activeReindexJob.seriesNote}</div>
              )}
            </div>
          )}

          <VectorSpacesList
            config={config}
            stats={stats}
            totalSeries={totalSeries}
            totalPrivateParts={totalPrivateParts}
            totalModules={totalModules}
            totalLessons={totalLessons}
            activeReindexJob={activeReindexJob}
            saving={saving}
            maintaining={maintaining}
            switchingSpaceId={switchingSpaceId}
            deletingSpaceId={deletingSpaceId}
            spaceBanner={spaceBanner}
            onDismissBanner={onDismissBanner}
            onSwitchSpace={onSwitchSpace}
            onResetAutoSpace={onResetAutoSpace}
            onDeleteSpace={onDeleteSpace}
            onRunMaintenance={onRunMaintenance}
            isZh={isZh}
          />
        </div>
      )}

      <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div>
          <label className={LABEL_CLS}>
            {isZh ? "最大保留向量空间数" : "Max retained vector spaces"}
          </label>
          <input
            type="number"
            min={1}
            max={10}
            value={config.maxVectorSpaces}
            onChange={(e) =>
              onConfigChange({ ...config, maxVectorSpaces: Number(e.target.value) || 2 })
            }
            className={INPUT_CLS}
          />
        </div>
      </div>

      {/* Unified 1-Button Reindex + Maintenance Actions */}
      <div className="mt-3 flex flex-wrap items-center gap-2">
        {/* Unified 1-button split control: Sync / Rebuild All Vector Spaces + dropdown Force Rebuild */}
        <div ref={reindexMenuRef} className="relative inline-flex items-stretch">
          <button
            type="button"
            disabled={
              maintaining !== null ||
              !daemonOnline ||
              activeReindexJob?.status === "running" ||
              config.embedding.provider === "disabled"
            }
            onClick={() => triggerMaintenance("unified_reindex")}
            title={
              config.embedding.provider === "disabled"
                ? isZh
                  ? "Lite 模式未启用 Embedding 模型，请先切换到本地 ONNX 或外部 API"
                  : "Enable local-onnx or external API embedding first"
                : undefined
            }
            className="btn-press flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-l-lg border border-accent/50 bg-accent/15 px-3 py-1.5 text-[11.5px] font-medium text-accent transition hover:bg-accent/22 disabled:opacity-50"
          >
            {maintaining === "unified_reindex" ||
            maintaining === "unified_reindex_force" ||
            activeReindexJob?.status === "running" ? (
              <Loader2 size={12} className="animate-spin" />
            ) : (
              <Sparkles size={12} />
            )}
            {isZh ? "同步/重建当前模型全部向量空间" : "Sync / Rebuild All Vector Spaces"}
          </button>
          <button
            type="button"
            aria-label={isZh ? "更多向量重建选项" : "More rebuild options"}
            aria-expanded={reindexMenuOpen}
            disabled={
              maintaining !== null ||
              !daemonOnline ||
              activeReindexJob?.status === "running" ||
              config.embedding.provider === "disabled"
            }
            onClick={() => setReindexMenuOpen((v) => !v)}
            className="btn-press flex shrink-0 items-center justify-center rounded-r-lg border border-l-0 border-accent/50 bg-accent/15 px-2 text-accent transition hover:bg-accent/22 disabled:opacity-50"
          >
            <ChevronDown size={13} className={cn("transition-transform", reindexMenuOpen && "rotate-180")} />
          </button>

          {reindexMenuOpen && (
            <div className="panel-pop glass-popover absolute left-0 top-full z-40 mt-1.5 min-w-[220px] rounded-xl border border-line-strong/85 p-1 shadow-lg">
              <button
                type="button"
                onClick={() => triggerMaintenance("unified_reindex_force")}
                className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[11.5px] text-fg-secondary transition hover:bg-raised hover:text-fg"
              >
                <RefreshCw size={12} className="text-warning" />
                <div>
                  <div className="font-medium text-fg">
                    {isZh ? "全量重算（覆盖已有向量）" : "Force full rebuild"}
                  </div>
                  <div className="text-[10.5px] text-fg-subtle">
                    {isZh
                      ? "忽略已有向量，重新计算四类实体全部嵌入"
                      : "Recomputes all 4 entity types from scratch"}
                  </div>
                </div>
              </button>
            </div>
          )}
        </div>

        <button
          type="button"
          disabled={maintaining !== null || !daemonOnline}
          onClick={() => triggerMaintenance("prune_spaces")}
          className={ACTION_BTN_CLS}
        >
          {maintaining === "prune_spaces" ? (
            <Loader2 size={12} className="animate-spin" />
          ) : (
            <Layers size={12} />
          )}
          {isZh ? "清理闲置空间" : "Prune idle spaces"}
        </button>

        <button
          type="button"
          disabled={maintaining !== null || !daemonOnline}
          onClick={() => triggerMaintenance("compact")}
          className={ACTION_BTN_CLS}
        >
          {maintaining === "compact" ? (
            <Loader2 size={12} className="animate-spin" />
          ) : (
            <Wrench size={12} />
          )}
          {isZh ? "压缩整理数据库" : "Compact databases"}
        </button>

        <button
          type="button"
          disabled={maintaining !== null || !daemonOnline}
          onClick={() => triggerMaintenance("restore_seed")}
          className={ACTION_BTN_CLS}
        >
          {maintaining === "restore_seed" ? (
            <Loader2 size={12} className="animate-spin" />
          ) : (
            <RotateCcw size={12} />
          )}
          {isZh ? "恢复默认种子向量" : "Restore seed vectors"}
        </button>
      </div>

      {/* Knowledge Package Diff-Merge & Private Backup Row */}
      <div className="mt-3 border-t border-line pt-3">
        <div className="mb-2 text-[11.5px] font-medium text-fg-secondary">
          {isZh ? "离线参数包差量合并与私有资产备份" : "Offline Package Diff-Merge & Private Backup"}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <input
            ref={mergeFileInputRef}
            type="file"
            accept=".db,.sqlite,.sqlite3"
            className="hidden"
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (file) {
                void onMergePackageFile(file).finally(() => {
                  if (mergeFileInputRef.current) mergeFileInputRef.current.value = "";
                });
              }
            }}
          />
          <button
            type="button"
            disabled={maintaining !== null || !daemonOnline}
            onClick={() => mergeFileInputRef.current?.click()}
            className={ACTION_BTN_CLS}
          >
            {maintaining === "merge_package" ? (
              <Loader2 size={12} className="animate-spin" />
            ) : (
              <Upload size={12} />
            )}
            {isZh ? "导入/合并离线参数包 (.db)" : "Import / Diff-Merge Package (.db)"}
          </button>

          <button
            type="button"
            disabled={maintaining !== null || !daemonOnline}
            onClick={() => void onExportPrivate()}
            className={ACTION_BTN_CLS}
          >
            {maintaining === "export_private" ? (
              <Loader2 size={12} className="animate-spin" />
            ) : (
              <Download size={12} />
            )}
            {isZh ? "导出私有资产备份 (.db)" : "Export Private Backup (.db)"}
          </button>
        </div>

        {mergeResult && (
          <div
            className={cn(
              "mt-2.5 rounded-lg border px-3 py-2 text-[11.5px]",
              mergeResult.ok
                ? "border-success/35 bg-success/10 text-success"
                : "border-danger/35 bg-danger/10 text-danger",
            )}
          >
            {mergeResult.ok ? (
              <div className="space-y-1">
                <div className="flex items-center gap-1.5 font-medium">
                  <Check size={13} />
                  <span>
                    {isZh
                      ? `参数包差量合并完成${mergeResult.filename ? `（${mergeResult.filename}）` : ""}`
                      : `Package merged${mergeResult.filename ? ` (${mergeResult.filename})` : ""}`}
                  </span>
                </div>
                <div className="flex flex-wrap items-center gap-1.5 font-mono text-[10.5px]">
                  <span className="rounded bg-panel/70 px-1.5 py-0.5 text-fg-secondary">
                    {isZh ? "新增" : "Inserted"} {mergeResult.insertedParts ?? 0}
                  </span>
                  <span className="rounded bg-panel/70 px-1.5 py-0.5 text-fg-secondary">
                    {isZh ? "更新" : "Updated"} {mergeResult.updatedParts ?? 0}
                  </span>
                  <span className="rounded bg-panel/70 px-1.5 py-0.5 text-fg-secondary">
                    {isZh ? "跳过" : "Skipped"} {mergeResult.skippedParts ?? 0}
                  </span>
                  <span className="rounded bg-panel/70 px-1.5 py-0.5 text-fg-secondary">
                    {isZh ? "保留/合并私有" : "Private kept/merged"} {mergeResult.mergedPrivateParts ?? 0}
                  </span>
                  {(mergeResult.mergedSeries ?? 0) > 0 && (
                    <span className="rounded bg-panel/70 px-1.5 py-0.5 text-fg-secondary">
                      {isZh ? "系列" : "Series"} {mergeResult.mergedSeries}
                    </span>
                  )}
                  {(mergeResult.mergedModules ?? 0) > 0 && (
                    <span className="rounded bg-panel/70 px-1.5 py-0.5 text-fg-secondary">
                      {isZh ? "模组" : "Modules"} {mergeResult.mergedModules}
                    </span>
                  )}
                  {(mergeResult.mergedLessons ?? 0) > 0 && (
                    <span className="rounded bg-panel/70 px-1.5 py-0.5 text-fg-secondary">
                      {isZh ? "经验卡" : "Lessons"} {mergeResult.mergedLessons}
                    </span>
                  )}
                  {(mergeResult.mergedVectors ?? 0) > 0 && (
                    <span className="rounded bg-panel/70 px-1.5 py-0.5 text-fg-secondary">
                      {isZh ? "向量" : "Vectors"} {mergeResult.mergedVectors}
                    </span>
                  )}
                </div>
              </div>
            ) : (
              <div className="flex items-center gap-1.5">
                <AlertCircle size={13} />
                <span>{mergeResult.error || (isZh ? "合并失败" : "Merge failed")}</span>
              </div>
            )}
          </div>
        )}

        {exportResult && (
          <div
            className={cn(
              "mt-2.5 flex flex-wrap items-center gap-1.5 rounded-lg border px-3 py-2 text-[11.5px]",
              exportResult.ok
                ? "border-success/35 bg-success/10 text-success"
                : "border-danger/35 bg-danger/10 text-danger",
            )}
          >
            {exportResult.ok ? <Check size={13} /> : <AlertCircle size={13} />}
            {exportResult.ok ? (
              <span>
                {isZh
                  ? `已导出 ${exportResult.filename || "parts-private-backup.db"}（${formatBytes(exportResult.bytes)} · 私有料 ${exportResult.counts?.parts ?? 0} · 手册事实 ${exportResult.counts?.facts ?? 0} · 模组 ${exportResult.counts?.modules ?? 0} · 经验卡 ${exportResult.counts?.lessons ?? 0}）`
                  : `Exported ${exportResult.filename || "parts-private-backup.db"} (${formatBytes(exportResult.bytes)} · ${exportResult.counts?.parts ?? 0} parts, ${exportResult.counts?.modules ?? 0} modules, ${exportResult.counts?.lessons ?? 0} lessons)`}
              </span>
            ) : (
              <span>{exportResult.error || (isZh ? "导出失败" : "Export failed")}</span>
            )}
          </div>
        )}
      </div>
    </section>
  );
}
