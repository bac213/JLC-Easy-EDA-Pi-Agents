"use client";

import { useState } from "react";
import type { Approval, Review } from "@/lib/eda/pcb-layout";

type Props = {
  review: Review;
  disabled: boolean;
  change?: Approval["clearanceChange"];
  onRestore?: () => void;
  onApply: (ref: string, edges: number[]) => void;
};

const directions = ["上", "右", "下", "左"];
const zero = [0, 0, 0, 0];

export function PcbAssemblyEditor({ review, disabled, onApply, change, onRestore }: Props) {
  const [ref, setRef] = useState(review.anchor.ref);
  const rules = review.assembly ?? [];
  const refs = [...new Set([review.anchor.ref, ...review.moves.map(m => m.ref), ...rules.map(r => r.ref)])];
  const selected = refs.includes(ref) ? ref : review.anchor.ref;
  const edges = rules.find(r => r.ref === selected)?.edges ?? zero;
  return (
    <section className="border-b border-line bg-panel/60 px-3.5 py-2.5 text-[11.5px]">
      <div className="flex items-center justify-between gap-2">
        <span className="font-medium text-fg">装配留空 · mm</span>
        <select
          aria-label="装配留空器件"
          className="max-w-[55%] rounded-md border border-line bg-raised px-2 py-1 font-mono text-fg"
          value={selected}
          onChange={e => setRef(e.target.value)}
        >
          {refs.map(r => (
            <option key={r} value={r}>
              {r}{r === review.anchor.ref ? " · 主件" : ""}{rules.some(z => z.ref === r) ? " · 已设" : ""}
            </option>
          ))}
        </select>
      </div>
      <Margins key={JSON.stringify([selected, edges])} edges={edges} disabled={disabled}
        apply={values => onApply(selected, values)} />
      {change && onRestore && (
        <div className="mt-2 flex items-center justify-between gap-2 border-t border-line pt-2" role="status">
          <span className={change.warning ? "text-warning" : "text-fg-muted"}>
            {change.warning || "已按新留空重算"}
          </span>
          <button type="button" disabled={disabled} onClick={onRestore}
            className="shrink-0 rounded-md border border-line-strong px-2 py-1 text-fg hover:bg-raised disabled:opacity-50">
            恢复调整前
          </button>
        </div>
      )}
      <p className="mt-1.5 leading-relaxed text-fg-subtle">
        按画面方向额外留空，随器件旋转。挡摆件，不挡引线。仅本次预览有效。
      </p>
    </section>
  );
}

function Margins({ edges, disabled, apply }: {
  edges: number[]; disabled: boolean; apply: (values: number[]) => void;
}) {
  const [draft, setDraft] = useState(() => edges.map(String));
  const valid = draft.every(s => s !== "" && Number(s) >= 0 && Number(s) <= 100);
  const changed = draft.some((s, i) => Number(s) !== edges[i]);
  return (
    <form onSubmit={e => {
      e.preventDefault();
      if (!disabled && changed && valid) apply(draft.map(Number));
    }}>
      <div className="my-2 grid grid-cols-4 gap-1.5">
        {directions.map((d, i) => (
          <label key={d} className="text-fg-muted">
            {d}
            <input
              aria-label={d + "侧额外留空 mm"}
              type="number" min="0" max="100" step="any" disabled={disabled}
              value={draft[i]}
              onChange={e => setDraft(draft.map((v, j) => i === j ? e.target.value : v))}
              className="mt-0.5 w-full rounded-md border border-line bg-app px-1 py-1 font-mono text-fg focus:border-accent"
            />
          </label>
        ))}
      </div>
      <div className="flex items-center justify-between gap-2">
        <span className="text-fg-muted">{valid ? "0–100 mm" : "请填 0–100 mm"}</span>
        <button type="button" disabled={disabled} onClick={() => setDraft(zero.map(String))}
          className="ml-auto text-fg-muted hover:text-fg disabled:opacity-50">清零</button>
        <button type="submit" disabled={disabled || !valid || !changed}
          className="rounded-md border border-accent/40 bg-accent/10 px-2 py-1 text-accent disabled:opacity-45">
          重算预览
        </button>
      </div>
    </form>
  );
}
