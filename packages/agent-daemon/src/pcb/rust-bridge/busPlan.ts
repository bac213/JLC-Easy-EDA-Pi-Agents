import type { BoundsNm } from '../padBounds.js';
import {
  formatU64WireValue,
  parseStrictFiniteNumber,
  parseStrictNonNegInt,
  parseStrictU64Token,
  sanitizeTabField,
  type U64WireValue,
} from './wireCodec.js';
import { findEdaCoreBinary, getSharedWorker } from './worker.js';

// ============================================================================
// Deep #1: Multi-Layer Bus Topological Planning (`BUS_PLAN`) & Stackup-Aware
// Femtosecond Group Length Tuning (`TUNE_BUS`)
// ============================================================================

export interface BusPlanFrameInput {
  originXNm: number;
  originYNm: number;
  /** Q30 unit direction vector along bus longitudinal axis (default 1073741824 = 1.0). */
  dirXQ30: number;
  dirYQ30: number;
  /** Q30 unit normal vector perpendicular to bus axis (default 1073741824 = 1.0). */
  normalXQ30: number;
  normalYQ30: number;
  uMinNm: number;
  uMaxNm: number;
  sourceEscapeBandNm: number;
  destinationEndMarginNm: number;
  pairPitchNm: number;
}



export interface BusPlanLaneInput {
  laneId: string;
  net: string;
  startRank: number;
  endRank: number;
  startLayer: number;
  endLayer: number;
  isDiffPair?: boolean;
  startPolarityCw?: boolean;
  endPolarityCw?: boolean;
  allowedLayerMask?: U64WireValue;
}

export interface BusPlanRequestInput {
  version?: number;
  gridNm: number;
  pitchNm: number;
  laneWidthNm: number;
  clearanceNm: number;
  viaDiameterNm: number;
  viaHoleNm: number;
  viaGapNm: number;
  maxCrossingStates?: number;
  maxLayerStates?: number;
  maxBackbones?: number;
  routerGridNm?: number;
  sameLaneViaGapNm?: number;
  availableLayers: number[];
  frame: BusPlanFrameInput;
  lanes: BusPlanLaneInput[];
  crossingWindows?: Array<{ i: number; j: number; uLoNm: number; uHiNm: number }>;
  fixedKeepouts?: Array<{ layer: number; bounds: BoundsNm }>;
  viaKeepouts?: BoundsNm[];
  maxChangesPerLane?: number;
  globalAllowedLayerMask?: U64WireValue;
}

export interface BusPlanRunOutput {
  ordinal: number;
  uLoNm: number;
  uHiNm: number;
  offsetNm: number;
  layer: number;
}

export interface BusPlanLaneOutput {
  laneId: string;
  backbone: boolean;
  allowedLayerMask: number;
  /** Exact decimal u64 representation (never loses precision above 2^53-1). */
  allowedLayerMaskU64?: string;
  runCount: number;
  viaCount: number;
  runs: BusPlanRunOutput[];
}

export interface BusPlanCrossingOutput {
  i: number;
  j: number;
  uNm: number;
  staticLane: number;
  movingLane: number;
  layerI: number;
  layerJ: number;
}

export interface BusPlanViaOutput {
  laneId: string;
  ordinal: number;
  uNm: number;
  xNm: number;
  yNm: number;
  fromLayer: number;
  toLayer: number;
  radiusNm: number;
  pairBarrelOffsetNm: number;
  hard: boolean;
}

export interface BusPlanCorridorHint {
  connectionId: string;
  layer: number;
  bounds: BoundsNm;
  hard: boolean;
  penalty: number;
}

export interface BusPlanMaskHint {
  connectionId: string;
  uLoNm: number;
  uHiNm: number;
  allowedMask: number;
  /** Exact decimal u64 representation (never loses precision above 2^53-1). */
  allowedMaskU64?: string;
  wrongLayerPenalty: number;
}

export interface BusPlanViaHint {
  connectionId: string;
  ordinal: number;
  xNm: number;
  yNm: number;
  fromLayer: number;
  toLayer: number;
  radiusNm: number;
  hard: boolean;
}

export interface BusPlanResultOutput {
  ok: true;
  laneCount: number;
  crossingCount: number;
  layerChanges: number;
  physicalBarrels: number;
  lowerBoundVias: number;
  objectiveValue: number;
  crossingStates: number;
  layerStates: number;
  optimalityProved: boolean;
  permutation: number[];
  planarBackbone: string[];
  lanes: BusPlanLaneOutput[];
  crossings: BusPlanCrossingOutput[];
  vias: BusPlanViaOutput[];
  planCorridors: BusPlanCorridorHint[];
  planMasks: BusPlanMaskHint[];
  planVias: BusPlanViaHint[];
  durationMs: number;
}

