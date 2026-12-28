import { getNeuralModelRegistry } from '../../ml/modelRegistry.js';
import type { PairChannel } from '../pairedPlacement.js';
import { placementPolicy, validateProposalAgainstWorkOrder, type Proposal } from '../peripheralPolicy.js';
import { measure } from '../placementQuality.js';
import { buildRelaxedProposal } from '../relaxedPlan.js';
import type { Scene } from '../scene.js';
import {
  MICRO_NMS_MIN_L2_MM,
  type MicroAlternateCandidate,
  type MicroCandidateComparison,
  type MicroJudgeMode,
  type MicroJudgeReport,
  type MicroPlacementResult,
  type MicroPlacerOptions,
} from './constantsAndTypes.js';
import { buildMicroSampleForModule, buildMicroSampleFromScene } from './sampleExtractor.js';
import { sampleMicroFlowCtmc, selectMicroTier } from './ctmcSampling.js';
import {
  type BottomFlipPolicyMode,
  fastDampedProjectCandidateY5,
  HIGH_PIN_IC_ANCHOR_REF_RE,
  isMovPartBottomFlipEligible,
  legalizeMicroCandidate,
  proposalToCanonicalY5,
} from './legalize.js';
import {
  buildMicroJudgeReport,
  compareShowdownCandidate,
  evaluateProposalWithRustRoute3D,
  type MicroJudgeRawScore,
  scoreWithMicroJudge,
  selectCorridorNmsTopK,
} from './judgeAndShowdown.js';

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
