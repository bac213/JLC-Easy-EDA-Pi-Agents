"use client";

import { useEffect, useRef, useState, type RefObject } from "react";
import {
  REVEAL_BURST_LIMIT,
  REVEAL_DURATION_MS,
  REVEAL_HIGHLIGHT_PREFIX,
  REVEAL_STEPS,
  collectTextSlices,
  rangesForSpan,
  revealBucket,
  stepSmoothReveal,
  supportsCustomHighlights,
} from "@/lib/smooth-stream";
import { useAppearancePrefs } from "./useAppearance";

/** Minimum interval (ms) between smooth-text state commits (~30 fps max). */
const SMOOTH_TEXT_CADENCE_MS = 32;
/**
 * Maximum active-tail length eligible for per-character CSS Highlight fade-in.
 * Beyond this threshold (e.g. a single giant unclosed code fence), bypass
 * full-DOM TreeWalker + CSS.highlights updates so streaming stays flat-cost.
 */
const REVEAL_MAX_CHARS = 2400;
/** Each of the 8 opacity buckets spans 240ms / 8 = 30ms; no need to repaint at 60 FPS. */
const REVEAL_PAINT_CADENCE_MS = 30;

function prefersReducedMotion(): boolean {
  if (typeof window === "undefined") return false;
  return Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)").matches);
}

/**
 * Smoothly paces incoming streamed text toward `targetText` on `requestAnimationFrame`
 * so bursty SSE chunks flow like silk.
 *
 * - Historical / non-streaming messages return `targetText` immediately with zero rAF.
 * - Surrogate pairs (emoji, extended CJK) are never split mid-code-point.
 * - Automatically yields when Reduced Motion or Smooth Stream is disabled.
 */
export function useSmoothText(
  targetText: string,
  streaming: boolean,
): { text: string; active: boolean } {
  const prefs = useAppearancePrefs();
  const enabled = prefs.motion !== "reduced" && prefs.smoothStream;

  // Start from 0 only when mounting a fresh short streaming turn; mid-stream
  // mounts (session switch / refresh) start caught-up so old text never replays.
  const [shownLen, setShownLen] = useState<number>(() =>
    streaming && targetText.length <= 48 ? 0 : targetText.length,
  );

  const targetRef = useRef(targetText);
  const streamingRef = useRef(streaming);
  useEffect(() => {
    targetRef.current = targetText;
    streamingRef.current = streaming;
  });

  const needsCatchup = enabled && shownLen < targetText.length;

  useEffect(() => {
    if (!needsCatchup) return;
    if (typeof window === "undefined" || prefersReducedMotion()) return;

    let raf = 0;
    let lastCommitTs = 0;

    const tick = (now: number) => {
      raf = 0;
      const target = targetRef.current;

      if (typeof document !== "undefined" && document.hidden) {
        setShownLen(target.length);
        return;
      }

      const elapsed = lastCommitTs ? now - lastCommitTs : SMOOTH_TEXT_CADENCE_MS;
      // Coalesce to ~30 fps while streaming so ReactMarkdown doesn't re-parse at 60 Hz.
      if (lastCommitTs && streamingRef.current && elapsed < SMOOTH_TEXT_CADENCE_MS) {
        raf = window.requestAnimationFrame(tick);
        return;
      }

      const dt = elapsed;
      lastCommitTs = now;

      let done = false;
      setShownLen((prev) => {
        if (prev >= target.length) {
          done = true;
          return target.length;
        }
        const next = stepSmoothReveal(prev, target, dt, !streamingRef.current);
        if (next >= target.length) done = true;
        return next;
      });

      if (!done) {
        raf = window.requestAnimationFrame(tick);
      }
    };

    raf = window.requestAnimationFrame(tick);
    return () => {
      if (raf) window.cancelAnimationFrame(raf);
    };
  }, [needsCatchup, targetText.length, streaming]);

  if (!enabled || (!streaming && !needsCatchup) || targetText.length <= shownLen) {
    return { text: targetText, active: enabled && streaming };
  }
  return {
    text: targetText.slice(0, shownLen),
    active: enabled && (streaming || shownLen < targetText.length),
  };
}

// ---------------------------------------------------------------------------
// Shared CSS Custom Highlight registry so multiple streaming blocks (e.g.
// ThinkingBlock + Assistant Markdown) paint fade-in ranges without colliding.
// ---------------------------------------------------------------------------

type BucketMap = Map<number, StaticRange[]>;
const highlightOwners = new Map<symbol, BucketMap>();

function flushGlobalHighlights(): void {
  if (!supportsCustomHighlights()) return;
  const registry = CSS.highlights;
  for (let step = 0; step < REVEAL_STEPS; step++) {
    const combined: StaticRange[] = [];
    for (const buckets of highlightOwners.values()) {
      const list = buckets.get(step);
      if (list && list.length > 0) combined.push(...list);
    }
    const name = `${REVEAL_HIGHLIGHT_PREFIX}${step}`;
    if (combined.length > 0) {
      registry.set(name, new Highlight(...combined));
    } else {
      registry.delete(name);
    }
  }
}

