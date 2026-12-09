"use client";

import { useEffect, useSyncExternalStore } from "react";
import {
  APPEARANCE_EVENT,
  APPEARANCE_STORAGE_KEY,
  DEFAULT_APPEARANCE_PREFS,
  WALLPAPER_STORAGE_KEY,
  applyAppearance,
  readAppearancePrefs,
  readCustomWallpaper,
  type AppearancePrefs,
} from "@/lib/appearance";

let cachedPrefsRaw: string | null | undefined;
let cachedPrefs: AppearancePrefs = DEFAULT_APPEARANCE_PREFS;

function getPrefsSnapshot(): AppearancePrefs {
  if (typeof window === "undefined") return DEFAULT_APPEARANCE_PREFS;
  let raw: string | null = null;
  try {
    raw = window.localStorage.getItem(APPEARANCE_STORAGE_KEY);
  } catch {
    return cachedPrefs;
  }
  if (raw !== cachedPrefsRaw) {
    cachedPrefsRaw = raw;
    cachedPrefs = readAppearancePrefs();
  }
  return cachedPrefs;
}

function getServerPrefsSnapshot(): AppearancePrefs {
  return DEFAULT_APPEARANCE_PREFS;
}

function getWallpaperSnapshot(): string | null {
  if (typeof window === "undefined") return null;
  return readCustomWallpaper();
}

function getServerWallpaperSnapshot(): string | null {
  return null;
}

function subscribeAppearance(cb: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  const onStorage = (e: StorageEvent) => {
    if (e.key === APPEARANCE_STORAGE_KEY || e.key === WALLPAPER_STORAGE_KEY) cb();
  };
  window.addEventListener(APPEARANCE_EVENT, cb);
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener(APPEARANCE_EVENT, cb);
    window.removeEventListener("storage", onStorage);
  };
}

/** Reactive, hydration-safe subscription to persisted appearance & glass prefs. */
export function useAppearancePrefs(): AppearancePrefs {
  return useSyncExternalStore(subscribeAppearance, getPrefsSnapshot, getServerPrefsSnapshot);
}

/** Reactive, hydration-safe subscription to the locally stored custom wallpaper. */
export function useCustomWallpaper(): string | null {
  return useSyncExternalStore(subscribeAppearance, getWallpaperSnapshot, getServerWallpaperSnapshot);
}

/**
 * Syncs appearance tokens onto `<html>` and drives lightweight GPU pointer
 * glare coordinates (`--glare-x`, `--glare-y`) on `[data-glass-glare]` cards.
 *
 * Adapted from elysia395/dsh-wallpaper-engine's `glass-optics.js`:
 *   - Passive pointermove + single rAF write pass
 *   - Skips touch pointers, reduced-motion, solid mode, and hidden tabs
 *   - Never touches reading-dense containers (settings prose stays calm)
 */
export function useAppearanceRuntime(): {
  prefs: AppearancePrefs;
  wallpaper: string | null;
} {
  const prefs = useAppearancePrefs();
  const wallpaper = useCustomWallpaper();

  useEffect(() => {
    applyAppearance(prefs);
  }, [prefs]);

  useEffect(() => {
    if (typeof window === "undefined" || typeof document === "undefined") return;
    if (prefs.glass === "solid" || !prefs.glare || prefs.motion === "reduced") return;
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;

    let raf = 0;
    let point: [number, number] | null = null;
    const activeEls = new Set<HTMLElement>();

    const clearAll = () => {
      for (const el of activeEls) {
        el.style.removeProperty("--glare-x");
        el.style.removeProperty("--glare-y");
      }
      activeEls.clear();
    };

    const paint = () => {
      raf = 0;
      if (document.hidden || !point) return;
      const [px, py] = point;
      const targets = document.querySelectorAll<HTMLElement>("[data-glass-glare]");
      const nextActive = new Set<HTMLElement>();
      for (const el of targets) {
        const rect = el.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) continue;
        const x = px - rect.left;
        const y = py - rect.top;
        const near = x > -180 && x < rect.width + 180 && y > -140 && y < rect.height + 140;
        if (near) {
          el.style.setProperty("--glare-x", `${Math.round(x)}px`);
          el.style.setProperty("--glare-y", `${Math.round(y)}px`);
          nextActive.add(el);
        } else if (activeEls.has(el)) {
          el.style.removeProperty("--glare-x");
          el.style.removeProperty("--glare-y");
        }
      }
      for (const prev of activeEls) {
        if (!nextActive.has(prev) && prev.isConnected) {
          prev.style.removeProperty("--glare-x");
          prev.style.removeProperty("--glare-y");
        }
      }
      activeEls.clear();
      for (const el of nextActive) activeEls.add(el);
    };

    const onMove = (e: PointerEvent) => {
      if (e.pointerType === "touch") return;
      point = [e.clientX, e.clientY];
      if (!raf) raf = window.requestAnimationFrame(paint);
    };

    const onLeave = () => {
      point = null;
      if (raf) {
        window.cancelAnimationFrame(raf);
        raf = 0;
      }
      clearAll();
    };

    document.addEventListener("pointermove", onMove, { passive: true });
    document.addEventListener("pointerleave", onLeave, { passive: true });
    window.addEventListener("blur", onLeave);

    return () => {
      if (raf) window.cancelAnimationFrame(raf);
      document.removeEventListener("pointermove", onMove);
      document.removeEventListener("pointerleave", onLeave);
      window.removeEventListener("blur", onLeave);
      clearAll();
    };
  }, [prefs.glass, prefs.glare, prefs.motion]);

  return { prefs, wallpaper };
}
