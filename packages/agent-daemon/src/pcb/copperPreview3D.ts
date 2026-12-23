import type { CopperEvidence } from './pcbCopperCapture.js';
import type { drawing } from './layoutService.js';
import type { Proposal } from './peripheralPolicy.js';
import type { PointNm } from './peripheralTypes.js';
import type { ApprovedCopperStroke, ApprovedVia } from './pcbCanvasTx.js';
import {
  route3DWithRustWorker,
  type CoarsePartBoxInput,
  type CoarseVoxelMapOutput,
  type CongestionHeatmapV2Output,
  type CopperVerificationV1Output,
  type Route3DConnectionInput,
  type Route3DLineInput,
  type Route3DObstacleInput,
  type Route3DPadInput,
  type RouteHint3DInput,
} from './rustCoreBridge.js';
import {
  evaluateCopperReleaseGate,
  evaluatePlacementRescueGate,
  type CopperReleaseGateResult,
  type PlacementRescueDecision,
  type RescuePartSummary,
} from './congestionRescue.js';
import { clear, expand, GRID, requireState, type Body, type Pin, type Scene } from './scene.js';
import { inside } from './guideSearch.js';
import { pose } from './pose.js';
import { previewCopper } from './copperPreview.js';
import { detectLocalFilterClusters, localSupply } from './signalGroups.js';
import type { SignalIndex } from './signalPaths.js';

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
  rustError?: string;
  coarseMap?: CoarseVoxelMapOutput;
  verification?: CopperVerificationV1Output;
  congestionV2?: CongestionHeatmapV2Output;
  rescueGate?: PlacementRescueDecision;
  releaseGate?: CopperReleaseGateResult;
  verifiedClean?: boolean;
}

export interface PreviewCopper3DOptions {
  hints?: RouteHint3DInput[];
  withMap?: boolean;
  coarseCellNm?: number;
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
      // Skip only sub-0.01mil (< 254 nm) degenerate zero-length stubs that EasyEDA Pro rounds to a single point
      if (Math.max(Math.abs(a.xNm - b.xNm), Math.abs(a.yNm - b.yNm)) < 254) continue;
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
  options: PreviewCopper3DOptions = {},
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

