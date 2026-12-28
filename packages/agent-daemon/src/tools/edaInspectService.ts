/**
 * Barrel re-export for EasyEDA schematic/project inspection, netlist, DRC, render, and pin tools.
 * Implementations live under `./eda-inspect/` with a strict acyclic import graph.
 */
export {
  getParsedNetlist,
  fetchAllSchematicComponents,
  fetchAllSchematicWires,
  clearNetlistCache,
} from './eda-inspect/netlist.js';
export type {
  ParsedComponent,
  ParsedNetPin,
  ParsedNetlist,
} from './eda-inspect/netlist.js';
export {
  getProjectOverview,
  CanvasLockCancelledError,
  CanvasLockBusyError,
  createCanvasMutex,
} from './eda-inspect/overviewAndLock.js';
export type {
  CanvasMutexOptions,
  CanvasMutexSnapshot,
  CanvasMutexFn,
} from './eda-inspect/overviewAndLock.js';
export {
  waitForProjectTreeReady,
  waitForSchematicDocsConsistent,
  waitForSchematicPageInTree,
  renameSchematicPageVerified,
  DEFAULT_NEW_PAGE_PROPERTIES,
  isTitleBlockDataReady,
  configureSchematicPageProperties,
  ensureOrCreateSchematicPage,
  ensureTargetSchematicPage,
  resolveSourcePageIdentity,
  collectSchematicPlacementsReadOnly,
} from './eda-inspect/pages.js';
export type {
  SchematicPageTitleBlockFieldPatch,
  SchematicPagePropertiesInput,
  SourcePageIdentity,
  ReadOnlySchPlacement,
} from './eda-inspect/pages.js';
export {
  getSchematicPageSummary,
  queryNetlist,
  runDrcCheck,
} from './eda-inspect/summaryAndDrc.js';
export {
  detectImageMimeTypeStrict,
  isZipBuffer,
  extractZipEntries,
  extractPageImageFromBuffer,
  flattenPngAlphaToWhite,
  renderSchematicPage,
} from './eda-inspect/renderImage.js';
export {
  getComponentPins,
  buildEdaRpcHint,
} from './eda-inspect/pinsAndHints.js';
