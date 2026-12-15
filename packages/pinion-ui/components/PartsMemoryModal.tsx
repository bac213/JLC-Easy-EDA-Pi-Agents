"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  BookOpen,
  Check,
  ChevronDown,
  ChevronRight,
  CircuitBoard,
  Cpu,
  FileText,
  Layers,
  Loader2,
  Pin,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import { useI18n } from "./I18nProvider";
import { SelectDropdown } from "./SelectDropdown";
import { SubcircuitsPanel } from "./SubcircuitsPanel";
import { DesignLessonsPanel } from "./DesignLessonsPanel";
import { cn } from "@/lib/utils";

type TrustLevel = "catalog" | "candidate" | "verified" | "pinned";
type LibraryScope = "all" | "private" | "pinned" | "verified" | "candidate" | "blacklisted";
type PanelView = "library" | "modules" | "lessons" | "import";

interface PartProjectUsage {
  project: string;
  taskId: string;
  module: string;
  usedAt: number;
  refs?: string[];
}

interface DatasheetFactItem {
  fact_id: string;
  lcsc_id: string;
  canonical_key: string;
  param_name: string;
  value_text: string;
  cond_text?: string;
  caveat?: string;
  page_ref?: string;
  quote?: string;
  verified_at?: number;
}

interface PinEntry {
  pin: string;
  name: string;
}

interface UnifiedPartItem {
  lcsc_id: string;
  mpn: string;
  brand: string;
  catalog_code: string;
  catalog_name: string;
  series_id: string;
  package: string;
  value: string;
  library_type: string;
  stock: number | null;
  unit_price: number | null;
  description: string;
  summary: string;
  private_summary: string;
  datasheet_url: string;
  params: Record<string, string>;
  trust_level: TrustLevel;
  blacklisted: boolean;
  eda_device_uuid: string;
  datasheet_path: string;
  pins: Record<string, string>;
  tags: string[];
  notes: string;
  projects: PartProjectUsage[];
  use_count: number;
  last_used_at: number;
  created_at: number;
  updated_at: number;
  datasheet_facts: DatasheetFactItem[];
  pitfall_warning: string;
  hydrated?: boolean;
  match_source?: "vector_fusion";
  vector_score?: number;
  rerank_score?: number;
  score?: number;
  match_sources?: string[];
}

interface LibraryStats {
  totalParts?: number;
  totalCatalogParts?: number;
  totalPrivateParts?: number;
  totalSeries?: number;
  totalModules?: number;
  totalLessons?: number;
  byTrust?: Record<string, number>;
  blacklisted?: number;
  catalogPartsCount?: number;
  catalogSeriesCount?: number;
  seriesRefsCount?: number;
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
  relation?: string;
  relation_label?: string;
  similarity?: number;
  diff_vs_anchor?: string[];
  hydrated?: boolean;
}

interface SeriesMemberItem {
  lcsc_id: string;
  mpn: string;
  brand?: string;
  package?: string;
  library_type?: string;
  stock?: number;
  unit_price?: number;
  key_specs?: string[];
}

const CATALOG_CATEGORY_PILLS: ReadonlyArray<{ id: string; zh: string; en: string }> = [
  { id: "", zh: "全部品类", en: "All" },
  { id: "ldo", zh: "LDO", en: "LDO" },
  { id: "dcdc", zh: "DC-DC", en: "DC-DC" },
  { id: "mcu", zh: "MCU", en: "MCU" },
  { id: "resistor", zh: "贴片电阻", en: "Resistors" },
  { id: "mlcc", zh: "MLCC", en: "MLCC" },
  { id: "inductor", zh: "电感", en: "Inductors" },
  { id: "bead", zh: "磁珠", en: "Beads" },
  { id: "mosfet", zh: "MOSFET", en: "MOSFET" },
  { id: "tvs", zh: "TVS/ESD", en: "TVS/ESD" },
  { id: "crystal", zh: "晶振/TCXO", en: "Crystal/XO" },
  { id: "clock", zh: "时钟/PLL", en: "Clock/PLL" },
];

const SCOPE_PILLS: ReadonlyArray<{ id: LibraryScope; zh: string; en: string }> = [
  { id: "all", zh: "全部器件", en: "All Parts" },
  { id: "private", zh: "我的常用", en: "My Favorites" },
  { id: "pinned", zh: "置顶", en: "Pinned" },
  { id: "verified", zh: "已验证", en: "Verified" },
  { id: "candidate", zh: "待验", en: "Candidate" },
  { id: "blacklisted", zh: "已拉黑", en: "Blacklisted" },
];

const TRUST_BADGES: Record<TrustLevel, { zh: string; en: string; cls: string }> = {
  pinned: { zh: "置顶", en: "Pinned", cls: "bg-accent/15 text-accent" },
  verified: { zh: "已验证", en: "Verified", cls: "bg-success/15 text-success" },
  candidate: { zh: "待验", en: "Candidate", cls: "bg-warning/15 text-warning" },
  catalog: { zh: "公有目录", en: "Catalog", cls: "bg-raised text-fg-subtle" },
};

function normalizeTrustLevel(raw: unknown, fallback: TrustLevel = "catalog"): TrustLevel {
  const s = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (s === "pinned" || s === "verified" || s === "candidate" || s === "catalog") {
    return s;
  }
  return fallback;
}

function asStringRecord(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const key = String(k).trim();
    if (!key) continue;
    out[key] = v == null ? "" : String(v);
  }
  return out;
}

function asStringArray(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((x) => String(x ?? "").trim()).filter(Boolean);
}

function asProjects(raw: unknown): PartProjectUsage[] {
  if (!Array.isArray(raw)) return [];
  const out: PartProjectUsage[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const obj = entry as Record<string, unknown>;
    out.push({
      project: String(obj.project ?? ""),
      taskId: String(obj.taskId ?? ""),
      module: String(obj.module ?? ""),
      usedAt: Number(obj.usedAt ?? 0),
      refs: Array.isArray(obj.refs) ? obj.refs.map((r) => String(r)) : undefined,
    });
  }
  return out;
}

function asDatasheetFacts(raw: unknown): DatasheetFactItem[] {
  if (!Array.isArray(raw)) return [];
  const out: DatasheetFactItem[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const obj = entry as Record<string, unknown>;
    out.push({
      fact_id: String(obj.fact_id ?? `${obj.param_name ?? ""}-${obj.page_ref ?? ""}`),
      lcsc_id: String(obj.lcsc_id ?? ""),
      canonical_key: String(obj.canonical_key ?? ""),
      param_name: String(obj.param_name ?? ""),
      value_text: String(obj.value_text ?? ""),
      cond_text: typeof obj.cond_text === "string" ? obj.cond_text : undefined,
      caveat: typeof obj.caveat === "string" ? obj.caveat : undefined,
      page_ref: typeof obj.page_ref === "string" ? obj.page_ref : undefined,
      quote: typeof obj.quote === "string" ? obj.quote : undefined,
      verified_at: typeof obj.verified_at === "number" ? obj.verified_at : undefined,
    });
  }
  return out;
}

