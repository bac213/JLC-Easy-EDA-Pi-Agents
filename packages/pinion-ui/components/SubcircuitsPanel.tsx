"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import {
  CheckCircle2,
  CircuitBoard,
  Loader2,
  RefreshCw,
  Save,
  Search,
  Sparkles,
  Trash2,
} from "lucide-react";
import { useI18n } from "./I18nProvider";
import { DistilledPackBrowser } from "./DistilledPackBrowser";
import { cn } from "@/lib/utils";

type ModuleDomain = "power" | "interface" | "mcu_min" | "analog" | "driver" | "sensor" | "other";
type ModuleTrustLevel = "candidate" | "community_verified" | "verified" | "board_proven";

interface SubcircuitModuleView {
  module_id: string;
  title: string;
  domain: ModuleDomain;
  summary: string;
  key_tradeoffs: string;
  input_rails: string[];
  output_rails: string[];
  interfaces: string[];
  core_lcsc_ids: string[];
  topology_hash: string;
  blueprint: {
    ports: Array<{ name: string; dir: string; spec?: string }>;
    components: Array<{
      ref: string;
      part?: string;
      value?: string;
      lcsc?: string;
      pkg?: string;
      is_core?: boolean;
      note?: string;
    }>;
    nets: Record<string, string[]>;
    design_notes?: string[];
  };
  trust_level: ModuleTrustLevel;
  source_type: string;
  source_url: string;
  use_count: number;
  updated_at: number;
}

const DOMAIN_PILLS: ReadonlyArray<{ id: "" | ModuleDomain; zh: string; en: string }> = [
  { id: "", zh: "全部域", en: "All" },
  { id: "power", zh: "电源 Power", en: "Power" },
  { id: "interface", zh: "接口 Interface", en: "Interface" },
  { id: "mcu_min", zh: "MCU 最小系统", en: "MCU Min" },
  { id: "analog", zh: "模拟 Analog", en: "Analog" },
  { id: "driver", zh: "驱动 Driver", en: "Driver" },
  { id: "sensor", zh: "传感器 Sensor", en: "Sensor" },
  { id: "other", zh: "其它", en: "Other" },
];

const TRUST_META: Record<ModuleTrustLevel, { zh: string; en: string; cls: string }> = {
  board_proven: { zh: "实测点亮", en: "Board Proven", cls: "bg-success/20 text-success" },
  verified: { zh: "审图验证", en: "Verified", cls: "bg-accent/15 text-accent" },
  community_verified: { zh: "社区/种子验证", en: "Community", cls: "bg-info/15 text-info" },
  candidate: { zh: "待验证", en: "Candidate", cls: "bg-warning/15 text-warning" },
};

const TRUST_ORDER: ReadonlyArray<ModuleTrustLevel> = [
  "board_proven",
  "verified",
  "community_verified",
  "candidate",
];

