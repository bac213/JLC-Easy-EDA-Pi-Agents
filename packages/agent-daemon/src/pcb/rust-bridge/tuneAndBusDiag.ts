import type { BoundsNm } from '../padBounds.js';
import type { PointNm } from '../peripheralTypes.js';
import {
  formatU64WireValue,
  parseStrictFiniteNumber,
  parseStrictI128Token,
  parseStrictNonNegInt,
  sanitizeTabField,
  type U64WireValue,
} from './wireCodec.js';
import { findEdaCoreBinary, getSharedWorker } from './worker.js';

// ============================================================================
// V3.2 High-Speed Pure-Rust IPC (`TUNE_SINGLE`, `TUNE_DIFF`, `BUS_DIAG`)
// ============================================================================

export interface TuningZoneInput {
  bounds: BoundsNm;
  layer: number;
  refPlaneId: number;
  widthNm: number;
  selfGapNm: number;
  obstacleClearanceNm: number;
  miterNm: number;
  stepNm: number;
  heightStepNm: number;
  obstacles: BoundsNm[];
}

export interface TuneSingleRequestInput {
  net: string;
  start: PointNm;
  end: PointNm;
  fixedTailLenNm?: number;
  targetLenNm: number;
  tolNm: number;
  zone: TuningZoneInput;
  maxCandidates?: number;
}

export interface TuneSingleResultOutput {
  points: PointNm[];
  bumpsPlaced: number;
  candidatesChecked: number;
  totalLenLoNm: number;
  totalLenHiNm: number;
  totalLenMm: number;
  durationMs: number;
}

export interface TuneDiffRequestInput {
  pairName: string;
  posNet: string;
  negNet: string;
  posStart: PointNm;
  posEnd: PointNm;
  negStart: PointNm;
  negEnd: PointNm;
  posFixedTailNm?: number;
  negFixedTailNm?: number;
  targetLenNm: number;
  tolNm: number;
  maxSkewMm: number;
  minEdgeGapMm: number;
  maxEdgeGapMm: number;
  minParallelRatio: number;
  maxUncoupledSpanMm?: number;
  zone: TuningZoneInput;
  maxCandidates?: number;
}

export interface TuneDiffResultOutput {
  posPoints: PointNm[];
  negPoints: PointNm[];
  bumpsPlaced: number;
  candidatesChecked: number;
  deltaLenMm: number;
  parallelRatio: number;
  maxUncoupledSpanMm: number;
  commitReady: boolean;
  durationMs: number;
}

export interface BusLaneInput {
  id: string;
  net: string;
  startRank: number;
  endRank: number;
  startLayer: number;
  endLayer: number;
  isDiffPair?: boolean;
  startPolarityCw?: boolean;
  endPolarityCw?: boolean;
}

export interface BusCrossingDiagnosisOutput {
  laneCount: number;
  inversions: Array<[number, number]>;
  mandatoryPrecedences: Array<{ earlier: [number, number]; later: [number, number] }>;
  disjunctiveTriples: Array<{ middle: [number, number]; outerA: [number, number]; outerB: [number, number] }>;
  lisLength: number;
  allSameSide: boolean;
  twoLayerSameSideViaLowerBound: number | null;
  polaritySwapRequired: string[];
  planarBackboneLanes: string[];
  durationMs: number;
}

