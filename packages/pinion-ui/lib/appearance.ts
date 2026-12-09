/**
 * Appearance, Liquid Glass & Motion preferences (isomorphic — safe for SSR,
 * client components, and unit tests).
 *
 * Inspired by:
 *   - elysia395/dsh-wallpaper-engine (MIT): multi-tier frosted liquid glass
 *     with readability floor, saturate(1.7+), specular rims, and pointer glare.
 *   - Nwflower/dsh-claude-style (MIT): calibrated motion tokens and an explicit
 *     Full / Reduced motion toggle alongside prefers-reduced-motion.
 */

export type GlassPreset = "liquid" | "frosted" | "crystal" | "solid";
export type BackdropPreset = "aurora" | "obsidian" | "jade" | "rose" | "minimal" | "custom";
export type MotionMode = "full" | "reduced";

export interface AppearancePrefs {
  glass: GlassPreset;
  /** Backdrop blur radius in CSS px (0–32). */
  blur: number;
  /** Surface readability opacity floor (0.45–1). */
  opacity: number;
  /** Interactive pointer specular highlight on key glass cards. */
  glare: boolean;
  /** Built-in ambient backdrop or user-uploaded custom wallpaper. */
  backdrop: BackdropPreset;
  /** Dim veil intensity over custom/ambient backdrop (0–0.8). */
  backdropDim: number;
  /** Animation choreography level. */
  motion: MotionMode;
  /** Smooth adaptive streaming text pacer + character fade-in reveal. */
  smoothStream: boolean;
  /** Smooth gliding composer caret + fluid textarea resize & send lift. */
  smoothInput: boolean;
}

export const APPEARANCE_STORAGE_KEY = "pinion.appearance";
export const WALLPAPER_STORAGE_KEY = "pinion.wallpaper";
export const APPEARANCE_EVENT = "pinion:appearance-changed";

export const GLASS_PRESET_TUNING: Record<
  GlassPreset,
  { blur: number; opacity: number; saturate: number; glare: boolean }
> = {
  liquid: { blur: 18, opacity: 0.72, saturate: 1.75, glare: true },
  frosted: { blur: 26, opacity: 0.84, saturate: 1.5, glare: true },
  crystal: { blur: 12, opacity: 0.58, saturate: 1.9, glare: true },
  solid: { blur: 0, opacity: 1, saturate: 1, glare: false },
};

export const DEFAULT_APPEARANCE_PREFS: AppearancePrefs = {
  glass: "liquid",
  blur: GLASS_PRESET_TUNING.liquid.blur,
  opacity: GLASS_PRESET_TUNING.liquid.opacity,
  glare: true,
  backdrop: "aurora",
  backdropDim: 0.24,
  motion: "full",
  smoothStream: true,
  smoothInput: true,
};

const VALID_GLASS = new Set<GlassPreset>(["liquid", "frosted", "crystal", "solid"]);
const VALID_BACKDROP = new Set<BackdropPreset>([
  "aurora",
  "obsidian",
  "jade",
  "rose",
  "minimal",
  "custom",
]);
const VALID_MOTION = new Set<MotionMode>(["full", "reduced"]);

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?: (key: string) => void;
}

function defaultStorage(): StorageLike | null {
  try {
    return (globalThis as { localStorage?: StorageLike }).localStorage ?? null;
  } catch {
    return null;
  }
}

function clamp(n: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, n));
}

