import type { BoundsNm } from '../padBounds.js';
import type { PointNm } from '../peripheralTypes.js';
import { sanitizeTabField } from './wireCodec.js';
import { findEdaCoreBinary, getSharedWorker } from './worker.js';

// ---------------------------------------------------------------------------
// M2: 3D Voxel Materialized Multi-Layer Router API
// ---------------------------------------------------------------------------

// Same fallback for block synthesis, placement scoring, previews and full-board routing.
export const DEFAULT_VIA_SPEC_NM = { holeNm: 300_000, diameterNm: 600_000 } as const;

export interface Route3DObstacleInput {
  layer: number;
  net: string;
  bounds: BoundsNm;
}

export interface Route3DLineInput {
  layer: number;
  net: string;
  widthNm: number;
  a: PointNm;
  b: PointNm;
}

export interface Route3DPadInput {
  /** Optional inter-pad body region, sent once per two-terminal part. */
  bodyGap?: BoundsNm;
  id: string;
  net: string;
  layer: number;
  center: PointNm;
  bounds: BoundsNm;
}

export interface Route3DConnectionInput {
  id: string;
  net: string;
  fromLayer: number;
  toLayer: number;
  fromPt: PointNm;
  toPt: PointNm;
  fromBounds: BoundsNm;
  toBounds: BoundsNm;
  priority: number;
  /** Optional per-connection copper trace width in nm (defaults to ROUTE3D header width). */
  widthNm?: number;
  /** Optional per-connection copper clearance in nm (defaults to ROUTE3D header clearance). */
  clearanceNm?: number;
  /** Optional per-connection via drill hole diameter in nm (defaults to ROUTE3D header viaHoleNm). */
  viaHoleNm?: number;
  /** Optional per-connection via outer pad diameter in nm (defaults to ROUTE3D header viaDiameterNm). */
  viaDiameterNm?: number;
}

export type RouteHint3DInput =
  | { kind: 'corridor'; net: string; layer: number; bounds: BoundsNm }
  | { kind: 'via'; net: string; xNm: number; yNm: number }
  | { kind: 'keepout'; layer: number; bounds: BoundsNm; allowNet?: string }
  | { kind: 'soft_keepout'; layer: number; bounds: BoundsNm; allowNet?: string; penalty: number };

export interface TwoPinSmdBodyGap {
  layer: 1 | 2;
  /** Exact interior gap between the two SMD pads (for soft preference / diagnostics). */
  rawGap: BoundsNm;
  /** Slightly inset gap strictly disjoint from both pad faces (safe hard keepout banning traces between pads). */
  keepoutBox: BoundsNm;
}

/**
 * Compute the inter-pad under-body gap on the component's copper layer for a 2-pin SMD part
 * (0201 / 0402 / 0603 / 0805 / 1206 / 1210 / SOD / SMA / small SMD LED / diode / inductor).
 *
 * Strictly disjoint from both pad faces (`insetNm`, default 20 um) so pad exits outward or sideways
 * are NEVER blocked, while any trace trying to cut right between the two pads ("盘中线 / 穿肚底线")
 * is hard-blocked in ROUTE3D A*, smoothing, micro-ops, and caught by DFM.
 */