export async function tuneSingleWithRustWorker(
  req: TuneSingleRequestInput,
  opts: { binPath?: string; timeoutMs?: number } = {},
): Promise<TuneSingleResultOutput> {
  const bin = findEdaCoreBinary(opts.binPath);
  if (!bin) throw new Error('eda-core-cli binary unavailable');
  const z = req.zone;
  const lines: string[] = [
    `TUNE_SINGLE ${z.layer} ${z.refPlaneId} ${z.widthNm} ${z.selfGapNm} ${z.obstacleClearanceNm} ${z.miterNm} ${z.stepNm} ${z.heightStepNm} ${req.maxCandidates ?? 6000}`,
    `ZONE ${z.bounds.minXNm} ${z.bounds.minYNm} ${z.bounds.maxXNm} ${z.bounds.maxYNm}`,
    `SPAN\t${sanitizeTabField(req.net)}\t${req.start.xNm}\t${req.start.yNm}\t${req.end.xNm}\t${req.end.yNm}\t${req.fixedTailLenNm ?? 0}\t${req.targetLenNm}\t${req.tolNm}`,
  ];
  for (const o of z.obstacles) {
    lines.push(`OBS ${o.minXNm} ${o.minYNm} ${o.maxXNm} ${o.maxYNm}`);
  }
  lines.push('END');
  const started = Date.now();
  const frame = await getSharedWorker(bin).sendFrame(lines.join('\n'), opts.timeoutMs ?? 15_000);
  if (!frame.length) throw new Error('Empty TUNE_SINGLE frame');
  if (frame[0].startsWith('ERR ')) throw new Error(frame[0].slice(4));
  if (!frame[0].startsWith('OK_TUNE_SINGLE ')) throw new Error(`Unexpected TUNE_SINGLE header: ${frame[0]}`);
  const h = frame[0].slice('OK_TUNE_SINGLE '.length).trim().split(/\s+/).map(Number);
  const [declaredPts, bumpsPlaced, candidatesChecked, totalLenLoNm, totalLenHiNm, totalLenMm] = h;
  const points: PointNm[] = [];
  for (let i = 1; i < frame.length; i++) {
    if (frame[i].startsWith('PT ')) {
      const [xNm, yNm] = frame[i].slice(3).trim().split(/\s+/).map(Number);
      points.push({ xNm, yNm });
    }
  }
  if (points.length !== declaredPts) {
    throw new Error(`TUNE_SINGLE count mismatch: declared ${declaredPts}, parsed ${points.length}`);
  }
  return {
    points,
    bumpsPlaced,
    candidatesChecked,
    totalLenLoNm,
    totalLenHiNm,
    totalLenMm,
    durationMs: Date.now() - started,
  };
}

export async function tuneDiffPairWithRustWorker(
  req: TuneDiffRequestInput,
  opts: { binPath?: string; timeoutMs?: number } = {},
): Promise<TuneDiffResultOutput> {
  const bin = findEdaCoreBinary(opts.binPath);
  if (!bin) throw new Error('eda-core-cli binary unavailable');
  const z = req.zone;
  const lines: string[] = [
    `TUNE_DIFF ${z.layer} ${z.refPlaneId} ${z.widthNm} ${z.selfGapNm} ${z.obstacleClearanceNm} ${z.miterNm} ${z.stepNm} ${z.heightStepNm} ${req.maxCandidates ?? 6000}`,
    `ZONE ${z.bounds.minXNm} ${z.bounds.minYNm} ${z.bounds.maxXNm} ${z.bounds.maxYNm}`,
    `PAIR\t${sanitizeTabField(req.pairName)}\t${sanitizeTabField(req.posNet)}\t${sanitizeTabField(req.negNet)}\t${req.posStart.xNm}\t${req.posStart.yNm}\t${req.posEnd.xNm}\t${req.posEnd.yNm}\t${req.negStart.xNm}\t${req.negStart.yNm}\t${req.negEnd.xNm}\t${req.negEnd.yNm}\t${req.posFixedTailNm ?? 0}\t${req.negFixedTailNm ?? 0}\t${req.targetLenNm}\t${req.tolNm}`,
    `LIMITS ${req.maxSkewMm} ${req.minEdgeGapMm} ${req.maxEdgeGapMm} ${req.minParallelRatio} ${req.maxUncoupledSpanMm ?? -1}`,
  ];
  for (const o of z.obstacles) {
    lines.push(`OBS ${o.minXNm} ${o.minYNm} ${o.maxXNm} ${o.maxYNm}`);
  }
  lines.push('END');
  const started = Date.now();
  const frame = await getSharedWorker(bin).sendFrame(lines.join('\n'), opts.timeoutMs ?? 15_000);
  if (!frame.length) throw new Error('Empty TUNE_DIFF frame');
  if (frame[0].startsWith('ERR ')) throw new Error(frame[0].slice(4));
  if (!frame[0].startsWith('OK_TUNE_DIFF ')) throw new Error(`Unexpected TUNE_DIFF header: ${frame[0]}`);
  const h = frame[0].slice('OK_TUNE_DIFF '.length).trim().split(/\s+/).map(Number);
  const [decPos, decNeg, bumpsPlaced, candidatesChecked, deltaLenMm, parallelRatio, maxUncoupledSpanMm, commitInt] = h;
  const posPoints: PointNm[] = [];
  const negPoints: PointNm[] = [];
  for (let i = 1; i < frame.length; i++) {
    if (frame[i].startsWith('POS_PT ')) {
      const [xNm, yNm] = frame[i].slice(7).trim().split(/\s+/).map(Number);
      posPoints.push({ xNm, yNm });
    } else if (frame[i].startsWith('NEG_PT ')) {
      const [xNm, yNm] = frame[i].slice(7).trim().split(/\s+/).map(Number);
      negPoints.push({ xNm, yNm });
    }
  }
  if (posPoints.length !== decPos || negPoints.length !== decNeg) {
    throw new Error(`TUNE_DIFF count mismatch: declared (${decPos},${decNeg}), parsed (${posPoints.length},${negPoints.length})`);
  }
  return {
    posPoints,
    negPoints,
    bumpsPlaced,
    candidatesChecked,
    deltaLenMm,
    parallelRatio,
    maxUncoupledSpanMm,
    commitReady: commitInt === 1,
    durationMs: Date.now() - started,
  };
}

