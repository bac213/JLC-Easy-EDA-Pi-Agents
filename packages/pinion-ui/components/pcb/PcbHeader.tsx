"use client";

import {
  CircuitBoard,
  Clock,
  FlaskConical,
  Moon,
  RefreshCw,
  ShieldAlert,
  SlidersHorizontal,
  Sun,
  X,
} from "lucide-react";
import type { Session } from "@/lib/eda/pcb-layout";
import type { TicketCountdown } from "@/lib/eda/pcb-workbench";
import { cn } from "@/lib/utils";
import { useTheme } from "../ThemeProvider";

export function PcbHeader({
  pcbId,
  layoutMode,
  onSelectLayoutMode,
  activeClearanceRefs = [],
  onClearClearances,
  countdown,
  windows,
  session,
  loading,
  isDemo,
  onSelectWindow,
  onReload,
  onToggleDemo,
}: {
  pcbId?: string;
  layoutMode: "relaxed" | "compact";
  onSelectLayoutMode?: (mode: "relaxed" | "compact") => void;
  activeClearanceRefs?: string[];
  onClearClearances?: () => void;
  countdown: TicketCountdown;
  windows: Session[];
  session: string;
  loading: boolean;
  isDemo: boolean;
  onSelectWindow: (id: string) => void;
  onReload: () => void;
  onToggleDemo: () => void;
}) {
  const { theme, toggleTheme } = useTheme();
  const showCountdown =
    countdown.state === "demo" || countdown.state === "warn" || countdown.state === "expired";

  return (
    <header className="glass-chrome relative z-20 flex shrink-0 flex-wrap items-center gap-2 border-b px-3.5 py-2 sm:px-4">
      <div className="flex min-w-0 items-center gap-2.5">
        <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl border border-success/30 bg-success/12 text-success shadow-[0_4px_14px_-6px_var(--pinion-success)]">
          <CircuitBoard size={17} />
        </span>
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <h1 className="truncate text-[14.5px] font-semibold tracking-tight text-fg">
              PCB 局部布局工作台
            </h1>
            {pcbId && (
              <span className="hidden rounded-md border border-line bg-raised/80 px-1.5 py-0.5 font-mono text-[10.5px] tabular-nums text-fg-muted sm:inline-flex">
                PCB · {pcbId}
              </span>
            )}
          </div>
          <p className="hidden truncate text-[10.5px] text-fg-subtle lg:block">
            {isDemo
              ? "离线合成板演示（只读）"
              : "Rust 宽松布局与 3D 走线 · Agent 多步精修 · 确认后原子写入嘉立创"}
          </p>
        </div>
      </div>

      {/* Relaxed vs Compact layout style switch */}
      {!isDemo && onSelectLayoutMode && (
        <div
          role="group"
          aria-label="布局松紧风格"
          className="glass-pill inline-flex items-center gap-0.5 rounded-xl border p-0.5"
        >
          {(
            [
              {
                id: "relaxed" as const,
                label: "宽松好走线",
                hint: "Rust 分层走廊 + 模拟退火松弛：优先留走线缝、不堵引脚、内小外大",
              },
              {
                id: "compact" as const,
                label: "紧凑省面积",
                hint: "经典最短距离紧贴排布，适合空间极度紧张的小板",
              },
            ] as const
          ).map((opt) => {
            const active = layoutMode === opt.id;
            return (
              <button
                key={opt.id}
                type="button"
                disabled={loading}
                aria-pressed={active}
                title={opt.hint}
                onClick={() => {
                  if (!active) onSelectLayoutMode(opt.id);
                }}
                className={cn(
                  "btn-press inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-[11.5px] font-medium transition disabled:opacity-50",
                  active
                    ? "bg-raised text-fg shadow-[0_1px_2px_var(--pinion-shadow-color)]"
                    : "text-fg-muted hover:bg-raised/50 hover:text-fg",
                )}
              >
                {opt.id === "relaxed" && (
                  <SlidersHorizontal size={11.5} className={active ? "text-success" : "text-fg-subtle"} />
                )}
                <span>{opt.label}</span>
              </button>
            );
          })}
        </div>
      )}

      {/* Explicit active assembly-clearance warning pill (no more invisible keepout walls!) */}
      {!isDemo && activeClearanceRefs.length > 0 && onClearClearances && (
        <button
          type="button"
          disabled={loading}
          onClick={onClearClearances}
          title="当前对这些器件生效着装配留空（画布已以橙色虚线框标出），点击一键清空并重算"
          className="btn-press inline-flex items-center gap-1.5 rounded-xl border border-warning/40 bg-warning/12 px-2.5 py-1 text-[11.5px] font-medium text-warning transition hover:bg-warning/20 disabled:opacity-50"
        >
          <ShieldAlert size={12.5} />
          <span>留空生效：{activeClearanceRefs.join("、")}</span>
          <X size={11.5} />
        </button>
      )}

      <div className="ml-auto flex flex-wrap items-center gap-1.5">
        {showCountdown && (
          <span
            title={
              countdown.state === "demo"
                ? "离线演示模式无真实写板票据"
                : "预览票据即将过期或已过期，点击重新读取即可续期"
            }
            className={cn(
              "inline-flex items-center gap-1 rounded-lg border px-2 py-1 font-mono text-[11px] font-medium tabular-nums",
              countdown.state === "demo"
                ? "border-accent/35 bg-accent/12 text-accent"
                : countdown.state === "expired"
                  ? "border-danger/35 bg-danger/12 text-danger"
                  : "border-warning/40 bg-warning/12 text-warning",
            )}
          >
            {countdown.state === "demo" ? <FlaskConical size={11.5} /> : <Clock size={11.5} />}
            <span>{countdown.text}</span>
          </span>
        )}

        {!isDemo && (
          <select
            aria-label="嘉立创窗口"
            value={session}
            disabled={loading || !windows.length}
            onChange={(e) => onSelectWindow(e.target.value)}
            className="max-w-[190px] truncate rounded-lg border border-line-strong bg-raised px-2.5 py-1 text-[12px] text-fg transition focus:border-line-focus focus:outline-none disabled:opacity-50"
          >
            <option value="" disabled>
              选择嘉立创窗口
            </option>
            {windows.map((s) => (
              <option key={s.id} value={s.id}>
                {s.title} · {s.id.slice(-6)}
              </option>
            ))}
          </select>
        )}

        {isDemo && (
          <button
            type="button"
            onClick={onToggleDemo}
            className="btn-press inline-flex items-center gap-1.5 rounded-lg border border-accent/40 bg-accent/15 px-2.5 py-1 text-[12px] font-medium text-accent transition hover:bg-accent/25"
          >
            <FlaskConical size={12.5} />
            <span>退出离线演示</span>
          </button>
        )}

        {!isDemo && (
          <button
            type="button"
            disabled={loading}
            onClick={onReload}
            className="btn-press inline-flex items-center gap-1.5 rounded-lg border border-line-strong bg-raised px-2.5 py-1 text-[12px] font-medium text-fg transition hover:bg-active disabled:opacity-50"
          >
            <RefreshCw size={12.5} className={cn(loading && "animate-spin")} />
            <span>重新读取</span>
          </button>
        )}

        <button
          type="button"
          onClick={toggleTheme}
          title={theme === "light" ? "切换至深色主题" : "切换至浅色主题"}
          aria-label="切换主题"
          className="btn-press inline-flex items-center justify-center rounded-lg border border-line bg-raised/70 p-1.5 text-fg-muted transition hover:bg-active hover:text-fg"
        >
          {theme === "light" ? <Moon size={13} /> : <Sun size={13} />}
        </button>
      </div>
    </header>
  );
}
