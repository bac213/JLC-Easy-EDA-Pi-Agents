import type { CopperEvidence } from './pcbCopperCapture.js';
import type { drawing } from './layoutService.js';
import type { Proposal } from './peripheralPolicy.js';
import type { PointNm } from './peripheralTypes.js';
import type { ApprovedCopperStroke, ApprovedVia } from './pcbCanvasTx.js';
import {
  route3DWithRustWorker,
  type Route3DConnectionInput,
  type Route3DLineInput,
  type Route3DObstacleInput,
  type Route3DPadInput,
} from './rustCoreBridge.js';
import { clear, expand, GRID, requireState, type Body, type Pin, type Scene } from './scene.js';
import { inside } from './guideSearch.js';
import { pose } from './pose.js';
import { previewCopper } from './copperPreview.js';

export type CopperLayerKind = 'top' | 'bottom' | 'inner';

export interface PreviewCopperSegment3D {
  id: string;
  layer: CopperLayerKind;
  layerId?: number;
  net: string;
  widthMm: number;
  status: 'proposed' | 'preserved' | 'unsupported';
  fromRef: string;
  fromPin: string;
  toRef?: string;
  toPin?: string;
  points: PointNm[];
  reason?: string;
  checks: {
    sameLayer: boolean;
    clearanceOk: boolean;
    boardEdgeOk: boolean;
    connected: boolean;
  };
}

export interface PreviewCopperVia3D {
  id: string;
  connId: string;
  net: string;
  xNm: number;
  yNm: number;
  holeNm: number;
  diameterNm: number;
  fromLayer: number;
  toLayer: number;
}

export interface PreviewCopper3DResult {
  engine: 'rust-3d' | 'ts-fallback';
  memoryBytes?: number;
  iterationsUsed?: number;
  durationMs?: number;
  widthMm: number;
  padMm: number;
  trackMm: number;
  edgeMm: number;
  viaHoleMm?: number;
  viaDiameterMm?: number;
  segments: PreviewCopperSegment3D[];
  vias: PreviewCopperVia3D[];
  exits: number;
  unresolvedExits: number;
  note: string;
}

function layerKind(layerId: number): CopperLayerKind {
  if (layerId === 1) return 'top';
  if (layerId === 2) return 'bottom';
  return 'inner';
}

export function flattenProposedCopper3D(
  segments: ReadonlyArray<PreviewCopperSegment3D>,
): ApprovedCopperStroke[] {
  const out: ApprovedCopperStroke[] = [];
  for (const seg of segments) {
    if (seg.status !== 'proposed' || seg.points.length < 2) continue;
    const layer = seg.layerId ?? (seg.layer === 'bottom' ? 2 : 1);
    const widthNm = Math.round(seg.widthMm * 1e6);
    for (let i = 1; i < seg.points.length; i++) {
      const a = seg.points[i - 1];
      const b = seg.points[i];
      if (a.xNm === b.xNm && a.yNm === b.yNm) continue;
      out.push({
        net: seg.net,
        layer,
        widthNm,
        a: { xNm: a.xNm, yNm: a.yNm },
        b: { xNm: b.xNm, yNm: b.yNm },
      });
    }
  }
  return out;
}

export function flattenApprovedVias(vias: ReadonlyArray<PreviewCopperVia3D>): ApprovedVia[] {
  return vias.map((v) => ({
    net: v.net,
    xNm: v.xNm,
    yNm: v.yNm,
    holeNm: v.holeNm,
    diameterNm: v.diameterNm,
  }));
}

/**
 * Unified M2 materialized 3D copper + via preview backed by the persistent Rust
 * `eda-core` 3D voxel router, with automatic graceful fallback to TS `previewCopper`.
 */
