/**
 * Pure math and DOM-range utilities for Claude-style smooth streaming output:
 *   1. Adaptive rAF character pacer (turns bursty SSE chunks into silky steady flow
 *      while respecting UTF-16 surrogate pairs so CJK & emoji never split).
 *   2. Zero-DOM-mutation character fade-in via CSS Custom Highlight API
 *      (`CSS.highlights`), inspired by Nwflower/dsh-claude-style (MIT).
 */

/** Number of discrete opacity buckets for `::highlight(pinion-reveal-0..N-1)`. */
export const REVEAL_STEPS = 8;
/** Total fade-in duration for each newly revealed character (ms). */
export const REVEAL_DURATION_MS = 240;
/** Highlight name prefix registered in `CSS.highlights` and `app/globals.css`. */
export const REVEAL_HIGHLIGHT_PREFIX = "pinion-reveal-";
/** Skip character fade-in when a massive burst arrives in a single frame. */
export const REVEAL_BURST_LIMIT = 600;

/**
 * Advance a UTF-16 code-unit length by `count` without stopping in the middle
 * of a surrogate pair (emoji, extended CJK, math symbols).
 */
export function snapCodePointBoundary(text: string, index: number): number {
  const clamped = Math.max(0, Math.min(text.length, Math.floor(index)));
  if (clamped > 0 && clamped < text.length) {
    const prev = text.charCodeAt(clamped - 1);
    const curr = text.charCodeAt(clamped);
    // High surrogate (0xD800–0xDBFF) followed by low surrogate (0xDC00–0xDFFF)
    if (prev >= 0xd800 && prev <= 0xdbff && curr >= 0xdc00 && curr <= 0xdfff) {
      return clamped + 1;
    }
  }
  return clamped;
}

/**
 * Compute the next displayed character length given the current shown length,
 * received target string, elapsed frame time `dtMs`, and whether the stream
 * is still open.
 *
 * Uses a smooth velocity floor + proportional backlog catch-up so:
 *   - Small bursts flow at a calm, readable silk rhythm (~45 chars/sec)
 *   - Fast providers accelerate smoothly to stay within ~120ms of live text
 *   - Huge backlog spikes (e.g., tab wake-up) snap cleanly instead of lagging
 *   - When `settling` (stream just ended), drains remaining tail briskly
 */
export function stepSmoothReveal(
  shownLen: number,
  targetText: string,
  dtMs: number,
  settling = false,
): number {
  const targetLen = targetText.length;
  if (shownLen >= targetLen) return targetLen;
  const backlog = targetLen - shownLen;
  // Huge jump (e.g. tab resumed or big paste) -> snap immediately.
  if (backlog > 900) return targetLen;

  const dtSec = Math.min(0.064, Math.max(0.004, dtMs / 1000));
  const baseRate = settling ? 140 : 48; // chars / sec minimum rhythm
  const catchupGain = settling ? 22 : 12.5; // proportional backlog drain
  const step = Math.max(1, Math.round((baseRate + backlog * catchupGain) * dtSec));
  const next = Math.min(targetLen, shownLen + step);
  return snapCodePointBoundary(targetText, next);
}

/**
 * Map a character age (`now - bornAt`) into a highlight bucket `0 .. REVEAL_STEPS - 1`,
 * or `-1` once the fade has completed.
 */
export function revealBucket(ageMs: number, durationMs = REVEAL_DURATION_MS): number {
  if (ageMs < 0) return 0;
  if (ageMs >= durationMs) return -1;
  return Math.min(REVEAL_STEPS - 1, Math.floor((ageMs / durationMs) * REVEAL_STEPS));
}

export interface TextSlice {
  node: Text;
  start: number;
  end: number;
}

/**
 * Walk every visible `Text` node inside `root` in document order and return
 * their cumulative character offsets. Used to locate newly appended tail text
 * for `StaticRange` fade-in without modifying the React-owned DOM.
 */
export function collectTextSlices(root: Node): { slices: TextSlice[]; totalLength: number } {
  const slices: TextSlice[] = [];
  let cursor = 0;
  const doc = root.ownerDocument ?? (typeof document !== "undefined" ? document : null);
  if (!doc || typeof doc.createTreeWalker !== "function") {
    return { slices, totalLength: 0 };
  }
  const showText = typeof NodeFilter !== "undefined" ? NodeFilter.SHOW_TEXT : 4;
  const walker = doc.createTreeWalker(root, showText);
  let node = walker.nextNode();
  while (node) {
    const text = node as Text;
    const len = text.data.length;
    if (len > 0) {
      slices.push({ node: text, start: cursor, end: cursor + len });
      cursor += len;
    }
    node = walker.nextNode();
  }
  return { slices, totalLength: cursor };
}

/**
 * Build `StaticRange` objects covering `[fromOffset, toOffset)` across a list
 * of collected `TextSlice`s. Safe across inline boundaries (`<strong>`, `<code>`,
 * syntax-highlight spans, etc.).
 */
export function rangesForSpan(
  slices: readonly TextSlice[],
  fromOffset: number,
  toOffset: number,
): StaticRange[] {
  if (toOffset <= fromOffset || typeof StaticRange === "undefined") return [];
  const out: StaticRange[] = [];
  for (const s of slices) {
    if (s.end <= fromOffset) continue;
    if (s.start >= toOffset) break;
    const startOffset = Math.max(0, fromOffset - s.start);
    const endOffset = Math.min(s.node.data.length, toOffset - s.start);
    if (endOffset > startOffset) {
      out.push(
        new StaticRange({
          startContainer: s.node,
          startOffset,
          endContainer: s.node,
          endOffset,
        }),
      );
    }
  }
  return out;
}

/** Feature-detect CSS Custom Highlight API safely (Chromium 105+, Safari 17.2+, FF 140+). */
export function supportsCustomHighlights(): boolean {
  if (typeof window === "undefined") return false;
  const css = (globalThis as { CSS?: { highlights?: unknown } }).CSS;
  return (
    Boolean(css && css.highlights) &&
    typeof Highlight !== "undefined" &&
    typeof StaticRange !== "undefined"
  );
}
