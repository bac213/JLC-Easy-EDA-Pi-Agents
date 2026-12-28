"use client";

import { useState } from "react";
import { AlertCircle, Check, Loader2, Sparkles, Trash2, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { formatBytes } from "./presets";
import type {
  MaintenanceAction,
  MemoryConfigView,
  MemorySpaceInfo,
  MemoryStatsView,
  UnifiedReindexJobView,
} from "./types";

export function VectorSpacesList({
  config,
  stats,
  totalSeries,
  totalPrivateParts,
  totalModules,
  totalLessons,
  activeReindexJob,
  saving,
  maintaining,
  switchingSpaceId,
  deletingSpaceId,
  spaceBanner,
  onDismissBanner,
  onSwitchSpace,
  onResetAutoSpace,
  onDeleteSpace,
  onRunMaintenance,
  isZh,
}: {
  config: MemoryConfigView;
  stats: MemoryStatsView;
  totalSeries: number;
  totalPrivateParts: number;
  totalModules: number;
  totalLessons: number;
  activeReindexJob: UnifiedReindexJobView | null;
  saving: boolean;
  maintaining: string | null;
  switchingSpaceId: string | null;
  deletingSpaceId: string | null;
  spaceBanner: { ok: boolean; text: string } | null;
  onDismissBanner: () => void;
  onSwitchSpace: (sp: MemorySpaceInfo, alignEmbedding: boolean) => Promise<void>;
  onResetAutoSpace: () => Promise<void>;
  onDeleteSpace: (sp: MemorySpaceInfo) => Promise<void>;
  onRunMaintenance: (action: MaintenanceAction) => Promise<void>;
  isZh: boolean;
}) {
  const [confirmDeleteSpaceId, setConfirmDeleteSpaceId] = useState<string | null>(null);

  return (
    <div>
      <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2 text-[11.5px] font-medium text-fg-secondary">
        <div className="flex flex-wrap items-center gap-1.5">
          <span>
            {isZh
              ? "向量空间管理（按当前 Embedding 模型标出可用状态与四类覆盖）"
              : "Vector spaces (compatibility vs current Embedding model & 4-entity coverage)"}
          </span>
          <span className="rounded bg-raised px-1.5 py-0.5 font-mono text-[10px] font-normal text-fg-muted">
            {config.embedding.provider === "disabled"
              ? isZh
                ? "当前模型：Lite 零模型"
                : "Current: Lite (disabled)"
              : `${config.embedding.modelId} · ${config.embedding.dimensions}d · ${config.embedding.quantization}`}
          </span>
        </div>
        {config.activeSpaceId && (
          <button
            type="button"
            disabled={saving || switchingSpaceId !== null}
            onClick={() => void onResetAutoSpace()}
            className="flex items-center gap-1 text-[11px] font-normal text-fg-subtle hover:text-fg hover:underline disabled:opacity-50"
          >
            {switchingSpaceId === "__auto__" && <Loader2 size={10} className="animate-spin" />}
            {isZh ? "恢复自动选择" : "Reset auto"}
          </button>
        )}
      </div>

      {spaceBanner && (
        <div
          className={cn(
            "mb-2 flex items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5 text-[11.5px]",
            spaceBanner.ok
              ? "border-success/35 bg-success/10 text-success"
              : "border-danger/35 bg-danger/10 text-danger",
          )}
        >
          <span className="flex items-center gap-1.5">
            {spaceBanner.ok ? <Check size={12} /> : <AlertCircle size={12} />}
            <span>{spaceBanner.text}</span>
          </span>
          <button
            type="button"
            onClick={onDismissBanner}
            className="shrink-0 opacity-70 hover:opacity-100"
            aria-label={isZh ? "关闭提示" : "Dismiss"}
          >
            <X size={12} />
          </button>
        </div>
      )}

      {(stats.spaces ?? []).length === 0 ? (
        <div className="rounded-lg border border-dashed border-line px-3 py-2 text-[11.5px] text-fg-subtle">
          {isZh ? "尚无向量空间（可点击下方「恢复默认种子向量」或同步新建）" : "No vector space yet"}
        </div>
      ) : (
        <div className="space-y-2">
          {(stats.spaces ?? []).map((sp) => {
            const effectiveActiveId = stats.activeSpaceId || config.activeSpaceId;
            const isActive = sp.space_id === effectiveActiveId;
            const isManuallyPinned = Boolean(config.activeSpaceId && config.activeSpaceId === sp.space_id);
            const seriesVecs = sp.series_vectors ?? 0;
            const partVecs = sp.part_vectors ?? sp.vectors ?? 0;
            const moduleVecs = sp.module_vectors ?? 0;
            const lessonVecs = sp.lesson_vectors ?? 0;
            const miss = sp.missing;
            const missingTotal = miss?.total ?? 0;

            const isLite = config.embedding.provider === "disabled";
            const sameProvider = sp.provider === config.embedding.provider;
            const sameModel = sp.model_id === config.embedding.modelId;
            const sameDim = Number(config.embedding.dimensions) === sp.dim;
            const sameQuant = config.embedding.quantization === sp.quant;
            const isFullMatch = !isLite && sameProvider && sameModel && sameDim;
            const canAlignConfig =
              sp.provider === "local-onnx" || sp.provider === "openai-compatible";

            const providerLabel =
              sp.provider === "local-onnx"
                ? isZh
                  ? "本地 ONNX"
                  : "Local ONNX"
                : sp.provider === "openai-compatible"
                  ? isZh
                    ? "外部 API"
                    : "External API"
                  : sp.provider || "unknown";

            const updatedText = sp.last_used_at
              ? new Date(sp.last_used_at).toLocaleString(isZh ? "zh-CN" : "en-US", {
                  month: "2-digit",
                  day: "2-digit",
                  hour: "2-digit",
                  minute: "2-digit",
                })
              : "";

            let compatBadge: { text: string; cls: string };
            let compatExplain: string;
            if (isLite) {
              if (seriesVecs > 0) {
                compatBadge = {
                  text: isZh ? "Lite 雷达可用" : "Lite radar ready",
                  cls: "bg-info/15 text-info",
                };
                compatExplain = isZh
                  ? "Lite 零模型模式下可直接驱动免模型「料找料雷达」；开启上方 Embedding 后可用于自由文本 RAG。"
                  : "Ready for 0-model series radar in Lite mode; enable Embedding above for free-text RAG.";
              } else {
                compatBadge = {
                  text: isZh ? "未启用" : "Idle",
                  cls: "bg-raised text-fg-subtle",
                };
                compatExplain = isZh
                  ? "不含系列向量，当前 Lite 模式下不会被调用。"
                  : "Contains no series vectors; unused in Lite mode.";
              }
            } else if (isFullMatch) {
              compatBadge = {
                text: isZh ? "完全可用 · 匹配当前模型" : "Ready · Matches current model",
                cls: "bg-success/15 text-success",
              };
              compatExplain = sameQuant
                ? isZh
                  ? "语义 RAG 检索、同品类选型雷达、模组与经验召回均可直接使用此空间。"
                  : "Fully usable for hybrid RAG, series radar, modules, and lessons."
                : isZh
                  ? `与当前模型维度一致（${sp.dim}d，量化为 ${sp.quant}），语义检索与雷达均可直接复用。`
                  : `Matches ${sp.dim}d (${sp.quant} quantization); directly reusable for RAG & radar.`;
            } else {
              compatBadge = {
                text: isZh ? "仅雷达可用 · 配置不一致" : "Radar only · Config mismatch",
                cls: "bg-warning/15 text-warning",
              };
              const diffReason = !sameProvider
                ? isZh
                  ? `提供方不同（空间为 ${providerLabel}）`
                  : `provider differs (${providerLabel})`
                : !sameModel
                  ? isZh
                    ? `模型不同（空间为 ${sp.model_id}）`
                    : `model differs (${sp.model_id})`
                  : isZh
                    ? `维度不同（空间 ${sp.dim}d · ${sp.quant} vs 当前 ${config.embedding.dimensions}d · ${config.embedding.quantization}）`
                    : `dim differs (${sp.dim}d vs ${config.embedding.dimensions}d)`;
              compatExplain = isZh
                ? `${diffReason}：无法直接给当前模型做文本 RAG，仅可用于免模型雷达；点右侧「对齐配置并切换」可一键同步上方配置。`
                : `${diffReason}: radar only until Embedding settings match. Use "Align & switch" to sync.`;
            }

            const covPill = (
              label: string,
              have: number,
              total: number,
              missCount?: number,
            ) => {
              const gap = missCount ?? Math.max(0, total - have);
              const complete = total > 0 && gap === 0;
              const incomplete = total > 0 && gap > 0;
              return (
                <span
                  className={cn(
                    "rounded px-1.5 py-0.5 font-mono text-[10.5px]",
                    incomplete
                      ? "border border-warning/35 bg-warning/12 text-warning"
                      : complete
                        ? "bg-success/12 text-success"
                        : "bg-raised text-fg-muted",
                  )}
                >
                  {label} {have}/{total}
                  {incomplete
                    ? isZh
                      ? ` · 缺${gap}`
                      : ` (-${gap})`
                    : complete
                      ? " ✓"
                      : ""}
                </span>
              );
            };

            const isSwitchingThis = switchingSpaceId === sp.space_id;
            const isDeletingThis = deletingSpaceId === sp.space_id;
            const isConfirmingDelete = confirmDeleteSpaceId === sp.space_id;

            return (
              <div
                key={sp.space_id}
                className={cn(
                  "rounded-xl border px-3 py-2.5 text-[11.5px] transition",
                  isActive
                    ? "border-accent/55 bg-accent/10"
                    : "border-line bg-panel/60 hover:border-line-strong/80",
                )}
              >
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0 flex-1 space-y-1.5">
                    {/* Row 1: Model, Provider, Dim/Quant, Size, Timestamp */}
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span
                        className="truncate font-mono text-[12px] font-semibold text-fg"
                        title={sp.space_id}
                      >
                        {sp.model_id || sp.space_id}
                      </span>
                      <span className="rounded bg-raised px-1.5 py-px text-[10px] text-fg-muted">
                        {providerLabel}
                      </span>
                      <span className="rounded bg-raised px-1.5 py-px font-mono text-[10.5px] text-fg-secondary">
                        {sp.dim}d · {sp.quant}
                      </span>
                      {typeof sp.blob_bytes === "number" && (
                        <span className="font-mono text-[10.5px] text-fg-subtle">
                          {formatBytes(sp.blob_bytes)}
                        </span>
                      )}
                      {updatedText && (
                        <span className="text-[10px] text-fg-faint">{updatedText}</span>
                      )}
                    </div>

                    {/* Row 2: Compatibility Status & Plain-Language Explanation */}
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className={cn("rounded px-1.5 py-0.5 text-[10.5px] font-medium", compatBadge.cls)}>
                        {compatBadge.text}
                      </span>
                      {isActive && (
                        <span className="rounded bg-accent/15 px-1.5 py-0.5 text-[10.5px] text-accent">
                          {isManuallyPinned
                            ? isZh
                              ? "手动锁定"
                              : "Pinned"
                            : isZh
                              ? "自动选中"
                              : "Auto-selected"}
                        </span>
                      )}
                      <span className="text-[11px] text-fg-muted">{compatExplain}</span>
                    </div>

                    {/* Row 3: 4-Entity Coverage Pills + Quick Fill Gap */}
                    <div className="flex flex-wrap items-center gap-1.5">
                      {covPill(isZh ? "系列" : "Series", seriesVecs, totalSeries, miss?.part_series)}
                      {covPill(isZh ? "常用料" : "Parts", partVecs, totalPrivateParts, miss?.part)}
                      {covPill(isZh ? "模组" : "Modules", moduleVecs, totalModules, miss?.module)}
                      {covPill(isZh ? "经验卡" : "Lessons", lessonVecs, totalLessons, miss?.lesson)}
                      {isFullMatch && missingTotal > 0 && activeReindexJob?.status !== "running" && (
                        <button
                          type="button"
                          disabled={maintaining !== null}
                          onClick={() => void onRunMaintenance("unified_reindex")}
                          className="btn-press inline-flex items-center gap-1 rounded border border-accent/45 bg-accent/12 px-1.5 py-0.5 text-[10.5px] font-medium text-accent transition hover:bg-accent/22 disabled:opacity-50"
                        >
                          <Sparkles size={10} />
                          {isZh ? `一键补齐 (+${missingTotal})` : `Fill gaps (+${missingTotal})`}
                        </button>
                      )}
                    </div>
                  </div>

                  {/* Right Actions Column */}
                  <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                    {isActive ? (
                      <span className="inline-flex items-center gap-1 rounded-lg bg-accent/18 px-2.5 py-1 text-[11px] font-medium text-accent">
                        <Check size={12} />
                        {isZh ? "当前推理中" : "Active"}
                      </span>
                    ) : isFullMatch || isLite ? (
                      <button
                        type="button"
                        disabled={saving || switchingSpaceId !== null || deletingSpaceId !== null}
                        onClick={() => {
                          setConfirmDeleteSpaceId(null);
                          void onSwitchSpace(sp, false);
                        }}
                        className="btn-press inline-flex items-center gap-1 rounded-lg border border-accent/50 bg-accent/12 px-2.5 py-1 text-[11px] font-medium text-accent transition hover:bg-accent/22 disabled:opacity-50"
                      >
                        {isSwitchingThis && <Loader2 size={11} className="animate-spin" />}
                        {isZh ? "切到此空间" : "Use space"}
                      </button>
                    ) : (
                      <>
                        {canAlignConfig && (
                          <button
                            type="button"
                            disabled={saving || switchingSpaceId !== null || deletingSpaceId !== null}
                            onClick={() => {
                              setConfirmDeleteSpaceId(null);
                              void onSwitchSpace(sp, true);
                            }}
                            title={
                              isZh
                                ? `同步上方 Embedding 配置为 ${sp.model_id} · ${sp.dim}d · ${sp.quant} 并立即切换`
                                : `Align Embedding config to ${sp.dim}d · ${sp.quant} and switch`
                            }
                            className="btn-press inline-flex items-center gap-1 rounded-lg border border-accent/50 bg-accent/15 px-2.5 py-1 text-[11px] font-medium text-accent transition hover:bg-accent/24 disabled:opacity-50"
                          >
                            {isSwitchingThis && <Loader2 size={11} className="animate-spin" />}
                            {isZh ? "对齐配置并切换" : "Align & switch"}
                          </button>
                        )}
                        <button
                          type="button"
                          disabled={saving || switchingSpaceId !== null || deletingSpaceId !== null}
                          onClick={() => {
                            setConfirmDeleteSpaceId(null);
                            void onSwitchSpace(sp, false);
                          }}
                          title={
                            isZh
                              ? "保持上方 Embedding 配置不变，仅将此空间用于免模型雷达"
                              : "Keep current Embedding settings; use this space for radar only"
                          }
                          className="btn-press rounded-lg border border-line-strong/80 bg-panel px-2 py-1 text-[10.5px] text-fg-secondary transition hover:border-line-strong hover:text-fg disabled:opacity-50"
                        >
                          {isZh ? "仅切雷达" : "Radar only"}
                        </button>
                      </>
                    )}

                    {!isActive && (
                      isConfirmingDelete ? (
                        <div className="flex items-center gap-1">
                          <button
                            type="button"
                            disabled={isDeletingThis}
                            onClick={() => void onDeleteSpace(sp).finally(() => setConfirmDeleteSpaceId(null))}
                            className="btn-press inline-flex items-center gap-1 rounded-lg border border-danger/55 bg-danger/15 px-2 py-1 text-[10.5px] font-medium text-danger transition hover:bg-danger/25 disabled:opacity-50"
                          >
                            {isDeletingThis && <Loader2 size={10} className="animate-spin" />}
                            {isZh ? "确认删除" : "Confirm"}
                          </button>
                          <button
                            type="button"
                            disabled={isDeletingThis}
                            onClick={() => setConfirmDeleteSpaceId(null)}
                            className="rounded-lg border border-line bg-panel px-2 py-1 text-[10.5px] text-fg-subtle hover:text-fg"
                          >
                            {isZh ? "取消" : "Cancel"}
                          </button>
                        </div>
                      ) : (
                        <button
                          type="button"
                          disabled={deletingSpaceId !== null || switchingSpaceId !== null}
                          onClick={() => setConfirmDeleteSpaceId(sp.space_id)}
                          title={isZh ? "删除此闲置向量空间并释放磁盘" : "Delete this vector space"}
                          className="btn-press rounded-lg border border-line-strong/70 bg-panel p-1 text-fg-subtle transition hover:border-danger/50 hover:bg-danger/10 hover:text-danger disabled:opacity-50"
                        >
                          <Trash2 size={12} />
                        </button>
                      )
                    )}
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
