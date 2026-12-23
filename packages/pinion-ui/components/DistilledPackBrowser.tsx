"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ChevronLeft, ChevronRight, Loader2, RefreshCw, Search } from "lucide-react";
import { useI18n } from "./I18nProvider";
import { cn } from "@/lib/utils";

type Collection = "submodules" | "schemes";

interface BrowseItem {
  id: string;
  title: string;
  domain: string;
  family: string;
  l2_category: string;
  fine_topology: string;
  composite: number;
  pcb_grade: number;
  sch_grade: number;
  anchor_ic_value: string | null;
  summary_zh: string;
  tags: string[];
}

interface BrowseResponse {
  ok: boolean;
  available?: boolean;
  total?: number;
  collectionTotal?: number;
  packVersion?: string | null;
  generatedAt?: string | null;
  facets?: { domains: Record<string, number>; l2: Record<string, number> };
  items?: BrowseItem[];
  record?: Record<string, unknown> | null;
  error?: string;
}

const PAGE_SIZE = 40;

const DOMAIN_ZH: Record<string, string> = {
  power: "电源",
  interface: "接口",
  mcu_min: "MCU 最小系统",
  analog: "模拟",
  rf: "射频",
  sensor: "传感器",
  driver: "驱动",
  other: "其它",
};

function asStringList(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.trim().length > 0) : [];
}

function asText(v: unknown): string {
  return typeof v === "string" ? v : "";
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="space-y-1">
      <div className="text-[11px] font-semibold uppercase tracking-wide text-fg-subtle">{title}</div>
      {children}
    </section>
  );
}

function BulletList({ items }: { items: string[] }) {
  if (items.length === 0) return null;
  return (
    <ul className="list-disc space-y-0.5 pl-4 text-[12px] leading-relaxed text-fg-secondary">
      {items.map((t, i) => (
        <li key={i}>{t}</li>
      ))}
    </ul>
  );
}

/**
 * 蒸馏 RAG 包只读浏览器（设计方案 / 子电路）。
 * 数据来自 daemon `GET /api/knowledge/distilled`（经 Pinion 代理），与 agent 检索使用同一份包。
 */
