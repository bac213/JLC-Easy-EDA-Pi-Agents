// Thin barrel re-exporting the public surface of edaSchematicWriteService.
// Implementation lives in ./sch-write/*.ts (pure structural split, strict DAG).

export { classifyPowerOrGroundNet } from './schNetClassifier.js';
export { ensureTargetSchematicPage } from './edaInspectService.js';
export {
  clearDraftBlueprintCache,
  getCachedDraftBlueprint,
  resolveDraftPageCacheKey,
  type CachedPageDraftBlueprint,
} from './sch-write/blueprintCache.js';
export {
  analyzeHorizontalPinCrowding,
  buildShortFlagResolvedDevice,
  collectPageGeometryContext,
  computeSuggestedPreviewStart,
  extractRawWireSegments,
  isShortFlagSpec,
  resolvePassiveDisplayName,
  SHORT_CIRCUIT_FLAG_GEOMETRY,
  SHORT_CIRCUIT_FLAG_LCSC,
  SHORT_CIRCUIT_FLAG_UUID,
  type HorizontalPinCrowdingInfo,
  type PinAlignSpec,
  type PinLocation,
  type PlaceComponentInput,
  type PlaceSchematicInput,
  type PlacedItemResult,
  type ResolvedDeviceInfo,
  type SuggestedStartHint,
} from './sch-write/geometryAndDevices.js';
export { placeSchematicComponents } from './sch-write/placeService.js';
export {
  buildBatchWireNetGroups,
  createNetPortWithVisibleName,
  detectObjectiveVisualOverlaps,
  ensureNameShowingNetPortBindings,
  estimateFlagBBox,
  estimatePortBBox,
  expandMultiPinSignalNets,
  flagIdentFromKind,
  flagRotationAlongWire,
  inferPortWireDir,
  netPortDeviceHidesName,
  normalizeManualWireChains,
  portRotationAlongWire,
  pruneDeadStubSegmentsFromPolyline,
  readPhysicalPinGroups,
  shouldAutoLabelLocalDirectNet,
  type BatchWireNetGroupResult,
  type ConnectSchematicInput,
  type FlagSpecInput,
  type ManualWireSpec,
  type ObjectiveVisualOverlapInput,
  type PortSpecInput,
  type SignalNetSpecInput,
  type SnappedWireAxisSegment,
  type WireSpecInput,
} from './sch-write/wireNormalize.js';
export { connectSchematicNets } from './sch-write/connectService.js';
export {
  editSchematicPrimitives,
  inferNetFlagIdentification,
  inferNetPortDirection,
  moveOrModifyNetFlagOrPort,
  type EditSchematicInput,
} from './sch-write/editService.js';
