"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  BookOpen,
  Loader2,
  Pin,
  Plus,
  RefreshCw,
  Save,
  Search,
  ShieldAlert,
  Trash2,
} from "lucide-react";
import { useI18n } from "./I18nProvider";
import { cn } from "@/lib/utils";

type LessonKind = "pitfall" | "guideline";
type LessonStage = "orchestrator" | "selection" | "script" | "validate" | "audit";
type LessonSeverity = "caution" | "blocker";
type LessonTrustLevel = "candidate" | "verified" | "board_proven";

interface DesignLessonView {
  lesson_id: string;
  kind: LessonKind;
  title: string;
  stages: LessonStage[];
  severity: LessonSeverity;
  pinned: boolean;
  tags: string[];
  lcsc_ids: string[];
  mpn_patterns: string[];
  catalog_codes: string[];
  net_patterns: string[];
  scenario: string;
  pitfall: string;
  remedy: string;
  body: string;
  trust_level: LessonTrustLevel;
  stale: boolean;
  injected_count: number;
  adopted_count: number;
  file_path: string;
  updated_at: number;
}

const STAGE_OPTIONS: ReadonlyArray<{ id: LessonStage; zh: string; en: string }> = [
  { id: "orchestrator", zh: "编排", en: "Orchestrator" },
  { id: "selection", zh: "选型", en: "Selection" },
  { id: "script", zh: "绘图", en: "Script" },
  { id: "validate", zh: "校验", en: "Validate" },
  { id: "audit", zh: "审图", en: "Audit" },
];

const TRUST_META: Record<LessonTrustLevel, { zh: string; en: string; cls: string }> = {
  board_proven: { zh: "实测点亮", en: "Board Proven", cls: "bg-success/20 text-success" },
  verified: { zh: "已验证", en: "Verified", cls: "bg-accent/15 text-accent" },
  candidate: { zh: "待验证", en: "Candidate", cls: "bg-warning/15 text-warning" },
};

