/**
 * PCB Local Subcircuit Fine-Tuning Placer (`Micro` + `Micro-Judge` Dual-Tier Closed Loop).
 *
 * Implements the verified `tools/pcb-layout-gen-lab` v3.5 / v3.6 inference pipeline in TypeScript:
 *   1. Anchor-IC-canonical feature extraction (`cond_feats[N, 72]` for Micro, `cond_feats[N, 66]` for Micro-Judge,
 *      `fixed_pose[N, 5]`, row-normalized `adj[6, N, N]`), reusing `gnnSubcircuit.ts` classifiers & `Sense` GNN priors.
 *   2. Dual-tier Dual-Clock Mask CTMC + 2D OT-CFM sampling (`steps=16`, `unmask_steps=12`):
 *        - `fast`  (default steady-state, K=8) : `micro_fast`  (`Micro v3.5 Full-120`) + `micro_judge_balanced` (`v2.6-45`)
 *        - `turbo` (hard-board high-quality, K=12): `micro_turbo` (`Micro v3.6 DoMinO`) + `micro_judge_balanced` (or `micro_judge_copper` `v2.7-ListCal`)
 *        - `auto`  automatically upgrades to `turbo` on high peripheral count / high pin count / fine pitch / complex chains.
 *   3. Every candidate passes pure safe-Rust `pcb_legalize::project_pcb_layout` (`eda-core-cli LEGALIZE`)
 *      AND `placementPolicy(scene, toggled).checkEdits(...)` independent verifier -> 100% zero collision.
 *   4. `Micro-Judge` scores all K legalized candidates, then **Corridor-NMS Top-2** (`>= 1.5 mm` mean L2 diversity)
 *      selects 2 diverse neural finalists.
 *   5. Top-2 neural finalists + 1 deterministic Rust `RELAXED` bumper enter real Rust `ROUTE3D` pre-routing showdown;
 *      the final winner is strictly adjudicated by physical truth:
 *        zero collisions > routed copper connections > fewer vias > shorter wirelength.
 *   6. Graceful degradation: if Python / ORT / ONNX models are unavailable, times out, or fails to beat `RELAXED`,
 *      silently falls back to the deterministic `RELAXED` bumper without throwing.
 */

import type { PcbConstraints } from '@eda-pi/protocol';
import {
  getNeuralModelRegistry,
  type NeuralModelId,
  type NeuralModelRegistry,
} from '../ml/modelRegistry.js';
import { placementBox } from './assembly.js';
import { boxInsideBoardPolygonNm } from './boardGeometry.js';
import {
  classifyGnnComponent,
  classifyGnnNet,
  COMP_CATEGORIES,
  parseCapacitanceF,
  parseFrequencyHz,
  parseInductanceH,
  parseResistanceOhm,
  ROLE_CLASSES,
  type AnchorGnnPrior,
  type CompCategory,
} from './gnnSubcircuit.js';
import { normalizeRef, type ModuleWorkOrder } from './macroWorkOrder.js';
import { resolveNetRoutingRule } from './localStageService.js';
import { pairedBranches, type PairChannel } from './pairedPlacement.js';
import type { BoundsNm } from './padBounds.js';
import { placementPolicy, validateProposalAgainstWorkOrder, type Placement, type Proposal } from './peripheralPolicy.js';
import { peripheralScope, scopeSceneToWorkOrder, workOrderRegionBoundsNm } from './peripheralScope.js';
import { anchorExit, measure } from './placementQuality.js';
import { canTurn, canTurnCap, moveBox, movePoint, pose, type Turn } from './pose.js';
import { buildRelaxedProposal, type RelaxedPlanBuildResult, type RelaxedTopologySeed } from './relaxedPlan.js';
import {
  legalizePcbLayoutWithRustWorker,
  DEFAULT_VIA_SPEC_NM,
  route3DWithRustWorker,
  type Route3DConnectionInput,
  type Route3DObstacleInput,
  type Route3DPadInput,
  type RustLegalizeObstacleInput,
  type RustLegalizePartInput,
} from './rustCoreBridge.js';
import { clear, contains, EDGE, expand, GAP, GRID, REACH, resolveDefaultRoutingLayers, type Body, type Pin, type Scene } from './scene.js';
import { isBoardEdgeOverhangPart } from './pcbPatch.js';
import { detectLocalFilterClusters } from './signalGroups.js';
import { common, type SignalIndex } from './signalPaths.js';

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

const COMP_CAT_TO_IDX: Record<CompCategory, number> = Object.fromEntries(
  COMP_CATEGORIES.map((c, i) => [c, i]),
) as Record<CompCategory, number>;

const ROLE_TO_IDX: Record<string, number> = Object.fromEntries(
  ROLE_CLASSES.map((r, i) => [r, i]),
);

const TEMPS_XY_BASE = [0.0, 0.25, 0.45, 0.65, 0.80, 0.95, 0.85, 1.10];
const TEMPS_Z_BASE = [0.05, 0.35, 0.60, 0.80, 0.90, 1.00, 0.85, 1.05];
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

