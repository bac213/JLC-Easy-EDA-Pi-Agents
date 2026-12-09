/**
 * Accurate `<textarea>` caret coordinate measurement using a cached offscreen
 * mirror div, adapted from Nwflower/dsh-claude-style's `caret-measure.ts` (MIT).
 *
 * Copies every style that affects glyph width or soft line-wrapping and keeps
 * trailing text after the caret inside the mirror so line wraps match native
 * browser layout pixel-for-pixel.
 */

export interface CaretMetrics {
  /** Left offset in px relative to the textarea's top-left border box. */
  x: number;
  /** Top offset in px relative to the textarea's top-left border box. */
  y: number;
  /** Caret bar height in px (derived from line-height / font-size). */
  height: number;
  /** Whether the caret falls inside the textarea's visible scroll viewport. */
  inView: boolean;
}

/** Every CSS property that affects glyph advance or line-wrapping inside a textarea. */
export const CARET_MIRROR_PROPERTIES = [
  "box-sizing",
  "direction",
  "font-family",
  "font-size",
  "font-size-adjust",
  "font-stretch",
  "font-style",
  "font-variant",
  "font-weight",
  "font-feature-settings",
  "font-variation-settings",
  "font-kerning",
  "letter-spacing",
  "word-spacing",
  "line-height",
  "text-align",
  "text-indent",
  "text-transform",
  "tab-size",
  "word-break",
  "overflow-wrap",
  "hyphens",
  "padding-top",
  "padding-right",
  "padding-bottom",
  "padding-left",
  "border-top-width",
  "border-right-width",
  "border-bottom-width",
  "border-left-width",
] as const;

let cachedMirror: HTMLDivElement | null = null;

function getMirror(doc: Document): HTMLDivElement {
  if (cachedMirror && cachedMirror.ownerDocument === doc && cachedMirror.isConnected) {
    return cachedMirror;
  }
  const el = doc.createElement("div");
  el.setAttribute("aria-hidden", "true");
  el.dataset.pinionCaretMirror = "1";
  el.style.position = "fixed";
  el.style.top = "-9999px";
  el.style.left = "-9999px";
  el.style.visibility = "hidden";
  el.style.pointerEvents = "none";
  el.style.whiteSpace = "pre-wrap";
  el.style.overflowWrap = "break-word";
  el.style.overflow = "hidden";
  doc.body.appendChild(el);
  cachedMirror = el;
  return el;
}

/** Clean up the shared mirror node (helpful in tests). */
export function disposeCaretMirror(): void {
  if (cachedMirror) {
    cachedMirror.remove();
    cachedMirror = null;
  }
}

/**
 * Measure the caret position inside a `<textarea>`.
 * Returns `null` when the selection is non-collapsed (a text range is selected)
 * or when layout metrics are unavailable (e.g., hidden / unmounted element).
 */
export function measureTextareaCaret(ta: HTMLTextAreaElement): CaretMetrics | null {
  if (typeof window === "undefined" || !ta.isConnected) return null;
  const start = ta.selectionStart;
  const end = ta.selectionEnd;
  if (start == null || end == null || start !== end) return null;

  const width = ta.clientWidth;
  const height = ta.clientHeight;
  if (width <= 0 || height <= 0) return null;

  const doc = ta.ownerDocument;
  const cs = window.getComputedStyle(ta);
  const mirror = getMirror(doc);

  for (const prop of CARET_MIRROR_PROPERTIES) {
    mirror.style.setProperty(prop, cs.getPropertyValue(prop));
  }
  // Match the exact inner content + padding width (excluding any scrollbar).
  const borderLeft = parseFloat(cs.borderLeftWidth) || 0;
  const borderRight = parseFloat(cs.borderRightWidth) || 0;
  const borderTop = parseFloat(cs.borderTopWidth) || 0;
  const padTop = parseFloat(cs.paddingTop) || 0;
  const padBottom = parseFloat(cs.paddingBottom) || 0;
  mirror.style.width = `${width + borderLeft + borderRight}px`;

  const value = ta.value;
  const before = value.slice(0, start);
  const after = value.slice(start);

  mirror.textContent = before;
  const marker = doc.createElement("span");
  // Zero-width space ensures a non-zero bounding box even on empty trailing lines.
  marker.textContent = "\u200b";
  mirror.appendChild(marker);
  if (after) {
    // Keeping trailing text preserves identical soft-wrap line breaks.
    mirror.appendChild(doc.createTextNode(after));
  }

  const fontSize = parseFloat(cs.fontSize) || 14;
  const parsedLineHeight = parseFloat(cs.lineHeight);
  const lineHeight = Number.isFinite(parsedLineHeight) ? parsedLineHeight : Math.round(fontSize * 1.5);
  const caretHeight = Math.max(14, Math.min(lineHeight, Math.round(fontSize * 1.32)));
  const verticalPad = Math.max(0, (lineHeight - caretHeight) / 2);

  const x = marker.offsetLeft - ta.scrollLeft + borderLeft;
  const rawY = marker.offsetTop - ta.scrollTop + borderTop;
  const y = rawY + verticalPad;

  const minY = borderTop + padTop - 4;
  const maxY = borderTop + height - padBottom + 4;
  const inView = x >= borderLeft - 2 && x <= borderLeft + width + 2 && y + caretHeight >= minY && y <= maxY;

  return { x, y, height: caretHeight, inView };
}

/**
 * Measure the desired auto-grow height of a `<textarea>` without flashing
 * `ta.style.height = "auto"` on the live element, allowing smooth CSS height
 * transitions while typing or pasting multi-line text.
 */
export function measureTextareaHeight(ta: HTMLTextAreaElement, maxHeight = 200): number | null {
  if (typeof window === "undefined" || !ta.isConnected) return null;
  const width = ta.clientWidth;
  if (width <= 0) return null;

  const doc = ta.ownerDocument;
  const cs = window.getComputedStyle(ta);
  const mirror = getMirror(doc);

  for (const prop of CARET_MIRROR_PROPERTIES) {
    mirror.style.setProperty(prop, cs.getPropertyValue(prop));
  }
  const borderLeft = parseFloat(cs.borderLeftWidth) || 0;
  const borderRight = parseFloat(cs.borderRightWidth) || 0;
  mirror.style.width = `${width + borderLeft + borderRight}px`;
  mirror.style.height = "auto";

  // Append a space after trailing newline so blank trailing lines claim full height.
  const val = ta.value;
  mirror.textContent = val.length === 0 ? " " : val.endsWith("\n") ? val + " " : val;
  const measured = mirror.scrollHeight;
  if (!Number.isFinite(measured) || measured <= 0) return null;
  return Math.min(maxHeight, Math.ceil(measured));
}
