"use client";

import type React from "react";
import { cn } from "@/lib/utils";
import { RIGHT_PANEL_MIN_PX } from "@/lib/layout";

/**
 * Shared chrome for the right-hand rails (Files, Git).
 *
 * The two panels occupy the same slot and must keep the exact same
 * footprint: docked next to the chat from `md` up (a narrow rail so the
 * conversation keeps its width), full-viewport takeover on phones and in
 * "full" mode. Only one rail is mounted at a time.
 *
 * Docked rails are draggable: `RightPanelResizer` sits on their left edge and
 * writes an explicit width through `--rp-width` (see `useRightPanelWidth`).
 */

export type RightPanelMode = "docked" | "full";

/**
 * Docked rail widths. The default is the narrow rail the chat lives next to;
 * `expanded` widens it (still docked, still half the screen free) so a
 * schematic, PCB or a semantic diff is readable while the conversation stays
 * visible — no need to take over the viewport.
 */
const DOCKED_RAIL =
  "fixed inset-0 z-20 md:relative md:z-auto md:w-[300px] md:shrink-0 md:border-l lg:w-[340px]";
/**
 * Automatic wide docked rail. Same ceiling as a dragged width
 * (`maxRightPanelWidth`): never below the rail minimum, never past the room
 * left by the sidebar and the chat floor, so widening can never crush the
 * conversation. The numbers stay literal — Tailwind scans this source for class
 * names — and test/m2a-eda-panels.test.ts checks them against lib/layout.ts.
 */
const DOCKED_RAIL_EXPANDED =
  "fixed inset-0 z-20 md:relative md:z-auto md:w-[max(320px,min(66vw,880px,calc(100vw_-_280px_-_max(360px,24vw))))] md:shrink-0 md:border-l lg:w-[max(320px,min(68vw,1040px,calc(100vw_-_300px_-_max(360px,24vw))))]";
/** User-dragged width: the rail reads the `--rp-width` custom property. */
const DOCKED_RAIL_CUSTOM =
  "fixed inset-0 z-20 md:relative md:z-auto md:w-[var(--rp-width)] md:shrink-0 md:border-l";

export function rightPanelClass(
  mode: RightPanelMode,
  expanded = false,
  customWidth = false,
  dragging = false,
): string {
  return cn(
    "glass-sidebar flex flex-col",
    mode === "full"
      ? "modal-glass-in fixed inset-0 z-50"
      : cn(
          // Phones: full-screen takeover under the drawer/scrim. Desktop: docked rail.
          // No width transition while dragging, otherwise the rail lags the pointer.
          !dragging && "transition-[width] duration-200 ease-out",
          customWidth ? DOCKED_RAIL_CUSTOM : expanded ? DOCKED_RAIL_EXPANDED : DOCKED_RAIL,
        ),
  );
}

/** True when the rail should use the wide docked layout. */
export function rightPanelExpanded(expanded: boolean | undefined, auto: boolean): boolean {
  return Boolean(expanded) || auto;
}

/**
 * Draggable divider on the left edge of a docked rail.
 *
 * Dragging reports the distance from the pointer to the right window edge;
 * arrow keys nudge from the rail's current rendered width; double-click (or
 * Enter/Space) drops the explicit width and returns to the automatic one.
 */
export function RightPanelResizer({
  onPreview,
  onCommit,
  onReset,
  onDragging,
  label,
  title,
  currentWidth,
}: {
  onPreview: (width: number) => void;
  onCommit: () => void;
  onReset: () => void;
  onDragging: (dragging: boolean) => void;
  label: string;
  title: string;
  /** Applied width in px: arrow keys step from it, not from a width still easing. */
  currentWidth?: number | null;
}) {
  const railWidth = (handle: HTMLElement): number =>
    handle.parentElement?.getBoundingClientRect().width ?? RIGHT_PANEL_MIN_PX;

  const handlePointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    // preventDefault stops the text selection, but also the default focus —
    // take the focus explicitly so arrow keys work right after a drag.
    event.currentTarget.focus();
    event.preventDefault();
    event.currentTarget.setPointerCapture?.(event.pointerId);
    onDragging(true);
    const onMove = (moveEvent: PointerEvent) => onPreview(window.innerWidth - moveEvent.clientX);
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      onDragging(false);
      onCommit();
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const step = event.shiftKey ? 96 : 24;
    // The rendered width is mid-transition right after a nudge, so prefer the
    // applied one — otherwise repeated presses drift.
    const base = currentWidth ?? railWidth(event.currentTarget);
    const apply = (width: number) => {
      event.preventDefault();
      onPreview(width);
      onCommit();
    };
    if (event.key === "ArrowLeft") apply(base + step);
    else if (event.key === "ArrowRight") apply(base - step);
    else if (event.key === "Home") apply(RIGHT_PANEL_MIN_PX);
    else if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      onReset();
    }
  };

  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      tabIndex={0}
      title={title}
      data-testid="right-panel-resizer"
      onPointerDown={handlePointerDown}
      onKeyDown={handleKeyDown}
      onDoubleClick={onReset}
      className="group absolute left-0 top-0 z-30 hidden h-full w-3 -translate-x-1/2 cursor-col-resize select-none md:block"
    >
      <span className="pointer-events-none absolute inset-y-0 left-1/2 w-px -translate-x-1/2 bg-transparent transition group-hover:bg-accent/60 group-focus-visible:bg-accent" />
    </div>
  );
}

export function PanelIconButton({
  title,
  onClick,
  active,
  disabled,
  className,
  children,
}: {
  title: string;
  onClick: () => void;
  active?: boolean;
  disabled?: boolean;
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      title={title}
      onClick={onClick}
      disabled={disabled}
      className={cn(
        "rounded-lg p-1.5 transition disabled:opacity-30",
        active ? "bg-raised text-fg" : "text-fg-subtle hover:bg-raised hover:text-fg",
        className,
      )}
    >
      {children}
    </button>
  );
}