export async function diagnoseBusWindowWithRustWorker(
  lanes: readonly BusLaneInput[],
  availableLayers: readonly number[],
  opts: { binPath?: string; timeoutMs?: number } = {},
): Promise<BusCrossingDiagnosisOutput> {
  const bin = findEdaCoreBinary(opts.binPath);
  if (!bin) throw new Error('eda-core-cli binary unavailable');
  const lines: string[] = [`BUS_DIAG ${availableLayers.join(',')}`];
  for (const l of lanes) {
    lines.push(
      `LANE\t${sanitizeTabField(l.id)}\t${sanitizeTabField(l.net)}\t${l.startRank}\t${l.endRank}\t${l.startLayer}\t${l.endLayer}\t${l.isDiffPair ? 1 : 0}\t${l.startPolarityCw !== false ? 1 : 0}\t${l.endPolarityCw !== false ? 1 : 0}`,
    );
  }
  lines.push('END');
  const started = Date.now();
  const frame = await getSharedWorker(bin).sendFrame(lines.join('\n'), opts.timeoutMs ?? 10_000);
  if (!frame.length) throw new Error('Empty BUS_DIAG frame');
  if (frame[0].startsWith('ERR ')) throw new Error(frame[0].slice(4));
  if (!frame[0].startsWith('OK_BUS_DIAG ')) throw new Error(`Unexpected BUS_DIAG header: ${frame[0]}`);
  const h = frame[0].slice('OK_BUS_DIAG '.length).trim().split(/\s+/).map(Number);
  const [laneCount, decInv, decPrec, lisLength, sameSideInt, viaLbRaw, decPol, decPlanar, decDisjRaw] = h;
  const decDisj = h.length >= 9 ? decDisjRaw : 0;
  const inversions: Array<[number, number]> = [];
  const mandatoryPrecedences: Array<{ earlier: [number, number]; later: [number, number] }> = [];
  const disjunctiveTriples: Array<{ middle: [number, number]; outerA: [number, number]; outerB: [number, number] }> = [];
  const polaritySwapRequired: string[] = [];
  const planarBackboneLanes: string[] = [];
  for (let i = 1; i < frame.length; i++) {
    const line = frame[i];
    if (line.startsWith('INV ')) {
      const [a, b] = line.slice(4).trim().split(/\s+/).map(Number);
      inversions.push([a, b]);
    } else if (line.startsWith('PREC ')) {
      const [ei, ej, li, lj] = line.slice(5).trim().split(/\s+/).map(Number);
      mandatoryPrecedences.push({ earlier: [ei, ej], later: [li, lj] });
    } else if (line.startsWith('DISJ ')) {
      const [mi, mj, ai, aj, bi, bj] = line.slice(5).trim().split(/\s+/).map(Number);
      disjunctiveTriples.push({ middle: [mi, mj], outerA: [ai, aj], outerB: [bi, bj] });
    } else if (line.startsWith('POL_SWAP\t')) {
      polaritySwapRequired.push(line.slice('POL_SWAP\t'.length));
    } else if (line.startsWith('PLANAR\t')) {
      planarBackboneLanes.push(line.slice('PLANAR\t'.length));
    }
  }
  if (
    inversions.length !== decInv ||
    mandatoryPrecedences.length !== decPrec ||
    disjunctiveTriples.length !== decDisj ||
    polaritySwapRequired.length !== decPol ||
    planarBackboneLanes.length !== decPlanar
  ) {
    throw new Error('BUS_DIAG frame count mismatch');
  }
  return {
    laneCount,
    inversions,
    mandatoryPrecedences,
    disjunctiveTriples,
    lisLength,
    allSameSide: sameSideInt === 1,
    twoLayerSameSideViaLowerBound: viaLbRaw >= 0 ? viaLbRaw : null,
    polaritySwapRequired,
    planarBackboneLanes,
    durationMs: Date.now() - started,
  };
}