function parseCsvList(raw: string): string[] {
  return Array.from(
    new Set(
      raw
        .split(/[,，\n]+/)
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  );
}

export function DesignLessonsPanel({
  onCountChange,
  onToast,
}: {
  onCountChange?: (count: number) => void;
  onToast?: (msg: string) => void;
}) {
  const { locale } = useI18n();
  const isZh = locale === "zh-CN";

  const [lessons, setLessons] = useState<DesignLessonView[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [kindFilter, setKindFilter] = useState<"" | LessonKind>("");
  const [stageFilter, setStageFilter] = useState<"" | LessonStage>("");
  const [includeStale, setIncludeStale] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [saving, setSaving] = useState(false);

  // Draft state (shared by editor & creator)
  const [draftKind, setDraftKind] = useState<LessonKind>("pitfall");
  const [draftTitle, setDraftTitle] = useState("");
  const [draftStages, setDraftStages] = useState<LessonStage[]>(["selection", "validate", "audit"]);
  const [draftSeverity, setDraftSeverity] = useState<LessonSeverity>("caution");
  const [draftTrust, setDraftTrust] = useState<LessonTrustLevel>("verified");
  const [draftPinned, setDraftPinned] = useState(false);
  const [draftTags, setDraftTags] = useState("");
  const [draftMpn, setDraftMpn] = useState("");
  const [draftLcsc, setDraftLcsc] = useState("");
  const [draftCatalog, setDraftCatalog] = useState("");
  const [draftNets, setDraftNets] = useState("");
  const [draftScenario, setDraftScenario] = useState("");
  const [draftPitfall, setDraftPitfall] = useState("");
  const [draftRemedy, setDraftRemedy] = useState("");
  const [draftBody, setDraftBody] = useState("");

  const loadLessons = useCallback(
    async (opts?: { q?: string; k?: "" | LessonKind; s?: "" | LessonStage; stale?: boolean }) => {
      setLoading(true);
      setError(null);
      const q = opts?.q !== undefined ? opts.q : query;
      const k = opts?.k !== undefined ? opts.k : kindFilter;
      const s = opts?.s !== undefined ? opts.s : stageFilter;
      const stale = opts?.stale !== undefined ? opts.stale : includeStale;
      try {
        const params = new URLSearchParams();
        if (q.trim()) params.set("query", q.trim());
        if (k) params.set("kind", k);
        if (s) params.set("stage", s);
        if (stale) params.set("include_stale", "1");
        const res = await fetch(`/api/knowledge/lessons?${params.toString()}`, { cache: "no-store" });
        const data = (await res.json().catch(() => ({}))) as {
          ok?: boolean;
          lessons?: DesignLessonView[];
          error?: string;
        };
        if (!res.ok || data.ok === false) {
          setError(data.error ?? (isZh ? "加载经验与规范库失败" : "Failed to load lessons"));
          return;
        }
        const list = Array.isArray(data.lessons) ? data.lessons : [];
        setLessons(list);
        if (!q.trim() && !k && !s && !stale) onCountChange?.(list.length);
        setSelectedId((cur) => (cur && list.some((l) => l.lesson_id === cur) ? cur : list[0]?.lesson_id ?? null));
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      } finally {
        setLoading(false);
      }
    },
    [includeStale, isZh, kindFilter, onCountChange, query, stageFilter],
  );

  useEffect(() => {
    void loadLessons();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [kindFilter, stageFilter, includeStale]);

  const selected = useMemo(
    () => lessons.find((l) => l.lesson_id === selectedId) ?? lessons[0] ?? null,
    [lessons, selectedId],
  );

  const loadDraftFromLesson = (l: DesignLessonView) => {
    setDraftKind(l.kind);
    setDraftTitle(l.title);
    setDraftStages(l.stages);
    setDraftSeverity(l.severity);
    setDraftTrust(l.trust_level);
    setDraftPinned(l.pinned);
    setDraftTags(l.tags.join(", "));
    setDraftMpn(l.mpn_patterns.join(", "));
    setDraftLcsc(l.lcsc_ids.join(", "));
    setDraftCatalog(l.catalog_codes.join(", "));
    setDraftNets(l.net_patterns.join(", "));
    setDraftScenario(l.scenario);
    setDraftPitfall(l.pitfall);
    setDraftRemedy(l.remedy);
    setDraftBody(l.body);
  };

  useEffect(() => {
    if (!creating && selected) {
      loadDraftFromLesson(selected);
    }
  }, [creating, selected]);

  const startCreate = (kind: LessonKind) => {
    setCreating(true);
    setDraftKind(kind);
    setDraftTitle("");
    setDraftStages(kind === "guideline" ? ["orchestrator", "selection", "script", "audit"] : ["selection", "validate", "audit"]);
    setDraftSeverity("caution");
    setDraftTrust("verified");
    setDraftPinned(kind === "guideline");
    setDraftTags("");
    setDraftMpn("");
    setDraftLcsc("");
    setDraftCatalog("");
    setDraftNets("");
    setDraftScenario("");
    setDraftPitfall("");
    setDraftRemedy("");
    setDraftBody("");
  };

  const toggleStage = (st: LessonStage) => {
    setDraftStages((prev) =>
      prev.includes(st) ? (prev.length > 1 ? prev.filter((x) => x !== st) : prev) : [...prev, st],
    );
  };

  const handleSave = async () => {
    if (!draftTitle.trim()) {
      onToast?.(isZh ? "请填写卡片标题" : "Title is required");
      return;
    }
    if (draftKind === "pitfall" && (!draftPitfall.trim() || !draftRemedy.trim())) {
      onToast?.(isZh ? "避坑卡必须填写「坑点与根因」和「正确做法」" : "Pitfall and remedy are required");
      return;
    }
    if (draftKind === "guideline" && !draftBody.trim()) {
      onToast?.(isZh ? "规范卡必须填写 Markdown 正文" : "Guideline body is required");
      return;
    }

    setSaving(true);
    try {
      const payload = {
        kind: draftKind,
        title: draftTitle.trim(),
        stages: draftStages,
        severity: draftSeverity,
        trust_level: draftTrust,
        pinned: draftPinned,
        tags: parseCsvList(draftTags),
        lcsc_ids: parseCsvList(draftLcsc),
        mpn_patterns: parseCsvList(draftMpn),
        catalog_codes: parseCsvList(draftCatalog),
        net_patterns: parseCsvList(draftNets),
        scenario: draftScenario.trim(),
        pitfall: draftPitfall.trim(),
        remedy: draftRemedy.trim(),
        body: draftBody.trim(),
      };

      if (creating || !selected) {
        const res = await fetch("/api/knowledge/lessons", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "record", ...payload }),
        });
        const data = (await res.json().catch(() => ({}))) as {
          ok?: boolean;
          lesson?: DesignLessonView;
          error?: string;
        };
        if (!res.ok || !data.ok || !data.lesson) {
          onToast?.(data.error ?? (isZh ? "创建失败" : "Create failed"));
          return;
        }
        setCreating(false);
        setSelectedId(data.lesson.lesson_id);
        onToast?.(isZh ? `已新增卡片并同步落盘 .md：${data.lesson.lesson_id}` : `Created ${data.lesson.lesson_id}`);
        await loadLessons();
      } else {
        const res = await fetch(`/api/knowledge/lessons/${encodeURIComponent(selected.lesson_id)}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });
        const data = (await res.json().catch(() => ({}))) as {
          ok?: boolean;
          lesson?: DesignLessonView;
          error?: string;
        };
        if (!res.ok || !data.ok || !data.lesson) {
          onToast?.(data.error ?? (isZh ? "保存失败" : "Save failed"));
          return;
        }
        setLessons((prev) => prev.map((l) => (l.lesson_id === selected.lesson_id ? data.lesson! : l)));
        onToast?.(isZh ? "已保存修改并回写 lessons/*.md + 后台更新向量" : "Saved lesson");
      }
    } catch (e) {
      onToast?.(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  const quickPatch = async (lesson: DesignLessonView, patch: Record<string, unknown>, msg: string) => {
    setSaving(true);
    try {
      const res = await fetch(`/api/knowledge/lessons/${encodeURIComponent(lesson.lesson_id)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(patch),
      });
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        lesson?: DesignLessonView;
        error?: string;
      };
      if (!res.ok || !data.ok || !data.lesson) {
        onToast?.(data.error ?? (isZh ? "操作失败" : "Action failed"));
        return;
      }
      setLessons((prev) => prev.map((l) => (l.lesson_id === lesson.lesson_id ? data.lesson! : l)));
      onToast?.(msg);
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (lesson: DesignLessonView) => {
    setSaving(true);
    try {
      const res = await fetch(`/api/knowledge/lessons/${encodeURIComponent(lesson.lesson_id)}`, {
        method: "DELETE",
      });
      const data = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string };
      if (!res.ok || !data.ok) {
        onToast?.(data.error ?? (isZh ? "删除失败" : "Delete failed"));
        return;
      }
      const next = lessons.filter((l) => l.lesson_id !== lesson.lesson_id);
      setLessons(next);
      onCountChange?.(next.length);
      setSelectedId(next[0]?.lesson_id ?? null);
      onToast?.(isZh ? `已删除卡片「${lesson.title}」` : `Deleted ${lesson.lesson_id}`);
    } finally {
      setSaving(false);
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
                if (e.key === "Enter") void loadLessons();
              }}
              placeholder={isZh ? "搜索避坑经验、规范条款、型号前缀或网名（如 CC1 / AMS1117 / I2C / 晶振）..." : "Search lessons..."}
              className="w-full rounded-lg border border-line bg-panel py-1.5 pl-8 pr-3 text-[12px] text-fg outline-none focus:border-accent"
            />
          </div>
          <label className="flex cursor-pointer items-center gap-1.5 text-[11px] text-fg-subtle">
            <input
              type="checkbox"
              checked={includeStale}
              onChange={(e) => setIncludeStale(e.target.checked)}
              className="rounded border-line-strong"
            />
            {isZh ? "含已降权(stale)" : "Include stale"}
          </label>
          <button
            type="button"
            disabled={loading}
            onClick={() => void loadLessons()}
            className="btn-press rounded-lg bg-primary px-3 py-1.5 text-[11.5px] font-medium text-primary-fg hover:bg-primary-hover disabled:opacity-50"
          >
            {loading ? <Loader2 size={12} className="animate-spin" /> : isZh ? "查询" : "Search"}
          </button>
          <button
            type="button"
            onClick={() => startCreate("pitfall")}
            className="btn-press flex items-center gap-1 rounded-lg border border-warning/40 bg-warning/10 px-2.5 py-1.5 text-[11.5px] font-medium text-warning hover:bg-warning/20"
          >
            <Plus size={12} />
            {isZh ? "新增避坑卡" : "New Pitfall"}
          </button>
          <button
            type="button"
            onClick={() => startCreate("guideline")}
            className="btn-press flex items-center gap-1 rounded-lg border border-info/40 bg-info/10 px-2.5 py-1.5 text-[11.5px] font-medium text-info hover:bg-info/20"
          >
            <Plus size={12} />
            {isZh ? "新增规范卡" : "New Guideline"}
          </button>
          <button
            type="button"
            onClick={() => void loadLessons()}
            title={isZh ? "刷新" : "Refresh"}
            className="btn-press rounded-lg p-1.5 text-fg-subtle hover:bg-raised hover:text-fg"
          >
            <RefreshCw size={13} className={cn(loading && "animate-spin")} />
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-1">
          {[
            { id: "" as const, zh: "全部类型", en: "All kinds" },
            { id: "pitfall" as const, zh: "避坑卡 Pitfall", en: "Pitfall" },
            { id: "guideline" as const, zh: "规范卡 Guideline", en: "Guideline" },
          ].map((k) => (
            <button
              key={k.id || "all"}
              type="button"
              onClick={() => setKindFilter(k.id)}
              className={cn(
                "rounded-full border px-2 py-0.5 text-[11px] transition",
                kindFilter === k.id
                  ? "border-accent/50 bg-accent/15 text-accent"
                  : "border-line bg-panel/60 text-fg-subtle hover:text-fg",
              )}
            >
              {isZh ? k.zh : k.en}
            </button>
          ))}
          <span className="mx-1 text-fg-faint">|</span>
          <button
            type="button"
            onClick={() => setStageFilter("")}
            className={cn(
              "rounded-full border px-2 py-0.5 text-[11px] transition",
              stageFilter === ""
                ? "border-info/50 bg-info/15 text-info"
                : "border-line bg-panel/60 text-fg-subtle hover:text-fg",
            )}
          >
            {isZh ? "全部阶段" : "All stages"}
          </button>
          {STAGE_OPTIONS.map((st) => (
            <button
              key={st.id}
              type="button"
              onClick={() => setStageFilter(st.id)}
              className={cn(
                "rounded-full border px-2 py-0.5 text-[11px] transition",
                stageFilter === st.id
                  ? "border-info/50 bg-info/15 text-info"
                  : "border-line bg-panel/60 text-fg-subtle hover:text-fg",
              )}
            >
              {isZh ? st.zh : st.en}
            </button>
          ))}
          <span className="ml-auto font-mono text-[10.5px] text-fg-faint">
            {isZh ? `共 ${lessons.length} 张卡片` : `${lessons.length} cards`}
          </span>
        </div>
      </div>

      {error && (
        <div className="shrink-0 border-b border-line bg-danger/10 px-4 py-1.5 text-[11.5px] text-danger">
          {error}
        </div>
      )}

      {/* SPLIT LIST & EDITOR */}
      <div className="grid min-h-0 flex-1 grid-cols-1 md:grid-cols-[360px_1fr]">
        <div className="min-h-0 overflow-y-auto border-r border-line p-2">
          {loading && lessons.length === 0 ? (
            <div className="flex items-center justify-center gap-2 py-12 text-[12px] text-fg-subtle">
              <Loader2 size={14} className="animate-spin" />
              {isZh ? "正在加载经验与规范库..." : "Loading lessons..."}
            </div>
          ) : lessons.length === 0 ? (
            <div className="py-12 text-center text-[12px] text-fg-subtle">
              {isZh ? "暂无匹配的经验或规范卡片" : "No matching lessons"}
            </div>
          ) : (
            <div className="space-y-1">
              {lessons.map((l) => {
                const active = !creating && l.lesson_id === selected?.lesson_id;
                return (
                  <button
                    key={l.lesson_id}
                    type="button"
                    onClick={() => {
                      setCreating(false);
                      setSelectedId(l.lesson_id);
                    }}
                    className={cn(
                      "w-full rounded-lg border px-2.5 py-2 text-left transition",
                      active
                        ? "border-accent/55 bg-accent/12"
                        : "border-transparent bg-panel/45 hover:border-line hover:bg-panel/80",
                      l.stale && "opacity-60",
                    )}
                  >
                    <div className="flex items-start justify-between gap-1.5">
                      <span className="line-clamp-2 text-[12px] font-semibold text-fg">{l.title}</span>
                      <span
                        className={cn(
                          "shrink-0 rounded px-1.5 py-0.5 text-[10px]",
                          l.kind === "guideline"
                            ? "bg-info/15 text-info"
                            : l.severity === "blocker"
                              ? "bg-danger/15 text-danger"
                              : "bg-warning/15 text-warning",
                        )}
                      >
                        {l.kind === "guideline"
                          ? isZh
                            ? "规范卡"
                            : "Guideline"
                          : l.severity === "blocker"
                            ? isZh
                              ? "阻断避坑"
                              : "Blocker"
                            : isZh
                              ? "避坑卡"
                              : "Pitfall"}
                      </span>
                    </div>
                    <div className="mt-1 flex flex-wrap items-center gap-1 text-[10px] text-fg-subtle">
                      {l.pinned && (
                        <span className="inline-flex items-center gap-0.5 rounded bg-accent/15 px-1 text-accent">
                          <Pin size={9} />
                          {isZh ? "置顶" : "Pin"}
                        </span>
                      )}
                      {l.stale && (
                        <span className="rounded bg-danger/15 px-1 text-danger">stale</span>
                      )}
                      <span className={cn("rounded px-1", TRUST_META[l.trust_level].cls)}>
                        {isZh ? TRUST_META[l.trust_level].zh : TRUST_META[l.trust_level].en}
                      </span>
                      <span className="ml-auto font-mono text-fg-faint">
                        {isZh ? `注入 ${l.injected_count} · 采纳 ${l.adopted_count}` : `${l.injected_count}/${l.adopted_count}`}
                      </span>
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </div>

        <div className="min-h-0 overflow-y-auto p-4">
          {!creating && !selected ? (
            <div className="flex h-full items-center justify-center text-[12px] text-fg-subtle">
              {isZh ? "在左侧选择一张卡片查看或编辑，或点击上方新增" : "Select or create a card"}
            </div>
          ) : (
            <div className="space-y-3.5">
              {/* HEADER */}
              <div className="flex flex-wrap items-start justify-between gap-2 border-b border-line pb-3">
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    {draftKind === "guideline" ? (
                      <BookOpen size={15} className="shrink-0 text-info" />
                    ) : draftSeverity === "blocker" ? (
                      <ShieldAlert size={15} className="shrink-0 text-danger" />
                    ) : (
                      <AlertTriangle size={15} className="shrink-0 text-warning" />
                    )}
                    <span className="text-[14px] font-semibold text-fg">
                      {creating
                        ? draftKind === "guideline"
                          ? isZh
                            ? "新增工程规范卡（Guideline）"
                            : "New Guideline Card"
                          : isZh
                            ? "新增硬件避坑卡（Pitfall）"
                            : "New Pitfall Card"
                        : selected?.title}
                    </span>
                  </div>
                  {!creating && selected && (
                    <div className="mt-1 flex flex-wrap items-center gap-2 font-mono text-[10.5px] text-fg-faint">
                      <span>ID: {selected.lesson_id}</span>
                      <span>· {isZh ? `注入 ${selected.injected_count} / 采纳 ${selected.adopted_count}` : `inj ${selected.injected_count} / adopt ${selected.adopted_count}`}</span>
                    </div>
                  )}
                </div>

                <div className="flex flex-wrap items-center gap-1.5">
                  {creating ? (
                    <button
                      type="button"
                      onClick={() => setCreating(false)}
                      className="btn-press rounded-lg border border-line bg-panel px-2.5 py-1 text-[11px] text-fg-subtle hover:text-fg"
                    >
                      {isZh ? "取消" : "Cancel"}
                    </button>
                  ) : selected ? (
                    <>
                      <button
                        type="button"
                        disabled={saving}
                        onClick={() =>
                          void quickPatch(
                            selected,
                            { pinned: !selected.pinned },
                            selected.pinned ? (isZh ? "已取消置顶" : "Unpinned") : isZh ? "已置顶（豁免自动 stale 衰减）" : "Pinned",
                          )
                        }
                        className={cn(
                          "btn-press flex items-center gap-1 rounded-lg border px-2 py-1 text-[11px]",
                          selected.pinned
                            ? "border-accent/55 bg-accent/15 text-accent"
                            : "border-line bg-panel text-fg-subtle hover:text-fg",
                        )}
                      >
                        <Pin size={11} />
                        {selected.pinned ? (isZh ? "已置顶" : "Pinned") : isZh ? "置顶" : "Pin"}
                      </button>
                      <button
                        type="button"
                        disabled={saving}
                        onClick={() =>
                          void quickPatch(
                            selected,
                            { stale: !selected.stale },
                            selected.stale ? (isZh ? "已恢复启用" : "Restored") : isZh ? "已标记失效 (stale)" : "Marked stale",
                          )
                        }
                        className="btn-press rounded-lg border border-line bg-panel px-2 py-1 text-[11px] text-fg-subtle hover:text-fg"
                      >
                        {selected.stale ? (isZh ? "恢复启用" : "Restore") : isZh ? "标为失效" : "Mark stale"}
                      </button>
                      <button
                        type="button"
                        disabled={saving}
                        onClick={() => void handleDelete(selected)}
                        className="btn-press flex items-center gap-1 rounded-lg border border-danger/35 bg-danger/10 px-2 py-1 text-[11px] text-danger hover:bg-danger/20"
                      >
                        <Trash2 size={11} />
                        {isZh ? "删除" : "Delete"}
                      </button>
                    </>
                  ) : null}
                </div>
              </div>

              {/* FORM FIELDS */}
              <div className="space-y-2.5">
                <label className="block space-y-1">
                  <span className="text-[11px] text-fg-subtle">{isZh ? "卡片标题" : "Title"}</span>
                  <input
                    type="text"
                    value={draftTitle}
                    onChange={(e) => setDraftTitle(e.target.value)}
                    className="w-full rounded-lg border border-line bg-panel px-2.5 py-1.5 text-[12px] text-fg outline-none focus:border-accent"
                  />
                </label>

                <div className="flex flex-wrap items-center gap-3 text-[11px]">
                  <div className="flex flex-wrap items-center gap-1">
                    <span className="text-fg-subtle">{isZh ? "生效阶段：" : "Stages:"}</span>
                    {STAGE_OPTIONS.map((st) => (
                      <button
                        key={st.id}
                        type="button"
                        onClick={() => toggleStage(st.id)}
                        className={cn(
                          "rounded-full border px-2 py-0.5 text-[10.5px]",
                          draftStages.includes(st.id)
                            ? "border-info/55 bg-info/15 text-info"
                            : "border-line bg-panel text-fg-subtle hover:text-fg",
                        )}
                      >
                        {isZh ? st.zh : st.en}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-3 text-[11px]">
                  <div className="flex items-center gap-1">
                    <span className="text-fg-subtle">{isZh ? "拦截级别：" : "Severity:"}</span>
                    {(["caution", "blocker"] as const).map((sev) => (
                      <button
                        key={sev}
                        type="button"
                        onClick={() => setDraftSeverity(sev)}
                        className={cn(
                          "rounded-full border px-2 py-0.5 text-[10.5px]",
                          draftSeverity === sev
                            ? sev === "blocker"
                              ? "border-danger/55 bg-danger/15 text-danger"
                              : "border-warning/55 bg-warning/15 text-warning"
                            : "border-line bg-panel text-fg-subtle hover:text-fg",
                        )}
                      >
                        {sev === "blocker" ? (isZh ? "阻断 blocker" : "blocker") : isZh ? "提醒 caution" : "caution"}
                      </button>
                    ))}
                  </div>
                  <div className="flex items-center gap-1">
                    <span className="text-fg-subtle">{isZh ? "信任等级：" : "Trust:"}</span>
                    {(["board_proven", "verified", "candidate"] as const).map((t) => (
                      <button
                        key={t}
                        type="button"
                        onClick={() => setDraftTrust(t)}
                        className={cn(
                          "rounded-full border px-2 py-0.5 text-[10.5px]",
                          draftTrust === t
                            ? "border-accent/55 bg-accent/15 text-accent"
                            : "border-line bg-panel text-fg-subtle hover:text-fg",
                        )}
                      >
                        {isZh ? TRUST_META[t].zh : TRUST_META[t].en}
                      </button>
                    ))}
                  </div>
                </div>

                <label className="block space-y-1">
                  <span className="text-[11px] text-fg-subtle">{isZh ? "适用场景" : "Scenario"}</span>
                  <input
                    type="text"
                    value={draftScenario}
                    onChange={(e) => setDraftScenario(e.target.value)}
                    className="w-full rounded-lg border border-line bg-panel px-2.5 py-1.5 text-[11.5px] text-fg outline-none focus:border-accent"
                  />
                </label>

                {draftKind === "pitfall" ? (
                  <>
                    <label className="block space-y-1">
                      <span className="text-[11px] text-fg-subtle">{isZh ? "坑点与根因" : "Pitfall"}</span>
                      <textarea
                        rows={3}
                        value={draftPitfall}
                        onChange={(e) => setDraftPitfall(e.target.value)}
                        className="w-full rounded-lg border border-line bg-panel px-2.5 py-1.5 text-[11.5px] text-fg outline-none focus:border-accent"
                      />
                    </label>
                    <label className="block space-y-1">
                      <span className="text-[11px] text-fg-subtle">{isZh ? "正确做法" : "Remedy"}</span>
                      <textarea
                        rows={3}
                        value={draftRemedy}
                        onChange={(e) => setDraftRemedy(e.target.value)}
                        className="w-full rounded-lg border border-line bg-panel px-2.5 py-1.5 text-[11.5px] text-fg outline-none focus:border-accent"
                      />
                    </label>
                    <div className="grid grid-cols-1 gap-2 rounded-xl border border-line bg-panel/40 p-2.5 sm:grid-cols-2">
                      <label className="space-y-1">
                        <span className="text-[10.5px] text-fg-subtle">
                          {isZh ? "型号通配符（mpn_patterns，逗号分隔）" : "MPN patterns"}
                        </span>
                        <input
                          type="text"
                          value={draftMpn}
                          onChange={(e) => setDraftMpn(e.target.value)}
                          placeholder="AMS1117*, SRV05-4*"
                          className="w-full rounded border border-line bg-panel px-2 py-1 font-mono text-[11px] text-fg outline-none focus:border-accent"
                        />
                      </label>
                      <label className="space-y-1">
                        <span className="text-[10.5px] text-fg-subtle">
                          {isZh ? "网名词边界匹配（net_patterns，逗号分隔）" : "Net patterns"}
                        </span>
                        <input
                          type="text"
                          value={draftNets}
                          onChange={(e) => setDraftNets(e.target.value)}
                          placeholder="CC1, CC2, I2C_SDA"
                          className="w-full rounded border border-line bg-panel px-2 py-1 font-mono text-[11px] text-fg outline-none focus:border-accent"
                        />
                      </label>
                      <label className="space-y-1">
                        <span className="text-[10.5px] text-fg-subtle">
                          {isZh ? "指定 C 编号（lcsc_ids）" : "LCSC IDs"}
                        </span>
                        <input
                          type="text"
                          value={draftLcsc}
                          onChange={(e) => setDraftLcsc(e.target.value)}
                          placeholder="C6186, C47773"
                          className="w-full rounded border border-line bg-panel px-2 py-1 font-mono text-[11px] text-fg outline-none focus:border-accent"
                        />
                      </label>
                      <label className="space-y-1">
                        <span className="text-[10.5px] text-fg-subtle">
                          {isZh ? "品类编码（catalog_codes）" : "Catalog codes"}
                        </span>
                        <input
                          type="text"
                          value={draftCatalog}
                          onChange={(e) => setDraftCatalog(e.target.value)}
                          placeholder="011501, 010525"
                          className="w-full rounded border border-line bg-panel px-2 py-1 font-mono text-[11px] text-fg outline-none focus:border-accent"
                        />
                      </label>
                    </div>
                  </>
                ) : (
                  <label className="block space-y-1">
                    <span className="text-[11px] text-fg-subtle">{isZh ? "规范正文（Markdown）" : "Guideline Markdown Body"}</span>
                    <textarea
                      rows={12}
                      value={draftBody}
                      onChange={(e) => setDraftBody(e.target.value)}
                      className="w-full rounded-lg border border-line bg-panel px-2.5 py-2 font-mono text-[11.5px] leading-relaxed text-fg outline-none focus:border-accent"
                    />
                  </label>
                )}

                <label className="block space-y-1">
                  <span className="text-[11px] text-fg-subtle">{isZh ? "标签（tags，逗号分隔）" : "Tags"}</span>
                  <input
                    type="text"
                    value={draftTags}
                    onChange={(e) => setDraftTags(e.target.value)}
                    placeholder="LDO, USB-C, ESD"
                    className="w-full rounded-lg border border-line bg-panel px-2.5 py-1.5 text-[11.5px] text-fg outline-none focus:border-accent"
                  />
                </label>

                <div className="flex items-center justify-between pt-1">
                  <span className="text-[10.5px] text-fg-faint">
                    {isZh
                      ? "保存后自动同步回写 lessons/*.md，并在后台增量更新向量索引"
                      : "Syncs to lessons/*.md and updates vector index"}
                  </span>
                  <button
                    type="button"
                    disabled={saving}
                    onClick={() => void handleSave()}
                    className="btn-press flex items-center gap-1 rounded-lg bg-primary px-3 py-1.5 text-[11.5px] font-medium text-primary-fg hover:bg-primary-hover disabled:opacity-50"
                  >
                    {saving ? <Loader2 size={12} className="animate-spin" /> : <Save size={12} />}
                    {creating ? (isZh ? "创建卡片" : "Create") : isZh ? "保存修改" : "Save"}
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
