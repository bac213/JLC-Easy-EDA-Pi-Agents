import { getNeuralModelRegistry, type NeuralModelRegistry } from '../../ml/modelRegistry.js';
import {
  makeRng,
  makeTsEmbedding,
  maskedSoftmax8,
  MICRO_COND_DIM_FLOW,
  MICRO_MASK_POSE_TOKEN,
  MICRO_MU_OUTWARD,
  MICRO_NUM_POSE_TOKENS,
  MICRO_NUM_RELATIONS,
  MICRO_SIGMA_XY,
  MICRO_T_EMBED_DIM,
  MICRO_TS_EMBED_DIM,
  type MicroCanonicalSample,
  type MicroTierEffective,
  type MicroTierRequest,
  TEMPS_XY_BASE,
  TEMPS_Z_BASE,
  zRelToCosSinLayer,
} from './constantsAndTypes.js';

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