export function parseAppearancePrefs(raw: string | null | undefined): AppearancePrefs {
  if (!raw) return { ...DEFAULT_APPEARANCE_PREFS };
  try {
    const parsed = JSON.parse(raw) as Partial<Record<keyof AppearancePrefs, unknown>>;
    if (!parsed || typeof parsed !== "object") return { ...DEFAULT_APPEARANCE_PREFS };
    const glass =
      typeof parsed.glass === "string" && VALID_GLASS.has(parsed.glass as GlassPreset)
        ? (parsed.glass as GlassPreset)
        : DEFAULT_APPEARANCE_PREFS.glass;
    const tuning = GLASS_PRESET_TUNING[glass];
    const blur =
      typeof parsed.blur === "number" && Number.isFinite(parsed.blur)
        ? Math.round(clamp(parsed.blur, 0, 32))
        : tuning.blur;
    const opacity =
      typeof parsed.opacity === "number" && Number.isFinite(parsed.opacity)
        ? Math.round(clamp(parsed.opacity, 0.45, 1) * 100) / 100
        : tuning.opacity;
    const glare = typeof parsed.glare === "boolean" ? parsed.glare : tuning.glare;
    const backdrop =
      typeof parsed.backdrop === "string" && VALID_BACKDROP.has(parsed.backdrop as BackdropPreset)
        ? (parsed.backdrop as BackdropPreset)
        : DEFAULT_APPEARANCE_PREFS.backdrop;
    const backdropDim =
      typeof parsed.backdropDim === "number" && Number.isFinite(parsed.backdropDim)
        ? Math.round(clamp(parsed.backdropDim, 0, 0.8) * 100) / 100
        : DEFAULT_APPEARANCE_PREFS.backdropDim;
    const motion =
      typeof parsed.motion === "string" && VALID_MOTION.has(parsed.motion as MotionMode)
        ? (parsed.motion as MotionMode)
        : DEFAULT_APPEARANCE_PREFS.motion;
    const smoothStream =
      typeof parsed.smoothStream === "boolean"
        ? parsed.smoothStream
        : DEFAULT_APPEARANCE_PREFS.smoothStream;
    const smoothInput =
      typeof parsed.smoothInput === "boolean"
        ? parsed.smoothInput
        : DEFAULT_APPEARANCE_PREFS.smoothInput;
    return { glass, blur, opacity, glare, backdrop, backdropDim, motion, smoothStream, smoothInput };
  } catch {
    return { ...DEFAULT_APPEARANCE_PREFS };
  }
}

/** Build a new prefs snapshot applying a glass preset's tuned defaults. */
export function withGlassPreset(prefs: AppearancePrefs, glass: GlassPreset): AppearancePrefs {
  const tuning = GLASS_PRESET_TUNING[glass];
  return {
    ...prefs,
    glass,
    blur: tuning.blur,
    opacity: tuning.opacity,
    glare: tuning.glare,
  };
}

export function readAppearancePrefs(storage: StorageLike | null = defaultStorage()): AppearancePrefs {
  if (!storage) return { ...DEFAULT_APPEARANCE_PREFS };
  try {
    return parseAppearancePrefs(storage.getItem(APPEARANCE_STORAGE_KEY));
  } catch {
    return { ...DEFAULT_APPEARANCE_PREFS };
  }
}

function notifyAppearanceChanged(): void {
  if (typeof window !== "undefined") {
    try {
      window.dispatchEvent(new CustomEvent(APPEARANCE_EVENT));
    } catch {
      /* ignore */
    }
  }
}

export function writeAppearancePrefs(
  prefs: AppearancePrefs,
  storage: StorageLike | null = defaultStorage(),
): void {
  const normalized = parseAppearancePrefs(JSON.stringify(prefs));
  if (storage) {
    try {
      storage.setItem(APPEARANCE_STORAGE_KEY, JSON.stringify(normalized));
    } catch {
      /* private mode / quota */
    }
  }
  notifyAppearanceChanged();
}

export function readCustomWallpaper(storage: StorageLike | null = defaultStorage()): string | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(WALLPAPER_STORAGE_KEY);
    if (!raw || !raw.startsWith("data:image/")) return null;
    return raw;
  } catch {
    return null;
  }
}

export function writeCustomWallpaper(
  dataUrl: string | null,
  storage: StorageLike | null = defaultStorage(),
): boolean {
  if (!storage) return false;
  try {
    if (!dataUrl) {
      if (storage.removeItem) storage.removeItem(WALLPAPER_STORAGE_KEY);
      else storage.setItem(WALLPAPER_STORAGE_KEY, "");
    } else {
      if (!dataUrl.startsWith("data:image/")) return false;
      storage.setItem(WALLPAPER_STORAGE_KEY, dataUrl);
    }
    notifyAppearanceChanged();
    return true;
  } catch {
    return false;
  }
}

export interface StyleTarget {
  setAttribute(name: string, value: string): void;
  style: {
    setProperty(name: string, value: string): void;
  };
}

/**
 * Push glass, backdrop and motion tokens onto `<html>` so pure CSS rules
 * respond instantaneously with zero React cascade.
 */
