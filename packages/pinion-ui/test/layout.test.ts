import { describe, expect, test } from "bun:test";
import {
  CHAT_MIN_PX,
  CHAT_MIN_RATIO,
  MD_BREAKPOINT_PX,
  MOBILE_QUERY,
  RIGHT_PANEL_MAX_RATIO,
  RIGHT_PANEL_MIN_PX,
  SIDEBAR_DOCKED_LG_PX,
  SIDEBAR_DOCKED_PX,
  chatMinWidth,
  clampRightPanelWidth,
  dockedSidebarWidth,
  maxRightPanelWidth,
  loadCollapsedPaths,
  loadFileViewPreference,
  loadRightPanelWidth,
  nextSidebarUser,
  saveCollapsedPaths,
  saveFileViewPreference,
  saveRightPanelWidth,
  sidebarTranslateClass,
} from "@/lib/layout";

describe("layout breakpoints", () => {
  test("mobile query matches Tailwind's md breakpoint", () => {
    expect(MD_BREAKPOINT_PX).toBe(768);
    expect(MOBILE_QUERY).toBe("(max-width: 767px)");
  });
});

describe("sidebar visibility (hydration-safe tri-state)", () => {
  test("undecided state defers to CSS: drawer hidden on mobile, panel shown from md up", () => {
    expect(sidebarTranslateClass(null)).toBe("-translate-x-full md:translate-x-0");
  });

  test("explicit open/close wins on every breakpoint", () => {
    expect(sidebarTranslateClass(true)).toBe("translate-x-0");
    expect(sidebarTranslateClass(false)).toBe("-translate-x-full md:hidden");
  });

  test("toggle flips effective openness", () => {
    expect(nextSidebarUser(null, true)).toBe(true); // mobile default closed -> open
    expect(nextSidebarUser(null, false)).toBe(false); // desktop default open -> close
    expect(nextSidebarUser(true, true)).toBe(false);
    expect(nextSidebarUser(false, false)).toBe(true);
  });
});

describe("file-browser view preference", () => {
  test("SSR-safe: list view when localStorage is unavailable", () => {
    expect(typeof localStorage).toBe("undefined");
    expect(loadFileViewPreference()).toBe("list");
  });

  test("round-trips gallery, ignores garbage", () => {
    const store = new Map<string, string>();
    (globalThis as unknown as Record<string, unknown>).localStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
    };
    try {
      saveFileViewPreference("gallery");
      expect(loadFileViewPreference()).toBe("gallery");
      saveFileViewPreference("list");
      expect(loadFileViewPreference()).toBe("list");
      store.set("pinion.files.view", "thumbnail");
      expect(loadFileViewPreference()).toBe("list");
    } finally {
      delete (globalThis as unknown as Record<string, unknown>).localStorage;
    }
  });
});

