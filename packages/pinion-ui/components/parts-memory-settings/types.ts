export type EmbeddingProvider = "disabled" | "local-onnx" | "openai-compatible";
export type RerankerProvider = "disabled" | "local-onnx" | "rerank-api";
export type OnnxDevice = "auto" | "webgpu" | "dml" | "cpu" | "cuda" | "coreml";
export type TrustLevel = "candidate" | "verified";
export type MemoryTarget = "embedding" | "reranker" | "summarizer";

export interface MemoryConfigView {
  enabled: boolean;
  autoIngestOnSelectionFinalize: boolean;
  defaultTrustOnIngest: TrustLevel;
  rerankSearchParts: boolean;
  maxVectorSpaces: number;
  activeSpaceId: string;
  embedding: {
    provider: EmbeddingProvider;
    apiProvider: string;
    modelId: string;
    baseUrl: string;
    dimensions: number;
    queryPrefix: string;
    docPrefix: string;
    hfEndpoint: string;
    quantization: "fp16" | "int8";
    device: OnnxDevice;
    hasApiKey: boolean;
    apiKeyPreview: string;
  };
  reranker: {
    provider: RerankerProvider;
    apiProvider: string;
    modelId: string;
    baseUrl: string;
    hfEndpoint: string;
    topK: number;
    device: OnnxDevice;
    hasApiKey: boolean;
    apiKeyPreview: string;
  };
  summarizer: {
    enabled: boolean;
    provider: string;
    modelId: string;
    baseUrl: string;
    hasApiKey: boolean;
    apiKeyPreview: string;
  };
}

export interface InheritedInfo {
  providers: Record<string, boolean>;
  providerBaseUrls?: Record<string, string>;
  embeddingProvider?: string | null;
  embeddingProviderKey?: boolean;
  rerankerProvider?: string | null;
  rerankerProviderKey?: boolean;
  summarizerProvider?: string;
  summarizerProviderKey?: boolean;
  siliconflowKey?: boolean;
  openaiKey?: boolean;
  openrouterKey?: boolean;
  deepseekKey?: boolean;
  zaiKey?: boolean;
  mistralKey?: boolean;
  jinaKey?: boolean;
  cohereKey?: boolean;
}

export interface RemoteModelOption {
  id: string;
  embedding?: boolean;
  reranker?: boolean;
  chat?: boolean;
  recommended?: boolean;
}

export interface EntityMissingBreakdown {
  part: number;
  module: number;
  lesson: number;
  part_series: number;
  total: number;
}

export interface MemorySpaceInfo {
  space_id: string;
  provider: string;
  model_id: string;
  dim: number;
  quant: string;
  vectors: number;
  part_vectors?: number;
  series_vectors?: number;
  module_vectors?: number;
  lesson_vectors?: number;
  entity_vectors?: number;
  blob_bytes?: number;
  missing?: EntityMissingBreakdown;
  last_used_at: number;
  created_at: number;
}

export interface UnifiedReindexBreakdownItem {
  total: number;
  done: number;
  embedded: number;
  skipped: number;
}

export interface UnifiedReindexJobView {
  status: "idle" | "running" | "done" | "error";
  phase?: "idle" | "parts" | "modules" | "lessons" | "series" | "done";
  spaceId?: string;
  total: number;
  done: number;
  embedded: number;
  skipped: number;
  breakdown?: {
    part?: UnifiedReindexBreakdownItem;
    module?: UnifiedReindexBreakdownItem;
    lesson?: UnifiedReindexBreakdownItem;
    part_series?: UnifiedReindexBreakdownItem;
  };
  seriesNote?: string;
  startedAt?: number;
  finishedAt?: number;
  elapsedMs?: number;
  error?: string;
}

export interface MemoryStatsView {
  memoryDir?: string;
  coreDbPath?: string;
  vectorDbPath?: string;
  dbBytes?: number;
  coreDbBytes?: number;
  vectorDbBytes?: number;
  totalBytes?: number;
  totalParts?: number;
  totalPrivateParts?: number;
  totalCatalogParts?: number;
  totalSeries?: number;
  totalModules?: number;
  totalLessons?: number;
  byTrust?: Record<string, number>;
  blacklisted?: number;
  spaces?: MemorySpaceInfo[];
  activeSpaceId?: string;
  configuredSpaceId?: string;
  missingVectorsForActiveSpace?: number;
  missingByEntityForActiveSpace?: EntityMissingBreakdown;
  seriesRefsCount?: number;
  catalogDbPath?: string;
  catalogDbBytes?: number;
  catalogPartsCount?: number;
  catalogSeriesCount?: number;
  missingCatalogSeriesForActiveSpace?: number;
  unifiedReindexJob?: UnifiedReindexJobView;
  catalogReindexJob?: UnifiedReindexJobView;
}

export interface LocalModelsCached {
  embedding: boolean;
  reranker: boolean;
  cacheDir: string;
}

export interface TestResult {
  ok: boolean;
  warning?: boolean;
  message: string;
}

export interface MergePackageResult {
  ok: boolean;
  filename?: string;
  insertedParts?: number;
  updatedParts?: number;
  skippedParts?: number;
  mergedPrivateParts?: number;
  mergedFacts?: number;
  mergedModules?: number;
  mergedLessons?: number;
  mergedSeries?: number;
  mergedVectors?: number;
  error?: string;
}

export interface ExportPrivateResult {
  ok: boolean;
  path?: string;
  filename?: string;
  bytes?: number;
  counts?: {
    parts?: number;
    attrs?: number;
    facts?: number;
    modules?: number;
    lessons?: number;
  };
  data_base64?: string;
  error?: string;
}

export interface ServicePreset {
  id: string;
  zh: string;
  en: string;
  authProvider: string | null;
  defaultBaseUrl: string;
  defaultModel: string;
  defaultDim?: number;
  modelPresets: readonly string[];
}

export type MaintenanceAction =
  | "unified_reindex"
  | "unified_reindex_force"
  | "compact"
  | "prune_spaces"
  | "restore_seed";

export interface SaveConfigPatch {
  clearEmbeddingApiKey?: boolean;
  clearRerankerApiKey?: boolean;
  clearSummarizerApiKey?: boolean;
  activeSpaceId?: string;
  embeddingOverride?: Partial<MemoryConfigView["embedding"]>;
  feedbackMsg?: string;
}
