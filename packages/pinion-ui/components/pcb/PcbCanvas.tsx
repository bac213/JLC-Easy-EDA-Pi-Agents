"use client";

import { useRef, useState } from "react";
import { Focus, LockKeyhole, Minus, Plus, RotateCcw } from "lucide-react";
import { pinion } from "@/lib/client";
import {
  dragEdit,
  footprintView,
  type Box,
  type Part,
  type PlacementEdit,
  type Review,
  type RouteGuide,
} from "@/lib/eda/pcb-layout";
import type {
  PcbCopperSegment,
  PcbCopperVia,
  PcbLayerKey,
  PcbLayerVisibility,
} from "@/lib/eda/pcb-workbench";
import { cn } from "@/lib/utils";
import { PcbLayerBar } from "./PcbLayerBar";

const layout = pinion.eda.pcbLayout;
const width = (b: Box) => b.maxXNm - b.minXNm;
const height = (b: Box) => b.maxYNm - b.minYNm;
// SVG engines clamp huge font sizes; use 100 drawing units per mm, not nm.
const unit = (nm: number) => nm / 10_000;

function rect(b: Box) {
  return {
    x: unit(b.minXNm),
    y: unit(-b.maxYNm),
    width: unit(width(b)),
    height: unit(height(b)),
  };
}

function Footprint({
  part,
  anchor = false,
  locked = false,
  showFrame,
  showPads,
  showOccupancy,
}: {
  part: Part;
  anchor?: boolean;
  locked?: boolean;
  showFrame: boolean;
  showPads: boolean;
  showOccupancy: boolean;
}) {
  const { frame, label } = footprintView(part);
  const size = unit(
    Math.min(
      height(label) * (label === frame ? 0.36 : 0.68),
      width(label) / (part.ref.length * 0.7),
      anchor ? Math.min(2e6, width(label) / (part.ref.length * 1.1)) : 1.15e6,
    ),
  );
  return (
    <g className={anchor ? "pcb-anchor" : locked ? "pcb-part-locked" : "pcb-part"}>
      <title>
        {part.ref + (frame
          ? ` · 封装框 ${(width(frame) / 1e6).toFixed(3)} × ${(height(frame) / 1e6).toFixed(3)} mm`
          : " · 仅有占用数据")}
      </title>
      {showFrame && frame && (
        <rect className="pcb-frame" {...rect(frame)} vectorEffect="non-scaling-stroke" />
      )}
      {showPads &&
        part.pads.map((pad, i) => <rect className="pcb-pad" key={i} {...rect(pad)} />)}
      {(showOccupancy || !frame) && (
        <rect className="pcb-occupancy" {...rect(part.bounds)} vectorEffect="non-scaling-stroke" />
      )}
      <text
        x={unit((label.minXNm + label.maxXNm) / 2)}
        y={unit(-(label.minYNm + label.maxYNm) / 2)}
        textAnchor="middle"
        dominantBaseline="central"
        fontSize={size}
        fontWeight={650}
        strokeWidth={size * 0.17}
        paintOrder="stroke"
      >
        {part.ref}
      </text>
    </g>
  );
}