/**
 * Run pure safe-Rust Deep #1 multi-layer bus topological planner (`BUS_PLAN`).
 * Returns `null` when `eda-core-cli` is unavailable.
 */
export async function runBusPlanRust(
  req: BusPlanRequestInput,
  opts: { binPath?: string; timeoutMs?: number } = {},
): Promise<BusPlanResultOutput | null> {
  const bin = findEdaCoreBinary(opts.binPath);
  if (!bin) return null;
  const started = Date.now();
  const ver = req.version ?? 2;
  const headerParts = [
    'BUS_PLAN',
    ver,
    Math.round(req.gridNm),
    Math.round(req.pitchNm),
    Math.round(req.laneWidthNm),
    Math.round(req.clearanceNm),
    Math.round(req.viaDiameterNm),
    Math.round(req.viaHoleNm),
    Math.round(req.viaGapNm),
    Math.round(req.maxCrossingStates ?? 10_000),
    Math.round(req.maxLayerStates ?? 50_000),
    Math.round(req.maxBackbones ?? 16),
  ];
  if (req.routerGridNm !== undefined || req.sameLaneViaGapNm !== undefined) {
    headerParts.push(Math.round(req.routerGridNm ?? 25_000));
    if (req.sameLaneViaGapNm !== undefined) {
      headerParts.push(Math.round(req.sameLaneViaGapNm));
    }
  }
  const f = req.frame;
  const lines: string[] = [
    headerParts.join(' '),
    `LAYERS\t${req.availableLayers.map((l) => Math.round(l)).join(',')}`,
    `FRAME\t${Math.round(f.originXNm)}\t${Math.round(f.originYNm)}\t${Math.round(f.dirXQ30)}\t${Math.round(f.dirYQ30)}\t` +
      `${Math.round(f.normalXQ30)}\t${Math.round(f.normalYQ30)}\t${Math.round(f.uMinNm)}\t${Math.round(f.uMaxNm)}\t` +
      `${Math.round(f.sourceEscapeBandNm)}\t${Math.round(f.destinationEndMarginNm)}\t${Math.round(f.pairPitchNm)}`,
  ];
  for (const lane of req.lanes) {
    const base =
      `LANE\t${sanitizeTabField(lane.laneId)}\t${sanitizeTabField(lane.net)}\t${Math.round(lane.startRank)}\t` +
      `${Math.round(lane.endRank)}\t${Math.round(lane.startLayer)}\t${Math.round(lane.endLayer)}\t` +
      `${lane.isDiffPair ? 1 : 0}\t${lane.startPolarityCw === false ? 0 : 1}\t${lane.endPolarityCw === false ? 0 : 1}`;
    lines.push(
      lane.allowedLayerMask !== undefined
        ? `${base}\t${formatU64WireValue(lane.allowedLayerMask, `lane(${lane.laneId}).allowedLayerMask`)}`
        : base,
    );
  }
  for (const w of req.crossingWindows ?? []) {
    lines.push(`WINDOW\t${Math.round(w.i)}\t${Math.round(w.j)}\t${Math.round(w.uLoNm)}\t${Math.round(w.uHiNm)}`);
  }
  for (const k of req.fixedKeepouts ?? []) {
    lines.push(
      `KEEP\t${Math.round(k.layer)}\t${Math.round(k.bounds.minXNm)}\t${Math.round(k.bounds.minYNm)}\t` +
        `${Math.round(k.bounds.maxXNm)}\t${Math.round(k.bounds.maxYNm)}`,
    );
  }
  for (const vk of req.viaKeepouts ?? []) {
    lines.push(
      `VIA_KEEP\t${Math.round(vk.minXNm)}\t${Math.round(vk.minYNm)}\t${Math.round(vk.maxXNm)}\t${Math.round(vk.maxYNm)}`,
    );
  }
  if (req.maxChangesPerLane !== undefined || req.globalAllowedLayerMask !== undefined) {
    const gMask =
      req.globalAllowedLayerMask !== undefined
        ? formatU64WireValue(req.globalAllowedLayerMask, 'globalAllowedLayerMask')
        : '0';
    lines.push(`VIA_RULE\t${Math.round(req.maxChangesPerLane ?? 3)}\t${gMask}`);
  }
  lines.push('END');

  const frame = await getSharedWorker(bin).sendFrame(lines.join('\n'), opts.timeoutMs ?? 15_000);
  return parseBusPlanResponseFrame(frame, Date.now() - started);
}