export type JlcpcbStackupPresetName = 'jlc_2l' | 'jlc_4l_7628' | 'jlc_4l_3313' | 'jlc_6l_3313';
export type LayerPropagationKindName = 'microstrip' | 'stripline' | 'dual_stripline' | 'cpw';

export interface TuneBusStackupLayerInput {
  layerId: number;
  kind: LayerPropagationKindName;
  delayLoFsPerMm: number;
  delayHiFsPerMm: number;
  zElevationNm: number;
}

export interface TuneBusViaModelInput {
  barrelFsPerMm: number;
  padCapFs: number;
  stubExtraFsPerMm: number;
  maxStubNm: number;
}

export type TuneBusTargetInput =
  | { mode: 'explicit'; targetFs: U64WireValue; tolFs: U64WireValue }
  | { mode: 'auto_slowest'; headroomFs: U64WireValue; tolFs: U64WireValue }
  | { mode: 'ref_lane'; refLaneIndex: number; offsetFs: number; tolFs: U64WireValue };

export interface TuneBusRegionInput {
  regionId: number;
  layer: number;
  bounds: BoundsNm;
  neighborLanes: number[];
  obstacles?: BoundsNm[];
}

export interface TuneBusFixedRunInput {
  leg: 'S' | 'P' | 'N';
  layer: number;
  lenLoNm: number;
  lenHiNm: number;
}

export interface TuneBusFixedViaInput {
  leg: 'S' | 'P' | 'N';
  fromLayer: number;
  toLayer: number;
  unusedStubNm: number;
}

export type TuneBusLaneInput =
  | {
      kind: 'single';
      laneId: string;
      net: string;
      tuneLayer: number;
      refPlaneId: number;
      widthNm: number;
      selfGapNm: number;
      miterNm: number;
      stepNm: number;
      heightStepNm: number;
      start: PointNm;
      end: PointNm;
      fixedRuns?: TuneBusFixedRunInput[];
      fixedVias?: TuneBusFixedViaInput[];
    }
  | {
      kind: 'diff_pair';
      laneId: string;
      pairName: string;
      posNet: string;
      negNet: string;
      tuneLayer: number;
      refPlaneId: number;
      widthNm: number;
      selfGapNm: number;
      miterNm: number;
      stepNm: number;
      heightStepNm: number;
      posStart: PointNm;
      posEnd: PointNm;
      negStart: PointNm;
      negEnd: PointNm;
      maxIntraSkewFs: number;
      minEdgeGapMm: number;
      maxEdgeGapMm: number;
      minParallelRatio: number;
      maxUncoupledSpanMm?: number;
      fixedRuns?: TuneBusFixedRunInput[];
      fixedVias?: TuneBusFixedViaInput[];
    };

