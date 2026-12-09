"use client";

import { useState } from "react";
import { BellRing, Volume2 } from "lucide-react";
import {
  desktopPermission,
  playAckChime,
  requestDesktopPermission,
  writeAttentionPrefs,
  type AttentionPrefs,
  type DesktopPermission,
} from "@/lib/attention";
import { useAttentionPrefs } from "@/hooks/useAttention";
import { cn } from "@/lib/utils";
import { useI18n } from "./I18nProvider";

function ToggleSwitch({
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
          ? "border-attention/65 bg-attention shadow-[0_0_12px_-3px_var(--pinion-attention)]"
          : "border-line-strong bg-raised",
      )}
    >
      <span
        className={cn(
          "pinion-switch-knob inline-block h-3.5 w-3.5 rounded-full shadow-sm",
          checked
            ? "translate-x-[18px] bg-attention-fg"
            : "translate-x-[2px] bg-fg-muted",
        )}
      />
    </button>
  );
}

/**
 * General settings block for ACK alerts: sound chime, volume + preview,
 * repeat reminder, desktop notifications, and browser tab title badge.
 */
export function AttentionSettingsSection() {
  const { t } = useI18n();
  const prefs = useAttentionPrefs();
  const [perm, setPerm] = useState<DesktopPermission>(() => desktopPermission());

  const update = (patch: Partial<AttentionPrefs>) => {
    writeAttentionPrefs({ ...prefs, ...patch });
  };

  const toggleDesktop = async (want: boolean) => {
    if (!want) {
      update({ desktop: false });
      return;
    }
    const current = desktopPermission();
    if (current === "granted") {
      setPerm("granted");
      update({ desktop: true });
      return;
    }
    if (current === "default") {
      const next = await requestDesktopPermission();
      setPerm(next);
      if (next === "granted") update({ desktop: true });
      return;
    }
    setPerm(current);
  };

  return (
    <div className="py-5">
      <div className="mb-3.5 flex items-center gap-2">
        <span className="flex h-6 w-6 items-center justify-center rounded-lg border border-attention/35 bg-attention/15 text-attention">
          <BellRing size={13} />
        </span>
        <div>
          <div className="text-[13.5px] font-medium text-fg">{t("ack.settingsTitle")}</div>
          <div className="text-[11.5px] text-fg-subtle">{t("ack.settingsDesc")}</div>
        </div>
      </div>

      <div className="space-y-2.5 rounded-xl border border-line/75 bg-app/40 p-3.5">
        {/* Sound toggle + preview */}
        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0">
            <div className="text-[12.5px] font-medium text-fg">{t("ack.sound")}</div>
            <div className="text-[11.5px] text-fg-subtle">{t("ack.soundDesc")}</div>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <button
              type="button"
              onClick={() => playAckChime(prefs.volume > 0 ? prefs.volume : 0.6)}
              className="btn-press inline-flex items-center gap-1 rounded-lg border border-line-strong bg-panel px-2.5 py-1 text-[11.5px] font-medium text-fg-secondary transition hover:border-attention/50 hover:text-fg"
            >
              <Volume2 size={12} className="text-attention" />
              {t("ack.preview")}
            </button>
            <ToggleSwitch
              checked={prefs.sound}
              onChange={(sound) => {
                update({ sound });
                if (sound) playAckChime(prefs.volume > 0 ? prefs.volume : 0.6);
              }}
              label={t("ack.sound")}
            />
          </div>
        </div>

        {/* Volume slider */}
        {prefs.sound && (
          <div className="expand-reveal flex items-center gap-3 border-t border-line/60 pt-2.5">
            <span className="w-12 shrink-0 text-[11.5px] text-fg-muted">{t("ack.volume")}</span>
            <input
              type="range"
              min={10}
              max={100}
              step={5}
              value={Math.round(prefs.volume * 100)}
              onChange={(e) => update({ volume: Number(e.target.value) / 100 })}
              onMouseUp={() => playAckChime(prefs.volume)}
              onTouchEnd={() => playAckChime(prefs.volume)}
              aria-label={t("ack.volume")}
              className="ack-slider h-1.5 flex-1 cursor-pointer appearance-none rounded-full bg-raised accent-attention"
            />
            <span className="w-9 shrink-0 text-right font-mono text-[11px] tabular-nums text-fg-muted">
              {Math.round(prefs.volume * 100)}%
            </span>
          </div>
        )}

        {/* Repeat reminder */}
        <div className="flex items-center justify-between gap-3 border-t border-line/60 pt-2.5">
          <div className="min-w-0">
            <div className="text-[12.5px] font-medium text-fg">{t("ack.repeat")}</div>
            <div className="text-[11.5px] text-fg-subtle">{t("ack.repeatDesc")}</div>
          </div>
          <ToggleSwitch
            checked={prefs.repeat && prefs.sound}
            disabled={!prefs.sound}
            onChange={(repeat) => update({ repeat })}
            label={t("ack.repeat")}
          />
        </div>

        {/* Desktop notifications */}
        <div className="flex items-center justify-between gap-3 border-t border-line/60 pt-2.5">
          <div className="min-w-0">
            <div className="text-[12.5px] font-medium text-fg">{t("ack.desktop")}</div>
            <div className="text-[11.5px] text-fg-subtle">
              {perm === "unsupported"
                ? t("ack.desktopUnsupported")
                : perm === "denied"
                  ? t("ack.desktopDenied")
                  : t("ack.desktopDesc")}
            </div>
          </div>
          <ToggleSwitch
            checked={prefs.desktop && perm === "granted"}
            disabled={perm === "unsupported" || perm === "denied"}
            onChange={(want) => void toggleDesktop(want)}
            label={t("ack.desktop")}
          />
        </div>

        {/* Tab title badge */}
        <div className="flex items-center justify-between gap-3 border-t border-line/60 pt-2.5">
          <div className="min-w-0">
            <div className="text-[12.5px] font-medium text-fg">{t("ack.titleFlash")}</div>
            <div className="text-[11.5px] text-fg-subtle">{t("ack.titleFlashDesc")}</div>
          </div>
          <ToggleSwitch
            checked={prefs.titleBadge}
            onChange={(titleBadge) => update({ titleBadge })}
            label={t("ack.titleFlash")}
          />
        </div>
      </div>
    </div>
  );
}
