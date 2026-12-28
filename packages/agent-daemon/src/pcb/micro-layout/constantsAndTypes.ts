import type { PcbConstraints } from '@eda-pi/protocol';
import type { NeuralModelRegistry } from '../../ml/modelRegistry.js';
import { boxInsideBoardPolygonNm } from '../boardGeometry.js';
import { COMP_CATEGORIES, ROLE_CLASSES, type AnchorGnnPrior, type CompCategory } from '../gnnSubcircuit.js';
import type { ModuleWorkOrder } from '../macroWorkOrder.js';
import type { PairChannel } from '../pairedPlacement.js';
import type { BoundsNm } from '../padBounds.js';
import type { Proposal } from '../peripheralPolicy.js';
import { workOrderRegionBoundsNm } from '../peripheralScope.js';
import type { RelaxedPlanBuildResult, RelaxedTopologySeed } from '../relaxedPlan.js';
import { EDGE, expand, type Body, type Pin, type Scene } from '../scene.js';

// ---------------------------------------------------------------------------
// Constants (exact match with `model_flow.py`, `model_flow_v3.py`, `layout_tensors.py`)
// ---------------------------------------------------------------------------

export const MICRO_COND_DIM_CRITIC = 66;
export const MICRO_COND_DIM_FLOW = 72;
export const MICRO_NUM_RELATIONS = 6;
export const MICRO_NUM_POSE_TOKENS = 8;
export const MICRO_MASK_POSE_TOKEN = 8;
export const MICRO_T_EMBED_DIM = 16;
export const MICRO_TS_EMBED_DIM = 32;
export const MICRO_MU_OUTWARD = 0.22;
export const MICRO_SIGMA_XY = 0.16;
export const MICRO_NMS_MIN_L2_MM = 1.5;
export const MICRO_DEFECT_CLASSES = [
  'rc_t_stub',
  'decoupling_order_inverted',
  'decoupling_pushed_far',
  'diff_symmetry_broken',
  'pad_polarity_flipped',
  'self_gnd_blocking',
  'clock_exit_blocked',
  'misaligned',
] as const;
export type MicroDefectClass = (typeof MICRO_DEFECT_CLASSES)[number];
export const MICRO_DEFECT_WARN_THRESHOLD = 0.45;
export const MICRO_DEFECT_HIGH_THRESHOLD = 0.68;

export const COMP_CAT_TO_IDX: Record<CompCategory, number> = Object.fromEntries(
  COMP_CATEGORIES.map((c, i) => [c, i]),
) as Record<CompCategory, number>;

export const ROLE_TO_IDX: Record<string, number> = Object.fromEntries(
  ROLE_CLASSES.map((r, i) => [r, i]),
);

export const TEMPS_XY_BASE = [0.0, 0.25, 0.45, 0.65, 0.80, 0.95, 0.85, 1.10];
export const TEMPS_Z_BASE = [0.05, 0.35, 0.60, 0.80, 0.90, 1.00, 0.85, 1.05];
const COS_LUT = [1.0, 0.0, -1.0, 0.0];
const SIN_LUT = [0.0, 1.0, 0.0, -1.0];
const LAY_LUT = [1.0, -1.0];

// ---------------------------------------------------------------------------
// Public Types
// ---------------------------------------------------------------------------

export type MicroTierRequest = 'auto' | 'fast' | 'turbo';
export type MicroTierEffective = 'fast' | 'turbo';
export type MicroJudgeMode = 'balanced' | 'copper';
export type MicroWinnerSource = 'micro_fast' | 'micro_turbo' | 'relaxed_bumper';

export interface MicroModuleScope {
  /** Anchor component designator inside the module (can be IC `U*`, connector `J*`, etc.). */
  anchorRef: string;
  /** All component designators belonging to this local module (anchor + movable members). */
  refs: string[];
}

