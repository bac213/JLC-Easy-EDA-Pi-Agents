"use client";

import { AlertTriangle, CheckCircle2, LockKeyhole, ShieldCheck } from "lucide-react";
import {
  groupLabel,
  ownershipEndpoints,
  roleLabel,
  type Ownership,
  type Scope,
} from "@/lib/eda/pcb-layout";
import type { PcbConstraintItem, PcbEvidenceItem } from "@/lib/eda/pcb-workbench";
import { cn } from "@/lib/utils";

const SOURCE_META: Record<
  PcbEvidenceItem["source"],
  { label: string; cls: string }
> = {
  contract: { label: "契约", cls: "border-accent/35 bg-accent/12 text-accent" },
  schematic: { label: "SCH 核对", cls: "border-info/35 bg-info/12 text-info" },
  pcb: { label: "PCB 网表", cls: "border-success/35 bg-success/12 text-success" },
  inferred: { label: "推测 · 待核实", cls: "border-warning/35 bg-warning/12 text-warning" },
};

const CONSTRAINT_SOURCE: Record<PcbConstraintItem["source"], string> = {
  human: "人工锁定",
  circuit: "电路约束",
  agent: "模型建议",
};

export function PcbScopeEvidenceTab({
  anchorRef,
  scope,
  links,
  included,
  editDepth,
  canToggle,
  evidence,
  constraints,
  onHighlight,
  onToggle,
}: {
  anchorRef: string;
  scope?: Scope;
  links: Ownership[];
  included: number;
  editDepth: number;
  canToggle: boolean;
  evidence: PcbEvidenceItem[];
  constraints: PcbConstraintItem[];
  onHighlight: (ref: string) => void;
  onToggle: (ref: string, group?: true) => void;
}) {
  return (
    <div className="divide-y divide-line">
      {/* Section 1: Ownership selection */}
      <div>
        {editDepth > 0 && (
          <div className="border-b border-warning/25 bg-warning/10 px-4 py-2 text-[11.5px] text-warning">
            更改归属会重新求解，当前微调可能改变，撤销记录将清空。
          </div>
        )}
        <div className="sticky top-0 z-10 flex items-center justify-between bg-raised/90 px-4 py-1.5 text-[11px] font-medium text-fg-muted backdrop-blur-sm">
          <span>
            {scope?.overLimit
              ? "候选超过 24 件，请分批选取"
              : links.length > 0
                ? `待定 ${links.length - included} 件 · 点击切换是否纳入`
                : "当前选区无待定归属项"}
          </span>
          {links.length > 0 && (
            <span className="font-mono tabular-nums text-fg-subtle">{included}/24</span>
          )}
        </div>

        {scope?.groups?.map((group) => {
          const { refs } = group;
          const missing =
            refs.length - links.filter((l) => l.active && refs.includes(l.ref)).length;
          return (
            <button
              key={`group-${refs.join("-")}`}
              type="button"
              aria-pressed={missing === 0 || (missing < refs.length ? "mixed" : false)}
              disabled={!canToggle || included + missing > 24}
              onClick={() => onToggle(refs[0], true)}
              className={cn(
                "block w-full border-b border-line px-4 py-2.5 text-left transition hover:bg-raised/60 disabled:opacity-50",
                missing === 0 && "shadow-[inset_2px_0_0_var(--pinion-success)]",
              )}
            >
              <div className="flex items-center justify-between gap-2 text-[12.5px]">
                <b className="font-medium text-fg">{groupLabel(group)}</b>
                <strong
                  className={cn(
                    "shrink-0 text-[11.5px] font-medium",
                    missing === 0 ? "text-success" : "text-accent",
                  )}
                >
                  {!missing ? "整组取消" : missing < refs.length ? "补齐整组" : "整组纳入"}
                </strong>
              </div>
              {group.kind === "pair" ? (
                <div className="mt-1 space-y-0.5 text-[11.5px] text-fg-muted">
                  <div>
                    仅选串阻 {refs.join("、")} · 靠近 {anchorRef}
                  </div>
                  <div>
                    后级 {group.next.join("、")}
                    {group.bridge && ` · 跨接 ${group.bridge}`} · 仅供参考
                  </div>
                </div>
              ) : (
                <div className="mt-1 text-[11.5px] text-fg-muted">
                  {refs.join("、")} · 靠近 {anchorRef}
                </div>
              )}
            </button>
          );
        })}

        {links.map((link) => (
          <button
            key={link.ref}
            type="button"
            aria-pressed={link.active}
            disabled={!canToggle || (!link.active && included >= 24)}
            onMouseEnter={() => onHighlight(link.active ? link.ref : "")}
            onMouseLeave={() => onHighlight("")}
            onClick={() => onToggle(link.ref)}
            className={cn(
              "block w-full border-b border-line px-4 py-2.5 text-left transition hover:bg-raised/60 disabled:opacity-50",
              link.active && "bg-success/[0.04] shadow-[inset_2px_0_0_var(--pinion-success)]",
            )}
          >
            <div className="flex items-center justify-between gap-2 text-[12.5px]">
              <span className="min-w-0 truncate text-fg-secondary">
                <b className="font-mono text-fg">
                  {link.ref}
                  {link.dnp && " · DNP"}
                </b>
                {link.name && ` · ${link.name}`} · {link.net}
              </span>
              <strong
                className={cn(
                  "shrink-0 text-[11.5px] font-medium",
                  link.active ? "text-success" : "text-accent",
                )}
              >
                {link.active ? "✓ 已纳入" : `靠近 ${anchorRef}`}
              </strong>
            </div>
            <div className="mt-1 space-y-0.5 text-[11.5px] text-fg-muted">
              {link.dnp && <div>不加入 BOM · 仅摆放预留封装</div>}
              {link.verifiedBrief && (
                <div className="inline-flex items-center gap-1 rounded border border-success/30 bg-success/12 px-1.5 py-0.5 text-[10.5px] font-medium text-success">
                  <CheckCircle2 size={10} />
                  契约已确认退耦归属
                </div>
              )}
              {link.role && <div className="text-info">{roleLabel(link.role)}</div>}
              <div className="font-mono text-[11px]">
                {anchorRef}.{link.target} · 另一脚 {link.other || "未连网"}
              </div>
              {ownershipEndpoints(link).map((text, i) => (
                <div key={i} className="text-fg-secondary">
                  {text}
                </div>
              ))}
            </div>
          </button>
        ))}
      </div>

      {/* Section 2: M4a+ Circuit Evidence Slot */}
      <div>
        <div className="flex items-center justify-between bg-raised/75 px-4 py-1.5 text-[11px] font-medium text-fg-muted">
          <span className="inline-flex items-center gap-1.5">
            <ShieldCheck size={12} className="text-info" />
            电路证据与缺口（M4a+）
          </span>
          <span className="font-mono text-[10px] text-fg-subtle">{evidence.length} 项</span>
        </div>
        {evidence.length === 0 ? (
          <div className="px-4 py-3 text-[11.5px] text-fg-faint">
            当前选区暂无额外电路证据条目。
          </div>
        ) : (
          <div className="divide-y divide-line/60">
            {evidence.map((ev) => {
              const badge = SOURCE_META[ev.source];
              return (
                <div
                  key={ev.id}
                  onMouseEnter={() => onHighlight(ev.ref)}
                  onMouseLeave={() => onHighlight("")}
                  className="px-4 py-2.5 text-[12px] transition hover:bg-raised/45"
                >
                  <div className="flex items-center gap-1.5">
                    <span className="font-mono font-semibold text-fg">
                      {ev.ref}
                      {ev.pin ? `.${ev.pin}` : ""}
                    </span>
                    {ev.pinName && (
                      <span className="rounded bg-raised px-1.5 py-px font-mono text-[10.5px] text-fg-secondary">
                        {ev.pinName}
                      </span>
                    )}
                    <span className="truncate font-mono text-[11px] text-fg-muted">{ev.net}</span>
                    <span
                      className={cn(
                        "ml-auto shrink-0 rounded-md border px-1.5 py-px text-[10px] font-medium",
                        badge.cls,
                      )}
                    >
                      {badge.label}
                    </span>
                  </div>
                  <p className="mt-1 text-[11.5px] text-fg-secondary">{ev.summary}</p>
                  {ev.gapHint && (
                    <p className="mt-1 flex items-start gap-1 text-[11px] text-warning">
                      <AlertTriangle size={11.5} className="mt-0.5 shrink-0" />
                      <span>{ev.gapHint}</span>
                    </p>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Section 3: Constraints & Human Locks Slot */}
      <div>
        <div className="flex items-center justify-between bg-raised/75 px-4 py-1.5 text-[11px] font-medium text-fg-muted">
          <span className="inline-flex items-center gap-1.5">
            <LockKeyhole size={12} className="text-accent" />
            约束与锁定（M4a+）
          </span>
          <span className="font-mono text-[10px] text-fg-subtle">{constraints.length} 项</span>
        </div>
        <div className="divide-y divide-line/60">
          {constraints.map((c) => (
            <div key={c.id} className="px-4 py-2.5 text-[12px]">
              <div className="flex items-center gap-1.5">
                {c.satisfied === false ? (
                  <AlertTriangle size={12} className="shrink-0 text-warning" />
                ) : (
                  <CheckCircle2 size={12} className="shrink-0 text-success" />
                )}
                <span className="font-medium text-fg">{c.label}</span>
                <span className="ml-auto shrink-0 rounded border border-line bg-app/70 px-1.5 py-px text-[10px] text-fg-subtle">
                  {CONSTRAINT_SOURCE[c.source]}
                </span>
              </div>
              {c.detail && <p className="mt-0.5 pl-4 text-[11px] text-fg-subtle">{c.detail}</p>}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