function Routes({
  routes,
  focus,
  scale,
}: {
  routes: RouteGuide[];
  focus: string[];
  scale: number;
}) {
  const labels: { x: number; y: number; width: number }[] = [];
  const ordered = routes.slice().sort((a, b) => b.points.at(-1)!.yNm - a.points.at(-1)!.yNm);
  return (
    <g pointerEvents="none">
      <defs>
        <marker
          id="pcbExitArrow"
          viewBox="0 0 10 10"
          refX="9"
          refY="5"
          markerUnits="userSpaceOnUse"
          markerWidth={scale * 9}
          markerHeight={scale * 9}
          orient="auto"
        >
          <path d="M0 0 L10 5 L0 10 L2.5 5 Z" fill="var(--pcb-guide-exit)" />
        </marker>
      </defs>
      {ordered.map((r, i) => {
        const exit = r.kind === "exit";
        const lit = focus.includes(r.net);
        const dim = focus.length > 0 && !lit;
        const end = r.points.at(-1)!;
        const prev = r.points.at(-2);
        const x = unit(end.xNm);
        const y = unit(-end.yNm);
        const dx = prev ? Math.sign(end.xNm - prev.xNm) : 0;
        const dy = prev ? Math.sign(prev.yNm - end.yNm) : 0;
        const color = r.reason
          ? "var(--pcb-unresolved)"
          : exit
            ? "var(--pcb-guide-exit)"
            : "var(--pcb-guide-local)";
        const size = scale * (lit ? 12 : 10);
        const w = size * (r.net.length * 0.63 + 0.4);
        const tx = x + (dx && !dy ? dx * (w / 2 + scale * 7) : 0);
        const offsets = dy ? [dy, 2.2 * dy, 3.4 * dy] : [0, 1.2, 2.4, 3.6];
        const ty =
          exit && !r.reason
            ? offsets
                .map((k) => y + k * size)
                .find(
                  (v) =>
                    !labels.some(
                      (p) => Math.abs(p.x - tx) < (w + p.width) / 2 && Math.abs(p.y - v) < size * 1.15,
                    ),
                )
            : undefined;
        const showLabel = ty !== undefined;
        if (showLabel) labels.push({ x: tx, y: ty, width: w });
        return (
          <g key={i} data-route={r.kind} data-net={r.net} opacity={dim ? 0.42 : 1}>
            {r.reason ? (
              <circle
                cx={x}
                cy={y}
                r={scale * 5.2}
                fill="none"
                stroke={color}
                strokeWidth={2}
                vectorEffect="non-scaling-stroke"
              />
            ) : (
              <polyline
                points={r.points.map((p) => [unit(p.xNm), unit(-p.yNm)].join(",")).join(" ")}
                fill="none"
                vectorEffect="non-scaling-stroke"
                stroke={color}
                strokeWidth={lit ? 3 : exit ? 1.7 : 2.1}
                strokeLinejoin="round"
                strokeLinecap="round"
                markerEnd={exit ? "url(#pcbExitArrow)" : undefined}
              />
            )}
            {showLabel && !dy && ty !== y && (
              <line
                x1={x}
                y1={y}
                x2={x + dx * scale * 6}
                y2={ty}
                stroke={color}
                strokeOpacity={0.6}
                vectorEffect="non-scaling-stroke"
              />
            )}
            {showLabel && (
              <text
                x={tx}
                y={ty}
                fontSize={size}
                style={{ fill: color }}
                strokeWidth={size * 0.28}
                textAnchor="middle"
                dominantBaseline="central"
                paintOrder="stroke"
              >
                {r.net}
              </text>
            )}
          </g>
        );
      })}
    </g>
  );
}