interface RevealRun {
  start: number;
  end: number;
  bornAt: number;
}

/**
 * Zero-DOM-mutation character fade-in for a live streaming container using the
 * CSS Custom Highlight API (`::highlight(pinion-reveal-0..7)`).
 *
 * Works cleanly alongside ReactMarkdown + highlight.js without injecting extra
 * spans or breaking text selection. Gracefully no-ops when unsupported.
 */
export function useStreamFadeReveal(
  containerRef: RefObject<HTMLElement | null>,
  displayedText: string,
  active: boolean,
): void {
  const prefs = useAppearancePrefs();
  const enabled =
    active &&
    prefs.motion !== "reduced" &&
    prefs.smoothStream &&
    displayedText.length <= REVEAL_MAX_CHARS;

  const ownerRef = useRef<symbol | null>(null);
  const prevTotalRef = useRef<number>(-1);
  const runsRef = useRef<RevealRun[]>([]);
  const rafRef = useRef<number>(0);
  const lastPaintRef = useRef<number>(0);

  // Cleanup on unmount or when fade reveal turns off.
  useEffect(() => {
    if (enabled) return;
    if (rafRef.current) {
      window.cancelAnimationFrame(rafRef.current);
      rafRef.current = 0;
    }
    runsRef.current = [];
    prevTotalRef.current = -1;
    if (ownerRef.current) {
      highlightOwners.delete(ownerRef.current);
      flushGlobalHighlights();
    }
  }, [enabled]);

  useEffect(() => {
    return () => {
      if (rafRef.current) {
        window.cancelAnimationFrame(rafRef.current);
        rafRef.current = 0;
      }
      if (ownerRef.current) {
        highlightOwners.delete(ownerRef.current);
        flushGlobalHighlights();
      }
    };
  }, []);

  useEffect(() => {
    if (!enabled) return;
    if (!supportsCustomHighlights() || prefersReducedMotion()) return;
    const root = containerRef.current;
    if (!root) return;

    if (!ownerRef.current) ownerRef.current = Symbol("pinion-reveal");
    const owner = ownerRef.current;

    const { totalLength } = collectTextSlices(root);
    const prev = prevTotalRef.current;
    prevTotalRef.current = totalLength;

    if (prev >= 0 && totalLength > prev && totalLength - prev <= REVEAL_BURST_LIMIT) {
      const now = performance.now();
      runsRef.current.push({ start: prev, end: totalLength, bornAt: now });
      // Bound overlapping active runs to keep per-frame range work tiny.
      if (runsRef.current.length > 48) {
        runsRef.current.splice(0, runsRef.current.length - 48);
      }
    } else if (prev < 0 && totalLength > 0 && totalLength <= 48) {
      runsRef.current.push({ start: 0, end: totalLength, bornAt: performance.now() });
    } else if (totalLength < prev) {
      runsRef.current = [];
    }

    const paint = () => {
      rafRef.current = 0;
      const el = containerRef.current;
      if (!el || !el.isConnected || (typeof document !== "undefined" && document.hidden)) {
        runsRef.current = [];
        highlightOwners.delete(owner);
        flushGlobalHighlights();
        return;
      }

      const now = performance.now();
      if (lastPaintRef.current && now - lastPaintRef.current < REVEAL_PAINT_CADENCE_MS) {
        rafRef.current = window.requestAnimationFrame(paint);
        return;
      }
      lastPaintRef.current = now;

      const alive: RevealRun[] = [];
      for (const r of runsRef.current) {
        if (now - r.bornAt < REVEAL_DURATION_MS) alive.push(r);
      }
      runsRef.current = alive;

      if (alive.length === 0) {
        highlightOwners.delete(owner);
        flushGlobalHighlights();
        return;
      }

      const { slices } = collectTextSlices(el);
      const buckets: BucketMap = new Map();
      for (const run of alive) {
        const bucket = revealBucket(now - run.bornAt, REVEAL_DURATION_MS);
        if (bucket < 0) continue;
        const ranges = rangesForSpan(slices, run.start, run.end);
        if (ranges.length === 0) continue;
        const existing = buckets.get(bucket);
        if (existing) existing.push(...ranges);
        else buckets.set(bucket, ranges);
      }

      highlightOwners.set(owner, buckets);
      flushGlobalHighlights();
      rafRef.current = window.requestAnimationFrame(paint);
    };

    if (runsRef.current.length > 0 && !rafRef.current) {
      rafRef.current = window.requestAnimationFrame(paint);
    }
  }, [containerRef, displayedText, enabled]);
}