export interface MicroPlacerOptions {
  /** Tier policy: `'auto'` (default, upgrades on dense/complex subcircuits), `'fast'` (K=8 v3.5), `'turbo'` (K=12 v3.6) */
  tier?: MicroTierRequest;
  /** Micro-Judge variant: `'balanced'` (`v2.6-45`, default) or `'copper'` (`v2.7-ListCal`, extreme copper mode) */
  judgeMode?: MicroJudgeMode;
  /** Override candidate count K (default: 8 for fast, 12 for turbo) */
  k?: number;
  /** Flow Euler steps (default: 16) */
  steps?: number;
  /** CTMC discrete unmask steps (default: 12) */
  unmaskSteps?: number;
  /** Corridor-NMS minimum mean L2 displacement in mm (default: 1.5) */
  nmsMinL2Mm?: number;
  /** Deterministic PRNG seed (default: 42) */
  seed?: number;
  /** Late-stage DoMinO damped projection weight (defaults to 0.25 on `turbo`, 0 on `fast`) */
  dampedAlpha?: number;
  /** Optional locked P2 module work order (enforces regionBox inside Rust LEGALIZE & TS fallback) */
  workOrder?: ModuleWorkOrder | null;
  /** Optional Block-First generic module scope (works for any anchor e.g. `J1`/`U1` and any part type in board-free virtual sandbox). */
  moduleScope?: MicroModuleScope | null;
  /** Optional pre-built RELAXED bumper so `layoutService` avoids solving RELAXED twice */
  relaxedBumper?: RelaxedPlanBuildResult | null;
  /** Optional topology seed & constraints forwarded when building RELAXED bumper */
  constraints?: PcbConstraints | null;
  /** Allow ONNX Micro + Rust `pcb_legalize` to place eligible small SMD passives on Bottom (Layer 2). */
  allowBottomFlip?: boolean;
  topologySeed?: RelaxedTopologySeed;
  gnnPrior?: AnchorGnnPrior | null;
  /** Injectable registry for testing / graceful degradation */
  registry?: NeuralModelRegistry;
}

export interface MicroJudgeDefectAlert {
  ref: string;
  defect: MicroDefectClass;
  prob: number;
  severity: 'high' | 'warn';
  target_pin: string;
  hint: string;
}

export interface MicroJudgeReport {
  status: 'clean' | 'warnings' | 'defects';
  judge_model_id: 'micro_judge_balanced' | 'micro_judge_copper';
  layout_score: number;
  pref_score: number;
  pred_routed_ratio: number;
  pred_vias: number;
  alerts: MicroJudgeDefectAlert[];
  /** Internal untruncated alert keys (`ref:defect`) for exact diffing without top-K truncation drift. */
  allAlertKeys?: string[];
  latency_ms: number;
}

export interface MicroJudgeDiffReport {
  status: 'clean' | 'warnings' | 'defects';
  judge_model_id: 'micro_judge_balanced' | 'micro_judge_copper';
  layout_score: number;
  score_delta: number;
  pref_score: number;
  pref_delta: number;
  pred_routed_ratio: number;
  pred_vias: number;
  resolved_alerts: string[];
  new_alerts: MicroJudgeDefectAlert[];
  alerts: MicroJudgeDefectAlert[];
  latency_ms: number;
}

export interface MicroAlternateCandidate {
  label: string;
  source: MicroWinnerSource;
  candIndex: number;
  plan: Proposal;
  channels: PairChannel[];
  metrics: {
    crossings: number;
    blockedExits: number;
    crowdedPairs: number;
    totalWireMm: number;
    durationMs: number;
  };
  comp: MicroCandidateComparison;
  judgeReport?: MicroJudgeReport;
}

export interface MicroPhysicalEval {
  collisionFree: boolean;
  routedConns: number;
  totalConns: number;
  routedRatio: number;
  numVias: number;
  wirelengthMm: number;
  routeEngine: 'rust-3d' | 'fallback-hpwl';
  routeMs: number;
}

export interface MicroCandidateComparison {
  label: string;
  source: MicroWinnerSource;
  candIndex: number;
  criticScore: number | null;
  prefScore: number | null;
  legalizeEngine: 'rust-pcb-legalize' | 'ts-legalize' | 'rust-relaxed';
  physical: MicroPhysicalEval;
}

export interface MicroPlacementMetadata {
  tier: MicroTierEffective;
  tierReason: string;
  flowModel: 'Micro';
  flowModelId: 'micro_fast' | 'micro_turbo';
  judgeModel: 'Micro-Judge';
  judgeModelId: 'micro_judge_balanced' | 'micro_judge_copper';
  kSampled: number;
  kLegalized: number;
  nmsMinL2Mm: number;
  nmsTriggered: boolean;
  nmsPairDistanceMm: number | null;
  winnerSource: MicroWinnerSource;
  winnerLabel: string;
  neuralBeatRelaxed: boolean;
  fallbackReason?: string;
  candidates: MicroCandidateComparison[];
  timingsMs: {
    extract: number;
    flow: number;
    legalize: number;
    judge: number;
    route3d: number;
    total: number;
  };
}

export interface MicroPlacementResult {
  engine: 'micro-hybrid' | 'rust-relaxed-fallback';
  plan: Proposal;
  channels: PairChannel[];
  metrics: {
    crossings: number;
    blockedExits: number;
    crowdedPairs: number;
    totalWireMm: number;
    durationMs: number;
  };
  micro: MicroPlacementMetadata;
  /** Cached canonical sample so downstream voxel_plan / trial_edit can run millisecond Micro-Judge updates. */
  sample?: MicroCanonicalSample;
  /** Decoded 8-class hardware defect report for the winning layout. */
  winnerJudge?: MicroJudgeReport;
  /** All verified showdown finalists (Top-2 diverse Micro candidates + RELAXED bumper) for instant zero-recompute switching. */
  alternates?: MicroAlternateCandidate[];
}