export function computeTwoPinSmdBodyGapNm(
  part: {
    layer: number;
    addIntoBom?: boolean;
    pins: ReadonlyArray<{ layer: number; net?: string; xNm: number; yNm: number; bounds: BoundsNm }>;
  },
  opts?: { insetNm?: number; maxGapNm?: number },
): TwoPinSmdBodyGap | undefined {
  if (part.pins.length !== 2) return undefined;
  const [p0, p1] = part.pins;
  const layer = part.layer === 2 ? 2 : part.layer === 1 ? 1 : 0;
  if (layer !== 1 && layer !== 2) return undefined;
  if (p0.layer !== layer || p1.layer !== layer) return undefined;
  // Skip rare 2-pin same-net shorts/jumpers so their own two pads remain connectable if needed
  const n0 = (p0.net ?? '').trim().toUpperCase();
  const n1 = (p1.net ?? '').trim().toUpperCase();
  if (n0 && n1 && n0 === n1) return undefined;

  const inset = Math.max(0, opts?.insetNm ?? 20_000);
  const maxGap = opts?.maxGapNm ?? 3_500_000;
  const a = p0.bounds;
  const b = p1.bounds;
  const x0 = Math.min(a.maxXNm, b.maxXNm);
  const x1 = Math.max(a.minXNm, b.minXNm);
  const y0 = Math.min(a.maxYNm, b.maxYNm);
  const y1 = Math.max(a.minYNm, b.minYNm);

  // Horizontal 2-pin SMD (gap along X, overlapping along Y)
  if (x0 < x1 && y1 < y0) {
    const g = x1 - x0;
    if (g < 60_000 || g > maxGap) return undefined;
    const trim = Math.min(inset, Math.floor((g - 20_000) / 2));
    return {
      layer,
      rawGap: { minXNm: x0, maxXNm: x1, minYNm: y1, maxYNm: y0 },
      keepoutBox: { minXNm: x0 + trim, maxXNm: x1 - trim, minYNm: y1, maxYNm: y0 },
    };
  }
  // Vertical 2-pin SMD (gap along Y, overlapping along X)
  if (y0 < y1 && x1 < x0) {
    const g = y1 - y0;
    if (g < 60_000 || g > maxGap) return undefined;
    const trim = Math.min(inset, Math.floor((g - 20_000) / 2));
    return {
      layer,
      rawGap: { minXNm: x1, maxXNm: x0, minYNm: y0, maxYNm: y1 },
      keepoutBox: { minXNm: x1, maxXNm: x0, minYNm: y0 + trim, maxYNm: y1 - trim },
    };
  }

  // Non-cardinal rotated 2-pin SMD (e.g. 45° circular LED/resistor rings):
  // guard the midpoint belly between the two diagonal pads if strictly outside both pad boxes.
  const centerDist = Math.hypot(p1.xNm - p0.xNm, p1.yNm - p0.yNm);
  if (centerDist < 400_000 || centerDist > 4_500_000) return undefined;
  const mx = Math.round((p0.xNm + p1.xNm) / 2);
  const my = Math.round((p0.yNm + p1.yNm) / 2);
  const distToBox = (px: number, py: number, box: BoundsNm) => {
    const dx = px < box.minXNm ? box.minXNm - px : px > box.maxXNm ? px - box.maxXNm : 0;
    const dy = py < box.minYNm ? box.minYNm - py : py > box.maxYNm ? py - box.maxYNm : 0;
    return Math.hypot(dx, dy);
  };
  const dMin = Math.min(distToBox(mx, my, a), distToBox(mx, my, b));
  if (dMin < 100_000) return undefined;
  const half = Math.max(40_000, Math.min(Math.floor(dMin - inset), 300_000));
  const box: BoundsNm = {
    minXNm: mx - half,
    maxXNm: mx + half,
    minYNm: my - half,
    maxYNm: my + half,
  };
  return { layer, rawGap: box, keepoutBox: box };
}

export function collectSmdBodyGapKeepoutHints(
  parts: ReadonlyArray<{
    layer: number;
    addIntoBom?: boolean;
    pins: ReadonlyArray<{ layer: number; net?: string; xNm: number; yNm: number; bounds: BoundsNm }>;
  }>,
): RouteHint3DInput[] {
  const hints: RouteHint3DInput[] = [];
  for (const part of parts) {
    const gap = computeTwoPinSmdBodyGapNm(part);
    if (!gap) continue;
    hints.push({
      kind: 'keepout',
      layer: gap.layer,
      bounds: gap.keepoutBox,
      allowNet: '',
    });
  }
  return hints;
}