describe("right rail width", () => {
  test("the chat floor is a share of the window, never below the pixel floor", () => {
    expect(chatMinWidth(1920)).toBe(Math.round(1920 * CHAT_MIN_RATIO));
    expect(chatMinWidth(1280)).toBe(CHAT_MIN_PX); // 24% is under the pixel floor
    expect(chatMinWidth(Number.NaN)).toBe(CHAT_MIN_PX);
  });

  test("the ceiling leaves the sidebar and a usable conversation", () => {
    expect(dockedSidebarWidth(1920)).toBe(SIDEBAR_DOCKED_LG_PX);
    expect(dockedSidebarWidth(900)).toBe(SIDEBAR_DOCKED_PX);
    // A 1920 window gives the rail about 60% of the width — the chat column
    // keeps a quarter of it and the sidebar its 300px.
    expect(maxRightPanelWidth(1920)).toBe(1920 - SIDEBAR_DOCKED_LG_PX - chatMinWidth(1920));
    expect(maxRightPanelWidth(1920) / 1920).toBeGreaterThan(0.58);
    expect(maxRightPanelWidth(1920)).toBeLessThanOrEqual(Math.round(1920 * RIGHT_PANEL_MAX_RATIO));
    // An ultra-wide window stops at the window share instead.
    expect(maxRightPanelWidth(3840)).toBe(Math.round(3840 * RIGHT_PANEL_MAX_RATIO));
    expect(maxRightPanelWidth(1440)).toBe(1440 - SIDEBAR_DOCKED_LG_PX - chatMinWidth(1440));
    expect(maxRightPanelWidth(1130)).toBe(1130 - SIDEBAR_DOCKED_LG_PX - chatMinWidth(1130));
    expect(maxRightPanelWidth(1000)).toBe(1000 - SIDEBAR_DOCKED_PX - chatMinWidth(1000));
    // Too small to honour the chat floor: the rail keeps its own minimum.
    expect(maxRightPanelWidth(900)).toBe(RIGHT_PANEL_MIN_PX);
    expect(maxRightPanelWidth(700)).toBe(RIGHT_PANEL_MIN_PX);
    expect(maxRightPanelWidth(Number.NaN)).toBe(RIGHT_PANEL_MIN_PX);
  });

  test("clamps a dragged width between the minimum and the room left over", () => {
    expect(clampRightPanelWidth(100, 1440)).toBe(RIGHT_PANEL_MIN_PX);
    expect(clampRightPanelWidth(600, 1440)).toBe(600);
    // A drag far past the divider stops at the ceiling, never at the window edge.
    expect(clampRightPanelWidth(5000, 1920)).toBe(maxRightPanelWidth(1920));
    expect(clampRightPanelWidth(5000, 1440)).toBe(maxRightPanelWidth(1440));
    expect(clampRightPanelWidth(5000, 1130)).toBe(maxRightPanelWidth(1130));
    // A tiny viewport never drops below the minimum.
    expect(clampRightPanelWidth(640, 200)).toBe(RIGHT_PANEL_MIN_PX);
    expect(clampRightPanelWidth(Number.NaN, 1440)).toBe(RIGHT_PANEL_MIN_PX);
  });

  test("SSR-safe: null when localStorage is unavailable", () => {
    expect(typeof localStorage).toBe("undefined");
    expect(loadRightPanelWidth()).toBeNull();
    expect(() => saveRightPanelWidth(640)).not.toThrow();
  });

  test("round-trips a width, ignores garbage, and resets", () => {
    const store = new Map<string, string>();
    (globalThis as unknown as Record<string, unknown>).localStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    };
    try {
      expect(loadRightPanelWidth()).toBeNull();
      saveRightPanelWidth(640);
      expect(loadRightPanelWidth()).toBe(640);
      store.set("pinion.rightPanel.width", "wide");
      expect(loadRightPanelWidth()).toBeNull();
      store.set("pinion.rightPanel.width", "120");
      expect(loadRightPanelWidth()).toBeNull(); // below the minimum
      saveRightPanelWidth(null);
      expect(loadRightPanelWidth()).toBeNull();
    } finally {
      delete (globalThis as unknown as Record<string, unknown>).localStorage;
    }
  });
});

describe("collapsed-projects persistence", () => {
  test("SSR-safe: empty set when localStorage is unavailable", () => {
    expect(typeof localStorage).toBe("undefined");
    expect(loadCollapsedPaths()).toEqual(new Set());
  });

  test("round-trips through localStorage, ignores garbage", () => {
    const store = new Map<string, string>();
    (globalThis as unknown as Record<string, unknown>).localStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
    };
    try {
      expect(loadCollapsedPaths()).toEqual(new Set());
      saveCollapsedPaths(new Set(["/a", "/b"]));
      expect(loadCollapsedPaths()).toEqual(new Set(["/a", "/b"]));
      store.set("pinion.project.collapsed", "not-json{{{");
      expect(loadCollapsedPaths()).toEqual(new Set());
    } finally {
      delete (globalThis as unknown as Record<string, unknown>).localStorage;
    }
  });
});
