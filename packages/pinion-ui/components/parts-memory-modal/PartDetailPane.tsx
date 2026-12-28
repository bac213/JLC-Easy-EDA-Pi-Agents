"use client";

import { useState } from "react";
import {
  AlertCircle,
  FileText,
  Layers,
  Loader2,
  Pin,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Trash2,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { isPrivatePart, TRUST_BADGES } from "./helpers";
import { PartPrivateEditor } from "./PartPrivateEditor";
import type { CatalogRadarItem, SeriesMemberItem, UnifiedPartItem } from "./types";

export function PartDetailPane({
  isZh,
  selected,
  visibleItems,
  seriesMembers,
  anchorSeriesId,
  radar,
  radarLoading,
  busyStatus,
  patchPart,
  removeOrResetPart,
  onSelectPart,
  onJumpToPart,
  onExpandSeriesFamily,
}: {
  isZh: boolean;
  selected: UnifiedPartItem | null;
  visibleItems: UnifiedPartItem[];
  seriesMembers: SeriesMemberItem[];
  anchorSeriesId: string;
  radar: CatalogRadarItem[];
  radarLoading: boolean;
  busyStatus: string | null;
  patchPart: (lcscId: string, patch: Record<string, unknown>, okMsg: string) => Promise<void>;
  removeOrResetPart: (part: UnifiedPartItem) => Promise<void>;
  onSelectPart: (lcscId: string) => void;
  onJumpToPart: (lcscId: string) => void;
  onExpandSeriesFamily: (seriesId: string) => void;
}) {
  const [editorExpanded, setEditorExpanded] = useState(true);

  const selectedTrustBadge = selected
    ? selected.blacklisted
      ? { zh: "已拉黑", en: "Blacklisted", cls: "bg-danger/15 text-danger" }
      : TRUST_BADGES[selected.trust_level] ?? TRUST_BADGES.catalog
    : null;

  return (
    <div className="min-h-0 overflow-y-auto p-4">
      {!selected ? (
        <div className="flex h-full items-center justify-center rounded-xl border border-dashed border-line px-4 py-10 text-center text-[12px] text-fg-subtle">
          {isZh
            ? "在左侧选择一颗器件查看立创结构化参数、私有工程笔记、引脚表与同品类选型雷达"
            : "Select a part to inspect specifications, private engineering notes, pinout, and selection radar"}
        </div>
      ) : (
        <div className="space-y-4">
          {/* 1. UNIFIED HEADER + IN-PLACE QUICK ACTIONS */}
          <div className="space-y-2.5 border-b border-line pb-3">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="font-mono text-[15px] font-semibold text-fg">
                    {selected.mpn || selected.lcsc_id}
                  </span>
                  <span className="rounded bg-accent/15 px-1.5 py-0.5 font-mono text-[11px] text-accent">
                    {selected.lcsc_id}
                  </span>
                  {selected.package && (
                    <span className="rounded bg-raised px-1.5 py-0.5 font-mono text-[11px] text-fg-secondary">
                      {selected.package}
                    </span>
                  )}
                  {selected.library_type === "basic" && (
                    <span className="rounded bg-success/15 px-1.5 py-0.5 text-[10.5px] text-success">
                      {isZh ? "基础库" : "Basic"}
                    </span>
                  )}
                  {selected.library_type === "preferred" && (
                    <span className="rounded bg-info/15 px-1.5 py-0.5 text-[10.5px] text-info">
                      {isZh ? "优选库" : "Preferred"}
                    </span>
                  )}
                  {selected.library_type === "extended" && (
                    <span className="rounded bg-raised px-1.5 py-0.5 text-[10.5px] text-fg-subtle">
                      {isZh ? "扩展库" : "Extended"}
                    </span>
                  )}
                  {selectedTrustBadge && (
                    <span
                      className={cn(
                        "rounded px-1.5 py-0.5 text-[10.5px] font-medium",
                        selectedTrustBadge.cls,
                      )}
                    >
                      {isZh ? selectedTrustBadge.zh : selectedTrustBadge.en}
                    </span>
                  )}
                </div>

                <div className="mt-1 flex flex-wrap items-center gap-2 text-[11.5px] text-fg-subtle">
                  {selected.brand && <span>{selected.brand}</span>}
                  {selected.catalog_name && (
                    <span>
                      · {selected.catalog_name}
                      {selected.catalog_code ? ` (${selected.catalog_code})` : ""}
                    </span>
                  )}
                  {selected.value && (
                    <span className="font-mono">· {selected.value}</span>
                  )}
                  {selected.stock !== null && (
                    <span>
                      · {isZh ? "库存" : "Stock"} {selected.stock}
                    </span>
                  )}
                  {selected.unit_price !== null && (
                    <span className="font-mono">· ¥{selected.unit_price}</span>
                  )}
                  {selected.use_count > 0 && (
                    <span className="font-mono">
                      · ×{selected.use_count} {isZh ? "次使用" : "uses"}
                    </span>
                  )}
                </div>
              </div>
            </div>

            {/* IN-PLACE QUICK ACTION BUTTONS */}
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                disabled={busyStatus !== null}
                onClick={() =>
                  void patchPart(
                    selected.lcsc_id,
                    { trust_level: "pinned", blacklisted: false },
                    isZh ? "已置顶" : "Pinned",
                  )
                }
                className={cn(
                  "btn-press flex items-center gap-1 rounded-lg border px-2.5 py-1 text-[11.5px] font-medium transition disabled:opacity-50",
                  !selected.blacklisted && selected.trust_level === "pinned"
                    ? "border-accent/55 bg-accent/15 text-accent"
                    : "border-line-strong/80 bg-panel text-fg-secondary hover:bg-raised hover:text-fg",
                )}
              >
                <Pin size={12} />
                {isZh ? "置顶" : "Pin"}
              </button>

              <button
                type="button"
                disabled={busyStatus !== null}
                onClick={() =>
                  void patchPart(
                    selected.lcsc_id,
                    { trust_level: "verified", blacklisted: false },
                    isZh ? "已标记为已验证" : "Marked verified",
                  )
                }
                className={cn(
                  "btn-press flex items-center gap-1 rounded-lg border px-2.5 py-1 text-[11.5px] font-medium transition disabled:opacity-50",
                  !selected.blacklisted && selected.trust_level === "verified"
                    ? "border-success/55 bg-success/15 text-success"
                    : "border-line-strong/80 bg-panel text-fg-secondary hover:bg-raised hover:text-fg",
                )}
              >
                <ShieldCheck size={12} />
                {isZh ? "标记已验证" : "Verify"}
              </button>

              <button
                type="button"
                disabled={busyStatus !== null}
                onClick={() =>
                  void patchPart(
                    selected.lcsc_id,
                    { blacklisted: !selected.blacklisted },
                    selected.blacklisted
                      ? isZh
                        ? "已取消拉黑"
                        : "Removed from blacklist"
                      : isZh
                        ? "已拉黑"
                        : "Blacklisted",
                  )
                }
                className={cn(
                  "btn-press flex items-center gap-1 rounded-lg border px-2.5 py-1 text-[11.5px] font-medium transition disabled:opacity-50",
                  selected.blacklisted
                    ? "border-danger/55 bg-danger/15 text-danger"
                    : "border-line-strong/80 bg-panel text-fg-secondary hover:bg-raised hover:text-fg",
                )}
              >
                <ShieldAlert size={12} />
                {selected.blacklisted
                  ? isZh
                    ? "取消拉黑"
                    : "Unblacklist"
                  : isZh
                    ? "拉黑"
                    : "Blacklist"}
              </button>

              {isPrivatePart(selected) && (
                <>
                  <button
                    type="button"
                    disabled={busyStatus !== null}
                    onClick={() =>
                      void patchPart(
                        selected.lcsc_id,
                        { trust_level: "catalog", blacklisted: false },
                        isZh
                          ? "已取消收藏并退回公有目录"
                          : "Returned to public catalog",
                      )
                    }
                    className="btn-press flex items-center gap-1 rounded-lg border border-line-strong/80 bg-panel px-2.5 py-1 text-[11.5px] text-fg-secondary transition hover:bg-raised hover:text-fg disabled:opacity-50"
                  >
                    <RotateCcw size={12} />
                    {isZh ? "取消收藏(退回公有目录)" : "Return to catalog"}
                  </button>

                  <button
                    type="button"
                    disabled={busyStatus !== null}
                    title={
                      isZh
                        ? "清空私有记录（纯手动录入物料将彻底删除）"
                        : "Clear private overlay (or delete custom part)"
                    }
                    onClick={() => void removeOrResetPart(selected)}
                    className="btn-press ml-auto flex items-center gap-1 rounded-lg border border-danger/30 bg-danger/10 px-2 py-1 text-[11px] text-danger transition hover:bg-danger/20 disabled:opacity-50"
                  >
                    <Trash2 size={11.5} />
                    {isZh ? "清空私有" : "Clear"}
                  </button>
                </>
              )}
            </div>

            {selected.pitfall_warning && (
              <div className="flex items-start gap-2 rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-[11.5px] text-warning">
                <AlertCircle size={14} className="mt-0.5 shrink-0" />
                <span>{selected.pitfall_warning}</span>
              </div>
            )}

            {(selected.private_summary || selected.summary || selected.description) && (
              <div className="rounded-lg border border-line bg-panel/50 px-3 py-2 text-[11.5px] text-fg-secondary">
                {selected.private_summary || selected.summary || selected.description}
              </div>
            )}
          </div>

          {/* 2. STRUCTURED LCSC PARAMETERS GRID */}
          <div>
            <div className="mb-1.5 flex items-center justify-between text-[12px] font-semibold text-fg">
              <span>{isZh ? "结构化立创参数" : "Structured Specifications"}</span>
              {Object.keys(selected.params).length > 0 && (
                <span className="font-mono text-[10.5px] font-normal text-fg-faint">
                  {Object.keys(selected.params).length}
                </span>
              )}
            </div>
            {Object.keys(selected.params).length > 0 ? (
              <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-3">
                {Object.entries(selected.params).map(([k, v]) => (
                  <div
                    key={k}
                    className="rounded-lg border border-line bg-panel/60 px-2.5 py-1.5 text-[11px]"
                  >
                    <div className="truncate text-fg-faint">{k}</div>
                    <div className="truncate font-mono text-fg" title={v}>
                      {v}
                    </div>
                  </div>
                ))}
              </div>
            ) : (
              <div className="text-[11.5px] text-fg-subtle">
                {isZh ? "暂无已提取参数" : "No parsed attributes"}
              </div>
            )}
          </div>

          {/* 3. PRIVATE ENGINEERING ASSET EDITOR */}
          <PartPrivateEditor
            isZh={isZh}
            selected={selected}
            expanded={editorExpanded}
            onToggleExpanded={() => setEditorExpanded((v) => !v)}
            busyStatus={busyStatus}
            patchPart={patchPart}
          />

          {/* 4. DATASHEET FACTS (IF ANY) */}
          {selected.datasheet_facts.length > 0 && (
            <div>
              <div className="mb-1.5 flex items-center gap-1.5 text-[12px] font-semibold text-fg">
                <FileText size={13} className="text-info" />
                <span>
                  {isZh
                    ? `手册留档结论 (${selected.datasheet_facts.length})`
                    : `Datasheet Facts (${selected.datasheet_facts.length})`}
                </span>
              </div>
              <div className="space-y-1.5">
                {selected.datasheet_facts.map((fact) => (
                  <div
                    key={fact.fact_id}
                    className="rounded-lg border border-line bg-panel/55 px-3 py-2 text-[11px]"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="font-medium text-fg">
                        {fact.param_name}:{" "}
                        <span className="font-mono text-accent">{fact.value_text}</span>
                      </span>
                      {fact.page_ref && (
                        <span className="rounded bg-raised px-1.5 py-0.2 font-mono text-[10px] text-fg-subtle">
                          {fact.page_ref}
                        </span>
                      )}
                    </div>
                    {fact.cond_text && (
                      <div className="mt-0.5 text-fg-subtle">{fact.cond_text}</div>
                    )}
                    {fact.caveat && (
                      <div className="mt-0.5 text-warning">{fact.caveat}</div>
                    )}
                    {fact.quote && (
                      <div className="mt-0.5 italic text-fg-faint">“{fact.quote}”</div>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* 5. SAME-SERIES FAMILY MEMBERS */}
          {seriesMembers.length > 0 && (
            <div>
              <div className="mb-1.5 flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 text-[12px] font-semibold text-fg">
                  <Layers size={13} className="text-info" />
                  <span>
                    {isZh
                      ? `同族其它型号 (${seriesMembers.length})`
                      : `Same Series Family (${seriesMembers.length})`}
                  </span>
                  {anchorSeriesId && (
                    <code className="rounded bg-raised px-1.5 py-0.5 font-mono text-[10px] font-normal text-fg-subtle">
                      {anchorSeriesId}
                    </code>
                  )}
                </div>
                {anchorSeriesId && (
                  <button
                    type="button"
                    onClick={() => onExpandSeriesFamily(anchorSeriesId)}
                    className="text-[11px] text-accent hover:underline"
                  >
                    {isZh ? "左侧展开全族 →" : "Show all in list →"}
                  </button>
                )}
              </div>
              <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                {seriesMembers.map((m) => (
                  <button
                    key={m.lcsc_id}
                    type="button"
                    onClick={() => {
                      if (visibleItems.some((x) => x.lcsc_id === m.lcsc_id)) {
                        onSelectPart(m.lcsc_id);
                      } else {
                        onJumpToPart(m.lcsc_id);
                      }
                    }}
                    className="rounded-lg border border-line bg-panel/55 px-2.5 py-1.5 text-left transition hover:border-info/55 hover:bg-panel"
                  >
                    <div className="flex items-center justify-between gap-1.5">
                      <span className="truncate font-mono text-[11.5px] font-medium text-fg">
                        {m.mpn}
                      </span>
                      <span className="shrink-0 font-mono text-[10.5px] text-accent">
                        {m.lcsc_id}
                      </span>
                    </div>
                    <div className="mt-0.5 flex flex-wrap items-center gap-1 text-[10px] text-fg-subtle">
                      {m.package && (
                        <span className="rounded bg-raised px-1 font-mono">
                          {m.package}
                        </span>
                      )}
                      {m.library_type === "basic" && (
                        <span className="rounded bg-success/15 px-1 text-success">
                          {isZh ? "基础库" : "Basic"}
                        </span>
                      )}
                      {m.brand && <span className="truncate">{m.brand}</span>}
                      <span className="ml-auto font-mono text-fg-faint">
                        {isZh ? "库存" : "stk"} {m.stock ?? 0}
                      </span>
                    </div>
                    {m.key_specs && m.key_specs.length > 0 && (
                      <div className="mt-0.5 truncate font-mono text-[10px] text-fg-faint">
                        {m.key_specs.join(" · ")}
                      </div>
                    )}
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* 6. VECTOR-FUSED SAME-CATALOG SELECTION RADAR */}
          <div>
            <div className="mb-1.5 flex items-center gap-2 text-[12px] font-semibold text-fg">
              <Sparkles size={13} className="text-accent" />
              <span>
                {isZh
                  ? "同品类选型雷达（向量融合 + 跨厂竞品）"
                  : "Same-Catalog Selection Radar"}
              </span>
              {radarLoading && (
                <Loader2 size={12} className="animate-spin text-fg-subtle" />
              )}
            </div>
            {!radarLoading && radar.length === 0 ? (
              <div className="rounded-lg border border-dashed border-line px-3 py-2 text-[11.5px] text-fg-subtle">
                {isZh ? "暂无同品类近邻推荐" : "No radar neighbors"}
              </div>
            ) : (
              <div className="space-y-1.5">
                {radar.map((nb) => (
                  <button
                    key={nb.lcsc_id}
                    type="button"
                    onClick={() => onJumpToPart(nb.lcsc_id)}
                    className="w-full rounded-lg border border-line bg-panel/55 px-3 py-2 text-left transition hover:border-accent/50 hover:bg-panel"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="font-mono text-[12px] font-medium text-fg">
                        {nb.mpn}{" "}
                        <span className="text-accent">({nb.lcsc_id})</span>
                      </span>
                      <span
                        className={cn(
                          "rounded px-1.5 py-0.5 text-[10.5px]",
                          nb.relation === "semantic_neighbor" ||
                            nb.relation_label?.includes("向量")
                            ? "bg-info/15 text-info"
                            : "bg-accent/12 text-accent",
                        )}
                      >
                        {nb.relation_label || (isZh ? "近邻" : "Neighbor")}
                      </span>
                    </div>
                    {nb.diff_vs_anchor && nb.diff_vs_anchor.length > 0 && (
                      <div className="mt-1 flex flex-wrap gap-1.5 text-[10.5px] text-fg-subtle">
                        {nb.diff_vs_anchor.map((d, idx) => (
                          <span
                            key={idx}
                            className="rounded bg-raised px-1.5 py-0.5 font-mono"
                          >
                            {d}
                          </span>
                        ))}
                      </div>
                    )}
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