function CopperOverlay({
  segments,
  vias = [],
  showProposed,
  showExisting,
  focus,
}: {
  segments: PcbCopperSegment[];
  vias?: PcbCopperVia[];
  showProposed: boolean;
  showExisting: boolean;
  focus: string[];
}) {
  return (
    <g pointerEvents="none" data-layer="copper-preview">
      {segments.map((seg) => {
        if (seg.status === "unsupported" || seg.points.length < 2) return null;
        if (seg.status === "preserved" && !showExisting) return null;
        if (seg.status !== "preserved" && !showProposed) return null;
        const lit = focus.includes(seg.net);
        const dim = focus.length > 0 && !lit;
        const cls =
          seg.status === "preserved"
            ? "pcb-copper-existing"
            : seg.layer === "bottom"
              ? "pcb-copper-proposed-bottom"
              : seg.layer === "inner"
                ? "pcb-copper-proposed-inner"
                : "pcb-copper-proposed-top";
        // Physical width in drawing units (100 units = 1 mm)
        const strokeUnits = seg.widthMm * 100;
        return (
          <g key={seg.id} data-copper-status={seg.status} data-net={seg.net} opacity={dim ? 0.3 : lit ? 1 : 0.86}>
            <polyline
              points={seg.points.map((p) => [unit(p.xNm), unit(-p.yNm)].join(",")).join(" ")}
              className={cls}
              strokeWidth={strokeUnits}
            />
          </g>
        );
      })}
      {showProposed &&
        vias.map((v) => {
          const lit = focus.includes(v.net);
          const dim = focus.length > 0 && !lit;
          const cx = unit(v.xNm);
          const cy = unit(-v.yNm);
          const outerR = Math.max(12, unit(v.diameterNm / 2));
          const holeR = Math.max(5, unit(v.holeNm / 2));
          return (
            <g key={v.id} data-via-net={v.net} opacity={dim ? 0.35 : 0.95}>
              <circle cx={cx} cy={cy} r={outerR} className="pcb-via-ring" vectorEffect="non-scaling-stroke" />
              <circle cx={cx} cy={cy} r={holeR} className="pcb-via-hole" />
            </g>
          );
        })}
    </g>
  );
}

export type CanvasEditor = {
  ticket: string;
  depth: number;
  prior?: "before";
  stage: (edit: PlacementEdit) => void;
  show: (r?: Review) => void;
  beginDrag: () => void;
};

type Gesture = {
  pointer: number;
  x: number;
  y: number;
  scale: number;
  start: { x: number; y: number };
  ref?: string;
  dx: number;
  dy: number;
  turn: 0 | 90 | 180 | 270;
  edit?: PlacementEdit;
  moveOnly?: boolean;
};

