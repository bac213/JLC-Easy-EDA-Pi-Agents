"use client";

import { useEffect, useState } from "react";
import { Timer } from "lucide-react";
import {
  AFK_PRESET_SECONDS,
  MAX_AFK_TIMEOUT_SEC,
  MIN_AFK_TIMEOUT_SEC,
  clampAfkTimeoutSec,
} from "@/lib/ask-user-afk";
import { updateAskUserAfkSettings, useAskUserAfkSettings } from "@/hooks/useAskUserAfk";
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
 * General settings block for AFK (unattended) mode:
 * auto-selects the recommended option for `ask_user` / confirmation dialogs
 * after a configurable timeout (default OFF, 60s).
 */
export function AfkSettingsSection({
  onFeedback,
}: {
  onFeedback?: (msg: string) => void;
}) {
  const { t, locale } = useI18n();
  const isZh = locale === "zh-CN";
  const settings = useAskUserAfkSettings();
  const [draftSec, setDraftSec] = useState(String(settings.timeoutSec));

  useEffect(() => {
    setDraftSec(String(settings.timeoutSec));
  }, [settings.timeoutSec]);

  const commitToggle = async (enabled: boolean) => {
    const saved = await updateAskUserAfkSettings({ enabled });
    onFeedback?.(
      saved.enabled
        ? isZh
          ? `挂机模式已开启（${saved.timeoutSec}s）`
          : `AFK mode enabled (${saved.timeoutSec}s)`
        : isZh
          ? "挂机模式已关闭"
          : "AFK mode disabled",
    );
  };

  const commitSeconds = async (rawVal: unknown) => {
    const clamped = clampAfkTimeoutSec(rawVal, settings.timeoutSec);
    setDraftSec(String(clamped));
    if (clamped === settings.timeoutSec) return;
    const saved = await updateAskUserAfkSettings({ timeoutSec: clamped });
    onFeedback?.(
      isZh
        ? `挂机等待时长已更新为 ${saved.timeoutSec} 秒`
        : `AFK delay updated to ${saved.timeoutSec}s`,
    );
  };

  return (
    <div className="py-5">
      <div className="mb-3.5 flex items-center gap-2">
        <span className="flex h-6 w-6 items-center justify-center rounded-lg border border-attention/35 bg-attention/15 text-attention">
          <Timer size={13} />
        </span>
        <div>
          <div className="text-[13.5px] font-medium text-fg">{t("afk.settingsTitle")}</div>
          <div className="text-[11.5px] text-fg-subtle">{t("afk.settingsDesc")}</div>
        </div>
      </div>

      <div className="space-y-3 rounded-xl border border-line/75 bg-app/40 p-3.5">
        {/* Enable switch */}
        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0">
            <div className="text-[12.5px] font-medium text-fg">{t("afk.enable")}</div>
            <div className="text-[11.5px] text-fg-subtle">{t("afk.enableDesc")}</div>
          </div>
          <ToggleSwitch
            checked={settings.enabled}
            onChange={(enabled) => void commitToggle(enabled)}
            label={t("afk.enable")}
          />
        </div>

        {/* Duration config */}
        <div className="space-y-2 border-t border-line/60 pt-2.5">
          <div className="flex items-center justify-between gap-3">
            <div className="min-w-0">
              <div className="text-[12.5px] font-medium text-fg">{t("afk.timeout")}</div>
              <div className="text-[11.5px] text-fg-subtle">{t("afk.timeoutDesc")}</div>
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              <input
                type="number"
                min={MIN_AFK_TIMEOUT_SEC}
                max={MAX_AFK_TIMEOUT_SEC}
                step={5}
                value={draftSec}
                aria-label={t("afk.timeout")}
                onChange={(e) => setDraftSec(e.target.value)}
                onBlur={() => void commitSeconds(draftSec)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    void commitSeconds(draftSec);
                  }
                }}
                className="w-20 rounded-lg border border-line-strong bg-panel px-2.5 py-1 text-right font-mono text-[12.5px] tabular-nums text-fg focus:border-accent focus:outline-none"
              />
              <span className="text-[12px] text-fg-muted">{t("afk.secondsUnit")}</span>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            {AFK_PRESET_SECONDS.map((sec) => {
              const active = settings.timeoutSec === sec;
              return (
                <button
                  key={sec}
                  type="button"
                  onClick={() => void commitSeconds(sec)}
                  className={cn(
                    "btn-press rounded-lg border px-2.5 py-1 font-mono text-[11px] tabular-nums transition",
                    active
                      ? "border-attention/60 bg-attention/15 font-semibold text-attention"
                      : "border-line-strong/80 bg-panel/60 text-fg-muted hover:border-line-strong hover:text-fg",
                  )}
                >
                  {`${sec}s`}
                </button>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
}