export interface MicroMovablePartMeta {
  index: number;
  body: Body;
  pin: Pin;
  otherPin?: Pin;
  target: Pin;
  targetPinLocalMm: [number, number];
  outwardNormalLocal: [number, number];
  bodyLenMm: number;
  bodyWidMm: number;
  padSpanMm: number;
  priority: number;
  rotatable: boolean;
  canTurn180: boolean;
  isCap: boolean;
}

export interface MicroCanonicalSample {
  anchor: Body;
  anchorCxNm: number;
  anchorCyNm: number;
  anchorRotDeg: number;
  anchorLayer: number;
  anchorHw: [number, number];
  nMov: number;
  nExit: number;
  nObs: number;
  nTotal: number;
  movParts: MicroMovablePartMeta[];
  pairs: Array<[number, number]>;
  chains: number[][];
  condFeats72: Float32Array;
  condFeats66: Float32Array;
  fixedPose: Float32Array;
  adj: Float32Array;
  minAnchorPinPitchNm: number;
  /** True when extracted via Block-First generic `buildMicroSampleForModule` (bypasses legacy `peripheralScope` U*-only & out-of-board restrictions). */
  isModuleScope?: boolean;
}

// ---------------------------------------------------------------------------
// Seeded PRNG & Math Helpers (deterministic, zero external deps)
// ---------------------------------------------------------------------------

export function makeRng(seed: number) {
  let state = (seed >>> 0) || 1;
  const next = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  let spare: number | null = null;
  const randn = (): number => {
    if (spare !== null) {
      const s = spare;
      spare = null;
      return s;
    }
    let u = 0, v = 0;
    while (u <= 1e-12) u = next();
    v = next();
    const mag = Math.sqrt(-2.0 * Math.log(u));
    spare = mag * Math.sin(2.0 * Math.PI * v);
    return mag * Math.cos(2.0 * Math.PI * v);
  };
  return { next, randn };
}

export function normLog10Cap(capF: number | null): [number, number] {
  if (capF === null || capF <= 0) return [0, 0];
  const v = (Math.log10(capF) + 9.0) / 3.0;
  return [1.0, Math.max(-3.0, Math.min(3.0, v))];
}

export function normLog10Res(resOhm: number | null): [number, number] {
  if (resOhm === null || resOhm <= 0) return [0, 0];
  const v = (Math.log10(resOhm) - 2.0) / 2.0;
  return [1.0, Math.max(-3.0, Math.min(3.0, v))];
}

export function normLog10Ind(indH: number | null): [number, number] {
  if (indH === null || indH <= 0) return [0, 0];
  const v = (Math.log10(indH) + 6.0) / 2.0;
  return [1.0, Math.max(-3.0, Math.min(3.0, v))];
}

export function normLog10Freq(freqHz: number | null): [number, number] {
  if (freqHz === null || freqHz <= 0) return [0, 0];
  const v = (Math.log10(freqHz) - 7.0) / 2.0;
  return [1.0, Math.max(-3.0, Math.min(3.0, v))];
}

export function sigmoid(x: number): number {
  if (x >= 20) return 1.0;
  if (x <= -20) return 0.0;
  return 1.0 / (1.0 + Math.exp(-x));
}

export function logitProb(p: number): number {
  const clamped = Math.max(1e-3, Math.min(1 - 1e-3, p));
  return Math.max(-5.0, Math.min(5.0, Math.log(clamped / (1.0 - clamped))));
}

function intersectBoundsNm(a: BoundsNm, b: BoundsNm): BoundsNm {
  return {
    minXNm: Math.max(a.minXNm, b.minXNm),
    minYNm: Math.max(a.minYNm, b.minYNm),
    maxXNm: Math.min(a.maxXNm, b.maxXNm),
    maxYNm: Math.min(a.maxYNm, b.maxYNm),
  };
}

export function computeStrictUsableBounds(scene: Scene, workOrder?: ModuleWorkOrder | null): BoundsNm | null {
  const boardUsable = expand(scene.board, -EDGE);
  if (boardUsable.minXNm >= boardUsable.maxXNm || boardUsable.minYNm >= boardUsable.maxYNm) {
    return null;
  }
  if (!workOrder) return boardUsable;
  const reg = workOrderRegionBoundsNm(workOrder);
  const clipped = intersectBoundsNm(boardUsable, reg);
  if (clipped.minXNm < clipped.maxXNm && clipped.minYNm < clipped.maxYNm) {
    return clipped;
  }
  return null;
}