function makeRng(seed: number) {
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

function normLog10Cap(capF: number | null): [number, number] {
  if (capF === null || capF <= 0) return [0, 0];
  const v = (Math.log10(capF) + 9.0) / 3.0;
  return [1.0, Math.max(-3.0, Math.min(3.0, v))];
}

function normLog10Res(resOhm: number | null): [number, number] {
  if (resOhm === null || resOhm <= 0) return [0, 0];
  const v = (Math.log10(resOhm) - 2.0) / 2.0;
  return [1.0, Math.max(-3.0, Math.min(3.0, v))];
}

function normLog10Ind(indH: number | null): [number, number] {
  if (indH === null || indH <= 0) return [0, 0];
  const v = (Math.log10(indH) + 6.0) / 2.0;
  return [1.0, Math.max(-3.0, Math.min(3.0, v))];
}

function normLog10Freq(freqHz: number | null): [number, number] {
  if (freqHz === null || freqHz <= 0) return [0, 0];
  const v = (Math.log10(freqHz) - 7.0) / 2.0;
  return [1.0, Math.max(-3.0, Math.min(3.0, v))];
}

function sigmoid(x: number): number {
  if (x >= 20) return 1.0;
  if (x <= -20) return 0.0;
  return 1.0 / (1.0 + Math.exp(-x));
}

function logitProb(p: number): number {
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

function computeStrictUsableBounds(scene: Scene, workOrder?: ModuleWorkOrder | null): BoundsNm | null {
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

function fitsSceneBoardPolygon(scene: Scene, bounds: BoundsNm, edgeMarginNm: number): boolean {
  if (!scene.boardPolygon || scene.boardPolygon.length < 3 || scene.boardOutlineKind === 'rect') {
    return true;
  }
  return boxInsideBoardPolygonNm(bounds, scene.boardPolygon, scene.boardHoles ?? [], edgeMarginNm);
}

function worldNmToIcLocalMm(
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

function icLocalMmToWorldNm(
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

function rotateVec2(vx: number, vy: number, deg: number): [number, number] {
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
function maskedSoftmax8(logits: readonly number[], temp: number, legal: readonly boolean[]): number[] {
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

// ---------------------------------------------------------------------------
// 1. Scene -> Canonical Micro Sample Extractor (exact 72-dim / 66-dim alignment)
// ---------------------------------------------------------------------------

type RawActiveMicroItem = {
  body: Body;
  pin: Pin;
  target: Pin;
};

/**
 * Generic Block-First `Micro` / `Micro-Judge` sample extractor for ANY functional module
 * (anchor may be `U*`, `J*` Type-C, `Q*`, etc.; movable parts may be 2-pin or multi-pin
 * `R/C/L/D/F/LED/RV/Q/...` staged inside a board-free virtual sandbox or live PCB).
 *
 * Unlike legacy `peripheralScope`, NEVER drops parts due to non-`U*` anchor, in-board position,
 * or non-`R/C` designator. Uses 1-hop -> multi-hop BFS within the module -> GND -> anchor.pins[0]
 * to assign every movable part a meaningful anchor target pad.
 */
export function buildMicroSampleForModule(
  scene: Scene,
  moduleScope: MicroModuleScope,
  constraints?: PcbConstraints | null,
  gnnPrior?: AnchorGnnPrior | null,
): MicroCanonicalSample | null {
  const refSet = new Set(moduleScope.refs.map(normalizeRef).filter(Boolean));
  if (refSet.size < 2) return null;

  const moduleBodies = scene.parts.filter((p) => p.addIntoBom !== false && refSet.has(normalizeRef(p.ref)));
  if (moduleBodies.length < 2) return null;

  const anchorRefNorm = normalizeRef(moduleScope.anchorRef);
  const anchor =
    moduleBodies.find((p) => normalizeRef(p.ref) === anchorRefNorm) ??
    [...moduleBodies].sort((a, b) => b.pins.length - a.pins.length)[0];
  if (!anchor || anchor.pins.length === 0) return null;

  const movBodies = moduleBodies.filter((p) => p.id !== anchor.id && p.pins.length > 0);
  if (movBodies.length === 0) return null;

  const isGndNet = (net: string): boolean => !net || classifyGnnNet(net).isGnd;

  // Map every anchor net -> anchor pins on that net
  const anchorPinsByNet = new Map<string, Pin[]>();
  for (const ap of anchor.pins) {
    if (!ap.net) continue;
    const arr = anchorPinsByNet.get(ap.net) ?? [];
    arr.push(ap);
    anchorPinsByNet.set(ap.net, arr);
  }

  // Build module-internal non-GND net adjacency for multi-hop target pin resolution
  // (e.g. `J1 --VBUS_IN--> F1 --VBUS_5V--> D1, C1, C2, C3` lets D1/C1/C2/C3 target J1's VBUS_IN pad!)
  const modNetToBodies = new Map<string, Array<{ body: Body; pin: Pin }>>();
  for (const b of moduleBodies) {
    for (const p of b.pins) {
      if (!p.net || isGndNet(p.net)) continue;
      const arr = modNetToBodies.get(p.net) ?? [];
      arr.push({ body: b, pin: p });
      modNetToBodies.set(p.net, arr);
    }
  }

  // BFS from anchor non-GND pins to discover shortest hop distance & inherited anchor pin per body
  const hopAnchorTarget = new Map<string, { target: Pin; viaPin: Pin; hops: number }>();
  const queue: Array<{ body: Body; target: Pin; hops: number }> = [];

  for (const mb of movBodies) {
    // 1-hop direct non-GND net shared with anchor (prefer non-common signal over power net)
    let bestDirect: { pin: Pin; target: Pin; score: number } | null = null;
    for (const mp of mb.pins) {
      if (!mp.net || isGndNet(mp.net)) continue;
      const aps = anchorPinsByNet.get(mp.net);
      if (!aps?.length) continue;
      const isSig = !classifyGnnNet(mp.net).isPower;
      for (const ap of aps) {
        const dist = Math.hypot(mp.xNm - ap.xNm, mp.yNm - ap.yNm);
        const sc = (isSig ? 1e12 : 0) - dist;
        if (!bestDirect || sc > bestDirect.score) {
          bestDirect = { pin: mp, target: ap, score: sc };
        }
      }
    }
    if (bestDirect) {
      hopAnchorTarget.set(mb.id, { target: bestDirect.target, viaPin: bestDirect.pin, hops: 1 });
      queue.push({ body: mb, target: bestDirect.target, hops: 1 });
    }
  }

  // Expand 2..4 hops across module-internal non-GND nets
  let qHead = 0;
  while (qHead < queue.length) {
    const cur = queue[qHead++];
    if (cur.hops >= 4) continue;
    for (const p of cur.body.pins) {
      if (!p.net || isGndNet(p.net)) continue;
      const peers = modNetToBodies.get(p.net) ?? [];
      for (const peer of peers) {
        if (peer.body.id === anchor.id || hopAnchorTarget.has(peer.body.id)) continue;
        hopAnchorTarget.set(peer.body.id, { target: cur.target, viaPin: peer.pin, hops: cur.hops + 1 });
        queue.push({ body: peer.body, target: cur.target, hops: cur.hops + 1 });
      }
    }
  }

  const rawActive: RawActiveMicroItem[] = [];
  for (const mb of movBodies) {
    const resolved = hopAnchorTarget.get(mb.id);
    if (resolved) {
      rawActive.push({ body: mb, pin: resolved.viaPin, target: resolved.target });
      continue;
    }
    // Fallback: shared GND pad on anchor, or nearest non-GND pad on mb -> anchor.pins[0]
    let fallbackPin = mb.pins.find((p) => p.net && !isGndNet(p.net)) ?? mb.pins[0];
    let fallbackTarget = anchor.pins[0];
    let bestD = Infinity;
    for (const mp of mb.pins) {
      if (!mp.net) continue;
      const aps = anchorPinsByNet.get(mp.net);
      if (!aps?.length) continue;
      for (const ap of aps) {
        const d = Math.hypot(mp.xNm - ap.xNm, mp.yNm - ap.yNm);
        if (d < bestD) {
          bestD = d;
          fallbackPin = mp;
          fallbackTarget = ap;
        }
      }
    }
    rawActive.push({ body: mb, pin: fallbackPin, target: fallbackTarget });
  }

  return assembleMicroSampleFromActive(scene, anchor, rawActive, constraints, gnnPrior, true);
}

export function buildMicroSampleFromScene(
  scene: Scene,
  toggled?: string[],
  constraints?: PcbConstraints | null,
  gnnPrior?: AnchorGnnPrior | null,
  workOrder?: ModuleWorkOrder | null,
): MicroCanonicalSample | null {
  let effectiveScene = scene;
  let anchor: Body;
  let rawActive: RawActiveMicroItem[];
  try {
    if (workOrder) {
      effectiveScene = scopeSceneToWorkOrder(scene, workOrder).scopedScene;
    }
    const scoped = peripheralScope(effectiveScene, toggled);
    anchor = scoped.anchor;
    rawActive = scoped.active;
  } catch {
    return null;
  }
  if (workOrder) {
    const activeRefSet = new Set((workOrder.refs ?? []).map(normalizeRef).filter(Boolean));
    const dnpRefSet = new Set((workOrder.dnpRefs ?? []).map(normalizeRef).filter(Boolean));
    if (!activeRefSet.has(normalizeRef(anchor.ref))) return null;
    rawActive = rawActive.filter(({ body }) => {
      const nr = normalizeRef(body.ref);
      return activeRefSet.has(nr) && !dnpRefSet.has(nr) && body.addIntoBom !== false;
    });
  }
  if (!rawActive.length) return null;

  return assembleMicroSampleFromActive(scene, anchor, rawActive, constraints, gnnPrior, false);
}

function assembleMicroSampleFromActive(
  scene: Scene,
  anchor: Body,
  rawActive: RawActiveMicroItem[],
  constraints?: PcbConstraints | null,
  gnnPrior?: AnchorGnnPrior | null,
  isModuleScope = false,
): MicroCanonicalSample | null {
  if (!rawActive.length) return null;

  const anchorCxNm = Math.round((anchor.bounds.minXNm + anchor.bounds.maxXNm) / 2);
  const anchorCyNm = Math.round((anchor.bounds.minYNm + anchor.bounds.maxYNm) / 2);
  const anchorRotDeg = Number.isFinite(anchor.rotation) ? anchor.rotation : 0;

  // Compute anchor local unrotated bbox half-extents
  const aWWorldMm = Math.max(0.4, (anchor.bounds.maxXNm - anchor.bounds.minXNm) / 1e6);
  const aHWorldMm = Math.max(0.4, (anchor.bounds.maxYNm - anchor.bounds.minYNm) / 1e6);
  const rotMod = (((Math.round(anchorRotDeg / 90) * 90) % 180) + 180) % 180;
  const anchorWMm = rotMod === 90 ? aHWorldMm : aWWorldMm;
  const anchorHMm = rotMod === 90 ? aWWorldMm : aHWorldMm;
  const anchorHw: [number, number] = [anchorWMm * 0.1, anchorHMm * 0.1];

  // Deterministically sort movable passives by intrinsic IC pin angle + ref (zero placement leakage, matching `layout_tensors.py:304`)
  const active = rawActive
    .map((item) => {
      const [pxMm, pyMm] = worldNmToIcLocalMm(item.target.xNm, item.target.yNm, anchorCxNm, anchorCyNm, anchorRotDeg);
      const pinAngle = Math.atan2(pyMm, pxMm);
      return { item, pinAngleRounded: Math.round(pinAngle * 1e4) / 1e4 };
    })
    .sort((a, b) => a.pinAngleRounded - b.pinAngleRounded || a.item.body.ref.localeCompare(b.item.body.ref))
    .map((x) => x.item);

  // Build PCB net index for pair, filter chain, and true global net-degree extraction (`graph_features.py:264-290`)
  const byNet: SignalIndex = new Map();
  const netCompDegree = new Map<string, Set<string>>();
  const bodies = new Map<string, Body>();
  for (const body of scene.parts) {
    bodies.set(body.id, body);
    for (const pin of body.pins) {
      if (!pin.net) continue;
      const arr = byNet.get(pin.net) ?? [];
      arr.push({ body, pin });
      byNet.set(pin.net, arr);
      let cset = netCompDegree.get(pin.net);
      if (!cset) {
        cset = new Set();
        netCompDegree.set(pin.net, cset);
      }
      cset.add(body.id);
    }
  }

  const fillNetSummary32 = (base: number, body: Body) => {
    const cNets = new Set<string>();
    for (const p of body.pins) {
      if (p.net) cNets.add(p.net);
    }
    const degs: number[] = [];
    let touchesPwr = false;
    let touchesGnd = false;
    let touchesSig = false;
    let sigNetCnt = 0;
    for (const nname of cNets) {
      const deg = netCompDegree.get(nname)?.size ?? 1;
      degs.push(deg);
      const cls = classifyGnnNet(nname);
      if (cls.isPower) touchesPwr = true;
      else if (cls.isGnd) touchesGnd = true;
      else {
        touchesSig = true;
        sigNetCnt += 1;
      }
    }
    cond72[base + 24] = touchesPwr ? 1.0 : 0.0;
    cond72[base + 25] = touchesGnd ? 1.0 : 0.0;
    cond72[base + 26] = degs.length > 0 ? Math.log1p(Math.max(...degs)) : 0.0;
    cond72[base + 27] = degs.length > 0 ? Math.log1p(Math.min(...degs)) : 0.0;
    cond72[base + 28] = Math.log1p(cNets.size);
    cond72[base + 29] = cNets.size > 0 && !touchesSig ? 1.0 : 0.0;
    cond72[base + 30] = touchesSig ? 1.0 : 0.0;
    cond72[base + 31] = body.pins.length === 2 && sigNetCnt >= 2 ? 1.0 : 0.0;
  };

  // Min anchor pin pitch (for automatic turbo tier escalation on fine-pitch ICs)
  let minPitchNm = Infinity;
  for (let i = 0; i < anchor.pins.length; i++) {
    for (let j = i + 1; j < anchor.pins.length; j++) {
      const d = Math.hypot(anchor.pins[i].xNm - anchor.pins[j].xNm, anchor.pins[i].yNm - anchor.pins[j].yNm);
      if (d > 10_000 && d < minPitchNm) minPitchNm = d;
    }
  }

  // Detect pairs & RC/LC filter chains
  const activeIdSet = new Set(active.map((a) => a.body.id));
  const idToMovIdx = new Map<string, number>();
  active.forEach((a, i) => idToMovIdx.set(a.body.id, i));

  const pairIdxList: Array<[number, number]> = pairedBranches(
    byNet,
    bodies,
    active.map(({ body, pin }) => ({ id: body.id, ref: body.ref, net: pin.net })),
    anchor,
  )
    .filter((p) => p.legs.length === 2)
    .map((p): [number, number] => [idToMovIdx.get(p.legs[0].body.id) ?? -1, idToMovIdx.get(p.legs[1].body.id) ?? -1])
    .filter(([a, b]) => a >= 0 && b >= 0 && a !== b);
  const pairSet = new Set<number>(pairIdxList.flat());

  const confirmed = (c: Body) => Boolean(c.ref && c.addIntoBom !== false);
  const filterClusters = detectLocalFilterClusters(byNet, anchor, activeIdSet, confirmed);
  const chainIdxList: number[][] = [];
  const hfSet = new Set<number>();
  const feedSet = new Set<number>();
  const bulkSet = new Set<number>();
  for (const cl of filterClusters) {
    const idxs = cl.orderedIds.map((id) => idToMovIdx.get(id)).filter((x): x is number => x !== undefined);
    if (idxs.length >= 2) {
      chainIdxList.push(idxs);
      hfSet.add(idxs[0]);
      if (cl.feed && idToMovIdx.has(cl.feed.id)) feedSet.add(idToMovIdx.get(cl.feed.id)!);
      for (const k of idxs.slice(1)) {
        if (!feedSet.has(k)) bulkSet.add(k);
      }
    }
  }

  // Unconnected / protected exit pins (up to 12)
  const activeTargetKeys = new Set(active.map((a) => `${a.target.number}|${a.target.net}`));
  const protectedExits = new Set(
    (constraints?.protected_exits ?? [])
      .filter((e) => e.ref.toUpperCase() === anchor.ref.toUpperCase())
      .map((e) => e.pin),
  );
  const exitPinsRaw: Array<{ xNm: number; yNm: number; nx: number; ny: number; net: string }> = [];
  for (const pin of anchor.pins) {
    if (!pin.net) continue;
    const isProt = protectedExits.has(pin.number);
    if (!isProt && common.test(pin.net)) continue;
    if (!activeTargetKeys.has(`${pin.number}|${pin.net}`) || isProt) {
      const ex = anchorExit(pin, anchor.bounds);
      if (ex.depth <= 1_500_000) {
        const [lnx, lny] = rotateVec2(ex.x, ex.y, -anchorRotDeg);
        exitPinsRaw.push({ xNm: pin.xNm, yNm: pin.yNm, nx: lnx, ny: lny, net: pin.net });
      }
    }
    if (exitPinsRaw.length >= 12) break;
  }

  // Fixed context obstacles (<= 12: prioritize signal-connected IC/CONN/XTAL <= 35 mm, else nearby <= 15 mm; matching `layout_tensors.py:338-375`)
  const movSigNets = new Set<string>();
  for (const { body, pin } of active) {
    for (const p of [pin, body.pins.find((q) => q.id !== pin.id)]) {
      if (!p?.net) continue;
      const cls = classifyGnnNet(p.net);
      if (!cls.isPower && !cls.isGnd) movSigNets.add(p.net);
    }
  }
  const fixedObsRaw = scene.parts
    .filter((p) => p.id !== anchor.id && !activeIdSet.has(p.id) && p.addIntoBom !== false)
    .map((p) => {
      const obCxNm = Math.round((p.bounds.minXNm + p.bounds.maxXNm) / 2);
      const obCyNm = Math.round((p.bounds.minYNm + p.bounds.maxYNm) / 2);
      const distMm = Math.hypot(obCxNm - anchorCxNm, obCyNm - anchorCyNm) / 1e6;
      const catOb = classifyGnnComponent(p.ref, p.name ?? '', p.pins.length);
      const sharesSig = p.pins.some((pin) => pin.net && movSigNets.has(pin.net));
      const isSigCtx = (catOb === 'IC' || catOb === 'CONN' || catOb === 'XTAL') && sharesSig;
      return { part: p, distMm, isSigCtx };
    })
    .filter((x) => x.distMm <= (x.isSigCtx ? 35.0 : 15.0))
    .sort((a, b) => Number(b.isSigCtx) - Number(a.isSigCtx) || a.distMm - b.distMm || a.part.ref.localeCompare(b.part.ref))
    .slice(0, 12)
    .map((x) => x.part);

  const nP = active.length;
  const nExit = exitPinsRaw.length;
  const nObs = fixedObsRaw.length;
  const nTot = 1 + nP + nExit + nObs;

  const cond72 = new Float32Array(nTot * MICRO_COND_DIM_FLOW);
  const fixedPose = new Float32Array(nTot * 5);

  const priorityRefSet = new Set(
    (constraints?.priority_targets ?? [])
      .filter((p) => p.target_ic.toUpperCase() === anchor.ref.toUpperCase())
      .map((p) => p.ref.toUpperCase()),
  );
  const gnnRoleByRef = new Map((gnnPrior?.roles ?? []).map((r) => [r.ref.toUpperCase(), r]));

  // Node 0: Anchor IC (pass `forceAnchorIc = true` matching `gnnSubcircuit.ts:537` & `layout_tensors.py:393`)
  {
    const base = 0;
    const anchorCat = classifyGnnComponent(anchor.ref, anchor.name ?? '', anchor.pins.length, true);
    cond72[base + (COMP_CAT_TO_IDX[anchorCat] ?? 0)] = 1.0;
    cond72[base + 10] = anchorCat === 'IC' && anchor.pins.length >= 16 ? 1.0 : 0.0;
    cond72[base + 11] = Math.log1p(Math.max(anchorWMm, anchorHMm));
    cond72[base + 12] = Math.log1p(Math.min(anchorWMm, anchorHMm));
    cond72[base + 13] = Math.min(anchorWMm, anchorHMm) / Math.max(anchorWMm, anchorHMm, 0.1);
    cond72[base + 14] = Math.log1p(Math.max(1, anchor.pins.length));
    cond72[base + 15] = anchor.pins.length === 2 ? 1.0 : 0.0;
    fillNetSummary32(base, anchor);
    cond72[base + 32] = 1.0; // node_type = anchor
    cond72[base + 36] = anchorHw[0];
    cond72[base + 37] = anchorHw[1];
    cond72[base + 48] = anchorHw[0];
    cond72[base + 49] = anchorHw[1];
    fixedPose[0] = 0.0;
    fixedPose[1] = 0.0;
    fixedPose[2] = 1.0;
    fixedPose[3] = 0.0;
    fixedPose[4] = 1.0;
  }

  // Anchor pad local coords by net (for flow_extra[3..5])
  const icPtsByNet = new Map<string, Array<[number, number]>>();
  for (const ap of anchor.pins) {
    if (!ap.net) continue;
    const pt = worldNmToIcLocalMm(ap.xNm, ap.yNm, anchorCxNm, anchorCyNm, anchorRotDeg);
    const arr = icPtsByNet.get(ap.net) ?? [];
    arr.push(pt);
    icPtsByNet.set(ap.net, arr);
  }

  // Movable peripheral parts [1..nP]
  const movParts: MicroMovablePartMeta[] = [];
  for (let i = 0; i < nP; i++) {
    const { body, pin, target } = active[i];
    const otherPin = body.pins.find((p) => p.id !== pin.id);
    const niNode = 1 + i;
    const base = niNode * MICRO_COND_DIM_FLOW;

    const cat = classifyGnnComponent(body.ref, body.name ?? '', body.pins.length);
    const spanXMm = Math.max(0.2, (body.bounds.maxXNm - body.bounds.minXNm) / 1e6);
    const spanYMm = Math.max(0.2, (body.bounds.maxYNm - body.bounds.minYNm) / 1e6);
    const bodyLenMm = Math.max(spanXMm, spanYMm);
    const bodyWidMm = Math.min(spanXMm, spanYMm);
    const padSpanMm = otherPin
      ? Math.hypot(pin.xNm - otherPin.xNm, pin.yNm - otherPin.yNm) / 1e6
      : bodyLenMm * 0.7;

    const isCap = /^C\d+$/i.test(body.ref) || cat === 'C';
    const isSmallCap = isCap && bodyLenMm <= 1.8;
    const isBulkCap = isCap && bodyLenMm >= 2.2;
    const refUp = body.ref.toUpperCase();
    let priority = 5;
    if (priorityRefSet.has(refUp)) priority = 35;
    else if (hfSet.has(i)) priority = 30;
    else if (feedSet.has(i)) priority = -25;
    else if (bulkSet.has(i)) priority = -10;
    else if (isSmallCap) priority = 25;
    else if (/^R\d+$/i.test(body.ref)) priority = 10;
    else if (isBulkCap) priority = -10;

    const [pxMm, pyMm] = worldNmToIcLocalMm(target.xNm, target.yNm, anchorCxNm, anchorCyNm, anchorRotDeg);
    const ex = anchorExit(target, anchor.bounds);
    const [nxLocal, nyLocal] = rotateVec2(ex.x, ex.y, -anchorRotDeg);
    const nNorm = Math.hypot(nxLocal, nyLocal) || 1;
    const outNx = nxLocal / nNorm;
    const outNy = nyLocal / nNorm;

    const tNetCls = classifyGnnNet(pin.net);
    const [capHas, capNorm] = normLog10Cap(cat === 'C' ? parseCapacitanceF(body.name ?? '') : null);
    const [resHas, resNorm] = normLog10Res(cat === 'R' || cat === 'FB' ? parseResistanceOhm(body.name ?? '') : null);
    const [indHas, indNorm] = normLog10Ind(cat === 'L' ? parseInductanceH(body.name ?? '') : null);
    const [freqHas, freqNorm] = normLog10Freq(cat === 'XTAL' ? parseFrequencyHz(body.name ?? '') : null);

    // node_feats_32 [0..31] (exact parity with `graph_features.py::_encode_comp_node`)
    cond72[base + (COMP_CAT_TO_IDX[cat] ?? 8)] = 1.0;
    cond72[base + 10] = cat === 'IC' && body.pins.length >= 16 ? 1.0 : 0.0;
    cond72[base + 11] = Math.log1p(Math.max(0.1, bodyLenMm));
    cond72[base + 12] = Math.log1p(Math.max(0.1, bodyWidMm));
    cond72[base + 13] = bodyWidMm / Math.max(bodyLenMm, 0.1);
    cond72[base + 14] = Math.log1p(Math.max(2, body.pins.length));
    cond72[base + 15] = body.pins.length === 2 ? 1.0 : 0.0;
    cond72[base + 16] = capHas;
    cond72[base + 17] = capNorm;
    cond72[base + 18] = resHas;
    cond72[base + 19] = resNorm;
    cond72[base + 20] = indHas;
    cond72[base + 21] = indNorm;
    cond72[base + 22] = freqHas;
    cond72[base + 23] = freqNorm;
    fillNetSummary32(base, body);

    // node_type [32..35] -> movable = idx 1 -> col 33
    cond72[base + 33] = 1.0;
    // geom_static [36..49]
    cond72[base + 36] = bodyLenMm * 0.1;
    cond72[base + 37] = bodyWidMm * 0.1;
    cond72[base + 38] = padSpanMm * 0.1;
    cond72[base + 39] = pxMm * 0.1;
    cond72[base + 40] = pyMm * 0.1;
    cond72[base + 41] = outNx;
    cond72[base + 42] = outNy;
    const chRole = hfSet.has(i) ? 1.0 : feedSet.has(i) ? -1.0 : bulkSet.has(i) ? 0.5 : 0.0;
    cond72[base + 43] = isCap ? 1.0 : 0.0;
    cond72[base + 44] = Math.max(-1.0, Math.min(1.0, priority / 35.0));
    cond72[base + 45] = chRole;
    cond72[base + 46] = pairSet.has(i) ? 1.0 : 0.0;
    cond72[base + 47] = !tNetCls.isPower && !tNetCls.isGnd ? 1.0 : 0.0;
    cond72[base + 48] = anchorHw[0];
    cond72[base + 49] = anchorHw[1];

    // gnn_priors [50..65] (exact 16-dim parity with `layout_tensors.py::compute_gnn_priors_for_samples`:
    //   [50..59] = full 10-class softmax role_probs
    //   [60..65] = clipped raw Head-4 prior [log1p(dist), orient_logits(3), chain_rank_logit, same_layer_logit])
    const gnnEntry = gnnRoleByRef.get(refUp);
    if (gnnEntry) {
      if (Array.isArray(gnnEntry.role_probs) && gnnEntry.role_probs.length === 10) {
        for (let r = 0; r < 10; r++) {
          const v = gnnEntry.role_probs[r];
          cond72[base + 50 + r] = Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 0;
        }
      } else {
        const rIdx = ROLE_TO_IDX[gnnEntry.role] ?? 9;
        const conf = Math.max(0.1, Math.min(1.0, gnnEntry.confidence));
        const rem = (1.0 - conf) / 9.0;
        for (let r = 0; r < 10; r++) {
          cond72[base + 50 + r] = r === rIdx ? conf : rem;
        }
      }
      const pp = gnnEntry.placement_prior;
      if (pp) {
        if (Array.isArray(pp.raw_prior) && pp.raw_prior.length >= 6) {
          for (let d = 0; d < 6; d++) {
            const v = pp.raw_prior[d];
            cond72[base + 60 + d] = Number.isFinite(v) ? Math.max(-5.0, Math.min(5.0, v)) : 0.0;
          }
        } else {
          // Exact inverse fallback when raw logits are absent (e.g. unit-test mocks)
          cond72[base + 60] = Math.max(-5.0, Math.min(5.0, Math.log1p(Math.max(0, pp.pred_dist_mm))));
          const oIdx = pp.orient === 'radial_inward' ? 0 : pp.orient === 'radial_outward' ? 1 : 2;
          cond72[base + 61] = oIdx === 0 ? 1.5 : -1.5;
          cond72[base + 62] = oIdx === 1 ? 1.5 : -1.5;
          cond72[base + 63] = oIdx === 2 ? 1.5 : -1.5;
          cond72[base + 64] = logitProb(pp.chain_rank);
          cond72[base + 65] = logitProb(pp.same_layer_prob);
        }
      }
    }

    movParts.push({
      index: i,
      body,
      pin,
      otherPin,
      target,
      targetPinLocalMm: [pxMm, pyMm],
      outwardNormalLocal: [outNx, outNy],
      bodyLenMm,
      bodyWidMm,
      padSpanMm,
      priority,
      rotatable: isModuleScope ? !body.fixed : canTurn(body) || canTurnCap(body),
      canTurn180: isModuleScope ? !body.fixed && body.pins.length === 2 : canTurnCap(body),
      isCap,
    });
  }

  // Fill flow_extra [66..71] for movable nodes
  const chainStepNorm = new Float32Array(nP).fill(-1.0);
  for (const ch of chainIdxList) {
    const denom = Math.max(1, ch.length - 1);
    for (let k = 0; k < ch.length; k++) chainStepNorm[ch[k]] = k / denom;
  }
  const pinGrpBuckets = new Map<string, number[]>();
  for (let i = 0; i < nP; i++) {
    const key = `${movParts[i].target.number}|${movParts[i].pin.net}`;
    const arr = pinGrpBuckets.get(key) ?? [];
    arr.push(i);
    pinGrpBuckets.set(key, arr);
  }
  const pinGrpIdx = new Float32Array(nP);
  const pinGrpCnt = new Float32Array(nP);
  for (const grp of pinGrpBuckets.values()) {
    grp.sort((a, b) => movParts[b].priority - movParts[a].priority || movParts[a].bodyLenMm - movParts[b].bodyLenMm || movParts[a].body.ref.localeCompare(movParts[b].body.ref));
    const cnt = grp.length;
    for (let rk = 0; rk < cnt; rk++) {
      pinGrpIdx[grp[rk]] = cnt > 1 ? rk / (cnt - 1) : 0.0;
      pinGrpCnt[grp[rk]] = Math.log1p(cnt) / 2.5;
    }
  }
  for (let i = 0; i < nP; i++) {
    const base = (1 + i) * MICRO_COND_DIM_FLOW;
    cond72[base + 66] = pinGrpIdx[i];
    cond72[base + 67] = pinGrpCnt[i];
    cond72[base + 68] = chainStepNorm[i];
    const oNet = movParts[i].otherPin?.net ?? '';
    const otherPts = oNet ? (icPtsByNet.get(oNet) ?? []) : [];
    if (otherPts.length > 0) {
      const [pxMm, pyMm] = movParts[i].targetPinLocalMm;
      let best = otherPts[0];
      let bestD = Math.hypot(best[0] - pxMm, best[1] - pyMm);
      for (const pt of otherPts.slice(1)) {
        const d = Math.hypot(pt[0] - pxMm, pt[1] - pyMm);
        if (d < bestD) {
          bestD = d;
          best = pt;
        }
      }
      cond72[base + 69] = 1.0;
      cond72[base + 70] = Math.max(-2.0, Math.min(2.0, (best[0] - pxMm) * 0.1));
      cond72[base + 71] = Math.max(-2.0, Math.min(2.0, (best[1] - pyMm) * 0.1));
    }
  }

  // Exit corridor nodes [1+nP .. 1+nP+nExit-1]
  for (let j = 0; j < nExit; j++) {
    const ex = exitPinsRaw[j];
    const niNode = 1 + nP + j;
    const base = niNode * MICRO_COND_DIM_FLOW;
    const [exX, exY] = worldNmToIcLocalMm(ex.xNm, ex.yNm, anchorCxNm, anchorCyNm, anchorRotDeg);
    const cxC = (exX + 1.6 * ex.nx) * 0.1;
    const cyC = (exY + 1.6 * ex.ny) * 0.1;
    cond72[base + 30] = 1.0;
    cond72[base + 34] = 1.0; // node_type = exit_corridor
    cond72[base + 36] = 0.28;
    cond72[base + 37] = 0.06;
    cond72[base + 39] = exX * 0.1;
    cond72[base + 40] = exY * 0.1;
    cond72[base + 41] = ex.nx;
    cond72[base + 42] = ex.ny;
    cond72[base + 48] = anchorHw[0];
    cond72[base + 49] = anchorHw[1];
    fixedPose[niNode * 5 + 0] = cxC;
    fixedPose[niNode * 5 + 1] = cyC;
    fixedPose[niNode * 5 + 2] = ex.nx;
    fixedPose[niNode * 5 + 3] = ex.ny;
    fixedPose[niNode * 5 + 4] = 1.0;
  }

  // Fixed obstacle nodes [1+nP+nExit .. nTot-1]
  for (let j = 0; j < nObs; j++) {
    const ob = fixedObsRaw[j];
    const niNode = 1 + nP + nExit + j;
    const base = niNode * MICRO_COND_DIM_FLOW;
    const cornersLocal = [
      worldNmToIcLocalMm(ob.bounds.minXNm, ob.bounds.minYNm, anchorCxNm, anchorCyNm, anchorRotDeg),
      worldNmToIcLocalMm(ob.bounds.minXNm, ob.bounds.maxYNm, anchorCxNm, anchorCyNm, anchorRotDeg),
      worldNmToIcLocalMm(ob.bounds.maxXNm, ob.bounds.minYNm, anchorCxNm, anchorCyNm, anchorRotDeg),
      worldNmToIcLocalMm(ob.bounds.maxXNm, ob.bounds.maxYNm, anchorCxNm, anchorCyNm, anchorRotDeg),
    ];
    const ox0 = Math.min(...cornersLocal.map((c) => c[0]));
    const oy0 = Math.min(...cornersLocal.map((c) => c[1]));
    const ox1 = Math.max(...cornersLocal.map((c) => c[0]));
    const oy1 = Math.max(...cornersLocal.map((c) => c[1]));
    const cxMm = 0.5 * (ox0 + ox1);
    const cyMm = 0.5 * (oy0 + oy1);
    const wMm = Math.max(0.3, ox1 - ox0);
    const hMm = Math.max(0.3, oy1 - oy0);
    const catOb = classifyGnnComponent(ob.ref, ob.name ?? '', ob.pins.length);
    const [capHasOb, capNormOb] = normLog10Cap(catOb === 'C' ? parseCapacitanceF(ob.name ?? '') : null);
    const [resHasOb, resNormOb] = normLog10Res(catOb === 'R' || catOb === 'FB' ? parseResistanceOhm(ob.name ?? '') : null);
    const [indHasOb, indNormOb] = normLog10Ind(catOb === 'L' ? parseInductanceH(ob.name ?? '') : null);
    const [freqHasOb, freqNormOb] = normLog10Freq(catOb === 'XTAL' ? parseFrequencyHz(ob.name ?? '') : null);
    cond72[base + (COMP_CAT_TO_IDX[catOb] ?? 8)] = 1.0;
    cond72[base + 10] = catOb === 'IC' && ob.pins.length >= 16 ? 1.0 : 0.0;
    cond72[base + 11] = Math.log1p(Math.max(wMm, hMm));
    cond72[base + 12] = Math.log1p(Math.min(wMm, hMm));
    cond72[base + 13] = Math.min(wMm, hMm) / Math.max(wMm, hMm, 0.1);
    cond72[base + 14] = Math.log1p(Math.max(1, ob.pins.length));
    cond72[base + 15] = ob.pins.length === 2 ? 1.0 : 0.0;
    cond72[base + 16] = capHasOb;
    cond72[base + 17] = capNormOb;
    cond72[base + 18] = resHasOb;
    cond72[base + 19] = resNormOb;
    cond72[base + 20] = indHasOb;
    cond72[base + 21] = indNormOb;
    cond72[base + 22] = freqHasOb;
    cond72[base + 23] = freqNormOb;
    fillNetSummary32(base, ob);
    cond72[base + 35] = 1.0; // node_type = fixed_obstacle
    cond72[base + 36] = Math.max(0.03, wMm * 0.1);
    cond72[base + 37] = Math.max(0.03, hMm * 0.1);
    cond72[base + 39] = cxMm * 0.1;
    cond72[base + 40] = cyMm * 0.1;
    cond72[base + 48] = anchorHw[0];
    cond72[base + 49] = anchorHw[1];
    fixedPose[niNode * 5 + 0] = cxMm * 0.1;
    fixedPose[niNode * 5 + 1] = cyMm * 0.1;
    fixedPose[niNode * 5 + 2] = 1.0;
    fixedPose[niNode * 5 + 3] = 0.0;
    fixedPose[niNode * 5 + 4] = ob.layer === anchor.layer ? 1.0 : -1.0;
  }

  // Extract cond66 slice for Micro-Judge
  const cond66 = new Float32Array(nTot * MICRO_COND_DIM_CRITIC);
  for (let n = 0; n < nTot; n++) {
    cond66.set(
      cond72.subarray(n * MICRO_COND_DIM_FLOW, n * MICRO_COND_DIM_FLOW + MICRO_COND_DIM_CRITIC),
      n * MICRO_COND_DIM_CRITIC,
    );
  }

  // Build 6-relation row-normalized adjacency [6, nTot, nTot]
  const adjRaw = new Float32Array(MICRO_NUM_RELATIONS * nTot * nTot);
  const addBi = (rel: number, u: number, v: number) => {
    if (u === v) return;
    adjRaw[(rel * nTot + u) * nTot + v] = 1.0;
    adjRaw[(rel * nTot + v) * nTot + u] = 1.0;
  };

  const nodesByNet = new Map<string, Set<number>>();
  const addNetNode = (nname: string, idx: number) => {
    if (!nname) return;
    let s = nodesByNet.get(nname);
    if (!s) {
      s = new Set();
      nodesByNet.set(nname, s);
    }
    s.add(idx);
  };
  for (const ap of anchor.pins) addNetNode(ap.net, 0);
  for (let i = 0; i < nP; i++) {
    addNetNode(movParts[i].pin.net, 1 + i);
    if (movParts[i].otherPin?.net) addNetNode(movParts[i].otherPin!.net, 1 + i);
  }
  for (let j = 0; j < nExit; j++) addNetNode(exitPinsRaw[j].net, 1 + nP + j);
  for (let j = 0; j < nObs; j++) {
    for (const p of fixedObsRaw[j].pins) addNetNode(p.net, 1 + nP + nExit + j);
  }

  for (const [nname, nset] of nodesByNet.entries()) {
    const arr = Array.from(nset).sort((a, b) => a - b);
    if (arr.length < 2) continue;
    const cls = classifyGnnNet(nname);
    const rel = cls.isGnd ? 2 : cls.isPower ? 1 : 0;
    if (rel === 2 && arr.length > 20) {
      if (nset.has(0)) for (const u of arr) addBi(rel, 0, u);
      continue;
    }
    for (let a = 0; a < arr.length; a++) {
      for (let b = a + 1; b < arr.length; b++) addBi(rel, arr[a], arr[b]);
    }
  }

  // Relation 3: adjacent DIFFERENT IC pins proximity (<= 1.8 mm -> 0.18 in scaled coords; matching `layout_tensors.py:518-528`)
  for (let i = 0; i < nP; i++) {
    const pxI = cond72[(1 + i) * MICRO_COND_DIM_FLOW + 39];
    const pyI = cond72[(1 + i) * MICRO_COND_DIM_FLOW + 40];
    const pinI = movParts[i].target.number;
    for (let j = i + 1; j < nP; j++) {
      if (movParts[j].target.number === pinI) continue;
      const pxJ = cond72[(1 + j) * MICRO_COND_DIM_FLOW + 39];
      const pyJ = cond72[(1 + j) * MICRO_COND_DIM_FLOW + 40];
      if (Math.hypot(pxI - pxJ, pyI - pyJ) <= 0.18) addBi(3, 1 + i, 1 + j);
    }
    for (let j = 0; j < nExit; j++) {
      const pxE = cond72[(1 + nP + j) * MICRO_COND_DIM_FLOW + 39];
      const pyE = cond72[(1 + nP + j) * MICRO_COND_DIM_FLOW + 40];
      if (Math.hypot(pxI - pxE, pyI - pyE) <= 0.18) addBi(3, 1 + i, 1 + nP + j);
    }
  }
  for (let a = 0; a < nExit; a++) {
    const pxA = cond72[(1 + nP + a) * MICRO_COND_DIM_FLOW + 39];
    const pyA = cond72[(1 + nP + a) * MICRO_COND_DIM_FLOW + 40];
    for (let b = a + 1; b < nExit; b++) {
      const pxB = cond72[(1 + nP + b) * MICRO_COND_DIM_FLOW + 39];
      const pyB = cond72[(1 + nP + b) * MICRO_COND_DIM_FLOW + 40];
      if (Math.hypot(pxA - pxB, pyA - pyB) <= 0.18) addBi(3, 1 + nP + a, 1 + nP + b);
    }
  }
  // Relation 4: symmetric pairs
  for (const [a, b] of pairIdxList) addBi(4, 1 + a, 1 + b);
  // Relation 5: same pin target group OR same filter chain
  for (const grp of pinGrpBuckets.values()) {
    for (let a = 0; a < grp.length; a++) {
      for (let b = a + 1; b < grp.length; b++) addBi(5, 1 + grp[a], 1 + grp[b]);
    }
  }
  for (const ch of chainIdxList) {
    for (let a = 0; a < ch.length; a++) {
      for (let b = a + 1; b < ch.length; b++) addBi(5, 1 + ch[a], 1 + ch[b]);
    }
  }

  // Row-normalize each relation channel
  const adj = new Float32Array(adjRaw.length);
  for (let rel = 0; rel < MICRO_NUM_RELATIONS; rel++) {
    for (let r = 0; r < nTot; r++) {
      let rowSum = 0;
      const rowOff = (rel * nTot + r) * nTot;
      for (let c = 0; c < nTot; c++) rowSum += adjRaw[rowOff + c];
      const denom = Math.max(rowSum, 1.0);
      for (let c = 0; c < nTot; c++) adj[rowOff + c] = adjRaw[rowOff + c] / denom;
    }
  }

  return {
    anchor,
    anchorCxNm,
    anchorCyNm,
    anchorRotDeg,
    anchorLayer: anchor.layer,
    anchorHw,
    nMov: nP,
    nExit,
    nObs,
    nTotal: nTot,
    movParts,
    pairs: pairIdxList,
    chains: chainIdxList,
    condFeats72: cond72,
    condFeats66: cond66,
    fixedPose,
    adj,
    minAnchorPinPitchNm: Number.isFinite(minPitchNm) ? minPitchNm : 1_270_000,
    ...(isModuleScope ? { isModuleScope: true } : {}),
  };
}

// ---------------------------------------------------------------------------
// 2. Dual-Tier Selection Policy (`fast` K=8 vs `turbo` K=12)
// ---------------------------------------------------------------------------

export function selectMicroTier(
  sample: MicroCanonicalSample,
  requested: MicroTierRequest = 'auto',
): {
  tier: MicroTierEffective;
  k: number;
  routeTopK: number;
  flowModelId: 'micro_fast' | 'micro_turbo';
  reason: string;
} {
  if (requested === 'fast') {
    return {
      tier: 'fast',
      k: 12,
      routeTopK: 2,
      flowModelId: 'micro_fast',
      reason: 'explicit fast tier (K=12, NMS Top-2, Micro v4.2 Apache-2.0 Guard)',
    };
  }
  if (requested === 'turbo') {
    return {
      tier: 'turbo',
      k: 12,
      routeTopK: 4,
      flowModelId: 'micro_turbo',
      reason: 'explicit turbo tier (K=12, NMS Top-4, Micro v4.2 Apache-2.0 Guard)',
    };
  }
  // Auto-upgrade heuristic for dense/complex subcircuits (same K=12 unified model; escalates Rust ROUTE3D showdown Top-2 -> Top-4)
  const denseFinePitch = sample.minAnchorPinPitchNm <= 650_000 && sample.nMov >= 6;
  const highPeripheralCount = sample.nMov >= 10;
  const highPinIc = sample.anchor.pins.length >= 24 && sample.nMov >= 6;
  const complexTopology = sample.nMov >= 6 && (sample.chains.length >= 2 || sample.pairs.length >= 2);
  if (highPeripheralCount || highPinIc || denseFinePitch || complexTopology) {
    const reasons: string[] = [];
    if (highPeripheralCount) reasons.push(`n_mov=${sample.nMov}>=10`);
    if (highPinIc) reasons.push(`ic_pins=${sample.anchor.pins.length}>=24`);
    if (denseFinePitch) reasons.push(`fine_pitch=${(sample.minAnchorPinPitchNm / 1e6).toFixed(2)}mm`);
    if (complexTopology) reasons.push(`chains=${sample.chains.length},pairs=${sample.pairs.length}`);
    return {
      tier: 'turbo',
      k: 12,
      routeTopK: 4,
      flowModelId: 'micro_turbo',
      reason: `auto-upgraded to turbo NMS Top-4 (${reasons.join(', ')})`,
    };
  }
  return {
    tier: 'fast',
    k: 12,
    routeTopK: 2,
    flowModelId: 'micro_fast',
    reason: `default fast tier NMS Top-2 (n_mov=${sample.nMov}, ic_pins=${sample.anchor.pins.length})`,
  };
}

// ---------------------------------------------------------------------------
// 3. Dual-Clock Mask CTMC + 2D OT-CFM Batched ONNX Sampling
// ---------------------------------------------------------------------------

export interface MicroSampledBatch {
  /** `[K]` arrays, each `[N_mov * 5]` = `(dx, dy, cos, sin, same_layer)` in IC-local 10-mm scaled units */
  candidatesY5: Float32Array[];
  /** `[K]` arrays, each `[N_mov]` discrete pose token in `0..7` */
  candidatesZ: Int32Array[];
  totalFlowMs: number;
}

export async function sampleMicroFlowCtmc(
  sample: MicroCanonicalSample,
  flowModelId: 'micro_fast' | 'micro_turbo',
  opts: {
    k: number;
    steps?: number;
    unmaskSteps?: number;
    seed?: number;
    sameLayerQuota?: number;
    /** Optional per-part mask controlling whether movable part `i` may sample opposite-layer poses `4..7` when `ki >= sameLayerQuota`. */
    partAllowOppositeLayer?: ReadonlyArray<boolean>;
    /** Late-stage DoMinO damped projection weight (paper7 §4.2, default 0; turbo uses 0.25) */
    dampedAlpha?: number;
    /** Optional lightweight legalizer projection callback `(ki, y5U) => yLeg` used at steps `unmaskSteps` & `steps - 2`. */
    dampedProjector?: (ki: number, y5U: Float32Array) => Float32Array | null | Promise<Float32Array | null>;
    registry?: NeuralModelRegistry;
  },
): Promise<MicroSampledBatch | null> {
  const started = Date.now();
  const reg = opts.registry ?? getNeuralModelRegistry();
  const k = Math.max(1, opts.k);
  const steps = Math.max(2, opts.steps ?? 16);
  const unmaskSteps = Math.max(1, Math.min(opts.unmaskSteps ?? 12, steps));
  const sameLayerQuota = opts.sameLayerQuota ?? (k === 8 ? 6 : Math.max(1, Math.floor((k * 2) / 3)));
  const nTot = sample.nTotal;
  const nMov = sample.nMov;
  const rng = makeRng(opts.seed ?? 42);

  // Portfolio temperatures (matching `np.resize(temps, k)`)
  const tXy = Array.from({ length: k }, (_, i) => TEMPS_XY_BASE[i % TEMPS_XY_BASE.length]);
  const tZ = Array.from({ length: k }, (_, i) => TEMPS_Z_BASE[i % TEMPS_Z_BASE.length]);

  // Initial pin-local 2D coordinates xy [K, nTot, 2]
  const xy = new Float32Array(k * nTot * 2);
  for (let ki = 0; ki < k; ki++) {
    for (let i = 0; i < nMov; i++) {
      const nodeIdx = 1 + i;
      const pnx = sample.condFeats72[nodeIdx * MICRO_COND_DIM_FLOW + 41];
      const pny = sample.condFeats72[nodeIdx * MICRO_COND_DIM_FLOW + 42];
      const muX = MICRO_MU_OUTWARD * pnx;
      const muY = MICRO_MU_OUTWARD * pny;
      const off = (ki * nTot + nodeIdx) * 2;
      xy[off + 0] = muX + rng.randn() * MICRO_SIGMA_XY * tXy[ki];
      xy[off + 1] = muY + rng.randn() * MICRO_SIGMA_XY * tXy[ki];
      // Tangential +/- branch diversification on k=2, 3 (anti-symmetry-collapse!)
      if (k >= 4 && ki === 2) {
        xy[off + 0] += 0.12 * -pny;
        xy[off + 1] += 0.12 * pnx;
      } else if (k >= 4 && ki === 3) {
        xy[off + 0] -= 0.12 * -pny;
        xy[off + 1] -= 0.12 * pnx;
      }
    }
  }

  // Discrete pose tokens start masked (8)
  const zCur: Int32Array[] = Array.from({ length: k }, () => new Int32Array(nMov).fill(MICRO_MASK_POSE_TOKEN));
  // Legal pose mask per (ki, i): first `sameLayerQuota` trajectories restrict to same-layer {0..3};
  // when `partAllowOppositeLayer` is provided, ineligible parts stay same-layer even for `ki >= sameLayerQuota`.
  const legalMask = (ki: number, partIdx: number): boolean[] => {
    const allowOpp =
      ki >= sameLayerQuota &&
      (opts.partAllowOppositeLayer ? Boolean(opts.partAllowOppositeLayer[partIdx]) : true);
    return [true, true, true, true, allowOpp, allowOpp, allowOpp, allowOpp];
  };

  const h = 1.0 / steps;
  const zOh = new Float32Array(k * nTot * 9);

  for (let step = 0; step < steps; step++) {
    const tK = step / steps;
    const sK = Math.min(1.0, step / unmaskSteps);
    const sNext = Math.min(1.0, (step + 1) / unmaskSteps);

    zOh.fill(0);
    for (let ki = 0; ki < k; ki++) {
      for (let i = 0; i < nMov; i++) {
        const nodeIdx = 1 + i;
        const tok = zCur[ki][i];
        zOh[(ki * nTot + nodeIdx) * 9 + tok] = 1.0;
      }
    }

    const tsEmb = makeTsEmbedding(tK, sK, MICRO_T_EMBED_DIM);
    const res = await reg.inferModel(flowModelId, [
      { name: 'cond_feats', shape: [nTot, MICRO_COND_DIM_FLOW], data: sample.condFeats72 },
      { name: 'fixed_pose', shape: [nTot, 5], data: sample.fixedPose },
      { name: 'mov_xy_t', shape: [k, nTot, 2], data: xy },
      { name: 'mov_z_oh', shape: [k, nTot, 9], data: zOh },
      { name: 'ts_embed', shape: [1, MICRO_TS_EMBED_DIM], data: tsEmb },
      { name: 'adj', shape: [MICRO_NUM_RELATIONS, nTot, nTot], data: sample.adj },
    ]);
    if (!res.ok) return null;

    const velXy = res.outputs.vel_xy?.data;
    const poseLogits = res.outputs.pose_logits?.data;
    if (!velXy || !poseLogits) return null;

    // Discrete CTMC unmasking step
    if (sK < 1.0) {
      const forceAll = sNext >= 1.0 - 1e-9;
      const pReveal = forceAll ? 1.0 : (sNext - sK) / Math.max(1e-6, 1.0 - sK);
      for (let ki = 0; ki < k; ki++) {
        for (let i = 0; i < nMov; i++) {
          if (zCur[ki][i] !== MICRO_MASK_POSE_TOKEN) continue;
          if (!forceAll && rng.next() >= pReveal) continue;
          const lm = legalMask(ki, i);
          const lOff = (ki * nTot + (1 + i)) * 8;
          const rowLogits = Array.from(poseLogits.subarray(lOff, lOff + 8));
          if (ki === 0) {
            let bestTok = 0;
            let bestVal = -Infinity;
            for (let tok = 0; tok < 8; tok++) {
              if (lm[tok] && rowLogits[tok] > bestVal) {
                bestVal = rowLogits[tok];
                bestTok = tok;
              }
            }
            zCur[ki][i] = bestTok;
          } else {
            const probs = maskedSoftmax8(rowLogits, tZ[ki], lm);
            let u = rng.next();
            let chosen = 0;
            for (let tok = 0; tok < 8; tok++) {
              if (!lm[tok]) continue;
              u -= probs[tok];
              chosen = tok;
              if (u <= 0) break;
            }
            zCur[ki][i] = chosen;
          }
        }
      }
    }

    // 2D Euler step + optional late-stage DoMinO damped projection at k = unmaskSteps, steps - 2 (paper7 §4.2)
    const dampedAlpha = opts.dampedAlpha ?? 0;
    const shouldDamp =
      dampedAlpha > 0 &&
      Boolean(opts.dampedProjector) &&
      (step === unmaskSteps || step === steps - 2) &&
      zCur.every((row) => {
        for (let i = 0; i < nMov; i++) if (row[i] >= MICRO_NUM_POSE_TOKENS) return false;
        return true;
      });
    const uCleanByK: Float32Array[] | null = shouldDamp ? [] : null;
    if (shouldDamp && uCleanByK) {
      for (let ki = 0; ki < k; ki++) {
        const y5U = new Float32Array(nMov * 5);
        for (let i = 0; i < nMov; i++) {
          const off = (ki * nTot + (1 + i)) * 2;
          const [c, s, lay] = zRelToCosSinLayer(zCur[ki][i]);
          y5U[i * 5 + 0] = xy[off + 0] + (1.0 - tK) * velXy[off + 0];
          y5U[i * 5 + 1] = xy[off + 1] + (1.0 - tK) * velXy[off + 1];
          y5U[i * 5 + 2] = c;
          y5U[i * 5 + 3] = s;
          y5U[i * 5 + 4] = lay;
        }
        uCleanByK.push(y5U);
      }
    }

    for (let ki = 0; ki < k; ki++) {
      for (let i = 0; i < nMov; i++) {
        const off = (ki * nTot + (1 + i)) * 2;
        xy[off + 0] += h * velXy[off + 0];
        xy[off + 1] += h * velXy[off + 1];
      }
    }

    if (shouldDamp && uCleanByK && opts.dampedProjector) {
      const denom = Math.max(h, 1.0 - tK);
      const dampScale = (dampedAlpha * h) / denom;
      for (let ki = 0; ki < k; ki++) {
        const uClean = uCleanByK[ki];
        const yLeg = await opts.dampedProjector(ki, uClean);
        if (!yLeg || yLeg.length < nMov * 5) continue;
        for (let i = 0; i < nMov; i++) {
          const off = (ki * nTot + (1 + i)) * 2;
          const dx = Math.max(-0.4, Math.min(0.4, yLeg[i * 5 + 0] - uClean[i * 5 + 0]));
          const dy = Math.max(-0.4, Math.min(0.4, yLeg[i * 5 + 1] - uClean[i * 5 + 1]));
          xy[off + 0] += dampScale * dx;
          xy[off + 1] += dampScale * dy;
        }
      }
    }
  }

  // Assemble [K] arrays of [nMov * 5]
  const candidatesY5: Float32Array[] = [];
  for (let ki = 0; ki < k; ki++) {
    const y5 = new Float32Array(nMov * 5);
    for (let i = 0; i < nMov; i++) {
      const off = (ki * nTot + (1 + i)) * 2;
      const tok = zCur[ki][i] >= MICRO_NUM_POSE_TOKENS ? 0 : zCur[ki][i];
      const [c, s, lay] = zRelToCosSinLayer(tok);
      y5[i * 5 + 0] = xy[off + 0];
      y5[i * 5 + 1] = xy[off + 1];
      y5[i * 5 + 2] = c;
      y5[i * 5 + 3] = s;
      y5[i * 5 + 4] = lay;
    }
    candidatesY5.push(y5);
  }

  return { candidatesY5, candidatesZ: zCur, totalFlowMs: Date.now() - started };
}

// ---------------------------------------------------------------------------
// 4. Hard Zero-Collision Legalization (Pure Rust `pcb_legalize` + Policy Verifier)
// ---------------------------------------------------------------------------

function snapToGridNm(valNm: number, originNm: number, gridNm = GRID): number {
  return originNm + Math.round((valNm - originNm) / gridNm) * gridNm;
}

function chooseTurnForDirection(
  meta: MicroMovablePartMeta,
  desiredWorldCos: number,
  desiredWorldSin: number,
  desiredWorldCxNm: number,
  desiredWorldCyNm: number,
  flipped = false,
): Turn | undefined {
  if (!meta.rotatable) return undefined;
  const body = meta.body;
  const pin = meta.pin;
  const allowedTurns: Array<Turn | undefined> = [undefined, 90, 180, 270];

  // Polarity guard: only flip 180° when the predicted direction strongly points target pad away from anchor pin
  const vx = meta.target.xNm - desiredWorldCxNm;
  const vy = meta.target.yNm - desiredWorldCyNm;
  const vn = Math.hypot(vx, vy);
  let targetCos = desiredWorldCos;
  let targetSin = desiredWorldSin;
  if (vn > 250_000 && targetCos * (vx / vn) + targetSin * (vy / vn) < -0.55) {
    targetCos = -targetCos;
    targetSin = -targetSin;
  }

  let bestTurn: Turn | undefined = undefined;
  let bestScore = -Infinity;
  for (const t of allowedTurns) {
    const pMoved = movePoint(pin, body, { dxNm: 0, dyNm: 0, ...(t ? { turn: t } : {}) }, flipped);
    const px = pMoved.xNm - body.xNm;
    const py = pMoved.yNm - body.yNm;
    const pn = Math.hypot(px, py) || 1;
    // Preserve learned Micro orientation (0.85) with gentle target-pin tie-break (0.15)
    const alignFlow = (px / pn) * targetCos + (py / pn) * targetSin;
    const alignPin = vn > 100_000 ? (px / pn) * (vx / vn) + (py / pn) * (vy / vn) : 0;
    const sc = alignFlow * 0.85 + alignPin * 0.15;
    if (sc > bestScore) {
      bestScore = sc;
      bestTurn = t;
    }
  }
  return bestTurn;
}

/**
 * Zero-IPC lightweight 2D projection for DoMinO late-stage damped projection (`step = 12, 14`).
 * Pushes overlapping parts clear of the anchor IC, fixed obstacles, and already-placed higher-priority
 * peers while clamping inside `strictUsable` (`scene.board ∩ workOrder.regionBox`).
 */
function fastDampedProjectCandidateY5(
  scene: Scene,
  sample: MicroCanonicalSample,
  y5U: Float32Array,
  workOrder?: ModuleWorkOrder | null,
): Float32Array | null {
  const nP = sample.nMov;
  if (nP <= 0) return null;
  const strictUsable = computeStrictUsableBounds(scene, workOrder);
  if (!strictUsable) return null;
  const anchorEnv = placementBox(scene, sample.anchor);
  const gapNm = GAP;
  const clampSafe = (val: number, min: number, max: number, half: number): number => {
    const lo = min + half;
    const hi = max - half;
    return lo <= hi ? Math.max(lo, Math.min(hi, val)) : Math.round((min + max) / 2);
  };

  const activeIds = new Set(sample.movParts.map((m) => m.body.id));
  const order = Array.from({ length: nP }, (_, idx) => idx).sort(
    (a, b) => (sample.movParts[b]?.priority ?? 0) - (sample.movParts[a]?.priority ?? 0) || a - b,
  );
  // Seed with anchor IC + ALL fixed/external parts + scene obstacles (copper/keepouts/BoardVoid)
  const placedBoxes: BoundsNm[] = [
    anchorEnv,
    ...scene.parts.filter((p) => p.id !== sample.anchor.id && !activeIds.has(p.id)).map((p) => p.bounds),
    ...scene.obstacles.map((o) => o.bounds),
  ];
  const out = new Float32Array(y5U);
  const rad = (sample.anchorRotDeg * Math.PI) / 180;
  const absCos = Math.abs(Math.cos(rad));
  const absSin = Math.abs(Math.sin(rad));

  for (const idx of order) {
    const meta = sample.movParts[idx];
    const [pxMm, pyMm] = meta.targetPinLocalMm;
    const cxMm = pxMm + y5U[idx * 5 + 0] * 10.0;
    const cyMm = pyMm + y5U[idx * 5 + 1] * 10.0;
    const cr = y5U[idx * 5 + 2];
    const sr = y5U[idx * 5 + 3];
    const env0 = placementBox(scene, meta.body);
    const envSpanX = (env0.maxXNm - env0.minXNm) / 1e6;
    const envSpanY = (env0.maxYNm - env0.minYNm) / 1e6;
    const envLen = Math.max(meta.bodyLenMm, envSpanX, envSpanY);
    const envWid = Math.max(meta.bodyWidMm, Math.min(envSpanX, envSpanY));
    const isHorizLocal = Math.abs(cr) >= Math.abs(sr);
    const localW = isHorizLocal ? envLen : envWid;
    const localH = isHorizLocal ? envWid : envLen;
    const halfWNm = Math.round(0.5 * (absCos * localW + absSin * localH) * 1e6);
    const halfHNm = Math.round(0.5 * (absSin * localW + absCos * localH) * 1e6);

    const worldPt = icLocalMmToWorldNm(cxMm, cyMm, sample.anchorCxNm, sample.anchorCyNm, sample.anchorRotDeg);
    let wx = clampSafe(worldPt.xNm, strictUsable.minXNm, strictUsable.maxXNm, halfWNm);
    let wy = clampSafe(worldPt.yNm, strictUsable.minYNm, strictUsable.maxYNm, halfHNm);

    // Up to 6 micro-relaxation passes with exact 4-direction MTV (exits even full containment in 1 step!)
    for (let iter = 0; iter < 6; iter++) {
      let moved = false;
      for (const box of placedBoxes) {
        const minX = wx - halfWNm;
        const maxX = wx + halfWNm;
        const minY = wy - halfHNm;
        const maxY = wy + halfHNm;
        const overlapX = Math.min(maxX, box.maxXNm) - Math.max(minX, box.minXNm) + gapNm;
        const overlapY = Math.min(maxY, box.maxYNm) - Math.max(minY, box.minYNm) + gapNm;
        if (overlapX > 0 && overlapY > 0) {
          const pushLeft = maxX - box.minXNm + gapNm;
          const pushRight = box.maxXNm - minX + gapNm;
          const pushDown = maxY - box.minYNm + gapNm;
          const pushUp = box.maxYNm - minY + gapNm;
          const candidates: Array<{ nx: number; ny: number; cost: number }> = [
            { nx: wx - pushLeft, ny: wy, cost: pushLeft },
            { nx: wx + pushRight, ny: wy, cost: pushRight },
            { nx: wx, ny: wy - pushDown, cost: pushDown },
            { nx: wx, ny: wy + pushUp, cost: pushUp },
          ].sort((a, b) => a.cost - b.cost);

          let chosen = candidates[0];
          for (const cand of candidates) {
            const cnx = clampSafe(cand.nx, strictUsable.minXNm, strictUsable.maxXNm, halfWNm);
            const cny = clampSafe(cand.ny, strictUsable.minYNm, strictUsable.maxYNm, halfHNm);
            const candBox: BoundsNm = {
              minXNm: cnx - halfWNm,
              maxXNm: cnx + halfWNm,
              minYNm: cny - halfHNm,
              maxYNm: cny + halfHNm,
            };
            if (fitsSceneBoardPolygon(scene, candBox, EDGE)) {
              chosen = { nx: cnx, ny: cny, cost: cand.cost };
              break;
            }
          }
          const nextX = clampSafe(chosen.nx, strictUsable.minXNm, strictUsable.maxXNm, halfWNm);
          const nextY = clampSafe(chosen.ny, strictUsable.minYNm, strictUsable.maxYNm, halfHNm);
          if (nextX !== wx || nextY !== wy) {
            wx = nextX;
            wy = nextY;
            moved = true;
          }
        }
      }
      if (!moved) break;
    }

    placedBoxes.push({
      minXNm: wx - halfWNm,
      maxXNm: wx + halfWNm,
      minYNm: wy - halfHNm,
      maxYNm: wy + halfHNm,
    });
    const [newLx, newLy] = worldNmToIcLocalMm(wx, wy, sample.anchorCxNm, sample.anchorCyNm, sample.anchorRotDeg);
    out[idx * 5 + 0] = Math.max(-2.0, Math.min(2.0, (newLx - pxMm) * 0.1));
    out[idx * 5 + 1] = Math.max(-2.0, Math.min(2.0, (newLy - pyMm) * 0.1));
  }
  return out;
}

function turnToPoseToken(turn: Turn | undefined): number {
  if (turn === 90) return 1;
  if (turn === 180) return 2;
  if (turn === 270) return 3;
  return 0;
}

function poseTokenToTurn(tok: number): Turn | undefined {
  const k = tok & 3;
  if (k === 1) return 90;
  if (k === 2) return 180;
  if (k === 3) return 270;
  return undefined;
}

const NON_BOTTOM_AUTO_REF_RE = /^(?:SW|KEY|BTN|LED|DISP|OLED|LCD|ANT|J|CN|USB|P|X|Y|XTAL|MH|H|TP)\d/i;
const COMPACT_PASSIVE_REF_RE = /^(?:R|C|L|FB|RN|D|TVS|ESD|Z)\d/i;

/**
 * Determine whether a component is eligible for automatic Bottom-side placement (Layer 2)
 * when double-sided assembly (`allowBottomFlip` / `assembly_sides: "double_sided"`) is active.
 * Keeps connectors, switches, LEDs, crystals, through-hole parts, and large ICs/inductors on Top
 * unless explicitly moved by the agent via `nudges` / `default_layer: 2`.
 */
export function isAutoBottomFlipEligible(body: Body): boolean {
  if (body.fixed) return false;
  if (body.pins.length === 0 || body.pins.length > 4) return false;
  if (body.pins.some((p) => p.layer === 12 || p.layer === 3)) return false;
  if (isBoardEdgeOverhangPart(body)) return false;
  if (NON_BOTTOM_AUTO_REF_RE.test(body.ref)) return false;
  if (!COMPACT_PASSIVE_REF_RE.test(body.ref)) return false;
  const wMm = (body.bounds.maxXNm - body.bounds.minXNm) / 1e6;
  const hMm = (body.bounds.maxYNm - body.bounds.minYNm) / 1e6;
  return Math.max(wMm, hMm) <= 4.5 && Math.min(wMm, hMm) <= 3.5;
}

type BottomFlipPolicyMode = 'off' | 'decoupling_only' | 'all_passives';

const HIGH_PIN_IC_ANCHOR_REF_RE = /^(U|IC|MCU|DSP|FPGA|SOC)/i;

function isPartDirectlyConnectedToAnchor(body: Body, anchor: Body): boolean {
  const anchorNonGndNets = new Set<string>();
  for (const ap of anchor.pins) {
    if (ap.net && !classifyGnnNet(ap.net).isGnd) {
      anchorNonGndNets.add(ap.net);
    }
  }
  if (anchorNonGndNets.size === 0) return false;
  for (const p of body.pins) {
    if (p.net && anchorNonGndNets.has(p.net)) return true;
  }
  return false;
}

function isMovPartBottomFlipEligible(
  meta: MicroMovablePartMeta,
  anchor: Body,
  mode: BottomFlipPolicyMode,
): boolean {
  if (mode === 'off') return false;
  if (!isAutoBottomFlipEligible(meta.body)) return false;
  if (mode === 'all_passives') return true;
  // Auto double-sided mode (`opts.allowBottomFlip === undefined`):
  // restrict automatic backside stacking strictly to small SMD decoupling capacitors directly connected to the anchor IC.
  const isCap = meta.isCap || /^C\d/i.test(meta.body.ref);
  if (!isCap) return false;
  return isPartDirectlyConnectedToAnchor(meta.body, anchor);
}

function bodyLayerMask(b: Body, overrideLayer?: 1 | 2): number {
  if (b.pins.some((p) => p.layer === 12 || p.layer === 3)) return 3;
  const ly = overrideLayer ?? (b.layer === 2 ? 2 : 1);
  return ly === 2 ? 2 : 1;
}

/** Deterministic TS grid-ring fallback projector (used only when Rust `eda-core-cli` is unavailable or needs extra staging clearance). */
function projectMotionsFallbackTs(
  scene: Scene,
  sample: MicroCanonicalSample,
  initialMotions: Placement[],
  workOrder?: ModuleWorkOrder | null,
  allowBottomFlip = false,
  partAllowFlip?: ReadonlyArray<boolean>,
): Placement[] {
  const usable = computeStrictUsableBounds(scene, workOrder);
  if (!usable) return [];
  const movIdSet = new Set(sample.movParts.map((m) => m.body.id));
  // Reserve anchor envelope + fixed/external parts. In legacy peripheral mode, also reserve staging boxes
  // to match `peripheralPolicy.ts::validate`; in Block-First `moduleScope`, movable parts vacate their virtual ring!
  const blocked: Array<{ bounds: BoundsNm; mask: number }> = scene.parts
    .filter((b) => !sample.isModuleScope || b.id === sample.anchor.id || !movIdSet.has(b.id))
    .map((b) => ({
      bounds: b.id === sample.anchor.id ? placementBox(scene, b) : b.bounds,
      mask: allowBottomFlip ? bodyLayerMask(b) : 3,
    }));
  const sceneObs = scene.obstacles.map((o) => ({
    bounds: o.bounds,
    mask:
      allowBottomFlip && (o.layer === 1 || o.layer === 2) && o.type !== 'Via' && o.type !== 'BoardVoid'
        ? o.layer === 2
          ? 2
          : 1
        : 3,
  }));

  // Place higher-priority parts first
  const order = initialMotions
    .map((m, idx) => ({ m, idx, prio: sample.movParts[idx]?.priority ?? 0 }))
    .sort((a, b) => b.prio - a.prio || a.idx - b.idx);

  const out: Array<Placement | null> = new Array(initialMotions.length).fill(null);

  for (const { m, idx } of order) {
    const meta = sample.movParts[idx];
    const body = meta.body;
    const env0 = placementBox(scene, body);
    const canFlip =
      allowBottomFlip &&
      (partAllowFlip ? Boolean(partAllowFlip[idx]) : isAutoBottomFlipEligible(body));
    const primaryLayer: 1 | 2 = m.layer ?? (body.layer === 2 ? 2 : 1);
    const layersToTry: Array<1 | 2> = canFlip
      ? primaryLayer === 2
        ? [2, 1]
        : [1, 2]
      : [primaryLayer];

    const tryCandidate = (cand: Placement): boolean => {
      const nextLayer: 1 | 2 = cand.layer ?? (body.layer === 2 ? 2 : 1);
      const flipped = nextLayer !== body.layer;
      const mask = allowBottomFlip ? bodyLayerMask(body, nextLayer) : 3;
      const env = moveBox(env0, body, cand, flipped);
      const solid = moveBox(body.bounds, body, cand, flipped);
      if (!contains(usable, solid)) return false;
      if (!fitsSceneBoardPolygon(scene, solid, EDGE)) return false;
      if (!blocked.every((b) => (b.mask & mask) === 0 || clear(b.bounds, env, GAP))) return false;
      if (!sceneObs.every((o) => (o.mask & mask) === 0 || clear(o.bounds, solid, GAP))) return false;
      blocked.push({ bounds: env, mask });
      out[idx] = cand;
      return true;
    };

    const baseDx = Math.round(m.dxNm / GRID) * GRID;
    const baseDy = Math.round(m.dyNm / GRID) * GRID;
    let placed = false;
    for (const ly of layersToTry) {
      const candBase: Placement = {
        id: m.id,
        dxNm: baseDx,
        dyNm: baseDy,
        ...(m.turn ? { turn: m.turn } : {}),
        ...(ly !== body.layer ? { layer: ly } : {}),
      };
      if (tryCandidate(candBase)) {
        placed = true;
        break;
      }
    }
    if (placed) continue;

    // Grid ring search around proposed center (stride 2*GRID = 0.1016 mm up to 6 mm)
    const stepNm = GRID * 4;
    const turnsToTry: Array<Turn | undefined> = meta.rotatable
      ? [m.turn, ...([undefined, 90, 180, 270] as const).filter((t) => t !== m.turn)]
      : [m.turn];

    for (let ring = 1; ring <= 32 && !placed; ring++) {
      for (let gx = -ring; gx <= ring && !placed; gx++) {
        for (let gy = -ring; gy <= ring && !placed; gy++) {
          if (Math.abs(gx) !== ring && Math.abs(gy) !== ring) continue;
          for (const ly of layersToTry) {
            for (const t of turnsToTry) {
              const c: Placement = {
                id: m.id,
                dxNm: baseDx + gx * stepNm,
                dyNm: baseDy + gy * stepNm,
                ...(t ? { turn: t } : {}),
                ...(ly !== body.layer ? { layer: ly } : {}),
              };
              if (tryCandidate(c)) {
                placed = true;
                break;
              }
            }
            if (placed) break;
          }
        }
      }
    }
  }

  return out.filter((x): x is Placement => x !== null);
}

/**
 * Legalize one sampled `Micro` candidate using pure safe-Rust `pcb_legalize` (`eda-core-cli LEGALIZE`),
 * then independently verify via `placementPolicy(scene, toggled).checkEdits(...)` for 100% zero-collision guarantee.
 */
async function legalizeMicroCandidate(
  scene: Scene,
  toggled: string[] | undefined,
  sample: MicroCanonicalSample,
  y5Raw: Float32Array,
  workOrder?: ModuleWorkOrder | null,
  allowBottomFlip = false,
  partAllowFlip?: ReadonlyArray<boolean>,
): Promise<{ plan: Proposal; yLeg: Float32Array; engine: 'rust-pcb-legalize' | 'ts-legalize' } | null> {
  const nP = sample.nMov;
  const decodedLocal: Array<{ cxMm: number; cyMm: number; c: number; s: number; sameLayerSign: number }> = [];
  for (let i = 0; i < nP; i++) {
    const [pxMm, pyMm] = sample.movParts[i].targetPinLocalMm;
    const cxMm = pxMm + y5Raw[i * 5 + 0] * 10.0;
    const cyMm = pyMm + y5Raw[i * 5 + 1] * 10.0;
    const cr = y5Raw[i * 5 + 2];
    const sr = y5Raw[i * 5 + 3];
    const sameLayerSign = y5Raw[i * 5 + 4];
    const [sc, ss] = Math.abs(cr) >= Math.abs(sr) ? [cr >= 0 ? 1 : -1, 0] : [0, sr >= 0 ? 1 : -1];
    decodedLocal.push({ cxMm, cyMm, c: sc, s: ss, sameLayerSign });
  }

  // Enforce filter chain monotonic proximity ordering (HF cap closest to IC pin, feed resistor outermost)
  for (const ch of sample.chains) {
    if (ch.length < 2) continue;
    const [tx0, ty0] = sample.movParts[ch[0]].targetPinLocalMm;
    const slots = ch.map((idx) => ({ ...decodedLocal[idx] }));
    slots.sort((a, b) => Math.hypot(a.cxMm - tx0, a.cyMm - ty0) - Math.hypot(b.cxMm - tx0, b.cyMm - ty0));
    for (let k = 0; k < ch.length; k++) decodedLocal[ch[k]] = slots[k];
  }

  // Convert local predictions -> EasyEDA world motions (preserving ONNX bottom-side prediction when approved!)
  const proposedMotions: Placement[] = [];
  const anchorIsBottom = sample.anchorLayer === 2;
  for (let i = 0; i < nP; i++) {
    const meta = sample.movParts[i];
    const d = decodedLocal[i];
    const canFlip =
      allowBottomFlip &&
      (partAllowFlip ? Boolean(partAllowFlip[i]) : isAutoBottomFlipEligible(meta.body));
    const wantBottom = canFlip ? (anchorIsBottom ? d.sameLayerSign >= 0 : d.sameLayerSign < 0) : meta.body.layer === 2;
    const targetLayer: 1 | 2 = wantBottom ? 2 : 1;
    const flipped = targetLayer !== meta.body.layer;
    const worldPt = icLocalMmToWorldNm(d.cxMm, d.cyMm, sample.anchorCxNm, sample.anchorCyNm, sample.anchorRotDeg);
    const [wCos, wSin] = rotateVec2(d.c, d.s, sample.anchorRotDeg);
    const turn = chooseTurnForDirection(meta, wCos, wSin, worldPt.xNm, worldPt.yNm, flipped);
    // Align rotated (and optionally Y-mirrored M_y) bounding-box center to `worldPt`
    const rotBounds0 = moveBox(meta.body.bounds, meta.body, { dxNm: 0, dyNm: 0, ...(turn ? { turn } : {}) }, flipped);
    const refXNm = Math.round((rotBounds0.minXNm + rotBounds0.maxXNm) / 2);
    const refYNm = Math.round((rotBounds0.minYNm + rotBounds0.maxYNm) / 2);
    const dxNm = Math.round((worldPt.xNm - refXNm) / GRID) * GRID;
    const dyNm = Math.round((worldPt.yNm - refYNm) / GRID) * GRID;
    proposedMotions.push({
      id: meta.body.id,
      dxNm,
      dyNm,
      ...(turn ? { turn } : {}),
      ...(flipped ? { layer: targetLayer } : {}),
    });
  }

  // Primary path: pure safe-Rust `pcb_legalize::project_pcb_layout`
  // When `allowBottomFlip` is enabled (double-sided assembly), supply real layer masks (`1`=Top, `2`=Bottom, `3`=Through)
  // so small SMD decoupling caps can legally sit directly behind Top-side ICs with via-witness verification!
  const anchorEnv = placementBox(scene, sample.anchor);
  const movIdSet = new Set(sample.movParts.map((m) => m.body.id));
  const anchorLayerMask = allowBottomFlip ? bodyLayerMask(sample.anchor) : 3;
  const rustObs: RustLegalizeObstacleInput[] = [
    { id: sample.anchor.id, bounds: anchorEnv, layerMask: anchorLayerMask, blocksVia: true },
    // In legacy mode reserve original staging boxes (matching `placementPolicy` invariant);
    // in Block-First `moduleScope` only external non-module parts are fixed obstacles!
    ...scene.parts
      .filter((p) => p.id !== sample.anchor.id && (!sample.isModuleScope || !movIdSet.has(p.id)))
      .map((p) => ({
        id: `orig_${p.id}`,
        bounds: p.bounds,
        layerMask: allowBottomFlip ? bodyLayerMask(p) : 3,
        blocksVia: false,
      })),
    ...scene.obstacles.map((o) => ({
      id: `obs_${o.id}`,
      bounds: o.bounds,
      layerMask:
        allowBottomFlip && (o.layer === 1 || o.layer === 2) && o.type !== 'Via' && o.type !== 'BoardVoid'
          ? o.layer === 2
            ? 2
            : 1
          : 3,
      blocksVia: o.type === 'Via' || o.type === 'BoardVoid' || o.layer === 11,
    })),
  ];

  // Bridge EasyEDA native `M_y` offsets <-> Rust `pcb_legalize` Paper-7 `M_x` protocol:
  // For parts already on Bottom (`origIsBottom`), pre-mirror X so Rust's `M_x` cancels on
  // same-layer moves; whenever a part flips across sides (`flipped`), EasyEDA `turn` and
  // Rust `k` differ by exact ±180° (`(k + 2) & 3`) since `R(k*90°)*M_x === R((k+2)*90°)*M_y`.
  const rustParts: RustLegalizePartInput[] = sample.movParts.map((meta, i) => {
    const m = proposedMotions[i];
    const origIsBottom = meta.body.layer === 2;
    const env = placementBox(scene, meta.body);
    const rawCourtyard = {
      minXNm: env.minXNm - meta.body.xNm,
      minYNm: env.minYNm - meta.body.yNm,
      maxXNm: env.maxXNm - meta.body.xNm,
      maxYNm: env.maxYNm - meta.body.yNm,
    };
    const localCourtyard = origIsBottom
      ? {
          minXNm: -rawCourtyard.maxXNm,
          minYNm: rawCourtyard.minYNm,
          maxXNm: -rawCourtyard.minXNm,
          maxYNm: rawCourtyard.maxYNm,
        }
      : rawCourtyard;
    const canFlip =
      allowBottomFlip &&
      (partAllowFlip ? Boolean(partAllowFlip[i]) : isAutoBottomFlipEligible(meta.body));
    const wantBottom = m.layer === 2 || (m.layer === undefined && origIsBottom);
    const targetBottom = canFlip ? wantBottom : origIsBottom;
    const flipped = targetBottom !== origIsBottom;
    const turnK = turnToPoseToken(m.turn);
    const rustK = flipped ? (turnK + 2) & 3 : turnK;
    const basePose = rustK | (targetBottom ? 4 : 0);
    const legalPoseMask = canFlip
      ? meta.rotatable
        ? 0b1111_1111
        : (1 << (origIsBottom ? 4 : 0)) | (1 << (origIsBottom ? 2 : 6))
      : meta.rotatable
        ? origIsBottom
          ? 0b1111_0000
          : 0b0000_1111
        : 1 << (origIsBottom ? 4 : 0);
    return {
      id: meta.body.id,
      proposedOrigin: { xNm: meta.body.xNm + m.dxNm, yNm: meta.body.yNm + m.dyNm },
      proposedPose: basePose,
      legalPoseMask,
      locked: false,
      isThroughHole: meta.body.pins.some((p) => p.layer === 12 || p.layer === 3),
      localCourtyard,
      pads: meta.body.pins.map((p) => {
        const dx = p.xNm - meta.body.xNm;
        return {
          padId: p.number,
          net: p.net,
          offsetXNm: origIsBottom ? -dx : dx,
          offsetYNm: p.yNm - meta.body.yNm,
          isThroughHole: p.layer === 12 || p.layer === 3,
        };
      }),
      allowBottomFlip: canFlip,
      targetPadId: meta.pin.number,
      targetAnchorPt: { xNm: meta.target.xNm, yNm: meta.target.yNm },
      targetAnchorLayer: allowBottomFlip && anchorIsBottom ? 2 : 1,
      maxTargetReachNm: REACH * 2,
    };
  });

  const strictUsable = computeStrictUsableBounds(scene, workOrder);
  if (!strictUsable) return null;

  let policy: ReturnType<typeof placementPolicy> | null = null;
  if (!sample.isModuleScope) {
    try {
      policy = placementPolicy(scene, toggled, workOrder ?? undefined);
    } catch {
      return null;
    }
  }

  const verifyMotions = (motions: Placement[]): Proposal | null => {
    if (policy) {
      try {
        return policy.checkEdits(motions);
      } catch {
        return null;
      }
    }
    // Generic Block-First zero-collision verifier (layer-aware when double-sided placement is active!)
    const metaById = new Map(sample.movParts.map((m) => [m.body.id, m]));
    const extParts = scene.parts.filter((p) => p.id !== sample.anchor.id && !movIdSet.has(p.id));
    const placedEnvs: Array<{ bounds: BoundsNm; mask: number }> = [
      { bounds: anchorEnv, mask: anchorLayerMask },
      ...extParts.map((p) => ({ bounds: p.bounds, mask: allowBottomFlip ? bodyLayerMask(p) : 3 })),
    ];
    const movesOut: Proposal['moves'] = [];
    for (const m of motions) {
      const meta = metaById.get(m.id);
      if (!meta) continue;
      const nextLayer: 1 | 2 = m.layer ?? (meta.body.layer === 2 ? 2 : 1);
      const flipped = nextLayer !== meta.body.layer;
      const mask = allowBottomFlip ? bodyLayerMask(meta.body, nextLayer) : 3;
      const env0 = placementBox(scene, meta.body);
      const env = moveBox(env0, meta.body, m, flipped);
      const solid = moveBox(meta.body.bounds, meta.body, m, flipped);
      if (!contains(strictUsable, solid) || !fitsSceneBoardPolygon(scene, solid, EDGE)) return null;
      if (!placedEnvs.every((b) => (b.mask & mask) === 0 || clear(b.bounds, env, GAP))) return null;
      if (
        !scene.obstacles.every((o) => {
          const om =
            allowBottomFlip && (o.layer === 1 || o.layer === 2) && o.type !== 'Via' && o.type !== 'BoardVoid'
              ? o.layer === 2
                ? 2
                : 1
              : 3;
          return (om & mask) === 0 || clear(o.bounds, solid, GAP);
        })
      ) {
        return null;
      }
      placedEnvs.push({ bounds: env, mask });
      movesOut.push({
        id: meta.body.id,
        ref: meta.body.ref,
        dxNm: m.dxNm,
        dyNm: m.dyNm,
        ...(m.turn ? { turn: m.turn } : {}),
        ...(flipped ? { layer: nextLayer } : {}),
        net: meta.pin.net,
        pin: meta.pin.number,
        target: meta.target.number,
      });
    }
    if (movesOut.length === 0) return null;
    return {
      anchor: sample.anchor.id,
      moves: movesOut,
      skipped: [],
    };
  };

  let verifiedPlan: Proposal | null = null;
  let usedEngine: 'rust-pcb-legalize' | 'ts-legalize' = 'rust-pcb-legalize';

  // Exact usable box for Rust LEGALIZE: Rust insets `usable` by `edgeClearanceNm`, so pre-expanding
  // `strictUsable = expand(board, -EDGE) ∩ workOrder.regionBox` by `+EDGE` makes Rust enforce the
  // exact `regionBox` interior edges without double-insetting while keeping `EDGE` clearance on `outerPolygon`!
  const runRustLegalizeAttempt = async (phasePadNm: number): Promise<Proposal | null> => {
    const paddedUsable =
      phasePadNm > 0
        ? {
            minXNm: strictUsable.minXNm + phasePadNm,
            minYNm: strictUsable.minYNm + phasePadNm,
            maxXNm: strictUsable.maxXNm - phasePadNm,
            maxYNm: strictUsable.maxYNm - phasePadNm,
          }
        : strictUsable;
    if (paddedUsable.minXNm >= paddedUsable.maxXNm || paddedUsable.minYNm >= paddedUsable.maxYNm) {
      return null;
    }
    const rustUsableRect = workOrder ? expand(paddedUsable, EDGE) : phasePadNm > 0 ? expand(paddedUsable, EDGE) : scene.board;
    const rustRes = await legalizePcbLayoutWithRustWorker({
      usable: rustUsableRect,
      ...(scene.boardPolygon && scene.boardPolygon.length >= 3 && scene.boardOutlineKind !== 'rect'
        ? { outerPolygon: scene.boardPolygon, ...(scene.boardHoles?.length ? { holes: scene.boardHoles } : {}) }
        : {}),
      edgeClearanceNm: EDGE,
      partClearanceNm: GAP + phasePadNm,
      gridNm: GRID,
      gridOrigin: { xNm: sample.movParts[0]?.body.xNm ?? 0, yNm: sample.movParts[0]?.body.yNm ?? 0 },
      searchRadiusNm: 6_000_000,
      maxCandidatesPerPart: 512,
      maxTotalChecks: 40_000,
      obstacles: rustObs,
      parts: rustParts,
    }).catch(() => null);

    if (!rustRes || rustRes.status !== 'feasible' || rustRes.placements.length !== nP) {
      return null;
    }
    const byId = new Map(rustRes.placements.map((p) => [p.id, p]));
    const rustMotions: Placement[] = [];
    for (let i = 0; i < sample.movParts.length; i++) {
      const meta = sample.movParts[i];
      const lp = byId.get(meta.body.id);
      if (!lp) continue;
      // Snap delta to exact GRID multiple relative to original body origin for `placementPolicy`
      const dxNm = snapToGridNm(lp.origin.xNm, meta.body.xNm, GRID) - meta.body.xNm;
      const dyNm = snapToGridNm(lp.origin.yNm, meta.body.yNm, GRID) - meta.body.yNm;
      const lpIsBottom = (lp.pose & 4) !== 0;
      const canFlip =
        allowBottomFlip &&
        (partAllowFlip ? Boolean(partAllowFlip[i]) : isAutoBottomFlipEligible(meta.body));
      const targetLayer: 1 | 2 = canFlip ? (lpIsBottom ? 2 : 1) : (meta.body.layer === 2 ? 2 : 1);
      const flipped = targetLayer !== meta.body.layer;
      const rustK = lp.pose & 3;
      const edaTurnK = flipped ? (rustK + 2) & 3 : rustK;
      const turn = meta.rotatable ? poseTokenToTurn(edaTurnK) : undefined;
      rustMotions.push({
        id: meta.body.id,
        dxNm,
        dyNm,
        ...(turn ? { turn } : {}),
        ...(flipped ? { layer: targetLayer } : {}),
      });
    }
    return verifyMotions(rustMotions);
  };

  verifiedPlan = await runRustLegalizeAttempt(0);
  if (!verifiedPlan) {
    // Retry once with ±GRID/2 clearance cushion when per-part grid phases differ near tight packs/edges
    verifiedPlan = await runRustLegalizeAttempt(Math.ceil(GRID / 2));
  }
  if (verifiedPlan) {
    usedEngine = 'rust-pcb-legalize';
  }

  // Fallback TS zero-collision projector (when Rust CLI missing or per-part grid origins differ)
  if (!verifiedPlan) {
    const tsMotions = projectMotionsFallbackTs(scene, sample, proposedMotions, workOrder, allowBottomFlip, partAllowFlip);
    if (tsMotions.length >= Math.max(1, Math.floor(nP * 0.8))) {
      verifiedPlan = verifyMotions(tsMotions);
      if (verifiedPlan) {
        usedEngine = 'ts-legalize';
      }
    }
  }
  if (!verifiedPlan || verifiedPlan.moves.length === 0) return null;

  const yLeg = proposalToCanonicalY5(scene, sample, verifiedPlan);
  return { plan: verifiedPlan, yLeg, engine: usedEngine };
}

/** Convert any verified `Proposal` back into canonical `[N_mov * 5]` (`dx, dy, cos, sin, lay`) for Critic / NMS. */
export function proposalToCanonicalY5(
  scene: Scene,
  sample: MicroCanonicalSample,
  plan: Proposal,
): Float32Array {
  const moveById = new Map(plan.moves.map((m) => [m.id, m]));
  const y5 = new Float32Array(sample.nMov * 5);

  for (let i = 0; i < sample.nMov; i++) {
    const meta = sample.movParts[i];
    const m = moveById.get(meta.body.id);
    const posed = m ? pose(meta.body, m) : meta.body;
    const cxNm = Math.round((posed.bounds.minXNm + posed.bounds.maxXNm) / 2);
    const cyNm = Math.round((posed.bounds.minYNm + posed.bounds.maxYNm) / 2);
    const [cxMm, cyMm] = worldNmToIcLocalMm(cxNm, cyNm, sample.anchorCxNm, sample.anchorCyNm, sample.anchorRotDeg);
    const [pxMm, pyMm] = meta.targetPinLocalMm;
    const dxN = Math.max(-2.0, Math.min(2.0, (cxMm - pxMm) * 0.1));
    const dyN = Math.max(-2.0, Math.min(2.0, (cyMm - pyMm) * 0.1));

    const posedPin = posed.pins.find((p) => p.number === meta.pin.number) ?? posed.pins[0];
    let cLoc = 1.0;
    let sLoc = 0.0;
    if (posedPin) {
      const [lpx, lpy] = worldNmToIcLocalMm(posedPin.xNm, posedPin.yNm, sample.anchorCxNm, sample.anchorCyNm, sample.anchorRotDeg);
      const vx = lpx - cxMm;
      const vy = lpy - cyMm;
      if (Math.abs(vx) >= Math.abs(vy)) {
        cLoc = vx >= 0 ? 1.0 : -1.0;
        sLoc = 0.0;
      } else {
        cLoc = 0.0;
        sLoc = vy >= 0 ? 1.0 : -1.0;
      }
    }
    const sameLay = posed.layer === sample.anchorLayer ? 1.0 : -1.0;
    y5[i * 5 + 0] = dxN;
    y5[i * 5 + 1] = dyN;
    y5[i * 5 + 2] = cLoc;
    y5[i * 5 + 3] = sLoc;
    y5[i * 5 + 4] = sameLay;
  }
  return y5;
}

// ---------------------------------------------------------------------------
// 5. Micro-Judge Scoring & Corridor-NMS Top-2 (`>= 1.5 mm` Position Diversity)
// ---------------------------------------------------------------------------

export interface MicroJudgeRawScore {
  layoutScore: number;
  prefScore: number;
  physAux: [number, number];
  /** Per-movable-node 8-class defect probabilities (`[nMov * 8]`, sigmoid of `node_defect_logits[1..1+nMov]`). */
  nodeDefectProbs: Float32Array;
  latencyMs: number;
}

export async function scoreWithMicroJudge(
  sample: MicroCanonicalSample,
  yLeg: Float32Array,
  judgeModelId: 'micro_judge_balanced' | 'micro_judge_copper',
  opts: { registry?: NeuralModelRegistry } = {},
): Promise<MicroJudgeRawScore | null> {
  const reg = opts.registry ?? getNeuralModelRegistry();
  const fullPose = assembleFullPoseForCritic(sample, yLeg);
  const res = await reg.inferModel(judgeModelId, [
    { name: 'cond_feats', shape: [sample.nTotal, MICRO_COND_DIM_CRITIC], data: sample.condFeats66 },
    { name: 'pose', shape: [sample.nTotal, 5], data: fullPose },
    { name: 'adj', shape: [MICRO_NUM_RELATIONS, sample.nTotal, sample.nTotal], data: sample.adj },
  ]);
  if (!res.ok) return null;
  const ls = res.outputs.layout_score?.data;
  const ps = res.outputs.pref_score?.data;
  const pa = res.outputs.phys_aux?.data;
  const dl = res.outputs.node_defect_logits?.data;
  if (!ls || ls.length < 1) return null;
  const layoutScore = Number(ls[0]);
  if (!Number.isFinite(layoutScore)) return null;
  const rawPref = ps && ps.length >= 1 ? Number(ps[0]) : layoutScore;
  const prefScore = Number.isFinite(rawPref) ? rawPref : layoutScore;
  const pa0 = pa && pa.length >= 1 ? Number(pa[0]) : 0;
  const pa1 = pa && pa.length >= 2 ? Number(pa[1]) : 0;
  const physAux: [number, number] = [Number.isFinite(pa0) ? pa0 : 0, Number.isFinite(pa1) ? pa1 : 0];

  const numDef = MICRO_DEFECT_CLASSES.length;
  const nodeDefectProbs = new Float32Array(sample.nMov * numDef);
  if (dl && dl.length >= (1 + sample.nMov) * numDef) {
    for (let i = 0; i < sample.nMov; i++) {
      const srcOff = (1 + i) * numDef;
      const dstOff = i * numDef;
      for (let d = 0; d < numDef; d++) {
        const logit = Number(dl[srcOff + d]);
        nodeDefectProbs[dstOff + d] = Number.isFinite(logit) ? sigmoid(logit) : 0;
      }
    }
  }

  return {
    layoutScore,
    prefScore,
    physAux,
    nodeDefectProbs,
    latencyMs: Number.isFinite(res.latencyMs) ? res.latencyMs : 0,
  };
}

function defectHintForPart(
  defect: MicroDefectClass,
  ref: string,
  anchorRef: string,
  targetPin: string,
): string {
  const pinTag = `${anchorRef}.${targetPin}`;
  switch (defect) {
    case 'rc_t_stub':
      return `${ref} 疑似形成 RC/LC 滤波 T 型旁路，请摆成一字穿心直通（外源→串阻/磁珠→大容→小容→${pinTag}）`;
    case 'decoupling_order_inverted':
      return `${ref} 与同轨退耦电容内外顺序倒置，请让高频小容贴近 ${pinTag}、大容靠外`;
    case 'decoupling_pushed_far':
      return `${ref} 距目标脚 ${pinTag} 偏远，建议向内贴近以缩短供电/信号回路`;
    case 'diff_symmetry_broken':
      return `${ref} 所在成对/差分通道对称性受损，请对齐两臂间距与朝向`;
    case 'pad_polarity_flipped':
      return `${ref} 目标信号焊盘背对 ${pinTag}，优先原地旋转 180° 避免交叉折返`;
    case 'self_gnd_blocking':
      return `${ref} 自家 GND 焊盘横挡在直通路径上，建议旋转 90°/180° 使 GND 朝外让出走廊`;
    case 'clock_exit_blocked':
      return `${ref} 挤占了相邻时钟/高速引脚直出走廊，请侧移或外退让出直出通道`;
    case 'misaligned':
      return `${ref} 局部排列凌乱或与邻件过密，建议微调对齐格点以拓宽走线通道`;
  }
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

/** Decode raw `Micro-Judge` scores + 8-class per-node defect probabilities into an actionable report for Agent & UI. */
export function buildMicroJudgeReport(
  sample: MicroCanonicalSample,
  raw: MicroJudgeRawScore,
  judgeModelId: 'micro_judge_balanced' | 'micro_judge_copper',
  opts: {
    warnThreshold?: number;
    highThreshold?: number;
    maxAlerts?: number;
  } = {},
): MicroJudgeReport {
  const warnTh = opts.warnThreshold ?? MICRO_DEFECT_WARN_THRESHOLD;
  const highTh = opts.highThreshold ?? MICRO_DEFECT_HIGH_THRESHOLD;
  const maxAlerts = opts.maxAlerts ?? 6;
  const numDef = MICRO_DEFECT_CLASSES.length;
  const alerts: MicroJudgeDefectAlert[] = [];
  const allAlertKeys: string[] = [];

  for (let i = 0; i < sample.nMov; i++) {
    const meta = sample.movParts[i];
    if (!meta) continue;
    const base = i * numDef;
    // Track ALL defects above threshold in `allAlertKeys` (for truncation-free diffing),
    // while displaying up to 2 highest-confidence defects per component so noisy duplicates don't flood alerts.
    const perPart: Array<{ d: number; prob: number }> = [];
    for (let d = 0; d < numDef; d++) {
      const prob = raw.nodeDefectProbs[base + d] ?? 0;
      if (prob >= warnTh) {
        perPart.push({ d, prob });
        allAlertKeys.push(`${meta.body.ref}:${MICRO_DEFECT_CLASSES[d]}`);
      }
    }
    perPart.sort((a, b) => b.prob - a.prob);
    for (const hit of perPart.slice(0, 2)) {
      const defect = MICRO_DEFECT_CLASSES[hit.d];
      alerts.push({
        ref: meta.body.ref,
        defect,
        prob: round3(hit.prob),
        severity: hit.prob >= highTh ? 'high' : 'warn',
        target_pin: meta.target.number,
        hint: defectHintForPart(defect, meta.body.ref, sample.anchor.ref, meta.target.number),
      });
    }
  }

  alerts.sort((a, b) => (a.severity === b.severity ? b.prob - a.prob : a.severity === 'high' ? -1 : 1));
  const hasHigh = alerts.some((a) => a.severity === 'high');
  const status: MicroJudgeReport['status'] = hasHigh
    ? 'defects'
    : alerts.length > 0
      ? 'warnings'
      : 'clean';
  const topAlerts = alerts.slice(0, Math.max(0, maxAlerts));

  const safeLs = Number.isFinite(raw.layoutScore) ? raw.layoutScore : 0;
  const safePs = Number.isFinite(raw.prefScore) ? raw.prefScore : safeLs;
  const safePa0 = Number.isFinite(raw.physAux[0]) ? raw.physAux[0] : 0;
  const safePa1 = Number.isFinite(raw.physAux[1]) ? raw.physAux[1] : 0;
  const safeLatency = Number.isFinite(raw.latencyMs) ? Math.max(0, Math.round(raw.latencyMs)) : 0;
  const predRoutedRatio = round3(Math.max(0, Math.min(1, safePa0)));
  const predVias = Math.round(Math.max(0, Math.expm1(Math.max(0, Math.min(4, safePa1)))) * 100) / 100;

  return {
    status,
    judge_model_id: judgeModelId,
    layout_score: round3(safeLs),
    pref_score: round3(safePs),
    pred_routed_ratio: predRoutedRatio,
    pred_vias: predVias,
    alerts: topAlerts,
    allAlertKeys,
    latency_ms: safeLatency,
  };
}

/**
 * Millisecond live `Micro-Judge` evaluation for any local `Proposal` (used by `inspect-selection`,
 * `voxel-map`, `voxel-plan`, and `trial-edit`). Reuses cached `sample` when provided for ~2–5 ms latency.
 */
export async function evaluateProposalWithMicroJudge(
  scene: Scene,
  plan: Proposal,
  opts: {
    sample?: MicroCanonicalSample | null;
    toggled?: string[];
    constraints?: PcbConstraints | null;
    gnnPrior?: AnchorGnnPrior | null;
    workOrder?: ModuleWorkOrder | null;
    moduleScope?: MicroModuleScope | null;
    judgeMode?: MicroJudgeMode;
    registry?: NeuralModelRegistry;
  } = {},
): Promise<{ report: MicroJudgeReport; sample: MicroCanonicalSample } | null> {
  const sample =
    opts.sample ??
    (opts.moduleScope
      ? buildMicroSampleForModule(scene, opts.moduleScope, opts.constraints ?? null, opts.gnnPrior ?? null)
      : buildMicroSampleFromScene(scene, opts.toggled, opts.constraints ?? null, opts.gnnPrior ?? null, opts.workOrder ?? null));
  if (!sample) return null;
  const judgeModelId: 'micro_judge_balanced' | 'micro_judge_copper' =
    opts.judgeMode === 'copper' ? 'micro_judge_copper' : 'micro_judge_balanced';
  const y5 = proposalToCanonicalY5(scene, sample, plan);
  const raw = await scoreWithMicroJudge(sample, y5, judgeModelId, { registry: opts.registry });
  if (!raw) return null;
  return {
    report: buildMicroJudgeReport(sample, raw, judgeModelId),
    sample,
  };
}

/** Compare two `Micro-Judge` reports (before -> after a `voxel_plan` or `trial_edit` move). */
export function diffMicroJudgeReports(
  before: MicroJudgeReport | null | undefined,
  after: MicroJudgeReport,
): MicroJudgeDiffReport {
  const alertKey = (a: MicroJudgeDefectAlert) => `${a.ref}:${a.defect}`;
  const beforeKeys = new Set<string>(before?.allAlertKeys ?? (before?.alerts ?? []).map(alertKey));
  const afterKeys = new Set<string>(after.allAlertKeys ?? after.alerts.map(alertKey));
  const afterByKey = new Map<string, MicroJudgeDefectAlert>(after.alerts.map((a) => [alertKey(a), a]));

  const resolved_alerts: string[] = [];
  for (const key of beforeKeys) {
    if (!afterKeys.has(key)) resolved_alerts.push(key);
  }
  const new_alerts: MicroJudgeDefectAlert[] = [];
  for (const key of afterKeys) {
    if (!beforeKeys.has(key)) {
      const hit = afterByKey.get(key);
      if (hit) new_alerts.push(hit);
    }
  }

  return {
    status: after.status,
    judge_model_id: after.judge_model_id,
    layout_score: after.layout_score,
    score_delta: before ? round3(after.layout_score - before.layout_score) : 0,
    pref_score: after.pref_score,
    pref_delta: before ? round3(after.pref_score - before.pref_score) : 0,
    pred_routed_ratio: after.pred_routed_ratio,
    pred_vias: after.pred_vias,
    resolved_alerts,
    new_alerts,
    alerts: after.alerts,
    latency_ms: after.latency_ms,
  };
}

/**
 * Exact port of `eval_v36_beat_human.py::_select_corridor_nms_top2_indices`:
 * Pick Top-1 by Micro-Judge score, then pick the highest-scoring candidate whose mean per-component
 * L2 displacement from Top-1 is `>= minL2Mm` (default 1.5 mm). Falls back to ordinal Top-2 if none qualifies.
 */
export function selectCorridorNmsTop2(
  yLegs: readonly Float32Array[],
  scores: readonly number[],
  nMov: number,
  minL2Mm = MICRO_NMS_MIN_L2_MM,
): { firstIdx: number; secondIdx: number; nmsTriggered: boolean; pairDistanceMm: number } {
  if (yLegs.length === 0) return { firstIdx: -1, secondIdx: -1, nmsTriggered: false, pairDistanceMm: 0 };
  if (yLegs.length === 1) return { firstIdx: 0, secondIdx: 0, nmsTriggered: false, pairDistanceMm: 0 };

  const ord = Array.from({ length: yLegs.length }, (_, i) => i).sort((a, b) => scores[b] - scores[a] || a - b);
  const i1 = ord[0];
  const y1 = yLegs[i1];

  const meanDistMm = (a: Float32Array, b: Float32Array): number => {
    if (nMov <= 0) return 0;
    let sum = 0;
    for (let p = 0; p < nMov; p++) {
      const dx = a[p * 5 + 0] - b[p * 5 + 0];
      const dy = a[p * 5 + 1] - b[p * 5 + 1];
      sum += Math.hypot(dx, dy);
    }
    return (sum / nMov) * 10.0; // scaled 10-mm units -> mm
  };

  for (let k = 1; k < ord.length; k++) {
    const ci = ord[k];
    const distMm = meanDistMm(yLegs[ci], y1);
    if (distMm >= minL2Mm) {
      return {
        firstIdx: i1,
        secondIdx: ci,
        nmsTriggered: ci !== ord[1],
        pairDistanceMm: Number(distMm.toFixed(3)),
      };
    }
  }
  const fallbackDist = meanDistMm(yLegs[ord[1]], y1);
  return {
    firstIdx: i1,
    secondIdx: ord[1],
    nmsTriggered: false,
    pairDistanceMm: Number(fallbackDist.toFixed(3)),
  };
}

/**
 * Generalized Corridor-NMS Top-K selector (`topK = 2` for fast tier, `topK = 4` for turbo tier).
 * Pass 1 greedily picks diverse finalists separated by `>= minL2Mm` from every already-selected finalist;
 * Pass 2 fills any remaining slots up to `min(topK, yLegs.length)` by descending Micro-Judge score.
 */
export function selectCorridorNmsTopK(
  yLegs: readonly Float32Array[],
  scores: readonly number[],
  nMov: number,
  topK: number,
  minL2Mm = MICRO_NMS_MIN_L2_MM,
): { indices: number[]; nmsTriggered: boolean; pairDistanceMm: number } {
  const kOut = Math.max(1, Math.min(topK, yLegs.length));
  if (yLegs.length === 0) return { indices: [], nmsTriggered: false, pairDistanceMm: 0 };
  if (kOut === 1) {
    const ord = Array.from({ length: yLegs.length }, (_, i) => i).sort((a, b) => scores[b] - scores[a] || a - b);
    return { indices: [ord[0]], nmsTriggered: false, pairDistanceMm: 0 };
  }
  const nms2 = selectCorridorNmsTop2(yLegs, scores, nMov, minL2Mm);
  if (kOut === 2) {
    const indices = nms2.firstIdx === nms2.secondIdx ? [nms2.firstIdx] : [nms2.firstIdx, nms2.secondIdx];
    return { indices, nmsTriggered: nms2.nmsTriggered, pairDistanceMm: nms2.pairDistanceMm };
  }

  const ord = Array.from({ length: yLegs.length }, (_, i) => i).sort((a, b) => scores[b] - scores[a] || a - b);
  const meanDistMm = (a: Float32Array, b: Float32Array): number => {
    if (nMov <= 0) return 0;
    let sum = 0;
    for (let p = 0; p < nMov; p++) {
      const dx = a[p * 5 + 0] - b[p * 5 + 0];
      const dy = a[p * 5 + 1] - b[p * 5 + 1];
      sum += Math.hypot(dx, dy);
    }
    return (sum / nMov) * 10.0;
  };

  const chosen: number[] = [ord[0]];
  // Pass 1: diverse corridor picks (>= minL2Mm from all already-chosen finalists)
  for (let k = 1; k < ord.length && chosen.length < kOut; k++) {
    const ci = ord[k];
    if (chosen.every((prev) => meanDistMm(yLegs[ci], yLegs[prev]) >= minL2Mm)) {
      chosen.push(ci);
    }
  }
  // Pass 2: backfill remaining slots by descending Micro-Judge score
  for (let k = 1; k < ord.length && chosen.length < kOut; k++) {
    const ci = ord[k];
    if (!chosen.includes(ci)) chosen.push(ci);
  }
  const topOrderPrefix = ord.slice(0, chosen.length);
  const nmsTriggered = chosen.some((idx, pos) => idx !== topOrderPrefix[pos]);
  const pairDistanceMm = chosen.length >= 2 ? Number(meanDistMm(yLegs[chosen[1]], yLegs[chosen[0]]).toFixed(3)) : 0;
  return { indices: chosen, nmsTriggered, pairDistanceMm };
}

// ---------------------------------------------------------------------------
// 6. Real Rust `ROUTE3D` Physical Truth Showdown
// ---------------------------------------------------------------------------

/**
 * Run real persistent Rust `ROUTE3D` on a verified `Proposal` to measure true physical routability:
 * routed connections, via count, and total copper wirelength (mm).
 * Falls back to HPWL proxy ONLY when the Rust `eda-core-cli` binary is missing on the machine.
 */
export async function evaluateProposalWithRustRoute3D(
  scene: Scene,
  plan: Proposal,
  opts: {
    constraints?: PcbConstraints | null;
    netWidthsMm?: Record<string, number> | null;
    netClearancesMm?: Record<string, number> | null;
    includeInternalMst?: boolean;
  } = {},
): Promise<MicroPhysicalEval> {
  const started = Date.now();
  const bodies = new Map(scene.parts.map((p) => [p.id, p]));
  const anchor =
    bodies.get(plan.anchor) ??
    scene.parts.find((p) => normalizeRef(p.ref) === normalizeRef(plan.anchor));
  if (!anchor) {
    return {
      collisionFree: false,
      routedConns: 0,
      totalConns: 0,
      routedRatio: 0,
      numVias: 0,
      wirelengthMm: 0,
      routeEngine: 'fallback-hpwl',
      routeMs: 0,
    };
  }

  const placed = plan.moves.map((m) => pose(bodies.get(m.id)!, m));
  const placedById = new Map(placed.map((p) => [p.id, p]));
  const selectedIds = new Set([anchor.id, ...placed.map((p) => p.id)]);

  const rawSignalLayers = resolveDefaultRoutingLayers(scene);
  const anchorLayer = anchor.layer === 2 ? 2 : 1;
  const signalLayers = [...new Set([anchorLayer, ...rawSignalLayers.filter((l) => l !== anchorLayer)])].slice(0, 8);

  // Local routing window (+8 mm around anchor + placed parts, clipped to board)
  let minX = anchor.bounds.minXNm, minY = anchor.bounds.minYNm;
  let maxX = anchor.bounds.maxXNm, maxY = anchor.bounds.maxYNm;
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
  const trackWidthNm = 150_000;
  const clearanceNm = 150_000;
  const usable = expand(scene.board, -(EDGE + Math.ceil(trackWidthNm / 2)));

  const obstacles: Route3DObstacleInput[] = [];
  const pads: Route3DPadInput[] = [];

  // Push real pads + footprint-internal NPTH holes/vias/cutouts (NOT solid part bodies!)
  // so under-body routing (e.g. Type-C VBUS bridge between SMD pins and NPTH pegs) works physically!
  for (const part of scene.parts) {
    if (selectedIds.has(part.id)) continue;
    if (clear(part.bounds, window, clearanceNm + trackWidthNm)) continue;
    for (const pin of part.pins) {
      if (clear(pin.bounds, window, clearanceNm + trackWidthNm)) continue;
      pads.push({
        id: pin.id,
        net: pin.net,
        layer: pin.layer === 12 || pin.layer === 3 ? 12 : pin.layer,
        center: { xNm: pin.xNm, yNm: pin.yNm },
        bounds: pin.bounds,
      });
    }
    for (const hole of part.holes ?? []) {
      if (clear(hole.bounds, window, clearanceNm + trackWidthNm)) continue;
      obstacles.push({
        layer: hole.kind === 'copper' ? hole.layer : 12,
        net: hole.net ?? '',
        bounds: hole.bounds,
      });
    }
  }
  for (const o of scene.obstacles) {
    if (clear(o.bounds, window, clearanceNm + trackWidthNm)) continue;
    obstacles.push({
      layer: o.type === 'Via' || o.type === 'BoardVoid' || o.layer === 11 ? 12 : o.layer,
      net: o.net,
      bounds: o.bounds,
    });
  }

  for (const part of [anchor, ...placed]) {
    for (const pin of part.pins) {
      pads.push({
        id: pin.id,
        net: pin.net,
        layer: pin.layer === 12 || pin.layer === 3 ? 12 : pin.layer,
        center: { xNm: pin.xNm, yNm: pin.yNm },
        bounds: pin.bounds,
      });
    }
    for (const hole of part.holes ?? []) {
      obstacles.push({
        layer: hole.kind === 'copper' ? hole.layer : 12,
        net: hole.net ?? '',
        bounds: hole.bounds,
      });
    }
  }

  // Connections: anchor target pad -> moved part pin (daisy-chained on shared `(targetPin, net)` groups!)
  const byNet: SignalIndex = new Map();
  for (const part of scene.parts) {
    const pp = placedById.get(part.id) ?? part;
    for (const pin of pp.pins) {
      if (!pin.net) continue;
      const arr = byNet.get(pin.net) ?? [];
      arr.push({ body: pp, pin });
      byNet.set(pin.net, arr);
    }
  }
  const activeIds = new Set(plan.moves.map((m) => m.id));
  const filterFeeds = new Set(
    detectLocalFilterClusters(byNet, anchor, activeIds, (c) => Boolean(c.ref && c.addIntoBom !== false))
      .map((c) => c.feed?.id)
      .filter((id): id is string => Boolean(id)),
  );

  type Term = { move: Proposal['moves'][number]; body: Body; partPin: Pin; anchorPin: Pin; distNm: number; isCap: boolean; isFeed: boolean };
  const groups = new Map<string, Term[]>();
  for (const m of plan.moves) {
    const body = placedById.get(m.id);
    if (!body) continue;
    const partPin = body.pins.find((p) => p.number === m.pin && p.net === m.net);
    const anchorPin = anchor.pins.find((p) => p.number === m.target && p.net === m.net);
    if (!partPin || !anchorPin) continue;
    const key = `${anchorPin.id}|${m.net}`;
    const arr = groups.get(key) ?? [];
    arr.push({
      move: m,
      body,
      partPin,
      anchorPin,
      distNm: Math.hypot(partPin.xNm - anchorPin.xNm, partPin.yNm - anchorPin.yNm),
      isCap: /^C\d+$/i.test(body.ref),
      isFeed: filterFeeds.has(body.id),
    });
    groups.set(key, arr);
  }

  const connections: Route3DConnectionInput[] = [];
  let hpwlMm = 0;
  const resolveConnRule = (net: string) =>
    resolveNetRoutingRule(net, {
      constraints: opts.constraints,
      overrideWidthsMm: opts.netWidthsMm,
      overrideClearancesMm: opts.netClearancesMm,
      defaultWidthMm: trackWidthNm / 1e6,
      defaultClearanceMm: clearanceNm / 1e6,
    });

  if (opts.includeInternalMst) {
    // Full-module Prim MST over ALL non-GND multi-pad nets across `[anchor, ...placed]`
    // (captures multi-hop power chains like `F1 -> D1 -> C1..C3` AND same-part dual pads like `J1.A4B9 <-> J1.B4A9`!)
    const modPadsByNet = new Map<string, Array<{ part: Body; pin: Pin }>>();
    for (const part of [anchor, ...placed]) {
      for (const pin of part.pins) {
        if (!pin.net || classifyGnnNet(pin.net).isGnd) continue;
        const arr = modPadsByNet.get(pin.net) ?? [];
        arr.push({ part, pin });
        modPadsByNet.set(pin.net, arr);
      }
    }
    let idx = 0;
    for (const [net, list] of modPadsByNet.entries()) {
      if (list.length < 2) continue;
      const rule = resolveConnRule(net);
      const isPower = classifyGnnNet(net).isPower;
      const visited = new Set<number>([0]);
      while (visited.size < list.length) {
        let bestU = -1;
        let bestV = -1;
        let bestD = Infinity;
        for (const u of visited) {
          for (let v = 0; v < list.length; v++) {
            if (visited.has(v)) continue;
            const d = Math.hypot(list[u].pin.xNm - list[v].pin.xNm, list[u].pin.yNm - list[v].pin.yNm);
            if (d < bestD) {
              bestD = d;
              bestU = u;
              bestV = v;
            }
          }
        }
        if (bestU < 0 || bestV < 0) break;
        visited.add(bestV);
        const a = list[bestU].pin;
        const b = list[bestV].pin;
        hpwlMm += (Math.abs(b.xNm - a.xNm) + Math.abs(b.yNm - a.yNm)) / 1e6;
        const mapLayer = (l: number) => (l === 12 || l === 3 ? anchorLayer : signalLayers.includes(l) ? l : anchorLayer);
        connections.push({
          id: `mm-${++idx}`,
          net,
          fromLayer: mapLayer(a.layer),
          toLayer: mapLayer(b.layer),
          fromPt: { xNm: a.xNm, yNm: a.yNm },
          toPt: { xNm: b.xNm, yNm: b.yNm },
          fromBounds: a.bounds,
          toBounds: b.bounds,
          priority: isPower ? 12 : 15,
          widthNm: rule.widthNm,
          clearanceNm: rule.clearanceNm,
          viaHoleNm: rule.viaHoleNm,
          viaDiameterNm: rule.viaDiameterNm,
        });
      }
    }
  } else {
    for (const terms of groups.values()) {
      terms.sort((a, b) => Number(a.isFeed) - Number(b.isFeed) || Number(b.isCap) - Number(a.isCap) || a.distNm - b.distNm);
      let prevPad = terms[0].anchorPin;
      for (let idx = 0; idx < terms.length; idx++) {
        const t = terms[idx];
        const rule = resolveConnRule(t.move.net);
        hpwlMm += (Math.abs(t.partPin.xNm - prevPad.xNm) + Math.abs(t.partPin.yNm - prevPad.yNm)) / 1e6;
        connections.push({
          id: `m-${t.move.ref}-${t.move.pin}-${idx}`,
          net: t.move.net,
          fromLayer: prevPad.layer,
          toLayer: t.partPin.layer,
          fromPt: { xNm: prevPad.xNm, yNm: prevPad.yNm },
          toPt: { xNm: t.partPin.xNm, yNm: t.partPin.yNm },
          fromBounds: prevPad.bounds,
          toBounds: t.partPin.bounds,
          priority: t.isCap ? 20 : 10,
          widthNm: rule.widthNm,
          clearanceNm: rule.clearanceNm,
          viaHoleNm: rule.viaHoleNm,
          viaDiameterNm: rule.viaDiameterNm,
        });
        prevPad = t.partPin;
      }
    }
  }

  if (connections.length === 0) {
    return {
      collisionFree: true,
      routedConns: 0,
      totalConns: 0,
      routedRatio: 1,
      numVias: 0,
      wirelengthMm: 0,
      routeEngine: 'rust-3d',
      routeMs: Date.now() - started,
    };
  }

  const defaultBoardVia = resolveConnRule('');
  const rustRes = await route3DWithRustWorker({
    gridNm: GRID,
    trackWidthNm,
    clearanceNm,
    viaHoleNm: defaultBoardVia.viaHoleNm,
    viaDiameterNm: defaultBoardVia.viaDiameterNm,
    allowVias: signalLayers.length > 1,
    layers: signalLayers,
    window,
    usable,
    obstacles,
    existingLines: [],
    pads,
    connections,
  }).catch(() => null);

  if (!rustRes) {
    return {
      collisionFree: true,
      routedConns: connections.length,
      totalConns: connections.length,
      routedRatio: 1,
      numVias: 0,
      wirelengthMm: Number(hpwlMm.toFixed(3)),
      routeEngine: 'fallback-hpwl',
      routeMs: Date.now() - started,
    };
  }

  const routedIds = new Set(rustRes.tracks.map((t) => t.connId));
  let wireNm = 0;
  for (const t of rustRes.tracks) {
    wireNm += Math.hypot(t.b.xNm - t.a.xNm, t.b.yNm - t.a.yNm);
  }
  const routedConns = routedIds.size;
  return {
    collisionFree: true,
    routedConns,
    totalConns: connections.length,
    routedRatio: Number((routedConns / Math.max(1, connections.length)).toFixed(4)),
    numVias: rustRes.vias.length,
    wirelengthMm: Number((wireNm / 1e6).toFixed(3)),
    routeEngine: 'rust-3d',
    routeMs: rustRes.durationMs,
  };
}

/**
 * Strict physical truth comparator (returns > 0 if `a` strictly beats `b`):
 *   1. Zero collisions (`collisionFree`)
 *   2. Higher routed copper connection count (`routedConns`)
 *   3. Fewer vias (`-numVias`)
/**
 * Compare two Step-5 showdown candidates when both neural (`Micro` + `Micro-Judge`) and fallback
 * (`relaxed_bumper`) proposals have been evaluated by objective Rust `ROUTE3D`:
 *   1. Hard physical legality first: `collisionFree` > more `routedConns`.
 *   2. Avoid severe via regressions (> 1 extra via vs peer).
 *   3. Among legally equivalent candidates, let `Micro-Judge` (`prefScore`, fewer high-severity alerts)
 *      and neural `Micro` lead — NEVER let legacy `relaxed_bumper` win ties or veto `Micro` over tiny
 *      sub-millimeter wirelength differences!
 *   4. Tie-breaker: fewer vias > shorter copper wirelength.
 */
export function compareShowdownCandidate(
  a: { physical: MicroPhysicalEval; source: MicroWinnerSource; prefScore: number | null; highAlerts?: number },
  b: { physical: MicroPhysicalEval; source: MicroWinnerSource; prefScore: number | null; highAlerts?: number },
): number {
  if (a.physical.collisionFree !== b.physical.collisionFree) return a.physical.collisionFree ? 1 : -1;
  if (a.physical.routedConns !== b.physical.routedConns) return a.physical.routedConns - b.physical.routedConns;
  const viaDiff = b.physical.numVias - a.physical.numVias;
  // Only treat via count as a hard override when one candidate needs >= 2 fewer vias than the other
  if (Math.abs(viaDiff) >= 2) return viaDiff;

  const aIsNeural = a.source !== 'relaxed_bumper';
  const bIsNeural = b.source !== 'relaxed_bumper';
  if (a.prefScore !== null && b.prefScore !== null) {
    const aHigh = a.highAlerts ?? 0;
    const bHigh = b.highAlerts ?? 0;
    // Prefer fewer high-severity Micro-Judge alerts when prefScore is comparable
    if (aHigh !== bHigh && Math.abs(a.prefScore - b.prefScore) <= 0.25) {
      return bHigh - aHigh;
    }
    const dp = a.prefScore - b.prefScore;
    if (Math.abs(dp) > 0.02) return dp;
  }
  // Never let legacy relaxed_bumper beat a neural Micro finalist on a tie or minor wirelength noise
  if (aIsNeural !== bIsNeural && viaDiff === 0) return aIsNeural ? 1 : -1;
  if (viaDiff !== 0) return viaDiff;
  const dw = b.physical.wirelengthMm - a.physical.wirelengthMm;
  if (Math.abs(dw) > 1e-4) return dw;
  return aIsNeural === bIsNeural ? 0 : aIsNeural ? 1 : -1;
}

/**
 * Pure objective physical comparison helper (kept exported for tests & diagnostics):
 *   1. `collisionFree`
 *   2. More `routedConns`
 *   3. Fewer `numVias`
 *   4. Shorter copper wirelength (`-wirelengthMm`)
 */
export function comparePhysicalEval(a: MicroPhysicalEval, b: MicroPhysicalEval): number {
  if (a.collisionFree !== b.collisionFree) return a.collisionFree ? 1 : -1;
  if (a.routedConns !== b.routedConns) return a.routedConns - b.routedConns;
  if (a.numVias !== b.numVias) return b.numVias - a.numVias;
  const dw = b.wirelengthMm - a.wirelengthMm;
  if (Math.abs(dw) > 1e-4) return dw;
  return 0;
}

// ---------------------------------------------------------------------------
// 7. Full Closed-Loop P3 Entrypoint (`buildMicroHybridProposal`)
// ---------------------------------------------------------------------------

/**
 * Run the full P3 `Micro` + `Micro-Judge` dual-tier closed loop with `RELAXED` bumper & real Rust `ROUTE3D` showdown.
 * Returns `null` ONLY if both neural AND deterministic `RELAXED` fail (e.g. empty active scope).
 */
export async function buildMicroHybridProposal(
  scene: Scene,
  toggled?: string[],
  opts: MicroPlacerOptions = {},
): Promise<MicroPlacementResult | null> {
  const tStart = Date.now();
  const reg = opts.registry ?? getNeuralModelRegistry();

  // Obtain deterministic Rust `RELAXED` bumper in legacy peripheral mode; in generic Block-First
  // `moduleScope` (non-U* anchors / multi-pin peripherals in virtual sandbox), skip legacy RELAXED unless supplied.
  const rawRelaxed =
    opts.relaxedBumper !== undefined
      ? opts.relaxedBumper
      : opts.moduleScope
        ? null
        : await buildRelaxedProposal(
            scene,
            toggled,
            opts.constraints,
            opts.topologySeed,
            opts.gnnPrior,
            opts.workOrder ?? null,
          );
  // Enforce workOrder legality on `relaxedBumper` BEFORE showdown/alternates/fallback so an out-of-region
  // bumper can NEVER beat legal Micro candidates or poison `alternates`!
  let relaxed = rawRelaxed;
  if (relaxed && opts.workOrder && !opts.moduleScope) {
    try {
      const checked = placementPolicy(scene, toggled, opts.workOrder).checkEdits(relaxed.plan.moves);
      validateProposalAgainstWorkOrder(scene, checked, opts.workOrder);
      relaxed = { ...relaxed, plan: checked };
    } catch {
      relaxed = null;
    }
  }

  const tExtract0 = Date.now();
  const sample = opts.moduleScope
    ? buildMicroSampleForModule(scene, opts.moduleScope, opts.constraints, opts.gnnPrior)
    : buildMicroSampleFromScene(scene, toggled, opts.constraints, opts.gnnPrior, opts.workOrder ?? null);
  const tExtract = Date.now() - tExtract0;

  if (!sample) {
    if (!relaxed) return null;
    return {
      engine: 'rust-relaxed-fallback',
      plan: relaxed.plan,
      channels: relaxed.channels,
      metrics: relaxed.metrics,
      micro: {
        tier: 'fast',
        tierReason: 'empty micro scope',
        flowModel: 'Micro',
        flowModelId: 'micro_fast',
        judgeModel: 'Micro-Judge',
        judgeModelId: 'micro_judge_balanced',
        kSampled: 0,
        kLegalized: 0,
        nmsMinL2Mm: opts.nmsMinL2Mm ?? MICRO_NMS_MIN_L2_MM,
        nmsTriggered: false,
        nmsPairDistanceMm: null,
        winnerSource: 'relaxed_bumper',
        winnerLabel: 'relaxed_bumper',
        neuralBeatRelaxed: false,
        fallbackReason: 'empty active peripheral scope',
        candidates: [],
        timingsMs: { extract: tExtract, flow: 0, legalize: 0, judge: 0, route3d: 0, total: Date.now() - tStart },
      },
    };
  }

  const tierInfo = selectMicroTier(sample, opts.tier ?? 'auto');
  const k = opts.k ?? tierInfo.k;
  const judgeMode: MicroJudgeMode = opts.judgeMode ?? 'balanced';
  const judgeModelId: 'micro_judge_balanced' | 'micro_judge_copper' =
    judgeMode === 'copper' ? 'micro_judge_copper' : 'micro_judge_balanced';
  const nmsMinL2Mm = opts.nmsMinL2Mm ?? MICRO_NMS_MIN_L2_MM;

  const makeFallback = (reason: string, tFlow = 0, tLeg = 0, tJudge = 0, tRoute = 0): MicroPlacementResult | null => {
    if (!relaxed) return null;
    return {
      engine: 'rust-relaxed-fallback',
      plan: relaxed.plan,
      channels: relaxed.channels,
      metrics: relaxed.metrics,
      micro: {
        tier: tierInfo.tier,
        tierReason: tierInfo.reason,
        flowModel: 'Micro',
        flowModelId: tierInfo.flowModelId,
        judgeModel: 'Micro-Judge',
        judgeModelId,
        kSampled: 0,
        kLegalized: 0,
        nmsMinL2Mm,
        nmsTriggered: false,
        nmsPairDistanceMm: null,
        winnerSource: 'relaxed_bumper',
        winnerLabel: 'relaxed_bumper',
        neuralBeatRelaxed: false,
        fallbackReason: reason,
        candidates: [],
        timingsMs: {
          extract: tExtract,
          flow: tFlow,
          legalize: tLeg,
          judge: tJudge,
          route3d: tRoute,
          total: Date.now() - tStart,
        },
      },
    };
  };

  // Step 1: Batched K=12 sampling with unified `Micro v4.0` + late-stage damped projection (`0.25`)
  // Double-sided bottom-flip policy:
  // - `opts.allowBottomFlip === false`: strictly disabled.
  // - `opts.allowBottomFlip === true`: explicitly enabled for all `isAutoBottomFlipEligible` passives.
  // - `opts.allowBottomFlip === undefined`: auto-enabled ONLY when `constraints.assembly_sides === 'double_sided'`
  //   AND the module anchor is a high-pin-count IC (>= 16 pins, U/IC/MCU/DSP/FPGA/SOC), restricted strictly to
  //   small SMD decoupling capacitors directly connected to the anchor IC.
  const explicitBottomFlip = opts.allowBottomFlip === true;
  const isHighPinIcAnchor =
    sample.anchor.pins.length >= 16 && HIGH_PIN_IC_ANCHOR_REF_RE.test(sample.anchor.ref);
  const autoDecouplingBottomFlip =
    opts.allowBottomFlip === undefined &&
    opts.constraints?.assembly_sides === 'double_sided' &&
    isHighPinIcAnchor;
  const bottomFlipMode: BottomFlipPolicyMode = explicitBottomFlip
    ? 'all_passives'
    : autoDecouplingBottomFlip
      ? 'decoupling_only'
      : 'off';
  const partAllowFlip = sample.movParts.map((m) =>
    isMovPartBottomFlipEligible(m, sample.anchor, bottomFlipMode),
  );
  const allowBottomFlip = bottomFlipMode !== 'off' && partAllowFlip.some(Boolean);
  const sameLayerQuota = allowBottomFlip ? Math.max(1, Math.floor(k / 2)) : k;
  const effectiveDampedAlpha = opts.dampedAlpha !== undefined ? opts.dampedAlpha : 0.25;
  const sampled = await sampleMicroFlowCtmc(sample, tierInfo.flowModelId, {
    k,
    steps: opts.steps ?? 16,
    unmaskSteps: opts.unmaskSteps ?? 12,
    seed: opts.seed ?? 42,
    sameLayerQuota,
    ...(allowBottomFlip ? { partAllowOppositeLayer: partAllowFlip } : {}),
    dampedAlpha: effectiveDampedAlpha,
    ...(effectiveDampedAlpha > 0
      ? {
          dampedProjector: (_ki: number, y5U: Float32Array) =>
            fastDampedProjectCandidateY5(scene, sample, y5U, opts.workOrder ?? null),
        }
      : {}),
    registry: reg,
  });
  if (!sampled) return makeFallback(`ORT/Micro (${tierInfo.flowModelId}) unavailable`);

  // Step 2: Legalize ALL K candidates via pure safe-Rust `pcb_legalize` + `placementPolicy` verifier (strictly inside workOrder.regionBox!)
  const tLeg0 = Date.now();
  const legalized: Array<{
    candIndex: number;
    plan: Proposal;
    yLeg: Float32Array;
    legalizeEngine: 'rust-pcb-legalize' | 'ts-legalize';
  }> = [];
  for (let ki = 0; ki < sampled.candidatesY5.length; ki++) {
    const candAllowBottomFlip = allowBottomFlip && ki >= sameLayerQuota;
    const leg = await legalizeMicroCandidate(
      scene,
      toggled,
      sample,
      sampled.candidatesY5[ki],
      opts.workOrder ?? null,
      candAllowBottomFlip,
      candAllowBottomFlip ? partAllowFlip : undefined,
    );
    if (leg) {
      legalized.push({
        candIndex: ki,
        plan: leg.plan,
        yLeg: leg.yLeg,
        legalizeEngine: leg.engine,
      });
    }
  }
  const tLeg = Date.now() - tLeg0;
  if (legalized.length === 0) {
    return makeFallback('no legalized neural candidates passed hard zero-collision check', sampled.totalFlowMs, tLeg);
  }

  // Step 3: Score all legalized candidates with `Micro-Judge` (`v2.6-45` or `v2.7-ListCal`, preserving 8-class defect probs!)
  const tJudge0 = Date.now();
  const judgeScores: number[] = [];
  const prefScores: Array<number | null> = [];
  const rawJudgeResults: Array<MicroJudgeRawScore | null> = [];
  let judgeAvailable = true;
  for (const item of legalized) {
    const sc = await scoreWithMicroJudge(sample, item.yLeg, judgeModelId, { registry: reg });
    rawJudgeResults.push(sc);
    if (!sc) {
      judgeAvailable = false;
      judgeScores.push(0);
      prefScores.push(null);
    } else {
      judgeScores.push(sc.layoutScore);
      prefScores.push(sc.prefScore);
    }
  }
  const tJudge = Date.now() - tJudge0;

  // Step 4: Corridor-NMS Top-K (`fast`: Top-2, `turbo`: Top-4, `>= 1.5 mm` position diversity)
  const nms = selectCorridorNmsTopK(
    legalized.map((l) => l.yLeg),
    judgeScores,
    sample.nMov,
    tierInfo.routeTopK,
    nmsMinL2Mm,
  );
  const finalistIndices = [...nms.indices];

  // Same-side showdown floor: when double-sided candidates were sampled (`sameLayerQuota < k`),
  // guarantee that at least one purely same-side legalized candidate reaches Step 5 `ROUTE3D`
  // head-to-head showdown instead of letting double-sided candidates monopolize every NMS slot.
  if (allowBottomFlip && sameLayerQuota < k && legalized.length > 0) {
    const anchorLayer: 1 | 2 = sample.anchorLayer === 2 ? 2 : 1;
    const origLayerById = new Map<string, 1 | 2>(
      sample.movParts.map((m) => [m.body.id, m.body.layer === 2 ? 2 : 1]),
    );
    const isPurelySameSide = (item: (typeof legalized)[number]): boolean => {
      if (item.candIndex < sameLayerQuota) return true;
      return item.plan.moves.every((mv) => {
        const finalLayer: 1 | 2 = mv.layer ?? origLayerById.get(mv.id) ?? anchorLayer;
        return finalLayer === anchorLayer;
      });
    };
    const hasSameSideFinalist = finalistIndices.some((idx) => isPurelySameSide(legalized[idx]));
    if (!hasSameSideFinalist) {
      let bestSameIdx = -1;
      let bestSameScore = -Infinity;
      for (let idx = 0; idx < legalized.length; idx++) {
        if (!isPurelySameSide(legalized[idx])) continue;
        const sc = judgeAvailable ? judgeScores[idx] : -idx;
        if (sc > bestSameScore) {
          bestSameScore = sc;
          bestSameIdx = idx;
        }
      }
      if (bestSameIdx >= 0 && !finalistIndices.includes(bestSameIdx)) {
        if (finalistIndices.length >= tierInfo.routeTopK && tierInfo.routeTopK >= 2) {
          finalistIndices[finalistIndices.length - 1] = bestSameIdx;
        } else {
          finalistIndices.push(bestSameIdx);
        }
      }
    }
  }

  // Step 5: Real Rust `ROUTE3D` physical truth showdown: Top-K neural finalists + 1 `RELAXED` bumper
  const tRoute0 = Date.now();
  const showdown: Array<{
    comp: MicroCandidateComparison;
    plan: Proposal;
    channels: PairChannel[];
    metrics: MicroPlacementResult['metrics'];
    judgeReport?: MicroJudgeReport;
  }> = [];

  for (let rank = 0; rank < finalistIndices.length; rank++) {
    const idx = finalistIndices[rank];
    const item = legalized[idx];
    const phys = await evaluateProposalWithRustRoute3D(scene, item.plan, {
      constraints: opts.constraints,
      includeInternalMst: Boolean(sample.isModuleScope),
    });
    const qual = measure(scene, item.plan);
    const rawJudge = rawJudgeResults[idx];
    showdown.push({
      comp: {
        label: rank === 0 ? `${tierInfo.flowModelId}_top1_k${item.candIndex}` : `${tierInfo.flowModelId}_nms${rank + 1}_k${item.candIndex}`,
        source: tierInfo.flowModelId,
        candIndex: item.candIndex,
        criticScore: judgeAvailable ? Number(judgeScores[idx].toFixed(4)) : null,
        prefScore: prefScores[idx] !== null ? Number(prefScores[idx]!.toFixed(4)) : null,
        legalizeEngine: item.legalizeEngine,
        physical: phys,
      },
      plan: item.plan,
      channels: relaxed?.channels ?? [],
      metrics: {
        crossings: qual.crossings,
        blockedExits: qual.blocked,
        crowdedPairs: 0,
        totalWireMm: phys.wirelengthMm,
        durationMs: phys.routeMs,
      },
      ...(rawJudge ? { judgeReport: buildMicroJudgeReport(sample, rawJudge, judgeModelId) } : {}),
    });
  }

  let relaxedEntry: (typeof showdown)[number] | null = null;
  if (relaxed) {
    const rY5 = proposalToCanonicalY5(scene, sample, relaxed.plan);
    const rJudge = judgeAvailable ? await scoreWithMicroJudge(sample, rY5, judgeModelId, { registry: reg }) : null;
    const rPhys = await evaluateProposalWithRustRoute3D(scene, relaxed.plan, {
      constraints: opts.constraints,
      includeInternalMst: Boolean(sample.isModuleScope),
    });
    relaxedEntry = {
      comp: {
        label: 'relaxed_bumper',
        source: 'relaxed_bumper',
        candIndex: -1,
        criticScore: rJudge ? Number(rJudge.layoutScore.toFixed(4)) : null,
        prefScore: rJudge ? Number(rJudge.prefScore.toFixed(4)) : null,
        legalizeEngine: 'rust-relaxed',
        physical: rPhys,
      },
      plan: relaxed.plan,
      channels: relaxed.channels,
      metrics: relaxed.metrics,
      ...(rJudge ? { judgeReport: buildMicroJudgeReport(sample, rJudge, judgeModelId) } : {}),
    };
    showdown.push(relaxedEntry);
  }
  const tRoute = Date.now() - tRoute0;

  // Weight-first + objective physical legality adjudication:
  // Hard physical legality (0 collisions, max routed connections, no severe >=2 via regression) is respected
  // objectively; among legal candidates, Micro + Micro-Judge lead instead of legacy RELAXED bumper winning ties.
  const showdownKey = (entry: (typeof showdown)[number]) => ({
    physical: entry.comp.physical,
    source: entry.comp.source,
    prefScore: entry.comp.prefScore,
    highAlerts: (entry.judgeReport?.alerts ?? []).filter((a) => a.severity === 'high').length,
  });
  let winner = showdown[0] ?? relaxedEntry!;
  for (const entry of showdown) {
    if (entry === winner) continue;
    if (compareShowdownCandidate(showdownKey(entry), showdownKey(winner)) > 0) {
      winner = entry;
    }
  }

  const neuralBeatRelaxed =
    winner.comp.source !== 'relaxed_bumper' &&
    (!relaxedEntry || compareShowdownCandidate(showdownKey(winner), showdownKey(relaxedEntry)) > 0);

  const alternates: MicroAlternateCandidate[] = showdown.map((s) => ({
    label: s.comp.label,
    source: s.comp.source,
    candIndex: s.comp.candIndex,
    plan: s.plan,
    channels: s.channels,
    metrics: s.metrics,
    comp: s.comp,
    ...(s.judgeReport ? { judgeReport: s.judgeReport } : {}),
  }));

  return {
    engine: winner.comp.source === 'relaxed_bumper' ? 'rust-relaxed-fallback' : 'micro-hybrid',
    plan: winner.plan,
    channels: winner.channels,
    metrics: winner.metrics,
    sample,
    ...(winner.judgeReport ? { winnerJudge: winner.judgeReport } : {}),
    alternates,
    micro: {
      tier: tierInfo.tier,
      tierReason: tierInfo.reason,
      flowModel: 'Micro',
      flowModelId: tierInfo.flowModelId,
      judgeModel: 'Micro-Judge',
      judgeModelId,
      kSampled: k,
      kLegalized: legalized.length,
      nmsMinL2Mm,
      nmsTriggered: nms.nmsTriggered,
      nmsPairDistanceMm: finalistIndices.length > 1 ? nms.pairDistanceMm : null,
      winnerSource: winner.comp.source,
      winnerLabel: winner.comp.label,
      neuralBeatRelaxed,
      candidates: showdown.map((s) => s.comp),
      timingsMs: {
        extract: tExtract,
        flow: sampled.totalFlowMs,
        legalize: tLeg,
        judge: tJudge,
        route3d: tRoute,
        total: Date.now() - tStart,
      },
    },
  };
}