export interface CoarsePartBoxInput {
  symbol: string;
  ref: string;
  layer: number;
  bounds: BoundsNm;
}

export interface CoarseLegendEntryOutput {
  symbol: string;
  ref: string;
  layer: number;
  col0: number;
  row0: number;
  col1: number;
  row1: number;
}

export interface CoarseViaPocketOutput {
  col: number;
  row: number;
  xNm: number;
  yNm: number;
}

export interface CoarseTraceLegendOutput {
  symbol: string;
  net: string;
  source: 'proposed' | 'existing';
  layers: number[];
}

export interface CoarseVoxelMapOutput {
  originXNm: number;
  originYNm: number;
  topYNm: number;
  cellNm: number;
  cols: number;
  rows: number;
  legend: CoarseLegendEntryOutput[];
  traceLegend: CoarseTraceLegendOutput[];
  viaPockets: CoarseViaPocketOutput[];
  layerGrids: Array<{ layerId: number; rows: string[] }>;
}

export interface Route3DRequestInput {
  window: BoundsNm;
  usable: BoundsNm;
  gridNm: number;
  layers: number[];
  trackWidthNm: number;
  clearanceNm: number;
  viaHoleNm: number;
  viaDiameterNm: number;
  allowVias: boolean;
  obstacles: Route3DObstacleInput[];
  existingLines: Route3DLineInput[];
  pads: Route3DPadInput[];
  connections: Route3DConnectionInput[];
  hints?: RouteHint3DInput[];
  mapSpec?: { cellNm: number; parts: CoarsePartBoxInput[] };
  /** Optional soft wall-clock time budget (ms) passed to Rust router3d so it stops cleanly before external kill. */
  timeBudgetMs?: number;
}

export interface Route3DTrackOutput {
  connId: string;
  net: string;
  layer: number;
  widthNm: number;
  a: PointNm;
  b: PointNm;
}

export interface Route3DViaOutput {
  connId: string;
  net: string;
  xNm: number;
  yNm: number;
  holeNm: number;
  diameterNm: number;
  fromLayer: number;
  toLayer: number;
}

export interface Route3DUnresolvedOutput {
  connId: string;
  net: string;
  reason: string;
}

export interface CongestionRunOutput {
  z: number;
  y: number;
  x0: number;
  len: number;
  overflow: number;
  history: number;
  age: number;
  endpointSeed?: number;
}

export interface CongestionHeatmapV2Output {
  originXNm: number;
  originYNm: number;
  pitchNm: number;
  shapeZyx: [number, number, number];
  layers: number[];
  round: number;
  totalRuns?: number;
  sentRuns?: number;
  complete?: boolean;
  runs: CongestionRunOutput[];
}

export interface CopperVerificationV1Output {
  expectedEdges: number;
  connectedEdges: number;
  complete: boolean;
  conflicts: number | null;
  conflictsLowerBound: number;
  spacingPass: boolean;
  checkedPairs: number;
  stopReason?: string;
}

export interface Route3DWorkerResult {
  tracks: Route3DTrackOutput[];
  vias: Route3DViaOutput[];
  unresolved: Route3DUnresolvedOutput[];
  memoryBytes: number;
  iterationsUsed: number;
  durationMs: number;
  /** True when Rust router3d stopped gracefully on soft `timeBudgetMs` while preserving routed tracks/vias. */
  budgetStopped?: boolean;
  coarseMap?: CoarseVoxelMapOutput;
  congestionV2?: CongestionHeatmapV2Output;
  verification?: CopperVerificationV1Output;
}

