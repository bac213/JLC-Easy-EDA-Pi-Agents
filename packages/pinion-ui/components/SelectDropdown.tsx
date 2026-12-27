"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check, ChevronDown } from "lucide-react";
import { cn } from "@/lib/utils";

export interface SelectOption {
  value: string;
  label: string;
  badge?: string;
}

interface PopoverRect {
  left: number;
  width: number;
  top?: number;
  bottom?: number;
  maxHeight: number;
}

const VIEWPORT_MARGIN = 12;
const GAP = 6;
const MAX_MENU_HEIGHT = 320;

export function SelectDropdown({
  value,
  options,
  onChange,
  placeholder,
  mono = false,
  className,
  buttonClassName,
  placement = "auto",
  disabled = false,
  ariaLabel,
  title,
}: {
  value: string;
  options: readonly SelectOption[];
  onChange: (value: string) => void;
  placeholder?: string;
  mono?: boolean;
  className?: string;
  buttonClassName?: string;
  placement?: "auto" | "up" | "down";
  disabled?: boolean;
  ariaLabel?: string;
  title?: string;
}) {
  const [open, setOpen] = useState(false);
  const [rect, setRect] = useState<PopoverRect | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  const selected = options.find((o) => o.value === value);

  const updatePosition = useCallback(() => {
    const el = triggerRef.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const vh = window.innerHeight;
    const vw = window.innerWidth;
    const spaceBelow = Math.max(0, vh - r.bottom - VIEWPORT_MARGIN - GAP);
    const spaceAbove = Math.max(0, r.top - VIEWPORT_MARGIN - GAP);

    const openUp =
      placement === "up"
        ? true
        : placement === "down"
          ? false
          : spaceBelow < 180 && spaceAbove > spaceBelow;

    const width = Math.min(Math.max(r.width, 160), vw - VIEWPORT_MARGIN * 2);
    const left = Math.max(VIEWPORT_MARGIN, Math.min(r.left, vw - width - VIEWPORT_MARGIN));

    if (openUp) {
      setRect({
        left,
        width,
        bottom: Math.max(VIEWPORT_MARGIN, vh - r.top + GAP),
        maxHeight: Math.min(MAX_MENU_HEIGHT, Math.max(120, spaceAbove)),
      });
    } else {
      setRect({
        left,
        width,
        top: r.bottom + GAP,
        maxHeight: Math.min(MAX_MENU_HEIGHT, Math.max(120, spaceBelow)),
      });
    }
  }, [placement]);

  useLayoutEffect(() => {
    if (!open) return;
    updatePosition();
  }, [open, updatePosition, options.length]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (triggerRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    const onReposition = () => updatePosition();
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    window.addEventListener("resize", onReposition);
    window.addEventListener("scroll", onReposition, true);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
      window.removeEventListener("resize", onReposition);
      window.removeEventListener("scroll", onReposition, true);
    };
  }, [open, updatePosition]);

  const menu =
    open && rect && typeof document !== "undefined"
      ? createPortal(
          <div
            ref={menuRef}
            role="listbox"
            onMouseDown={(e) => e.stopPropagation()}
            onClick={(e) => e.stopPropagation()}
            style={{
              position: "fixed",
              left: rect.left,
              width: rect.width,
              ...(rect.top !== undefined ? { top: rect.top } : {}),
              ...(rect.bottom !== undefined ? { bottom: rect.bottom } : {}),
            }}
            className="panel-pop glass-popover z-[90] overflow-hidden rounded-xl border border-line-strong/85 bg-panel/95 p-1 shadow-xl"
          >
            <div
              style={{ maxHeight: rect.maxHeight }}
              className="space-y-0.5 overflow-y-auto pr-0.5"
            >
              {options.map((opt) => {
                const active = opt.value === value;
                return (
                  <button
                    key={opt.value || "__empty__"}
                    type="button"
                    role="option"
                    aria-selected={active}
                    onClick={() => {
                      onChange(opt.value);
                      setOpen(false);
                    }}
                    className={cn(
                      "flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12px] transition",
                      mono && "font-mono text-[11.5px]",
                      active
                        ? "bg-accent/16 font-medium text-accent"
                        : "text-fg-secondary hover:bg-raised hover:text-fg",
                    )}
                  >
                    <span className="min-w-0 truncate">{opt.label}</span>
                    <span className="flex shrink-0 items-center gap-1.5">
                      {opt.badge && (
                        <span className="rounded border border-line-strong/70 bg-app/80 px-1.5 py-px font-sans text-[10px] text-fg-muted">
                          {opt.badge}
                        </span>
                      )}
                      {active && <Check size={13} className="text-success" />}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>,
          document.body,
        )
      : null;

  return (
    <div className={cn("relative", className)}>
      <button
        ref={triggerRef}
        type="button"
        disabled={disabled}
        aria-label={ariaLabel}
        title={title}
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        className={cn(
          "flex w-full items-center justify-between gap-2 rounded-xl border bg-panel px-3 py-1.5 text-left text-[12.5px] text-fg transition focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/20 disabled:opacity-50",
          open
            ? "border-accent/60 ring-2 ring-accent/15"
            : "border-line-strong/80 hover:border-line-strong hover:bg-raised/40",
          mono && "font-mono text-[12px]",
          buttonClassName,
        )}
      >
        <span className={cn("min-w-0 truncate", !selected && "text-fg-faint")}>
          {selected ? selected.label : placeholder ?? value}
        </span>
        <ChevronDown
          size={14}
          className={cn(
            "shrink-0 text-fg-muted transition-transform duration-150",
            open && "rotate-180 text-accent",
          )}
        />
      </button>
      {menu}
    </div>
  );
}
