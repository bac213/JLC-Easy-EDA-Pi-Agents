"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import {
  AlertCircle,
  Check,
  Cpu,
  Layers,
  Loader2,
  Pin,
  Plus,
  RefreshCw,
  Search,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import { useI18n } from "./I18nProvider";
import { SelectDropdown } from "./SelectDropdown";
import { cn } from "@/lib/utils";

interface PartProjectUsage {
  project: string;
  taskId: string;
  module: string;
  usedAt: number;
  refs?: string[];
}

interface PartRecord {
  lcsc_id: string;
  mpn: string;
  brand: string;
  category: string;
  pkg: string;
  value: string;
  library_type: string;
  eda_device_uuid: string;
  datasheet_path: string;
  pins: Record<string, string>;
  params: Record<string, string>;
  tags: string[];
  notes: string;
  summary: string;
  projects: PartProjectUsage[];
  trust_level: string;
  blacklisted: boolean;
  use_count: number;
  last_used_at: number;
  created_at: number;
  updated_at: number;
  score?: number;
  match_sources?: string[];
}

interface LibraryStats {
  totalParts?: number;
  byTrust?: Record<string, number>;
  blacklisted?: number;
  catalogPartsCount?: number;
  catalogSeriesCount?: number;
  seriesRefsCount?: number;
}

interface CatalogPartItem {
  lcsc_id: string;
  mpn: string;
  brand: string;
  catalog_code: string;
  catalog_name: string;
  series_id?: string;
  package: string;
  library_type: string;
  stock: number;
  unit_price?: number;
  summary?: string;
  params?: Record<string, string>;
  pitfall_warning?: string;
  hydrated?: boolean;
}

interface CatalogRadarItem {
  lcsc_id: string;
  mpn: string;
  brand?: string;
  package?: string;
  library_type?: string;
  stock?: number;
  catalog_code?: string;
  catalog_name?: string;
  relation_label?: string;
  diff_vs_anchor?: string[];
  hydrated?: boolean;
}

const CATALOG_CATEGORY_PILLS: ReadonlyArray<{ id: string; zh: string; en: string }> = [
  { id: "", zh: "全部品类", en: "All" },
  { id: "ldo", zh: "LDO", en: "LDO" },
  { id: "dcdc", zh: "DC-DC", en: "DC-DC" },
  { id: "mcu", zh: "MCU", en: "MCU" },
  { id: "resistor", zh: "贴片电阻", en: "Resistors" },
  { id: "mlcc", zh: "MLCC 电容", en: "MLCC" },
  { id: "inductor", zh: "电感", en: "Inductors" },
  { id: "bead", zh: "磁珠", en: "Beads" },
  { id: "mosfet", zh: "MOSFET", en: "MOSFET" },
  { id: "tvs", zh: "TVS/ESD", en: "TVS/ESD" },
  { id: "crystal", zh: "晶振/TCXO", en: "Crystal/XO" },
  { id: "clock", zh: "时钟/PLL", en: "Clock/PLL" },
];

type FilterPill = "all" | "pinned" | "verified" | "candidate" | "blacklisted";
type SearchMode = "list" | "rag";
type PanelView = "library" | "catalog" | "import";

const PILLS: ReadonlyArray<{ id: FilterPill; zh: string; en: string }> = [
  { id: "all", zh: "全部", en: "All" },
  { id: "pinned", zh: "置顶", en: "Pinned" },
  { id: "verified", zh: "已验证", en: "Verified" },
  { id: "candidate", zh: "待验", en: "Candidate" },
  { id: "blacklisted", zh: "已拉黑", en: "Blacklisted" },
];

const TRUST_BADGES: Record<string, { zh: string; en: string; cls: string }> = {
  pinned: { zh: "置顶", en: "Pinned", cls: "bg-accent/15 text-accent" },
  verified: { zh: "已验证", en: "Verified", cls: "bg-success/15 text-success" },
  candidate: { zh: "待验", en: "Candidate", cls: "bg-warning/15 text-warning" },
};

function matchesPill(part: PartRecord, pill: FilterPill): boolean {
  if (pill === "blacklisted") return Boolean(part.blacklisted);
  if (part.blacklisted) return false;
  if (pill === "all") return true;
  return part.trust_level === pill;
}

function sourceBadgeClass(source: string): string {
  const s = source.toUpperCase();
  if (s.includes("RERANK")) return "bg-accent/15 text-accent";
  if (s.includes("VEC")) return "bg-info/15 text-info";
  return "bg-success/15 text-success";
}

