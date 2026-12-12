/**
 * Responsive layout contract (single source of truth).
 *
 * - Tailwind's `md` breakpoint (min-width 768px) is the boundary between the
 *   mobile drawer sidebar and the static desktop sidebar.
 * - CSS uses `md:` variants; JS uses `MOBILE_QUERY` with `useMediaQuery`
 *   (see hooks/useMediaQuery.ts). Keep the two in sync — covered by
 *   test/layout.test.ts.
 *
 * Hydration rule: the *initial* sidebar visibility must be identical in SSR
 * HTML and the first client render, so it is owned by CSS, not JS.
 * Components keep a tri-state (`boolean | null`, `null` = "follow the CSS
 * default") and only apply explicit open/closed classes after the user
 * interacts. Never read `window`/`localStorage`/`matchMedia` during the
 * first render — hydrate such prefs inside `useEffect`.
 */
export const MD_BREAKPOINT_PX = 768;
export const MOBILE_QUERY = "(max-width: 767px)";

const COLLAPSED_KEY = "pinion.project.collapsed";
const FILE_VIEW_KEY = "pinion.files.view";

export type FileViewPreference = "list" | "gallery";

/** Translate classes for the sidebar drawer/panel (branch-pure, SSR-safe). */
export function sidebarTranslateClass(userOpen: boolean | null): string {
  if (userOpen == null) return "-translate-x-full md:translate-x-0";
  return userOpen ? "translate-x-0" : "-translate-x-full md:hidden";
}

/**
 * Toggle helper for event handlers only (viewport is known post-mount).
 * Flips the *effective* openness: the explicit state, or the CSS default
 * (closed on mobile, open on desktop) when undecided.
 */
export function nextSidebarUser(current: boolean | null, isMobile: boolean): boolean {
  return !(current ?? !isMobile);
}

/** Which rail owns the right-side slot (or none). */
export type RightPanelKind = "files" | "git" | "closed";

/**
 * The right rail hosts either Files or Git, never both: opening one closes
 * the other, and clicking the already-open one closes the rail.
 */
export function nextRightPanel(
  current: RightPanelKind,
  which: Exclude<RightPanelKind, "closed">,
): RightPanelKind {
  return current === which ? "closed" : which;
}

/** SSR-safe: empty set when localStorage is unavailable. */
export function loadCollapsedPaths(): Set<string> {
  try {
    if (typeof localStorage === "undefined") return new Set();
    const raw = localStorage.getItem(COLLAPSED_KEY);
    if (!raw) return new Set();
    const arr = JSON.parse(raw) as unknown;
    return new Set(
      Array.isArray(arr) ? arr.filter((x): x is string => typeof x === "string") : [],
    );
  } catch {
    return new Set();
  }
}

export function saveCollapsedPaths(paths: Set<string>): void {
  try {
    localStorage.setItem(COLLAPSED_KEY, JSON.stringify([...paths]));
  } catch {
    /* private mode etc. */
  }
}

/**
 * List/gallery preference for the file browser. The panel itself always
 * starts collapsed (never persisted); only the view mode is remembered.
 * SSR-safe: falls back to the list view without `localStorage`.
 */
export function loadFileViewPreference(): FileViewPreference {
  try {
    if (typeof localStorage === "undefined") return "list";
    return localStorage.getItem(FILE_VIEW_KEY) === "gallery" ? "gallery" : "list";
  } catch {
    return "list";
  }
}

export function saveFileViewPreference(view: FileViewPreference): void {
  try {
    localStorage.setItem(FILE_VIEW_KEY, view);
  } catch {
    /* private mode etc. */
  }
}

const RIGHT_PANEL_WIDTH_KEY = "pinion.rightPanel.width";

/**
 * Docked right rail limits.
 *
 * The rail shares its row with the sidebar and the conversation column, so a
 * plain "share of the window" ceiling let a wide drag — or a window that shrank
 * after the width was stored — squeeze the chat to a sliver. The ceiling is the
 * room left after the sidebar and a conversation that stays usable, and both
 * are proportional: the chat column does not need half the window, and a big
 * monitor should give the rail a wide share rather than a fixed pixel count.
 */
export const RIGHT_PANEL_MIN_PX = 320;
/** The rail never takes more than this share of the window, however wide it is. */
export const RIGHT_PANEL_MAX_RATIO = 0.62;
/** The conversation column keeps at least this share of the window… */
export const CHAT_MIN_RATIO = 0.24;
/** …and never less than this many pixels, however small the window is. */
export const CHAT_MIN_PX = 360;
/** Docked sidebar widths — keep in sync with Sidebar.tsx (`md:w-[280px] lg:w-[300px]`). */
export const SIDEBAR_DOCKED_PX = 280;
export const SIDEBAR_DOCKED_LG_PX = 300;
export const LG_BREAKPOINT_PX = 1024;

/** Width the docked sidebar takes at this viewport width. */
export function dockedSidebarWidth(viewportWidth: number): number {
  return viewportWidth >= LG_BREAKPOINT_PX ? SIDEBAR_DOCKED_LG_PX : SIDEBAR_DOCKED_PX;
}

/** Narrowest the conversation column may get while a rail is docked. */
export function chatMinWidth(viewportWidth: number): number {
  if (!Number.isFinite(viewportWidth)) return CHAT_MIN_PX;
  return Math.max(CHAT_MIN_PX, Math.round(viewportWidth * CHAT_MIN_RATIO));
}

/**
 * Widest docked rail that still leaves the sidebar and a usable conversation:
 * whichever of "the room left over" and "the window share" is smaller.
 * Falls back to the rail's own minimum when the window is too small to honour
 * the chat floor — a rail below its minimum is useless, a narrow chat is not.
 */
export function maxRightPanelWidth(viewportWidth: number): number {
  if (!Number.isFinite(viewportWidth)) return RIGHT_PANEL_MIN_PX;
  const room =
    Math.round(viewportWidth) - dockedSidebarWidth(viewportWidth) - chatMinWidth(viewportWidth);
  const share = Math.round(viewportWidth * RIGHT_PANEL_MAX_RATIO);
  return Math.max(RIGHT_PANEL_MIN_PX, Math.min(share, room));
}

/** Clamp a dragged width into the usable range for the current viewport. */
export function clampRightPanelWidth(width: number, viewportWidth: number): number {
  if (!Number.isFinite(width)) return RIGHT_PANEL_MIN_PX;
  return Math.min(Math.max(Math.round(width), RIGHT_PANEL_MIN_PX), maxRightPanelWidth(viewportWidth));
}

/**
 * SSR-safe: `null` (= follow the automatic width) when localStorage is
 * unavailable or holds garbage. The caller clamps it against the real viewport.
 */
export function loadRightPanelWidth(): number | null {
  try {
    if (typeof localStorage === "undefined") return null;
    const raw = localStorage.getItem(RIGHT_PANEL_WIDTH_KEY);
    if (!raw) return null;
    const value = Number(raw);
    return Number.isFinite(value) && value >= RIGHT_PANEL_MIN_PX ? value : null;
  } catch {
    return null;
  }
}

export function saveRightPanelWidth(width: number | null): void {
  try {
    if (typeof localStorage === "undefined") return;
    if (width === null) localStorage.removeItem(RIGHT_PANEL_WIDTH_KEY);
    else localStorage.setItem(RIGHT_PANEL_WIDTH_KEY, String(Math.round(width)));
  } catch {
    /* private mode etc. */
  }
}
