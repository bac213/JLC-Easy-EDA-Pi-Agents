"use client";

import { useCallback, useState } from "react";
import { AlertCircle, Check, Loader2, Sparkles } from "lucide-react";
import { useI18n } from "./I18nProvider";
import { SelectDropdown } from "./SelectDropdown";
import { SubcircuitsPanel } from "./SubcircuitsPanel";
import { DesignLessonsPanel } from "./DesignLessonsPanel";
import { usePartsMemoryState } from "./parts-memory-modal/usePartsMemoryState";
import { ModalHeader } from "./parts-memory-modal/ModalHeader";
import { LibrarySearchBar } from "./parts-memory-modal/LibrarySearchBar";
import { PartsListPanel } from "./parts-memory-modal/PartsListPanel";
import { PartDetailPane } from "./parts-memory-modal/PartDetailPane";

export function PartsMemoryModal({
  onClose,
  onOpenMemorySettings,
}: {
  onClose: () => void;
  onOpenMemorySettings?: () => void;
}) {
  const { locale } = useI18n();
  const isZh = locale === "zh-CN";

  const state = usePartsMemoryState({ onClose, isZh });

  // Import panel state
  const [impLcsc, setImpLcsc] = useState("");
  const [impMpn, setImpMpn] = useState("");
  const [impPkg, setImpPkg] = useState("");
  const [impValue, setImpValue] = useState("");
  const [impLibrary, setImpLibrary] = useState("basic");
  const [impTrust, setImpTrust] = useState("candidate");
  const [impTags, setImpTags] = useState("");
  const [impNotes, setImpNotes] = useState("");
  const [batchJson, setBatchJson] = useState("");
  const [importing, setImporting] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);

  const { flash, handleImportSuccess } = state;

  const submitImport = useCallback(async () => {
    setImporting(true);
    setImportError(null);
    try {
      let importItems: unknown[] = [];
      if (batchJson.trim()) {
        try {
          const parsed = JSON.parse(batchJson) as unknown;
          importItems = Array.isArray(parsed) ? parsed : [parsed];
        } catch {
          setImportError(isZh ? "JSON 解析失败，请检查格式" : "Invalid JSON payload");
          return;
        }
      } else {
        if (!impLcsc.trim()) {
          setImportError(isZh ? "请填写立创编号 lcsc_id" : "lcsc_id is required");
          return;
        }
        importItems = [
          {
            lcsc_id: impLcsc.trim(),
            mpn: impMpn.trim(),
            pkg: impPkg.trim(),
            value: impValue.trim(),
            library_type: impLibrary,
            trust_level: impTrust,
            tags: impTags
              .split(/[,\uff0c]/)
              .map((s) => s.trim())
              .filter(Boolean),
            notes: impNotes.trim(),
          },
        ];
      }
      const res = await fetch(`/api/memory/parts`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ items: importItems }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        count?: number;
        lcsc_ids?: string[];
        error?: string;
        daemonOffline?: boolean;
      };
      if (data.ok) {
        const importedId = Array.isArray(data.lcsc_ids) ? data.lcsc_ids[0] : undefined;
        flash(
          isZh
            ? `已导入 ${data.count ?? importItems.length} 颗物料`
            : `Imported ${data.count ?? importItems.length} parts`,
        );
        setImpLcsc("");
        setImpMpn("");
        setImpPkg("");
        setImpValue("");
        setImpTags("");
        setImpNotes("");
        setBatchJson("");
        await handleImportSuccess(importedId);
      } else {
        setImportError(data.error ?? (isZh ? "导入失败" : "Import failed"));
      }
    } catch (e) {
      setImportError(e instanceof Error ? e.message : String(e));
    } finally {
      setImporting(false);
    }
  }, [
    batchJson,
    impLcsc,
    impMpn,
    impPkg,
    impValue,
    impLibrary,
    impTrust,
    impTags,
    impNotes,
    flash,
    isZh,
    handleImportSuccess,
  ]);

  return (
    <div
      className="modal-scrim-in glass-scrim fixed inset-0 z-[80] flex items-center justify-center p-4"
      onClick={onClose}
    >
      <div
        className="modal-glass-in relative flex max-h-[min(90vh,820px)] w-[min(95vw,1100px)] flex-col overflow-hidden rounded-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div
          aria-hidden="true"
          className="glass-modal pointer-events-none absolute inset-0 -z-10 rounded-2xl border"
        />

        {/* TOP BAR — UNIFIED HEADER */}
        <ModalHeader
          isZh={isZh}
          view={state.view}
          setView={state.setView}
          stats={state.stats}
          totalCatalogCount={state.totalCatalogCount}
          totalPrivateCount={state.totalPrivateCount}
          pinnedCount={state.pinnedCount}
          totalSeriesCount={state.totalSeriesCount}
          daemonOffline={state.daemonOffline}
          loading={state.loading}
          onScopeChange={state.handleScopeChange}
          onOpenMemorySettings={onOpenMemorySettings}
          onRefresh={() => void state.refresh()}
          onClose={onClose}
        />

        {state.toast && (
          <div className="expand-reveal shrink-0 border-b border-line bg-success/15 px-4 py-1.5 text-[11.5px] text-success">
            {state.toast}
          </div>
        )}

        {state.view === "modules" ? (
          <SubcircuitsPanel
            onCountChange={(count) =>
              state.setStats((prev) => ({ ...(prev ?? {}), totalModules: count }))
            }
            onToast={state.flash}
          />
        ) : state.view === "lessons" ? (
          <DesignLessonsPanel
            onCountChange={(count) =>
              state.setStats((prev) => ({ ...(prev ?? {}), totalLessons: count }))
            }
            onToast={state.flash}
          />
        ) : state.view === "import" ? (
          <div className="min-h-0 flex-1 overflow-y-auto p-4">
            <div className="mb-3 flex items-center gap-2">
              <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-info/15 text-info">
                <Sparkles size={15} />
              </span>
              <div>
                <div className="text-[13px] font-semibold text-fg">
                  {isZh ? "手动录入 / 批量导入" : "Manual entry / bulk import"}
                </div>
                <div className="text-[11.5px] text-fg-muted">
                  {isZh
                    ? "单颗常用料直接录入，或粘贴 JSON 数组批量写入统一器件库（已有立创编号将就地合并升级）"
                    : "Add a single part, or paste a JSON array to upsert directly into the unified parts library"}
                </div>
              </div>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div>
                <label className="mb-1 block text-[11.5px] font-medium text-fg-secondary">
                  lcsc_id
                </label>
                <input
                  type="text"
                  value={impLcsc}
                  onChange={(e) => setImpLcsc(e.target.value)}
                  placeholder="C123456"
                  className="w-full rounded-lg border border-line-strong/80 bg-panel px-2.5 py-1.5 font-mono text-[12.5px] text-fg placeholder:text-fg-faint focus:border-accent/60 focus:outline-none"
                />
              </div>
              <div>
                <label className="mb-1 block text-[11.5px] font-medium text-fg-secondary">MPN</label>
                <input
                  type="text"
                  value={impMpn}
                  onChange={(e) => setImpMpn(e.target.value)}
                  placeholder="STM32F103C8T6"
                  className="w-full rounded-lg border border-line-strong/80 bg-panel px-2.5 py-1.5 text-[12.5px] text-fg placeholder:text-fg-faint focus:border-accent/60 focus:outline-none"
                />
              </div>
              <div>
                <label className="mb-1 block text-[11.5px] font-medium text-fg-secondary">
                  {isZh ? "封装" : "Package"}
                </label>
                <input
                  type="text"
                  value={impPkg}
                  onChange={(e) => setImpPkg(e.target.value)}
                  placeholder="LQFP-48"
                  className="w-full rounded-lg border border-line-strong/80 bg-panel px-2.5 py-1.5 text-[12.5px] text-fg placeholder:text-fg-faint focus:border-accent/60 focus:outline-none"
                />
              </div>
              <div>
                <label className="mb-1 block text-[11.5px] font-medium text-fg-secondary">
                  {isZh ? "阻容值" : "Value"}
                </label>
                <input
                  type="text"
                  value={impValue}
                  onChange={(e) => setImpValue(e.target.value)}
                  placeholder="100nF / 10k"
                  className="w-full rounded-lg border border-line-strong/80 bg-panel px-2.5 py-1.5 text-[12.5px] text-fg placeholder:text-fg-faint focus:border-accent/60 focus:outline-none"
                />
              </div>
              <div>
                <label className="mb-1 block text-[11.5px] font-medium text-fg-secondary">
                  {isZh ? "库类型" : "Library tier"}
                </label>
                <SelectDropdown
                  value={impLibrary}
                  onChange={setImpLibrary}
                  options={[
                    { value: "basic", label: isZh ? "basic · 基础库" : "basic" },
                    { value: "preferred", label: isZh ? "preferred · 优选" : "preferred" },
                    { value: "extended", label: isZh ? "extended · 扩展" : "extended" },
                    { value: "unknown", label: isZh ? "unknown · 未知" : "unknown" },
                  ]}
                  buttonClassName="rounded-lg"
                />
              </div>
              <div>
                <label className="mb-1 block text-[11.5px] font-medium text-fg-secondary">
                  {isZh ? "信任等级" : "Trust level"}
                </label>
                <SelectDropdown
                  value={impTrust}
                  onChange={setImpTrust}
                  options={[
                    { value: "candidate", label: isZh ? "candidate · 待验" : "candidate" },
                    { value: "verified", label: isZh ? "verified · 已验证" : "verified" },
                    { value: "pinned", label: isZh ? "pinned · 置顶" : "pinned" },
                  ]}
                  buttonClassName="rounded-lg"
                />
              </div>
              <div className="sm:col-span-2">
                <label className="mb-1 block text-[11.5px] font-medium text-fg-secondary">
                  {isZh ? "用途标签（逗号分隔）" : "Tags (comma separated)"}
                </label>
                <input
                  type="text"
                  value={impTags}
                  onChange={(e) => setImpTags(e.target.value)}
                  placeholder={isZh ? "去耦, 电源, 3V3" : "decoupling, power, 3v3"}
                  className="w-full rounded-lg border border-line-strong/80 bg-panel px-2.5 py-1.5 text-[12.5px] text-fg placeholder:text-fg-faint focus:border-accent/60 focus:outline-none"
                />
              </div>
              <div className="sm:col-span-2">
                <label className="mb-1 block text-[11.5px] font-medium text-fg-secondary">
                  {isZh ? "选型 / 避坑笔记" : "Notes"}
                </label>
                <textarea
                  rows={3}
                  value={impNotes}
                  onChange={(e) => setImpNotes(e.target.value)}
                  className="w-full rounded-lg border border-line-strong/80 bg-panel px-2.5 py-1.5 text-[12.5px] text-fg placeholder:text-fg-faint focus:border-accent/60 focus:outline-none"
                />
              </div>
              <div className="sm:col-span-2">
                <label className="mb-1 block text-[11.5px] font-medium text-fg-secondary">
                  {isZh
                    ? "批量导入 JSON 数组（填写后优先于上方单颗录入）"
                    : "Bulk JSON array (takes precedence over the single form)"}
                </label>
                <textarea
                  rows={6}
                  value={batchJson}
                  onChange={(e) => setBatchJson(e.target.value)}
                  placeholder='[{"lcsc_id":"C123456","mpn":"...","tags":["power"]}]'
                  className="w-full rounded-lg border border-line-strong/80 bg-panel px-2.5 py-1.5 font-mono text-[11.5px] text-fg placeholder:text-fg-faint focus:border-accent/60 focus:outline-none"
                />
              </div>
            </div>

            {importError && (
              <div className="mt-3 flex items-center gap-1.5 rounded-lg bg-danger/15 px-2.5 py-1.5 text-[11.5px] text-danger">
                <AlertCircle size={13} />
                <span>{importError}</span>
              </div>
            )}

            <div className="mt-3 flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => state.setView("library")}
                className="btn-press rounded-lg border border-line-strong/80 bg-panel px-2.5 py-1 text-[11.5px] text-fg-secondary transition hover:bg-raised hover:text-fg"
              >
                {isZh ? "返回器件库" : "Back to library"}
              </button>
              <button
                type="button"
                disabled={importing}
                onClick={() => void submitImport()}
                className="btn-press flex items-center gap-1.5 rounded-xl bg-primary px-3.5 py-1.5 text-[12.5px] font-medium text-primary-fg transition hover:bg-primary-hover disabled:opacity-55"
              >
                {importing ? <Loader2 size={13} className="animate-spin" /> : <Check size={13.5} />}
                {isZh ? "导入" : "Import"}
              </button>
            </div>
          </div>
        ) : (
          <div className="flex min-h-0 flex-1 flex-col">
            {/* UNIFIED SEARCH, SCOPE & CATEGORY BAR */}
            <LibrarySearchBar
              isZh={isZh}
              query={state.query}
              setQuery={state.setQuery}
              pkgFilter={state.pkgFilter}
              setPkgFilter={state.setPkgFilter}
              basicOnly={state.basicOnly}
              setBasicOnly={state.setBasicOnly}
              dedupeSeries={state.dedupeSeries}
              setDedupeSeries={state.setDedupeSeries}
              ragMode={state.ragMode}
              scope={state.scope}
              category={state.category}
              seriesFilter={state.seriesFilter}
              setSeriesFilter={state.setSeriesFilter}
              loading={state.loading}
              visibleCount={state.visibleItems.length}
              totalMatched={state.totalMatched}
              ragMeta={state.ragMeta}
              ragDisabled={state.ragDisabled}
              degraded={state.degraded}
              error={state.error}
              scopeCount={state.scopeCount}
              onToggleRag={state.handleToggleRag}
              onScopeChange={state.handleScopeChange}
              onCategoryChange={state.handleCategoryChange}
              onTriggerSearch={state.handleTriggerSearch}
              onRunRagSearch={state.runRagSearch}
              onRunUnifiedQuery={state.runUnifiedQuery}
            />

            {/* UNIFIED SPLIT BODY: LEFT LIST + RIGHT UNIFIED DETAIL PANE */}
            <div className="grid min-h-0 flex-1 grid-cols-1 divide-y divide-line md:grid-cols-[360px_1fr] md:divide-x md:divide-y-0">
              <PartsListPanel
                isZh={isZh}
                loading={state.loading}
                ragMode={state.ragMode}
                scope={state.scope}
                visibleItems={state.visibleItems}
                selectedId={state.selected?.lcsc_id}
                onSelect={state.setSelectedId}
                onScopeChange={state.handleScopeChange}
              />
              <PartDetailPane
                isZh={isZh}
                selected={state.selected}
                visibleItems={state.visibleItems}
                seriesMembers={state.seriesMembers}
                anchorSeriesId={state.anchorSeriesId}
                radar={state.radar}
                radarLoading={state.radarLoading}
                busyStatus={state.busyStatus}
                patchPart={state.patchPart}
                removeOrResetPart={state.removeOrResetPart}
                onSelectPart={state.setSelectedId}
                onJumpToPart={state.jumpToPart}
                onExpandSeriesFamily={state.expandSeriesFamily}
              />
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
