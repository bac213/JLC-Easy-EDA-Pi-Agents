/**
 * Schematic Neural Advisor — integrates `Draft` (`SchLayoutGPS v3.5`, `oxme.draft.v2`) and
 * `Draft-Judge` (`SchCriticGNN v4`, `oxme.draft_judge.v1`).
 *
 * Feature construction & output decoding strictly mirror `E:\oxme\src\core\draft\v4_sch_features.py`:
 *   - `sch_schema.py`         : 12 component categories, universal power/GND/neg-rail net classifier,
 *                               5 pin-axis intents, 3 net policies, 6 critic defect modes
 *   - `v4_sch_features.py`    : bipartite Component+Net graph -> `node_feats[N,52]` (44 base + 8 label/flag occupancy),
 *                               `pin_side_feats[N,12]`, `adj[8,N,N]`, 12-grid symmetric spacing decoding
 *   - `extract_critic_graph_v4`: placed Component geometry graph (canonical Y-down mm, canonical text bboxes,
 *                               pin-pitch-normalized body size, pin-endpoint-aware `wtb`, sheet-centered grid residual)
 *                               -> `geom_node_feats[N,36]`, `geom_adj[5,N,N]`
 *   - `sch_compiler.py`       : acyclic block merge, flow ordering, slot spacing decoding, Top-K worst component ranking
 *
 * Coordinate conversion contract:
 *   EasyEDA Pro schematic uses 10-mil units with +X right, +Y UP (1 unit = 0.254 mm, 10 units = 2.54 mm = SCH_GRID_MM).
 *   `Draft` uses symbol-intrinsic pin sides (L/R/T/B) and is 100% placement-coordinate invariant (G5 invariant).
 *   `Draft-Judge` was trained in canonical Y-down mm (+X right, +Y DOWN), so EasyEDA (x, y) converts as:
 *     `x_mm = x_eda * 0.254`, `y_mm = -y_eda * 0.254`, `dir_dy_ydown = -dir_dy_eda`.
 *
 * Graceful degradation: never throws; returns `null` whenever ORT / Python / model weights are unavailable,
 * allowing deterministic schematic placement, audit, and tidy services to proceed unimpeded.
 */

export {
  SCH_CATEGORIES,
  type SchCategory,
  PIN_AXIS_CLASSES,
  type PinAxisIntent,
  NET_POLICY_CLASSES,
  type NetConnectionPolicy,
  ATTACH_SIDES,
  type AttachSide,
  CRITIC_DEFECT_MODES,
  type CriticDefectMode,
  SCH_NODE_FEAT_DIM_V3,
  SCH_NODE_FEAT_DIM,
  SCH_PIN_SIDE_DIM,
  SCH_NUM_RELATIONS,
  CRITIC_NODE_FEAT_DIM,
  CRITIC_NUM_RELATIONS,
  SCH_GRID_MM,
  V4_SLOT_MAX_GRIDS,
  EDA_UNIT_TO_MM,
  classifySchNet,
  classifySchComponent,
  parseSchValueFeatures,
  isPolarizedSchComponent,
  isExplicitSchNetName,
  isBusProtocolSchNet,
  cleanSchNetName,
  decodeSlotSpacingMm,
} from './sch-neural/schema.js';

export {
  type DraftPinInput,
  type DraftComponentInput,
  type DraftNetPinSpec,
  type DraftNetInput,
  type NormalizedDraftNet,
  parseDraftNetPinSpec,
  normalizeDraftNets,
  type WeaveRole,
  type DraftSlotAlignHint,
  type DraftPlannedSlot,
  type DraftMicroBlockPlan,
  type DraftWiringGuide,
  type DraftJudgeAlert,
  type LiveDraftJudgeFeedback,
  type DraftCompiledBlueprint,
  type DraftComponentPrior,
  type DraftNetPrior,
  type DraftBlockSummary,
  type DraftLayoutPrior,
  type DraftBuiltTensors,
} from './sch-neural/draftContracts.js';

export {
  buildDraftTensors,
} from './sch-neural/draftTensors.js';

export {
  checkManualPlacementPolarity,
  runDraftAdvisor,
} from './sch-neural/draftWeaveAndOrder.js';

export {
  type OrthogonalSlotPlannerOptions,
  autoOrient2PinSlots,
  planOrthogonalSlotsFromDraft,
} from './sch-neural/slotPlanner.js';

export {
  compileDraftBlueprintWithJudge,
} from './sch-neural/draftJudge.js';

export {
  type DraftJudgePinInput,
  type DraftJudgeComponentInput,
  type DraftJudgeFlagPortInput,
  type DraftJudgePageInput,
  type DraftJudgeWorstComponent,
  type DraftJudgeReport,
  buildDraftJudgeTensors,
  runDraftJudgeAdvisor,
  translateDraftJudgeAlerts,
  evaluateLiveDraftJudgeFeedback,
} from './sch-neural/criticGnn.js';
