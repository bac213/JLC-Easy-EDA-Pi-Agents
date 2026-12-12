"use client";

import { cn } from "@/lib/utils";

/**
 * Shared chrome for the right-hand rails (Files, Git).
 *
 * The two panels occupy the same slot and must keep the exact same
 * footprint: docked next to the chat from `md` up (a narrow rail so the
 * conversation keeps its width), full-viewport takeover on phones and in
 * "full" mode. Only one rail is mounted at a time.
 */

export type RightPanelMode = "docked" | "full";

/**
 * Docked rail widths. The default is the narrow rail the chat lives next to;
 * `expanded` widens it (still docked, still half the screen free) so a
 * schematic, PCB or a semantic diff is readable while the conversation stays
 * visible — no need to take over the viewport.
 */
const DOCKED_RAIL =
  "fixed inset-0 z-20 md:static md:z-auto md:w-[300px] md:shrink-0 md:border-l lg:w-[340px]";
const DOCKED_RAIL_EXPANDED =
  "fixed inset-0 z-20 md:static md:z-auto md:w-[min(66vw,880px)] md:shrink-0 md:border-l lg:w-[min(68vw,1040px)]";

export function rightPanelClass(mode: RightPanelMode, expanded = false): string {
  return cn(
    "glass-sidebar flex flex-col",
    mode === "full"
      ? "modal-glass-in fixed inset-0 z-50"
      : // Phones: full-screen takeover under the drawer/scrim. Desktop: docked rail.
        `transition-[width] duration-200 ease-out ${expanded ? DOCKED_RAIL_EXPANDED : DOCKED_RAIL}`,
  );
}

/** True when the rail should use the wide docked layout. */
export function rightPanelExpanded(expanded: boolean | undefined, auto: boolean): boolean {
  return Boolean(expanded) || auto;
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
