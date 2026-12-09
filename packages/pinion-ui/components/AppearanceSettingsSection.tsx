"use client";

import { useRef, useState } from "react";
import {
  Check,
  ImagePlus,
  Layers,
  RotateCcw,
  Sparkles,
  Trash2,
  Wand2,
} from "lucide-react";
import {
  DEFAULT_APPEARANCE_PREFS,
  compressWallpaperFile,
  withGlassPreset,
  writeAppearancePrefs,
  writeCustomWallpaper,
  type AppearancePrefs,
  type BackdropPreset,
  type GlassPreset,
  type MotionMode,
} from "@/lib/appearance";
import { useAppearancePrefs, useCustomWallpaper } from "@/hooks/useAppearance";
import type { MessageKey } from "@/lib/i18n";
import { cn } from "@/lib/utils";
import { useI18n } from "./I18nProvider";
import { useTheme } from "./ThemeProvider";
import { ThemeSwatch } from "./ThemeMenu";

const GLASS_PRESETS: ReadonlyArray<{
  id: GlassPreset;
  labelKey: MessageKey;
  descKey: MessageKey;
  previewClass: string;
}> = [
  {
    id: "liquid",
    labelKey: "appearance.preset.liquid",
    descKey: "appearance.preset.liquidDesc",
    previewClass: "bg-gradient-to-br from-accent/35 via-panel/65 to-info/30",
  },
  {
    id: "frosted",
    labelKey: "appearance.preset.frosted",
    descKey: "appearance.preset.frostedDesc",
    previewClass: "bg-gradient-to-br from-raised/90 via-panel/80 to-accent/20",
  },
  {
    id: "crystal",
    labelKey: "appearance.preset.crystal",
    descKey: "appearance.preset.crystalDesc",
    previewClass: "bg-gradient-to-br from-info/35 via-accent/20 to-accent-2/30",
  },
  {
    id: "solid",
    labelKey: "appearance.preset.solid",
    descKey: "appearance.preset.solidDesc",
    previewClass: "bg-panel",
  },
];

const BACKDROP_PRESETS: ReadonlyArray<{
  id: Exclude<BackdropPreset, "custom">;
  labelKey: MessageKey;
  swatchClass: string;
}> = [
  {
    id: "aurora",
    labelKey: "appearance.backdrop.aurora",
    swatchClass: "bg-gradient-to-br from-accent/65 via-info/40 to-accent-2/60",
  },
  {
    id: "obsidian",
    labelKey: "appearance.backdrop.obsidian",
    swatchClass: "bg-gradient-to-br from-app via-accent/40 to-info/35",
  },
  {
    id: "jade",
    labelKey: "appearance.backdrop.jade",
    swatchClass: "bg-gradient-to-br from-success/60 via-info/40 to-app",
  },
  {
    id: "rose",
    labelKey: "appearance.backdrop.rose",
    swatchClass: "bg-gradient-to-br from-danger/50 via-attention/40 to-accent-2/55",
  },
  {
    id: "minimal",
    labelKey: "appearance.backdrop.minimal",
    swatchClass: "bg-gradient-to-b from-accent/25 via-panel to-app",
  },
];

function ElasticSwitch({
  checked,
  disabled,
  onChange,
  label,
}: {
  checked: boolean;
  disabled?: boolean;
  onChange: (next: boolean) => void;
  label: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={cn(
        "pinion-switch btn-press relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border disabled:cursor-not-allowed disabled:opacity-45",
        checked
          ? "border-accent/65 bg-accent shadow-[0_0_12px_-3px_var(--pinion-accent)]"
          : "border-line-strong bg-raised",
      )}
    >
      <span
        className={cn(
          "pinion-switch-knob inline-block h-3.5 w-3.5 rounded-full shadow-sm",
          checked ? "translate-x-[18px] bg-primary-fg" : "translate-x-[2px] bg-fg-muted",
        )}
      />
    </button>
  );
}

/**
 * Appearance, Liquid Glass & Motion studio inside SettingsModal.
 * Every control writes to localStorage and updates CSS custom properties live.
 */
