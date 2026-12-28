export {
  computeNetlistFingerprint,
  diffNetlistFingerprints,
  findSimilarNetName,
  levenshteinDistance,
  shiftWireLine,
  type NetlistDiffResult,
  type NetlistFingerprint,
  type PinConnectivityEntry,
} from './eda-audit-tidy/helpers.js';
export {
  discoverClusters,
  type BlueprintModuleRef,
  type ClusterDiscoveryResult,
  type DiscoverClustersInput,
  type DiscoveredCluster,
  type PageFlagPortItem,
  type PagePolygonItem,
  type PageRectItem,
  type PageTextItem,
  type PageWireItem,
  type TidyGroupBy,
} from './eda-audit-tidy/clusterDiscovery.js';
export {
  computePinFirstGridOffset,
  planHomingAndReflow,
  type ClusterLayoutBox,
  type GridAlignmentPlan,
  type PlannedClusterMove,
  type ReflowPlanResult,
} from './eda-audit-tidy/gridAndReflow.js';
export {
  compareBlueprintsWithNetlist,
  type BlueprintDiffResult,
} from './eda-audit-tidy/snapshotAndDiff.js';
export {
  analyzeElectricalIntent,
  auditSchematic,
  computeSchematicAuditVerdict,
  detectUnnamedVoltagePowerRails,
  type AuditPageFlagRecord,
  type AuditSchematicInput,
  type ElectricalIntentIssue,
  type SchematicAuditVerdict,
} from './eda-audit-tidy/audit.js';
export {
  runSchematicReannotation,
  type ReannotatePlanEntry,
  type ReannotateResult,
} from './eda-audit-tidy/reannotate.js';
export {
  tidySchematic,
  type TidyOperation,
  type TidySchematicInput,
} from './eda-audit-tidy/tidy.js';