export interface TuneBusRequestInput {
  groupName: string;
  interLaneClearanceNm: number;
  obstacleClearanceNm: number;
  maxCandidatesPerLane?: number;
  stackupPreset?: JlcpcbStackupPresetName;
  stackupLayers?: TuneBusStackupLayerInput[];
  viaModel?: TuneBusViaModelInput;
  target: TuneBusTargetInput;
  regions: TuneBusRegionInput[];
  lanes: TuneBusLaneInput[];
}

export interface TuneBusSlotOutput {
  regionId: number;
  splitMode: 'exclusive' | 'y_fence' | 'x_fence';
  arg: number;
  guardNm: number;
  capacityFs: number;
  /** Exact decimal i128 string representation of `capacityFs` (V2-P2-04). */
  capacityFsStr: string;
}

export interface TuneBusLaneOutput {
  laneId: string;
  achievedDelayLoFs: number;
  /** Exact decimal i128 string representation of `achievedDelayLoFs`. */
  achievedDelayLoFsStr: string;
  achievedDelayHiFs: number;
  /** Exact decimal i128 string representation of `achievedDelayHiFs`. */
  achievedDelayHiFsStr: string;
  bumpsPlaced: number;
  posPoints: PointNm[];
  negPoints: PointNm[];
}

export interface TuneBusResultOutput {
  ok: true;
  laneCount: number;
  targetDelayFs: number;
  /** Exact decimal i128 string representation of `targetDelayFs` (never loses precision above 2^53-1). */
  targetDelayFsStr: string;
  tolFs: number;
  /** Exact decimal i128 string representation of `tolFs`. */
  toleranceFsStr: string;
  /** Alias for `toleranceFsStr`. */
  tolFsStr: string;
  maxGroupSkewFs: number;
  /** Exact decimal i128 string representation of `maxGroupSkewFs`. */
  maxSkewFsStr: string;
  /** Alias for `maxSkewFsStr`. */
  maxGroupSkewFsStr: string;
  peakUtilizationPermille: number;
  slots: TuneBusSlotOutput[];
  lanes: TuneBusLaneOutput[];
  durationMs: number;
}

/**
 * Run pure safe-Rust Deep #1 stackup-aware femtosecond group delay tuning (`TUNE_BUS`),
 * supporting JLCPCB 2L/4L/6L stackup presets (`jlc_2l`, `jlc_4l_7628`, `jlc_4l_3313`, `jlc_6l_3313`).
 */