export function fitsSceneBoardPolygon(scene: Scene, bounds: BoundsNm, edgeMarginNm: number): boolean {
  if (!scene.boardPolygon || scene.boardPolygon.length < 3 || scene.boardOutlineKind === 'rect') {
    return true;
  }
  return boxInsideBoardPolygonNm(bounds, scene.boardPolygon, scene.boardHoles ?? [], edgeMarginNm);
}

export function worldNmToIcLocalMm(
  wxNm: number,
  wyNm: number,
  anchorCxNm: number,
  anchorCyNm: number,
  anchorRotDeg: number,
): [number, number] {
  const dx = (wxNm - anchorCxNm) / 1e6;
  const dy = (wyNm - anchorCyNm) / 1e6;
  const rad = (-anchorRotDeg * Math.PI) / 180;
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  return [dx * c - dy * s, dx * s + dy * c];
}

export function icLocalMmToWorldNm(
  lxMm: number,
  lyMm: number,
  anchorCxNm: number,
  anchorCyNm: number,
  anchorRotDeg: number,
): { xNm: number; yNm: number } {
  const rad = (anchorRotDeg * Math.PI) / 180;
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  const wxMm = lxMm * c - lyMm * s;
  const wyMm = lxMm * s + lyMm * c;
  return {
    xNm: Math.round(anchorCxNm + wxMm * 1e6),
    yNm: Math.round(anchorCyNm + wyMm * 1e6),
  };
}

export function rotateVec2(vx: number, vy: number, deg: number): [number, number] {
  const rad = (deg * Math.PI) / 180;
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  return [vx * c - vy * s, vx * s + vy * c];
}

/** Exact port of `model_flow.py::make_time_embedding_np` + `model_flow_v3.py::make_ts_embedding_np`. */
export function makeTsEmbedding(tVal: number, sVal: number, dimEach = MICRO_T_EMBED_DIM): Float32Array {
  const half = Math.floor(dimEach / 2);
  const out = new Float32Array(dimEach * 2);
  const fillOne = (val: number, offset: number) => {
    for (let i = 0; i < half; i++) {
      const freq = Math.exp((-Math.log(1000.0) * i) / Math.max(1, half - 1));
      const arg = val * 10.0 * freq;
      out[offset + i] = Math.sin(arg);
      out[offset + half + i] = Math.cos(arg);
    }
  };
  fillOne(tVal, 0);
  fillOne(sVal, dimEach);
  return out;
}

/** Decode discrete pose token `z_rel = k + 4*b_rel` in `0..7` -> `(cos, sin, sameLayerSign)`. */
export function zRelToCosSinLayer(zRel: number): [number, number, number] {
  const k = zRel & 3;
  const bRel = (zRel >> 2) & 1;
  return [COS_LUT[k], SIN_LUT[k], LAY_LUT[bRel]];
}

/** Masked softmax matching `model_flow_v3.py::_softmax_np` (illegal classes get exact 0.0 mass). */
export function maskedSoftmax8(logits: readonly number[], temp: number, legal: readonly boolean[]): number[] {
  const t = Math.max(1e-4, temp);
  let maxVal = -Infinity;
  for (let i = 0; i < 8; i++) {
    if (!legal[i]) continue;
    const s = logits[i] / t;
    if (s > maxVal) maxVal = s;
  }
  if (!Number.isFinite(maxVal)) {
    return [1, 0, 0, 0, 0, 0, 0, 0];
  }
  const exps = new Array<number>(8).fill(0);
  let sum = 0;
  for (let i = 0; i < 8; i++) {
    if (!legal[i]) continue;
    const d = Math.max(-60, Math.min(0, logits[i] / t - maxVal));
    exps[i] = Math.exp(d);
    sum += exps[i];
  }
  const denom = Math.max(sum, 1e-30);
  return exps.map((e) => e / denom);
}

/** Assemble `[N, 5]` full pose for `Micro-Judge` (`layout_tensors.py::assemble_full_pose`). */
export function assembleFullPoseForCritic(
  sample: MicroCanonicalSample,
  movY5: Float32Array,
): Float32Array {
  const poseArr = new Float32Array(sample.fixedPose);
  for (let i = 0; i < sample.nMov; i++) {
    const nodeIdx = 1 + i;
    const px = sample.condFeats72[nodeIdx * MICRO_COND_DIM_FLOW + 39];
    const py = sample.condFeats72[nodeIdx * MICRO_COND_DIM_FLOW + 40];
    poseArr[nodeIdx * 5 + 0] = px + movY5[i * 5 + 0];
    poseArr[nodeIdx * 5 + 1] = py + movY5[i * 5 + 1];
    poseArr[nodeIdx * 5 + 2] = movY5[i * 5 + 2];
    poseArr[nodeIdx * 5 + 3] = movY5[i * 5 + 3];
    poseArr[nodeIdx * 5 + 4] = movY5[i * 5 + 4];
  }
  return poseArr;
}
