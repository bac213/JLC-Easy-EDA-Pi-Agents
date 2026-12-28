"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { BookOpen, Check, ChevronDown, ChevronRight, Loader2, X } from "lucide-react";
import { pinsEntriesToRecord, pinsRecordToEntries } from "./helpers";
import type { PinEntry, UnifiedPartItem } from "./types";

export function PartPrivateEditor({
  isZh,
  selected,
  expanded,
  onToggleExpanded,
  busyStatus,
  patchPart,
}: {
  isZh: boolean;
  selected: UnifiedPartItem;
  expanded: boolean;
  onToggleExpanded: () => void;
  busyStatus: string | null;
  patchPart: (lcscId: string, patch: Record<string, unknown>, okMsg: string) => Promise<void>;
}) {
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

  // Sync editor drafts when switching selected part or when its server state updates
  useEffect(() => {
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

  const saveDetail = useCallback(async () => {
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

  return (
    <div className="rounded-xl border border-line bg-panel/55">
      <button
        type="button"
        onClick={onToggleExpanded}
        className="flex w-full items-center justify-between gap-2 px-3 py-2.5 text-left"
      >
        <div className="flex items-center gap-1.5 text-[12px] font-semibold text-fg">
          {expanded ? (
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

      {expanded && (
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
  );
}
