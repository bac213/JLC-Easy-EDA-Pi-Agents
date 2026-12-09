"use client";

import { useState } from "react";
import { Check, Layers, Loader2, Plus, RefreshCw, X } from "lucide-react";
import { cn } from "@/lib/utils";

export interface ConfigPresetItem {
  id: string;
  name: string;
  summary?: string;
  updatedAt?: number;
}

export function ConfigPresetsBar({
  title,
  description,
  isZh,
  saving,
  saveLabel,
  onSave,
  onRefresh,
  refreshing,
  presets,
  activePresetId,
  onApplyPreset,
  onSavePreset,
  onDeletePreset,
  placeholderZh = "输入方案名，如 Mistral 视觉 / GLM 省钱",
  placeholderEn = "Profile name, e.g. Mistral Vision",
}: {
  title: string;
  description: string;
  isZh: boolean;
  saving: boolean;
  saveLabel?: string;
  onSave: () => void | Promise<void>;
  onRefresh?: () => void | Promise<void>;
  refreshing?: boolean;
  presets: ConfigPresetItem[];
  activePresetId: string | null;
  onApplyPreset: (id: string) => void | Promise<void>;
  onSavePreset: (name: string) => void | Promise<void>;
  onDeletePreset: (id: string) => void | Promise<void>;
  placeholderZh?: string;
  placeholderEn?: string;
}) {
  const [adding, setAdding] = useState(false);
  const [draftName, setDraftName] = useState("");
  const [busyPresetId, setBusyPresetId] = useState<string | null>(null);

  const submitPreset = async () => {
    const trimmed = draftName.trim();
    if (!trimmed) return;
    setBusyPresetId("__new__");
    try {
      await onSavePreset(trimmed);
      setDraftName("");
      setAdding(false);
    } finally {
      setBusyPresetId(null);
    }
  };

  return (
    <div className="space-y-3">
      {/* Unified top header row: title + Refresh + Save */}
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h3 className="text-[14px] font-semibold text-fg">{title}</h3>
          <p className="mt-0.5 text-[12px] leading-relaxed text-fg-muted">{description}</p>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {onRefresh && (
            <button
              type="button"
              onClick={() => void onRefresh()}
              disabled={refreshing}
              className="btn-press flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-xl border border-line-strong/80 bg-panel px-3 py-1.5 text-[12px] font-medium text-fg-secondary transition hover:bg-raised hover:text-fg disabled:opacity-50"
            >
              <RefreshCw size={12.5} className={cn(refreshing && "animate-spin")} />
              {isZh ? "刷新" : "Refresh"}
            </button>
          )}
          <button
            type="button"
            onClick={() => void onSave()}
            disabled={saving}
            className="btn-press flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-xl bg-primary px-3.5 py-1.5 text-[12.5px] font-medium text-primary-fg shadow-sm transition hover:bg-primary-hover disabled:opacity-55"
          >
            {saving ? <Loader2 size={13} className="animate-spin" /> : <Check size={13.5} />}
            {saving
              ? isZh
                ? "保存中..."
                : "Saving..."
              : saveLabel ?? (isZh ? "保存配置" : "Save")}
          </button>
        </div>
      </div>

      {/* Multi-profile presets bar */}
      <div className="rounded-xl border border-line bg-app/55 px-3 py-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className="inline-flex shrink-0 items-center gap-1.5 text-[11.5px] font-medium text-fg-secondary">
            <Layers size={13} className="text-accent" />
            {isZh ? "已存方案" : "Profiles"}
          </span>

          {presets.length === 0 && !adding && (
            <span className="text-[11.5px] text-fg-faint">
              {isZh
                ? "暂无方案，可将当前参数另存为多套配置随时一键切换"
                : "No profiles yet — save presets for 1-click switching"}
            </span>
          )}

          {presets.map((p) => {
            const active = activePresetId === p.id;
            const busy = busyPresetId === p.id;
            return (
              <div
                key={p.id}
                title={p.summary || p.name}
                className={cn(
                  "group inline-flex max-w-[220px] items-center rounded-lg border text-[11.5px] transition",
                  active
                    ? "border-accent/45 bg-accent/14 text-accent"
                    : "border-line-strong/75 bg-panel text-fg-secondary hover:border-line-strong hover:text-fg",
                )}
              >
                <button
                  type="button"
                  disabled={busy}
                  onClick={async () => {
                    setBusyPresetId(p.id);
                    try {
                      await onApplyPreset(p.id);
                    } finally {
                      setBusyPresetId(null);
                    }
                  }}
                  className="flex min-w-0 items-center gap-1 px-2.5 py-1 text-left font-medium"
                >
                  {busy ? (
                    <Loader2 size={11} className="shrink-0 animate-spin" />
                  ) : active ? (
                    <Check size={11} className="shrink-0" />
                  ) : null}
                  <span className="truncate">{p.name}</span>
                </button>
                <button
                  type="button"
                  disabled={busy}
                  title={isZh ? `删除方案「${p.name}」` : `Delete profile "${p.name}"`}
                  onClick={async () => {
                    setBusyPresetId(p.id);
                    try {
                      await onDeletePreset(p.id);
                    } finally {
                      setBusyPresetId(null);
                    }
                  }}
                  className="mr-1 rounded p-0.5 text-fg-faint opacity-70 transition hover:bg-danger/15 hover:text-danger group-hover:opacity-100"
                >
                  <X size={11} />
                </button>
              </div>
            );
          })}

          {adding ? (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void submitPreset();
              }}
              className="ml-auto flex min-w-[220px] flex-1 items-center gap-1.5 sm:max-w-[300px]"
            >
              <input
                type="text"
                autoFocus
                value={draftName}
                onChange={(e) => setDraftName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Escape") {
                    setAdding(false);
                    setDraftName("");
                  }
                }}
                placeholder={isZh ? placeholderZh : placeholderEn}
                className="min-w-0 flex-1 rounded-lg border border-line-strong/80 bg-panel px-2.5 py-1 text-[11.5px] text-fg placeholder:text-fg-faint focus:border-accent/60 focus:outline-none focus:ring-2 focus:ring-accent/15"
              />
              <button
                type="submit"
                disabled={!draftName.trim() || busyPresetId === "__new__"}
                className="btn-press shrink-0 whitespace-nowrap rounded-lg bg-primary px-2.5 py-1 text-[11.5px] font-medium text-primary-fg transition hover:bg-primary-hover disabled:opacity-50"
              >
                {busyPresetId === "__new__" ? (
                  <Loader2 size={11} className="animate-spin" />
                ) : isZh ? (
                  "保存"
                ) : (
                  "Save"
                )}
              </button>
              <button
                type="button"
                onClick={() => {
                  setAdding(false);
                  setDraftName("");
                }}
                className="rounded-lg p-1 text-fg-muted transition hover:bg-raised hover:text-fg"
              >
                <X size={12} />
              </button>
            </form>
          ) : (
            <button
              type="button"
              onClick={() => setAdding(true)}
              className="btn-press ml-auto inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-lg border border-dashed border-line-strong/90 bg-panel/70 px-2.5 py-1 text-[11.5px] font-medium text-fg-secondary transition hover:border-accent/50 hover:bg-raised hover:text-fg"
            >
              <Plus size={12} />
              {isZh ? "另存为方案" : "Save as Profile"}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