export function applyAppearance(prefs: AppearancePrefs, target?: StyleTarget | null): void {
  const el =
    target ?? (typeof document !== "undefined" ? (document.documentElement as StyleTarget) : null);
  if (!el) return;
  const solid = prefs.glass === "solid";
  const tuning = GLASS_PRESET_TUNING[prefs.glass];
  const blurPx = solid ? 0 : Math.round(clamp(prefs.blur, 0, 32));
  const opacityPct = solid ? 100 : Math.round(clamp(prefs.opacity, 0.45, 1) * 100);
  const raisedPct = solid ? 100 : Math.min(96, opacityPct + 7);
  const popoverPct = solid ? 100 : Math.min(96, opacityPct + 12);
  const modalPct = solid ? 100 : Math.min(95, opacityPct + 10);
  const dimPct = Math.round(clamp(prefs.backdropDim, 0, 0.8) * 100);

  el.setAttribute("data-glass", prefs.glass);
  el.setAttribute("data-backdrop", prefs.backdrop);
  el.setAttribute("data-motion", prefs.motion);
  el.setAttribute("data-glare", !solid && prefs.glare && prefs.motion !== "reduced" ? "on" : "off");

  el.style.setProperty("--glass-blur", `${blurPx}px`);
  el.style.setProperty("--glass-blur-lg", `${Math.min(36, Math.round(blurPx * 1.25))}px`);
  el.style.setProperty("--glass-saturate", String(solid ? 1 : tuning.saturate));
  el.style.setProperty("--glass-alpha", `${opacityPct}%`);
  el.style.setProperty("--glass-alpha-raised", `${raisedPct}%`);
  el.style.setProperty("--glass-alpha-popover", `${popoverPct}%`);
  el.style.setProperty("--glass-alpha-modal", `${modalPct}%`);
  el.style.setProperty("--backdrop-dim", `${dimPct}%`);
}

/**
 * Inline blocking boot script for `app/layout.tsx` so persisted liquid-glass
 * and motion preferences apply before first paint without FOUC.
 */
export function appearanceBootScript(): string {
  return (
    `(function(){try{` +
    `var raw=localStorage.getItem(${JSON.stringify(APPEARANCE_STORAGE_KEY)});` +
    `if(!raw)return;` +
    `var p=JSON.parse(raw);if(!p||typeof p!=='object')return;` +
    `var el=document.documentElement;` +
    `var g=p.glass||'liquid';var solid=g==='solid';` +
    `var sat=g==='crystal'?1.9:g==='frosted'?1.5:solid?1:1.75;` +
    `var b=solid?0:Math.max(0,Math.min(32,Number(p.blur)||18));` +
    `var o=solid?100:Math.round(Math.max(0.45,Math.min(1,Number(p.opacity)||0.72))*100);` +
    `var d=Math.round(Math.max(0,Math.min(0.8,Number(p.backdropDim)||0.24))*100);` +
    `var m=p.motion==='reduced'?'reduced':'full';` +
    `el.setAttribute('data-glass',g);` +
    `el.setAttribute('data-backdrop',p.backdrop||'aurora');` +
    `el.setAttribute('data-motion',m);` +
    `el.setAttribute('data-glare',!solid&&p.glare!==false&&m!=='reduced'?'on':'off');` +
    `el.style.setProperty('--glass-blur',b+'px');` +
    `el.style.setProperty('--glass-blur-lg',Math.min(36,Math.round(b*1.25))+'px');` +
    `el.style.setProperty('--glass-saturate',String(sat));` +
    `el.style.setProperty('--glass-alpha',o+'%');` +
    `el.style.setProperty('--glass-alpha-raised',Math.min(96,o+7)+'%');` +
    `el.style.setProperty('--glass-alpha-popover',Math.min(96,o+12)+'%');` +
    `el.style.setProperty('--glass-alpha-modal',Math.min(95,o+10)+'%');` +
    `el.style.setProperty('--backdrop-dim',d+'%');` +
    `}catch(_){}})();`
  );
}

/**
 * Resize and compress a local image file in the browser so custom wallpapers
 * stay fast, crisp, and well within localStorage quota (~250–450 KB).
 */
export async function compressWallpaperFile(file: File): Promise<string> {
  if (!file.type.startsWith("image/")) {
    throw new Error("Please select an image file.");
  }
  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("Could not decode image."));
      el.src = objectUrl;
    });
    const maxEdge = 1600;
    const scale = Math.min(1, maxEdge / Math.max(img.naturalWidth || 1, img.naturalHeight || 1));
    const width = Math.max(1, Math.round(img.naturalWidth * scale));
    const height = Math.max(1, Math.round(img.naturalHeight * scale));
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("Canvas context unavailable.");
    ctx.drawImage(img, 0, 0, width, height);
    // Prefer WebP when supported for ~35% smaller footprint; fall back to JPEG.
    const webp = canvas.toDataURL("image/webp", 0.82);
    if (webp.startsWith("data:image/webp") && webp.length < 1_800_000) return webp;
    const jpeg = canvas.toDataURL("image/jpeg", 0.82);
    if (jpeg.length < 1_800_000) return jpeg;
    return canvas.toDataURL("image/jpeg", 0.65);
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}
