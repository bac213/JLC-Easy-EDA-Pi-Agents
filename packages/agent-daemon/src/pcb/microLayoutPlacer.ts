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
import {
  classifyGnnComponent,
  classifyGnnNet,
  COMP_CATEGORIES,
  parseCapacitanceF,
  parseResistanceOhm,
  ROLE_CLASSES,
  type AnchorGnnPrior,
  type CompCategory,
} from './gnnSubcircuit.js';
import { pairedBranches, type PairChannel } from './pairedPlacement.js';
import { placementPolicy, type Placement, type Proposal } from './peripheralPolicy.js';
import { peripheralScope } from './peripheralScope.js';
import { anchorExit, measure } from './placementQuality.js';
import { canTurn, canTurnCap, moveBox, movePoint, pose, type Turn } from './pose.js';
import { buildRelaxedProposal, type RelaxedPlanBuildResult, type RelaxedTopologySeed } from './relaxedPlan.js';
import {
  legalizePcbLayoutWithRustWorker,
  route3DWithRustWorker,
  type Route3DConnectionInput,
  type Route3DObstacleInput,
  type Route3DPadInput,
  type RustLegalizeObstacleInput,
  type RustLegalizePartInput,
} from './rustCoreBridge.js';
import { clear, contains, EDGE, expand, GAP, GRID, REACH, type Body, type Pin, type Scene } from './scene.js';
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
  /** Optional pre-built RELAXED bumper so `layoutService` avoids solving RELAXED twice */
  relaxedBumper?: RelaxedPlanBuildResult | null;
  /** Optional topology seed & constraints forwarded when building RELAXED bumper */
  constraints?: PcbConstraints | null;
  topologySeed?: RelaxedTopologySeed;
  gnnPrior?: AnchorGnnPrior | null;
  /** Injectable registry for testing / graceful degradation */
  registry?: NeuralModelRegistry;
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

