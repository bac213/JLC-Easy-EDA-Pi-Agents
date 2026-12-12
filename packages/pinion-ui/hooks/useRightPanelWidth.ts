"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  clampRightPanelWidth,
  loadRightPanelWidth,
  saveRightPanelWidth,
} from "@/lib/layout";

export interface RightPanelWidth {
  /** Explicit user width in px; `null` = the rail follows its automatic width. */
  width: number | null;
  /** True while the divider is held — the width transition is off so dragging stays 1:1. */
  dragging: boolean;
  setDragging: (dragging: boolean) => void;
  /** Apply an absolute width live (clamped), without persisting. */
  preview: (next: number) => void;
  /** Persist whatever `preview` last applied (pointer release / key press). */
  commit: () => void;
  /** Apply + persist in one step. */
  setWidth: (next: number) => void;
  /** Forget the explicit width and go back to the automatic one. */
  reset: () => void;
}

/**
 * Width of the docked right rail (Files / Git share one slot).
 *
 * Hydration rule: the first render must match SSR, so the stored width is read
 * inside an effect — until then `width` is `null` and the rail keeps its
 * automatic width (narrow, or wide while a drawing is open).
 *
 * The stored width is a preference, not a promise: it is re-clamped against the
 * window on mount, on every drag and whenever the window is resized, so a rail
 * dragged wide on a big monitor can never crush the conversation after the
 * window shrinks. The preference itself is kept, so widening the window again
 * gives the rail its room back.
 */
export function useRightPanelWidth(): RightPanelWidth {
  const [width, setWidthState] = useState<number | null>(null);
  const [dragging, setDraggingState] = useState(false);
  /** Last width the user asked for, as clamped when it was applied. */
  const preferredRef = useRef<number | null>(null);
  const draggingRef = useRef(false);

  const apply = useCallback((next: number) => {
    if (typeof window === "undefined") return;
    const clamped = clampRightPanelWidth(next, window.innerWidth);
    preferredRef.current = clamped;
    setWidthState(clamped);
  }, []);

  useEffect(() => {
    const stored = loadRightPanelWidth();
    if (stored !== null) apply(stored);
  }, [apply]);

  useEffect(() => {
    const onResize = () => {
      // While the divider is held the pointer owns the width.
      if (draggingRef.current || preferredRef.current === null) return;
      setWidthState(clampRightPanelWidth(preferredRef.current, window.innerWidth));
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  const setDragging = useCallback((next: boolean) => {
    draggingRef.current = next;
    setDraggingState(next);
  }, []);

  const preview = useCallback((next: number) => apply(next), [apply]);

  const commit = useCallback(() => {
    if (preferredRef.current !== null) saveRightPanelWidth(preferredRef.current);
  }, []);

  const setWidth = useCallback(
    (next: number) => {
      preview(next);
      commit();
    },
    [preview, commit],
  );

  const reset = useCallback(() => {
    preferredRef.current = null;
    setWidthState(null);
    saveRightPanelWidth(null);
  }, []);

  return { width, dragging, setDragging, preview, commit, setWidth, reset };
}