function normalizePartItem(
  raw: Record<string, unknown>,
  sourceKind: "catalog" | "memory",
): UnifiedPartItem {
  const overlay =
    raw.memory_overlay && typeof raw.memory_overlay === "object" && !Array.isArray(raw.memory_overlay)
      ? (raw.memory_overlay as Record<string, unknown>)
      : null;

  const fallbackTrust: TrustLevel = sourceKind === "memory" ? "candidate" : "catalog";
  const trustLevel = normalizeTrustLevel(raw.trust_level ?? overlay?.trust_level, fallbackTrust);
  const blacklisted = Boolean(raw.blacklisted ?? overlay?.blacklisted ?? false);

  const summary = typeof raw.summary === "string" ? raw.summary : "";
  const privateSummary =
    typeof raw.private_summary === "string"
      ? raw.private_summary
      : sourceKind === "memory"
        ? summary
        : typeof overlay?.summary === "string"
          ? overlay.summary
          : "";

  return {
    lcsc_id: String(raw.lcsc_id ?? ""),
    mpn: String(raw.mpn ?? raw.model ?? ""),
    brand: String(raw.brand ?? ""),
    catalog_code: String(raw.catalog_code ?? ""),
    catalog_name: String(raw.catalog_name ?? raw.category ?? ""),
    series_id: String(raw.series_id ?? ""),
    package: String(raw.package ?? raw.pkg ?? ""),
    value: String(raw.value ?? ""),
    library_type: String(raw.library_type ?? "unknown"),
    stock: typeof raw.stock === "number" ? raw.stock : null,
    unit_price: typeof raw.unit_price === "number" ? raw.unit_price : null,
    description: typeof raw.description === "string" ? raw.description : "",
    summary,
    private_summary: privateSummary,
    datasheet_url: typeof raw.datasheet_url === "string" ? raw.datasheet_url : "",
    params: asStringRecord(raw.params),
    trust_level: trustLevel,
    blacklisted,
    eda_device_uuid: String(raw.eda_device_uuid ?? overlay?.eda_device_uuid ?? ""),
    datasheet_path: String(raw.datasheet_path ?? overlay?.datasheet_path ?? ""),
    pins: asStringRecord(raw.pins ?? overlay?.pins),
    tags: asStringArray(raw.tags ?? overlay?.tags),
    notes: String(raw.notes ?? overlay?.notes ?? ""),
    projects: asProjects(raw.projects ?? overlay?.projects),
    use_count: Number(raw.use_count ?? overlay?.use_count ?? 0),
    last_used_at: Number(raw.last_used_at ?? 0),
    created_at: Number(raw.created_at ?? 0),
    updated_at: Number(raw.updated_at ?? 0),
    datasheet_facts: asDatasheetFacts(raw.datasheet_facts),
    pitfall_warning: typeof raw.pitfall_warning === "string" ? raw.pitfall_warning : "",
    hydrated: typeof raw.hydrated === "boolean" ? raw.hydrated : undefined,
    match_source: raw.match_source === "vector_fusion" ? "vector_fusion" : undefined,
    vector_score: typeof raw.vector_score === "number" ? raw.vector_score : undefined,
    rerank_score: typeof raw.rerank_score === "number" ? raw.rerank_score : undefined,
    score: typeof raw.score === "number" ? raw.score : undefined,
    match_sources: Array.isArray(raw.match_sources)
      ? raw.match_sources.map((s) => String(s))
      : undefined,
  };
}

function mergePatchedPart(prev: UnifiedPartItem, patchedRaw: Record<string, unknown>): UnifiedPartItem {
  const next = normalizePartItem(patchedRaw, "memory");
  return {
    ...prev,
    mpn: next.mpn || prev.mpn,
    brand: next.brand || prev.brand,
    catalog_code: next.catalog_code || prev.catalog_code,
    catalog_name: next.catalog_name || prev.catalog_name,
    series_id: next.series_id || prev.series_id,
    package: next.package || prev.package,
    value: next.value || prev.value,
    library_type: next.library_type !== "unknown" ? next.library_type : prev.library_type,
    stock: next.stock !== null ? next.stock : prev.stock,
    unit_price: next.unit_price !== null ? next.unit_price : prev.unit_price,
    description: next.description || prev.description,
    datasheet_url: next.datasheet_url || prev.datasheet_url,
    params: Object.keys(prev.params).length > 0 ? prev.params : next.params,
    trust_level: normalizeTrustLevel(patchedRaw.trust_level, prev.trust_level),
    blacklisted:
      patchedRaw.blacklisted !== undefined ? Boolean(patchedRaw.blacklisted) : prev.blacklisted,
    eda_device_uuid:
      typeof patchedRaw.eda_device_uuid === "string"
        ? patchedRaw.eda_device_uuid
        : prev.eda_device_uuid,
    datasheet_path:
      typeof patchedRaw.datasheet_path === "string"
        ? patchedRaw.datasheet_path
        : prev.datasheet_path,
    pins: patchedRaw.pins !== undefined ? asStringRecord(patchedRaw.pins) : prev.pins,
    tags: patchedRaw.tags !== undefined ? asStringArray(patchedRaw.tags) : prev.tags,
    notes: typeof patchedRaw.notes === "string" ? patchedRaw.notes : prev.notes,
    private_summary:
      typeof patchedRaw.summary === "string"
        ? patchedRaw.summary
        : typeof patchedRaw.private_summary === "string"
          ? patchedRaw.private_summary
          : prev.private_summary,
    projects: patchedRaw.projects !== undefined ? asProjects(patchedRaw.projects) : prev.projects,
    use_count: typeof patchedRaw.use_count === "number" ? patchedRaw.use_count : prev.use_count,
    updated_at: typeof patchedRaw.updated_at === "number" ? patchedRaw.updated_at : Date.now(),
  };
}

function matchesScope(part: UnifiedPartItem, scope: LibraryScope): boolean {
  if (scope === "blacklisted") return part.blacklisted;
  if (part.blacklisted) return false;
  if (scope === "all") return true;
  if (scope === "private") {
    return (
      part.trust_level === "pinned" ||
      part.trust_level === "verified" ||
      part.trust_level === "candidate"
    );
  }
  return part.trust_level === scope;
}

function isPrivatePart(part: UnifiedPartItem): boolean {
  return part.blacklisted || part.trust_level !== "catalog";
}

function sourceBadgeClass(source: string): string {
  const s = source.toUpperCase();
  if (s.includes("RERANK")) return "bg-accent/15 text-accent";
  if (s.includes("VEC")) return "bg-info/15 text-info";
  if (s.includes("MPN")) return "bg-primary/15 text-primary";
  return "bg-success/15 text-success";
}

function sourceBadgeLabel(source: string, isZh: boolean): string {
  const s = source.toLowerCase();
  if (s === "rerank") return isZh ? "重排" : "RERANK";
  if (s === "series_vec") return isZh ? "系列向量" : "SER-VEC";
  if (s === "series_kw") return isZh ? "系列召回" : "SER-KW";
  if (s === "vector") return isZh ? "向量" : "VEC";
  if (s === "mpn") return isZh ? "型号" : "MPN";
  if (s === "fts") return "FTS";
  return source.toUpperCase();
}

function pinsRecordToEntries(pins: Record<string, string>): PinEntry[] {
  return Object.entries(pins).map(([pin, name]) => ({ pin, name }));
}