  // Determine active signal copper layer stack (anchor layer prioritized first, capped at Rust 16-layer limit)
  const rawSignalLayers = scene.copperLayers?.length
    ? scene.copperLayers.filter((l) => l.signal).map((l) => l.id)
    : [1, 2];
  const uniqueSignalLayers = [...new Set([anchorLayer, ...rawSignalLayers.filter((id) => id !== anchorLayer)])];
  const signalLayers = uniqueSignalLayers.slice(0, 16);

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
        layer: o.type === 'Via' || o.type === 'BoardVoid' || o.layer === 11 ? 12 : o.layer,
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
    let bodyGap: Route3DPadInput['bodyGap'];
    // Only the gap between opposing surface pads is under the body.
    // Use the posed pads, so quarter turns and asymmetric land patterns
    // need no footprint-name or primitive-ID heuristics.
    if (part.pins.length === 2 && part.pins.every(p => p.layer === part.layer)) {
      const [a, b] = part.pins.map(p => p.bounds);
      const x0 = Math.min(a.maxXNm, b.maxXNm);
      const x1 = Math.max(a.minXNm, b.minXNm);
      const y0 = Math.min(a.maxYNm, b.maxYNm);
      const y1 = Math.max(a.minYNm, b.minYNm);
      if (x0 < x1 && y1 < y0) {
        bodyGap = { minXNm: x0, maxXNm: x1, minYNm: y1, maxYNm: y0 };
      } else if (y0 < y1 && x1 < x0) {
        bodyGap = { minXNm: x1, maxXNm: x0, minYNm: y0, maxYNm: y1 };
      }
    }
    for (const pin of part.pins) {
      pads.push({
        id: pin.id,
        net: pin.net,
        layer: pin.layer,
        center: { xNm: pin.xNm, yNm: pin.yNm },
        bounds: pin.bounds,
        ...(bodyGap && pin === part.pins[0] ? { bodyGap } : {}),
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

  // Build net index on posed bodies to identify RC/LC power-filter feed resistors (R30, R34, etc.)
  const byNet: SignalIndex = new Map();
  for (const part of scene.parts) {
    const posedPart = placedById.get(part.id) ?? part;
    for (const pin of posedPart.pins) {
      if (!pin.net) continue;
      const arr = byNet.get(pin.net) ?? [];
      arr.push({ body: posedPart, pin });
      byNet.set(pin.net, arr);
    }
  }
  const confirmed = (c: Body) => Boolean(c.ref && c.addIntoBom !== false);
  const activeMoveIds = new Set(plan.moves.map((m) => m.id));
  const filterFeedIds = new Set(
    detectLocalFilterClusters(byNet, anchor, activeMoveIds, confirmed)
      .map((c) => c.feed?.id)
      .filter((id): id is string => Boolean(id)),
  );

  // Group eligible moves by `(targetPinNumber, net)` so multi-part nets route as ONE clean
  // daisy-chain (e.g. CODER -> C96 -> R34, or CODER -> C85 -> C83 -> C84 -> R30) instead of
  // fanning N overlapping tracks out of a single fine-pitch QFN pad or creating T-stubs!
  type EligibleTerminal = {
    move: Proposal['moves'][number];
    body: Body;
    partPin: Pin;
    anchorPin: Pin;
    areaNm2: number;
    distNm: number;
    isCap: boolean;
    isFeed: boolean;
  };
  const groups = new Map<string, EligibleTerminal[]>();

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

    const sup = localSupply(byNet, anchor, m.net, confirmed);
    const isFeed = sup?.feed.id === body.id || filterFeedIds.has(body.id);
    const isCap = /^C\d+$/i.test(m.ref);
    const areaNm2 =
      (body.bounds.maxXNm - body.bounds.minXNm) * (body.bounds.maxYNm - body.bounds.minYNm);
    const distNm = Math.hypot(fromPin.xNm - toPin.xNm, fromPin.yNm - toPin.yNm);
    const key = `${m.target}\u0000${m.net}`;
    const bucket = groups.get(key) ?? [];
    bucket.push({ move: m, body, partPin: fromPin, anchorPin: toPin, areaNm2, distNm, isCap, isFeed });
    groups.set(key, bucket);
  }

  for (const bucket of groups.values()) {
    // Order chain strictly in current-flow order from IC outward:
    //   1) Non-feed caps (nearest & smallest HF cap first: C85 -> C83 -> C84, or C96)
    //   2) Any other non-feed passives by distance ascending
    //   3) Series RC/LC power feed resistor/bead LAST (R30, R34) -> guarantees inline flow through caps!
    const hasFeed = bucket.some((t) => t.isFeed);
    const ordered = bucket.slice().sort((a, b) => {
      if (a.isFeed !== b.isFeed) return a.isFeed ? 1 : -1;
      if (hasFeed && a.isCap && b.isCap) {
        // For RC/LC filter banks, chain nearest-to-IC cap first (usually smallest HF cap) outward toward feed
        const distDiff = a.distNm - b.distNm;
        if (Math.abs(distDiff) > 400_000) return distDiff;
        return a.areaNm2 - b.areaNm2;
      }
      return a.distNm - b.distNm || a.move.ref.localeCompare(b.move.ref);
    });

    // Emit sequential daisy-chain hops: anchor -> ordered[0] -> ordered[1] -> ... -> ordered[k]
    let prevRef = anchor.ref;
    let prevPinObj = ordered[0].anchorPin;
    for (let idx = 0; idx < ordered.length; idx++) {
      const cur = ordered[idx];
      const connId = `${prevRef}.${prevPinObj.number}->${cur.move.ref}.${cur.partPin.number}`;
      connMeta.set(connId, {
        fromRef: prevRef,
        fromPin: prevPinObj.number,
        toRef: cur.move.ref,
        toPin: cur.partPin.number,
        fromPt: { xNm: prevPinObj.xNm, yNm: prevPinObj.yNm },
        toPt: { xNm: cur.partPin.xNm, yNm: cur.partPin.yNm },
        layer: prevPinObj.layer,
      });
      connections.push({
        id: connId,
        net: cur.move.net,
        fromLayer: prevPinObj.layer,
        toLayer: cur.partPin.layer,
        fromPt: { xNm: prevPinObj.xNm, yNm: prevPinObj.yNm },
        toPt: { xNm: cur.partPin.xNm, yNm: cur.partPin.yNm },
        fromBounds: prevPinObj.bounds,
        toBounds: cur.partPin.bounds,
        priority: idx === 0 && cur.isCap ? 25 : cur.isCap ? 18 : 10,
      });
      prevRef = cur.move.ref;
      prevPinObj = cur.partPin;
    }
  }

  // Optional coarse 3D semantic map part symbols (`@` for anchor, `A..Z`/`a..z` minus `o`/`v` for movable parts,
  // keeping digits `1..9` strictly reserved for `$...` auto-nets and `o`/`v` for vias & via pockets).
  let mapSpec: { cellNm: number; parts: CoarsePartBoxInput[] } | undefined;
  if (options.withMap) {
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnpqrstuwxyz';
    const mapParts: CoarsePartBoxInput[] = [
      { symbol: '@', ref: anchor.ref, layer: anchor.layer, bounds: anchor.bounds },
    ];
    const sortedPlaced = placed.slice().sort((a, b) => a.ref.localeCompare(b.ref, undefined, { numeric: true }));
    sortedPlaced.forEach((p, idx) => {
      const sym = alphabet[idx % alphabet.length] ?? '?';
      mapParts.push({ symbol: sym, ref: p.ref, layer: p.layer, bounds: p.bounds });
    });
    mapSpec = {
      cellNm: options.coarseCellNm ?? 500_000, // 0.50 mm macro cell by default
      parts: mapParts,
    };
  }

  let rustError: string | undefined;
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
    ...(options.hints?.length ? { hints: options.hints } : {}),
    ...(mapSpec ? { mapSpec } : {}),
  }).catch((err: unknown) => {
    rustError = err instanceof Error ? err.message : String(err);
    console.warn(`[copperPreview3D] Rust 3D router failed (layers=${signalLayers.join(',')}): ${rustError}`);
    return null;
  });

