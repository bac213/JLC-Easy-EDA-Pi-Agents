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

export {
  MICRO_COND_DIM_CRITIC,
  MICRO_COND_DIM_FLOW,
  MICRO_NUM_RELATIONS,
  MICRO_NUM_POSE_TOKENS,
  MICRO_MASK_POSE_TOKEN,
  MICRO_T_EMBED_DIM,
  MICRO_TS_EMBED_DIM,
  MICRO_MU_OUTWARD,
  MICRO_SIGMA_XY,
  MICRO_NMS_MIN_L2_MM,
  MICRO_DEFECT_CLASSES,
  MICRO_DEFECT_WARN_THRESHOLD,
  MICRO_DEFECT_HIGH_THRESHOLD,
  makeTsEmbedding,
  zRelToCosSinLayer,
  assembleFullPoseForCritic,
} from './micro-layout/constantsAndTypes.js';
export type {
  MicroDefectClass,
  MicroTierRequest,
  MicroTierEffective,
  MicroJudgeMode,
  MicroWinnerSource,
  MicroModuleScope,
  MicroPlacerOptions,
  MicroJudgeDefectAlert,
  MicroJudgeReport,
  MicroJudgeDiffReport,
  MicroAlternateCandidate,
  MicroPhysicalEval,
  MicroCandidateComparison,
  MicroPlacementMetadata,
  MicroPlacementResult,
  MicroMovablePartMeta,
  MicroCanonicalSample,
} from './micro-layout/constantsAndTypes.js';
export { buildMicroSampleForModule, buildMicroSampleFromScene } from './micro-layout/sampleExtractor.js';
export { selectMicroTier, sampleMicroFlowCtmc } from './micro-layout/ctmcSampling.js';
export type { MicroSampledBatch } from './micro-layout/ctmcSampling.js';
export { isAutoBottomFlipEligible, proposalToCanonicalY5 } from './micro-layout/legalize.js';
export {
  scoreWithMicroJudge,
  buildMicroJudgeReport,
  evaluateProposalWithMicroJudge,
  diffMicroJudgeReports,
  selectCorridorNmsTop2,
  selectCorridorNmsTopK,
  evaluateProposalWithRustRoute3D,
  compareShowdownCandidate,
  comparePhysicalEval,
} from './micro-layout/judgeAndShowdown.js';
export type { MicroJudgeRawScore } from './micro-layout/judgeAndShowdown.js';
export { buildMicroHybridProposal } from './micro-layout/hybridProposal.js';