export function DistilledPackBrowser({ onToast }: { onToast?: (msg: string) => void }) {
  const { locale } = useI18n();
  const isZh = locale === "zh-CN";

  const [collection, setCollection] = useState<Collection>("submodules");
  const [query, setQuery] = useState("");
  const [appliedQuery, setAppliedQuery] = useState("");
  const [domain, setDomain] = useState("");
  const [l2, setL2] = useState("");
  const [offset, setOffset] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [data, setData] = useState<BrowseResponse | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detailState, setDetailState] = useState<{ key: string; record: Record<string, unknown> | null } | null>(null);
  const reqSeq = useRef(0);

  const load = useCallback(async () => {
    const seq = ++reqSeq.current;
    setLoading(true);
    setError(null);
    try {
      const params = new URLSearchParams({
        collection,
        limit: String(PAGE_SIZE),
        offset: String(offset),
      });
      if (appliedQuery) params.set("query", appliedQuery);
      if (domain) params.set("domain", domain);
      if (l2) params.set("l2", l2);
      const res = await fetch(`/api/knowledge/distilled?${params.toString()}`, { cache: "no-store" });
      const json = (await res.json().catch(() => ({}))) as BrowseResponse;
      if (seq !== reqSeq.current) return;
      if (!res.ok || !json.ok) {
        setError(json.error ?? `HTTP ${res.status}`);
        setData(null);
        return;
      }
      setData(json);
    } catch (err) {
      if (seq !== reqSeq.current) return;
      setError(err instanceof Error ? err.message : String(err));
      setData(null);
    } finally {
      if (seq === reqSeq.current) setLoading(false);
    }
  }, [collection, appliedQuery, domain, l2, offset]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (!selectedId) return;
    let cancelled = false;
    const key = `${collection}:${selectedId}`;
    const params = new URLSearchParams({ collection, id: selectedId });
    fetch(`/api/knowledge/distilled?${params.toString()}`, { cache: "no-store" })
      .then((r) => r.json().catch(() => ({})) as Promise<BrowseResponse>)
      .then((json) => {
        if (cancelled) return;
        if (!json.ok) {
          onToast?.(json.error ?? (isZh ? "加载详情失败" : "Failed to load detail"));
          setDetailState({ key, record: null });
          return;
        }
        setDetailState({ key, record: (json.record as Record<string, unknown> | null | undefined) ?? null });
      })
      .catch(() => {
        if (!cancelled) setDetailState({ key, record: null });
      });
    return () => {
      cancelled = true;
    };
  }, [selectedId, collection, isZh, onToast]);

  const detailKey = selectedId ? `${collection}:${selectedId}` : null;
  const detailReady = detailKey !== null && detailState?.key === detailKey;
  const detailLoading = detailKey !== null && !detailReady;
  const detail = detailReady ? detailState.record : null;

  const items = data?.items ?? [];
  const total = data?.total ?? 0;
  const domains = data?.facets?.domains ?? {};
  const l2Facets = useMemo(
    () => Object.entries(data?.facets?.l2 ?? {}).sort((a, b) => b[1] - a[1]),
    [data?.facets?.l2],
  );
  const page = Math.floor(offset / PAGE_SIZE) + 1;
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));

  const resetFilters = (next: Partial<{ c: Collection; q: string; d: string; l: string }> = {}) => {
    if (next.c !== undefined) setCollection(next.c);
    if (next.q !== undefined) {
      setQuery(next.q);
      setAppliedQuery(next.q);
    }
    if (next.d !== undefined) setDomain(next.d);
    if (next.l !== undefined) setL2(next.l);
    setOffset(0);
    setSelectedId(null);
  };

  const rec = detail;
  const anchor = (rec?.anchor_ic ?? null) as { ref?: string; value?: string; package?: string } | null;
  const bom = Array.isArray(rec?.bom_compact)
    ? (rec!.bom_compact as Array<{ ref?: string; value?: string; pkg?: string; dist_mm?: number }>)
    : [];
  const specs = (rec?.electrical_specs ?? null) as Record<string, string | undefined> | null;
  const placement = (rec?.placement_stats ?? null) as
    | { owned_passives?: number; same_layer_ratio?: number }
    | null;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="shrink-0 space-y-2 border-b border-line px-4 py-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex overflow-hidden rounded-lg border border-line">
            {(["submodules", "schemes"] as const).map((c) => (
              <button
                key={c}
                type="button"
                onClick={() => resetFilters({ c, d: "", l: "" })}
                className={cn(
                  "px-3 py-1.5 text-[11.5px] transition",
                  collection === c ? "bg-accent/15 text-accent" : "bg-panel text-fg-subtle hover:text-fg",
                )}
              >
                {c === "submodules" ? (isZh ? "子电路" : "Submodules") : isZh ? "设计方案" : "Schemes"}
                {data?.collectionTotal !== undefined && collection === c ? ` (${data.collectionTotal})` : ""}
              </button>
            ))}
          </div>
          <div className="relative min-w-[220px] flex-1">
            <Search size={13} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-fg-faint" />
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") resetFilters({ q: query.trim() });
              }}
              placeholder={isZh ? "搜索蒸馏包：LDO / 555 / Type-C / RS485 / 芯片型号..." : "Search distilled pack..."}
              className="w-full rounded-lg border border-line bg-panel py-1.5 pl-8 pr-3 text-[12px] text-fg outline-none focus:border-accent"
            />
          </div>
          <button
            type="button"
            disabled={loading}
            onClick={() => resetFilters({ q: query.trim() })}
            className="btn-press rounded-lg bg-primary px-3 py-1.5 text-[11.5px] font-medium text-primary-fg hover:bg-primary-hover disabled:opacity-50"
          >
            {loading ? <Loader2 size={12} className="animate-spin" /> : isZh ? "查询" : "Search"}
          </button>
          <button
            type="button"
            onClick={() => void load()}
            title={isZh ? "刷新" : "Refresh"}
            className="btn-press rounded-lg p-1.5 text-fg-subtle hover:bg-raised hover:text-fg"
          >
            <RefreshCw size={13} className={cn(loading && "animate-spin")} />
          </button>
        </div>
        <div className="flex flex-wrap items-center gap-1">
          <button
            type="button"
            onClick={() => resetFilters({ d: "", l: "" })}
            className={cn(
              "rounded-full border px-2 py-0.5 text-[11px] transition",
              domain === "" ? "border-accent/50 bg-accent/15 text-accent" : "border-line bg-panel/60 text-fg-subtle hover:text-fg",
            )}
          >
            {isZh ? "全部" : "All"}
          </button>
          {Object.entries(domains)
            .sort((a, b) => b[1] - a[1])
            .map(([d, n]) => (
              <button
                key={d}
                type="button"
                onClick={() => resetFilters({ d, l: "" })}
                className={cn(
                  "rounded-full border px-2 py-0.5 text-[11px] transition",
                  domain === d ? "border-accent/50 bg-accent/15 text-accent" : "border-line bg-panel/60 text-fg-subtle hover:text-fg",
                )}
              >
                {(isZh ? DOMAIN_ZH[d] : d) ?? d} {n}
              </button>
            ))}
          <select
            value={l2}
            onChange={(e) => resetFilters({ l: e.target.value })}
            className="ml-auto rounded-lg border border-line bg-panel px-2 py-1 text-[11px] text-fg outline-none focus:border-accent"
          >
            <option value="">{isZh ? "全部二级类别" : "All L2 categories"}</option>
            {l2Facets.map(([name, n]) => (
              <option key={name} value={name}>
                {name} ({n})
              </option>
            ))}
          </select>
        </div>
        <div className="text-[10.5px] text-fg-faint">
          {data?.available === false
            ? isZh
              ? "未找到蒸馏包（distilled-rag-pack.json）。请确认发行版 pi-home/subcircuits 下存在该文件。"
              : "Distilled pack not found."
            : isZh
              ? `只读 · 与 agent 检索（search_subcircuits / search_design_schemes）使用同一份包 · v${data?.packVersion ?? "-"} · 生成于 ${data?.generatedAt?.slice(0, 16).replace("T", " ") ?? "-"}`
              : `Read-only · same pack used by agent retrieval · v${data?.packVersion ?? "-"}`}
        </div>
      </div>

      <div className="grid min-h-0 flex-1 grid-cols-1 md:grid-cols-[380px_1fr]">
        <div className="flex min-h-0 flex-col border-r border-line">
          <div className="min-h-0 flex-1 overflow-y-auto p-2">
            {error ? (
              <div className="space-y-1 py-10 text-center text-[12px] text-red-400">
                <div>{isZh ? "加载失败" : "Load failed"}</div>
                <div className="px-3 text-[11px] text-fg-faint">{error}</div>
              </div>
            ) : loading && items.length === 0 ? (
              <div className="flex items-center justify-center gap-2 py-12 text-[12px] text-fg-subtle">
                <Loader2 size={14} className="animate-spin" />
                {isZh ? "正在加载蒸馏包..." : "Loading distilled pack..."}
              </div>
            ) : items.length === 0 ? (
              <div className="py-12 text-center text-[12px] text-fg-subtle">
                {isZh ? "没有匹配的条目" : "No matching entries"}
              </div>
            ) : (
              <div className="space-y-1">
                {items.map((it) => {
                  const active = it.id === selectedId;
                  return (
                    <button
                      key={it.id}
                      type="button"
                      onClick={() => setSelectedId(it.id)}
                      className={cn(
                        "w-full rounded-lg border px-2.5 py-2 text-left transition",
                        active ? "border-accent/55 bg-accent/12" : "border-transparent bg-panel/45 hover:border-line hover:bg-panel/80",
                      )}
                    >
                      <div className="flex items-start justify-between gap-1.5">
                        <span className="line-clamp-2 text-[12px] font-semibold text-fg">{it.title}</span>
                        <span className="shrink-0 rounded bg-raised px-1.5 py-0.5 text-[10px] text-fg-subtle">
                          {it.composite.toFixed(2)}
                        </span>
                      </div>
                      <div className="mt-0.5 flex flex-wrap items-center gap-x-2 text-[10.5px] text-fg-faint">
                        <span>{(isZh ? DOMAIN_ZH[it.domain] : it.domain) ?? it.domain}</span>
                        <span>{it.l2_category}</span>
                        {it.anchor_ic_value ? <span className="text-fg-subtle">{it.anchor_ic_value}</span> : null}
                      </div>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
          <div className="flex shrink-0 items-center justify-between border-t border-line px-3 py-1.5 text-[11px] text-fg-subtle">
            <span>
              {isZh ? `共 ${total} 条` : `${total} entries`}
            </span>
            <span className="flex items-center gap-1">
              <button
                type="button"
                disabled={offset === 0 || loading}
                onClick={() => setOffset(Math.max(0, offset - PAGE_SIZE))}
                className="rounded p-1 hover:bg-raised disabled:opacity-40"
              >
                <ChevronLeft size={13} />
              </button>
              {page} / {pages}
              <button
                type="button"
                disabled={page >= pages || loading}
                onClick={() => setOffset(offset + PAGE_SIZE)}
                className="rounded p-1 hover:bg-raised disabled:opacity-40"
              >
                <ChevronRight size={13} />
              </button>
            </span>
          </div>
        </div>

        <div className="min-h-0 overflow-y-auto p-4">
          {!selectedId ? (
            <div className="flex h-full items-center justify-center text-[12px] text-fg-subtle">
              {isZh ? "选择左侧条目查看详情" : "Select an entry to view details"}
            </div>
          ) : detailLoading ? (
            <div className="flex items-center justify-center gap-2 py-12 text-[12px] text-fg-subtle">
              <Loader2 size={14} className="animate-spin" />
            </div>
          ) : !rec ? (
            <div className="py-12 text-center text-[12px] text-fg-subtle">{isZh ? "条目不存在" : "Entry not found"}</div>
          ) : (
            <div className="space-y-4">
              <div>
                <div className="text-[14px] font-semibold text-fg">{asText(rec.title)}</div>
                <div className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5 text-[11px] text-fg-subtle">
                  <span>{asText(rec.l2_category)}</span>
                  <span>{asText(rec.fine_topology)}</span>
                  {anchor?.value ? (
                    <span>
                      {anchor.ref ?? "U"} {anchor.value}
                      {anchor.package ? ` · ${anchor.package}` : ""}
                    </span>
                  ) : null}
                </div>
                <div className="mt-1 break-all font-mono text-[10px] text-fg-faint">{asText(rec.id)}</div>
              </div>

              {asText(rec.summary_zh) ? (
                <Section title={isZh ? "摘要" : "Summary"}>
                  <p className="text-[12px] leading-relaxed text-fg-secondary">{asText(rec.summary_zh)}</p>
                </Section>
              ) : null}

              {asText(rec.core_ic_role) ? (
                <Section title={isZh ? "核心器件角色" : "Core IC role"}>
                  <p className="text-[12px] text-fg-secondary">{asText(rec.core_ic_role)}</p>
                </Section>
              ) : null}
              {asText(rec.power_rails_and_strategy) ? (
                <Section title={isZh ? "电源与拓扑" : "Power rails & strategy"}>
                  <p className="text-[12px] text-fg-secondary">{asText(rec.power_rails_and_strategy)}</p>
                </Section>
              ) : null}
              {asText(rec.key_peripheral_bom_pattern) ? (
                <Section title={isZh ? "关键外围 BOM 模式" : "Key peripheral BOM pattern"}>
                  <p className="text-[12px] text-fg-secondary">{asText(rec.key_peripheral_bom_pattern)}</p>
                </Section>
              ) : null}
              {asText(rec.protection_and_filtering) ? (
                <Section title={isZh ? "保护与滤波" : "Protection & filtering"}>
                  <p className="text-[12px] text-fg-secondary">{asText(rec.protection_and_filtering)}</p>
                </Section>
              ) : null}
              {asText(rec.applicable_scenarios) ? (
                <Section title={isZh ? "适用场景" : "Applicable scenarios"}>
                  <p className="text-[12px] text-fg-secondary">{asText(rec.applicable_scenarios)}</p>
                </Section>
              ) : null}

              {specs && Object.values(specs).some(Boolean) ? (
                <Section title={isZh ? "电气规格" : "Electrical specs"}>
                  <div className="grid grid-cols-2 gap-x-4 gap-y-0.5 text-[12px] text-fg-secondary">
                    {Object.entries(specs)
                      .filter(([, v]) => v)
                      .map(([k, v]) => (
                        <div key={k}>
                          <span className="text-fg-faint">{k}: </span>
                          {v}
                        </div>
                      ))}
                  </div>
                </Section>
              ) : null}

              {asStringList(rec.sch_drawing_rules).length > 0 ? (
                <Section title={isZh ? "原理图绘制规则" : "Schematic drawing rules"}>
                  <BulletList items={asStringList(rec.sch_drawing_rules)} />
                </Section>
              ) : null}
              {asStringList(rec.pcb_layout_rules).length > 0 ? (
                <Section title={isZh ? "PCB 布局规则" : "PCB layout rules"}>
                  <BulletList items={asStringList(rec.pcb_layout_rules)} />
                </Section>
              ) : null}
              {asText(rec.sch_to_pcb_mapping) ? (
                <Section title={isZh ? "原理图 → PCB 映射" : "SCH → PCB mapping"}>
                  <p className="text-[12px] text-fg-secondary">{asText(rec.sch_to_pcb_mapping)}</p>
                </Section>
              ) : null}
              {asStringList(rec.review_pitfalls).length > 0 ? (
                <Section title={isZh ? "审图避坑" : "Review pitfalls"}>
                  <BulletList items={asStringList(rec.review_pitfalls)} />
                </Section>
              ) : null}

              {bom.length > 0 ? (
                <Section title={isZh ? `关键 BOM（${bom.length}）` : `Key BOM (${bom.length})`}>
                  <div className="overflow-hidden rounded-lg border border-line">
                    <table className="w-full text-left text-[11.5px]">
                      <thead className="bg-raised text-fg-subtle">
                        <tr>
                          <th className="px-2 py-1">Ref</th>
                          <th className="px-2 py-1">{isZh ? "值" : "Value"}</th>
                          <th className="px-2 py-1">{isZh ? "封装" : "Pkg"}</th>
                          <th className="px-2 py-1">{isZh ? "距锚点 mm" : "Dist mm"}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {bom.slice(0, 60).map((b, i) => (
                          <tr key={i} className="border-t border-line text-fg-secondary">
                            <td className="px-2 py-1">{b.ref ?? ""}</td>
                            <td className="px-2 py-1">{b.value ?? ""}</td>
                            <td className="px-2 py-1">{b.pkg ?? ""}</td>
                            <td className="px-2 py-1">{typeof b.dist_mm === "number" ? b.dist_mm.toFixed(1) : ""}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </Section>
              ) : null}

              {placement ? (
                <Section title={isZh ? "布局统计" : "Placement stats"}>
                  <div className="text-[12px] text-fg-secondary">
                    {isZh ? "归属无源件" : "Owned passives"}: {placement.owned_passives ?? "-"} ·{" "}
                    {isZh ? "同层比例" : "Same-layer ratio"}: {placement.same_layer_ratio ?? "-"}
                  </div>
                </Section>
              ) : null}

              {asStringList(rec.key_nets).length > 0 ? (
                <Section title={isZh ? "关键网络" : "Key nets"}>
                  <div className="flex flex-wrap gap-1">
                    {asStringList(rec.key_nets).slice(0, 40).map((n) => (
                      <span key={n} className="rounded bg-raised px-1.5 py-0.5 font-mono text-[10.5px] text-fg-subtle">
                        {n}
                      </span>
                    ))}
                  </div>
                </Section>
              ) : null}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