  if (!rustRes) {
    // Graceful fallback to legacy single-layer TS router if Rust binary is unavailable or rejected input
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
      note: rustError
        ? `TS 单层补线兜底模式（Rust 3D 失败：${rustError}）`
        : 'TS 单层补线兜底模式（Rust 引擎不可用）',
      ...(rustError ? { rustError } : {}),
    };
  }

  const verification = rustRes.verification;
  const verificationPass = Boolean(
    verification && verification.complete && verification.spacingPass && verification.conflicts === 0,
  );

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
          clearanceOk: verificationPass,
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
  // Total unsupported items BEFORE Rust routing (excluded nets / missing pads) + Rust unresolved
  const preExcludedUnsupportedCount = unsupportedSegments.length - rustRes.unresolved.length;

  const rescueParts: RescuePartSummary[] = [
    {
      ref: anchor.ref,
      layer: anchor.layer,
      boundsNm: anchor.bounds,
      moveable: false,
      isAnchor: true,
    },
    ...placed.map((p) => ({
      ref: p.ref,
      layer: p.layer,
      boundsNm: p.bounds,
      moveable: true,
    })),
  ];
  // V3.2 fix (Wave-3 S4 实测 A): if pre-excluded unsupported items or empty scope exist,
  // include them in the unresolved/scope check so rescueGate NEVER falsely reports `verified_clean`!
  const effectiveUnresolvedForGate =
    preExcludedUnsupportedCount > 0
      ? [
          ...rustRes.unresolved,
          ...unsupportedSegments
            .filter((s) => !s.id.startsWith('unresolved-'))
            .map((s) => ({
              connId: s.id,
              net: s.net,
              reason: s.reason ?? '[ExcludedScope] net or pad not authorized',
            })),
        ]
      : rustRes.unresolved;
  const rescueGate =
    totalConns === 0 && unsupportedSegments.length === 0
      ? {
          state: 'deferred_insufficient_evidence' as const,
          unresolvedCount: 0,
          totalConnections: 0,
          hotspots: [],
          nudgeProposals: [],
          guideActions: ['Zero connections in routing scope; nothing verified.'],
          reason: 'Zero connections requested in routing scope.',
        }
      : evaluatePlacementRescueGate({
          totalConnections: totalConns + Math.max(0, preExcludedUnsupportedCount),
          unresolved: effectiveUnresolvedForGate,
          ...(rustRes.congestionV2 ? { congestionV2: rustRes.congestionV2 } : {}),
          parts: rescueParts,
          ...(verification && preExcludedUnsupportedCount === 0 ? { verification } : {}),
          ...(verification && verification.conflicts !== null
            ? { finalConflictCount: verification.conflicts }
            : {}),
          requireOverflowForNudge: true,
        });
  const proposedStrokesCount = flattenProposedCopper3D(proposedSegments).length;
  const releaseGate = evaluateCopperReleaseGate({
    engine: 'rust-3d',
    requestedConnections: totalConns,
    routedConnections: routedConns,
    unsupportedCount: Math.max(0, preExcludedUnsupportedCount),
    unresolvedCount: rustRes.unresolved.length,
    proposedStrokesCount,
    ...(verification ? { verification } : {}),
  });
  const verifiedClean = releaseGate.verifiedForScope;
  const verifySuffix = !verification
    ? ' ⚠️ 缺少 Rust VERIFY_V1 终验帧'
    : !verificationPass
      ? verification.complete
        ? ` ⚠️ 终验检出 ${verification.conflicts ?? verification.conflictsLowerBound} 处间距冲突`
        : ` ⚠️ 终验未完成 (${verification.stopReason ?? 'incomplete'})`
      : preExcludedUnsupportedCount > 0
        ? `（另有 ${preExcludedUnsupportedCount} 条超出准入范围未检）`
        : '';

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
    note: `Rust 3D 体素实体布线（${signalLayers.length} 层 · ${(rustRes.memoryBytes / (1024 * 1024)).toFixed(1)} MB · ${rustRes.durationMs} ms）：连通 ${routedConns}/${totalConns}，过孔 ${vias.length} 个${verifySuffix}`,
    ...(rustRes.coarseMap ? { coarseMap: rustRes.coarseMap } : {}),
    ...(verification ? { verification } : {}),
    ...(rustRes.congestionV2 ? { congestionV2: rustRes.congestionV2 } : {}),
    rescueGate,
    releaseGate,
    verifiedClean,
  };
}
