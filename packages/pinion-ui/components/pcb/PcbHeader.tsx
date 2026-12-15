"use client";

import {
  CircuitBoard,
  Clock,
  FlaskConical,
  Layers,
  Moon,
  RefreshCw,
  Route,
  ShieldCheck,
  Sun,
} from "lucide-react";
import type { Session } from "@/lib/eda/pcb-layout";
import type { PcbStageMode, TicketCountdown } from "@/lib/eda/pcb-workbench";
import { cn } from "@/lib/utils";
import { useTheme } from "../ThemeProvider";

const STAGES: ReadonlyArray<{
  id: PcbStageMode;
  label: string;
  badge?: string;
  icon: typeof Layers;
}> = [
  { id: "placement", label: "布局摆件", icon: Layers },
  { id: "routing", label: "补线预览", badge: "M4b", icon: Route },
  { id: "rules", label: "证据与约束", badge: "M4a+", icon: ShieldCheck },
];

export function PcbHeader({
  pcbId,
  stageMode,
  onStageMode,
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
  stageMode: PcbStageMode;
  onStageMode: (mode: PcbStageMode) => void;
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

  return (
    <header className="glass-chrome relative z-20 flex shrink-0 flex-wrap items-center gap-2 border-b px-3.5 py-2.5 sm:px-4">
      <div className="flex min-w-0 items-center gap-2.5">
        <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl border border-success/30 bg-success/12 text-success shadow-[0_4px_14px_-6px_var(--pinion-success)]">
          <CircuitBoard size={17} />
        </span>
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <h1 className="truncate text-[14.5px] font-semibold tracking-tight text-fg">
              PCB 工作台
            </h1>
            {pcbId && (
              <span className="hidden rounded-md border border-line bg-raised/80 px-1.5 py-0.5 font-mono text-[10.5px] tabular-nums text-fg-muted sm:inline-flex">
                PCB · {pcbId}
              </span>
            )}
          </div>
          <p className="hidden truncate text-[10.5px] text-fg-subtle lg:block">
            {isDemo
              ? "离线合成板演示 · CODER 外围布局与 M4b 补线原型（只读）"
              : "固定主件 · 外围整理 · Agent 试排 · 确认后成组写入"}
          </p>
        </div>
      </div>

      {/* Stage switcher — pre-wires M4b / M4a+ / M5 navigation */}
      <div
        role="group"
        aria-label="PCB 工作台阶段"
        className="glass-pill hidden items-center gap-0.5 rounded-xl border p-0.5 md:flex"
      >
        {STAGES.map((st) => {
          const Icon = st.icon;
          const active = stageMode === st.id;
          return (
            <button
              key={st.id}
              type="button"
              aria-pressed={active}
              onClick={() => onStageMode(st.id)}
              className={cn(
                "btn-press flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-[11.5px] font-medium transition",
                active
                  ? "bg-raised text-fg shadow-[0_1px_2px_var(--pinion-shadow-color)]"
                  : "text-fg-muted hover:bg-raised/50 hover:text-fg",
              )}
            >
              <Icon size={12.5} className={active ? "text-success" : "text-fg-subtle"} />
              <span>{st.label}</span>
              {st.badge && (
                <span className="rounded border border-line bg-app/70 px-1 py-px font-mono text-[9px] text-fg-subtle">
                  {st.badge}
                </span>
              )}
            </button>
          );
        })}
      </div>

      <div className="ml-auto flex flex-wrap items-center gap-1.5">
        {/* Live ticket countdown pill */}
        <span
          title={
            countdown.state === "demo"
              ? "离线演示模式无真实写板票据"
              : "预览剩余时间。暂存调整、改归属、设置留空或启动试排会续期；确认前仍需复核画布。"
          }
          className={cn(
            "inline-flex items-center gap-1 rounded-lg border px-2 py-1 font-mono text-[11px] font-medium tabular-nums",
            countdown.state === "demo"
              ? "border-accent/35 bg-accent/12 text-accent"
              : countdown.state === "expired"
                ? "border-danger/35 bg-danger/12 text-danger"
                : countdown.state === "warn"
                  ? "border-warning/40 bg-warning/12 text-warning"
                  : "border-line bg-raised/70 text-fg-muted",
          )}
        >
          {countdown.state === "demo" ? <FlaskConical size={11.5} /> : <Clock size={11.5} />}
          <span>{countdown.text}</span>
        </span>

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

        <button
          type="button"
          onClick={onToggleDemo}
          title={isDemo ? "退出离线演示，返回读取真实嘉立创窗口" : "切换到离线合成板演示场景（只读）"}
          className={cn(
            "btn-press inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-[12px] font-medium transition",
            isDemo
              ? "border-accent/40 bg-accent/15 text-accent hover:bg-accent/25"
              : "border-line-strong bg-raised/70 text-fg-secondary hover:bg-active hover:text-fg",
          )}
        >
          <FlaskConical size={12.5} />
          <span className="hidden sm:inline">{isDemo ? "退出离线演示" : "离线演示"}</span>
        </button>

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
          title={theme === "light" ? "切换至 Obsidian 深色主题" : "切换至 Ceramic 浅色主题"}
          aria-label="切换主题"
          className="btn-press inline-flex items-center justify-center rounded-lg border border-line bg-raised/70 p-1.5 text-fg-muted transition hover:bg-active hover:text-fg"
        >
          {theme === "light" ? <Moon size={13} /> : <Sun size={13} />}
        </button>
      </div>
    </header>
  );
}