function pinsEntriesToRecord(entries: PinEntry[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const e of entries) {
    const k = e.pin.trim();
    const v = e.name.trim();
    if (!k) continue;
    out[k] = v;
  }
  return out;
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
  const [scope, setScope] = useState<LibraryScope>("all");
  const [ragMode, setRagMode] = useState(false);

  // Unified query & filter state
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState("");
  const [seriesFilter, setSeriesFilter] = useState("");
  const [pkgFilter, setPkgFilter] = useState("");
  const [basicOnly, setBasicOnly] = useState(false);
  const [dedupeSeries, setDedupeSeries] = useState(false);

  // Results & stats state
  const [items, setItems] = useState<UnifiedPartItem[]>([]);
  const [totalMatched, setTotalMatched] = useState(0);
  const [degraded, setDegraded] = useState<string[]>([]);
  const [ragDisabled, setRagDisabled] = useState(false);
  const [ragMeta, setRagMeta] = useState<{
    spaceId?: string;
    reranked?: boolean;
    embeddingProvider?: string;
    rerankerProvider?: string;
    scope?: LibraryScope;
  } | null>(null);
  const [stats, setStats] = useState<LibraryStats | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [daemonOffline, setDaemonOffline] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);

  // Radar & same-series members state
  const [radar, setRadar] = useState<CatalogRadarItem[]>([]);
  const [seriesMembers, setSeriesMembers] = useState<SeriesMemberItem[]>([]);
  const [anchorSeriesId, setAnchorSeriesId] = useState("");
  const [radarLoading, setRadarLoading] = useState(false);

  // Private engineering asset editor state
  const [editorExpanded, setEditorExpanded] = useState(true);
  const [summaryDraft, setSummaryDraft] = useState("");
  const [tagsDraft, setTagsDraft] = useState<string[]>([]);
  const [tagInput, setTagInput] = useState("");
  const [notesDraft, setNotesDraft] = useState("");
  const [datasheetPathDraft, setDatasheetPathDraft] = useState("");
  const [edaUuidDraft, setEdaUuidDraft] = useState("");
  const [pinsDraft, setPinsDraft] = useState<PinEntry[]>([]);
  const [pinKeyInput, setPinKeyInput] = useState("");
  const [pinNameInput, setPinNameInput] = useState("");
  const [savingDetail, setSavingDetail] = useState(false);
  const [busyStatus, setBusyStatus] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);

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

  // Request sequence guards & live input refs (prevent stale async overwrites)
  const reqSeqRef = useRef(0);
  const radarSeqRef = useRef(0);
  const pendingSelectIdRef = useRef<string | null>(null);
  const queryRef = useRef(query);
  const pkgRef = useRef(pkgFilter);
  queryRef.current = query;
  pkgRef.current = pkgFilter;

  const flash = useCallback((msg: string) => {
    setToast(msg);
    setTimeout(() => setToast((cur) => (cur === msg ? null : cur)), 2400);
  }, []);

  const mergeStatsFromQuery = useCallback((qStats: unknown) => {
    if (!qStats || typeof qStats !== "object") return;
    const s = qStats as Record<string, unknown>;
    setStats((prev) => ({
      ...prev,
      ...(typeof s.totalParts === "number" ? { totalCatalogParts: s.totalParts } : {}),
      ...(typeof s.totalPrivateParts === "number" ? { totalPrivateParts: s.totalPrivateParts } : {}),
      ...(typeof s.totalSeries === "number" ? { totalSeries: s.totalSeries } : {}),
      ...(typeof s.blacklisted === "number" ? { blacklisted: s.blacklisted } : {}),
      ...(s.byTrust && typeof s.byTrust === "object"
        ? { byTrust: s.byTrust as Record<string, number> }
        : {}),
    }));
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
      setStats((prev) => ({ ...prev, ...data }));
    } catch {
      /* non-fatal */
    }
  }, []);

  const loadFallbackMemoryList = useCallback(
    async (seq: number, qStr: string, pkgStr: string, targetScope: LibraryScope) => {
      const params = new URLSearchParams();
      if (qStr.trim()) params.set("query", qStr.trim());
      if (pkgStr.trim()) params.set("pkg", pkgStr.trim());
      params.set("include_blacklisted", "1");
      params.set("limit", "200");
      const res = await fetch(`/api/memory/parts?${params.toString()}`, { cache: "no-store" });
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        total?: number;
        results?: Array<Record<string, unknown>>;
        daemonOffline?: boolean;
        error?: string;
      };
      if (seq !== reqSeqRef.current) return;
      if (data.daemonOffline) {
        setDaemonOffline(true);
        setItems([]);
        setError(data.error ?? null);
        return;
      }
      setDaemonOffline(false);
      const normalized = (Array.isArray(data.results) ? data.results : [])
        .map((r) => normalizePartItem(r, "memory"))
        .filter((p) => matchesScope(p, targetScope));
      setItems(normalized);
      setTotalMatched(normalized.length);
      setSelectedId((cur) =>
        cur && normalized.some((x) => x.lcsc_id === cur) ? cur : normalized[0]?.lcsc_id ?? null,
      );
    },
    [],
  );

  const runUnifiedQuery = useCallback(
    async (override?: {
      query?: string;
      catalog?: string;
      seriesId?: string;
      pkg?: string;
      basicOnly?: boolean;
      dedupeSeries?: boolean;
      scope?: LibraryScope;
      selectLcscId?: string;
    }) => {
      const seq = ++reqSeqRef.current;
      setLoading(true);
      setError(null);
      setDegraded([]);
      setRagDisabled(false);

      const q = override?.query !== undefined ? override.query : queryRef.current;
      const cat = override?.catalog !== undefined ? override.catalog : category;
      const sid = override?.seriesId !== undefined ? override.seriesId : seriesFilter;
      const pkg = override?.pkg !== undefined ? override.pkg : pkgRef.current;
      const basic = override?.basicOnly !== undefined ? override.basicOnly : basicOnly;
      const dedupe = override?.dedupeSeries !== undefined ? override.dedupeSeries : dedupeSeries;
      const activeScope = override?.scope !== undefined ? override.scope : scope;

      try {
        const res = await fetch(`/api/parts/catalog`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            query: q.trim() || undefined,
            catalog: cat || undefined,
            series_id: sid.trim() || undefined,
            package: pkg.trim() || undefined,
            basic_only: basic,
            dedupe_series: dedupe,
            scope: activeScope,
            exclude_blacklisted: activeScope !== "blacklisted",
            limit: 50,
            include_radar: false,
          }),
        });
        const data = (await res.json().catch(() => ({}))) as {
          ok?: boolean;
          total_matched?: number;
          results?: Array<Record<string, unknown>>;
          stats?: unknown;
          daemonOffline?: boolean;
          error?: string;
        };
        if (seq !== reqSeqRef.current) return;
        if (data.daemonOffline) {
          setDaemonOffline(true);
          setItems([]);
          setTotalMatched(0);
          setError(data.error ?? null);
          return;
        }
        // Graceful fallback if catalog endpoint is absent/unmocked in partial test setups
        if (!Array.isArray(data.results)) {
          await loadFallbackMemoryList(seq, q, pkg, activeScope);
          return;
        }
        setDaemonOffline(false);
        if (data.stats) mergeStatsFromQuery(data.stats);
        const list = data.results.map((r) => normalizePartItem(r, "catalog"));
        setItems(list);
        setTotalMatched(Number(data.total_matched ?? list.length));
        const wantedId = override?.selectLcscId ?? pendingSelectIdRef.current;
        if (wantedId && list.some((x) => x.lcsc_id === wantedId)) {
          pendingSelectIdRef.current = null;
          setSelectedId(wantedId);
        } else {
          pendingSelectIdRef.current = null;
          setSelectedId((cur) =>
            cur && list.some((x) => x.lcsc_id === cur) ? cur : list[0]?.lcsc_id ?? null,
          );
        }
      } catch (e) {
        if (seq !== reqSeqRef.current) return;
        setError(e instanceof Error ? e.message : String(e));
      } finally {
        if (seq === reqSeqRef.current) setLoading(false);
      }
    },
    [
      category,
      seriesFilter,
      basicOnly,
      dedupeSeries,
      scope,
      loadFallbackMemoryList,
      mergeStatsFromQuery,
    ],
  );

  const runRagSearch = useCallback(
    async (override?: {
      query?: string;
      catalog?: string;
      pkg?: string;
      basicOnly?: boolean;
      dedupeSeries?: boolean;
      scope?: LibraryScope;
    }) => {
      const seq = ++reqSeqRef.current;
      setLoading(true);
      setError(null);
      const q = override?.query !== undefined ? override.query : queryRef.current;
      const cat = override?.catalog !== undefined ? override.catalog : category;
      const pkg = override?.pkg !== undefined ? override.pkg : pkgRef.current;
      const basic = override?.basicOnly !== undefined ? override.basicOnly : basicOnly;
      const dedupe = override?.dedupeSeries !== undefined ? override.dedupeSeries : dedupeSeries;
      const activeScope = override?.scope !== undefined ? override.scope : scope;

      try {
        const res = await fetch(`/api/memory/parts`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            mode: "search",
            scope: activeScope,
            query: q.trim() || undefined,
            catalog: cat || undefined,
            package: pkg.trim() || undefined,
            basic_only: basic,
            dedupe_series: dedupe,
            verified_only: activeScope === "verified" || activeScope === "pinned",
            include_blacklisted: activeScope === "blacklisted",
            limit: 50,
          }),
        });
        const data = (await res.json().catch(() => ({}))) as {
          ok?: boolean;
          disabled?: boolean;
          total?: number;
          results?: Array<Record<string, unknown>>;
          space_id?: string;
          reranked?: boolean;
          embedding_provider?: string;
          reranker_provider?: string;
          degraded_reason?: string[];
          daemonOffline?: boolean;
          error?: string;
        };
        if (seq !== reqSeqRef.current) return;
        if (data.daemonOffline) {
          setDaemonOffline(true);
          setItems([]);
          setTotalMatched(0);
          setRagMeta(null);
          setError(data.error ?? null);
          return;
        }
        setDaemonOffline(false);
        setRagDisabled(Boolean(data.disabled));
        setDegraded(Array.isArray(data.degraded_reason) ? data.degraded_reason : []);
        setRagMeta({
          spaceId: typeof data.space_id === "string" ? data.space_id : undefined,
          reranked: Boolean(data.reranked),
          embeddingProvider:
            typeof data.embedding_provider === "string" ? data.embedding_provider : undefined,
          rerankerProvider:
            typeof data.reranker_provider === "string" ? data.reranker_provider : undefined,
          scope: activeScope,
        });
        const rawList = Array.isArray(data.results) ? data.results : [];
        const normalized = rawList.map((r) =>
          normalizePartItem(r, activeScope === "all" ? "catalog" : "memory"),
        );
        setItems(normalized);
        setTotalMatched(Number(data.total ?? normalized.length));
        setSelectedId((cur) =>
          cur && normalized.some((x) => x.lcsc_id === cur) ? cur : normalized[0]?.lcsc_id ?? null,
        );
      } catch (e) {
        if (seq !== reqSeqRef.current) return;
        setError(e instanceof Error ? e.message : String(e));
      } finally {
        if (seq === reqSeqRef.current) setLoading(false);
      }
    },
    [category, basicOnly, dedupeSeries, scope],
  );

  const loadRadar = useCallback(async (lcscId: string) => {
    const seq = ++radarSeqRef.current;
    setRadarLoading(true);
    setRadar([]);
    setSeriesMembers([]);
    setAnchorSeriesId("");
    try {
      const res = await fetch(`/api/parts/catalog`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "radar", lcsc_id: lcscId, limit: 8 }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        anchor?: { series_id?: string };
        same_series_members?: SeriesMemberItem[];
        related_radar?: CatalogRadarItem[];
      };
      if (seq !== radarSeqRef.current) return;
      setAnchorSeriesId(data.anchor?.series_id ?? "");
      setSeriesMembers(Array.isArray(data.same_series_members) ? data.same_series_members : []);
      setRadar(Array.isArray(data.related_radar) ? data.related_radar : []);
    } catch {
      if (seq !== radarSeqRef.current) return;
      setRadar([]);
      setSeriesMembers([]);
    } finally {
      if (seq === radarSeqRef.current) setRadarLoading(false);
    }
  }, []);

  const refresh = useCallback(async () => {
    await Promise.all([ragMode ? runRagSearch() : runUnifiedQuery(), loadStats()]);
  }, [ragMode, runRagSearch, runUnifiedQuery, loadStats]);

  // Auto-query when view / mode / filter pills / checkboxes change
  useEffect(() => {
    if (view !== "library") return;
    if (ragMode) {
      void runRagSearch();
    } else {
      void runUnifiedQuery();
    }
  }, [view, ragMode, scope, category, seriesFilter, basicOnly, dedupeSeries, runRagSearch, runUnifiedQuery]);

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

  const visibleItems = useMemo(() => {
    if (!ragMode) return items;
    return items.filter((p) => matchesScope(p, scope));
  }, [items, ragMode, scope]);

  const selected = useMemo(
    () =>
      visibleItems.find((p) => p.lcsc_id === selectedId) ??
      items.find((p) => p.lcsc_id === selectedId) ??
      null,
    [visibleItems, items, selectedId],
  );

  // Sync radar whenever selected part changes
  useEffect(() => {
    if (view === "library" && selected?.lcsc_id) {
      void loadRadar(selected.lcsc_id);
    } else {
      setRadar([]);
      setSeriesMembers([]);
      setAnchorSeriesId("");
    }
  }, [view, selected?.lcsc_id, loadRadar]);

  // Sync editor drafts when switching selected part or when its server state updates
  useEffect(() => {
    if (!selected) {
      setSummaryDraft("");
      setTagsDraft([]);
      setTagInput("");
      setNotesDraft("");
      setDatasheetPathDraft("");
      setEdaUuidDraft("");
      setPinsDraft([]);
      setPinKeyInput("");
      setPinNameInput("");
      return;
    }
    setSummaryDraft(selected.private_summary ?? "");
    setTagsDraft(Array.isArray(selected.tags) ? selected.tags : []);
    setTagInput("");
    setNotesDraft(selected.notes ?? "");
    setDatasheetPathDraft(selected.datasheet_path ?? "");
    setEdaUuidDraft(selected.eda_device_uuid ?? "");
    setPinsDraft(pinsRecordToEntries(selected.pins ?? {}));
    setPinKeyInput("");
    setPinNameInput("");
  }, [selected]);

  const isEditorDirty = useMemo(() => {
    if (!selected) return false;
    if (summaryDraft !== (selected.private_summary ?? "")) return true;
    if (notesDraft !== (selected.notes ?? "")) return true;
    if (datasheetPathDraft !== (selected.datasheet_path ?? "")) return true;
    if (edaUuidDraft !== (selected.eda_device_uuid ?? "")) return true;
    if (JSON.stringify(tagsDraft) !== JSON.stringify(selected.tags ?? [])) return true;
    if (
      JSON.stringify(pinsEntriesToRecord(pinsDraft)) !== JSON.stringify(selected.pins ?? {})
    ) {
      return true;
    }
    return false;
  }, [selected, summaryDraft, notesDraft, datasheetPathDraft, edaUuidDraft, tagsDraft, pinsDraft]);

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
          part?: Record<string, unknown>;
          daemonOffline?: boolean;
          error?: string;
        };
        if (data.ok && data.part) {
          setItems((prev) =>
            prev.map((p) => (p.lcsc_id === lcscId ? mergePatchedPart(p, data.part!) : p)),
          );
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

  const removeOrResetPart = useCallback(
    async (part: UnifiedPartItem) => {
      setBusyStatus("delete");
      try {
        const res = await fetch(`/api/memory/parts/${encodeURIComponent(part.lcsc_id)}`, {
          method: "DELETE",
        });
        const data = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string };
        if (data.ok) {
          flash(
            isZh
              ? "已清空私有资产记录（纯手动录入物料已删除）"
              : "Cleared private overlay / removed part",
          );
          await Promise.all([ragMode ? runRagSearch() : runUnifiedQuery(), loadStats()]);
        } else {
          flash(data.error ?? (isZh ? "操作失败" : "Delete failed"));
        }
      } catch (e) {
        flash(e instanceof Error ? e.message : String(e));
      } finally {
        setBusyStatus(null);
      }
    },
    [flash, isZh, ragMode, runRagSearch, runUnifiedQuery, loadStats],
  );

  const saveDetail = useCallback(async () => {
    if (!selected) return;
    setSavingDetail(true);
    try {
      const pinsObj = pinsEntriesToRecord(pinsDraft);
      const hasPrivateData =
        summaryDraft.trim().length > 0 ||
        tagsDraft.length > 0 ||
        notesDraft.trim().length > 0 ||
        datasheetPathDraft.trim().length > 0 ||
        edaUuidDraft.trim().length > 0 ||
        Object.keys(pinsObj).length > 0;

      const promotedFromCatalog = selected.trust_level === "catalog" && hasPrivateData;
      const payload: Record<string, unknown> = {
        replace: true,
        summary: summaryDraft.trim(),
        tags: tagsDraft,
        notes: notesDraft,
        datasheet_path: datasheetPathDraft.trim(),
        eda_device_uuid: edaUuidDraft.trim(),
        pins: pinsObj,
        ...(promotedFromCatalog ? { trust_level: "candidate", blacklisted: false } : {}),
      };
      await patchPart(
        selected.lcsc_id,
        payload,
        promotedFromCatalog
          ? isZh
            ? "已保存笔记并加入「我的常用（待验）」"
            : "Saved notes & added to Favorites (Candidate)"
          : isZh
            ? "已保存私有资产与笔记"
            : "Saved private notes & assets",
      );
    } finally {
      setSavingDetail(false);
    }
  }, [
    selected,
    pinsDraft,
    summaryDraft,
    tagsDraft,
    notesDraft,
    datasheetPathDraft,
    edaUuidDraft,
    patchPart,
    isZh,
  ]);

  const addTag = useCallback(() => {
    const next = tagInput
      .split(/[,\uff0c]/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (next.length === 0) return;
    setTagsDraft((prev) => Array.from(new Set([...prev, ...next])));
    setTagInput("");
  }, [tagInput]);

  const addPin = useCallback(() => {
    const pin = pinKeyInput.trim();
    const name = pinNameInput.trim();
    if (!pin || !name) return;
    setPinsDraft((prev) => {
      const idx = prev.findIndex((p) => p.pin === pin);
      if (idx >= 0) {
        const copy = [...prev];
        copy[idx] = { pin, name };
        return copy;
      }
      return [...prev, { pin, name }];
    });
    setPinKeyInput("");
    setPinNameInput("");
  }, [pinKeyInput, pinNameInput]);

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
        pendingSelectIdRef.current = importedId ?? null;
        queryRef.current = "";
        setQuery("");
        setCategory("");
        setSeriesFilter("");
        setRagMode(false);
        setScope("private");
        setView("library");
        await loadStats();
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
    loadStats,
  ]);

  // Unified stats summary counts
  const totalPrivateCount = stats?.totalPrivateParts ?? stats?.totalParts ?? 0;
  const totalCatalogCount = Math.max(
    stats?.totalCatalogParts ?? stats?.catalogPartsCount ?? stats?.totalParts ?? totalMatched,
    totalPrivateCount,
  );
  const pinnedCount = stats?.byTrust?.pinned ?? 0;
  const verifiedCount = stats?.byTrust?.verified ?? 0;
  const candidateCount = stats?.byTrust?.candidate ?? 0;
  const blacklistedCount = stats?.blacklisted ?? 0;
  const totalSeriesCount = stats?.totalSeries ?? stats?.catalogSeriesCount ?? 0;

  const scopeCount = (id: LibraryScope): number | null => {
    if (!stats) return null;
    if (id === "all") return totalCatalogCount;
    if (id === "private") return totalPrivateCount;
    if (id === "pinned") return pinnedCount;
    if (id === "verified") return verifiedCount;
    if (id === "candidate") return candidateCount;
    if (id === "blacklisted") return blacklistedCount;
    return null;
  };

  const handleToggleRag = () => {
    const next = !ragMode;
    if (next) setSeriesFilter("");
    setRagMode(next);
  };

  const handleScopeChange = (nextScope: LibraryScope) => {
    setScope(nextScope);
  };

  const handleCategoryChange = (nextCat: string) => {
    setCategory(nextCat);
  };

  const jumpToPart = (lcscId: string) => {
    pendingSelectIdRef.current = lcscId;
    queryRef.current = lcscId;
    pkgRef.current = "";
    const willTriggerEffect =
      ragMode ||
      scope !== "all" ||
      category !== "" ||
      seriesFilter !== "" ||
      basicOnly ||
      dedupeSeries;
    setRagMode(false);
    setScope("all");
    setQuery(lcscId);
    setCategory("");
    setSeriesFilter("");
    setPkgFilter("");
    setBasicOnly(false);
    setDedupeSeries(false);
    if (!willTriggerEffect) {
      void runUnifiedQuery({
        query: lcscId,
        catalog: "",
        seriesId: "",
        pkg: "",
        basicOnly: false,
        dedupeSeries: false,
        scope: "all",
        selectLcscId: lcscId,
      });
    }
  };

  const handleTriggerSearch = () => {
    if (ragMode) {
      void runRagSearch();
      return;
    }
    if (seriesFilter) setSeriesFilter("");
    void runUnifiedQuery({ seriesId: "" });
  };

  const selectedTrustBadge = selected
    ? selected.blacklisted
      ? { zh: "已拉黑", en: "Blacklisted", cls: "bg-danger/15 text-danger" }
      : TRUST_BADGES[selected.trust_level] ?? TRUST_BADGES.catalog
    : null;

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
        <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-line px-4 py-3">
          <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-accent/15 text-accent">
            <Layers size={15} />
          </span>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                onClick={() => setView("library")}
                className={cn(
                  "rounded-lg px-2 py-0.5 text-left text-[13px] font-semibold transition",
                  view === "library"
                    ? "bg-accent/15 text-accent"
                    : "text-fg hover:bg-raised hover:text-accent",
                )}
              >
                {isZh ? `器件库 (${totalCatalogCount})` : `Parts Library (${totalCatalogCount})`}
              </button>
              <button
                type="button"
                onClick={() => setView("modules")}
                className={cn(
                  "flex items-center gap-1 rounded-lg px-2 py-0.5 text-[12px] font-medium transition",
                  view === "modules"
                    ? "bg-accent/15 text-accent"
                    : "text-fg-secondary hover:bg-raised hover:text-fg",
                )}
              >
                <CircuitBoard size={12} />
                {isZh
                  ? `子电路模块 (${stats?.totalModules ?? 0})`
                  : `Modules (${stats?.totalModules ?? 0})`}
              </button>
              <button
                type="button"
                onClick={() => setView("lessons")}
                className={cn(
                  "flex items-center gap-1 rounded-lg px-2 py-0.5 text-[12px] font-medium transition",
                  view === "lessons"
                    ? "bg-accent/15 text-accent"
                    : "text-fg-secondary hover:bg-raised hover:text-fg",
                )}
              >
                <BookOpen size={12} />
                {isZh
                  ? `经验与避坑 (${stats?.totalLessons ?? 0})`
                  : `Lessons (${stats?.totalLessons ?? 0})`}
              </button>
              <span className="text-fg-faint">·</span>
              <button
                type="button"
                onClick={() => {
                  setView("library");
                  handleScopeChange("private");
                }}
                className="rounded bg-success/15 px-1.5 py-0.5 font-mono text-[10.5px] text-success transition hover:bg-success/25"
              >
                {isZh
                  ? `已收藏/常用 (${totalPrivateCount})`
                  : `Favorites (${totalPrivateCount})`}
              </button>
              <button
                type="button"
                onClick={() => {
                  setView("library");
                  handleScopeChange("pinned");
                }}
                className="rounded bg-accent/15 px-1.5 py-0.5 font-mono text-[10.5px] text-accent transition hover:bg-accent/25"
              >
                {isZh ? `置顶 (${pinnedCount})` : `Pinned (${pinnedCount})`}
              </button>
              <span className="rounded bg-info/15 px-1.5 py-0.5 font-mono text-[10.5px] text-info">
                {isZh ? `系列 (${totalSeriesCount})` : `Series (${totalSeriesCount})`}
              </span>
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
              className={cn(
                "btn-press flex items-center gap-1 rounded-lg border px-2.5 py-1 text-[11.5px] font-medium transition",
                view === "import"
                  ? "border-accent/55 bg-accent/15 text-accent"
                  : "border-line-strong/80 bg-panel text-fg-secondary hover:bg-raised hover:text-fg",
              )}
            >
              <Plus size={12} />
              {view === "import"
                ? isZh
                  ? "返回器件库"
                  : "Back to library"
                : isZh
                  ? "录入物料"
                  : "Add part"}
            </button>
            {onOpenMemorySettings && (
              <button
                type="button"
                onClick={onOpenMemorySettings}
                className="btn-press flex items-center gap-1 rounded-lg border border-line-strong/80 bg-panel px-2.5 py-1 text-[11.5px] font-medium text-fg-secondary transition hover:bg-raised hover:text-fg"
              >
                <Cpu size={12} />
                {isZh ? "RAG 与包管理设置" : "RAG & Package Settings"}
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

        {view === "modules" ? (
          <SubcircuitsPanel
            onCountChange={(count) =>
              setStats((prev) => ({ ...(prev ?? {}), totalModules: count }))
            }
            onToast={flash}
          />
        ) : view === "lessons" ? (
          <DesignLessonsPanel
            onCountChange={(count) =>
              setStats((prev) => ({ ...(prev ?? {}), totalLessons: count }))
            }
            onToast={flash}
          />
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
                onClick={() => setView("library")}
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
            <div className="shrink-0 space-y-2 border-b border-line px-4 py-2.5">
              {/* ROW 1: Search + Package + Toggles + Search Button */}
              <div className="flex flex-wrap items-center gap-2">
                <div className="relative min-w-[220px] flex-1">
                  <Search
                    size={13}
                    className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-fg-faint"
                  />
                  <input
                    type="text"
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") handleTriggerSearch();
                    }}
                    placeholder={
                      ragMode
                        ? isZh
                          ? "混合 RAG 语义检索：描述用途 / 避坑笔记 / 标签 / 型号..."
                          : "Hybrid RAG search: usage / pitfall notes / tags / MPN..."
                        : isZh
                          ? "检索统一器件库：RT9013 / 4.99k / Si5351 / C47773 / 避坑关键词..."
                          : "Search unified library: RT9013 / 4.99k / Si5351 / C47773..."
                    }
                    className="w-full rounded-lg border border-line-strong/80 bg-panel py-1.5 pr-7 pl-8 text-[12px] text-fg placeholder:text-fg-faint focus:border-accent/60 focus:outline-none"
                  />
                  {query && (
                    <button
                      type="button"
                      aria-label={isZh ? "清空搜索" : "Clear search"}
                      onClick={() => {
                        setQuery("");
                        if (ragMode) void runRagSearch({ query: "" });
                        else void runUnifiedQuery({ query: "", seriesId: "" });
                      }}
                      className="absolute top-1/2 right-2 -translate-y-1/2 text-fg-faint hover:text-fg"
                    >
                      <X size={12} />
                    </button>
                  )}
                </div>

                <input
                  type="text"
                  value={pkgFilter}
                  onChange={(e) => setPkgFilter(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") handleTriggerSearch();
                  }}
                  placeholder={isZh ? "封装，如 0402 / SOT-23" : "Package, e.g. 0402"}
                  className="w-32 rounded-lg border border-line-strong/80 bg-panel px-2.5 py-1.5 text-[12px] text-fg placeholder:text-fg-faint focus:border-accent/60 focus:outline-none sm:w-36"
                />

                <label className="flex cursor-pointer items-center gap-1.5 text-[11.5px] text-fg-secondary">
                  <input
                    type="checkbox"
                    checked={basicOnly}
                    onChange={(e) => {
                      const next = e.target.checked;
                      setBasicOnly(next);
                      if (ragMode) void runRagSearch({ basicOnly: next });
                    }}
                    className="rounded border-line-strong"
                  />
                  {isZh ? "仅基础/优选库" : "Basic/Preferred"}
                </label>

                <label
                  className={cn(
                    "flex items-center gap-1.5 text-[11.5px] text-fg-secondary",
                    ragMode ? "cursor-not-allowed opacity-45" : "cursor-pointer",
                  )}
                  title={
                    isZh
                      ? "勾选后每个系列只展示 1 颗大族长代表；取消勾选展开同族全部型号"
                      : "Collapse to 1 representative per series"
                  }
                >
                  <input
                    type="checkbox"
                    checked={dedupeSeries}
                    onChange={(e) => setDedupeSeries(e.target.checked)}
                    className="rounded border-line-strong"
                  />
                  {isZh ? "按系列折叠" : "Group series"}
                </label>

                <button
                  type="button"
                  onClick={handleToggleRag}
                  title={
                    isZh
                      ? "开启后对当前范围（全部器件或常用料）运行 FTS5 + 型号子串 + 语义向量 + Reranker 混合检索"
                      : "Run hybrid FTS5 + MPN + semantic vector + reranker search across the active scope"
                  }
                  className={cn(
                    "btn-press flex items-center gap-1 rounded-lg border px-2.5 py-1.5 text-[11.5px] font-medium transition",
                    ragMode
                      ? "border-accent/55 bg-accent/15 text-accent"
                      : "border-line-strong/80 bg-panel text-fg-secondary hover:bg-raised hover:text-fg",
                  )}
                >
                  <Sparkles size={12} />
                  {isZh ? "混合 RAG 检索" : "Hybrid RAG"}
                </button>

                <button
                  type="button"
                  disabled={loading}
                  onClick={handleTriggerSearch}
                  className="btn-press rounded-lg bg-primary px-3 py-1.5 text-[11.5px] font-medium text-primary-fg transition hover:bg-primary-hover disabled:opacity-50"
                >
                  {loading ? (
                    <Loader2 size={12} className="animate-spin" />
                  ) : isZh ? (
                    "查询"
                  ) : (
                    "Search"
                  )}
                </button>
              </div>

              {/* ROW 2: Scope Filter Bar */}
              <div className="flex flex-wrap items-center gap-1.5">
                {SCOPE_PILLS.map((sp) => {
                  const cnt = scopeCount(sp.id);
                  const active = scope === sp.id;
                  return (
                    <button
                      key={sp.id}
                      type="button"
                      onClick={() => handleScopeChange(sp.id)}
                      className={cn(
                        "rounded-full border px-2.5 py-0.5 text-[11.5px] font-medium transition",
                        active
                          ? sp.id === "blacklisted"
                            ? "border-danger/50 bg-danger/15 text-danger"
                            : "border-accent/50 bg-accent/15 text-accent"
                          : "border-line-strong/70 bg-panel/70 text-fg-secondary hover:border-line-strong hover:text-fg",
                      )}
                    >
                      <span>{isZh ? sp.zh : sp.en}</span>
                      {cnt !== null && (sp.id === "all" || sp.id === "private" || cnt > 0) && (
                        <span className="ml-1 font-mono text-[10px] opacity-75">{cnt}</span>
                      )}
                    </button>
                  );
                })}
                <span className="ml-auto font-mono text-[10.5px] text-fg-faint">
                  {ragMode
                    ? isZh
                      ? `混合 RAG 命中 ${visibleItems.length} 颗`
                      : `RAG: ${visibleItems.length} hits`
                    : isZh
                      ? `命中 ${totalMatched} 颗（展示前 ${visibleItems.length}）`
                      : `${totalMatched} matched (showing ${visibleItems.length})`}
                </span>
              </div>

              {/* ROW 3: 12 Category Pills */}
              <div className="flex flex-wrap items-center gap-1">
                {CATALOG_CATEGORY_PILLS.map((c) => (
                  <button
                    key={c.id || "all"}
                    type="button"
                    onClick={() => handleCategoryChange(c.id)}
                    className={cn(
                      "rounded-full border px-2 py-0.5 text-[11px] transition",
                      category === c.id
                        ? "border-accent/50 bg-accent/15 text-accent"
                        : "border-line bg-panel/60 text-fg-subtle hover:text-fg",
                    )}
                  >
                    {isZh ? c.zh : c.en}
                  </button>
                ))}
              </div>

              {/* Active Hybrid RAG Diagnostics Strip */}
              {ragMode && !ragDisabled && (
                <div className="flex flex-wrap items-center gap-1.5 rounded-lg border border-accent/25 bg-accent/8 px-2.5 py-1 text-[11px] text-fg-secondary">
                  <Sparkles size={11} className="shrink-0 text-accent" />
                  <span className="font-medium text-accent">
                    {scope === "all"
                      ? isZh
                        ? "全库混合 RAG"
                        : "Full-Library Hybrid RAG"
                      : isZh
                        ? "私有常用料 RAG"
                        : "Private Parts RAG"}
                  </span>
                  <span className="text-fg-faint">·</span>
                  <span className="text-fg-muted">
                    {ragMeta?.embeddingProvider === "disabled"
                      ? isZh
                        ? "Lite 零模型（FTS5 + 型号 + 系列召回"
                        : "Lite (FTS5 + MPN + Series"
                      : isZh
                        ? "FTS5 + 型号 + 语义向量"
                        : "FTS5 + MPN + Vector"}
                    {ragMeta?.reranked
                      ? isZh
                        ? " + Reranker 精排"
                        : " + Reranker"
                      : ragMeta?.embeddingProvider === "disabled"
                        ? "）"
                        : ""}
                    {ragMeta?.embeddingProvider === "disabled" && ragMeta?.reranked ? "）" : ""}
                  </span>
                  {ragMeta?.spaceId && (
                    <span
                      className="ml-auto truncate font-mono text-[10px] text-fg-faint"
                      title={ragMeta.spaceId}
                    >
                      {ragMeta.spaceId.split(":").slice(1).join(" · ")}
                    </span>
                  )}
                </div>
              )}

              {/* Active Series Family Banner */}
              {seriesFilter && !ragMode && (
                <div className="flex items-center gap-2 text-[11px] text-accent">
                  <span>
                    {isZh ? "当前正在查看同族全部成员：" : "Filtering series family: "}
                    <code className="rounded bg-accent/15 px-1.5 py-0.5 font-mono">
                      {seriesFilter}
                    </code>
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      setSeriesFilter("");
                      void runUnifiedQuery({ seriesId: "" });
                    }}
                    className="text-fg-subtle hover:text-fg hover:underline"
                  >
                    {isZh ? "清除家族筛选" : "Clear"}
                  </button>
                </div>
              )}

              {/* RAG Degraded / Disabled Warning */}
              {ragMode && (ragDisabled || degraded.length > 0) && (
                <div className="flex items-center gap-1.5 rounded-lg bg-warning/15 px-2.5 py-1 text-[11.5px] text-warning">
                  <AlertCircle size={13} />
                  <span>
                    {ragDisabled
                      ? isZh
                        ? "物料记忆已在设置中关闭，当前混合 RAG 检索返回空结果"
                        : "Parts memory is disabled in settings"
                      : degraded.join(" · ")}
                  </span>
                </div>
              )}
            </div>

            {error && (
              <div className="shrink-0 border-b border-line bg-danger/10 px-4 py-1.5 text-[11.5px] text-danger">
                {error}
              </div>
            )}

            {/* UNIFIED SPLIT BODY: LEFT LIST + RIGHT UNIFIED DETAIL PANE */}
            <div className="grid min-h-0 flex-1 grid-cols-1 divide-y divide-line md:grid-cols-[360px_1fr] md:divide-x md:divide-y-0">
              {/* LEFT LIST */}
              <div className="min-h-0 overflow-y-auto p-2">
                {loading && visibleItems.length === 0 ? (
                  <div className="flex items-center justify-center gap-2 py-12 text-[12px] text-fg-subtle">
                    <Loader2 size={14} className="animate-spin" />
                    {ragMode
                      ? isZh
                        ? "正在运行混合 RAG 检索..."
                        : "Running hybrid RAG search..."
                      : isZh
                        ? "正在查询统一器件库..."
                        : "Querying unified library..."}
                  </div>
                ) : visibleItems.length === 0 ? (
                  <div className="space-y-2.5 py-12 text-center text-[12px] text-fg-subtle">
                    <div>
                      {scope === "private" || scope === "pinned" || scope === "verified" || scope === "candidate"
                        ? isZh
                          ? "当前筛选范围暂无常用物料，可切换到「全部器件」浏览并置顶/收藏"
                          : "No parts in this scope yet — switch to All Parts to pin or verify parts"
                        : isZh
                          ? "没有匹配的器件，换个关键词或筛选条件试试"
                          : "No matching parts"}
                    </div>
                    {scope !== "all" && (
                      <button
                        type="button"
                        onClick={() => handleScopeChange("all")}
                        className="btn-press inline-flex items-center gap-1 rounded-lg border border-accent/45 bg-accent/12 px-3 py-1 text-[11.5px] font-medium text-accent transition hover:bg-accent/20"
                      >
                        <Sparkles size={11} />
                        {isZh
                          ? ragMode
                            ? "切换到「全部器件」做全库 RAG 检索"
                            : "切换到「全部器件」浏览全部物料"
                          : ragMode
                            ? "Switch to All Parts for Full-Library RAG"
                            : "Switch to All Parts"}
                      </button>
                    )}
                  </div>
                ) : (
                  <div className="space-y-1">
                    {visibleItems.map((item) => {
                      const active = item.lcsc_id === selected?.lcsc_id;
                      const priv = isPrivatePart(item);
                      const trustBadge = item.blacklisted
                        ? { zh: "已拉黑", en: "Blacklisted", cls: "bg-danger/15 text-danger" }
                        : TRUST_BADGES[item.trust_level];

                      return (
                        <button
                          key={item.lcsc_id}
                          type="button"
                          onClick={() => setSelectedId(item.lcsc_id)}
                          className={cn(
                            "w-full rounded-lg border px-2.5 py-2 text-left transition",
                            active
                              ? "border-accent/55 bg-accent/12"
                              : "border-transparent bg-panel/45 hover:border-line hover:bg-panel/80",
                          )}
                        >
                          <div className="flex items-center justify-between gap-1.5">
                            <span className="truncate font-mono text-[12px] font-semibold text-fg">
                              {item.mpn || item.value || item.lcsc_id}
                            </span>
                            <span className="shrink-0 font-mono text-[10.5px] text-accent">
                              {item.lcsc_id}
                            </span>
                          </div>

                          <div className="mt-0.5 flex flex-wrap items-center gap-1 text-[10.5px] text-fg-subtle">
                            {item.package && (
                              <span className="rounded bg-raised px-1 py-0.2 font-mono">
                                {item.package}
                              </span>
                            )}
                            {item.value && !item.mpn.includes(item.value) && (
                              <span className="rounded bg-raised px-1 py-0.2 font-mono">
                                {item.value}
                              </span>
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
                            {priv && (
                              <span className={cn("rounded px-1 py-0.2", trustBadge.cls)}>
                                {isZh ? trustBadge.zh : trustBadge.en}
                              </span>
                            )}
                            {item.match_source === "vector_fusion" && (
                              <span className="rounded bg-accent/15 px-1 py-0.2 font-mono text-accent">
                                {isZh
                                  ? `向量关联${typeof item.vector_score === "number" ? ` ${Math.round(item.vector_score * 100)}%` : ""}`
                                  : `Vec${typeof item.vector_score === "number" ? ` ${Math.round(item.vector_score * 100)}%` : ""}`}
                              </span>
                            )}
                            {(item.match_sources ?? []).map((src) => (
                              <span
                                key={src}
                                className={cn(
                                  "rounded px-1 py-0.2 font-mono text-[10px]",
                                  sourceBadgeClass(src),
                                )}
                              >
                                {sourceBadgeLabel(src, isZh)}
                              </span>
                            ))}
                            {typeof item.rerank_score === "number" ? (
                              <span className="rounded bg-accent/12 px-1 py-0.2 font-mono text-[10px] text-accent">
                                {Math.round(item.rerank_score * 100)}%
                              </span>
                            ) : typeof item.vector_score === "number" &&
                              item.match_source !== "vector_fusion" ? (
                              <span className="rounded bg-info/12 px-1 py-0.2 font-mono text-[10px] text-info">
                                {Math.round(item.vector_score * 100)}%
                              </span>
                            ) : typeof item.score === "number" ? (
                              <span className="rounded bg-raised px-1 py-0.2 font-mono text-[10px] text-fg-muted">
                                {item.score.toFixed(3)}
                              </span>
                            ) : null}
                            {item.catalog_name && (
                              <span className="truncate">{item.catalog_name}</span>
                            )}
                            <span className="ml-auto shrink-0 font-mono text-fg-faint">
                              {item.stock !== null
                                ? `${isZh ? "库存" : "stk"} ${item.stock}`
                                : `×${item.use_count ?? 0}`}
                            </span>
                          </div>

                          {(item.tags.length > 0 || item.notes) && (
                            <div className="mt-1 flex flex-wrap items-center gap-1">
                              {item.tags.slice(0, 3).map((tag) => (
                                <span
                                  key={tag}
                                  className="rounded border border-line px-1.5 py-0.2 text-[10px] text-fg-subtle"
                                >
                                  {tag}
                                </span>
                              ))}
                              {item.notes && (
                                <span className="truncate text-[10px] text-fg-faint">
                                  {item.notes.slice(0, 28)}
                                  {item.notes.length > 28 ? "…" : ""}
                                </span>
                              )}
                            </div>
                          )}
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* RIGHT UNIFIED DETAIL PANE */}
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
                    <div className="rounded-xl border border-line bg-panel/55">
                      <button
                        type="button"
                        onClick={() => setEditorExpanded((v) => !v)}
                        className="flex w-full items-center justify-between gap-2 px-3 py-2.5 text-left"
                      >
                        <div className="flex items-center gap-1.5 text-[12px] font-semibold text-fg">
                          {editorExpanded ? (
                            <ChevronDown size={13} className="text-fg-subtle" />
                          ) : (
                            <ChevronRight size={13} className="text-fg-subtle" />
                          )}
                          <BookOpen size={13} className="text-accent" />
                          <span>
                            {isZh ? "私有工程资产与笔记" : "Private Engineering Assets & Notes"}
                          </span>
                          {isEditorDirty && (
                            <span className="rounded bg-warning/15 px-1.5 py-0.2 text-[10px] font-normal text-warning">
                              {isZh ? "未保存" : "Unsaved"}
                            </span>
                          )}
                        </div>
                        <span className="text-[10.5px] text-fg-faint">
                          {isZh
                            ? `${tagsDraft.length} 标签 · ${pinsDraft.length} 引脚 · ${selected.projects.length} 项目`
                            : `${tagsDraft.length} tags · ${pinsDraft.length} pins · ${selected.projects.length} projects`}
                        </span>
                      </button>

                      {editorExpanded && (
                        <div className="space-y-3 border-t border-line px-3 py-3">
                          {/* One-line Summary */}
                          <div>
                            <label className="mb-1 block text-[11px] font-medium text-fg-secondary">
                              {isZh ? "一句话用途 (summary)" : "One-line summary"}
                            </label>
                            <input
                              type="text"
                              value={summaryDraft}
                              onChange={(e) => setSummaryDraft(e.target.value)}
                              placeholder={
                                isZh
                                  ? "如：3.3V 低压差 LDO，适合低噪声模拟/MCU 供电"
                                  : "e.g., 3.3V low-noise LDO for MCU/analog rails"
                              }
                              className="w-full rounded-lg border border-line-strong/80 bg-panel px-2.5 py-1.5 text-[12px] text-fg placeholder:text-fg-faint focus:border-accent/60 focus:outline-none"
                            />
                          </div>

                          {/* Usage Tags */}
                          <div>
                            <label className="mb-1 block text-[11px] font-medium text-fg-secondary">
                              {isZh ? "用途标签 (tags)" : "Usage tags"}
                            </label>
                            {tagsDraft.length > 0 && (
                              <div className="mb-1.5 flex flex-wrap items-center gap-1">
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
                            )}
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
                                placeholder={
                                  isZh ? "输入标签后回车或逗号添加" : "Tag, then Enter or comma"
                                }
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
                          </div>

                          {/* Pitfall Notes */}
                          <div>
                            <label className="mb-1 block text-[11px] font-medium text-fg-secondary">
                              {isZh ? "避坑笔记 (notes)" : "Pitfall notes"}
                            </label>
                            <textarea
                              rows={3}
                              value={notesDraft}
                              onChange={(e) => setNotesDraft(e.target.value)}
                              placeholder={
                                isZh
                                  ? "记录封装陷阱、替代型号、热焊盘/电容 ESR/焊接注意事项..."
                                  : "Footprint pitfalls, substitutes, ESR/thermal/assembly notes..."
                              }
                              className="w-full rounded-lg border border-line-strong/80 bg-panel px-2.5 py-1.5 text-[12px] text-fg placeholder:text-fg-faint focus:border-accent/60 focus:outline-none"
                            />
                          </div>

                          {/* Datasheet Path & EDA Device UUID */}
                          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                            <div>
                              <div className="mb-1 flex items-center justify-between gap-2">
                                <label className="text-[11px] font-medium text-fg-secondary">
                                  {isZh ? "本地手册路径 (datasheet_path)" : "Datasheet path"}
                                </label>
                                {selected.datasheet_url && (
                                  <a
                                    href={selected.datasheet_url}
                                    target="_blank"
                                    rel="noreferrer"
                                    className="text-[10.5px] text-accent hover:underline"
                                  >
                                    {isZh ? "官方 PDF ↗" : "PDF ↗"}
                                  </a>
                                )}
                              </div>
                              <input
                                type="text"
                                value={datasheetPathDraft}
                                onChange={(e) => setDatasheetPathDraft(e.target.value)}
                                placeholder="/docs/datasheet.pdf"
                                className="w-full rounded-lg border border-line-strong/80 bg-panel px-2.5 py-1 font-mono text-[11.5px] text-fg placeholder:text-fg-faint focus:border-accent/60 focus:outline-none"
                              />
                            </div>
                            <div>
                              <label className="mb-1 block text-[11px] font-medium text-fg-secondary">
                                EDA Device UUID
                              </label>
                              <input
                                type="text"
                                value={edaUuidDraft}
                                onChange={(e) => setEdaUuidDraft(e.target.value)}
                                placeholder={
                                  isZh ? "嘉立创 EDA 器件 UUID" : "EasyEDA / JLCEDA device UUID"
                                }
                                className="w-full rounded-lg border border-line-strong/80 bg-panel px-2.5 py-1 font-mono text-[11.5px] text-fg placeholder:text-fg-faint focus:border-accent/60 focus:outline-none"
                              />
                            </div>
                          </div>

                          {/* Pin Map (pins) */}
                          <div>
                            <div className="mb-1 flex items-center justify-between text-[11px] font-medium text-fg-secondary">
                              <span>{isZh ? "引脚表 (pins)" : "Pin map"}</span>
                              <span className="font-mono text-[10px] text-fg-faint">
                                {pinsDraft.length}
                              </span>
                            </div>
                            {pinsDraft.length > 0 && (
                              <div className="mb-1.5 grid grid-cols-2 gap-1.5">
                                {pinsDraft.map((entry) => (
                                  <div
                                    key={entry.pin}
                                    className="flex items-center gap-2 rounded bg-raised/65 px-2 py-1 text-[11px]"
                                  >
                                    <span className="w-9 shrink-0 font-mono text-fg-faint">
                                      {entry.pin}
                                    </span>
                                    <span className="min-w-0 flex-1 truncate text-fg-secondary">
                                      {entry.name}
                                    </span>
                                    <button
                                      type="button"
                                      aria-label={
                                        isZh ? `移除引脚 ${entry.pin}` : `Remove pin ${entry.pin}`
                                      }
                                      onClick={() =>
                                        setPinsDraft((prev) =>
                                          prev.filter((p) => p.pin !== entry.pin),
                                        )
                                      }
                                      className="text-fg-faint hover:text-danger"
                                    >
                                      <X size={10} />
                                    </button>
                                  </div>
                                ))}
                              </div>
                            )}
                            <div className="flex items-center gap-1.5">
                              <input
                                type="text"
                                value={pinKeyInput}
                                onChange={(e) => setPinKeyInput(e.target.value)}
                                placeholder={isZh ? "脚号，如 1" : "Pin #"}
                                className="w-20 rounded-lg border border-line-strong/80 bg-panel px-2 py-1 font-mono text-[11.5px] text-fg placeholder:text-fg-faint focus:border-accent/60 focus:outline-none"
                              />
                              <input
                                type="text"
                                value={pinNameInput}
                                onChange={(e) => setPinNameInput(e.target.value)}
                                onKeyDown={(e) => {
                                  if (e.key === "Enter") {
                                    e.preventDefault();
                                    addPin();
                                  }
                                }}
                                placeholder={isZh ? "信号名，如 VDD / EN / SW" : "Signal, e.g. VDD"}
                                className="min-w-0 flex-1 rounded-lg border border-line-strong/80 bg-panel px-2.5 py-1 text-[11.5px] text-fg placeholder:text-fg-faint focus:border-accent/60 focus:outline-none"
                              />
                              <button
                                type="button"
                                onClick={addPin}
                                className="btn-press rounded-lg border border-line-strong/80 bg-panel px-2.5 py-1 text-[11px] text-fg-secondary transition hover:bg-raised hover:text-fg"
                              >
                                {isZh ? "+ 引脚" : "+ Pin"}
                              </button>
                            </div>
                          </div>

                          {/* Linked Projects (projects) */}
                          <div>
                            <div className="mb-1 text-[11px] font-medium text-fg-secondary">
                              {isZh ? "关联项目 (projects)" : "Linked projects"}
                            </div>
                            {selected.projects.length > 0 ? (
                              <div className="flex flex-wrap gap-1">
                                {selected.projects.slice(0, 12).map((p, idx) => (
                                  <span
                                    key={`${p.project}-${p.taskId}-${idx}`}
                                    className="rounded bg-raised px-1.5 py-0.5 text-[10.5px] text-fg-muted"
                                  >
                                    {p.project}
                                    {p.module ? ` · ${p.module}` : ""}
                                    {(p.refs ?? []).length > 0 && (
                                      <span className="ml-1 font-mono text-fg-faint">
                                        {(p.refs ?? []).slice(0, 6).join(",")}
                                        {(p.refs ?? []).length > 6
                                          ? `+${(p.refs ?? []).length - 6}`
                                          : ""}
                                      </span>
                                    )}
                                  </span>
                                ))}
                              </div>
                            ) : (
                              <div className="text-[11px] text-fg-faint">
                                {isZh ? "暂无关联项目记录" : "No linked project usage yet"}
                              </div>
                            )}
                          </div>

                          {/* Save Notes Footer */}
                          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line pt-2.5">
                            <span className="text-[11px] text-fg-faint">
                              {selected.trust_level === "catalog"
                                ? isZh
                                  ? "保存笔记后将就地升级为「我的常用（待验）」，无需重复建库"
                                  : "Saving notes promotes this catalog part in-place to Favorites (Candidate)"
                                : isZh
                                  ? "直接写入统一 parts-memory.db（就地更新，零冗余）"
                                  : "Updates unified parts-memory.db in place"}
                            </span>
                            <button
                              type="button"
                              disabled={savingDetail || busyStatus !== null}
                              onClick={() => void saveDetail()}
                              className="btn-press flex items-center gap-1.5 rounded-xl bg-primary px-3.5 py-1.5 text-[12px] font-medium text-primary-fg transition hover:bg-primary-hover disabled:opacity-55"
                            >
                              {savingDetail ? (
                                <Loader2 size={13} className="animate-spin" />
                              ) : (
                                <Check size={13.5} />
                              )}
                              {isZh ? "保存笔记" : "Save notes"}
                            </button>
                          </div>
                        </div>
                      )}
                    </div>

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
                              onClick={() => {
                                queryRef.current = "";
                                const willTriggerEffect =
                                  ragMode ||
                                  scope !== "all" ||
                                  category !== "" ||
                                  dedupeSeries ||
                                  seriesFilter !== anchorSeriesId;
                                setRagMode(false);
                                setScope("all");
                                setQuery("");
                                setCategory("");
                                setDedupeSeries(false);
                                setSeriesFilter(anchorSeriesId);
                                if (!willTriggerEffect) {
                                  void runUnifiedQuery({
                                    query: "",
                                    catalog: "",
                                    seriesId: anchorSeriesId,
                                    scope: "all",
                                    dedupeSeries: false,
                                  });
                                }
                              }}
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
                                  setSelectedId(m.lcsc_id);
                                } else {
                                  jumpToPart(m.lcsc_id);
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
                              onClick={() => jumpToPart(nb.lcsc_id)}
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
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