export async function runTuneBusRust(
  req: TuneBusRequestInput,
  opts: { binPath?: string; timeoutMs?: number } = {},
): Promise<TuneBusResultOutput | null> {
  const bin = findEdaCoreBinary(opts.binPath);
  if (!bin) return null;
  const started = Date.now();
  const groupSafe = sanitizeTabField(req.groupName).replace(/\s+/g, '_') || 'BUS_GROUP';
  const lines: string[] = [
    `TUNE_BUS ${groupSafe} ${Math.round(req.interLaneClearanceNm)} ${Math.round(req.obstacleClearanceNm)} ${Math.round(req.maxCandidatesPerLane ?? 8000)}`,
  ];
  if (req.stackupPreset) {
    lines.push(`STACKUP_PRESET\t${req.stackupPreset}`);
  }
  for (const sl of req.stackupLayers ?? []) {
    lines.push(
      `STACKUP_LAYER\t${Math.round(sl.layerId)}\t${sl.kind}\t${Math.round(sl.delayLoFsPerMm)}\t${Math.round(sl.delayHiFsPerMm)}\t${Math.round(sl.zElevationNm)}`,
    );
  }
  if (req.viaModel) {
    const vm = req.viaModel;
    lines.push(
      `VIA_MODEL\t${Math.round(vm.barrelFsPerMm)}\t${Math.round(vm.padCapFs)}\t${Math.round(vm.stubExtraFsPerMm)}\t${Math.round(vm.maxStubNm)}`,
    );
  }
  if (req.target.mode === 'explicit') {
    lines.push(
      `TARGET\texplicit\t${formatU64WireValue(req.target.targetFs, 'target.targetFs')}\t0\t${formatU64WireValue(req.target.tolFs, 'target.tolFs')}`,
    );
  } else if (req.target.mode === 'auto_slowest') {
    lines.push(
      `TARGET\tauto_slowest\t0\t${formatU64WireValue(req.target.headroomFs, 'target.headroomFs')}\t${formatU64WireValue(req.target.tolFs, 'target.tolFs')}`,
    );
  } else {
    lines.push(
      `TARGET\tref_lane\t${Math.round(req.target.refLaneIndex)}\t${Math.round(req.target.offsetFs)}\t${formatU64WireValue(req.target.tolFs, 'target.tolFs')}`,
    );
  }
  for (const r of req.regions) {
    lines.push(
      `REGION\t${Math.round(r.regionId)}\t${Math.round(r.layer)}\t${Math.round(r.bounds.minXNm)}\t` +
        `${Math.round(r.bounds.minYNm)}\t${Math.round(r.bounds.maxXNm)}\t${Math.round(r.bounds.maxYNm)}\t` +
        `${r.neighborLanes.map((n) => Math.round(n)).join(',')}`,
    );
    for (const obs of r.obstacles ?? []) {
      lines.push(
        `REGION_OBS\t${Math.round(r.regionId)}\t${Math.round(obs.minXNm)}\t${Math.round(obs.minYNm)}\t` +
          `${Math.round(obs.maxXNm)}\t${Math.round(obs.maxYNm)}`,
      );
    }
  }
  for (const l of req.lanes) {
    const lid = sanitizeTabField(l.laneId);
    if (l.kind === 'single') {
      lines.push(
        `LANE_SINGLE\t${lid}\t${sanitizeTabField(l.net)}\t${Math.round(l.tuneLayer)}\t${Math.round(l.refPlaneId)}\t` +
          `${Math.round(l.widthNm)}\t${Math.round(l.selfGapNm)}\t${Math.round(l.miterNm)}\t${Math.round(l.stepNm)}\t` +
          `${Math.round(l.heightStepNm)}\t${Math.round(l.start.xNm)}\t${Math.round(l.start.yNm)}\t` +
          `${Math.round(l.end.xNm)}\t${Math.round(l.end.yNm)}`,
      );
    } else {
      lines.push(
        `LANE_DIFF\t${lid}\t${sanitizeTabField(l.pairName)}\t${sanitizeTabField(l.posNet)}\t${sanitizeTabField(l.negNet)}\t` +
          `${Math.round(l.tuneLayer)}\t${Math.round(l.refPlaneId)}\t${Math.round(l.widthNm)}\t${Math.round(l.selfGapNm)}\t` +
          `${Math.round(l.miterNm)}\t${Math.round(l.stepNm)}\t${Math.round(l.heightStepNm)}\t` +
          `${Math.round(l.posStart.xNm)}\t${Math.round(l.posStart.yNm)}\t${Math.round(l.posEnd.xNm)}\t${Math.round(l.posEnd.yNm)}\t` +
          `${Math.round(l.negStart.xNm)}\t${Math.round(l.negStart.yNm)}\t${Math.round(l.negEnd.xNm)}\t${Math.round(l.negEnd.yNm)}\t` +
          `${Math.round(l.maxIntraSkewFs)}\t${l.minEdgeGapMm}\t${l.maxEdgeGapMm}\t${l.minParallelRatio}\t${l.maxUncoupledSpanMm ?? 0}`,
      );
    }
    for (const fr of l.fixedRuns ?? []) {
      lines.push(`FIXED_RUN\t${lid}\t${fr.leg}\t${Math.round(fr.layer)}\t${Math.round(fr.lenLoNm)}\t${Math.round(fr.lenHiNm)}`);
    }
    for (const fv of l.fixedVias ?? []) {
      lines.push(`FIXED_VIA\t${lid}\t${fv.leg}\t${Math.round(fv.fromLayer)}\t${Math.round(fv.toLayer)}\t${Math.round(fv.unusedStubNm)}`);
    }
  }
  lines.push('END');

  const frame = await getSharedWorker(bin).sendFrame(lines.join('\n'), opts.timeoutMs ?? 15_000);
  return parseTuneBusResponseFrame(frame, Date.now() - started);
}

