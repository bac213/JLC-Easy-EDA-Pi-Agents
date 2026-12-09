"use client";

import { useEffect, useRef, type RefObject } from "react";
import { measureTextareaCaret } from "@/lib/caret-measure";
import { useAppearancePrefs } from "./useAppearance";

/**
 * Smooth gliding caret for a `<textarea>`, inspired by Nwflower/dsh-claude-style's
 * `features/caret` (MIT).
 *
 * Design guarantees:
 *   - Zero React re-renders per keystroke: updates `caretRef.current` directly via rAF.
 *   - Bulletproof fallback: hides the native caret (`data-smooth-caret="on"`) ONLY when
 *     focused, not in IME composition, selection is collapsed, and measured inside view.
 *     Any failure immediately restores the native browser caret.
 *   - First paint snaps to place (`data-caret-ready="off" -> "on"` next frame) so the
 *     caret never flies in from (0, 0) on focus.
 *   - Pauses blink while actively typing, resuming 420ms after idle.
 */
export function useSmoothCaret(
  taRef: RefObject<HTMLTextAreaElement | null>,
  value: string,
): RefObject<HTMLSpanElement | null> {
  const caretRef = useRef<HTMLSpanElement>(null);
  const prefs = useAppearancePrefs();
  const enabled = prefs.motion !== "reduced" && prefs.smoothInput;

  // Keep a ref to schedule measurement when React updates `value` externally
  // (e.g. slash command insert, @ mention accept, clear on send).
  const scheduleRef = useRef<((typing?: boolean) => void) | null>(null);

  useEffect(() => {
    const ta = taRef.current;
    const caret = caretRef.current;
    if (!ta || !caret) return;

    const resetNative = () => {
      ta.removeAttribute("data-smooth-caret");
      caret.removeAttribute("data-caret-visible");
      caret.removeAttribute("data-caret-ready");
      caret.removeAttribute("data-caret-typing");
    };

    if (!enabled || (typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches)) {
      resetNative();
      scheduleRef.current = null;
      return;
    }

    let raf = 0;
    let readyRaf = 0;
    let idleTimer: ReturnType<typeof setTimeout> | null = null;
    let composing = false;
    let visible = false;

    const hide = () => {
      visible = false;
      if (readyRaf) {
        window.cancelAnimationFrame(readyRaf);
        readyRaf = 0;
      }
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
      resetNative();
    };

    const sync = (markTyping = false) => {
      raf = 0;
      if (!ta.isConnected || document.activeElement !== ta || composing) {
        hide();
        return;
      }
      const metrics = measureTextareaCaret(ta);
      if (!metrics || !metrics.inView) {
        hide();
        return;
      }

      caret.style.transform = `translate3d(${metrics.x.toFixed(1)}px, ${metrics.y.toFixed(1)}px, 0)`;
      caret.style.height = `${metrics.height}px`;
      ta.setAttribute("data-smooth-caret", "on");
      caret.setAttribute("data-caret-visible", "on");

      if (!visible) {
        visible = true;
        // Enable smooth glide transition on the frame AFTER initial placement
        // so focusing never swoops in from the top-left corner.
        caret.removeAttribute("data-caret-ready");
        if (readyRaf) window.cancelAnimationFrame(readyRaf);
        readyRaf = window.requestAnimationFrame(() => {
          readyRaf = 0;
          if (visible) caret.setAttribute("data-caret-ready", "on");
        });
      }

      if (markTyping) {
        caret.setAttribute("data-caret-typing", "on");
        if (idleTimer) clearTimeout(idleTimer);
        idleTimer = setTimeout(() => {
          idleTimer = null;
          caret.removeAttribute("data-caret-typing");
        }, 420);
      }
    };

    const schedule = (typing = false) => {
      if (raf) window.cancelAnimationFrame(raf);
      raf = window.requestAnimationFrame(() => sync(typing));
    };
    scheduleRef.current = schedule;

    const onFocus = () => schedule(false);
    const onBlur = () => hide();
    const onInput = () => schedule(true);
    const onKeyDown = () => schedule(true);
    const onKeyUp = () => schedule(true);
    const onPointerUp = () => schedule(false);
    const onSelect = () => schedule(false);
    const onScroll = () => schedule(false);
    const onCompStart = () => {
      composing = true;
      hide();
    };
    const onCompEnd = () => {
      composing = false;
      schedule(true);
    };
    const onSelectionChange = () => {
      if (document.activeElement === ta) schedule(false);
    };

    ta.addEventListener("focus", onFocus);
    ta.addEventListener("blur", onBlur);
    ta.addEventListener("input", onInput);
    ta.addEventListener("keydown", onKeyDown);
    ta.addEventListener("keyup", onKeyUp);
    ta.addEventListener("pointerup", onPointerUp);
    ta.addEventListener("select", onSelect);
    ta.addEventListener("scroll", onScroll, { passive: true });
    ta.addEventListener("compositionstart", onCompStart);
    ta.addEventListener("compositionend", onCompEnd);
    document.addEventListener("selectionchange", onSelectionChange);

    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(() => {
        if (document.activeElement === ta) schedule(false);
      });
      ro.observe(ta);
    }

    if (document.activeElement === ta) schedule(false);

    return () => {
      scheduleRef.current = null;
      if (raf) window.cancelAnimationFrame(raf);
      if (readyRaf) window.cancelAnimationFrame(readyRaf);
      if (idleTimer) clearTimeout(idleTimer);
      ro?.disconnect();
      ta.removeEventListener("focus", onFocus);
      ta.removeEventListener("blur", onBlur);
      ta.removeEventListener("input", onInput);
      ta.removeEventListener("keydown", onKeyDown);
      ta.removeEventListener("keyup", onKeyUp);
      ta.removeEventListener("pointerup", onPointerUp);
      ta.removeEventListener("select", onSelect);
      ta.removeEventListener("scroll", onScroll);
      ta.removeEventListener("compositionstart", onCompStart);
      ta.removeEventListener("compositionend", onCompEnd);
      document.removeEventListener("selectionchange", onSelectionChange);
      resetNative();
    };
  }, [taRef, enabled]);

  // Re-sync whenever React drives `value` programmatically (e.g. clearing on send).
  useEffect(() => {
    scheduleRef.current?.(false);
  }, [value]);

  return caretRef;
}