function HandCraftedModulesPanel({
  onCountChange,
  onToast,
}: {
  onCountChange?: (count: number) => void;
  onToast?: (msg: string) => void;
}) {
  const { locale } = useI18n();
  const isZh = locale === "zh-CN";

  const [modules, setModules] = useState<SubcircuitModuleView[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [domain, setDomain] = useState<"" | ModuleDomain>("");
  const [trustFilter, setTrustFilter] = useState<"" | ModuleTrustLevel>("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [seeding, setSeeding] = useState(false);

  // Editable draft for selected module
  const [draftTitle, setDraftTitle] = useState("");
  const [draftDomain, setDraftDomain] = useState<ModuleDomain>("power");
  const [draftSummary, setDraftSummary] = useState("");
  const [draftTradeoffs, setDraftTradeoffs] = useState("");

  const loadModules = useCallback(
    async (opts?: { q?: string; d?: "" | ModuleDomain }) => {
      setLoading(true);
      setError(null);
      const q = opts?.q !== undefined ? opts.q : query;
      const d = opts?.d !== undefined ? opts.d : domain;
      try {
        const params = new URLSearchParams();
        if (q.trim()) params.set("query", q.trim());
        if (d) params.set("domain", d);
        params.set("limit", "150");
        const res = await fetch(`/api/knowledge/modules?${params.toString()}`, { cache: "no-store" });
        const data = (await res.json().catch(() => ({}))) as {
          ok?: boolean;
          modules?: SubcircuitModuleView[];
          error?: string;
        };
        if (!res.ok || data.ok === false) {
          setError(data.error ?? (isZh ? "加载子电路模块失败" : "Failed to load modules"));
          return;
        }
        const list = Array.isArray(data.modules) ? data.modules : [];
        setModules(list);
        if (!q.trim() && !d) onCountChange?.(list.length);
        setSelectedId((cur) => (cur && list.some((m) => m.module_id === cur) ? cur : list[0]?.module_id ?? null));
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      } finally {
        setLoading(false);
      }
    },
    [domain, isZh, onCountChange, query],
  );

  useEffect(() => {
    void loadModules();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [domain]);

  const filtered = useMemo(() => {
    if (!trustFilter) return modules;
    return modules.filter((m) => m.trust_level === trustFilter);
  }, [modules, trustFilter]);

  const selected = useMemo(
    () => filtered.find((m) => m.module_id === selectedId) ?? filtered[0] ?? null,
    [filtered, selectedId],
  );

  useEffect(() => {
    if (!selected) return;
    setDraftTitle(selected.title);
    setDraftDomain(selected.domain);
    setDraftSummary(selected.summary);
    setDraftTradeoffs(selected.key_tradeoffs);
  }, [selected]);

  const patchModule = async (
    moduleId: string,
    payload: Record<string, unknown>,
    successMsg: string,
  ) => {
    setSaving(true);
    try {
      const res = await fetch(`/api/knowledge/modules/${encodeURIComponent(moduleId)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        module?: SubcircuitModuleView;
        error?: string;
      };
      if (!res.ok || !data.ok || !data.module) {
        onToast?.(data.error ?? (isZh ? "保存失败" : "Save failed"));
        return;
      }
      setModules((prev) => prev.map((m) => (m.module_id === moduleId ? data.module! : m)));
      onToast?.(successMsg);
    } catch (e) {
      onToast?.(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (mod: SubcircuitModuleView) => {
    setSaving(true);
    try {
      const res = await fetch(`/api/knowledge/modules/${encodeURIComponent(mod.module_id)}`, {
        method: "DELETE",
      });
      const data = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string };
      if (!res.ok || !data.ok) {
        onToast?.(data.error ?? (isZh ? "删除失败" : "Delete failed"));
        return;
      }
      const next = modules.filter((m) => m.module_id !== mod.module_id);
      setModules(next);
      onCountChange?.(next.length);
      setSelectedId(next[0]?.module_id ?? null);
      onToast?.(isZh ? `已删除模块「${mod.title}」` : `Deleted module ${mod.title}`);
    } finally {
      setSaving(false);
    }
  };

  const handleRestoreSeeds = async () => {
    setSeeding(true);
    try {
      const res = await fetch("/api/knowledge/modules", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "seed" }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        seeded?: number;
        skipped?: number;
        error?: string;
      };
      if (!res.ok || !data.ok) {
        onToast?.(data.error ?? (isZh ? "补齐种子模块失败" : "Failed to seed modules"));
        return;
      }
      onToast?.(
        isZh
          ? `已补齐 ${data.seeded ?? 0} 个默认经典模块（跳过已有 ${data.skipped ?? 0} 个）`
          : `Seeded ${data.seeded ?? 0} modules (${data.skipped ?? 0} existing)`,
      );
      await loadModules({ q: "", d: "" });
    } finally {
      setSeeding(false);
    }
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* FILTER BAR */}
      <div className="shrink-0 space-y-2 border-b border-line px-4 py-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative min-w-[220px] flex-1">
            <Search size={13} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-fg-faint" />
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") void loadModules();
              }}
              placeholder={isZh ? "搜索模块标题、芯片型号、电源轨或接口（如 LDO / Type-C / RS485）..." : "Search modules..."}
              className="w-full rounded-lg border border-line bg-panel py-1.5 pl-8 pr-3 text-[12px] text-fg outline-none focus:border-accent"
            />
          </div>
          <button
            type="button"
            disabled={loading}
            onClick={() => void loadModules()}
            className="btn-press rounded-lg bg-primary px-3 py-1.5 text-[11.5px] font-medium text-primary-fg hover:bg-primary-hover disabled:opacity-50"
          >
            {loading ? <Loader2 size={12} className="animate-spin" /> : isZh ? "查询" : "Search"}
          </button>
          <button
            type="button"
            disabled={seeding}
            onClick={() => void handleRestoreSeeds()}
            className="btn-press flex items-center gap-1 rounded-lg border border-line-strong/80 bg-panel px-2.5 py-1.5 text-[11.5px] text-fg-secondary hover:bg-raised hover:text-fg disabled:opacity-50"
          >
            {seeding ? <Loader2 size={12} className="animate-spin" /> : <Sparkles size={12} />}
            {isZh ? "补齐经典种子模块" : "Restore seeds"}
          </button>
          <button
            type="button"
            onClick={() => void loadModules()}
            title={isZh ? "刷新" : "Refresh"}
            className="btn-press rounded-lg p-1.5 text-fg-subtle hover:bg-raised hover:text-fg"
          >
            <RefreshCw size={13} className={cn(loading && "animate-spin")} />
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-1">
          {DOMAIN_PILLS.map((p) => (
            <button
              key={p.id || "all"}
              type="button"
              onClick={() => setDomain(p.id)}
              className={cn(
                "rounded-full border px-2 py-0.5 text-[11px] transition",
                domain === p.id
                  ? "border-accent/50 bg-accent/15 text-accent"
                  : "border-line bg-panel/60 text-fg-subtle hover:text-fg",
              )}
            >
              {isZh ? p.zh : p.en}
            </button>
          ))}
          <span className="mx-1 text-fg-faint">|</span>
          <button
            type="button"
            onClick={() => setTrustFilter("")}
            className={cn(
              "rounded-full border px-2 py-0.5 text-[11px] transition",
              trustFilter === ""
                ? "border-info/50 bg-info/15 text-info"
                : "border-line bg-panel/60 text-fg-subtle hover:text-fg",
            )}
          >
            {isZh ? "全部等级" : "All trust"}
          </button>
          {TRUST_ORDER.map((t) => (
            <button
              key={t}
              type="button"
              onClick={() => setTrustFilter(t)}
              className={cn(
                "rounded-full border px-2 py-0.5 text-[11px] transition",
                trustFilter === t
                  ? "border-accent/50 bg-accent/15 text-accent"
                  : "border-line bg-panel/60 text-fg-subtle hover:text-fg",
              )}
            >
              {isZh ? TRUST_META[t].zh : TRUST_META[t].en}
            </button>
          ))}
          <span className="ml-auto font-mono text-[10.5px] text-fg-faint">
            {isZh ? `共 ${filtered.length} 个模块` : `${filtered.length} modules`}
          </span>
        </div>
      </div>

      {error && (
        <div className="shrink-0 border-b border-line bg-danger/10 px-4 py-1.5 text-[11.5px] text-danger">
          {error}
        </div>
      )}

      {/* SPLIT LIST & DETAIL */}
      <div className="grid min-h-0 flex-1 grid-cols-1 md:grid-cols-[360px_1fr]">
        <div className="min-h-0 overflow-y-auto border-r border-line p-2">
          {loading && filtered.length === 0 ? (
            <div className="flex items-center justify-center gap-2 py-12 text-[12px] text-fg-subtle">
              <Loader2 size={14} className="animate-spin" />
              {isZh ? "正在加载子电路模块库..." : "Loading modules..."}
            </div>
          ) : filtered.length === 0 ? (
            <div className="space-y-2 py-12 text-center text-[12px] text-fg-subtle">
              <div>{isZh ? "暂无匹配的子电路模块" : "No matching subcircuit modules"}</div>
              <div className="text-[11px] text-fg-faint">
                {isZh
                  ? "审图通过（verdict=pass）时会自动收割模块，也可点击上方「补齐经典种子模块」"
                  : "Modules auto-harvest on audit pass or via Restore seeds"}
              </div>
            </div>
          ) : (
            <div className="space-y-1">
              {filtered.map((m) => {
                const active = m.module_id === selected?.module_id;
                const badge = TRUST_META[m.trust_level] ?? TRUST_META.candidate;
                return (
                  <button
                    key={m.module_id}
                    type="button"
                    onClick={() => setSelectedId(m.module_id)}
                    className={cn(
                      "w-full rounded-lg border px-2.5 py-2 text-left transition",
                      active
                        ? "border-accent/55 bg-accent/12"
                        : "border-transparent bg-panel/45 hover:border-line hover:bg-panel/80",
                    )}
                  >
                    <div className="flex items-start justify-between gap-1.5">
                      <span className="line-clamp-2 text-[12px] font-semibold text-fg">{m.title}</span>
                      <span className={cn("shrink-0 rounded px-1.5 py-0.5 text-[10px]", badge.cls)}>
                        {isZh ? badge.zh : badge.en}
                      </span>
                    </div>
                    <div className="mt-1 flex flex-wrap items-center gap-1 text-[10.5px] text-fg-subtle">
                      <span className="rounded bg-raised px-1 font-mono">{m.domain}</span>
                      {m.input_rails.slice(0, 2).map((r) => (
                        <span key={`in-${r}`} className="rounded bg-panel px-1 font-mono text-fg-faint">
                          IN:{r}
                        </span>
                      ))}
                      {m.output_rails.slice(0, 2).map((r) => (
                        <span key={`out-${r}`} className="rounded bg-panel px-1 font-mono text-info">
                          OUT:{r}
                        </span>
                      ))}
                      <span className="ml-auto font-mono text-fg-faint">
                        {m.blueprint.components.length} {isZh ? "件" : "parts"} · ×{m.use_count}
                      </span>
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </div>

        <div className="min-h-0 overflow-y-auto p-4">
          {!selected ? (
            <div className="flex h-full items-center justify-center text-[12px] text-fg-subtle">
              {isZh ? "在左侧选择一个子电路模块查看模板蓝图、适用边界并管理验证状态" : "Select a module to inspect"}
            </div>
          ) : (
            <div className="space-y-4">
              {/* HEADER + BOARD_PROVEN ACTION */}
              <div className="flex flex-wrap items-start justify-between gap-2 border-b border-line pb-3">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <CircuitBoard size={15} className="shrink-0 text-accent" />
                    <span className="text-[14px] font-semibold text-fg">{selected.title}</span>
                    <span className={cn("rounded px-1.5 py-0.5 text-[10.5px]", TRUST_META[selected.trust_level].cls)}>
                      {isZh ? TRUST_META[selected.trust_level].zh : TRUST_META[selected.trust_level].en}
                    </span>
                  </div>
                  <div className="mt-1 flex flex-wrap items-center gap-2 font-mono text-[10.5px] text-fg-faint">
                    <span>ID: {selected.module_id}</span>
                    <span>· hash: {selected.topology_hash}</span>
                    <span>· {isZh ? `复用 ${selected.use_count} 次` : `${selected.use_count} uses`}</span>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-1.5">
                  {selected.trust_level !== "board_proven" && (
                    <button
                      type="button"
                      disabled={saving}
                      onClick={() =>
                        void patchModule(
                          selected.module_id,
                          { trust_level: "board_proven" },
                          isZh ? "已标记为「实测打板点亮 (board_proven)」！" : "Promoted to board_proven",
                        )
                      }
                      className="btn-press flex items-center gap-1 rounded-lg bg-success/20 px-2.5 py-1 text-[11.5px] font-medium text-success transition hover:bg-success/30 disabled:opacity-50"
                    >
                      <CheckCircle2 size={12} />
                      {isZh ? "实测打板点亮" : "Mark Board Proven"}
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={saving}
                    onClick={() => void handleDelete(selected)}
                    className="btn-press flex items-center gap-1 rounded-lg border border-danger/35 bg-danger/10 px-2 py-1 text-[11px] text-danger transition hover:bg-danger/20 disabled:opacity-50"
                  >
                    <Trash2 size={11} />
                    {isZh ? "删除" : "Delete"}
                  </button>
                </div>
              </div>

              {/* TRUST LEVEL QUICK SWITCHER */}
              <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                <span className="text-fg-subtle">{isZh ? "信任等级：" : "Trust:"}</span>
                {TRUST_ORDER.map((lvl) => (
                  <button
                    key={lvl}
                    type="button"
                    disabled={saving}
                    onClick={() =>
                      void patchModule(
                        selected.module_id,
                        { trust_level: lvl },
                        isZh ? `已更新信任等级为「${TRUST_META[lvl].zh}」` : `Updated trust to ${lvl}`,
                      )
                    }
                    className={cn(
                      "rounded-full border px-2 py-0.5 text-[10.5px] transition",
                      selected.trust_level === lvl
                        ? "border-accent/55 bg-accent/15 text-accent"
                        : "border-line bg-panel text-fg-subtle hover:text-fg",
                    )}
                  >
                    {isZh ? TRUST_META[lvl].zh : TRUST_META[lvl].en}
                  </button>
                ))}
              </div>

              {/* METADATA EDITOR */}
              <div className="space-y-2.5 rounded-xl border border-line bg-panel/45 p-3">
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-[1fr_auto]">
                  <label className="space-y-1">
                    <span className="text-[11px] text-fg-subtle">{isZh ? "模块标题" : "Title"}</span>
                    <input
                      type="text"
                      value={draftTitle}
                      onChange={(e) => setDraftTitle(e.target.value)}
                      className="w-full rounded-lg border border-line bg-panel px-2.5 py-1.5 text-[12px] text-fg outline-none focus:border-accent"
                    />
                  </label>
                  <div className="space-y-1">
                    <span className="block text-[11px] text-fg-subtle">{isZh ? "功能域" : "Domain"}</span>
                    <div className="flex flex-wrap gap-1">
                      {DOMAIN_PILLS.filter((d) => d.id !== "").map((d) => (
                        <button
                          key={d.id}
                          type="button"
                          onClick={() => setDraftDomain(d.id as ModuleDomain)}
                          className={cn(
                            "rounded border px-1.5 py-1 text-[10.5px]",
                            draftDomain === d.id
                              ? "border-accent/55 bg-accent/15 text-accent"
                              : "border-line bg-panel text-fg-subtle hover:text-fg",
                          )}
                        >
                          {d.id}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>
                <label className="block space-y-1">
                  <span className="text-[11px] text-fg-subtle">{isZh ? "功能简介（用于语义召回）" : "Summary"}</span>
                  <textarea
                    rows={2}
                    value={draftSummary}
                    onChange={(e) => setDraftSummary(e.target.value)}
                    className="w-full rounded-lg border border-line bg-panel px-2.5 py-1.5 text-[11.5px] text-fg outline-none focus:border-accent"
                  />
                </label>
                <label className="block space-y-1">
                  <span className="text-[11px] text-fg-subtle">
                    {isZh ? "适用边界与取舍（key_tradeoffs）" : "Key tradeoffs"}
                  </span>
                  <textarea
                    rows={3}
                    value={draftTradeoffs}
                    onChange={(e) => setDraftTradeoffs(e.target.value)}
                    className="w-full rounded-lg border border-line bg-panel px-2.5 py-1.5 text-[11.5px] text-fg outline-none focus:border-accent"
                  />
                </label>
                <div className="flex justify-end">
                  <button
                    type="button"
                    disabled={saving}
                    onClick={() =>
                      void patchModule(
                        selected.module_id,
                        {
                          title: draftTitle,
                          domain: draftDomain,
                          summary: draftSummary,
                          key_tradeoffs: draftTradeoffs,
                        },
                        isZh ? "已保存模块说明并触发后台重算向量" : "Saved module metadata",
                      )
                    }
                    className="btn-press flex items-center gap-1 rounded-lg bg-primary px-3 py-1 text-[11.5px] font-medium text-primary-fg hover:bg-primary-hover disabled:opacity-50"
                  >
                    {saving ? <Loader2 size={12} className="animate-spin" /> : <Save size={12} />}
                    {isZh ? "保存修改" : "Save"}
                  </button>
                </div>
              </div>

              {/* PORTS & RAILS */}
              {selected.blueprint.ports.length > 0 && (
                <div>
                  <div className="mb-1.5 text-[12px] font-semibold text-fg">
                    {isZh ? "对外电气端口" : "Ports"}
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {selected.blueprint.ports.map((p, i) => (
                      <span
                        key={`${p.name}-${i}`}
                        className="rounded-lg border border-line bg-panel/60 px-2 py-1 font-mono text-[11px] text-fg"
                      >
                        <span className="text-accent">{p.name}</span>
                        <span className="ml-1 text-fg-faint">({p.dir})</span>
                        {p.spec && <span className="ml-1 text-fg-subtle">· {p.spec}</span>}
                      </span>
                    ))}
                  </div>
                </div>
              )}

              {/* TEMPLATE COMPONENTS TABLE */}
              <div>
                <div className="mb-1.5 text-[12px] font-semibold text-fg">
                  {isZh
                    ? `模板 BOM 器件（${selected.blueprint.components.length} 件，实例化时自动重编号并验实时库存）`
                    : `Template BOM (${selected.blueprint.components.length})`}
                </div>
                <div className="space-y-1">
                  {selected.blueprint.components.map((c, idx) => (
                    <div
                      key={`${c.ref}-${idx}`}
                      className="rounded-lg border border-line bg-panel/55 px-2.5 py-1.5 text-[11px]"
                    >
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-mono font-semibold text-accent">{c.ref}</span>
                        <span className="font-mono text-fg">{c.part || c.value || "—"}</span>
                        {c.lcsc && (
                          <span className="rounded bg-raised px-1.5 py-0.2 font-mono text-[10.5px] text-info">
                            {c.lcsc}
                          </span>
                        )}
                        {c.pkg && <span className="font-mono text-fg-subtle">{c.pkg}</span>}
                        {c.is_core && (
                          <span className="rounded bg-accent/15 px-1 text-[10px] text-accent">
                            {isZh ? "核心料" : "Core"}
                          </span>
                        )}
                      </div>
                      {c.note && <div className="mt-0.5 text-[10.5px] text-fg-subtle">{c.note}</div>}
                    </div>
                  ))}
                </div>
              </div>

              {/* DESIGN NOTES */}
              {selected.blueprint.design_notes && selected.blueprint.design_notes.length > 0 && (
                <div>
                  <div className="mb-1.5 text-[12px] font-semibold text-fg">
                    {isZh ? "设计注意事项" : "Design Notes"}
                  </div>
                  <ul className="list-disc space-y-1 pl-4 text-[11.5px] text-fg-secondary">
                    {selected.blueprint.design_notes.map((n, i) => (
                      <li key={i}>{n}</li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

/**
 * 子电路面板：「模块库」（手工 / 种子 / 审图收割，可编辑信任等级）与「蒸馏包」（GPT 精标蒸馏的只读设计方案 + 子电路）。
 * 蒸馏包与 agent 检索（search_subcircuits / search_design_schemes）使用同一份包。
 */
export function SubcircuitsPanel({
  onCountChange,
  onToast,
}: {
  onCountChange?: (count: number) => void;
  onToast?: (msg: string) => void;
}) {
  const { locale } = useI18n();
  const isZh = locale === "zh-CN";
  const [view, setView] = useState<"modules" | "distilled">("modules");

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="shrink-0 border-b border-line px-4 pt-2">
        <div className="inline-flex gap-1">
          {(
            [
              { id: "modules", zh: "模块库（可编辑）", en: "Modules (editable)" },
              { id: "distilled", zh: "蒸馏包（只读）", en: "Distilled pack (read-only)" },
            ] as const
          ).map((t) => (
            <button
              key={t.id}
              type="button"
              onClick={() => setView(t.id)}
              className={cn(
                "rounded-t-lg border-b-2 px-3 py-1.5 text-[12px] transition",
                view === t.id
                  ? "border-accent font-medium text-accent"
                  : "border-transparent text-fg-subtle hover:text-fg",
              )}
            >
              {isZh ? t.zh : t.en}
            </button>
          ))}
        </div>
      </div>
      {view === "modules" ? (
        <HandCraftedModulesPanel onCountChange={onCountChange} onToast={onToast} />
      ) : (
        <DistilledPackBrowser onToast={onToast} />
      )}
    </div>
  );
}