export function AppearanceSettingsSection() {
  const { t } = useI18n();
  const { theme, setTheme, themes } = useTheme();
  const prefs = useAppearancePrefs();
  const wallpaper = useCustomWallpaper();
  const fileRef = useRef<HTMLInputElement>(null);
  const [uploadNotice, setUploadNotice] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const [uploading, setUploading] = useState(false);

  const update = (patch: Partial<AppearancePrefs>) => {
    writeAppearancePrefs({ ...prefs, ...patch });
  };

  const pickPreset = (glass: GlassPreset) => {
    writeAppearancePrefs(withGlassPreset(prefs, glass));
  };

  const handleUpload = async (files: FileList | null) => {
    const file = files?.[0];
    if (!file) return;
    setUploading(true);
    setUploadNotice(null);
    try {
      const dataUrl = await compressWallpaperFile(file);
      const saved = writeCustomWallpaper(dataUrl);
      if (!saved) {
        setUploadNotice({ kind: "err", text: t("appearance.wallpaperError") });
      } else {
        update({
          backdrop: "custom",
          glass: prefs.glass === "solid" ? "liquid" : prefs.glass,
        });
        setUploadNotice({ kind: "ok", text: t("appearance.wallpaperSaved") });
      }
    } catch {
      setUploadNotice({ kind: "err", text: t("appearance.wallpaperError") });
    } finally {
      setUploading(false);
    }
  };

  const clearWallpaper = () => {
    writeCustomWallpaper(null);
    if (prefs.backdrop === "custom") update({ backdrop: "aurora" });
    setUploadNotice(null);
  };

  const resetAll = () => {
    writeCustomWallpaper(null);
    writeAppearancePrefs({ ...DEFAULT_APPEARANCE_PREFS });
    setUploadNotice(null);
  };

  return (
    <div className="space-y-6">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h3 className="text-[15px] font-semibold tracking-tight text-fg">
            {t("appearance.title")}
          </h3>
          <p className="mt-1 text-[12px] leading-relaxed text-fg-subtle">
            {t("appearance.desc")}
          </p>
        </div>
        <button
          type="button"
          onClick={resetAll}
          className="btn-press inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-line-strong/80 bg-panel/60 px-2.5 py-1 text-[11.5px] font-medium text-fg-secondary transition hover:bg-raised hover:text-fg"
        >
          <RotateCcw size={11.5} />
          {t("appearance.reset")}
        </button>
      </div>

      {/* 1. Theme mode */}
      <section>
        <div className="mb-2.5 text-[12.5px] font-medium text-fg">
          {t("appearance.themeTitle")}
        </div>
        <div className="grid grid-cols-2 gap-3">
          {themes.map((item) => {
            const active = item.id === theme;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setTheme(item.id)}
                className={cn(
                  "btn-press flex items-center justify-between rounded-xl border px-4 py-3 text-left transition",
                  active
                    ? "border-accent/70 bg-accent/[0.1] text-fg shadow-[0_0_20px_-10px_var(--pinion-accent)]"
                    : "border-line-strong/70 bg-app/35 text-fg-secondary hover:border-line-strong hover:bg-raised/45 hover:text-fg",
                )}
              >
                <div className="flex items-center gap-2.5">
                  <ThemeSwatch theme={item} />
                  <span className="text-[13px] font-medium">{item.label}</span>
                </div>
                {active && <Check size={14} className="text-accent" />}
              </button>
            );
          })}
        </div>
      </section>

      {/* 2. Liquid Glass material presets + fine tuning */}
      <section className="space-y-3 border-t border-line/70 pt-5">
        <div className="flex items-center gap-2">
          <span className="flex h-6 w-6 items-center justify-center rounded-lg border border-accent/30 bg-accent/12 text-accent">
            <Layers size={13} />
          </span>
          <div>
            <div className="text-[13px] font-medium text-fg">{t("appearance.glassTitle")}</div>
            <div className="text-[11.5px] text-fg-subtle">{t("appearance.glassDesc")}</div>
          </div>
        </div>

        <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
          {GLASS_PRESETS.map((item) => {
            const active = prefs.glass === item.id;
            return (
              <button
                key={item.id}
                type="button"
                aria-pressed={active}
                onClick={() => pickPreset(item.id)}
                className={cn(
                  "btn-press group flex flex-col rounded-xl border p-2.5 text-left transition",
                  active
                    ? "border-accent/75 bg-accent/[0.11] shadow-[0_6px_22px_-12px_var(--pinion-accent)]"
                    : "border-line-strong/65 bg-app/35 hover:border-line-strong hover:bg-raised/45",
                )}
              >
                <div
                  className={cn(
                    "relative mb-2 h-9 w-full overflow-hidden rounded-lg border border-line/70",
                    item.previewClass,
                  )}
                >
                  <div className="absolute inset-x-1.5 bottom-1.5 h-3.5 rounded-md border border-line/70 bg-panel/65 backdrop-blur-sm" />
                </div>
                <div className="flex items-center justify-between gap-1">
                  <span className="text-[12px] font-semibold text-fg">{t(item.labelKey)}</span>
                  {active && <Check size={12} className="shrink-0 text-accent" />}
                </div>
                <span className="mt-0.5 text-[10.5px] leading-snug text-fg-subtle">
                  {t(item.descKey)}
                </span>
              </button>
            );
          })}
        </div>

        {prefs.glass !== "solid" && (
          <div className="expand-reveal space-y-3 rounded-xl border border-line/75 bg-app/40 p-3.5">
            {/* Blur radius */}
            <div className="flex items-center gap-3">
              <span className="w-24 shrink-0 text-[12px] text-fg-muted">
                {t("appearance.blur")}
              </span>
              <input
                type="range"
                min={0}
                max={32}
                step={2}
                value={prefs.blur}
                onChange={(e) => update({ blur: Number(e.target.value) })}
                aria-label={t("appearance.blur")}
                className="glass-slider h-1.5 flex-1 cursor-pointer appearance-none rounded-full bg-raised accent-accent"
              />
              <span className="w-11 shrink-0 text-right font-mono text-[11px] tabular-nums text-fg-muted">
                {prefs.blur}px
              </span>
            </div>

            {/* Opacity readability floor */}
            <div className="flex items-center gap-3 border-t border-line/55 pt-2.5">
              <span className="w-24 shrink-0 text-[12px] text-fg-muted">
                {t("appearance.opacity")}
              </span>
              <input
                type="range"
                min={45}
                max={96}
                step={2}
                value={Math.round(prefs.opacity * 100)}
                onChange={(e) => update({ opacity: Number(e.target.value) / 100 })}
                aria-label={t("appearance.opacity")}
                className="glass-slider h-1.5 flex-1 cursor-pointer appearance-none rounded-full bg-raised accent-accent"
              />
              <span className="w-11 shrink-0 text-right font-mono text-[11px] tabular-nums text-fg-muted">
                {Math.round(prefs.opacity * 100)}%
              </span>
            </div>

            {/* Pointer specular glare */}
            <div className="flex items-center justify-between gap-3 border-t border-line/55 pt-2.5">
              <div className="min-w-0">
                <div className="text-[12px] font-medium text-fg">{t("appearance.glare")}</div>
                <div className="text-[11px] text-fg-subtle">{t("appearance.glareDesc")}</div>
              </div>
              <ElasticSwitch
                checked={prefs.glare}
                onChange={(glare) => update({ glare })}
                label={t("appearance.glare")}
              />
            </div>
          </div>
        )}
      </section>

      {/* 3. Ambient backdrop & custom local wallpaper */}
      <section className="space-y-3 border-t border-line/70 pt-5">
        <div className="flex items-center gap-2">
          <span className="flex h-6 w-6 items-center justify-center rounded-lg border border-info/30 bg-info/12 text-info">
            <Sparkles size={13} />
          </span>
          <div>
            <div className="text-[13px] font-medium text-fg">{t("appearance.backdropTitle")}</div>
            <div className="text-[11.5px] text-fg-subtle">{t("appearance.backdropDesc")}</div>
          </div>
        </div>

        <div className="grid grid-cols-3 gap-2 sm:grid-cols-6">
          {BACKDROP_PRESETS.map((item) => {
            const active = prefs.backdrop === item.id;
            return (
              <button
                key={item.id}
                type="button"
                aria-pressed={active}
                onClick={() => update({ backdrop: item.id })}
                className={cn(
                  "btn-press flex flex-col items-center gap-1.5 rounded-xl border p-2 text-center transition",
                  active
                    ? "border-accent/75 bg-accent/[0.11] text-fg"
                    : "border-line-strong/65 bg-app/35 text-fg-secondary hover:border-line-strong hover:bg-raised/45",
                )}
              >
                <span
                  className={cn(
                    "block h-9 w-full rounded-lg border border-line/70",
                    item.swatchClass,
                  )}
                />
                <span className="truncate text-[11px] font-medium">{t(item.labelKey)}</span>
              </button>
            );
          })}

          {/* Custom uploaded image tile */}
          <button
            type="button"
            aria-pressed={prefs.backdrop === "custom" && Boolean(wallpaper)}
            onClick={() => {
              if (wallpaper) update({ backdrop: "custom" });
              else fileRef.current?.click();
            }}
            className={cn(
              "btn-press flex flex-col items-center gap-1.5 rounded-xl border p-2 text-center transition",
              prefs.backdrop === "custom" && wallpaper
                ? "border-accent/75 bg-accent/[0.11] text-fg"
                : "border-dashed border-line-strong/80 bg-app/30 text-fg-muted hover:border-accent/55 hover:text-fg",
            )}
          >
            <span className="relative flex h-9 w-full items-center justify-center overflow-hidden rounded-lg border border-line/70 bg-raised/60">
              {wallpaper ? (
                /* eslint-disable-next-line @next/next/no-img-element */
                <img src={wallpaper} alt="" className="h-full w-full object-cover" />
              ) : (
                <ImagePlus size={14} className="text-fg-subtle" />
              )}
            </span>
            <span className="truncate text-[11px] font-medium">
              {t("appearance.backdrop.custom")}
            </span>
          </button>
        </div>

        <input
          ref={fileRef}
          type="file"
          accept="image/*"
          className="hidden"
          onChange={(e) => {
            void handleUpload(e.target.files);
            e.target.value = "";
          }}
        />

        <div className="flex flex-wrap items-center gap-2 rounded-xl border border-line/75 bg-app/40 px-3.5 py-2.5">
          <button
            type="button"
            disabled={uploading}
            onClick={() => fileRef.current?.click()}
            className="btn-press inline-flex items-center gap-1.5 rounded-lg border border-line-strong bg-panel/80 px-2.5 py-1 text-[11.5px] font-medium text-fg-secondary transition hover:border-accent/55 hover:text-fg disabled:opacity-50"
          >
            <ImagePlus size={12.5} className="text-accent" />
            {wallpaper ? t("appearance.replaceWallpaper") : t("appearance.uploadWallpaper")}
          </button>
          {wallpaper && (
            <button
              type="button"
              onClick={clearWallpaper}
              className="btn-press inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11.5px] text-danger-soft transition hover:bg-danger/10"
            >
              <Trash2 size={12} />
              {t("appearance.clearWallpaper")}
            </button>
          )}
          <div className="ml-auto flex min-w-[200px] flex-1 items-center gap-2.5 sm:max-w-[260px]">
            <span className="shrink-0 text-[11px] text-fg-muted">
              {t("appearance.backdropDim")}
            </span>
            <input
              type="range"
              min={0}
              max={80}
              step={4}
              value={Math.round(prefs.backdropDim * 100)}
              onChange={(e) => update({ backdropDim: Number(e.target.value) / 100 })}
              aria-label={t("appearance.backdropDim")}
              className="glass-slider h-1.5 flex-1 cursor-pointer appearance-none rounded-full bg-raised accent-accent"
            />
            <span className="w-8 shrink-0 text-right font-mono text-[10.5px] tabular-nums text-fg-muted">
              {Math.round(prefs.backdropDim * 100)}%
            </span>
          </div>
        </div>
        {uploadNotice && (
          <p
            className={cn(
              "expand-reveal text-[11.5px]",
              uploadNotice.kind === "ok" ? "text-success" : "text-danger-soft",
            )}
          >
            {uploadNotice.text}
          </p>
        )}
      </section>

      {/* 4. Motion & Choreography */}
      <section className="space-y-3 border-t border-line/70 pt-5">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <span className="flex h-6 w-6 items-center justify-center rounded-lg border border-accent-2/30 bg-accent-2/12 text-accent-2">
              <Wand2 size={13} />
            </span>
            <div>
              <div className="text-[13px] font-medium text-fg">{t("appearance.motionTitle")}</div>
              <div className="text-[11.5px] text-fg-subtle">{t("appearance.motionDesc")}</div>
            </div>
          </div>
          {/* Live mini orbital preview */}
          <div className="glass-pill hidden items-center gap-2 rounded-full border px-2.5 py-1 text-[11px] sm:inline-flex">
            <span className="claude-orbit" aria-hidden="true">
              <span />
              <span />
              <span />
              <span />
            </span>
            <span className="text-shimmer-sweep font-medium">
              {prefs.motion === "full" ? t("appearance.motionFull") : t("appearance.motionReduced")}
            </span>
          </div>
        </div>

        <div className="grid grid-cols-2 gap-3">
          {(
            [
              ["full", "appearance.motionFull", "appearance.motionFullDesc"],
              ["reduced", "appearance.motionReduced", "appearance.motionReducedDesc"],
            ] as const satisfies ReadonlyArray<readonly [MotionMode, MessageKey, MessageKey]>
          ).map(([mode, titleKey, descKey]) => {
            const active = prefs.motion === mode;
            return (
              <button
                key={mode}
                type="button"
                aria-pressed={active}
                onClick={() => update({ motion: mode })}
                className={cn(
                  "btn-press flex flex-col rounded-xl border px-3.5 py-3 text-left transition",
                  active
                    ? "border-accent/70 bg-accent/[0.11] text-fg shadow-[0_6px_20px_-12px_var(--pinion-accent)]"
                    : "border-line-strong/65 bg-app/35 text-fg-secondary hover:border-line-strong hover:bg-raised/45",
                )}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[12.5px] font-semibold">{t(titleKey)}</span>
                  {active && <Check size={13} className="text-accent" />}
                </div>
                <span className="mt-1 text-[11px] leading-snug text-fg-subtle">
                  {t(descKey)}
                </span>
              </button>
            );
          })}
        </div>

        {/* Fine-grained Smooth Output & Smooth Input toggles */}
        <div className="space-y-2.5 rounded-xl border border-line/75 bg-app/40 p-3.5">
          <div className="flex items-center justify-between gap-3">
            <div className="min-w-0">
              <div className="text-[12px] font-medium text-fg">{t("appearance.smoothStream")}</div>
              <div className="text-[11px] text-fg-subtle">{t("appearance.smoothStreamDesc")}</div>
            </div>
            <ElasticSwitch
              checked={prefs.smoothStream && prefs.motion !== "reduced"}
              disabled={prefs.motion === "reduced"}
              onChange={(smoothStream) => update({ smoothStream })}
              label={t("appearance.smoothStream")}
            />
          </div>
          <div className="flex items-center justify-between gap-3 border-t border-line/55 pt-2.5">
            <div className="min-w-0">
              <div className="text-[12px] font-medium text-fg">{t("appearance.smoothInput")}</div>
              <div className="text-[11px] text-fg-subtle">{t("appearance.smoothInputDesc")}</div>
            </div>
            <ElasticSwitch
              checked={prefs.smoothInput && prefs.motion !== "reduced"}
              disabled={prefs.motion === "reduced"}
              onChange={(smoothInput) => update({ smoothInput })}
              label={t("appearance.smoothInput")}
            />
          </div>
        </div>
      </section>
    </div>
  );
}