export async function previewCopperMaterialized(
  scene: Scene,
  plan: Proposal,
  view: ReturnType<typeof drawing>,
  data: CopperEvidence,
): Promise<PreviewCopper3DResult> {
  const { rules: r } = data;
  requireState(
    r &&
      [r.width, r.minWidth, r.maxWidth, r.pad, r.track, r.edge, r.other].every(
        (n) => Number.isSafeInteger(n) && n > 0,
      ) &&
      r.minWidth <= r.width &&
      r.width <= r.maxWidth,
    '缺少可核实的补线规则',
  );

  const bodies = new Map(scene.parts.map((c) => [c.id, c]));
  const anchor = bodies.get(plan.anchor)!;
  const anchorLayer = anchor.layer;
  requireState(anchorLayer === 1 || anchorLayer === 2, '补线仅支持顶层和底层主件');

  const placed = plan.moves.map((m) => pose(bodies.get(m.id)!, m));
  const placedById = new Map(placed.map((c) => [c.id, c]));
  const selectedIds = new Set([anchor.id, ...placed.map((c) => c.id)]);
  const verifiedPads = new Set(data.pads);
  const allowedNets = new Set(data.nets);

  // Determine signal copper layer stack (anchor layer prioritized first)
  const rawSignalLayers = scene.copperLayers?.length
    ? scene.copperLayers.filter((l) => l.signal).map((l) => l.id)
    : [1, 2];
  const signalLayers = [
    anchorLayer,
    ...rawSignalLayers.filter((id) => id !== anchorLayer),
  ];

  const viaHoleNm = data.viaSpec?.holeNm ?? 250_000;
  const viaDiameterNm = data.viaSpec?.diameterNm ?? 450_000;
  const allowVias = signalLayers.length > 1;

  // Compute tight local window around anchor + all placed parts (+ 8 mm margin), clipped to board
  let minX = anchor.bounds.minXNm;
  let minY = anchor.bounds.minYNm;
  let maxX = anchor.bounds.maxXNm;
  let maxY = anchor.bounds.maxYNm;
  for (const p of placed) {
    minX = Math.min(minX, p.bounds.minXNm);
    minY = Math.min(minY, p.bounds.minYNm);
    maxX = Math.max(maxX, p.bounds.maxXNm);
    maxY = Math.max(maxY, p.bounds.maxYNm);
  }
  const marginNm = 8_000_000;
  const window = {
    minXNm: Math.max(scene.board.minXNm, minX - marginNm),
    minYNm: Math.max(scene.board.minYNm, minY - marginNm),
    maxXNm: Math.min(scene.board.maxXNm, maxX + marginNm),
    maxYNm: Math.min(scene.board.maxYNm, maxY + marginNm),
  };
  const edgeInset = r.edge + Math.ceil(r.width / 2);
  const usable = expand(scene.board, -edgeInset);

  const preservedSegments: PreviewCopperSegment3D[] = [];
  const obstacles: Route3DObstacleInput[] = [];
  const existingLines: Route3DLineInput[] = [];
  const linesById = new Map(data.lines.map((l) => [l.id, l]));

  // Non-selected fixed parts in window are obstacles on their layer
  for (const part of scene.parts) {
    if (selectedIds.has(part.id)) continue;
    if (clear(part.bounds, window, r.other + r.width)) continue;
    obstacles.push({
      layer: part.layer === 1 || part.layer === 2 ? part.layer : 0,
      net: '',
      bounds: part.bounds,
    });
  }

  for (const o of scene.obstacles) {
    if (clear(o.bounds, window, r.other + r.width)) continue;
    const l = linesById.get(o.id);
    if (
      o.type === 'Line' &&
      l &&
      l.layer === o.layer &&
      l.net === o.net &&
      signalLayers.includes(l.layer) &&
      [l.a.xNm, l.a.yNm, l.b.xNm, l.b.yNm, l.width].every(Number.isSafeInteger) &&
      l.width > 0
    ) {
      preservedSegments.push({
        id: 'existing-' + preservedSegments.length,
        layer: layerKind(l.layer),
        layerId: l.layer,
        net: l.net,
        widthMm: l.width / 1e6,
        status: 'preserved',
        fromRef: '已有铜',
        fromPin: '',
        points: [
          { xNm: l.a.xNm, yNm: l.a.yNm },
          { xNm: l.b.xNm, yNm: l.b.yNm },
        ],
        checks: {
          sameLayer: l.layer === anchorLayer,
          clearanceOk: true,
          boardEdgeOk: true,
          connected: true,
        },
      });
      existingLines.push({
        layer: l.layer,
        net: l.net,
        widthNm: l.width + 10_160,
        a: l.a,
        b: l.b,
      });
    } else {
      obstacles.push({
        layer: o.type === 'Via' ? 12 : o.layer,
        net: o.net,
        bounds: o.bounds,
      });
    }
  }

  // Existing standalone vias from capture
  for (const v of data.vias ?? []) {
    const rad = Math.ceil(v.diameterNm / 2);
    const bounds = {
      minXNm: v.xNm - rad,
      minYNm: v.yNm - rad,
      maxXNm: v.xNm + rad,
      maxYNm: v.yNm + rad,
    };
    if (clear(bounds, window, r.other + r.width)) continue;
    obstacles.push({ layer: 12, net: v.net, bounds });
  }

  // Collect all posed pads for anchor + moved parts
  const pads: Route3DPadInput[] = [];
  for (const part of [anchor, ...placed]) {
    for (const pin of part.pins) {
      pads.push({
        id: pin.id,
        net: pin.net,
        layer: pin.layer,
        center: { xNm: pin.xNm, yNm: pin.yNm },
        bounds: pin.bounds,
      });
    }
  }

  const verifiedTerminal = (body: Body, pin: Pin) =>
    verifiedPads.has(pin.id) &&
    signalLayers.includes(pin.layer) &&
    body.addIntoBom !== false &&
    inside(pin, pin.bounds);

  const connections: Route3DConnectionInput[] = [];
  const connMeta = new Map<
    string,
    { fromRef: string; fromPin: string; toRef: string; toPin: string; fromPt: PointNm; toPt: PointNm; layer: number }
  >();
  const unsupportedSegments: PreviewCopperSegment3D[] = [];

  for (const m of plan.moves) {
    const body = placedById.get(m.id);
    if (!body) continue;
    const fromPin = body.pins.find((p) => p.number === m.pin && p.net === m.net);
    const toPin = anchor.pins.find((p) => p.number === m.target && p.net === m.net);
    if (!fromPin || !toPin) continue;

    if (!allowedNets.has(m.net)) {
      unsupportedSegments.push({
        id: `unsupported-${m.ref}-${m.pin}`,
        layer: layerKind(fromPin.layer),
        layerId: fromPin.layer,
        net: m.net,
        widthMm: r.width / 1e6,
        status: 'unsupported',
        fromRef: anchor.ref,
        fromPin: m.target,
        toRef: m.ref,
        toPin: m.pin,
        points: [
          { xNm: toPin.xNm, yNm: toPin.yNm },
          { xNm: fromPin.xNm, yNm: fromPin.yNm },
        ],
        reason: '网络存在差分/特殊线宽规则，需人工核验',
        checks: { sameLayer: fromPin.layer === toPin.layer, clearanceOk: false, boardEdgeOk: true, connected: false },
      });
      continue;
    }

    if (!verifiedTerminal(body, fromPin) || !verifiedTerminal(anchor, toPin)) {
      unsupportedSegments.push({
        id: `unsupported-${m.ref}-${m.pin}`,
        layer: layerKind(fromPin.layer),
        layerId: fromPin.layer,
        net: m.net,
        widthMm: r.width / 1e6,
        status: 'unsupported',
        fromRef: anchor.ref,
        fromPin: m.target,
        toRef: m.ref,
        toPin: m.pin,
        points: [
          { xNm: toPin.xNm, yNm: toPin.yNm },
          { xNm: fromPin.xNm, yNm: fromPin.yNm },
        ],
        reason: '焊盘含异形/通孔/DNP 属性，本版不自动布铜',
        checks: { sameLayer: fromPin.layer === toPin.layer, clearanceOk: false, boardEdgeOk: true, connected: false },
      });
      continue;
    }

    const connId = `${anchor.ref}.${m.target}->${m.ref}.${m.pin}`;
    connMeta.set(connId, {
      fromRef: anchor.ref,
      fromPin: m.target,
      toRef: m.ref,
      toPin: m.pin,
      fromPt: { xNm: toPin.xNm, yNm: toPin.yNm },
      toPt: { xNm: fromPin.xNm, yNm: fromPin.yNm },
      layer: toPin.layer,
    });
    connections.push({
      id: connId,
      net: m.net,
      fromLayer: toPin.layer,
      toLayer: fromPin.layer,
      fromPt: { xNm: toPin.xNm, yNm: toPin.yNm },
      toPt: { xNm: fromPin.xNm, yNm: fromPin.yNm },
      fromBounds: toPin.bounds,
      toBounds: fromPin.bounds,
      priority: /^C\d+$/i.test(m.ref) ? 20 : 10,
    });
  }

  const rustRes = await route3DWithRustWorker({
    window,
    usable,
    gridNm: GRID,
    layers: signalLayers,
    trackWidthNm: r.width,
    clearanceNm: Math.max(r.pad, r.track),
    viaHoleNm,
    viaDiameterNm,
    allowVias,
    obstacles,
    existingLines,
    pads,
    connections,
  }).catch(() => null);

  if (!rustRes) {
    // Graceful fallback to legacy single-layer TS router if Rust binary is unavailable
    const legacy = previewCopper(scene, plan, view, data);
    return {
      engine: 'ts-fallback',
      widthMm: legacy.widthMm,
      padMm: legacy.padMm,
      trackMm: legacy.trackMm,
      edgeMm: legacy.edgeMm,
      segments: legacy.segments.map((s) => ({
        ...s,
        layerId: s.layer === 'bottom' ? 2 : 1,
      })),
      vias: [],
      exits: legacy.exits,
      unresolvedExits: legacy.unresolvedExits,
      note: 'TS 单层补线兜底模式（Rust 引擎不可用）',
    };
  }

  // Group Rust materialized tracks by (connId, layer) into contiguous polylines
  const proposedSegments: PreviewCopperSegment3D[] = [];
  const byConn = new Map<string, typeof rustRes.tracks>();
  for (const t of rustRes.tracks) {
    const arr = byConn.get(t.connId) ?? [];
    arr.push(t);
    byConn.set(t.connId, arr);
  }

  for (const [connId, segs] of byConn.entries()) {
    const meta = connMeta.get(connId);
    if (!meta || !segs.length) continue;
    // Split into contiguous layer runs
    let runLayer = segs[0].layer;
    let pts: PointNm[] = [segs[0].a, segs[0].b];
    const flushRun = (idx: number) => {
      proposedSegments.push({
        id: `rust3d-${connId}-${idx}`,
        layer: layerKind(runLayer),
        layerId: runLayer,
        net: segs[0].net,
        widthMm: segs[0].widthNm / 1e6,
        status: 'proposed',
        fromRef: meta.fromRef,
        fromPin: meta.fromPin,
        toRef: meta.toRef,
        toPin: meta.toPin,
        points: pts,
        checks: {
          sameLayer: runLayer === anchorLayer,
          clearanceOk: true,
          boardEdgeOk: true,
          connected: true,
        },
      });
    };
    let runIdx = 0;
    for (let i = 1; i < segs.length; i++) {
      const s = segs[i];
      const prevEnd = pts[pts.length - 1];
      if (s.layer === runLayer && prevEnd.xNm === s.a.xNm && prevEnd.yNm === s.a.yNm) {
        pts.push(s.b);
      } else {
        flushRun(runIdx++);
        runLayer = s.layer;
        pts = [s.a, s.b];
      }
    }
    flushRun(runIdx);
  }

  for (const u of rustRes.unresolved) {
    const meta = connMeta.get(u.connId);
    unsupportedSegments.push({
      id: `unresolved-${u.connId}`,
      layer: layerKind(meta?.layer ?? anchorLayer),
      layerId: meta?.layer ?? anchorLayer,
      net: u.net,
      widthMm: r.width / 1e6,
      status: 'unsupported',
      fromRef: meta?.fromRef ?? u.connId,
      fromPin: meta?.fromPin ?? '',
      toRef: meta?.toRef ?? anchor.ref,
      toPin: meta?.toPin ?? '',
      points: meta ? [meta.fromPt, meta.toPt] : [],
      reason: u.reason,
      checks: { sameLayer: false, clearanceOk: false, boardEdgeOk: true, connected: false },
    });
  }

  const vias: PreviewCopperVia3D[] = rustRes.vias.map((v, idx) => ({
    id: `via3d-${idx}`,
    connId: v.connId,
    net: v.net,
    xNm: v.xNm,
    yNm: v.yNm,
    holeNm: v.holeNm,
    diameterNm: v.diameterNm,
    fromLayer: v.fromLayer,
    toLayer: v.toLayer,
  }));

  const exits = view.routes.filter((g) => g.kind === 'exit');
  const unresolvedExits = exits.filter((g) => Boolean(g.reason)).length;
  const routedConns = byConn.size;
  const totalConns = connections.length;

  return {
    engine: 'rust-3d',
    memoryBytes: rustRes.memoryBytes,
    iterationsUsed: rustRes.iterationsUsed,
    durationMs: rustRes.durationMs,
    widthMm: r.width / 1e6,
    padMm: r.pad / 1e6,
    trackMm: r.track / 1e6,
    edgeMm: r.edge / 1e6,
    viaHoleMm: viaHoleNm / 1e6,
    viaDiameterMm: viaDiameterNm / 1e6,
    segments: [...preservedSegments, ...proposedSegments, ...unsupportedSegments],
    vias,
    exits: exits.length,
    unresolvedExits,
    note: `Rust 3D 体素实体布线（${signalLayers.length} 层 · ${(rustRes.memoryBytes / (1024 * 1024)).toFixed(1)} MB · ${rustRes.durationMs} ms）：连通 ${routedConns}/${totalConns}，过孔 ${vias.length} 个`,
  };
}