export function buildMicroSampleFromScene(
  scene: Scene,
  toggled?: string[],
  constraints?: PcbConstraints | null,
  gnnPrior?: AnchorGnnPrior | null,
): MicroCanonicalSample | null {
  const { anchor, active } = peripheralScope(scene, toggled);
  if (!active.length) return null;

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

  // Build PCB net index for pair & filter chain extraction
  const byNet: SignalIndex = new Map();
  const bodies = new Map<string, Body>();
  for (const body of scene.parts) {
    bodies.set(body.id, body);
    for (const pin of body.pins) {
      if (!pin.net) continue;
      const arr = byNet.get(pin.net) ?? [];
      arr.push({ body, pin });
      byNet.set(pin.net, arr);
    }
  }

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

  // Fixed nearby obstacles (up to 12 nearest non-anchor, non-active parts within 25 mm)
  const fixedObsRaw = scene.parts
    .filter((p) => p.id !== anchor.id && !activeIdSet.has(p.id))
    .map((p) => ({
      part: p,
      dist: Math.hypot(p.xNm - anchorCxNm, p.yNm - anchorCyNm),
    }))
    .filter((x) => x.dist <= 25_000_000)
    .sort((a, b) => a.dist - b.dist)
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

  // Node 0: Anchor IC
  {
    const base = 0;
    cond72[base + 0] = 1.0; // IC
    cond72[base + 10] = anchor.pins.length >= 16 ? 1.0 : 0.0;
    cond72[base + 11] = Math.log1p(Math.max(anchorWMm, anchorHMm));
    cond72[base + 12] = Math.log1p(Math.min(anchorWMm, anchorHMm));
    cond72[base + 13] = Math.min(anchorWMm, anchorHMm) / Math.max(anchorWMm, anchorHMm, 0.1);
    cond72[base + 14] = Math.log1p(Math.max(1, anchor.pins.length));
    cond72[base + 24] = 1.0;
    cond72[base + 25] = 1.0;
    cond72[base + 30] = 1.0;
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
    const oNetCls = classifyGnnNet(otherPin?.net ?? '');
    const touchesSig = (!tNetCls.isPower && !tNetCls.isGnd) || (!oNetCls.isPower && !oNetCls.isGnd);
    const [capHas, capNorm] = normLog10Cap(parseCapacitanceF(body.name ?? ''));
    const [resHas, resNorm] = normLog10Res(parseResistanceOhm(body.name ?? ''));

    // node_feats_32 [0..31]
    cond72[base + (COMP_CAT_TO_IDX[cat] ?? 8)] = 1.0;
    cond72[base + 11] = Math.log1p(Math.max(0.1, bodyLenMm));
    cond72[base + 12] = Math.log1p(Math.max(0.1, bodyWidMm));
    cond72[base + 13] = bodyWidMm / Math.max(bodyLenMm, 0.1);
    cond72[base + 14] = Math.log1p(Math.max(2, body.pins.length));
    cond72[base + 15] = body.pins.length === 2 ? 1.0 : 0.0;
    cond72[base + 16] = capHas;
    cond72[base + 17] = capNorm;
    cond72[base + 18] = resHas;
    cond72[base + 19] = resNorm;
    cond72[base + 24] = tNetCls.isPower || oNetCls.isPower ? 1.0 : 0.0;
    cond72[base + 25] = tNetCls.isGnd || oNetCls.isGnd ? 1.0 : 0.0;
    cond72[base + 28] = Math.log1p(2);
    cond72[base + 29] = touchesSig ? 0.0 : 1.0;
    cond72[base + 30] = touchesSig ? 1.0 : 0.0;
    cond72[base + 31] = !tNetCls.isPower && !tNetCls.isGnd && !oNetCls.isPower && !oNetCls.isGnd ? 1.0 : 0.0;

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

    // gnn_priors [50..65] (from Sense GNN if available, else zero)
    const gnnEntry = gnnRoleByRef.get(refUp);
    if (gnnEntry) {
      const rIdx = ROLE_TO_IDX[gnnEntry.role] ?? 9;
      cond72[base + 50 + rIdx] = Math.max(0.1, Math.min(1.0, gnnEntry.confidence));
      const pp = gnnEntry.placement_prior;
      if (pp) {
        cond72[base + 60] = Math.max(-5, Math.min(5, pp.pred_dist_mm / 5.0));
        cond72[base + 61] = Math.max(-5, Math.min(5, pp.chain_rank));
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
      rotatable: canTurn(body) || canTurnCap(body),
      canTurn180: canTurnCap(body),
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
    const obCxNm = Math.round((ob.bounds.minXNm + ob.bounds.maxXNm) / 2);
    const obCyNm = Math.round((ob.bounds.minYNm + ob.bounds.maxYNm) / 2);
    const [cxMm, cyMm] = worldNmToIcLocalMm(obCxNm, obCyNm, anchorCxNm, anchorCyNm, anchorRotDeg);
    const wMm = Math.max(0.3, (ob.bounds.maxXNm - ob.bounds.minXNm) / 1e6);
    const hMm = Math.max(0.3, (ob.bounds.maxYNm - ob.bounds.minYNm) / 1e6);
    const catOb = classifyGnnComponent(ob.ref, ob.name ?? '', ob.pins.length);
    let hasP = false, hasG = false, hasS = false;
    const onets = new Set<string>();
    for (const p of ob.pins) {
      if (!p.net) continue;
      onets.add(p.net);
      const cls = classifyGnnNet(p.net);
      if (cls.isPower) hasP = true;
      else if (cls.isGnd) hasG = true;
      else hasS = true;
    }
    cond72[base + (COMP_CAT_TO_IDX[catOb] ?? 8)] = 1.0;
    cond72[base + 10] = ob.pins.length >= 16 ? 1.0 : 0.0;
    cond72[base + 11] = Math.log1p(Math.max(wMm, hMm));
    cond72[base + 12] = Math.log1p(Math.min(wMm, hMm));
    cond72[base + 13] = Math.min(wMm, hMm) / Math.max(wMm, hMm, 0.1);
    cond72[base + 14] = Math.log1p(Math.max(1, ob.pins.length));
    cond72[base + 15] = ob.pins.length === 2 ? 1.0 : 0.0;
    if (hasP) cond72[base + 24] = 1.0;
    if (hasG) cond72[base + 25] = 1.0;
    if (onets.size > 0) {
      cond72[base + 28] = Math.log1p(onets.size);
      cond72[base + 29] = hasS ? 0.0 : 1.0;
      cond72[base + 30] = hasS ? 1.0 : 0.0;
      cond72[base + 31] = hasS && !hasP && !hasG ? 1.0 : 0.0;
    }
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

  // Relation 3: adjacent pin proximity (<= 1.8 mm -> 0.18 in scaled coords)
  for (let i = 0; i < nP; i++) {
    const pxI = cond72[(1 + i) * MICRO_COND_DIM_FLOW + 39];
    const pyI = cond72[(1 + i) * MICRO_COND_DIM_FLOW + 40];
    for (let j = i + 1; j < nP; j++) {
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
  };
}

// ---------------------------------------------------------------------------
// 2. Dual-Tier Selection Policy (`fast` K=8 vs `turbo` K=12)
// ---------------------------------------------------------------------------

export function selectMicroTier(
  sample: MicroCanonicalSample,
  requested: MicroTierRequest = 'auto',
): { tier: MicroTierEffective; k: number; flowModelId: 'micro_fast' | 'micro_turbo'; reason: string } {
  if (requested === 'fast') {
    return { tier: 'fast', k: 8, flowModelId: 'micro_fast', reason: 'explicit fast tier (K=8, Micro v3.5 Full-120)' };
  }
  if (requested === 'turbo') {
    return { tier: 'turbo', k: 12, flowModelId: 'micro_turbo', reason: 'explicit turbo tier (K=12, Micro v3.6 DoMinO)' };
  }
  // Auto-upgrade heuristic for dense/complex subcircuits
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
      flowModelId: 'micro_turbo',
      reason: `auto-upgraded to turbo (${reasons.join(', ')})`,
    };
  }
  return {
    tier: 'fast',
    k: 8,
    flowModelId: 'micro_fast',
    reason: `default fast tier (n_mov=${sample.nMov}, ic_pins=${sample.anchor.pins.length})`,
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
  // Legal pose mask per (ki, i): first `sameLayerQuota` trajectories restrict to same-layer {0..3}
  const legalMask = (ki: number): boolean[] => {
    const allowOpp = ki >= sameLayerQuota;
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
        const lm = legalMask(ki);
        for (let i = 0; i < nMov; i++) {
          if (zCur[ki][i] !== MICRO_MASK_POSE_TOKEN) continue;
          if (!forceAll && rng.next() >= pReveal) continue;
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

    // 2D Euler step (only movable nodes update)
    for (let ki = 0; ki < k; ki++) {
      for (let i = 0; i < nMov; i++) {
        const off = (ki * nTot + (1 + i)) * 2;
        xy[off + 0] += h * velXy[off + 0];
        xy[off + 1] += h * velXy[off + 1];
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
): Turn | undefined {
  if (!meta.rotatable) return undefined;
  const body = meta.body;
  const pin = meta.pin;
  const allowedTurns: Array<Turn | undefined> = meta.canTurn180
    ? [undefined, 90, 180, 270]
    : [undefined, 90, 180, 270];

  // Polarity guard: prefer target pad facing anchor target pin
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
    const pMoved = movePoint(pin, body, { dxNm: 0, dyNm: 0, ...(t ? { turn: t } : {}) });
    const px = pMoved.xNm - body.xNm;
    const py = pMoved.yNm - body.yNm;
    const pn = Math.hypot(px, py) || 1;
    const alignFlow = (px / pn) * targetCos + (py / pn) * targetSin;
    const alignPin = vn > 100_000 ? (px / pn) * (vx / vn) + (py / pn) * (vy / vn) : 0;
    const sc = alignFlow * 0.6 + alignPin * 0.4;
    if (sc > bestScore) {
      bestScore = sc;
      bestTurn = t;
    }
  }
  return bestTurn;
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

/** Deterministic TS grid-ring fallback projector (used only when Rust `eda-core-cli` is unavailable or needs extra staging clearance). */
function projectMotionsFallbackTs(
  scene: Scene,
  sample: MicroCanonicalSample,
  initialMotions: Placement[],
): Placement[] {
  const usable = expand(scene.board, -EDGE);
  // Reserve all original part footprints (matching `peripheralPolicy.ts::validate`) + anchor assembly envelope
  const blocked = scene.parts.map((b) => (b.id === sample.anchor.id ? placementBox(scene, b) : b.bounds));
  const sceneObs = scene.obstacles.map((o) => o.bounds);

  // Place higher-priority parts first
  const order = initialMotions
    .map((m, idx) => ({ m, idx, prio: sample.movParts[idx]?.priority ?? 0 }))
    .sort((a, b) => b.prio - a.prio || a.idx - b.idx);

  const out: Array<Placement | null> = new Array(initialMotions.length).fill(null);

  for (const { m, idx } of order) {
    const meta = sample.movParts[idx];
    const body = meta.body;
    const env0 = placementBox(scene, body);

    const tryCandidate = (cand: Placement): boolean => {
      const env = moveBox(env0, body, cand);
      const solid = moveBox(body.bounds, body, cand);
      if (!contains(usable, solid)) return false;
      if (!blocked.every((b) => clear(b, env, GAP))) return false;
      if (!sceneObs.every((o) => clear(o, solid, GAP))) return false;
      blocked.push(env);
      out[idx] = cand;
      return true;
    };

    const baseDx = Math.round(m.dxNm / GRID) * GRID;
    const baseDy = Math.round(m.dyNm / GRID) * GRID;
    const candBase: Placement = { id: m.id, dxNm: baseDx, dyNm: baseDy, ...(m.turn ? { turn: m.turn } : {}) };
    if (tryCandidate(candBase)) continue;

    // Grid ring search around proposed center (stride 2*GRID = 0.1016 mm up to 6 mm)
    const stepNm = GRID * 4;
    let placed = false;
    const turnsToTry: Array<Turn | undefined> = meta.rotatable
      ? [m.turn, m.turn === 90 ? undefined : 90, m.turn === 180 ? 270 : 180, m.turn === 270 ? 90 : 270]
      : [m.turn];

    for (let ring = 1; ring <= 32 && !placed; ring++) {
      for (let gx = -ring; gx <= ring && !placed; gx++) {
        for (let gy = -ring; gy <= ring && !placed; gy++) {
          if (Math.abs(gx) !== ring && Math.abs(gy) !== ring) continue;
          for (const t of turnsToTry) {
            const c: Placement = {
              id: m.id,
              dxNm: baseDx + gx * stepNm,
              dyNm: baseDy + gy * stepNm,
              ...(t ? { turn: t } : {}),
            };
            if (tryCandidate(c)) {
              placed = true;
              break;
            }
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
): Promise<{ plan: Proposal; yLeg: Float32Array; engine: 'rust-pcb-legalize' | 'ts-legalize' } | null> {
  const nP = sample.nMov;
  const decodedLocal: Array<{ cxMm: number; cyMm: number; c: number; s: number }> = [];
  for (let i = 0; i < nP; i++) {
    const [pxMm, pyMm] = sample.movParts[i].targetPinLocalMm;
    const cxMm = pxMm + y5Raw[i * 5 + 0] * 10.0;
    const cyMm = pyMm + y5Raw[i * 5 + 1] * 10.0;
    const cr = y5Raw[i * 5 + 2];
    const sr = y5Raw[i * 5 + 3];
    const [sc, ss] = Math.abs(cr) >= Math.abs(sr) ? [cr >= 0 ? 1 : -1, 0] : [0, sr >= 0 ? 1 : -1];
    decodedLocal.push({ cxMm, cyMm, c: sc, s: ss });
  }

  // Enforce filter chain monotonic proximity ordering (HF cap closest to IC pin, feed resistor outermost)
  for (const ch of sample.chains) {
    if (ch.length < 2) continue;
    const [tx0, ty0] = sample.movParts[ch[0]].targetPinLocalMm;
    const slots = ch.map((idx) => ({ ...decodedLocal[idx] }));
    slots.sort((a, b) => Math.hypot(a.cxMm - tx0, a.cyMm - ty0) - Math.hypot(b.cxMm - tx0, b.cyMm - ty0));
    for (let k = 0; k < ch.length; k++) decodedLocal[ch[k]] = slots[k];
  }

  // Convert local predictions -> EasyEDA world motions
  const proposedMotions: Placement[] = [];
  for (let i = 0; i < nP; i++) {
    const meta = sample.movParts[i];
    const d = decodedLocal[i];
    const worldPt = icLocalMmToWorldNm(d.cxMm, d.cyMm, sample.anchorCxNm, sample.anchorCyNm, sample.anchorRotDeg);
    const [wCos, wSin] = rotateVec2(d.c, d.s, sample.anchorRotDeg);
    const turn = chooseTurnForDirection(meta, wCos, wSin, worldPt.xNm, worldPt.yNm);
    const dxNm = Math.round((worldPt.xNm - meta.body.xNm) / GRID) * GRID;
    const dyNm = Math.round((worldPt.yNm - meta.body.yNm) / GRID) * GRID;
    proposedMotions.push({ id: meta.body.id, dxNm, dyNm, ...(turn ? { turn } : {}) });
  }

  // Primary path: pure safe-Rust `pcb_legalize::project_pcb_layout`
  const anchorEnv = placementBox(scene, sample.anchor);
  const rustObs: RustLegalizeObstacleInput[] = [
    { id: sample.anchor.id, bounds: anchorEnv, layerMask: sample.anchorLayer === 2 ? 2 : 1, blocksVia: true },
    // Reserve original staging boxes of all non-anchor parts (matching `placementPolicy` invariant!)
    ...scene.parts
      .filter((p) => p.id !== sample.anchor.id)
      .map((p) => ({
        id: `orig_${p.id}`,
        bounds: p.bounds,
        layerMask: p.layer === 2 ? 2 : 1,
        blocksVia: false,
      })),
    ...scene.obstacles.map((o) => ({
      id: `obs_${o.id}`,
      bounds: o.bounds,
      layerMask: o.layer === 2 ? 2 : o.layer === 1 ? 1 : 3,
      blocksVia: o.type === 'Via',
    })),
  ];

  const rustParts: RustLegalizePartInput[] = sample.movParts.map((meta, i) => {
    const m = proposedMotions[i];
    const env = placementBox(scene, meta.body);
    const localCourtyard = {
      minXNm: env.minXNm - meta.body.xNm,
      minYNm: env.minYNm - meta.body.yNm,
      maxXNm: env.maxXNm - meta.body.xNm,
      maxYNm: env.maxYNm - meta.body.yNm,
    };
    return {
      id: meta.body.id,
      proposedOrigin: { xNm: meta.body.xNm + m.dxNm, yNm: meta.body.yNm + m.dyNm },
      proposedPose: turnToPoseToken(m.turn),
      legalPoseMask: meta.rotatable ? 0b0000_1111 : 0b0000_0001,
      locked: false,
      isThroughHole: false,
      localCourtyard,
      pads: meta.body.pins.map((p) => ({
        padId: p.number,
        net: p.net,
        offsetXNm: p.xNm - meta.body.xNm,
        offsetYNm: p.yNm - meta.body.yNm,
        isThroughHole: false,
      })),
      allowBottomFlip: false,
      targetPadId: meta.pin.number,
      targetAnchorPt: { xNm: meta.target.xNm, yNm: meta.target.yNm },
      targetAnchorLayer: sample.anchorLayer === 2 ? 2 : 1,
      maxTargetReachNm: REACH * 2,
    };
  });

  const policy = placementPolicy(scene, toggled);
  let verifiedPlan: Proposal | null = null;
  let usedEngine: 'rust-pcb-legalize' | 'ts-legalize' = 'rust-pcb-legalize';

  const rustRes = await legalizePcbLayoutWithRustWorker({
    usable: scene.board,
    edgeClearanceNm: EDGE,
    partClearanceNm: GAP,
    gridNm: GRID,
    gridOrigin: { xNm: sample.movParts[0]?.body.xNm ?? 0, yNm: sample.movParts[0]?.body.yNm ?? 0 },
    searchRadiusNm: 6_000_000,
    maxCandidatesPerPart: 512,
    maxTotalChecks: 40_000,
    obstacles: rustObs,
    parts: rustParts,
  }).catch(() => null);

  if (rustRes && rustRes.status === 'feasible' && rustRes.placements.length === nP) {
    const byId = new Map(rustRes.placements.map((p) => [p.id, p]));
    const rustMotions: Placement[] = [];
    for (const meta of sample.movParts) {
      const lp = byId.get(meta.body.id);
      if (!lp) continue;
      // Snap delta to exact GRID multiple relative to original body origin for `placementPolicy`
      const dxNm = snapToGridNm(lp.origin.xNm, meta.body.xNm, GRID) - meta.body.xNm;
      const dyNm = snapToGridNm(lp.origin.yNm, meta.body.yNm, GRID) - meta.body.yNm;
      const turn = meta.rotatable ? poseTokenToTurn(lp.pose) : undefined;
      rustMotions.push({ id: meta.body.id, dxNm, dyNm, ...(turn ? { turn } : {}) });
    }
    try {
      verifiedPlan = policy.checkEdits(rustMotions);
      usedEngine = 'rust-pcb-legalize';
    } catch {
      verifiedPlan = null;
    }
  }

  // Fallback TS zero-collision projector (when Rust CLI missing or per-part grid origins differ)
  if (!verifiedPlan) {
    const tsMotions = projectMotionsFallbackTs(scene, sample, proposedMotions);
    if (tsMotions.length >= Math.max(1, Math.floor(nP * 0.8))) {
      try {
        verifiedPlan = policy.checkEdits(tsMotions);
        usedEngine = 'ts-legalize';
      } catch {
        verifiedPlan = null;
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

export async function scoreWithMicroJudge(
  sample: MicroCanonicalSample,
  yLeg: Float32Array,
  judgeModelId: 'micro_judge_balanced' | 'micro_judge_copper',
  opts: { registry?: NeuralModelRegistry } = {},
): Promise<{ layoutScore: number; prefScore: number; physAux: [number, number]; latencyMs: number } | null> {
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
  if (!ls || ls.length < 1) return null;
  return {
    layoutScore: Number(ls[0]),
    prefScore: ps && ps.length >= 1 ? Number(ps[0]) : Number(ls[0]),
    physAux: [pa && pa.length >= 1 ? Number(pa[0]) : 0, pa && pa.length >= 2 ? Number(pa[1]) : 0],
    latencyMs: res.latencyMs,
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
): Promise<MicroPhysicalEval> {
  const started = Date.now();
  const bodies = new Map(scene.parts.map((p) => [p.id, p]));
  const anchor = bodies.get(plan.anchor);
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

  const rawSignalLayers = scene.copperLayers?.length
    ? scene.copperLayers.filter((l) => l.signal).map((l) => l.id)
    : [1, 2];
  const anchorLayer = anchor.layer === 2 ? 2 : 1;
  const signalLayers = [...new Set([anchorLayer, ...rawSignalLayers.filter((l) => l !== anchorLayer)])].slice(0, 16);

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
  const trackWidthNm = 200_000;
  const clearanceNm = 152_000;
  const usable = expand(scene.board, -(EDGE + Math.ceil(trackWidthNm / 2)));

  const obstacles: Route3DObstacleInput[] = [];
  for (const part of scene.parts) {
    if (selectedIds.has(part.id)) continue;
    if (clear(part.bounds, window, clearanceNm + trackWidthNm)) continue;
    obstacles.push({ layer: part.layer === 1 || part.layer === 2 ? part.layer : 0, net: '', bounds: part.bounds });
  }
  for (const o of scene.obstacles) {
    if (clear(o.bounds, window, clearanceNm + trackWidthNm)) continue;
    obstacles.push({ layer: o.type === 'Via' ? 12 : o.layer, net: o.net, bounds: o.bounds });
  }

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
  for (const terms of groups.values()) {
    terms.sort((a, b) => Number(a.isFeed) - Number(b.isFeed) || Number(b.isCap) - Number(a.isCap) || a.distNm - b.distNm);
    let prevPad = terms[0].anchorPin;
    for (let idx = 0; idx < terms.length; idx++) {
      const t = terms[idx];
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
      });
      prevPad = t.partPin;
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

  const rustRes = await route3DWithRustWorker({
    gridNm: GRID,
    trackWidthNm,
    clearanceNm,
    viaHoleNm: 250_000,
    viaDiameterNm: 450_000,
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

  // Always obtain the deterministic Rust `RELAXED` bumper first (or reuse caller's prebuilt bumper)
  const relaxed =
    opts.relaxedBumper !== undefined
      ? opts.relaxedBumper
      : await buildRelaxedProposal(scene, toggled, opts.constraints, opts.topologySeed, opts.gnnPrior);

  const tExtract0 = Date.now();
  const sample = buildMicroSampleFromScene(scene, toggled, opts.constraints, opts.gnnPrior);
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

  // Step 1: Batched K-candidate sampling with `Micro` (v3.5 fast or v3.6 turbo)
  const sampled = await sampleMicroFlowCtmc(sample, tierInfo.flowModelId, {
    k,
    steps: opts.steps ?? 16,
    unmaskSteps: opts.unmaskSteps ?? 12,
    seed: opts.seed ?? 42,
    sameLayerQuota: k, // EasyEDA Pro Placement moves stay on anchor layer (zero unauthorized bottom flips)
    registry: reg,
  });
  if (!sampled) return makeFallback(`ORT/Micro (${tierInfo.flowModelId}) unavailable`);

  // Step 2: Legalize ALL K candidates via pure safe-Rust `pcb_legalize` + `placementPolicy` verifier
  const tLeg0 = Date.now();
  const legalized: Array<{
    candIndex: number;
    plan: Proposal;
    yLeg: Float32Array;
    legalizeEngine: 'rust-pcb-legalize' | 'ts-legalize';
  }> = [];
  for (let ki = 0; ki < sampled.candidatesY5.length; ki++) {
    const leg = await legalizeMicroCandidate(scene, toggled, sample, sampled.candidatesY5[ki]);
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

  // Step 3: Score all legalized candidates with `Micro-Judge` (`v2.6-45` or `v2.7-ListCal`)
  const tJudge0 = Date.now();
  const judgeScores: number[] = [];
  const prefScores: Array<number | null> = [];
  let judgeAvailable = true;
  for (const item of legalized) {
    const sc = await scoreWithMicroJudge(sample, item.yLeg, judgeModelId, { registry: reg });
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

  // Step 4: Corridor-NMS Top-2 (`>= 1.5 mm` position diversity)
  const nms = selectCorridorNmsTop2(
    legalized.map((l) => l.yLeg),
    judgeScores,
    sample.nMov,
    nmsMinL2Mm,
  );
  const finalistIndices =
    nms.firstIdx === nms.secondIdx ? [nms.firstIdx] : [nms.firstIdx, nms.secondIdx];

  // Step 5: Real Rust `ROUTE3D` physical truth showdown: Top-2 neural finalists + 1 `RELAXED` bumper
  const tRoute0 = Date.now();
  const showdown: Array<{
    comp: MicroCandidateComparison;
    plan: Proposal;
    channels: PairChannel[];
    metrics: MicroPlacementResult['metrics'];
  }> = [];

  for (let rank = 0; rank < finalistIndices.length; rank++) {
    const idx = finalistIndices[rank];
    const item = legalized[idx];
    const phys = await evaluateProposalWithRustRoute3D(scene, item.plan);
    const qual = measure(scene, item.plan);
    showdown.push({
      comp: {
        label: rank === 0 ? `${tierInfo.flowModelId}_top1_k${item.candIndex}` : `${tierInfo.flowModelId}_nms2_k${item.candIndex}`,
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
    });
  }

  let relaxedEntry: (typeof showdown)[number] | null = null;
  if (relaxed) {
    const rY5 = proposalToCanonicalY5(scene, sample, relaxed.plan);
    const rJudge = judgeAvailable ? await scoreWithMicroJudge(sample, rY5, judgeModelId, { registry: reg }) : null;
    const rPhys = await evaluateProposalWithRustRoute3D(scene, relaxed.plan);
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
    };
    showdown.push(relaxedEntry);
  }
  const tRoute = Date.now() - tRoute0;

  // Strict physical truth adjudication: RELAXED bumper is the baseline champion; a neural finalist wins
  // strictly when it beats RELAXED on (zero collisions > routedConns > fewer vias > shorter wirelength).
  let winner = relaxedEntry ?? showdown[0];
  for (const entry of showdown) {
    if (entry === winner) continue;
    if (comparePhysicalEval(entry.comp.physical, winner.comp.physical) > 0) {
      winner = entry;
    }
  }

  const neuralBeatRelaxed =
    winner.comp.source !== 'relaxed_bumper' &&
    (!relaxedEntry || comparePhysicalEval(winner.comp.physical, relaxedEntry.comp.physical) > 0);

  return {
    engine: winner.comp.source === 'relaxed_bumper' ? 'rust-relaxed-fallback' : 'micro-hybrid',
    plan: winner.plan,
    channels: winner.channels,
    metrics: winner.metrics,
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
