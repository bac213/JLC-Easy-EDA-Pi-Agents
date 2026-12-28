export {
  LCSC_ID_RE,
  PRIVATE_PART_SQL_PREDICATE,
  computePartContentHash,
  isValidLcscId,
  normalizeLcscId,
  type DatasheetFactRecord,
  type EmbeddingSpaceInfo,
  type EntityMissingBreakdown,
  type EntityVectorType,
  type ExportPrivateAssetsResult,
  type IndexableLessonRow,
  type IndexableModuleRow,
  type IndexableSeriesRow,
  type KnowledgePackageMergeReport,
  type ListPartsFilter,
  type PartCandidate,
  type PartCatalogEnrichment,
  type PartMemoryRecord,
  type PartProjectUsage,
  type PartUpsertInput,
  type PartUpsertResult,
  type PartsLibraryTier,
  type PartsMemorySearchFilters,
  type PartsMemoryStats,
  type PartsSearchScope,
  type RestoreSeedVectorsResult,
  type SemanticHashValues,
  type UnifiedReindexBreakdownItem,
  type UnifiedReindexJob,
} from './parts-memory/typesAndHelpers.js';

export {
  buildCjkBigrams,
  buildCompactFtsText,
  buildFtsMatchExpressions,
  buildPartDocumentText,
  buildPartSearchText,
  buildUnifiedPartFtsText,
  cosineSimilarity,
  decodeFloat16,
  decodeInt8,
  decodeVector,
  encodeFloat16,
  encodeInt8,
  refreshPartFtsRow,
  tokenizeFtsQuery,
  type QuantizedInt8,
} from './parts-memory/vectorAndFts.js';

export {
  CORE_PRAGMAS,
  UNIFIED_CORE_SCHEMA,
  resolveDefaultVectorSeedPath,
  type SeriesVectorRef,
} from './parts-memory/schema.js';

export { mergeBusinessDatabase } from './parts-memory/mergeDb.js';
export { ensureUnifiedCoreSchemaAndMigrate } from './parts-memory/migrate.js';
export { PartsMemoryStore } from './parts-memory/store.js';