/**
 * Strict parser for `OK_BUS_PLAN` frames (P2-05):
 * validates header width, exact column counts, u64 masks, unique lane IDs, no orphan RUNs, and declared record counts.
 */
export function parseBusPlanResponseFrame(frame: readonly string[], durationMs = 0): BusPlanResultOutput {
  if (!frame.length) throw new Error('Empty BUS_PLAN response from eda-core');
  const head = frame[0];
  if (head.startsWith('ERR ')) throw new Error(head.slice(4));
  if (!head.startsWith('OK_BUS_PLAN ')) throw new Error(`Unexpected BUS_PLAN header: ${head}`);
  const hTokens = head.slice('OK_BUS_PLAN '.length).trim().split(/\s+/).filter(Boolean);
  if (hTokens.length !== 9) {
    throw new Error(`Malformed OK_BUS_PLAN header (line 1): expected 9 fields, got ${hTokens.length}`);
  }
  const laneCount = parseStrictNonNegInt(hTokens[0], 'OK_BUS_PLAN.laneCount');
  const crossingCount = parseStrictNonNegInt(hTokens[1], 'OK_BUS_PLAN.crossingCount');
  const layerChanges = parseStrictNonNegInt(hTokens[2], 'OK_BUS_PLAN.layerChanges');
  const physicalBarrels = parseStrictNonNegInt(hTokens[3], 'OK_BUS_PLAN.physicalBarrels');
  const lowerBoundVias = parseStrictNonNegInt(hTokens[4], 'OK_BUS_PLAN.lowerBoundVias');
  const objectiveValue = parseStrictFiniteNumber(hTokens[5], 'OK_BUS_PLAN.objectiveValue');
  const crossingStates = parseStrictNonNegInt(hTokens[6], 'OK_BUS_PLAN.crossingStates');
  const layerStates = parseStrictNonNegInt(hTokens[7], 'OK_BUS_PLAN.layerStates');
  const optFlag = parseStrictNonNegInt(hTokens[8], 'OK_BUS_PLAN.optimalityProved');
  if (optFlag !== 0 && optFlag !== 1) {
    throw new Error(`Malformed OK_BUS_PLAN header (line 1): optimalityProved must be 0 or 1, got ${optFlag}`);
  }

  const permutation: number[] = [];
  const seenPermIdx = new Set<number>();
  const planarBackbone: string[] = [];
  const lanes: BusPlanLaneOutput[] = [];
  const laneMap = new Map<string, BusPlanLaneOutput>();
  const crossings: BusPlanCrossingOutput[] = [];
  const vias: BusPlanViaOutput[] = [];
  const planCorridors: BusPlanCorridorHint[] = [];
  const planMasks: BusPlanMaskHint[] = [];
  const planVias: BusPlanViaHint[] = [];

  for (let i = 1; i < frame.length; i++) {
    const lineNo = i + 1;
    const c = frame[i].split('\t');
    const tag = c[0];
    if (tag === 'PERM') {
      if (c.length !== 3) throw new Error(`BUS_PLAN line ${lineNo}: PERM expected 3 columns, got ${c.length}`);
      const idx = parseStrictNonNegInt(c[1], `line ${lineNo} PERM.idx`);
      const val = parseStrictNonNegInt(c[2], `line ${lineNo} PERM.val`);
      if (seenPermIdx.has(idx)) throw new Error(`BUS_PLAN line ${lineNo}: duplicate PERM index ${idx}`);
      seenPermIdx.add(idx);
      permutation[idx] = val;
    } else if (tag === 'BACKBONE') {
      if (c.length !== 2 || !c[1]) throw new Error(`BUS_PLAN line ${lineNo}: BACKBONE expected 2 columns`);
      planarBackbone.push(c[1]);
    } else if (tag === 'LANE_PLAN') {
      if (c.length !== 6) throw new Error(`BUS_PLAN line ${lineNo}: LANE_PLAN expected 6 columns, got ${c.length}`);
      if (!c[1]) throw new Error(`BUS_PLAN line ${lineNo}: empty LANE_PLAN laneId`);
      if (laneMap.has(c[1])) throw new Error(`BUS_PLAN line ${lineNo}: duplicate LANE_PLAN laneId "${c[1]}"`);
      if (c[2] !== '0' && c[2] !== '1') throw new Error(`BUS_PLAN line ${lineNo}: invalid LANE_PLAN backbone flag "${c[2]}"`);
      const mask = parseStrictU64Token(c[3], `line ${lineNo} LANE_PLAN.allowedLayerMask`);
      const entry: BusPlanLaneOutput = {
        laneId: c[1],
        backbone: c[2] === '1',
        allowedLayerMask: mask.num,
        allowedLayerMaskU64: mask.u64,
        runCount: parseStrictNonNegInt(c[4], `line ${lineNo} LANE_PLAN.runCount`),
        viaCount: parseStrictNonNegInt(c[5], `line ${lineNo} LANE_PLAN.viaCount`),
        runs: [],
      };
      lanes.push(entry);
      laneMap.set(entry.laneId, entry);
    } else if (tag === 'RUN') {
      if (c.length !== 7) throw new Error(`BUS_PLAN line ${lineNo}: RUN expected 7 columns, got ${c.length}`);
      const parent = laneMap.get(c[1]);
      if (!parent) throw new Error(`BUS_PLAN line ${lineNo}: orphan RUN for unknown laneId "${c[1]}"`);
      parent.runs.push({
        ordinal: parseStrictNonNegInt(c[2], `line ${lineNo} RUN.ordinal`),
        uLoNm: parseStrictFiniteNumber(c[3], `line ${lineNo} RUN.uLoNm`),
        uHiNm: parseStrictFiniteNumber(c[4], `line ${lineNo} RUN.uHiNm`),
        offsetNm: parseStrictFiniteNumber(c[5], `line ${lineNo} RUN.offsetNm`),
        layer: parseStrictFiniteNumber(c[6], `line ${lineNo} RUN.layer`),
      });
    } else if (tag === 'CROSS') {
      if (c.length !== 8) throw new Error(`BUS_PLAN line ${lineNo}: CROSS expected 8 columns, got ${c.length}`);
      crossings.push({
        i: parseStrictNonNegInt(c[1], `line ${lineNo} CROSS.i`),
        j: parseStrictNonNegInt(c[2], `line ${lineNo} CROSS.j`),
        uNm: parseStrictFiniteNumber(c[3], `line ${lineNo} CROSS.uNm`),
        staticLane: parseStrictNonNegInt(c[4], `line ${lineNo} CROSS.staticLane`),
        movingLane: parseStrictNonNegInt(c[5], `line ${lineNo} CROSS.movingLane`),
        layerI: parseStrictFiniteNumber(c[6], `line ${lineNo} CROSS.layerI`),
        layerJ: parseStrictFiniteNumber(c[7], `line ${lineNo} CROSS.layerJ`),
      });
    } else if (tag === 'VIA') {
      if (c.length !== 11) throw new Error(`BUS_PLAN line ${lineNo}: VIA expected 11 columns, got ${c.length}`);
      if (!laneMap.has(c[1])) throw new Error(`BUS_PLAN line ${lineNo}: orphan VIA for unknown laneId "${c[1]}"`);
      vias.push({
        laneId: c[1],
        ordinal: parseStrictNonNegInt(c[2], `line ${lineNo} VIA.ordinal`),
        uNm: parseStrictFiniteNumber(c[3], `line ${lineNo} VIA.uNm`),
        xNm: parseStrictFiniteNumber(c[4], `line ${lineNo} VIA.xNm`),
        yNm: parseStrictFiniteNumber(c[5], `line ${lineNo} VIA.yNm`),
        fromLayer: parseStrictFiniteNumber(c[6], `line ${lineNo} VIA.fromLayer`),
        toLayer: parseStrictFiniteNumber(c[7], `line ${lineNo} VIA.toLayer`),
        radiusNm: parseStrictFiniteNumber(c[8], `line ${lineNo} VIA.radiusNm`),
        pairBarrelOffsetNm: parseStrictFiniteNumber(c[9], `line ${lineNo} VIA.pairBarrelOffsetNm`),
        hard: c[10] === '1',
      });
    } else if (tag === 'PLAN_CORRIDOR') {
      if (c.length !== 9) throw new Error(`BUS_PLAN line ${lineNo}: PLAN_CORRIDOR expected 9 columns, got ${c.length}`);
      if (!laneMap.has(c[1])) throw new Error(`BUS_PLAN line ${lineNo}: orphan PLAN_CORRIDOR for unknown laneId "${c[1]}"`);
      planCorridors.push({
        connectionId: c[1],
        layer: parseStrictFiniteNumber(c[2], `line ${lineNo} PLAN_CORRIDOR.layer`),
        bounds: {
          minXNm: parseStrictFiniteNumber(c[3], `line ${lineNo} PLAN_CORRIDOR.minXNm`),
          minYNm: parseStrictFiniteNumber(c[4], `line ${lineNo} PLAN_CORRIDOR.minYNm`),
          maxXNm: parseStrictFiniteNumber(c[5], `line ${lineNo} PLAN_CORRIDOR.maxXNm`),
          maxYNm: parseStrictFiniteNumber(c[6], `line ${lineNo} PLAN_CORRIDOR.maxYNm`),
        },
        hard: c[7] === '1',
        penalty: parseStrictFiniteNumber(c[8], `line ${lineNo} PLAN_CORRIDOR.penalty`),
      });
    } else if (tag === 'PLAN_MASK') {
      if (c.length !== 6) throw new Error(`BUS_PLAN line ${lineNo}: PLAN_MASK expected 6 columns, got ${c.length}`);
      if (!laneMap.has(c[1])) throw new Error(`BUS_PLAN line ${lineNo}: orphan PLAN_MASK for unknown laneId "${c[1]}"`);
      const mask = parseStrictU64Token(c[4], `line ${lineNo} PLAN_MASK.allowedMask`);
      planMasks.push({
        connectionId: c[1],
        uLoNm: parseStrictFiniteNumber(c[2], `line ${lineNo} PLAN_MASK.uLoNm`),
        uHiNm: parseStrictFiniteNumber(c[3], `line ${lineNo} PLAN_MASK.uHiNm`),
        allowedMask: mask.num,
        allowedMaskU64: mask.u64,
        wrongLayerPenalty: parseStrictFiniteNumber(c[5], `line ${lineNo} PLAN_MASK.wrongLayerPenalty`),
      });
    } else if (tag === 'PLAN_VIA') {
      if (c.length !== 9) throw new Error(`BUS_PLAN line ${lineNo}: PLAN_VIA expected 9 columns, got ${c.length}`);
      if (!laneMap.has(c[1])) throw new Error(`BUS_PLAN line ${lineNo}: orphan PLAN_VIA for unknown laneId "${c[1]}"`);
      planVias.push({
        connectionId: c[1],
        ordinal: parseStrictNonNegInt(c[2], `line ${lineNo} PLAN_VIA.ordinal`),
        xNm: parseStrictFiniteNumber(c[3], `line ${lineNo} PLAN_VIA.xNm`),
        yNm: parseStrictFiniteNumber(c[4], `line ${lineNo} PLAN_VIA.yNm`),
        fromLayer: parseStrictFiniteNumber(c[5], `line ${lineNo} PLAN_VIA.fromLayer`),
        toLayer: parseStrictFiniteNumber(c[6], `line ${lineNo} PLAN_VIA.toLayer`),
        radiusNm: parseStrictFiniteNumber(c[7], `line ${lineNo} PLAN_VIA.radiusNm`),
        hard: c[8] === '1',
      });
    } else {
      throw new Error(`BUS_PLAN line ${lineNo}: unexpected tag "${tag}"`);
    }
  }

  if (lanes.length !== laneCount) {
    throw new Error(`BUS_PLAN frame count mismatch: header laneCount=${laneCount}, received ${lanes.length} LANE_PLAN rows`);
  }
  if (crossings.length !== crossingCount) {
    throw new Error(`BUS_PLAN frame count mismatch: header crossingCount=${crossingCount}, received ${crossings.length} CROSS rows`);
  }
  for (const lane of lanes) {
    if (lane.runs.length !== lane.runCount) {
      throw new Error(`BUS_PLAN lane "${lane.laneId}" runCount mismatch: declared ${lane.runCount}, received ${lane.runs.length} RUN rows`);
    }
  }

  return {
    ok: true,
    laneCount,
    crossingCount,
    layerChanges,
    physicalBarrels,
    lowerBoundVias,
    objectiveValue,
    crossingStates,
    layerStates,
    optimalityProved: optFlag === 1,
    permutation,
    planarBackbone,
    lanes,
    crossings,
    vias,
    planCorridors,
    planMasks,
    planVias,
    durationMs,
  };
}
