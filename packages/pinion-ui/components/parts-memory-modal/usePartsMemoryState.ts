"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { matchesScope, mergePatchedPart, normalizePartItem } from "./helpers";
import type {
  CatalogRadarItem,
  LibraryScope,
  LibraryStats,
  PanelView,
  RagMeta,
  SeriesMemberItem,
  UnifiedPartItem,
} from "./types";

export function usePartsMemoryState({
  onClose,
  isZh,
}: {
  onClose: () => void;
  isZh: boolean;
}) {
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
  const [ragMeta, setRagMeta] = useState<RagMeta | null>(null);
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

  const [busyStatus, setBusyStatus] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);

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

  const expandSeriesFamily = (targetSeriesId: string) => {
    queryRef.current = "";
    const willTriggerEffect =
      ragMode ||
      scope !== "all" ||
      category !== "" ||
      dedupeSeries ||
      seriesFilter !== targetSeriesId;
    setRagMode(false);
    setScope("all");
    setQuery("");
    setCategory("");
    setDedupeSeries(false);
    setSeriesFilter(targetSeriesId);
    if (!willTriggerEffect) {
      void runUnifiedQuery({
        query: "",
        catalog: "",
        seriesId: targetSeriesId,
        scope: "all",
        dedupeSeries: false,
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

  const handleImportSuccess = useCallback(
    async (importedId?: string) => {
      pendingSelectIdRef.current = importedId ?? null;
      queryRef.current = "";
      setQuery("");
      setCategory("");
      setSeriesFilter("");
      setRagMode(false);
      setScope("private");
      setView("library");
      await loadStats();
    },
    [loadStats],
  );

  return {
    view,
    setView,
    scope,
    ragMode,
    query,
    setQuery,
    category,
    seriesFilter,
    setSeriesFilter,
    pkgFilter,
    setPkgFilter,
    basicOnly,
    setBasicOnly,
    dedupeSeries,
    setDedupeSeries,
    totalMatched,
    degraded,
    ragDisabled,
    ragMeta,
    stats,
    setStats,
    loading,
    error,
    daemonOffline,
    setSelectedId,
    radar,
    seriesMembers,
    anchorSeriesId,
    radarLoading,
    busyStatus,
    toast,
    flash,
    visibleItems,
    selected,
    totalPrivateCount,
    totalCatalogCount,
    pinnedCount,
    totalSeriesCount,
    scopeCount,
    runUnifiedQuery,
    runRagSearch,
    refresh,
    patchPart,
    removeOrResetPart,
    handleToggleRag,
    handleScopeChange,
    handleCategoryChange,
    jumpToPart,
    expandSeriesFamily,
    handleTriggerSearch,
    handleImportSuccess,
  };
}
