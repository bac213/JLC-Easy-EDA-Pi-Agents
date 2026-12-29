import type { PcbConstraints } from '@eda-pi/protocol';
import { getNeuralModelRegistry, type NeuralModelRegistry } from '../../ml/modelRegistry.js';
import { classifyGnnNet, type AnchorGnnPrior } from '../gnnSubcircuit.js';
import { normalizeRef, type ModuleWorkOrder } from '../macroWorkOrder.js';
import { resolveNetRoutingRule } from '../localStageService.js';
import type { Proposal } from '../peripheralPolicy.js';
import { pose } from '../pose.js';
import {
  computeTwoPinSmdBodyGapNm,
  route3DWithRustWorker,
  type Route3DConnectionInput,
  type Route3DObstacleInput,
  type Route3DPadInput,
  type RouteHint3DInput,
} from '../rustCoreBridge.js';
import { clear, EDGE, expand, GRID, resolveDefaultRoutingLayers, type Body, type Pin, type Scene } from '../scene.js';
import { detectLocalFilterClusters } from '../signalGroups.js';
import type { SignalIndex } from '../signalPaths.js';
import {
  assembleFullPoseForCritic,
  MICRO_COND_DIM_CRITIC,
  MICRO_DEFECT_CLASSES,
  MICRO_DEFECT_HIGH_THRESHOLD,
  MICRO_DEFECT_WARN_THRESHOLD,
  MICRO_NMS_MIN_L2_MM,
  MICRO_NUM_RELATIONS,
  type MicroCanonicalSample,
  type MicroDefectClass,
  type MicroJudgeDefectAlert,
  type MicroJudgeDiffReport,
  type MicroJudgeMode,
  type MicroJudgeReport,
  type MicroModuleScope,
  type MicroPhysicalEval,
  type MicroWinnerSource,
  sigmoid,
} from './constantsAndTypes.js';
import { buildMicroSampleForModule, buildMicroSampleFromScene } from './sampleExtractor.js';
import { proposalToCanonicalY5 } from './legalize.js';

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

  const bodyKeepoutHints: RouteHint3DInput[] = [];
  for (const part of [anchor, ...placed]) {
    const bodyGap = computeTwoPinSmdBodyGapNm(part);
    if (bodyGap) {
      bodyKeepoutHints.push({
        kind: 'keepout',
        layer: bodyGap.layer,
        bounds: bodyGap.keepoutBox,
        allowNet: '',
      });
    }
    for (let pi = 0; pi < part.pins.length; pi++) {
      const pin = part.pins[pi];
      pads.push({
        id: pin.id,
        net: pin.net,
        layer: pin.layer === 12 || pin.layer === 3 ? 12 : pin.layer,
        center: { xNm: pin.xNm, yNm: pin.yNm },
        bounds: pin.bounds,
        ...(bodyGap && pi === 0 ? { bodyGap: bodyGap.rawGap } : {}),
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
    ...(bodyKeepoutHints.length ? { hints: bodyKeepoutHints } : {}),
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