export function PcbCanvas({
  review,
  baselineReview,
  active,
  highlight,
  editor,
  net,
  layers,
  onToggleLayer,
  copperSegments = [],
  copperVias = [],
  lockedRefs = [],
  historyLocks = [],
  onToggleLock,
  isTrialView = false,
}: {
  review: Review;
  /** The other side of the comparison; only draw ghosts on the proposed side. */
  baselineReview?: Review;
  active: string;
  highlight: (ref: string) => void;
  editor?: CanvasEditor;
  net: string;
  layers: PcbLayerVisibility;
  onToggleLayer: (key: PcbLayerKey) => void;
  copperSegments?: PcbCopperSegment[];
  copperVias?: PcbCopperVia[];
  lockedRefs?: string[];
  historyLocks?: string[];
  onToggleLock?: (ref: string) => void;
  isTrialView?: boolean;
}) {
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [selection, select] = useState("");
  const [crop, setCrop] = useState(review.crop);
  const [cursorMm, setCursorMm] = useState<{ x: number; y: number } | null>(null);
  const drag = useRef<Gesture | null>(null);
  const [cursorBox, setCursorBox] = useState<Box>();
  const [snap, setSnap] = useState<{
    review?: Review;
    label: string;
    ticket: string;
    peer?: string;
  } | null>(null);
  const sampling = useRef(false);

  const preview = editor && snap?.ticket === editor.ticket ? snap : null;
  const shown = preview?.review ?? review;
  const { moves, anchor } = shown;
  const selected = moves.find((m) => m.ref === selection);
  const focus = net
    ? [net]
    : (shown.routes?.filter((r) => r.ref === (active || selected?.ref)).map((r) => r.net) ?? []);
  const guides = new Map(shown.channels?.flatMap((c) => c.lanes.map((l) => [l.ref, l.points] as const)));
  const w = width(crop) / zoom;
  const h = height(crop) / zoom;
  const x = (crop.minXNm + crop.maxXNm - w) / 2 + pan.x;
  const y = (-crop.minYNm - crop.maxYNm - h) / 2 + pan.y;

  const anchorCx = (anchor.bounds.minXNm + anchor.bounds.maxXNm) / 2;
  const anchorCy = (anchor.bounds.minYNm + anchor.bounds.maxYNm) / 2;

  const changeZoom = (k: number) => setZoom((z) => Math.min(8, Math.max(0.5, z * k)));

  function stop() {
    drag.current = null;
    setCursorBox(undefined);
    setSnap(null);
    editor?.show();
  }

  async function sample(d: Gesture) {
    if (!editor || !d.ref) return;
    d.edit = dragEdit(review.moves, d.ref, d.dx, d.dy, d.turn, d.moveOnly);
    const part = review.moves.find(m => m.ref === d.ref);
    if (part) {
      const b = part.bounds;
      const cx = (b.minXNm + b.maxXNm) / 2 + d.dx, cy = (b.minYNm + b.maxYNm) / 2 + d.dy;
      const hw = (d.turn % 180 ? height(b) : width(b)) / 2;
      const hh = (d.turn % 180 ? width(b) : height(b)) / 2;
      setCursorBox({minXNm:cx-hw, maxXNm:cx+hw, minYNm:cy-hh, maxYNm:cy+hh});
    }
    if (sampling.current) return;
    sampling.current = true;
    const { ticket, prior } = editor;
    try {
      while (d === drag.current && d.edit) {
        const edit: PlacementEdit = d.edit;
        try {
          const result = await layout.adjust(ticket, edit, false, prior);
          if (d === drag.current) {
            const peer =
              edit.kind === "swap"
                ? result.review.moves.find((m) => m.ref === edit.peer)
                : undefined;
            setSnap({
              ticket,
              review: result.review,
              peer: peer?.ref,
              label: peer ? `交换 ↔ ${peer.ref} · ${peer.rotation}°` : "松开暂存",
            });
            editor.show(result.review);
          }
        } catch (error) {
          if (d === drag.current) {
            editor.show();
            setSnap({
              ticket,
              label: error instanceof Error ? error.message : "无法吸附",
            });
          }
        }
        if (d.edit === edit) break;
      }
    } finally {
      sampling.current = false;
    }
  }

  function rotate(angle: 90 | 180) {
    if (!editor || !selected?.rotatable) return;
    const d = drag.current;
    if (d?.ref) {
      d.turn = ((d.turn + angle) % 360) as Gesture["turn"];
      void sample(d);
    } else {
      editor.stage({ kind: "rotate", ref: selected.ref, turn: angle });
    }
  }

  // A 180° turn can swap the pad nets while leaving the outline unchanged.
  const changed = !preview && baselineReview
      ? baselineReview.moves.filter((bm) => {
          const cur = shown.moves.find((m) => m.ref === bm.ref);
          if (!cur) return false;
          return (
            cur.bounds.minXNm !== bm.bounds.minXNm ||
            cur.bounds.minYNm !== bm.bounds.minYNm ||
            cur.rotation !== bm.rotation
          );
        })
      : [];
  const trialGhosts = layers.ghostBefore && (isTrialView || copperSegments.length > 0) ? changed : [];

  return (
    <section
      className="pcb-canvas-surface relative flex min-h-0 flex-1 flex-col overflow-hidden select-none focus:outline-none"
      aria-label="局部布局预览"
      tabIndex={0}
      onKeyDown={(e) => {
        if (!editor) return;
        if (e.key === "Escape" && (drag.current || selection)) {
          e.stopPropagation();
          stop();
          select("");
          highlight("");
        } else if (
          e.key.toLowerCase() === "r" &&
          !e.ctrlKey &&
          !e.metaKey &&
          !e.altKey &&
          !e.repeat
        ) {
          e.preventDefault();
          rotate(e.shiftKey ? 180 : 90);
        } else if (
          (e.ctrlKey || e.metaKey) &&
          e.key.toLowerCase() === "z" &&
          !drag.current &&
          editor.depth
        ) {
          e.preventDefault();
          editor.stage({ kind: "undo" });
        }
      }}
    >
      <PcbLayerBar
        layers={layers}
        onToggleLayer={onToggleLayer}
        hasCopperPreview={copperSegments.length > 0}
        hasOccupancyFrame={Boolean(anchor.frame)}
        editDepth={editor?.depth ?? 0}
        canEdit={Boolean(editor)}
        onUndo={editor ? () => editor.stage({ kind: "undo" }) : undefined}
        onReset={editor ? () => editor.stage({ kind: "reset" }) : undefined}
      />

      {isTrialView && (
        <div className="pointer-events-none absolute left-1/2 top-12 z-10 -translate-x-1/2 rounded-full border border-accent/40 bg-panel/90 px-3 py-1 text-[11px] font-medium text-accent shadow-[0_6px_18px_-8px_var(--pinion-shadow-color)] backdrop-blur-md">
          Agent 建议预览{layers.ghostBefore ? " · 虚线为原位" : ""} · 写板已保护
        </div>
      )}

      <div className="relative min-h-0 flex-1">
        <svg
          className="pcb-canvas-svg"
          viewBox={[x, y, w, h].map(unit).join(" ")}
          onWheel={(e) => {
            if (!drag.current) changeZoom(e.deltaY < 0 ? 1.2 : 1 / 1.2);
          }}
          onPointerDown={(e) => {
            if (drag.current || e.button !== 0) return;
            const svg = e.currentTarget;
            svg.closest("section")?.focus({ preventScroll: true });
            const ref =
              (e.target as Element).closest("[data-part]")?.getAttribute("data-part") ?? undefined;
            select(ref ?? "");
            highlight("");
            svg.setPointerCapture(e.pointerId);
            if (ref && editor) editor.beginDrag();
            drag.current = {
              pointer: e.pointerId,
              ref: editor ? ref : undefined,
              dx: 0,
              dy: 0,
              turn: 0,
              x: e.clientX,
              y: e.clientY,
              scale: Math.max(w / Math.max(1, svg.clientWidth), h / Math.max(1, svg.clientHeight)),
              start: pan,
            };
          }}
          onPointerMove={(e) => {
            const svg = e.currentTarget;
            const rectBox = svg.getBoundingClientRect();
            if (rectBox.width > 0 && rectBox.height > 0) {
              const scaleSvg = Math.max(w / rectBox.width, h / rectBox.height);
              const boardXNm = x + (e.clientX - rectBox.left - (rectBox.width - w / scaleSvg) / 2) * scaleSvg;
              const boardYNm = -(y + (e.clientY - rectBox.top - (rectBox.height - h / scaleSvg) / 2) * scaleSvg);
              setCursorMm({
                x: (boardXNm - anchorCx) / 1e6,
                y: (boardYNm - anchorCy) / 1e6,
              });
            }
            const d = drag.current;
            if (!d || d.pointer !== e.pointerId) return;
            d.dx = (e.clientX - d.x) * d.scale;
            d.dy = (d.y - e.clientY) * d.scale;
            d.moveOnly = e.altKey;
            if (!d.ref) setPan({ x: d.start.x - d.dx, y: d.start.y + d.dy });
            else if (d.edit || Math.hypot(d.dx, d.dy) > 3 * d.scale) void sample(d);
          }}
          onPointerLeave={() => setCursorMm(null)}
          onPointerUp={(e) => {
            const d = drag.current;
            if (!d || d.pointer !== e.pointerId) return;
            stop();
            if (d.ref && d.edit && editor) editor.stage(dragEdit(review.moves,d.ref,d.dx,d.dy,d.turn,e.altKey));
          }}
          onLostPointerCapture={stop}
          onPointerCancel={stop}
        >
          {/* Board outline */}
          <rect
            {...rect(review.board)}
            fill="none"
            stroke="var(--pinion-fg-muted)"
            strokeDasharray="7 4"
            vectorEffect="non-scaling-stroke"
          />

          {/* Obstacles */}
          {layers.obstacles &&
            shown.obstacles.map((b, i) => (
              <rect
                key={i}
                {...rect(b)}
                fill="var(--pcb-obstacle-fill)"
                stroke="var(--pcb-obstacle-stroke)"
                vectorEffect="non-scaling-stroke"
              />
            ))}

          {layers.occupancy && shown.assembly?.map(zone => {
            const part = zone.ref === anchor.ref ? anchor : moves.find(m => m.ref === zone.ref);
            if (!zone.bounds || !part) return null;
            const { x, y, width: w, height: h } = rect(zone.bounds);
            const inner = rect(part.bounds);
            return (
              <path key={zone.ref} data-assembly={zone.ref} pointerEvents="none"
                d={`M${x} ${y}h${w}v${h}h${-w}Z M${inner.x} ${inner.y}h${inner.width}v${inner.height}h${-inner.width}Z`}
                fillRule="evenodd" fill="var(--pinion-warning)" fillOpacity={0.16}
                stroke="var(--pinion-warning)" strokeDasharray="5 3" vectorEffect="non-scaling-stroke" />
            );
          })}

          {(copperSegments.length > 0 || copperVias.length > 0) && (
            <CopperOverlay
              segments={copperSegments}
              vias={copperVias}
              showProposed={layers.proposedCopper}
              showExisting={layers.existingCopper}
              focus={focus}
            />
          )}

          {/* Fixed anchor IC */}
          <Footprint
            part={anchor}
            anchor
            showFrame={layers.footprints}
            showPads={layers.pads}
            showOccupancy={layers.occupancy}
          />

          {/* Bridge reservations */}
          {layers.obstacles &&
            layers.guides &&
            shown.channels?.map(
              ({ bridge }) =>
                bridge && (
                  <rect
                    key={bridge.ref}
                    {...rect(bridge.bounds)}
                    fill="none"
                    stroke="var(--pcb-guide-local)"
                    strokeDasharray="3 4"
                    vectorEffect="non-scaling-stroke"
                  >
                    <title>{`${bridge.ref} 预留范围，不会移动该器件`}</title>
                  </rect>
                ),
            )}

          {/* Drag ghost outlines */}
          {layers.ghostBefore &&
            preview?.review &&
            review.moves
              .filter((m) => m.ref === selection || m.ref === preview.peer)
              .map((m) => (
                <rect
                  key={`drag-ghost-${m.ref}`}
                  {...rect(m.bounds)}
                  className="pcb-ghost-box"
                  vectorEffect="non-scaling-stroke"
                />
              ))}

          {/* Trial proposal ghost outlines */}
          {trialGhosts.map((m) => (
            <rect
              key={`trial-ghost-${m.ref}`}
              {...rect(m.bounds)}
              className="pcb-ghost-box"
              vectorEffect="non-scaling-stroke"
            />
          ))}

          {/* Route guides (yellow local / blue exit / red unresolved) */}
          {layers.guides && shown.routes && (
            <Routes
              routes={layers.proposedCopper && copperSegments.length
                ? shown.routes.filter(r => r.kind === "exit")
                : shown.routes}
              focus={focus}
              scale={unit(Math.max(w, h)) / 560}
            />
          )}

          {/* Peripheral candidate parts */}
          {moves.map((m) => {
            const isLocked = lockedRefs.includes(m.ref);
            const isLit = m.ref === active || m.ref === selected?.ref || m.ref === preview?.peer ||
              changed.some((old) => old.ref === m.ref);
            return (
              <g
                key={m.ref}
                data-part={m.ref}
                opacity={active && active !== m.ref && selected?.ref !== m.ref ? 0.35 : 1}
                onPointerEnter={() => {
                  if (!drag.current) highlight(m.ref);
                }}
                onPointerLeave={() => highlight("")}
              >
                <rect
                  {...rect(m.bounds)}
                  fill="transparent"
                  stroke={
                    selected?.ref === m.ref || preview?.peer === m.ref
                      ? "var(--pinion-accent)"
                      : "none"
                  }
                  vectorEffect="non-scaling-stroke"
                  strokeWidth={2}
                />
                <Footprint
                  part={m}
                  locked={isLocked}
                  showFrame={layers.footprints}
                  showPads={layers.pads}
                  showOccupancy={layers.occupancy}
                />
                {layers.netLabels &&
                  isLit &&
                  m.pads.map((pad, i) => {
                    const padNet = m.padNets?.[i];
                    return (
                      padNet && (
                        <text
                          key={i}
                          className="pcb-pad-net"
                          textAnchor="middle"
                          dominantBaseline="middle"
                          fontSize={unit(
                            Math.min(height(pad) * 0.34, width(pad) / (padNet.length * 0.74)),
                          )}
                          x={unit((pad.minXNm + pad.maxXNm) / 2)}
                          y={unit(-(pad.minYNm + pad.maxYNm) / 2)}
                        >
                          {padNet}
                        </text>
                      )
                    );
                  })}
                {layers.guides && !shown.routes && (
                  <polyline
                    fill="none"
                    points={
                      guides.get(m.ref)?.map((p) => [unit(p.xNm), unit(-p.yNm)].join(",")).join(" ") ??
                      [unit(m.x), unit(-m.y), unit(m.tx), unit(-m.ty)].join(" ")
                    }
                    vectorEffect="non-scaling-stroke"
                    stroke="var(--pcb-guide-local)"
                    strokeWidth={active === m.ref ? 2.4 : 1.5}
                    strokeDasharray="5 4"
                    pointerEvents="none"
                  />
                )}
              </g>
            );
          })}

          {layers.guides &&
            !shown.routes &&
            selected &&
            shown.access?.affected.map((p) => (
              <line
                key={p.pin}
                x1={unit(p.x)}
                y1={unit(-p.y)}
                x2={unit(p.tx)}
                y2={unit(-p.ty)}
                stroke="var(--pcb-guide-local)"
                strokeWidth="2"
                opacity="0.8"
                vectorEffect="non-scaling-stroke"
                pointerEvents="none"
              />
            ))}

          {layers.guides &&
            !shown.routes &&
            shown.feeds?.map(
              (f) =>
                f.start &&
                f.end && (
                  <g
                    key={f.ref}
                    opacity={active && active !== f.ref ? 0.35 : 1}
                    pointerEvents="none"
                  >
                    <line
                      x1={unit(f.start.xNm)}
                      y1={unit(-f.start.yNm)}
                      x2={unit(f.end.xNm)}
                      y2={unit(-f.end.yNm)}
                      vectorEffect="non-scaling-stroke"
                      stroke="var(--pcb-part)"
                      strokeDasharray="3 3"
                      strokeWidth="2"
                    />
                    <circle
                      cx={unit(f.end.xNm)}
                      cy={unit(-f.end.yNm)}
                      r={(3 * unit(w)) / 1000}
                      fill="var(--pcb-part)"
                    />
                  </g>
                ),
            )}
          {cursorBox && (
            <rect {...rect(cursorBox)} pointerEvents="none" vectorEffect="non-scaling-stroke"
              strokeDasharray="4 3" strokeWidth={1.5} fill="none"
              stroke={preview && !preview.review ? "var(--pcb-unresolved)" : "var(--pinion-fg)"} />
          )}
        </svg>

        {/* Floating Selection Transform HUD */}
        {selected && (
          <div className="glass-popover absolute bottom-14 left-1/2 z-10 flex max-w-[94%] -translate-x-1/2 items-center gap-2 rounded-xl border px-3 py-1.5 text-[12px] shadow-[0_8px_24px_-10px_var(--pinion-shadow-color)]">
            <span className="font-mono font-semibold text-fg">
              {selected.ref} · {selected.rotation ?? 0}°
            </span>
            {editor && (
              <>
                <button
                  type="button"
                  title="逆时针转 90° (R)"
                  disabled={!selected.rotatable}
                  onClick={() => rotate(90)}
                  className="btn-press inline-flex items-center gap-1 rounded-md border border-line-strong bg-raised px-2 py-0.5 text-[11px] font-medium text-fg transition hover:bg-active disabled:opacity-40"
                >
                  <RotateCcw size={11} />
                  90°
                </button>
                <button
                  type="button"
                  title="掉头 (Shift+R)"
                  disabled={!selected.rotatable}
                  onClick={() => rotate(180)}
                  className="btn-press inline-flex items-center rounded-md border border-line-strong bg-raised px-2 py-0.5 text-[11px] font-medium text-fg transition hover:bg-active disabled:opacity-40"
                >
                  180°
                </button>
              </>
            )}
            {onToggleLock && (
              <button
                type="button"
                aria-pressed={lockedRefs.includes(selected.ref)}
                disabled={historyLocks.includes(selected.ref)}
                title={historyLocks.includes(selected.ref)
                  ? "已人工调整，撤销相关调整后才能解除保护"
                  : "仅保护当前器件不被 Agent 调整，不限制人工操作或重新求解归属"}
                onClick={() => onToggleLock(selected.ref)}
                className={cn(
                  "btn-press inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] font-medium transition",
                  lockedRefs.includes(selected.ref)
                    ? "border-accent/40 bg-accent/15 text-accent"
                    : "border-line bg-panel text-fg-muted hover:bg-raised hover:text-fg",
                )}
              >
                <LockKeyhole size={10.5} />
                <span>{lockedRefs.includes(selected.ref) ? "已保护" : "禁止 Agent 移动"}</span>
              </button>
            )}
            <span className={cn("font-mono text-[11px]",preview && !preview.review ? "text-danger" : "truncate text-fg-secondary")}>
              {preview?.label ?? selected.padNets?.join(" / ")}
            </span>
          </div>
        )}

        {/* Bottom Canvas Status & Zoom HUD */}
        <div className="pointer-events-none absolute inset-x-3 bottom-2.5 z-10 flex items-center justify-between gap-2">
          <div className="glass-pill pointer-events-auto hidden items-center gap-2 rounded-xl border px-2.5 py-1 font-mono text-[10.5px] tabular-nums text-fg-muted sm:flex">
            <span className="text-success">TopLayer</span>
            <span className="text-fg-faint">·</span>
            <span>栅格 2 mil</span>
            <span className="text-fg-faint">·</span>
            <span className="min-w-[110px]">
              {cursorMm
                ? `(${cursorMm.x >= 0 ? "+" : ""}${cursorMm.x.toFixed(2)}, ${cursorMm.y >= 0 ? "+" : ""}${cursorMm.y.toFixed(2)}) mm`
                : "相对主件 (mm)"}
            </span>
          </div>

          <div className="glass-pill pointer-events-auto mx-auto flex items-center gap-0.5 rounded-xl border p-0.5 sm:mx-0">
            <button
              type="button"
              title="缩小"
              onClick={() => changeZoom(1 / 1.25)}
              className="btn-press rounded-lg p-1.5 text-fg-secondary transition hover:bg-raised hover:text-fg"
            >
              <Minus size={13} />
            </button>
            <span className="w-11 text-center font-mono text-[11px] tabular-nums text-fg-secondary">
              {Math.round(100 * zoom)}%
            </span>
            <button
              type="button"
              title="放大"
              onClick={() => changeZoom(1.25)}
              className="btn-press rounded-lg p-1.5 text-fg-secondary transition hover:bg-raised hover:text-fg"
            >
              <Plus size={13} />
            </button>
            <button
              type="button"
              title="适应窗口"
              onClick={() => {
                setZoom(1);
                setPan({ x: 0, y: 0 });
                setCrop(review.crop);
              }}
              className="btn-press rounded-lg p-1.5 text-fg-secondary transition hover:bg-raised hover:text-fg"
            >
              <Focus size={13} />
            </button>
          </div>
        </div>
      </div>
    </section>
  );
}
