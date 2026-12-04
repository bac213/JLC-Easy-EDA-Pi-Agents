"use client";

import { useState } from "react";
import { Check, Languages } from "lucide-react";
import { LOCALE_OPTIONS } from "@/lib/i18n";
import { cn } from "@/lib/utils";
import { useI18n } from "./I18nProvider";

export function LanguageMenu() {
  const { locale, setLocale, t } = useI18n();
  const [open, setOpen] = useState(false);
  const current = LOCALE_OPTIONS.find((o) => o.id === locale) ?? LOCALE_OPTIONS[0];

  return (
    <div className="relative">
      <button
        type="button"
        title={t("nav.language")}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className={cn(
          "flex shrink-0 items-center gap-1.5 rounded-lg px-2 py-1 text-[11.5px] transition",
          open ? "bg-raised text-fg" : "text-fg-muted hover:bg-raised hover:text-fg",
        )}
      >
        <Languages size={13} />
        <span className="hidden sm:inline">{current.shortLabel}</span>
      </button>
      {open && (
        <>
          <div className="fixed inset-0 z-40" onClick={() => setOpen(false)} aria-hidden />
          <div className="absolute right-0 top-full z-50 mt-1.5 w-36 overflow-hidden rounded-xl border border-line-strong/70 bg-panel py-1 shadow-2xl">
            <div role="menu" aria-label={t("nav.language")}>
              {LOCALE_OPTIONS.map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  role="menuitemradio"
                  aria-checked={opt.id === locale}
                  onClick={() => {
                    setLocale(opt.id);
                    setOpen(false);
                  }}
                  className={cn(
                    "flex w-full items-center justify-between gap-2 px-3.5 py-2 text-left text-[13px] transition hover:bg-raised",
                    opt.id === locale ? "text-fg" : "text-fg-secondary",
                  )}
                >
                  <span>{opt.label}</span>
                  {opt.id === locale && <Check size={14} className="shrink-0 text-accent" aria-hidden />}
                </button>
              ))}
            </div>
          </div>
        </>
      )}
    </div>
  );
}