export function PartsMemoryModal({
  onClose,
  onOpenMemorySettings,
}: {
  onClose: () => void;
  onOpenMemorySettings?: () => void;
}) {
  const { locale } = useI18n();
  const isZh = locale === "zh-CN";

  const [view, setView] = useState<PanelView>("library");
  const [mode, setMode] = useState<SearchMode>("list");
  const [pill, setPill] = useState<FilterPill>("all");
  const [query, setQuery] = useState("");
  const [pkgFilter, setPkgFilter] = useState("");
  const [basicOnly, setBasicOnly] = useState(false);

  const [parts, setParts] = useState<PartRecord[]>([]);
  const [degraded, setDegraded] = useState<string[]>([]);
  const [ragDisabled, setRagDisabled] = useState(false);
  const [stats, setStats] = useState<LibraryStats | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [daemonOffline, setDaemonOffline] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);

  const [tagsDraft, setTagsDraft] = useState<string[]>([]);
  const [tagInput, setTagInput] = useState("");
  const [notesDraft, setNotesDraft] = useState("");
  const [savingDetail, setSavingDetail] = useState(false);
  const [busyStatus, setBusyStatus] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [autoSwitchedCatalog, setAutoSwitchedCatalog] = useState(false);

  // Offline LCSC SQL catalog view state (14,000+ parts)
  const [catQuery, setCatQuery] = useState("");
  const [catCategory, setCatCategory] = useState("");
  const [catPkg, setCatPkg] = useState("");
  const [catBasicOnly, setCatBasicOnly] = useState(false);
  const [catItems, setCatItems] = useState<CatalogPartItem[]>([]);
  const [catTotal, setCatTotal] = useState(0);
  const [catLoading, setCatLoading] = useState(false);
  const [catError, setCatError] = useState<string | null>(null);
  const [catSelectedId, setCatSelectedId] = useState<string | null>(null);
  const [catRadar, setCatRadar] = useState<CatalogRadarItem[]>([]);
  const [catRadarLoading, setCatRadarLoading] = useState(false);
  const [savingFromCatalog, setSavingFromCatalog] = useState(false);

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

  const flash = useCallback((msg: string) => {
    setToast(msg);
    setTimeout(() => setToast((cur) => (cur === msg ? null : cur)), 2400);
  }, []);

  const loadStats = useCallback(async () => {
    try {
      const res = await fetch(`/api/memory/actions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "stats" }),
      });
      const data = (await res.json().catch(() => ({}))) as LibraryStats & {
        daemonOffline?: boolean;
      };
      if (data.daemonOffline) {
        setDaemonOffline(true);
        return;
      }
      setDaemonOffline(false);
      setStats(data);
      // 私有库尚为空但本地离线 SQL 参数库已就绪时，自动切到「离线参数库」Tab，打开弹窗即可直接搜 14,000+ 料
      if (
        !autoSwitchedCatalog &&
        (data.totalParts ?? 0) === 0 &&
        (data.catalogPartsCount ?? 0) > 0
      ) {
        setAutoSwitchedCatalog(true);
        setView("catalog");
      }
    } catch {
      /* non-fatal */
    }
  }, [autoSwitchedCatalog]);

  const queryCatalog = useCallback(
    async (override?: { query?: string; catalog?: string; pkg?: string; basicOnly?: boolean }) => {
      setCatLoading(true);
      setCatError(null);
      const q = override?.query !== undefined ? override.query : catQuery;
      const cat = override?.catalog !== undefined ? override.catalog : catCategory;
      const pkg = override?.pkg !== undefined ? override.pkg : catPkg;
      const basic = override?.basicOnly !== undefined ? override.basicOnly : catBasicOnly;
      try {
        const res = await fetch(`/api/parts/catalog`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            query: q.trim() || undefined,
            catalog: cat || undefined,
            package: pkg.trim() || undefined,
            basic_only: basic,
            limit: 50,
            include_radar: false,
          }),
        });
        const data = (await res.json().catch(() => ({}))) as {
          ok?: boolean;
          total_matched?: number;
          results?: CatalogPartItem[];
          daemonOffline?: boolean;
          error?: string;
        };
        if (data.daemonOffline) {
          setDaemonOffline(true);
          setCatItems([]);
          setCatError(data.error ?? null);
          return;
        }
        setDaemonOffline(false);
        const list = Array.isArray(data.results) ? data.results : [];
        setCatItems(list);
        setCatTotal(Number(data.total_matched ?? list.length));
        setCatSelectedId((cur) => (cur && list.some((x) => x.lcsc_id === cur) ? cur : list[0]?.lcsc_id ?? null));
      } catch (e) {
        setCatError(e instanceof Error ? e.message : String(e));
      } finally {
        setCatLoading(false);
      }
    },
    [catQuery, catCategory, catPkg, catBasicOnly],
  );

  const loadCatalogRadar = useCallback(async (lcscId: string) => {
    setCatRadarLoading(true);
    setCatRadar([]);
    try {
      const res = await fetch(`/api/parts/catalog`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "radar", lcsc_id: lcscId, limit: 6 }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        related_radar?: CatalogRadarItem[];
      };
      setCatRadar(Array.isArray(data.related_radar) ? data.related_radar : []);
    } catch {
      setCatRadar([]);
    } finally {
      setCatRadarLoading(false);
    }
  }, []);

  const bookmarkCatalogPart = useCallback(
    async (item: CatalogPartItem) => {
      setSavingFromCatalog(true);
      try {
        const res = await fetch(`/api/memory/parts`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            items: [
              {
                lcsc_id: item.lcsc_id,
                mpn: item.mpn,
                brand: item.brand,
                category: item.catalog_name || item.catalog_code,
                pkg: item.package,
                library_type: item.library_type || "unknown",
                params: item.params ?? {},
                summary: item.summary ?? "",
                trust_level: "verified",
              },
            ],
          }),
        });
        const data = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string };
        if (data.ok) {
          flash(isZh ? `已收藏 ${item.lcsc_id} 到常用物料库` : `Saved ${item.lcsc_id} to parts memory`);
          void loadStats();
        } else {
          flash(data.error ?? (isZh ? "收藏失败" : "Save failed"));
        }
      } catch (e) {
        flash(e instanceof Error ? e.message : String(e));
      } finally {
        setSavingFromCatalog(false);
      }
    },
    [flash, isZh, loadStats],
  );

  const loadList = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const params = new URLSearchParams();
      if (query.trim()) params.set("query", query.trim());
      if (pkgFilter.trim()) params.set("pkg", pkgFilter.trim());
      params.set("include_blacklisted", "1");
      params.set("limit", "200");
      const res = await fetch(`/api/memory/parts?${params.toString()}`, { cache: "no-store" });
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        results?: PartRecord[];
        daemonOffline?: boolean;
        error?: string;
      };
      if (data.daemonOffline) {
        setDaemonOffline(true);
        setParts([]);
        setError(data.error ?? null);
        return;
      }
      setDaemonOffline(false);
      setDegraded([]);
      setRagDisabled(false);
      setParts(Array.isArray(data.results) ? data.results : []);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, [query, pkgFilter]);

  const runSearch = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch(`/api/memory/parts`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          mode: "search",
          query: query.trim() || undefined,
          package: pkgFilter.trim() || undefined,
          basic_only: basicOnly,
          include_blacklisted: pill === "blacklisted",
          limit: 50,
        }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        disabled?: boolean;
        results?: PartRecord[];
        degraded_reason?: string[];
        daemonOffline?: boolean;
        error?: string;
      };
      if (data.daemonOffline) {
        setDaemonOffline(true);
        setParts([]);
        setError(data.error ?? null);
        return;
      }
      setDaemonOffline(false);
      setRagDisabled(Boolean(data.disabled));
      setDegraded(Array.isArray(data.degraded_reason) ? data.degraded_reason : []);
      setParts(Array.isArray(data.results) ? data.results : []);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, [query, pkgFilter, basicOnly, pill]);

  const refresh = useCallback(async () => {
    if (view === "catalog") {
      await Promise.all([queryCatalog(), loadStats()]);
      return;
    }
    await Promise.all([mode === "rag" ? runSearch() : loadList(), loadStats()]);
  }, [view, queryCatalog, mode, runSearch, loadList, loadStats]);

  // Browse mode re-queries as the filters change; RAG mode only searches on demand
  // (Enter / Go / switching modes) so typing never overwrites retrieval results.
  useEffect(() => {
    if (view === "library" && mode === "list") void loadList();
  }, [view, mode, loadList]);

  useEffect(() => {
    if (view === "catalog") void queryCatalog();
  }, [view, catCategory, catBasicOnly]);

  const catSelected = useMemo(
    () => catItems.find((p) => p.lcsc_id === catSelectedId) ?? null,
    [catItems, catSelectedId],
  );

  useEffect(() => {
    if (view === "catalog" && catSelected?.lcsc_id) {
      void loadCatalogRadar(catSelected.lcsc_id);
    }
  }, [view, catSelected?.lcsc_id, loadCatalogRadar]);

  useEffect(() => {
    void loadStats();
  }, [loadStats]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);

  const visible = useMemo(
    () =>
      parts
        .filter((p) => matchesPill(p, pill))
        .filter((p) => (basicOnly && mode === "list" ? p.library_type === "basic" : true)),
    [parts, pill, basicOnly, mode],
  );

  const selected = useMemo(
    () => visible.find((p) => p.lcsc_id === selectedId) ?? parts.find((p) => p.lcsc_id === selectedId) ?? null,
    [visible, parts, selectedId],
  );

  useEffect(() => {
    if (!selected) {
      setTagsDraft([]);
      setNotesDraft("");
      return;
    }
    setTagsDraft(Array.isArray(selected.tags) ? selected.tags : []);
    setNotesDraft(selected.notes ?? "");
    setTagInput("");
  }, [selected]);

  const patchPart = useCallback(
    async (lcscId: string, patch: Record<string, unknown>, okMsg: string) => {
      setBusyStatus(okMsg);
      try {
        const res = await fetch(`/api/memory/parts/${encodeURIComponent(lcscId)}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(patch),
        });
        const data = (await res.json().catch(() => ({}))) as {
          ok?: boolean;
          part?: PartRecord;
          daemonOffline?: boolean;
          error?: string;
        };
        if (data.ok && data.part) {
          setParts((prev) => prev.map((p) => (p.lcsc_id === lcscId ? { ...p, ...data.part } : p)));
          flash(okMsg);
        } else {
          flash(data.error ?? (isZh ? "操作失败" : "Action failed"));
        }
        void loadStats();
      } catch (e) {
        flash(e instanceof Error ? e.message : String(e));
      } finally {
        setBusyStatus(null);
      }
    },
    [flash, isZh, loadStats],
  );

  const removePart = useCallback(
    async (lcscId: string) => {
      setBusyStatus("delete");
      try {
        const res = await fetch(`/api/memory/parts/${encodeURIComponent(lcscId)}`, {
          method: "DELETE",
        });
        const data = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string };
        if (data.ok) {
          setParts((prev) => prev.filter((p) => p.lcsc_id !== lcscId));
          setSelectedId(null);
          flash(isZh ? "已删除物料" : "Part deleted");
        } else {
          flash(data.error ?? (isZh ? "删除失败" : "Delete failed"));
        }
        void loadStats();
      } catch (e) {
        flash(e instanceof Error ? e.message : String(e));
      } finally {
        setBusyStatus(null);
      }
    },
    [flash, isZh, loadStats],
  );

  const saveDetail = useCallback(async () => {
    if (!selected) return;
    setSavingDetail(true);
    try {
      await patchPart(
        selected.lcsc_id,
        { tags: tagsDraft, notes: notesDraft },
        isZh ? "已保存标签与笔记" : "Saved tags and notes",
      );
    } finally {
      setSavingDetail(false);
    }
  }, [selected, tagsDraft, notesDraft, patchPart, isZh]);

  const addTag = useCallback(() => {
    const next = tagInput
      .split(/[,\uff0c]/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (next.length === 0) return;
    setTagsDraft((prev) => Array.from(new Set([...prev, ...next])));
    setTagInput("");
  }, [tagInput]);

  const submitImport = useCallback(async () => {
    setImporting(true);
    setImportError(null);
    try {
      let items: unknown[] = [];
      if (batchJson.trim()) {
        try {
          const parsed = JSON.parse(batchJson) as unknown;
          items = Array.isArray(parsed) ? parsed : [parsed];
        } catch {
          setImportError(isZh ? "JSON 解析失败，请检查格式" : "Invalid JSON payload");
          return;
        }
      } else {
        if (!impLcsc.trim()) {
          setImportError(isZh ? "请填写立创编号 lcsc_id" : "lcsc_id is required");
          return;
        }
        items = [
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
        body: JSON.stringify({ items }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        count?: number;
        error?: string;
        daemonOffline?: boolean;
      };
      if (data.ok) {
        flash(isZh ? `已导入 ${data.count ?? items.length} 颗物料` : `Imported ${data.count ?? items.length} parts`);
        setImpLcsc("");
        setImpMpn("");
        setImpPkg("");
        setImpValue("");
        setImpTags("");
        setImpNotes("");
        setBatchJson("");
        setView("library");
        await refresh();
      } else {
        setImportError(data.error ?? (isZh ? "导入失败" : "Import failed"));
      }
    } catch (e) {
      setImportError(e instanceof Error ? e.message : String(e));
    } finally {
      setImporting(false);
    }
  }, [batchJson, impLcsc, impMpn, impPkg, impValue, impLibrary, impTrust, impTags, impNotes, flash, isZh, refresh]);

  return (
    <div
      className="modal-scrim-in glass-scrim fixed inset-0 z-[80] flex items-center justify-center p-4"
      onClick={onClose}
    >
      <div
        className="modal-glass-in relative flex max-h-[min(88vh,780px)] w-[min(94vw,1040px)] flex-col overflow-hidden rounded-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div
          aria-hidden="true"
          className="glass-modal pointer-events-none absolute inset-0 -z-10 rounded-2xl border"
        />

        {/* TOP BAR */}
        <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-line px-4 py-3">
          <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-accent/15 text-accent">
            <Layers size={15} />
          </span>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <div className="flex items-center rounded-lg border border-line-strong/80 bg-panel p-0.5 text-[11.5px]">
                <button
                  type="button"
                  onClick={() => setView("catalog")}
                  className={cn(
                    "rounded-md px-2.5 py-0.5 font-medium transition",
                    view === "catalog"
                      ? "bg-accent/20 text-accent"
                      : "text-fg-subtle hover:text-fg",
                  )}
                >
                  {isZh ? "离线参数库" : "Offline SQL"} ({stats?.catalogPartsCount ?? 0})
                </button>
                <button
                  type="button"
                  onClick={() => setView("library")}
                  className={cn(
                    "rounded-md px-2.5 py-0.5 font-medium transition",
                    view === "library"
                      ? "bg-accent/20 text-accent"
                      : "text-fg-subtle hover:text-fg",
                  )}
                >
                  {isZh ? "常用物料库" : "Private Memory"} ({stats?.totalParts ?? parts.length})
                </button>
              </div>
              {view === "catalog" ? (
                <span className="rounded bg-info/15 px-1.5 py-0.5 font-mono text-[10.5px] text-info">
                  {isZh ? "系列" : "series"} {stats?.catalogSeriesCount ?? 0}
                </span>
              ) : (
                <>
                  <span className="rounded bg-accent/15 px-1.5 py-0.5 font-mono text-[10.5px] text-accent">
                    {isZh ? "置顶" : "pinned"} {stats?.byTrust?.pinned ?? 0}
                  </span>
                  <span className="rounded bg-success/15 px-1.5 py-0.5 font-mono text-[10.5px] text-success">
                    {isZh ? "已验证" : "verified"} {stats?.byTrust?.verified ?? 0}
                  </span>
                </>
              )}
              {daemonOffline && (
                <span className="rounded bg-warning/15 px-1.5 py-0.5 text-[10.5px] text-warning">
                  {isZh ? "守护进程离线" : "daemon offline"}
                </span>
              )}
            </div>
          </div>

          <div className="ml-auto flex shrink-0 items-center gap-2">
            <button
              type="button"
              onClick={() => setView(view === "import" ? "library" : "import")}
              className="btn-press flex items-center gap-1 rounded-lg border border-line-strong/80 bg-panel px-2.5 py-1 text-[11.5px] font-medium text-fg-secondary transition hover:bg-raised hover:text-fg"
            >
              <Plus size={12} />
              {isZh ? "+ 录入物料" : "+ Add part"}
            </button>
            {onOpenMemorySettings && (
              <button
                type="button"
                onClick={onOpenMemorySettings}
                className="btn-press flex items-center gap-1 rounded-lg border border-line-strong/80 bg-panel px-2.5 py-1 text-[11.5px] font-medium text-fg-secondary transition hover:bg-raised hover:text-fg"
              >
                <Cpu size={12} />
                {isZh ? "RAG 引擎设置" : "RAG settings"}
              </button>
            )}
            <button
              type="button"
              onClick={() => void refresh()}
              title={isZh ? "刷新" : "Refresh"}
              className="btn-press rounded-lg p-1.5 text-fg-subtle transition hover:bg-raised/70 hover:text-fg"
            >
              <RefreshCw size={13} className={cn(loading && "animate-spin")} />
            </button>
            <button
              type="button"
              onClick={onClose}
              title={isZh ? "关闭" : "Close"}
              className="btn-press rounded-lg p-1.5 text-fg-subtle transition hover:bg-raised/70 hover:text-fg"
            >
              <X size={16} />
            </button>
          </div>
        </div>

        {toast && (
          <div className="expand-reveal shrink-0 border-b border-line bg-success/15 px-4 py-1.5 text-[11.5px] text-success">
            {toast}
          </div>
        )}

        {view === "catalog" ? (
          <div className="flex min-h-0 flex-1 flex-col">
            {/* CATALOG FILTER BAR */}
            <div className="shrink-0 space-y-2 border-b border-line px-4 py-2.5">
              <div className="flex flex-wrap items-center gap-2">
                <div className="relative min-w-[220px] flex-1">
                  <Search
                    size={13}
                    className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-fg-faint"
                  />
                  <input
                    type="text"
                    value={catQuery}
                    onChange={(e) => setCatQuery(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") void queryCatalog();
                    }}
                    placeholder={
                      isZh
                        ? "检索离线 14,000+ 料：RT9013 / 4.99k / Si5351 / LQW15AN / C47773..."
                        : "Search offline SQL catalog: RT9013 / 4.99k / Si5351 / C47773..."
                    }
                    className="w-full rounded-lg border border-line-strong/80 bg-panel py-1.5 pr-2.5 pl-8 text-[12px] text-fg placeholder:text-fg-faint focus:border-accent/60 focus:outline-none"
                  />
                </div>
                <input
                  type="text"
                  value={catPkg}
                  onChange={(e) => setCatPkg(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") void queryCatalog();
                  }}
                  placeholder={isZh ? "封装，如 0402 / SOT-23" : "Package, e.g. 0402"}
                  className="w-36 rounded-lg border border-line-strong/80 bg-panel px-2.5 py-1.5 text-[12px] text-fg placeholder:text-fg-faint focus:border-accent/60 focus:outline-none"
                />
                <label className="flex cursor-pointer items-center gap-1.5 text-[11.5px] text-fg-secondary">
                  <input
                    type="checkbox"
                    checked={catBasicOnly}
                    onChange={(e) => setCatBasicOnly(e.target.checked)}
                    className="rounded border-line-strong"
                  />
                  {isZh ? "仅基础/优选库" : "Basic/Preferred"}
                </label>
                <button
                  type="button"
                  disabled={catLoading}
                  onClick={() => void queryCatalog()}
                  className="btn-press rounded-lg bg-primary px-3 py-1.5 text-[11.5px] font-medium text-primary-fg transition hover:bg-primary-hover disabled:opacity-50"
                >
                  {catLoading ? <Loader2 size={12} className="animate-spin" /> : isZh ? "查询" : "Search"}
                </button>
              </div>
              <div className="flex flex-wrap items-center gap-1">
                {CATALOG_CATEGORY_PILLS.map((c) => (
                  <button
                    key={c.id || "all"}
                    type="button"
                    onClick={() => setCatCategory(c.id)}
                    className={cn(
                      "rounded-full border px-2 py-0.5 text-[11px] transition",
                      catCategory === c.id
                        ? "border-accent/50 bg-accent/15 text-accent"
                        : "border-line bg-panel/60 text-fg-subtle hover:text-fg",
                    )}
                  >
                    {isZh ? c.zh : c.en}
                  </button>
                ))}
                <span className="ml-auto font-mono text-[10.5px] text-fg-faint">
                  {isZh ? `命中 ${catTotal} 颗（展示前 ${catItems.length}）` : `${catTotal} matched`}
                </span>
              </div>
            </div>

            {catError && (
              <div className="shrink-0 border-b border-line bg-danger/10 px-4 py-1.5 text-[11.5px] text-danger">
                {catError}
              </div>
            )}

            {/* SPLIT CATALOG LIST & DETAIL + RADAR */}
            <div className="grid min-h-0 flex-1 grid-cols-1 md:grid-cols-[360px_1fr]">
              <div className="min-h-0 overflow-y-auto border-r border-line p-2">
                {catLoading && catItems.length === 0 ? (
                  <div className="flex items-center justify-center gap-2 py-12 text-[12px] text-fg-subtle">
                    <Loader2 size={14} className="animate-spin" />
                    {isZh ? "正在查询离线参数库..." : "Querying offline SQL..."}
                  </div>
                ) : catItems.length === 0 ? (
                  <div className="py-12 text-center text-[12px] text-fg-subtle">
                    {isZh ? "没有匹配的离线物料，换个关键词或品类试试" : "No matching catalog parts"}
                  </div>
                ) : (
                  <div className="space-y-1">
                    {catItems.map((item) => {
                      const active = item.lcsc_id === catSelected?.lcsc_id;
                      return (
                        <button
                          key={item.lcsc_id}
                          type="button"
                          onClick={() => setCatSelectedId(item.lcsc_id)}
                          className={cn(
                            "w-full rounded-lg border px-2.5 py-2 text-left transition",
                            active
                              ? "border-accent/55 bg-accent/12"
                              : "border-transparent bg-panel/45 hover:border-line hover:bg-panel/80",
                          )}
                        >
                          <div className="flex items-center justify-between gap-1.5">
                            <span className="truncate font-mono text-[12px] font-semibold text-fg">
                              {item.mpn || item.lcsc_id}
                            </span>
                            <span className="shrink-0 font-mono text-[10.5px] text-accent">
                              {item.lcsc_id}
                            </span>
                          </div>
                          <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[10.5px] text-fg-subtle">
                            {item.package && (
                              <span className="rounded bg-raised px-1 py-0.2 font-mono">{item.package}</span>
                            )}
                            {item.library_type === "basic" && (
                              <span className="rounded bg-success/15 px-1 py-0.2 text-success">
                                {isZh ? "基础库" : "Basic"}
                              </span>
                            )}
                            {item.library_type === "preferred" && (
                              <span className="rounded bg-info/15 px-1 py-0.2 text-info">
                                {isZh ? "优选库" : "Preferred"}
                              </span>
                            )}
                            {item.catalog_name && <span className="truncate">{item.catalog_name}</span>}
                            <span className="ml-auto font-mono text-fg-faint">
                              {isZh ? "库存" : "stk"} {item.stock ?? 0}
                            </span>
                          </div>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>

              <div className="min-h-0 overflow-y-auto p-4">
                {!catSelected ? (
                  <div className="flex h-full items-center justify-center text-[12px] text-fg-subtle">
                    {isZh ? "在左侧选择一颗物料查看立创结构化参数与同品类选型雷达" : "Select a part to inspect specs & radar"}
                  </div>
                ) : (
                  <div className="space-y-4">
                    <div className="flex flex-wrap items-start justify-between gap-2 border-b border-line pb-3">
                      <div>
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-mono text-[15px] font-semibold text-fg">
                            {catSelected.mpn}
                          </span>
                          <span className="rounded bg-accent/15 px-1.5 py-0.5 font-mono text-[11px] text-accent">
                            {catSelected.lcsc_id}
                          </span>
                          {catSelected.package && (
                            <span className="rounded bg-raised px-1.5 py-0.5 font-mono text-[11px] text-fg-secondary">
                              {catSelected.package}
                            </span>
                          )}
                        </div>
                        <div className="mt-1 flex flex-wrap items-center gap-2 text-[11.5px] text-fg-subtle">
                          {catSelected.brand && <span>{catSelected.brand}</span>}
                          {catSelected.catalog_name && (
                            <span>
                              · {catSelected.catalog_name} ({catSelected.catalog_code})
                            </span>
                          )}
                          <span>· {isZh ? "库存" : "Stock"} {catSelected.stock}</span>
                          {typeof catSelected.unit_price === "number" && (
                            <span>· ¥{catSelected.unit_price}</span>
                          )}
                        </div>
                      </div>
                      <button
                        type="button"
                        disabled={savingFromCatalog}
                        onClick={() => void bookmarkCatalogPart(catSelected)}
                        className="btn-press flex items-center gap-1 rounded-lg bg-primary px-2.5 py-1 text-[11.5px] font-medium text-primary-fg transition hover:bg-primary-hover disabled:opacity-50"
                      >
                        {savingFromCatalog ? <Loader2 size={12} className="animate-spin" /> : <Pin size={12} />}
                        {isZh ? "收藏到常用物料库" : "Bookmark to Memory"}
                      </button>
                    </div>

                    {catSelected.summary && (
                      <div className="rounded-lg border border-line bg-panel/50 px-3 py-2 text-[11.5px] text-fg-secondary">
                        {catSelected.summary}
                      </div>
                    )}

                    {/* STRUCTURED SPECS */}
                    <div>
                      <div className="mb-1.5 text-[12px] font-semibold text-fg">
                        {isZh ? "结构化立创参数" : "Structured Specifications"}
                      </div>
                      {catSelected.params && Object.keys(catSelected.params).length > 0 ? (
                        <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-3">
                          {Object.entries(catSelected.params).map(([k, v]) => (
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

                    {/* SAME-CATALOG RADAR */}
                    <div>
                      <div className="mb-1.5 flex items-center gap-2 text-[12px] font-semibold text-fg">
                        <Sparkles size={13} className="text-accent" />
                        <span>{isZh ? "同品类选型雷达（同系列兄弟 + 跨厂竞品）" : "Same-Catalog Selection Radar"}</span>
                        {catRadarLoading && <Loader2 size={12} className="animate-spin text-fg-subtle" />}
                      </div>
                      {!catRadarLoading && catRadar.length === 0 ? (
                        <div className="rounded-lg border border-dashed border-line px-3 py-2 text-[11.5px] text-fg-subtle">
                          {isZh ? "暂无同品类近邻推荐" : "No radar neighbors"}
                        </div>
                      ) : (
                        <div className="space-y-1.5">
                          {catRadar.map((nb) => (
                            <button
                              key={nb.lcsc_id}
                              type="button"
                              onClick={() => {
                                setCatQuery(nb.lcsc_id);
                                void queryCatalog({ query: nb.lcsc_id, catalog: "", pkg: "", basicOnly: false });
                              }}
                              className="w-full rounded-lg border border-line bg-panel/55 px-3 py-2 text-left transition hover:border-accent/50 hover:bg-panel"
                            >
                              <div className="flex flex-wrap items-center justify-between gap-2">
                                <span className="font-mono text-[12px] font-medium text-fg">
                                  {nb.mpn} <span className="text-accent">({nb.lcsc_id})</span>
                                </span>
                                <span className="rounded bg-accent/12 px-1.5 py-0.5 text-[10.5px] text-accent">
                                  {nb.relation_label || "近邻"}
                                </span>
                              </div>
                              {nb.diff_vs_anchor && nb.diff_vs_anchor.length > 0 && (
                                <div className="mt-1 flex flex-wrap gap-1.5 text-[10.5px] text-fg-subtle">
                                  {nb.diff_vs_anchor.map((d, idx) => (
                                    <span key={idx} className="rounded bg-raised px-1.5 py-0.5 font-mono">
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
            </div>
          </div>
        ) : view === "import" ? (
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
                    ? "单颗常用料直接录入，或粘贴 JSON 数组批量导入（字段与 daemon 一致）"
                    : "Add a single part, or paste a JSON array for bulk import"}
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
                onClick={() => setView("library")}
                className="btn-press rounded-lg border border-line-strong/80 bg-panel px-2.5 py-1 text-[11.5px] text-fg-secondary transition hover:bg-raised hover:text-fg"
              >
                {isZh ? "返回列表" : "Back to list"}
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
            {/* SEARCH & FILTER BAR */}
            <div className="shrink-0 space-y-2 border-b border-line px-4 py-2.5">
              <div className="flex flex-wrap items-center gap-2">
                <div className="flex min-w-[220px] flex-1 items-center gap-1.5 rounded-lg border border-line-strong/80 bg-panel px-2.5 py-1">
                  <Search size={13} className="shrink-0 text-fg-muted" />
                  <input
                    type="text"
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        if (mode === "rag") void runSearch();
                        else void loadList();
                      }
                    }}
                    placeholder={
                      mode === "rag"
                        ? isZh
                          ? "混合 RAG 检索：描述用途 / 型号 / 封装..."
                          : "Hybrid RAG search..."
                        : isZh
                          ? "库内筛选：型号 / 封装 / 标签..."
                          : "Filter the library..."
                    }
                    className="min-w-0 flex-1 bg-transparent text-[12.5px] text-fg placeholder:text-fg-faint focus:outline-none"
                  />
                </div>

                <div className="flex items-center rounded-lg border border-line-strong/80 bg-panel p-0.5">
                  <button
                    type="button"
                    onClick={() => {
                      setMode("rag");
                      void runSearch();
                    }}
                    className={cn(
                      "rounded-md px-2 py-1 text-[11.5px] transition",
                      mode === "rag"
                        ? "bg-accent/15 text-accent"
                        : "text-fg-muted hover:bg-raised hover:text-fg",
                    )}
                  >
                    {isZh ? "混合 RAG 检索" : "Hybrid RAG"}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setMode("list");
                      void loadList();
                    }}
                    className={cn(
                      "rounded-md px-2 py-1 text-[11.5px] transition",
                      mode === "list"
                        ? "bg-accent/15 text-accent"
                        : "text-fg-muted hover:bg-raised hover:text-fg",
                    )}
                  >
                    {isZh ? "库内列表浏览" : "Browse"}
                  </button>
                </div>

                <button
                  type="button"
                  onClick={() => (mode === "rag" ? void runSearch() : void loadList())}
                  className="btn-press rounded-lg border border-line-strong/80 bg-panel px-2.5 py-1 text-[11.5px] font-medium text-fg-secondary transition hover:bg-raised hover:text-fg"
                >
                  {isZh ? "查询" : "Go"}
                </button>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <div className="flex flex-wrap items-center gap-1">
                  {PILLS.map((p) => (
                    <button
                      key={p.id}
                      type="button"
                      onClick={() => setPill(p.id)}
                      className={cn(
                        "rounded-full border px-2.5 py-0.5 text-[11.5px] transition",
                        pill === p.id
                          ? "border-accent/45 bg-accent/14 text-accent"
                          : "border-line-strong/75 bg-panel text-fg-secondary hover:border-line-strong hover:text-fg",
                      )}
                    >
                      {isZh ? p.zh : p.en}
                    </button>
                  ))}
                </div>

                <input
                  type="text"
                  value={pkgFilter}
                  onChange={(e) => setPkgFilter(e.target.value)}
                  placeholder={isZh ? "封装筛选，如 0603 / LQFP-48" : "Package filter"}
                  className="w-40 rounded-lg border border-line-strong/80 bg-panel px-2.5 py-1 text-[11.5px] text-fg placeholder:text-fg-faint focus:border-accent/60 focus:outline-none"
                />

                <label className="inline-flex cursor-pointer items-center gap-1.5 text-[11.5px] text-fg-secondary">
                  <input
                    type="checkbox"
                    checked={basicOnly}
                    onChange={(e) => setBasicOnly(e.target.checked)}
                    className="h-3.5 w-3.5 accent-accent"
                  />
                  {isZh ? "仅基础库" : "Basic library only"}
                </label>
              </div>

              {mode === "rag" && (ragDisabled || degraded.length > 0) && (
                <div className="flex items-center gap-1.5 rounded-lg bg-warning/15 px-2.5 py-1 text-[11.5px] text-warning">
                  <AlertCircle size={13} />
                  <span>
                    {ragDisabled
                      ? isZh
                        ? "物料记忆已在设置中关闭，当前仅按关键词返回空结果"
                        : "Parts memory is disabled in settings"
                      : degraded.join(" · ")}
                  </span>
                </div>
              )}
            </div>

            {/* TWO-COLUMN BODY */}
            <div className="grid min-h-0 flex-1 grid-cols-1 divide-y divide-line md:grid-cols-[minmax(0,340px)_minmax(0,1fr)] md:divide-x md:divide-y-0">
              {/* LEFT: LIST */}
              <div className="min-h-0 overflow-y-auto p-3">
                {error && (
                  <div className="mb-2 flex items-center gap-1.5 rounded-lg bg-danger/15 px-2.5 py-1.5 text-[11.5px] text-danger">
                    <AlertCircle size={13} />
                    <span>{error}</span>
                  </div>
                )}
                {loading && parts.length === 0 ? (
                  <div className="flex items-center gap-2 py-6 text-[12px] text-fg-subtle">
                    <Loader2 size={14} className="animate-spin" />
                    {isZh ? "加载中..." : "Loading..."}
                  </div>
                ) : visible.length === 0 ? (
                  <div className="rounded-lg border border-dashed border-line px-3 py-4 text-center text-[12px] text-fg-subtle">
                    {isZh ? "没有匹配的物料" : "No matching parts"}
                  </div>
                ) : (
                  <div className="space-y-1.5">
                    {visible.map((part) => {
                      const trust = TRUST_BADGES[part.trust_level] ?? TRUST_BADGES.candidate!;
                      const active = part.lcsc_id === selectedId;
                      return (
                        <button
                          key={part.lcsc_id}
                          type="button"
                          onClick={() => setSelectedId(part.lcsc_id)}
                          className={cn(
                            "w-full rounded-xl border px-2.5 py-2 text-left transition",
                            active
                              ? "border-accent/45 bg-accent/14"
                              : "border-line bg-panel/60 hover:border-line-strong hover:bg-raised/50",
                          )}
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="truncate font-mono text-[12px] font-semibold text-fg">
                              {part.lcsc_id}
                            </span>
                            <span className="shrink-0 font-mono text-[10.5px] text-fg-faint">
                              ×{part.use_count ?? 0}
                            </span>
                          </div>
                          <div className="mt-0.5 truncate text-[12px] text-fg-secondary">
                            {part.mpn || part.value || "-"}
                          </div>
                          <div className="mt-1 flex flex-wrap items-center gap-1">
                            {part.pkg && (
                              <span className="rounded bg-raised px-1.5 py-0.5 font-mono text-[10px] text-fg-muted">
                                {part.pkg}
                              </span>
                            )}
                            {part.value && (
                              <span className="rounded bg-raised px-1.5 py-0.5 font-mono text-[10px] text-fg-muted">
                                {part.value}
                              </span>
                            )}
                            {part.library_type === "basic" && (
                              <span className="rounded bg-info/15 px-1.5 py-0.5 text-[10px] text-info">
                                {isZh ? "基础库" : "basic"}
                              </span>
                            )}
                            {part.blacklisted ? (
                              <span className="rounded bg-danger/15 px-1.5 py-0.5 text-[10px] text-danger">
                                {isZh ? "已拉黑" : "blacklisted"}
                              </span>
                            ) : (
                              <span className={cn("rounded px-1.5 py-0.5 text-[10px]", trust.cls)}>
                                {isZh ? trust.zh : trust.en}
                              </span>
                            )}
                            {(part.match_sources ?? []).map((src) => (
                              <span
                                key={src}
                                className={cn(
                                  "rounded px-1.5 py-0.5 font-mono text-[10px]",
                                  sourceBadgeClass(src),
                                )}
                              >
                                {src.toUpperCase()}
                              </span>
                            ))}
                            {typeof part.score === "number" && (
                              <span className="rounded bg-raised px-1.5 py-0.5 font-mono text-[10px] text-fg-muted">
                                {part.score.toFixed(3)}
                              </span>
                            )}
                          </div>
                          {(part.tags ?? []).length > 0 && (
                            <div className="mt-1 flex flex-wrap gap-1">
                              {(part.tags ?? []).slice(0, 3).map((tag) => (
                                <span
                                  key={tag}
                                  className="rounded border border-line px-1.5 py-0.5 text-[10px] text-fg-subtle"
                                >
                                  {tag}
                                </span>
                              ))}
                            </div>
                          )}
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* RIGHT: DETAIL */}
              <div className="min-h-0 overflow-y-auto p-4">
                {!selected ? (
                  <div className="flex h-full items-center justify-center rounded-xl border border-dashed border-line px-4 py-10 text-center text-[12px] text-fg-subtle">
                    {isZh
                      ? "在左侧选择一颗物料以查看引脚表、参数并编辑用途标签与避坑笔记"
                      : "Pick a part to inspect pins, params, tags and notes"}
                  </div>
                ) : (
                  <div className="space-y-3">
                    {/* STATUS SWITCH BAR */}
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
                        className="btn-press flex items-center gap-1 rounded-lg border border-line-strong/80 bg-panel px-2 py-1 text-[11.5px] text-fg-secondary transition hover:bg-raised hover:text-fg disabled:opacity-50"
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
                            isZh ? "已标记为验证" : "Marked verified",
                          )
                        }
                        className="btn-press flex items-center gap-1 rounded-lg border border-line-strong/80 bg-panel px-2 py-1 text-[11.5px] text-fg-secondary transition hover:bg-raised hover:text-fg disabled:opacity-50"
                      >
                        <ShieldCheck size={12} />
                        {isZh ? "已验证" : "Verified"}
                      </button>
                      <button
                        type="button"
                        disabled={busyStatus !== null}
                        onClick={() =>
                          void patchPart(
                            selected.lcsc_id,
                            { trust_level: "candidate", blacklisted: false },
                            isZh ? "已退回待验" : "Back to candidate",
                          )
                        }
                        className="btn-press flex items-center gap-1 rounded-lg border border-line-strong/80 bg-panel px-2 py-1 text-[11.5px] text-fg-secondary transition hover:bg-raised hover:text-fg disabled:opacity-50"
                      >
                        <Layers size={12} />
                        {isZh ? "待验" : "Candidate"}
                      </button>
                      <button
                        type="button"
                        disabled={busyStatus !== null}
                        onClick={() =>
                          void patchPart(
                            selected.lcsc_id,
                            { blacklisted: true },
                            isZh ? "已拉黑" : "Blacklisted",
                          )
                        }
                        className="btn-press flex items-center gap-1 rounded-lg border border-line-strong/80 bg-panel px-2 py-1 text-[11.5px] text-fg-secondary transition hover:bg-raised hover:text-fg disabled:opacity-50"
                      >
                        <ShieldAlert size={12} />
                        {isZh ? "拉黑" : "Blacklist"}
                      </button>
                      <button
                        type="button"
                        disabled={busyStatus !== null}
                        onClick={() => void removePart(selected.lcsc_id)}
                        className="btn-press ml-auto flex items-center gap-1 rounded-lg border border-danger/30 bg-danger/15 px-2 py-1 text-[11.5px] text-danger transition hover:bg-danger/25 disabled:opacity-50"
                      >
                        <Trash2 size={12} />
                        {isZh ? "删除" : "Delete"}
                      </button>
                    </div>

                    {/* IDENTITY */}
                    <div className="rounded-xl border border-line bg-panel/60 p-3">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-mono text-[13px] font-semibold text-fg">
                          {selected.lcsc_id}
                        </span>
                        <span className="font-mono text-[11px] text-fg-faint">
                          ×{selected.use_count ?? 0} {isZh ? "次使用" : "uses"}
                        </span>
                      </div>
                      <div className="mt-2 grid grid-cols-2 gap-x-3 gap-y-1.5 text-[11.5px]">
                        <div>
                          <span className="text-fg-faint">{isZh ? "型号" : "MPN"}: </span>
                          <span className="text-fg-secondary">{selected.mpn || "-"}</span>
                        </div>
                        <div>
                          <span className="text-fg-faint">{isZh ? "厂商" : "Brand"}: </span>
                          <span className="text-fg-secondary">{selected.brand || "-"}</span>
                        </div>
                        <div>
                          <span className="text-fg-faint">{isZh ? "封装" : "Package"}: </span>
                          <span className="font-mono text-fg-secondary">{selected.pkg || "-"}</span>
                        </div>
                        <div>
                          <span className="text-fg-faint">{isZh ? "阻容值" : "Value"}: </span>
                          <span className="font-mono text-fg-secondary">{selected.value || "-"}</span>
                        </div>
                        <div className="col-span-2">
                          <span className="text-fg-faint">Datasheet: </span>
                          <span className="break-all font-mono text-fg-secondary">
                            {selected.datasheet_path || "-"}
                          </span>
                        </div>
                      </div>

                      {(selected.projects ?? []).length > 0 && (
                        <div className="mt-2 border-t border-line pt-2">
                          <div className="mb-1 text-[11px] text-fg-faint">
                            {isZh ? "来源项目" : "Source projects"}
                          </div>
                          <div className="flex flex-wrap gap-1">
                            {(selected.projects ?? []).slice(0, 8).map((p, idx) => (
                              <span
                                key={`${p.project}-${p.taskId}-${idx}`}
                                className="rounded bg-raised px-1.5 py-0.5 text-[10.5px] text-fg-muted"
                              >
                                {p.project}
                                {p.module ? ` · ${p.module}` : ""}
                                {(p.refs ?? []).length > 0 && (
                                  <span className="ml-1 text-fg-faint">
                                    {(p.refs ?? []).slice(0, 6).join(",")}
                                    {(p.refs ?? []).length > 6
                                      ? `+${(p.refs ?? []).length - 6}`
                                      : ""}
                                  </span>
                                )}
                              </span>
                            ))}
                          </div>
                        </div>
                      )}
                    </div>

                    {/* PINS */}
                    <div className="rounded-xl border border-line bg-panel/60 p-3">
                      <div className="mb-1.5 text-[11.5px] font-medium text-fg-secondary">
                        {isZh ? "核验引脚表" : "Verified pin map"}
                      </div>
                      {Object.keys(selected.pins ?? {}).length === 0 ? (
                        <div className="text-[11.5px] text-fg-subtle">
                          {isZh ? "暂无引脚数据" : "No pin data"}
                        </div>
                      ) : (
                        <div className="grid grid-cols-2 gap-x-3 gap-y-1">
                          {Object.entries(selected.pins ?? {}).map(([pin, name]) => (
                            <div
                              key={pin}
                              className="flex items-center gap-2 rounded bg-raised/60 px-2 py-1 text-[11px]"
                            >
                              <span className="w-10 shrink-0 font-mono text-fg-faint">{pin}</span>
                              <span className="min-w-0 truncate text-fg-secondary">{name}</span>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>

                    {/* PARAMS */}
                    {Object.keys(selected.params ?? {}).length > 0 && (
                      <div className="rounded-xl border border-line bg-panel/60 p-3">
                        <div className="mb-1.5 text-[11.5px] font-medium text-fg-secondary">
                          {isZh ? "关键参数" : "Key parameters"}
                        </div>
                        <div className="grid grid-cols-2 gap-x-3 gap-y-1">
                          {Object.entries(selected.params ?? {}).map(([k, v]) => (
                            <div
                              key={k}
                              className="flex items-center gap-2 rounded bg-raised/60 px-2 py-1 text-[11px]"
                            >
                              <span className="w-20 shrink-0 truncate text-fg-faint">{k}</span>
                              <span className="min-w-0 truncate font-mono text-fg-secondary">
                                {v}
                              </span>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}

                    {/* TAGS + NOTES */}
                    <div className="rounded-xl border border-line bg-panel/60 p-3">
                      <div className="mb-1.5 text-[11.5px] font-medium text-fg-secondary">
                        {isZh ? "用途标签" : "Usage tags"}
                      </div>
                      <div className="mb-2 flex flex-wrap items-center gap-1">
                        {tagsDraft.map((tag) => (
                          <span
                            key={tag}
                            className="inline-flex items-center gap-1 rounded border border-line bg-raised/60 px-1.5 py-0.5 text-[11px] text-fg-secondary"
                          >
                            {tag}
                            <button
                              type="button"
                              aria-label={isZh ? `移除标签 ${tag}` : `Remove tag ${tag}`}
                              onClick={() =>
                                setTagsDraft((prev) => prev.filter((x) => x !== tag))
                              }
                              className="text-fg-faint transition hover:text-danger"
                            >
                              <X size={10} />
                            </button>
                          </span>
                        ))}
                      </div>
                      <div className="flex items-center gap-2">
                        <input
                          type="text"
                          value={tagInput}
                          onChange={(e) => setTagInput(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter" || e.key === ",") {
                              e.preventDefault();
                              addTag();
                            }
                          }}
                          placeholder={isZh ? "输入标签后回车或逗号添加" : "Tag, then Enter or comma"}
                          className="min-w-0 flex-1 rounded-lg border border-line-strong/80 bg-panel px-2.5 py-1 text-[12px] text-fg placeholder:text-fg-faint focus:border-accent/60 focus:outline-none"
                        />
                        <button
                          type="button"
                          onClick={addTag}
                          className="btn-press rounded-lg border border-line-strong/80 bg-panel px-2.5 py-1 text-[11.5px] text-fg-secondary transition hover:bg-raised hover:text-fg"
                        >
                          {isZh ? "添加" : "Add"}
                        </button>
                      </div>

                      <div className="mt-3 mb-1 text-[11.5px] font-medium text-fg-secondary">
                        {isZh ? "选型 / 避坑笔记" : "Notes"}
                      </div>
                      <textarea
                        rows={4}
                        value={notesDraft}
                        onChange={(e) => setNotesDraft(e.target.value)}
                        placeholder={
                          isZh
                            ? "记录封装陷阱、替代型号、焊接注意事项..."
                            : "Footprint pitfalls, substitutes, assembly notes..."
                        }
                        className="w-full rounded-lg border border-line-strong/80 bg-panel px-2.5 py-1.5 text-[12px] text-fg placeholder:text-fg-faint focus:border-accent/60 focus:outline-none"
                      />

                      <div className="mt-2 flex items-center justify-end">
                        <button
                          type="button"
                          disabled={savingDetail}
                          onClick={() => void saveDetail()}
                          className="btn-press flex items-center gap-1.5 rounded-xl bg-primary px-3.5 py-1.5 text-[12.5px] font-medium text-primary-fg transition hover:bg-primary-hover disabled:opacity-55"
                        >
                          {savingDetail ? (
                            <Loader2 size={13} className="animate-spin" />
                          ) : (
                            <Check size={13.5} />
                          )}
                          {isZh ? "保存修改" : "Save changes"}
                        </button>
                      </div>
                    </div>
                  </div>
                )}
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