function serializeRoute3D(req: Route3DRequestInput, softTimeBudgetMs?: number): string {
  const budgetVal =
    typeof req.timeBudgetMs === 'number' && Number.isFinite(req.timeBudgetMs) && req.timeBudgetMs > 0
      ? Math.round(req.timeBudgetMs)
      : typeof softTimeBudgetMs === 'number' && Number.isFinite(softTimeBudgetMs) && softTimeBudgetMs > 0
        ? Math.round(softTimeBudgetMs)
        : undefined;
  const budgetToken = budgetVal !== undefined ? ` ${budgetVal}` : '';
  const lines: string[] = [
    `ROUTE3D ${req.gridNm} ${req.trackWidthNm} ${req.clearanceNm} ${req.viaHoleNm} ${req.viaDiameterNm} ${req.allowVias ? 1 : 0} ${req.layers.join(',')}${budgetToken}`,
    `WINDOW ${req.window.minXNm} ${req.window.minYNm} ${req.window.maxXNm} ${req.window.maxYNm}`,
    `USABLE ${req.usable.minXNm} ${req.usable.minYNm} ${req.usable.maxXNm} ${req.usable.maxYNm}`,
  ];
  for (const o of req.obstacles) {
    lines.push(
      `OBS3D\t${o.layer}\t${sanitizeTabField(o.net)}\t${o.bounds.minXNm}\t${o.bounds.minYNm}\t${o.bounds.maxXNm}\t${o.bounds.maxYNm}`,
    );
  }
  for (const l of req.existingLines) {
    lines.push(
      `LINE3D\t${l.layer}\t${sanitizeTabField(l.net)}\t${l.widthNm}\t${l.a.xNm}\t${l.a.yNm}\t${l.b.xNm}\t${l.b.yNm}`,
    );
  }
  for (const p of req.pads) {
    // Trailing columns are ignored by older workers.
    const b = p.bodyGap;
    const gap = b ? `\t${b.minXNm}\t${b.minYNm}\t${b.maxXNm}\t${b.maxYNm}` : '';
    lines.push(
      `PAD3D\t${sanitizeTabField(p.id)}\t${sanitizeTabField(p.net)}\t${p.layer}\t${p.center.xNm}\t${p.center.yNm}\t${p.bounds.minXNm}\t${p.bounds.minYNm}\t${p.bounds.maxXNm}\t${p.bounds.maxYNm}${gap}`,
    );
  }
  for (const c of req.connections) {
    const hasWidth = typeof c.widthNm === 'number' && Number.isFinite(c.widthNm) && c.widthNm > 0;
    const hasClear = typeof c.clearanceNm === 'number' && Number.isFinite(c.clearanceNm) && c.clearanceNm > 0;
    const hasViaHole = typeof c.viaHoleNm === 'number' && Number.isFinite(c.viaHoleNm) && c.viaHoleNm > 0;
    const hasViaDiam = typeof c.viaDiameterNm === 'number' && Number.isFinite(c.viaDiameterNm) && c.viaDiameterNm > 0;
    let extraCols = '';
    if (hasViaHole || hasViaDiam) {
      const wCol = hasWidth ? Math.round(c.widthNm!) : req.trackWidthNm;
      const cCol = hasClear ? Math.round(c.clearanceNm!) : req.clearanceNm;
      const vhCol = hasViaHole ? Math.round(c.viaHoleNm!) : req.viaHoleNm;
      const vdCol = hasViaDiam ? Math.round(c.viaDiameterNm!) : req.viaDiameterNm;
      extraCols = `\t${wCol}\t${cCol}\t${vhCol}\t${vdCol}`;
    } else if (hasWidth || hasClear) {
      extraCols = `\t${hasWidth ? Math.round(c.widthNm!) : req.trackWidthNm}${hasClear ? `\t${Math.round(c.clearanceNm!)}` : ''}`;
    }
    lines.push(
      `CONN3D\t${sanitizeTabField(c.id)}\t${sanitizeTabField(c.net)}\t${c.fromLayer}\t${c.toLayer}\t` +
        `${c.fromPt.xNm}\t${c.fromPt.yNm}\t${c.toPt.xNm}\t${c.toPt.yNm}\t` +
        `${c.fromBounds.minXNm}\t${c.fromBounds.minYNm}\t${c.fromBounds.maxXNm}\t${c.fromBounds.maxYNm}\t` +
        `${c.toBounds.minXNm}\t${c.toBounds.minYNm}\t${c.toBounds.maxXNm}\t${c.toBounds.maxYNm}\t${c.priority}${extraCols}`,
    );
  }
  for (const h of req.hints ?? []) {
    if (h.kind === 'corridor') {
      lines.push(
        `HINT_CORRIDOR\t${sanitizeTabField(h.net)}\t${h.layer}\t${h.bounds.minXNm}\t${h.bounds.minYNm}\t${h.bounds.maxXNm}\t${h.bounds.maxYNm}`,
      );
    } else if (h.kind === 'via') {
      lines.push(`HINT_VIA\t${sanitizeTabField(h.net)}\t${h.xNm}\t${h.yNm}`);
    } else if (h.kind === 'keepout') {
      lines.push(
        `HINT_KEEPOUT\t${h.layer}\t${h.bounds.minXNm}\t${h.bounds.minYNm}\t${h.bounds.maxXNm}\t${h.bounds.maxYNm}\t${sanitizeTabField(h.allowNet ?? '')}`,
      );
    } else if (h.kind === 'soft_keepout') {
      const pen = Math.max(1, Math.min(250, Math.round(h.penalty)));
      lines.push(
        `HINT_SOFT_KEEPOUT\t${h.layer}\t${h.bounds.minXNm}\t${h.bounds.minYNm}\t${h.bounds.maxXNm}\t${h.bounds.maxYNm}\t${sanitizeTabField(h.allowNet ?? '')}\t${pen}`,
      );
    }
  }
  if (req.mapSpec) {
    lines.push(`WITH_MAP\t${req.mapSpec.cellNm}`);
    for (const mp of req.mapSpec.parts) {
      lines.push(
        `MPART\t${sanitizeTabField(mp.symbol.slice(0, 1) || '?')}\t${sanitizeTabField(mp.ref)}\t${mp.layer}\t` +
          `${mp.bounds.minXNm}\t${mp.bounds.minYNm}\t${mp.bounds.maxXNm}\t${mp.bounds.maxYNm}`,
      );
    }
  }
  lines.push('END');
  return lines.join('\n');
}