/**
 * Strict parser for `OK_TUNE_BUS` frames (P2-05):
 * validates header width, finite values, unique lane IDs, no orphan POS_PT/NEG_PT, and exact declared point counts.
 */
export function parseTuneBusResponseFrame(frame: readonly string[], durationMs = 0): TuneBusResultOutput {
  if (!frame.length) throw new Error('Empty TUNE_BUS response from eda-core');
  const head = frame[0];
  if (head.startsWith('ERR ')) throw new Error(head.slice(4));
  if (!head.startsWith('OK_TUNE_BUS ')) throw new Error(`Unexpected TUNE_BUS header: ${head}`);
  const hTokens = head.slice('OK_TUNE_BUS '.length).trim().split(/\s+/).filter(Boolean);
  if (hTokens.length !== 5) {
    throw new Error(`Malformed OK_TUNE_BUS header (line 1): expected 5 fields, got ${hTokens.length}`);
  }
  const laneCount = parseStrictNonNegInt(hTokens[0], 'OK_TUNE_BUS.laneCount');
  const targetDelayParsed = parseStrictI128Token(hTokens[1], 'OK_TUNE_BUS.targetDelayFs');
  const tolParsed = parseStrictI128Token(hTokens[2], 'OK_TUNE_BUS.tolFs', { nonNegative: true });
  const maxGroupSkewParsed = parseStrictI128Token(hTokens[3], 'OK_TUNE_BUS.maxGroupSkewFs', { nonNegative: true });
  const peakUtilizationPermille = parseStrictNonNegInt(hTokens[4], 'OK_TUNE_BUS.peakUtilizationPermille');

  const slots: TuneBusSlotOutput[] = [];
  const lanes: TuneBusLaneOutput[] = [];
  const laneMap = new Map<string, { lane: TuneBusLaneOutput; expectedPos: number; expectedNeg: number }>();
  for (let i = 1; i < frame.length; i++) {
    const lineNo = i + 1;
    const c = frame[i].split('\t');
    const tag = c[0];
    if (tag === 'SLOT') {
      if (c.length !== 6) throw new Error(`TUNE_BUS line ${lineNo}: SLOT expected 6 columns, got ${c.length}`);
      if (c[2] !== 'exclusive' && c[2] !== 'y_fence' && c[2] !== 'x_fence') {
        throw new Error(`TUNE_BUS line ${lineNo}: invalid SLOT splitMode "${c[2]}"`);
      }
      const capParsed = parseStrictI128Token(c[5], `line ${lineNo} SLOT.capacityFs`);
      slots.push({
        regionId: parseStrictNonNegInt(c[1], `line ${lineNo} SLOT.regionId`),
        splitMode: c[2],
        arg: parseStrictFiniteNumber(c[3], `line ${lineNo} SLOT.arg`),
        guardNm: parseStrictFiniteNumber(c[4], `line ${lineNo} SLOT.guardNm`),
        capacityFs: capParsed.num,
        capacityFsStr: capParsed.str,
      });
    } else if (tag === 'LANE_OUT') {
      if (c.length !== 7) throw new Error(`TUNE_BUS line ${lineNo}: LANE_OUT expected 7 columns, got ${c.length}`);
      if (!c[1]) throw new Error(`TUNE_BUS line ${lineNo}: empty LANE_OUT laneId`);
      if (laneMap.has(c[1])) throw new Error(`TUNE_BUS line ${lineNo}: duplicate LANE_OUT laneId "${c[1]}"`);
      const loParsed = parseStrictI128Token(c[2], `line ${lineNo} LANE_OUT.achievedDelayLoFs`);
      const hiParsed = parseStrictI128Token(c[3], `line ${lineNo} LANE_OUT.achievedDelayHiFs`);
      const entry: TuneBusLaneOutput = {
        laneId: c[1],
        achievedDelayLoFs: loParsed.num,
        achievedDelayLoFsStr: loParsed.str,
        achievedDelayHiFs: hiParsed.num,
        achievedDelayHiFsStr: hiParsed.str,
        bumpsPlaced: parseStrictNonNegInt(c[4], `line ${lineNo} LANE_OUT.bumpsPlaced`),
        posPoints: [],
        negPoints: [],
      };
      const expectedPos = parseStrictNonNegInt(c[5], `line ${lineNo} LANE_OUT.posCount`);
      const expectedNeg = parseStrictNonNegInt(c[6], `line ${lineNo} LANE_OUT.negCount`);
      lanes.push(entry);
      laneMap.set(entry.laneId, { lane: entry, expectedPos, expectedNeg });
    } else if (tag === 'POS_PT') {
      if (c.length !== 4) throw new Error(`TUNE_BUS line ${lineNo}: POS_PT expected 4 columns, got ${c.length}`);
      const parent = laneMap.get(c[1]);
      if (!parent) throw new Error(`TUNE_BUS line ${lineNo}: orphan POS_PT for unknown laneId "${c[1]}"`);
      parent.lane.posPoints.push({
        xNm: parseStrictFiniteNumber(c[2], `line ${lineNo} POS_PT.xNm`),
        yNm: parseStrictFiniteNumber(c[3], `line ${lineNo} POS_PT.yNm`),
      });
    } else if (tag === 'NEG_PT') {
      if (c.length !== 4) throw new Error(`TUNE_BUS line ${lineNo}: NEG_PT expected 4 columns, got ${c.length}`);
      const parent = laneMap.get(c[1]);
      if (!parent) throw new Error(`TUNE_BUS line ${lineNo}: orphan NEG_PT for unknown laneId "${c[1]}"`);
      parent.lane.negPoints.push({
        xNm: parseStrictFiniteNumber(c[2], `line ${lineNo} NEG_PT.xNm`),
        yNm: parseStrictFiniteNumber(c[3], `line ${lineNo} NEG_PT.yNm`),
      });
    } else {
      throw new Error(`TUNE_BUS line ${lineNo}: unexpected tag "${tag}"`);
    }
  }

  if (lanes.length !== laneCount) {
    throw new Error(`TUNE_BUS frame count mismatch: header laneCount=${laneCount}, received ${lanes.length} LANE_OUT rows`);
  }
  for (const { lane, expectedPos, expectedNeg } of laneMap.values()) {
    if (lane.posPoints.length !== expectedPos) {
      throw new Error(`TUNE_BUS lane "${lane.laneId}" POS_PT count mismatch: declared ${expectedPos}, received ${lane.posPoints.length}`);
    }
    if (lane.negPoints.length !== expectedNeg) {
      throw new Error(`TUNE_BUS lane "${lane.laneId}" NEG_PT count mismatch: declared ${expectedNeg}, received ${lane.negPoints.length}`);
    }
  }

  return {
    ok: true,
    laneCount,
    targetDelayFs: targetDelayParsed.num,
    targetDelayFsStr: targetDelayParsed.str,
    tolFs: tolParsed.num,
    toleranceFsStr: tolParsed.str,
    tolFsStr: tolParsed.str,
    maxGroupSkewFs: maxGroupSkewParsed.num,
    maxSkewFsStr: maxGroupSkewParsed.str,
    maxGroupSkewFsStr: maxGroupSkewParsed.str,
    peakUtilizationPermille,
    slots,
    lanes,
    durationMs,
  };
}
