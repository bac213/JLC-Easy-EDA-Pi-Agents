/**
 * Thinking-effort ladder, weakest → strongest.
 *
 * pi treats `xhigh` and `max` as opt-in: `getAvailableThinkingLevels` only
 * reports them for models whose provider maps them. The console keeps the whole
 * ladder visible and lets pi reject what the current model cannot do, rather
 * than hiding a level the user asked for.
 *
 * Level names are product terms and stay untranslated — Off … XHigh, Max — so
 * what the console shows is exactly what pi and the model providers call them.
 */
export const THINKING_LEVELS = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;

export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

const NAMES: Record<ThinkingLevel, string> = {
  off: "Off",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "XHigh",
  max: "Max",
};

export function isThinkingLevel(v: string): v is ThinkingLevel {
  return (THINKING_LEVELS as readonly string[]).includes(v);
}

/** Name for a level; unknown ids fall through so nothing is hidden. */
export function thinkingLabel(level: string | null | undefined, isZh: boolean): string {
  if (!level) return isZh ? "默认" : "Default";
  return NAMES[level as ThinkingLevel] ?? level;
}

/** Canonical order first; ids we do not know keep their given order at the end. */
export function orderThinkingLevels(levels: readonly string[]): string[] {
  const known = THINKING_LEVELS.filter((lv) => levels.includes(lv));
  const unknown = levels.filter((lv) => !isThinkingLevel(lv));
  return [...known, ...unknown];
}

/** pi's reported levels widened to the full ladder. */
export function mergeThinkingLevels(reported: readonly string[] | null | undefined): string[] {
  return orderThinkingLevels([...(reported ?? []), ...THINKING_LEVELS]);
}