export function parseRoute3DFrame(lines: readonly string[], durationMs: number): Route3DWorkerResult {
  if (!lines.length) throw new Error('Empty ROUTE3D frame from eda-core');
  const header = lines[0];
  if (header.startsWith('ERR ')) throw new Error(header.slice(4));
  if (!header.startsWith('OK_ROUTE3D ')) {
    throw new Error(`Unexpected ROUTE3D header: ${header}`);
  }
  const parts = header.slice('OK_ROUTE3D '.length).trim().split(/\s+/).map(Number);
  if (parts.length < 5 || parts.some((n) => !Number.isSafeInteger(n) || n < 0)) {
    throw new Error(`Malformed OK_ROUTE3D header: ${header}`);
  }
  const [declaredTracks, declaredVias, declaredUnresolved, memoryBytes, iterationsUsed] = parts;
  const tracks: Route3DTrackOutput[] = [];
  const vias: Route3DViaOutput[] = [];
  const unresolved: Route3DUnresolvedOutput[] = [];
  let mapMeta: {
    originXNm: number;
    originYNm: number;
    topYNm: number;
    cellNm: number;
    cols: number;
    rows: number;
  } | null = null;
  const mapLegend: CoarseLegendEntryOutput[] = [];
  const mapTraceLegend: CoarseTraceLegendOutput[] = [];
  const mapViaPockets: CoarseViaPocketOutput[] = [];
  const mapLayerGrids: Array<{ layerId: number; rows: string[] }> = [];
  let activeLayerGrid: { layerId: number; rows: string[] } | null = null;
  let congMeta: Omit<CongestionHeatmapV2Output, 'runs'> | null = null;
  const congRuns: CongestionRunOutput[] = [];
  let verification: CopperVerificationV1Output | undefined = undefined;
  let budgetStopped = false;

  for (let i = 1; i < lines.length; i++) {
    const cols = lines[i].split('\t');
    const tag = cols[0];
    if (tag === 'TRACK' && cols.length >= 9) {
      tracks.push({
        connId: cols[1],
        net: cols[2],
        layer: Number(cols[3]),
        widthNm: Number(cols[4]),
        a: { xNm: Number(cols[5]), yNm: Number(cols[6]) },
        b: { xNm: Number(cols[7]), yNm: Number(cols[8]) },
      });
    } else if (tag === 'VIA' && cols.length >= 9) {
      vias.push({
        connId: cols[1],
        net: cols[2],
        xNm: Number(cols[3]),
        yNm: Number(cols[4]),
        holeNm: Number(cols[5]),
        diameterNm: Number(cols[6]),
        fromLayer: Number(cols[7]),
        toLayer: Number(cols[8]),
      });
    } else if (tag === 'UNRESOLVED' && cols.length >= 4) {
      unresolved.push({
        connId: cols[1],
        net: cols[2],
        reason: cols[3],
      });
    } else if (tag === 'MAP_META' && cols.length >= 7) {
      mapMeta = {
        originXNm: Number(cols[1]),
        originYNm: Number(cols[2]),
        topYNm: Number(cols[3]),
        cellNm: Number(cols[4]),
        cols: Number(cols[5]),
        rows: Number(cols[6]),
      };
    } else if (tag === 'MAP_LEGEND' && cols.length >= 8) {
      mapLegend.push({
        symbol: cols[1],
        ref: cols[2],
        layer: Number(cols[3]),
        col0: Number(cols[4]),
        row0: Number(cols[5]),
        col1: Number(cols[6]),
        row1: Number(cols[7]),
      });
    } else if (tag === 'MAP_TRACE' && cols.length >= 5) {
      mapTraceLegend.push({
        symbol: cols[1],
        net: cols[2],
        source: cols[3] === 'existing' ? 'existing' : 'proposed',
        layers: cols[4]
          .split(',')
          .filter(Boolean)
          .map(Number)
          .filter(Number.isSafeInteger),
      });
    } else if (tag === 'MAP_VIA' && cols.length >= 5) {
      mapViaPockets.push({
        col: Number(cols[1]),
        row: Number(cols[2]),
        xNm: Number(cols[3]),
        yNm: Number(cols[4]),
      });
    } else if (tag === 'MAP_LAYER' && cols.length >= 3) {
      activeLayerGrid = { layerId: Number(cols[1]), rows: [] };
      mapLayerGrids.push(activeLayerGrid);
    } else if (tag === 'MAP_ROW' && cols.length >= 2 && activeLayerGrid) {
      activeLayerGrid.rows.push(cols[1]);
    } else if (tag === 'VERIFY_V1' && cols.length >= 8) {
      const conflicts = cols[4] === '-' ? null : Number(cols[4]);
      verification = {
        expectedEdges: Number(cols[1]),
        connectedEdges: Number(cols[2]),
        complete: cols[3] === '1',
        conflicts: conflicts !== null && Number.isSafeInteger(conflicts) ? conflicts : null,
        conflictsLowerBound: Number(cols[5]),
        spacingPass: cols[6] === '1',
        checkedPairs: Number(cols[7]),
        ...(cols[8] && cols[8] !== '-' ? { stopReason: cols[8] } : {}),
      };
    } else if (tag === 'CONG_V2_META' && cols.length >= 9) {
      const hasCounts = cols.length >= 12;
      const totalRuns = hasCounts ? Number(cols[9]) : undefined;
      const sentRuns = hasCounts ? Number(cols[10]) : undefined;
      const complete = hasCounts ? cols[11] === '1' && totalRuns === sentRuns : undefined;
      congMeta = {
        originXNm: Number(cols[1]),
        originYNm: Number(cols[2]),
        pitchNm: Number(cols[3]),
        shapeZyx: [Number(cols[4]), Number(cols[5]), Number(cols[6])],
        round: Number(cols[7]),
        layers: cols[8]
          .split(',')
          .filter(Boolean)
          .map(Number)
          .filter(Number.isSafeInteger),
        ...(totalRuns !== undefined ? { totalRuns } : {}),
        ...(sentRuns !== undefined ? { sentRuns } : {}),
        ...(complete !== undefined ? { complete } : {}),
      };
    } else if (tag === 'BUDGET_STOPPED' && cols.length >= 2) {
      budgetStopped = cols[1] === '1';
    } else if (tag === 'CONG_V2_RUN' && cols.length >= 8) {
      congRuns.push({
        z: Number(cols[1]),
        y: Number(cols[2]),
        x0: Number(cols[3]),
        len: Number(cols[4]),
        overflow: Number(cols[5]),
        history: Number(cols[6]),
        age: Number(cols[7]),
        ...(cols.length >= 9 ? { endpointSeed: Number(cols[8]) } : {}),
      });
    }
  }
  // V3.2 fix (Wave-3 S4 实测 B): verify declared OK_ROUTE3D counts match parsed records exactly!
  if (
    tracks.length !== declaredTracks ||
    vias.length !== declaredVias ||
    unresolved.length !== declaredUnresolved
  ) {
    throw new Error(
      `Inconsistent ROUTE3D frame counts: header declared tracks=${declaredTracks}, vias=${declaredVias}, unresolved=${declaredUnresolved}; parsed tracks=${tracks.length}, vias=${vias.length}, unresolved=${unresolved.length}`,
    );
  }
  const coarseMap: CoarseVoxelMapOutput | undefined = mapMeta
    ? {
        ...mapMeta,
        legend: mapLegend,
        traceLegend: mapTraceLegend,
        viaPockets: mapViaPockets,
        layerGrids: mapLayerGrids,
      }
    : undefined;
  const congestionV2: CongestionHeatmapV2Output | undefined = congMeta
    ? {
        ...congMeta,
        ...(congMeta.sentRuns !== undefined && congMeta.sentRuns !== congRuns.length
          ? { complete: false }
          : {}),
        runs: congRuns,
      }
    : undefined;
  return {
    tracks,
    vias,
    unresolved,
    memoryBytes,
    iterationsUsed,
    durationMs,
    ...(budgetStopped ? { budgetStopped: true } : {}),
    ...(coarseMap ? { coarseMap } : {}),
    ...(congestionV2 ? { congestionV2 } : {}),
    ...(verification ? { verification } : {}),
  };
}

/**
 * Route local multi-layer connections with materialized trace & via collision on the
 * persistent Rust `eda-core` 3D voxel worker. Returns `null` when binary is unavailable.
 */
export async function route3DWithRustWorker(
  req: Route3DRequestInput,
  opts: { binPath?: string; timeoutMs?: number } = {},
): Promise<Route3DWorkerResult | null> {
  const bin = findEdaCoreBinary(opts.binPath);
  if (!bin) return null;
  const started = Date.now();
  const effectiveTimeoutMs = opts.timeoutMs ?? 15_000;
  // Pass an internal soft wall-clock deadline (~82% of outer worker timeout, with >=800ms headroom for
  // geometry extraction + wire framing) so Rust stops cleanly with best partial routes instead of being killed.
  const autoSoftBudgetMs =
    effectiveTimeoutMs >= 1_800
      ? Math.max(800, Math.min(effectiveTimeoutMs - 800, Math.floor(effectiveTimeoutMs * 0.82)))
      : undefined;
  const payload = serializeRoute3D(req, autoSoftBudgetMs);
  const lines = await getSharedWorker(bin).sendFrame(payload, effectiveTimeoutMs);
  return parseRoute3DFrame(lines, Date.now() - started);
}
