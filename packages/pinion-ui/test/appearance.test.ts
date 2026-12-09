/**
 * Appearance, Liquid Glass & Motion system tests:
 * prefs parsing/clamping, preset tuning, wallpaper validation, DOM token
 * application, pre-paint boot script, and SSR rendering of settings/backdrop.
 */
import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import {
  APPEARANCE_STORAGE_KEY,
  DEFAULT_APPEARANCE_PREFS,
  GLASS_PRESET_TUNING,
  WALLPAPER_STORAGE_KEY,
  appearanceBootScript,
  applyAppearance,
  parseAppearancePrefs,
  readAppearancePrefs,
  readCustomWallpaper,
  withGlassPreset,
  writeAppearancePrefs,
  writeCustomWallpaper,
} from "@/lib/appearance";
import { AmbientBackdrop } from "@/components/AmbientBackdrop";
import { AppearanceSettingsSection } from "@/components/AppearanceSettingsSection";
import { SettingsModal } from "@/components/SettingsModal";

function fakeStorage(initial: Record<string, string> = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => {
      map.set(k, v);
    },
    removeItem: (k: string) => {
      map.delete(k);
    },
    map,
  };
}

function fakeTarget() {
  const attrs = new Map<string, string>();
  const props = new Map<string, string>();
  return {
    setAttribute: (n: string, v: string) => {
      attrs.set(n, v);
    },
    style: {
      setProperty: (n: string, v: string) => {
        props.set(n, v);
      },
    },
    attrs,
    props,
  };
}

describe("appearance preferences", () => {
  test("parseAppearancePrefs clamps values and falls back safely", () => {
    expect(parseAppearancePrefs(null)).toEqual(DEFAULT_APPEARANCE_PREFS);
    expect(parseAppearancePrefs("{broken")).toEqual(DEFAULT_APPEARANCE_PREFS);
    const parsed = parseAppearancePrefs(
      JSON.stringify({
        glass: "frosted",
        blur: 999,
        opacity: 0.1,
        glare: false,
        backdrop: "jade",
        backdropDim: 5,
        motion: "reduced",
      }),
    );
    expect(parsed).toEqual({
      glass: "frosted",
      blur: 32,
      opacity: 0.45,
      glare: false,
      backdrop: "jade",
      backdropDim: 0.8,
      motion: "reduced",
      smoothStream: true,
      smoothInput: true,
    });
  });

  test("withGlassPreset updates blur, opacity, and glare to preset tuning", () => {
    const solid = withGlassPreset(DEFAULT_APPEARANCE_PREFS, "solid");
    expect(solid.glass).toBe("solid");
    expect(solid.blur).toBe(0);
    expect(solid.opacity).toBe(1);
    expect(solid.glare).toBe(false);

    const crystal = withGlassPreset(solid, "crystal");
    expect(crystal.blur).toBe(GLASS_PRESET_TUNING.crystal.blur);
    expect(crystal.opacity).toBe(GLASS_PRESET_TUNING.crystal.opacity);
    expect(crystal.glare).toBe(true);
  });

  test("storage round-trips preferences and validates custom wallpaper data URLs", () => {
    const storage = fakeStorage();
    const custom = { ...DEFAULT_APPEARANCE_PREFS, backdrop: "rose" as const, blur: 24 };
    writeAppearancePrefs(custom, storage);
    expect(storage.map.has(APPEARANCE_STORAGE_KEY)).toBe(true);
    expect(readAppearancePrefs(storage)).toEqual(custom);

    expect(writeCustomWallpaper("https://evil.example/a.png", storage)).toBe(false);
    expect(readCustomWallpaper(storage)).toBeNull();

    const sample = "data:image/webp;base64,UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=";
    expect(writeCustomWallpaper(sample, storage)).toBe(true);
    expect(storage.map.get(WALLPAPER_STORAGE_KEY)).toBe(sample);
    expect(readCustomWallpaper(storage)).toBe(sample);

    expect(writeCustomWallpaper(null, storage)).toBe(true);
    expect(readCustomWallpaper(storage)).toBeNull();
  });

  test("applyAppearance maps glass, backdrop, and motion to DOM attributes & CSS vars", () => {
    const el = fakeTarget();
    applyAppearance(DEFAULT_APPEARANCE_PREFS, el);
    expect(el.attrs.get("data-glass")).toBe("liquid");
    expect(el.attrs.get("data-backdrop")).toBe("aurora");
    expect(el.attrs.get("data-motion")).toBe("full");
    expect(el.attrs.get("data-glare")).toBe("on");
    expect(el.props.get("--glass-blur")).toBe("18px");
    expect(el.props.get("--glass-alpha")).toBe("72%");
    expect(el.props.get("--glass-saturate")).toBe("1.75");

    // Solid disables blur & pointer glare and locks opacity to 100%
    applyAppearance(withGlassPreset(DEFAULT_APPEARANCE_PREFS, "solid"), el);
    expect(el.attrs.get("data-glare")).toBe("off");
    expect(el.props.get("--glass-blur")).toBe("0px");
    expect(el.props.get("--glass-alpha")).toBe("100%");

    // Reduced motion disables pointer glare even in liquid mode
    applyAppearance({ ...DEFAULT_APPEARANCE_PREFS, motion: "reduced" }, el);
    expect(el.attrs.get("data-motion")).toBe("reduced");
    expect(el.attrs.get("data-glare")).toBe("off");
  });

  test("appearanceBootScript is guarded and references the storage key", () => {
    const script = appearanceBootScript();
    expect(script).toContain(APPEARANCE_STORAGE_KEY);
    expect(script).toContain("data-glass");
    expect(script).toContain("try{");
  });
});

describe("appearance UI rendering", () => {
  test("AmbientBackdrop renders procedural ambient orbs by default", () => {
    const html = renderToString(createElement(AmbientBackdrop));
    expect(html).toContain('data-ambient-backdrop="aurora"');
    expect(html).toContain("ambient-orb-1");
  });

  test("AppearanceSettingsSection exposes glass presets, backdrop moods, and motion toggle", () => {
    const html = renderToString(createElement(AppearanceSettingsSection));
    expect(html).toContain("液态玻璃");
    expect(html).toContain("柔雾磨砂");
    expect(html).toContain("翠色晨纱");
    expect(html).toContain("暮色蔷薇");
    expect(html).toContain("完整动效");
    expect(html).toContain("柔和减动效");
  });

  test("SettingsModal includes the dedicated Appearance navigation section", () => {
    const html = renderToString(createElement(SettingsModal, { onClose: () => {} }));
    expect(html).toContain("外观与动效");
    expect(html).toContain("glass-modal");
  });
});
