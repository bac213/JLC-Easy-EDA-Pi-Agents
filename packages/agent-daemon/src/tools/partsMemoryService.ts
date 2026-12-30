import fs from 'node:fs';
import path from 'node:path';
import type { CircuitYaml } from '@eda-pi/protocol';
import type { PartSearchResult } from './partsService.js';
import { resolveMemoryDir,
  clearToolsConfigCache,
  readToolsConfig,
  resolveEmbeddingBaseUrl,
  resolveMemorySummarizerApiKey,
  resolveMemorySummarizerBaseUrl,
  resolvePiHomeDir,
  resolveRerankerBaseUrl,
  resolveSummarizerConfig,
  updateMemoryToolsConfig,
  type PartTrustLevel,
  type PartsMemoryConfig,
  type ToolsConfig,
} from './toolsConfig.js';
import {
  PartsMemoryStore,
  buildPartDocumentText,
  isValidLcscId,
  normalizeLcscId,
  type DatasheetFactRecord,
  type ExportPrivateAssetsResult,
  type KnowledgePackageMergeReport,
  type ListPartsFilter,
  type PartCandidate,
  type PartCatalogEnrichment,
  type PartMemoryRecord,
  type PartUpsertInput,
  type PartsMemorySearchFilters,
  type PartsMemoryStats,
  type PartsSearchScope,
  type RestoreSeedVectorsResult,
  type SeriesVectorRef,
  type UnifiedReindexJob,
} from './partsMemoryStore.js';
import { extractSeriesMetadata, resolveCatalogPrefixes } from './lcscParamParser.js';
import { LcscCatalogStore } from './lcscCatalogStore.js';
import { LessonSkillStore, reloadLessonSkillStoreIfLoaded } from './lessonSkillStore.js';
import {
  computeEmbeddingSpaceId,
  createEmbeddingDriver,
  createRerankerDriver,
  raceWithBudget,
  resolveApiEndpoint,
  testEmbeddingProvider,
  testRerankerProvider,
  type EmbeddingDriver,
  type ProviderTestResult,
  type RerankerDriver,
} from './partsMemoryProviders.js';
const RRF_K = 60;
const TRUST_BOOST: Record<PartTrustLevel, number> = {
  catalog: 0,
  candidate: 0,
  verified: 0.002,
  pinned: 0.004,
};
const REINDEX_BATCH = 16;
const MAX_SUMMARY_DESIGN_MD_CHARS = 6000;
export interface PartsMemoryServiceOptions {
  memoryDir?: string;
  seedVectorPath?: string;
  seedVectors?: boolean;
  readConfig?: () => ToolsConfig;
  store?: PartsMemoryStore;
  embeddingDriver?: EmbeddingDriver;
  rerankerDriver?: RerankerDriver;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  modelsCacheDir?: string;
}
export interface SearchPartsMemoryOptions {
  query?: string;
  scope?: PartsSearchScope;
  catalog?: string;
  package?: string;
  basic_only?: boolean;
  verified_only?: boolean;
  include_blacklisted?: boolean;
  dedupe_series?: boolean;
  limit?: number;
}
export interface PartsMemorySearchResultItem {
  lcsc_id: string;
  mpn: string;
  brand: string;
  pkg: string;
  package?: string;
  catalog_code?: string;
  catalog_name?: string;
  series_id?: string;
  stock?: number | null;
  unit_price?: number | null;
  description?: string;
  datasheet_url?: string;
  params?: Record<string, string>;
  datasheet_facts?: DatasheetFactRecord[];
  value: string;
  library_type: string;
  trust_level: PartTrustLevel;
  blacklisted?: boolean;
  eda_device_uuid?: string;
  datasheet_path?: string;
  use_count: number;
  pins: Record<string, string>;
  tags: string[];
  notes: string;
  summary: string;
  projects: PartMemoryRecord['projects'];
  score: number;
  vector_score?: number;
  rerank_score?: number;
  match_sources: string[];
  pitfall_warning?: string;
}
export interface SearchPartsMemoryResult {
  ok: boolean;
  disabled?: boolean;
  query?: string;
  scope?: PartsSearchScope;
  total: number;
  results: PartsMemorySearchResultItem[];
  degraded_reason?: string[];
  space_id?: string;
  reranked?: boolean;
  embedding_provider?: string;
  reranker_provider?: string;
  error?: string;
}
export interface IngestSelectionArtifactInput {
  cwd: string;
  taskId: string;
  projectName: string;
  circuit: CircuitYaml;
  designMd?: string;
  metaLookup?: (lcscId: string) => PartSearchResult | undefined;
}
export interface IngestSelectionArtifactResult {
  ok: boolean;
  count: number;
  lcsc_ids: string[];
  skipped: number;
  error?: string;
}
export interface ReindexStatus {
  inProgress: boolean;
  processed: number;
  total: number;
  lastError: string | null;
  spaceId?: string;
}
interface AggregatedComponent {
  lcsc_id: string;
  refs: string[];
  notes: string[];
  pins: Record<string, string>;
  eda_device_uuid?: string;
  part?: string;
  value?: string;
  pkg?: string;
}
function formatError(err: unknown): string {
  if (err instanceof Error) return err.message || String(err);
  return String(err);
}
function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(Math.round(n), min), max);
}
function readProjectNameFromDir(dir: string): string {
  try {
    const metaPath = path.join(dir, '.eda-project.json');
    if (fs.existsSync(metaPath)) {
      const raw = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as Record<string, unknown>;
      if (typeof raw.name === 'string' && raw.name.trim()) return raw.name.trim();
    }
  } catch {
    // ignore
  }
  try {
    const planPath = path.join(dir, '.eda-agent', 'plan.yaml');
    if (fs.existsSync(planPath)) {
      const text = fs.readFileSync(planPath, 'utf8');
      const m = /^project:\s*(.+)$/m.exec(text);
      if (m && m[1].trim()) return m[1].trim().replace(/^['"]|['"]$/g, '');
    }
  } catch {
    // ignore
  }
  return path.basename(dir);
}
export type HybridEntityType = 'part_series' | 'module' | 'lesson';

export interface HybridEntityDoc<T> {
  id: string;
  partitionKey?: string;
  contentHash: string;
  docText: string;
  item: T;
}

export interface HybridEntityRankOptions<T> {
  entityType: HybridEntityType;
  query: string;
  /** 已经过 stage/domain/catalog 等硬过滤的候选全集（用于按需增量向量化及纯语义向量召回） */
  corpus: Array<HybridEntityDoc<T>>;
  /** FTS5 初筛命中及原始归一化分数（0..1） */
  ftsHits: Array<{ id: string; score: number }>;
  /** 可选分区键（库 2 part_series 必须传 catalog_code 做强隔离） */
  partitionKey?: string;
  limit?: number;
  /** Reranker 生效时的硬阈值闸（如 dispatch-recall 传 0.55，低于阈值返回 0 条） */
  rerankThreshold?: number;
  /** Reranker 禁用或降级时的兜底分数门槛（如 0.45） */
  fallbackMinScore?: number;
  /**
   * 单次查询最多懒向量化多少条缺失/变更实体，避免冷启动卡顿。
   * P1-B2：未显式指定时 local-onnx 默认 12（对齐蒸馏包），其余 provider 默认 48。
   */
  maxLazyEmbed?: number;
  /** P1-B2：精排上限；未显式指定时 local-onnx 默认 min(max(limit*2,8),10)。 */
  rerankTopM?: number;
  /** P1-B2：query + 懒 embedding 总软超时预算（默认 local-onnx 10000ms，其余 15000ms）。 */
  embedBudgetMs?: number;
  /** P1-B2：精排软超时预算（默认 local-onnx 8000ms，其余 12000ms）。 */
  rerankBudgetMs?: number;
}

export interface HybridEntityHit<T> {
  id: string;
  item: T;
  score: number;
  sources: string[];
  rerank_score?: number;
}

export interface HybridEntityRankResult<T> {
  results: Array<HybridEntityHit<T>>;
  /** P1-B2：本次实际生效的限额/预算（便于排查降级）。 */
  applied_limits?: {
    max_lazy_embed: number;
    rerank_top_m: number;
    embed_budget_ms: number;
    rerank_budget_ms: number;
  };
  space_id?: string;
  reranked: boolean;
  embedded_count: number;
  degraded_reason?: string[];
}

function calibrateRerankScore(raw: number, provider: string): number {
  if (!Number.isFinite(raw)) return 0;
  // local-onnx (gte-multilingual-reranker-base) 输出原始 logit，需经 sigmoid 映射至 [0,1] 概率空间；
  // rerank-api / 测试桩若已在 [0,1] 区间则保持原值。
  if (provider === 'local-onnx' || raw < 0 || raw > 1) {
    return 1 / (1 + Math.exp(-raw));
  }
  return raw;
}

function makeIdleUnifiedReindexJob(): UnifiedReindexJob {
  return {
    status: 'idle',
    phase: 'idle',
    total: 0,
    done: 0,
    embedded: 0,
    skipped: 0,
    breakdown: {
      part: { total: 0, done: 0, embedded: 0, skipped: 0 },
      module: { total: 0, done: 0, embedded: 0, skipped: 0 },
      lesson: { total: 0, done: 0, embedded: 0, skipped: 0 },
      part_series: { total: 0, done: 0, embedded: 0, skipped: 0 },
    },
  };
}

function cloneUnifiedReindexJob(job: UnifiedReindexJob): UnifiedReindexJob {
  return {
    ...job,
    breakdown: {
      part: { ...job.breakdown.part },
      module: { ...job.breakdown.module },
      lesson: { ...job.breakdown.lesson },
      part_series: { ...job.breakdown.part_series },
    },
  };
}

function isLocalEndpointUrl(rawUrl: string | null | undefined): boolean {
  if (!rawUrl) return false;
  try {
    const u = new URL(rawUrl);
    const h = u.hostname.toLowerCase();
    return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]';
  } catch {
    return /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])/i.test(rawUrl);
  }
}

export class PartsMemoryService {
  private readonly store: PartsMemoryStore;
  private readonly opts: PartsMemoryServiceOptions;
  private embeddingDriver: EmbeddingDriver | null = null;
  private embeddingSignature = '';
  private rerankerDriver: RerankerDriver | null = null;
  private rerankerSignature = '';
  private unifiedReindexJob: UnifiedReindexJob = makeIdleUnifiedReindexJob();
  private unifiedReindexPromise: Promise<UnifiedReindexJob> | null = null;
  private catalogReindexJob: NonNullable<PartsMemoryStats['catalogReindexJob']> = {
    status: 'idle',
    total: 0,
    done: 0,
    embedded: 0,
    skipped: 0,
  };
  private catalogReindexPromise: Promise<void> | null = null;
  private reindexState: ReindexStatus = {
    inProgress: false,
    processed: 0,
    total: 0,
    lastError: null,
  };
  constructor(opts: PartsMemoryServiceOptions = {}) {
    this.opts = opts;
    this.store =
      opts.store ??
      new PartsMemoryStore({
        memoryDir: opts.memoryDir,
        seedVectorPath: opts.seedVectorPath,
        seedVectors: opts.seedVectors,
      });
  }
  get memoryDir(): string {
    return this.store.memoryDir;
  }
  getConfig(): ToolsConfig {
    if (this.opts.readConfig) return this.opts.readConfig();
    clearToolsConfigCache();
    return readToolsConfig();
  }
  getMemoryConfig(): PartsMemoryConfig {
    return this.getConfig().memory;
  }
  getStore(): PartsMemoryStore {
    return this.store;
  }
  private providerOpts(): { fetchImpl?: typeof fetch; timeoutMs?: number; modelsCacheDir?: string } {
    return {
      ...(this.opts.fetchImpl ? { fetchImpl: this.opts.fetchImpl } : {}),
      ...(this.opts.timeoutMs ? { timeoutMs: this.opts.timeoutMs } : {}),
      ...(this.opts.modelsCacheDir ? { modelsCacheDir: this.opts.modelsCacheDir } : {}),
    };
  }
  private effectiveEmbeddingCfg(
    emb: PartsMemoryConfig['embedding'],
  ): PartsMemoryConfig['embedding'] {
    const resolvedBase = resolveEmbeddingBaseUrl(emb);
    return resolvedBase ? { ...emb, baseUrl: resolvedBase } : emb;
  }
  private effectiveRerankerCfg(
    rer: PartsMemoryConfig['reranker'],
  ): PartsMemoryConfig['reranker'] {
    const resolvedBase = resolveRerankerBaseUrl(rer);
    return resolvedBase ? { ...rer, baseUrl: resolvedBase } : rer;
  }
  private getEmbeddingDriver(cfg: PartsMemoryConfig): EmbeddingDriver {
    if (this.opts.embeddingDriver) return this.opts.embeddingDriver;
    const eff = this.effectiveEmbeddingCfg(cfg.embedding);
    const signature = JSON.stringify(eff);
    if (!this.embeddingDriver || this.embeddingSignature !== signature) {
      this.embeddingDriver?.dispose();
      this.embeddingDriver = createEmbeddingDriver(eff, this.providerOpts());
      this.embeddingSignature = signature;
    }
    return this.embeddingDriver;
  }
  private getRerankerDriver(cfg: PartsMemoryConfig): RerankerDriver {
    if (this.opts.rerankerDriver) return this.opts.rerankerDriver;
    const eff = this.effectiveRerankerCfg(cfg.reranker);
    const signature = JSON.stringify(eff);
    if (!this.rerankerDriver || this.rerankerSignature !== signature) {
      this.rerankerDriver?.dispose();
      this.rerankerDriver = createRerankerDriver(eff, this.providerOpts());
      this.rerankerSignature = signature;
    }
    return this.rerankerDriver;
  }
  /**
   * 统一解析当前查询应使用的向量空间候选列表（对齐 activeSpaceId / configuredSpaceId / 异量化兼容空间）：
   * - 若用户显式选定了 activeSpaceId 且与当前查询向量维度及模型兼容，优先使用；
   * - 其次使用当前配置的 provider:modelId:dim:quantization 空间；
   * - 最后兼容同一模型的另一种量化空间（int8 <-> fp16）。
   */
  private resolveCandidateSpacesForQuery(
    cfg: PartsMemoryConfig,
    queryVecDim: number,
    activeDtype?: string | null,
  ): { primarySpaceId: string; candidateSpaces: string[] } {
    // P1-B6：spaceId 反映驱动实际加载的 dtype（int8 配置回退 q4 时不再写入 int8 空间）
    const configuredSpaceId = computeEmbeddingSpaceId(cfg.embedding, queryVecDim, activeDtype);
    const candidateSpaces: string[] = [];
    // P1-B6 复审：驱动已报告真实 dtype 时，真实 dtype 空间固定为 primary（写回 / space_id / 持久化都用它），
    // 旧 activeSpaceId 仅作为 secondary 兼容检索候选，避免 q4 查询向量被标记为 int8 空间。
    if (activeDtype) {
      candidateSpaces.push(configuredSpaceId);
    }
    const activePref = cfg.activeSpaceId?.trim();
    if (activePref && !candidateSpaces.includes(activePref)) {
      if (activePref === configuredSpaceId) {
        candidateSpaces.push(activePref);
      } else {
        const meta = this.store.listSpaces().find((s) => s.space_id === activePref);
        if (
          meta &&
          meta.dim === queryVecDim &&
          meta.provider === cfg.embedding.provider &&
          meta.model_id === cfg.embedding.modelId
        ) {
          candidateSpaces.push(activePref);
        }
      }
    }
    if (!candidateSpaces.includes(configuredSpaceId)) {
      candidateSpaces.push(configuredSpaceId);
    }
    const altQuant = cfg.embedding.quantization === 'int8' ? 'fp16' : 'int8';
    const altSpaceId = computeEmbeddingSpaceId(
      { ...cfg.embedding, quantization: altQuant },
      queryVecDim,
    );
    if (!candidateSpaces.includes(altSpaceId)) {
      candidateSpaces.push(altSpaceId);
    }
    return { primarySpaceId: candidateSpaces[0], candidateSpaces };
  }
  /* ---------------------------------------------------------------- *
   * Hybrid retrieval (supports both private scope & full-library RAG)
   * ---------------------------------------------------------------- */
  async searchPartsMemory(opts: SearchPartsMemoryOptions = {}): Promise<SearchPartsMemoryResult> {
    const cfg = this.getMemoryConfig();
    if (!cfg.enabled) {
      return { ok: true, disabled: true, total: 0, results: [] };
    }
    const query = (opts.query ?? '').trim();
    const scope: PartsSearchScope = opts.scope ?? 'private';
    const limit = clampInt(opts.limit, 8, 1, 50);
    const catalogPrefixes = opts.catalog ? resolveCatalogPrefixes(opts.catalog) : [];
    const filters: PartsMemorySearchFilters = {
      scope,
      ...(catalogPrefixes.length > 0 ? { catalog_prefixes: catalogPrefixes } : {}),
      ...(opts.package ? { pkg: opts.package } : {}),
      ...(opts.basic_only ? { basic_only: true } : {}),
      ...(opts.verified_only ? { verified_only: true } : {}),
      ...(opts.include_blacklisted ? { include_blacklisted: true } : {}),
    };
    const degraded: string[] = [];
    const recall = Math.max(limit * 4, 40);

    let ftsCandidates: PartCandidate[] = [];
    try {
      ftsCandidates = this.store.searchFtsCandidates(query, filters, recall);
    } catch (err) {
      degraded.push(`fts: ${formatError(err)}`);
    }

    let lexicalCandidates: PartCandidate[] = [];
    if (query) {
      try {
        lexicalCandidates = this.store.searchLexicalPartCandidates(query, filters, recall);
      } catch (err) {
        degraded.push(`lexical: ${formatError(err)}`);
      }
    }

    let vectorCandidates: PartCandidate[] = [];
    const seriesVectorCandidates: Array<{ part: PartMemoryRecord; score: number }> = [];
    const seriesKeywordCandidates: Array<{ part: PartMemoryRecord; score: number }> = [];
    const vectorScoreById = new Map<string, number>();
    let spaceId: string | undefined;

    const embedding = this.getEmbeddingDriver(cfg);
    if (embedding.provider !== 'disabled' && query) {
      const vectors = await embedding.embed([query], 'query');
      const queryVec = vectors?.[0];
      if (!queryVec || queryVec.length === 0) {
        degraded.push(`vector: ${embedding.lastError ?? 'embedding 未返回向量'}`);
      } else {
        const { primarySpaceId, candidateSpaces } = this.resolveCandidateSpacesForQuery(
          cfg,
          queryVec.length,
          embedding.activeDtype,
        );
        spaceId = primarySpaceId;
        const knownSpaces = this.store.listSpaces();
        if (knownSpaces.some((s) => s.space_id === primarySpaceId)) {
          this.store.touchSpace(primarySpaceId, {
            provider: cfg.embedding.provider,
            modelId: cfg.embedding.modelId,
            dim: queryVec.length,
            quant: cfg.embedding.quantization,
          });
        }
        try {
          for (const sid of candidateSpaces) {
            const hits = this.store.searchVectorCandidates(sid, queryVec, filters, recall);
            if (hits.length > 0) {
              vectorCandidates = hits;
              spaceId = sid;
              for (const h of hits) {
                vectorScoreById.set(h.part.lcsc_id, Math.max(vectorScoreById.get(h.part.lcsc_id) ?? 0, h.score));
              }
              break;
            }
          }

          if (scope === 'all') {
            let seriesHits: Array<{ entity_id: string; score: number }> = [];
            for (const sid of candidateSpaces) {
              const hits = this.store.searchEntityVectorsByPrefixes({
                entityType: 'part_series',
                spaceId: sid,
                queryVector: queryVec,
                partitionPrefixes: catalogPrefixes,
                limit: Math.max(recall, 48),
              });
              if (hits.length > 0) {
                seriesHits = hits;
                spaceId = sid;
                break;
              }
            }
            const seenSeriesIds = new Set<string>();
            for (const sh of seriesHits) {
              if (sh.score < 0.28 || seenSeriesIds.has(sh.entity_id)) continue;
              seenSeriesIds.add(sh.entity_id);
              const ref = this.store.findSeriesRefByAnchor({ seriesId: sh.entity_id });
              const rep = this.store.pickBestPartForSeries(sh.entity_id, filters, ref?.rep_lcsc_id);
              if (!rep) continue;
              seriesVectorCandidates.push({ part: rep, score: sh.score });
              vectorScoreById.set(rep.lcsc_id, Math.max(vectorScoreById.get(rep.lcsc_id) ?? 0, sh.score));
            }
          }
        } catch (err) {
          degraded.push(`vector: ${formatError(err)}`);
        }
      }
    } else if (embedding.provider === 'disabled' && scope === 'all' && query) {
      try {
        const kwRefs = this.store.searchSeriesRefsByKeyword({
          query,
          catalogPrefixes,
          limit: Math.max(limit * 2, 24),
        });
        for (let i = 0; i < kwRefs.length; i += 1) {
          const ref = kwRefs[i];
          const rep = this.store.pickBestPartForSeries(ref.series_id, filters, ref.rep_lcsc_id);
          if (!rep) continue;
          seriesKeywordCandidates.push({ part: rep, score: Math.max(0.3, 0.85 - i * 0.02) });
        }
      } catch {
        // non-fatal lite fallback
      }
    }

    // Reciprocal Rank Fusion across lexical + FTS5 + private part vectors + catalog series vectors
    const fused = new Map<
      string,
      { part: PartMemoryRecord; score: number; sources: Set<string>; rerankScore?: number }
    >();
    const fuse = (candidates: PartCandidate[], source: string, weight = 1): void => {
      candidates.forEach((candidate, index) => {
        const id = candidate.part.lcsc_id;
        const contribution = weight / (RRF_K + index + 1);
        const existing = fused.get(id);
        if (existing) {
          existing.score += contribution;
          existing.sources.add(source);
        } else {
          fused.set(id, {
            part: candidate.part,
            score: contribution,
            sources: new Set([source]),
          });
        }
      });
    };
    fuse(ftsCandidates, 'fts', 1.0);
    fuse(lexicalCandidates, 'mpn', 1.15);
    fuse(vectorCandidates, 'vector', 1.0);
    fuse(seriesVectorCandidates, 'series_vec', 1.05);
    fuse(seriesKeywordCandidates, 'series_kw', 0.8);

    const exactLcsc = isValidLcscId(query) ? normalizeLcscId(query) : '';
    const queryLower = query.toLowerCase();

    const candidateIds = Array.from(fused.keys());
    const enrichMap =
      scope === 'all' || candidateIds.length > 0
        ? this.store.getCatalogEnrichmentMap(candidateIds)
        : new Map<string, PartCatalogEnrichment>();

    let ranked = Array.from(fused.values())
      .map((entry) => {
        const enrich = enrichMap.get(entry.part.lcsc_id);
        let boost = TRUST_BOOST[entry.part.trust_level] ?? 0;
        if (exactLcsc && entry.part.lcsc_id === exactLcsc) boost += 0.2;
        else if (queryLower && entry.part.mpn.toLowerCase() === queryLower) boost += 0.02;
        else if (queryLower && entry.part.mpn.toLowerCase().includes(queryLower)) boost += 0.006;
        if (scope === 'all') {
          if (entry.part.library_type === 'basic') boost += 0.0006;
          else if (entry.part.library_type === 'preferred') boost += 0.0004;
          if ((enrich?.stock ?? 0) > 0) boost += 0.0002;
        }
        return {
          ...entry,
          score: entry.score + boost,
        };
      })
      .sort((a, b) => b.score - a.score);

    if (opts.dedupe_series && scope === 'all') {
      const seenSeries = new Set<string>();
      const deduped: typeof ranked = [];
      for (const entry of ranked) {
        const sid = enrichMap.get(entry.part.lcsc_id)?.series_id || '';
        if (sid) {
          if (seenSeries.has(sid)) continue;
          seenSeries.add(sid);
        }
        deduped.push(entry);
      }
      ranked = deduped;
    }

    const buildRerankDoc = (part: PartMemoryRecord): string => {
      const enrich = enrichMap.get(part.lcsc_id);
      if (!enrich) return buildPartDocumentText(part);
      const paramPairs = Object.entries(enrich.params)
        .slice(0, 12)
        .map(([k, v]) => `${k}:${v}`)
        .join(' ');
      return [
        part.mpn,
        part.brand,
        enrich.catalog_name || part.category,
        part.pkg,
        part.value,
        part.library_type,
        enrich.description.slice(0, 220),
        paramPairs.slice(0, 260),
        part.tags.join(' '),
        part.summary,
        part.notes,
      ]
        .map((s) => String(s ?? '').trim())
        .filter(Boolean)
        .join(' | ');
    };

    const reranker = this.getRerankerDriver(cfg);
    let reranked = false;
    if (reranker.provider !== 'disabled' && query && ranked.length >= 2) {
      const topK = Math.min(Math.max(cfg.reranker.topK, Math.min(limit, 24)), ranked.length);
      const head = ranked.slice(0, topK);
      const docs = head.map((entry) => buildRerankDoc(entry.part));
      const scores = await reranker.rerank(query, docs, topK);
      if (!scores || scores.length === 0) {
        degraded.push(`rerank: ${reranker.lastError ?? 'reranker 未返回结果'}`);
      } else {
        reranked = true;
        const ordered: typeof head = [];
        for (const s of scores) {
          const entry = head[s.index];
          if (entry && !ordered.includes(entry)) {
            entry.rerankScore = Number(calibrateRerankScore(s.score, reranker.provider).toFixed(4));
            ordered.push(entry);
          }
        }
        for (const entry of head) {
          if (!ordered.includes(entry)) ordered.push(entry);
        }
        for (const entry of ordered) entry.sources.add('rerank');
        if (exactLcsc) {
          const exactIdx = ordered.findIndex((e) => e.part.lcsc_id === exactLcsc);
          if (exactIdx > 0) {
            const [exactEntry] = ordered.splice(exactIdx, 1);
            ordered.unshift(exactEntry);
          }
        }
        ranked = [...ordered, ...ranked.slice(topK)];
      }
    }

    const results: PartsMemorySearchResultItem[] = ranked.slice(0, limit).map((entry) => {
      const enrich = enrichMap.get(entry.part.lcsc_id);
      const mergedParams: Record<string, string> = {
        ...(enrich?.params ?? {}),
        ...entry.part.params,
      };
      const vecScore = vectorScoreById.get(entry.part.lcsc_id);
      return {
        lcsc_id: entry.part.lcsc_id,
        mpn: entry.part.mpn,
        brand: entry.part.brand,
        pkg: entry.part.pkg,
        package: entry.part.pkg,
        ...(enrich
          ? {
              catalog_code: enrich.catalog_code,
              catalog_name: enrich.catalog_name || entry.part.category,
              series_id: enrich.series_id,
              stock: enrich.stock,
              unit_price: enrich.unit_price,
              description: enrich.description,
              datasheet_url: enrich.datasheet_url,
              params: mergedParams,
              datasheet_facts: enrich.datasheet_facts,
            }
          : {
              catalog_name: entry.part.category,
              params: entry.part.params,
            }),
        value: entry.part.value,
        library_type: entry.part.library_type,
        trust_level: entry.part.trust_level,
        blacklisted: entry.part.blacklisted,
        eda_device_uuid: entry.part.eda_device_uuid,
        datasheet_path: entry.part.datasheet_path,
        use_count: entry.part.use_count,
        pins: entry.part.pins,
        tags: entry.part.tags,
        notes: entry.part.notes,
        summary: entry.part.summary,
        projects: entry.part.projects,
        score: Number(entry.score.toFixed(6)),
        ...(vecScore !== undefined ? { vector_score: Number(vecScore.toFixed(4)) } : {}),
        ...(entry.rerankScore !== undefined ? { rerank_score: entry.rerankScore } : {}),
        match_sources: Array.from(entry.sources),
      };
    });
    return {
      ok: true,
      ...(query ? { query } : {}),
      scope,
      total: ranked.length,
      results,
      ...(spaceId ? { space_id: spaceId } : {}),
      reranked,
      embedding_provider: embedding.provider,
      reranker_provider: reranker.provider,
      ...(degraded.length > 0 ? { degraded_reason: degraded } : {}),
    };
  }
  /* ---------------------------------------------------------------- *
   * Selection artifact ingestion
   * ---------------------------------------------------------------- */
  async ingestSelectionArtifact(
    input: IngestSelectionArtifactInput,
  ): Promise<IngestSelectionArtifactResult> {
    const cfg = this.getMemoryConfig();
    if (!cfg.enabled) {
      return { ok: true, count: 0, lcsc_ids: [], skipped: 0 };
    }
    // `nets` is the mandatory half of the circuit.yaml contract (every connection is
    // written as 位号.引脚号); `component.pins` is optional and almost never filled in.
    // Inverting nets therefore recovers the most reusable fact about a part — which pin
    // goes where — instead of leaving the pin map empty.
    const refToNets = new Map<string, Record<string, string>>();
    for (const [rawNet, endpoints] of Object.entries(input.circuit?.nets ?? {})) {
      const net = String(rawNet ?? '').trim();
      if (!net) continue;
      for (const rawEp of endpoints ?? []) {
        const ep = String(rawEp ?? '').trim();
        const dotIdx = ep.indexOf('.');
        if (dotIdx <= 0 || dotIdx === ep.length - 1) continue;
        const epRef = ep.slice(0, dotIdx).trim();
        const epPin = ep.slice(dotIdx + 1).trim();
        if (!epRef || !epPin) continue;
        const bucket = refToNets.get(epRef) ?? {};
        if (!bucket[epPin]) bucket[epPin] = net;
        refToNets.set(epRef, bucket);
      }
    }
    const grouped = new Map<string, AggregatedComponent>();
    let skipped = 0;
    for (const comp of input.circuit?.components ?? []) {
      if (comp.dnp === true) {
        skipped += 1;
        continue;
      }
      const rawLcsc = String(comp.lcsc ?? '').trim();
      if (!rawLcsc || !isValidLcscId(rawLcsc)) {
        skipped += 1;
        continue;
      }
      const lcscId = normalizeLcscId(rawLcsc);
      const existing = grouped.get(lcscId) ?? {
        lcsc_id: lcscId,
        refs: [],
        notes: [],
        pins: {},
      };
      const ref = String(comp.ref ?? '').trim();
      if (ref && !existing.refs.includes(ref)) existing.refs.push(ref);
      const note = String(comp.note ?? '').trim();
      if (note && !existing.notes.includes(note)) existing.notes.push(note);
      // Adopt this designator's full routing only while the part still has no pin map, so
      // a second designator can never splice half of its own wiring into the first one's.
      if (Object.keys(existing.pins).length === 0) {
        const routing: Record<string, string> = { ...(refToNets.get(ref) ?? {}) };
        for (const [pin, net] of Object.entries(comp.pins ?? {})) {
          const key = String(pin).trim();
          const val = String(net ?? '').trim();
          if (key && val) routing[key] = val;
        }
        existing.pins = routing;
      }
      if (!existing.eda_device_uuid && comp.eda_device_uuid) {
        existing.eda_device_uuid = String(comp.eda_device_uuid).trim();
      }
      if (!existing.part && comp.part) existing.part = String(comp.part).trim();
      if (!existing.value && comp.value) existing.value = String(comp.value).trim();
      if (!existing.pkg && comp.pkg) existing.pkg = String(comp.pkg).trim();
      grouped.set(lcscId, existing);
    }
    const lcscIds: string[] = [];
    const changedIds: string[] = [];
    const usedAt = Date.now();
    for (const item of grouped.values()) {
      const meta = input.metaLookup?.(item.lcsc_id);
      // Designators deliberately stay out of `notes`: they change with every layout, which
      // made `mergeNotes` append forever until the 2000-char cap cut the newest entry.
      const notes = item.notes.join('；');
      let datasheetPath = '';
      try {
        for (const name of [`${item.lcsc_id}_official.pdf`, `${item.lcsc_id}.pdf`]) {
          const rel = path.join('.eda-agent', 'datasheets', name);
          if (fs.existsSync(path.join(input.cwd, rel))) {
            datasheetPath = rel.replace(/\\/g, '/');
            break;
          }
        }
      } catch {
        // ignore
      }
      const params: Record<string, string> = {};
      for (const [k, v] of Object.entries(meta?.params ?? {})) {
        params[String(k)] = String(v ?? '');
      }
      const upsertInput: PartUpsertInput = {
        lcsc_id: item.lcsc_id,
        mpn: item.part ?? meta?.mpn ?? '',
        brand: meta?.brand ?? '',
        category: params.Category ?? params['类别'] ?? '',
        pkg: item.pkg ?? meta?.package ?? '',
        value: item.value ?? '',
        library_type: meta?.library_type ?? 'unknown',
        eda_device_uuid: item.eda_device_uuid ?? meta?.eda_device_uuid ?? '',
        ...(datasheetPath ? { datasheet_path: datasheetPath } : {}),
        pins: item.pins,
        params,
        notes,
        projects: [
          {
            project: input.projectName,
            taskId: input.taskId,
            module: String(input.circuit?.module ?? ''),
            usedAt,
            ...(item.refs.length > 0 ? { refs: [...item.refs] } : {}),
          },
        ],
        trust_level: cfg.defaultTrustOnIngest,
        increment_use_count: true,
      };
      try {
        const result = this.store.upsertPart(upsertInput);
        lcscIds.push(item.lcsc_id);
        if (result.contentChanged) changedIds.push(item.lcsc_id);
      } catch (err) {
        return {
          ok: false,
          count: lcscIds.length,
          lcsc_ids: lcscIds,
          skipped,
          error: formatError(err),
        };
      }
    }
    if (changedIds.length > 0) {
      void this.embedPartsInBackground(changedIds);
    }
    void this.runSummarizerInBackground(input, Array.from(grouped.values()));
    return { ok: true, count: lcscIds.length, lcsc_ids: lcscIds, skipped };
  }
  private async embedPartsInBackground(lcscIds: string[]): Promise<void> {
    try {
      const cfg = this.getMemoryConfig();
      const driver = this.getEmbeddingDriver(cfg);
      if (driver.provider === 'disabled') return;
      const parts = lcscIds
        .map((id) => this.store.getPart(id))
        .filter((p): p is PartMemoryRecord => Boolean(p));
      if (parts.length === 0) return;
      const docs = parts.map((p) => buildPartDocumentText(p));
      const vectors = await driver.embed(docs, 'doc');
      if (!vectors) return;
      const dim = vectors[0]?.length ?? 0;
      if (!dim) return;
      const spaceId = computeEmbeddingSpaceId(cfg.embedding, dim, driver.activeDtype);
      this.store.touchSpace(spaceId, {
        provider: cfg.embedding.provider,
        modelId: cfg.embedding.modelId,
        dim,
        quant: cfg.embedding.quantization,
      });
      parts.forEach((part, idx) => {
        const vec = vectors[idx];
        if (!vec || vec.length !== dim) return;
        this.store.saveEmbedding(
          part.lcsc_id,
          spaceId,
          vec,
          cfg.embedding.quantization,
          part.content_hash,
        );
      });
      this.store.pruneIdleSpaces(spaceId, cfg.maxVectorSpaces);
    } catch (err) {
      // Background embedding must never break the caller, but swallowing the failure
      // outright leaves the vector index silently behind every part ingested since.
      console.warn(`[parts-memory] 后台向量化失败，需手动重建索引: ${formatError(err)}`);
    }
  }
  private async runSummarizerInBackground(
    input: IngestSelectionArtifactInput,
    items: AggregatedComponent[],
  ): Promise<void> {
    try {
      const cfg = this.getMemoryConfig();
      if (!cfg.summarizer.enabled || !cfg.summarizer.modelId || items.length === 0) return;
      const baseUrl = resolveMemorySummarizerBaseUrl(cfg.summarizer) ?? undefined;
      const endpoint = resolveApiEndpoint(baseUrl, '/chat/completions');
      if (!endpoint) return;
      const apiKey = resolveMemorySummarizerApiKey(cfg.summarizer);
      const fetchImpl = this.opts.fetchImpl ?? fetch;
      const circuitList = items
        .map(
          (i) =>
            `${i.lcsc_id} | ${i.part ?? ''} | ${i.pkg ?? ''} | ${i.value ?? ''} | ${i.notes.join('；')}`,
        )
        .join('\n');
      const designMd = String(input.designMd ?? '').slice(0, MAX_SUMMARY_DESIGN_MD_CHARS);
      const userPrompt = [
        '以下是本次选型交付的核心器件清单（circuit_yaml 摘要）：',
        circuitList,
        '',
        '以下是设计说明（design_md，已截断）：',
        designMd,
        '',
        '请为每个器件归纳用途标签与避坑笔记，严格返回 JSON：',
        '{"items":[{"lcsc_id":"C123","tags":["降压"],"notes":"...","summary":"..."}]}',
      ].join('\n');
      const res = await fetchImpl(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
        },
        body: JSON.stringify({
          model: cfg.summarizer.modelId,
          temperature: 0.2,
          messages: [
            {
              role: 'system',
              content:
                '你是硬件选型归档助手，只输出严格 JSON，不要输出多余解释。tags 用中文短词，notes 记录避坑要点，summary 一句话用途。',
            },
            { role: 'user', content: userPrompt },
          ],
        }),
        signal: AbortSignal.timeout(this.opts.timeoutMs ?? 20_000),
      });
      if (!res.ok) return;
      const payload = (await res.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
      };
      const content = payload?.choices?.[0]?.message?.content ?? '';
      const jsonText = content
        .replace(/^```(?:json)?/i, '')
        .replace(/```$/, '')
        .trim();
      const parsed = JSON.parse(jsonText) as {
        items?: Array<{ lcsc_id?: string; tags?: string[]; notes?: string; summary?: string }>;
      };
      const changed: string[] = [];
      for (const item of parsed?.items ?? []) {
        const id = normalizeLcscId(String(item?.lcsc_id ?? ''));
        if (!isValidLcscId(id)) continue;
        const result = this.store.patchPart(id, {
          ...(Array.isArray(item.tags) ? { tags: item.tags.map(String) } : {}),
          ...(item.notes ? { notes: String(item.notes) } : {}),
          ...(item.summary ? { summary: String(item.summary) } : {}),
        });
        if (result.contentChanged) changed.push(id);
      }
      if (changed.length > 0) {
        await this.embedPartsInBackground(changed);
      }
    } catch {
      // summarizer failures are always silent
    }
  }
  /* ---------------------------------------------------------------- *
   * Audit promotion
   * ---------------------------------------------------------------- */
  promoteProjectPartsToVerified(
    projectOrCwd: string,
    taskId?: string,
  ): { ok: boolean; promoted: string[] } {
    const cfg = this.getMemoryConfig();
    if (!cfg.enabled) return { ok: true, promoted: [] };
    let project = String(projectOrCwd ?? '').trim();
    if (!project) return { ok: true, promoted: [] };
    try {
      if (project.includes('/') || project.includes('\\') || fs.existsSync(project)) {
        project = readProjectNameFromDir(project);
      }
    } catch {
      // keep raw value
    }
    return { ok: true, promoted: this.store.promoteProjectParts(project, taskId).promoted };
  }
  /* ---------------------------------------------------------------- *
   * search_parts denoise rerank
   * ---------------------------------------------------------------- */
  async maybeRerankSearchResults<T extends { lcsc_id: string; mpn?: string; package?: string; brand?: string; summary?: string; params?: Record<string, string> }>(
    query: string,
    results: T[],
  ): Promise<T[]> {
    try {
      const cfg = this.getMemoryConfig();
      const trimmed = String(query ?? '').trim();
      if (!cfg.enabled || !cfg.rerankSearchParts) return results;
      if (!trimmed || !Array.isArray(results) || results.length < 2) return results;
      const driver = this.getRerankerDriver(cfg);
      if (driver.provider === 'disabled') return results;
      const docs = results.map((r) =>
        [
          r.lcsc_id,
          r.mpn ?? '',
          r.brand ?? '',
          r.package ?? '',
          r.summary ?? '',
          Object.entries(r.params ?? {})
            .slice(0, 8)
            .map(([k, v]) => `${k}=${v}`)
            .join('; '),
        ]
          .filter(Boolean)
          .join(' | '),
      );
      const rerankBudgetMs = driver.provider === 'local-onnx' ? 8_000 : 12_000;
      const scores = await raceWithBudget(
        (signal) => driver.rerank(trimmed, docs, results.length, { signal }),
        rerankBudgetMs,
        'search_parts_rerank',
      );
      if (!scores || scores.length === 0) return results;
      const ordered: T[] = [];
      for (const s of scores) {
        const item = results[s.index];
        if (item && !ordered.includes(item)) ordered.push(item);
      }
      for (const item of results) {
        if (!ordered.includes(item)) ordered.push(item);
      }
      return ordered;
    } catch {
      return results;
    }
  }
  /* ---------------------------------------------------------------- *
   * Index maintenance
   * ---------------------------------------------------------------- */
  getReindexStatus(): ReindexStatus {
    return { ...this.reindexState };
  }
  async reindexActiveSpace(): Promise<ReindexStatus> {
    if (this.reindexState.inProgress) return this.getReindexStatus();
    const cfg = this.getMemoryConfig();
    const driver = this.getEmbeddingDriver(cfg);
    if (driver.provider === 'disabled') {
      this.reindexState = {
        inProgress: false,
        processed: 0,
        total: 0,
        lastError: 'embedding provider is disabled',
      };
      return this.getReindexStatus();
    }
    this.reindexState = { inProgress: true, processed: 0, total: 0, lastError: null };
    try {
      const probe = await driver.embed(['probe'], 'doc');
      const dim = probe?.[0]?.length ?? 0;
      if (!dim) {
        throw new Error(driver.lastError ?? 'embedding probe failed');
      }
      const spaceId = computeEmbeddingSpaceId(cfg.embedding, dim, driver.activeDtype);
      this.store.touchSpace(spaceId, {
        provider: cfg.embedding.provider,
        modelId: cfg.embedding.modelId,
        dim,
        quant: cfg.embedding.quantization,
      });
      const missing = this.store.getMissingVectorIds(spaceId);
      this.reindexState.total = missing.length;
      this.reindexState.spaceId = spaceId;
      for (let i = 0; i < missing.length; i += REINDEX_BATCH) {
        const batchIds = missing.slice(i, i + REINDEX_BATCH);
        const parts = batchIds
          .map((id) => this.store.getPart(id))
          .filter((p): p is PartMemoryRecord => Boolean(p));
        if (parts.length === 0) continue;
        const vectors = await driver.embed(
          parts.map((p) => buildPartDocumentText(p)),
          'doc',
        );
        if (!vectors) {
          this.reindexState.lastError = driver.lastError ?? 'embedding failed';
          break;
        }
        parts.forEach((part, idx) => {
          const vec = vectors[idx];
          if (!vec || vec.length !== dim) return;
          this.store.saveEmbedding(
            part.lcsc_id,
            spaceId,
            vec,
            cfg.embedding.quantization,
            part.content_hash,
          );
        });
        this.reindexState.processed += parts.length;
      }
      this.store.pruneIdleSpaces(spaceId, cfg.maxVectorSpaces);
    } catch (err) {
      this.reindexState.lastError = formatError(err);
    } finally {
      this.reindexState.inProgress = false;
    }
    return this.getReindexStatus();
  }
  /* ---------------------------------------------------------------- *
   * CRUD / maintenance passthrough
   * ---------------------------------------------------------------- */
  listParts(filter: ListPartsFilter = {}): { total: number; items: PartMemoryRecord[] } {
    return this.store.listParts(filter);
  }
  getPart(lcscId: string, includeCatalog = false): PartMemoryRecord | null {
    return this.store.getPart(lcscId, { includeCatalog });
  }
  importParts(items: PartUpsertInput[]): { ok: boolean; count: number; lcsc_ids: string[]; error?: string } {
    const ids: string[] = [];
    try {
      for (const item of items) {
        if (!item || !isValidLcscId(String(item.lcsc_id ?? ''))) continue;
        const result = this.store.upsertPart({ ...item, allow_trust_downgrade: true });
        ids.push(result.part.lcsc_id);
      }
    } catch (err) {
      return { ok: false, count: ids.length, lcsc_ids: ids, error: formatError(err) };
    }
    return { ok: true, count: ids.length, lcsc_ids: ids };
  }
  patchPart(lcscId: string, patch: Omit<PartUpsertInput, 'lcsc_id'>): PartMemoryRecord | null {
    if (!isValidLcscId(lcscId)) return null;
    return this.store.patchPart(lcscId, patch).part;
  }
  deletePart(lcscId: string): boolean {
    if (!isValidLcscId(lcscId)) return false;
    return this.store.deletePart(lcscId);
  }
  /**
   * 后台异步为单条多实体知识对象（lesson / module / part_series）写入向量。
   * 绝不阻塞写入接口；嵌入驱动不可用或失败时静默降级。
   */
  embedEntityInBackground(input: {
    entityType: HybridEntityType;
    entityId: string;
    partitionKey?: string;
    contentHash: string;
    docText: string;
    seriesRef?: {
      catalogCode: string;
      catalogName?: string;
      displayName: string;
      repLcscId: string;
    };
  }): void {
    const text = input.docText.trim();
    if (!text) return;
    // 即使在 Lite 模式无 Embedding 驱动，也同步刷新系列指针，便于零 SQL/重排兜底
    if (input.entityType === 'part_series' && input.seriesRef?.repLcscId) {
      try {
        this.store.upsertSeriesVectorRef({
          series_id: input.entityId,
          catalog_code: input.seriesRef.catalogCode,
          catalog_name: input.seriesRef.catalogName ?? '',
          display_name: input.seriesRef.displayName,
          rep_lcsc_id: input.seriesRef.repLcscId,
        });
      } catch {
        // best-effort
      }
    }
    void (async () => {
      try {
        const cfg = this.getMemoryConfig();
        if (!cfg.enabled) return;
        const driver = this.getEmbeddingDriver(cfg);
        if (driver.provider === 'disabled') return;
        const vecs = await driver.embed([text], 'doc');
        const vec = vecs?.[0];
        if (!vec || vec.length === 0) return;
        const spaceId = computeEmbeddingSpaceId(cfg.embedding, vec.length, driver.activeDtype);
        this.store.touchSpace(spaceId, {
          provider: cfg.embedding.provider,
          modelId: cfg.embedding.modelId,
          dim: vec.length,
          quant: cfg.embedding.quantization,
        });
        this.store.upsertEntityEmbedding({
          entityType: input.entityType,
          entityId: input.entityId,
          partitionKey: input.partitionKey,
          spaceId,
          vector: vec,
          quant: cfg.embedding.quantization,
          contentHash: input.contentHash,
        });
      } catch {
        // best-effort background embedding
      }
    })();
  }

  /**
   * 统一多实体混合检索编排（供库 4 lesson、库 3 module、库 2 part_series 共享）：
   * 1. 按需增量将缺失/变更实体写入 parts-vectors.db（entity_embeddings，支持 partition_key 隔离）；
   * 2. FTS5 召回 + 向量余弦召回 → RRF 融合（纯语义向量命中也能召回，不依赖关键词重合）；
   * 3. gte-multilingual-reranker-base 精排 + 真实阈值闸（失败自动优雅降级并上报 degraded_reason）。
   */
  async hybridRankEntities<T>(opts: HybridEntityRankOptions<T>): Promise<HybridEntityRankResult<T>> {
    const limit = clampInt(opts.limit, 5, 1, 50);
    const query = (opts.query ?? '').trim();
    const corpusById = new Map<string, HybridEntityDoc<T>>();
    for (const doc of opts.corpus) {
      corpusById.set(doc.id, doc);
    }
    if (!query || corpusById.size === 0) {
      return { results: [], reranked: false, embedded_count: 0 };
    }

    const cfg = this.getMemoryConfig();
    const degraded: string[] = [];
    let spaceId: string | undefined;
    let embeddedCount = 0;

    const ftsScoreById = new Map<string, number>();
    const ftsValidHits: Array<{ id: string; score: number }> = [];
    for (const h of opts.ftsHits) {
      if (!corpusById.has(h.id)) continue;
      if (!ftsScoreById.has(h.id)) {
        ftsScoreById.set(h.id, h.score);
        ftsValidHits.push(h);
      }
    }

    // 1. 懒加载向量索引 + 余弦相似度召回
    //    P1-B2：对齐蒸馏包软超时与限额（local-onnx 默认懒 embedding 12 条，query+懒 embed 共享 10s 预算，
    //    超时经 AbortSignal 取消排队任务并优雅降级为 lexical / 已有向量结果，degraded_reason 明确上报）。
    const vectorHits: Array<{ id: string; score: number }> = [];
    const vectorScoreById = new Map<string, number>();
    const embeddingDriver = cfg.enabled ? this.getEmbeddingDriver(cfg) : null;
    const isLocalOnnxEmb = embeddingDriver?.provider === 'local-onnx';
    const maxLazy = Math.max(0, Math.floor(opts.maxLazyEmbed ?? (isLocalOnnxEmb ? 12 : 48)));
    const embedBudgetMs =
      typeof opts.embedBudgetMs === 'number' && opts.embedBudgetMs > 0
        ? opts.embedBudgetMs
        : isLocalOnnxEmb
          ? 10_000
          : 15_000;
    const rerankerDriverForLimits = cfg.enabled ? this.getRerankerDriver(cfg) : null;
    const isLocalOnnxRr = rerankerDriverForLimits?.provider === 'local-onnx';
    const rerankBudgetMs =
      typeof opts.rerankBudgetMs === 'number' && opts.rerankBudgetMs > 0
        ? opts.rerankBudgetMs
        : isLocalOnnxRr
          ? 8_000
          : 12_000;
    const rerankTopM =
      typeof opts.rerankTopM === 'number' && opts.rerankTopM > 0
        ? Math.floor(opts.rerankTopM)
        : isLocalOnnxRr
          ? Math.min(Math.max(limit * 2, 8), 10)
          : Math.max(cfg.reranker.topK, limit * 2);
    const appliedLimits = {
      max_lazy_embed: maxLazy,
      rerank_top_m: rerankTopM,
      embed_budget_ms: embedBudgetMs,
      rerank_budget_ms: rerankBudgetMs,
    };
    if (cfg.enabled && embeddingDriver) {
      const embedding = embeddingDriver;
      if (embedding.provider !== 'disabled') {
        const embedDeadline = Date.now() + embedBudgetMs;
        let queryVec: number[] | undefined;
        try {
          const qVecs = await raceWithBudget(
            (signal) => embedding.embed([query], 'query', { signal }),
            embedBudgetMs,
            'vector_query',
          );
          queryVec = qVecs?.[0];
          if (!queryVec || queryVec.length === 0) {
            degraded.push(`vector_query: ${embedding.lastError ?? 'embedding 未返回向量'}`);
            queryVec = undefined;
          }
        } catch (err) {
          degraded.push(`vector_query: ${formatError(err)}`);
          queryVec = undefined;
        }
        if (queryVec) {
          try {
            const { primarySpaceId, candidateSpaces } = this.resolveCandidateSpacesForQuery(
              cfg,
              queryVec.length,
              embedding.activeDtype,
            );
            spaceId = primarySpaceId;
            this.store.touchSpace(primarySpaceId, {
              provider: cfg.embedding.provider,
              modelId: cfg.embedding.modelId,
              dim: queryVec.length,
              quant: cfg.embedding.quantization,
            });
            const existingHashes = this.store.getEntityEmbeddingHashes({
              entityType: opts.entityType,
              spaceId: primarySpaceId,
              partitionKey: opts.partitionKey,
            });
            const missing = opts.corpus
              .filter((d) => existingHashes.get(d.id) !== d.contentHash && d.docText.trim().length > 0)
              .slice(0, maxLazy);
            if (missing.length > 0) {
              try {
                const docVecs = await raceWithBudget(
                  (signal) =>
                    embedding.embed(
                      missing.map((m) => m.docText),
                      'doc',
                      { signal },
                    ),
                  Math.max(1, embedDeadline - Date.now()),
                  'vector_docs',
                );
                if (docVecs && docVecs.length === missing.length) {
                  for (let i = 0; i < missing.length; i += 1) {
                    const vec = docVecs[i];
                    if (!vec || vec.length === 0) continue;
                    this.store.upsertEntityEmbedding({
                      entityType: opts.entityType,
                      entityId: missing[i].id,
                      partitionKey: missing[i].partitionKey ?? opts.partitionKey,
                      spaceId: primarySpaceId,
                      vector: vec,
                      quant: cfg.embedding.quantization,
                      contentHash: missing[i].contentHash,
                    });
                    embeddedCount += 1;
                  }
                } else {
                  degraded.push(`vector_sync: ${embedding.lastError ?? '增量向量化未返回结果'}`);
                }
              } catch (err) {
                // 懒 embedding 超时/被背压：降级使用已有向量结果，不影响 lexical 与已缓存向量召回
                degraded.push(`vector_sync: ${formatError(err)}`);
              }
            }
            let rawVecHits: Array<{ entity_id: string; score: number }> = [];
            for (const sid of candidateSpaces) {
              const hits = this.store.searchEntityVectors({
                entityType: opts.entityType,
                spaceId: sid,
                queryVector: queryVec,
                partitionKey: opts.partitionKey,
                limit: Math.max(limit * 4, 24),
              });
              if (hits.length > 0) {
                rawVecHits = hits;
                spaceId = sid;
                break;
              }
            }
            for (const vh of rawVecHits) {
              if (!corpusById.has(vh.entity_id)) continue;
              if (vh.score < 0.25) continue;
              vectorScoreById.set(vh.entity_id, vh.score);
              vectorHits.push({ id: vh.entity_id, score: vh.score });
            }
          } catch (err) {
            degraded.push(`vector: ${formatError(err)}`);
          }
        }
      }
    }

    // 2. RRF 融合（FTS5 + Vector）
    interface FusedEntry {
      id: string;
      doc: HybridEntityDoc<T>;
      rrf: number;
      fallbackScore: number;
      rerankScore?: number;
      sources: Set<string>;
    }
    const fused = new Map<string, FusedEntry>();
    const addSource = (list: Array<{ id: string; score: number }>, source: 'fts' | 'vector'): void => {
      list.forEach((h, index) => {
        const doc = corpusById.get(h.id);
        if (!doc) return;
        const rrfAdd = 1 / (RRF_K + index + 1);
        const existing = fused.get(h.id);
        const normScore = source === 'vector' ? Math.max(0, Math.min(1, h.score)) : Math.max(0, Math.min(1, h.score));
        if (existing) {
          existing.rrf += rrfAdd;
          existing.fallbackScore = Math.max(existing.fallbackScore, normScore);
          existing.sources.add(source);
        } else {
          fused.set(h.id, {
            id: h.id,
            doc,
            rrf: rrfAdd,
            fallbackScore: normScore,
            sources: new Set([source]),
          });
        }
      });
    };
    addSource(ftsValidHits, 'fts');
    addSource(vectorHits, 'vector');

    let ranked = Array.from(fused.values()).sort(
      (a, b) => b.rrf - a.rrf || b.fallbackScore - a.fallbackScore,
    );

    if (ranked.length === 0) {
      return {
        results: [],
        ...(spaceId ? { space_id: spaceId } : {}),
        reranked: false,
        embedded_count: embeddedCount,
        applied_limits: appliedLimits,
        ...(degraded.length > 0 ? { degraded_reason: degraded } : {}),
      };
    }

    // 3. Reranker 精排 + 阈值闸
    let reranked = false;
    if (cfg.enabled) {
      const reranker = this.getRerankerDriver(cfg);
      if (reranker.provider !== 'disabled') {
        const topK = Math.min(rerankTopM, ranked.length);
        const head = ranked.slice(0, topK);
        try {
          const scores = await raceWithBudget(
            (signal) =>
              reranker.rerank(
                query,
                head.map((e) => e.doc.docText.slice(0, 1500)),
                topK,
                { signal },
              ),
            rerankBudgetMs,
            'rerank',
          );
          if (!scores || scores.length === 0) {
            degraded.push(`rerank: ${reranker.lastError ?? 'reranker 未返回结果'}`);
          } else {
            reranked = true;
            const ordered: FusedEntry[] = [];
            for (const s of scores) {
              const entry = head[s.index];
              if (!entry || ordered.includes(entry)) continue;
              entry.rerankScore = calibrateRerankScore(s.score, reranker.provider);
              entry.sources.add('rerank');
              ordered.push(entry);
            }
            ordered.sort((a, b) => (b.rerankScore ?? 0) - (a.rerankScore ?? 0));
            ranked = [...ordered, ...ranked.slice(topK)];
          }
        } catch (err) {
          degraded.push(`rerank: ${formatError(err)}`);
        }
      }
    }

    // 4. 阈值过滤（Reranker 生效走 rerankThreshold；降级/禁用走 fallbackMinScore）
    const filtered = ranked.filter((entry) => {
      if (reranked && typeof opts.rerankThreshold === 'number') {
        return (entry.rerankScore ?? 0) >= opts.rerankThreshold;
      }
      if (!reranked && typeof opts.fallbackMinScore === 'number') {
        return entry.fallbackScore >= opts.fallbackMinScore;
      }
      return true;
    });

    const results: Array<HybridEntityHit<T>> = filtered.slice(0, limit).map((entry) => ({
      id: entry.id,
      item: entry.doc.item,
      score: Number((reranked ? (entry.rerankScore ?? entry.fallbackScore) : entry.fallbackScore).toFixed(4)),
      sources: Array.from(entry.sources),
      ...(entry.rerankScore !== undefined
        ? { rerank_score: Number(entry.rerankScore.toFixed(4)) }
        : {}),
    }));

    return {
      results,
      ...(spaceId ? { space_id: spaceId } : {}),
      reranked,
      embedded_count: embeddedCount,
      applied_limits: appliedLimits,
      ...(degraded.length > 0 ? { degraded_reason: degraded } : {}),
    };
  }

  /**
   * 库 2 统一入口：按 catalog_code 强分区隔离召回语义近邻 series_id（供 search_parts / /api/parts/query / /api/parts/radar 共享）。
   */
  async recallPartitionedSeriesIds(input: {
    catalogCode: string;
    query: string;
    excludeSeriesId?: string;
    seriesPool: Array<{
      series_id: string;
      catalog_code: string;
      catalog_name: string;
      display_name: string;
      official_series: string;
      overview_text: string;
      feature_bullets: string[];
      function_tags: string[];
      content_hash: string;
    }>;
    limit?: number;
    maxLazyEmbed?: number;
  }): Promise<string[]> {
    const q = input.query.trim();
    if (!q || !input.catalogCode || input.seriesPool.length === 0) return [];
    const scoped = input.seriesPool.filter(
      (s) => s.catalog_code === input.catalogCode && s.series_id !== input.excludeSeriesId,
    );
    if (scoped.length === 0) return [];
    const ranked = await this.hybridRankEntities({
      entityType: 'part_series',
      query: q,
      partitionKey: input.catalogCode,
      corpus: scoped.map((s) => ({
        id: s.series_id,
        partitionKey: s.catalog_code,
        contentHash: s.content_hash,
        docText: [
          s.display_name,
          s.official_series,
          s.catalog_name,
          s.overview_text,
          s.feature_bullets.slice(0, 3).join(' '),
          s.function_tags.join(' '),
        ]
          .filter(Boolean)
          .join(' | '),
        item: s,
      })),
      ftsHits: [],
      limit: Math.max(1, Math.min(12, input.limit ?? 6)),
      // P1-B2：local-onnx 走 hybridRankEntities 的默认 12；其余 provider 保持原 24
      maxLazyEmbed:
        input.maxLazyEmbed ??
        (this.getEmbeddingDriver(this.getMemoryConfig()).provider === 'local-onnx' ? undefined : 24),
    });
    return ranked.results.map((r) => r.id);
  }

  /**
   * 同品类选型雷达统一向量近邻召回（全分区扫描，不截断 80 条）：
   * - 优先走 `searchVectorSeriesRefs`（含 Tier 1 Lite 0 模型 vec-to-vec <1ms、Tier 2 本地 ONNX、Tier 3 自定义空间）
   * - 保留完整余弦相似度分数，供 `LcscCatalogStore.getRelatedRadar()` 与结构化参数融合排序。
   */
  async recallRadarSemanticSeries(input: {
    catalogCode: string;
    catalogName?: string;
    anchorSeriesId?: string;
    anchorLcscId?: string;
    anchorMpn?: string;
    seedQuery?: string;
    limit?: number;
  }): Promise<Array<{ series_id: string; score: number; mode?: 'vec_to_vec' | 'text_vec' | 'lite_rerank' }>> {
    if (!input.catalogCode?.trim()) return [];
    const hits = await this.searchVectorSeriesRefs({
      query: input.seedQuery ?? '',
      catalogCode: input.catalogCode.trim(),
      catalogName: input.catalogName,
      anchorSeriesId: input.anchorSeriesId,
      anchorLcscId: input.anchorLcscId,
      anchorMpn: input.anchorMpn,
      excludeSeriesId: input.anchorSeriesId,
      excludeLcscIds: input.anchorLcscId ? [input.anchorLcscId] : [],
      limit: clampInt(input.limit, 12, 1, 20),
    });
    return hits.map((h) => ({
      series_id: h.series_id,
      score: h.score,
      ...(h.mode ? { mode: h.mode } : {}),
    }));
  }

  /**
   * 无本地 SQL 参数库时的「纯向量系列召回」入口：
   * 直接在 parts-vectors.db（entity_embeddings + series_vector_refs）按品类强分区召回最相近的系列名与代表 C 编号，
   * 供上层现场拉取实时库存、价格与封装（完全不依赖 lcsc-catalog.db 存在）。
   */
  /**
   * 统一多模式系列向量召回（支撑三层架构）：
   * - Tier 1 Lite（无 Embedding 模型）：已知锚点直接用种子库预存向量做 vec-to-vec 余弦检索（0 模型、0.5ms）；
   *   自由搜走 series_vector_refs 关键词/品类宽召回 + Reranker 精排；
   * - Tier 2 Standard（embeddinggemma-2-ONNX）：优先锚点 vec-to-vec，自由文本走当前向量空间余弦检索（兼容 int8/fp16）；
   * - Tier 3 Pro / Custom（自建空间）：优先使用用户在 GUI 选定的 activeSpaceId 进行推理！
   */
  async searchVectorSeriesRefs(input: {
    query: string;
    catalog?: string;
    catalogCode?: string;
    catalogName?: string;
    anchorSeriesId?: string;
    anchorLcscId?: string;
    anchorMpn?: string;
    excludeSeriesId?: string;
    excludeLcscIds?: string[];
    limit?: number;
    embedBudgetMs?: number;
    rerankBudgetMs?: number;
  }): Promise<Array<SeriesVectorRef & { score: number; mode?: 'vec_to_vec' | 'text_vec' | 'lite_rerank' }>> {
    const q = input.query.trim();
    const cfg = this.getMemoryConfig();
    if (!cfg.enabled) return [];

    const limit = clampInt(input.limit, 6, 1, 20);
    const excludeIds = new Set((input.excludeLcscIds ?? []).map((id) => normalizeLcscId(id)));
    if (input.anchorLcscId) excludeIds.add(normalizeLcscId(input.anchorLcscId));

    const prefixes: string[] = [];
    if (input.catalogCode?.trim()) {
      prefixes.push(input.catalogCode.trim());
    } else if (input.catalog?.trim()) {
      prefixes.push(...resolveCatalogPrefixes(input.catalog));
    } else if (input.catalogName?.trim()) {
      const resolved = this.store.resolveCatalogCodeByName(input.catalogName);
      if (resolved) prefixes.push(resolved);
    }

    const finalizeRawHits = (
      rawHits: Array<{ entity_id: string; score: number }>,
      excludeSeriesSet: Set<string>,
      mode: 'vec_to_vec' | 'text_vec',
    ): Array<SeriesVectorRef & { score: number; mode: 'vec_to_vec' | 'text_vec' }> => {
      if (rawHits.length === 0) return [];
      const refMap = this.store.getSeriesVectorRefsByIds(rawHits.map((h) => h.entity_id));
      const out: Array<SeriesVectorRef & { score: number; mode: 'vec_to_vec' | 'text_vec' }> = [];
      const seenC = new Set<string>();
      for (const h of rawHits) {
        if (h.score < 0.25) continue;
        if (excludeSeriesSet.has(h.entity_id)) continue;
        const ref = refMap.get(h.entity_id);
        if (!ref || !ref.rep_lcsc_id) continue;
        const normC = normalizeLcscId(ref.rep_lcsc_id);
        if (excludeIds.has(normC) || seenC.has(normC)) continue;
        seenC.add(normC);
        out.push({ ...ref, rep_lcsc_id: normC, score: Number(h.score.toFixed(4)), mode });
        if (out.length >= limit) break;
      }
      return out;
    };

    const excludeSeries = new Set<string>();
    if (input.excludeSeriesId) excludeSeries.add(input.excludeSeriesId);

    const embedding = this.getEmbeddingDriver(cfg);
    const configuredSpaceId =
      embedding.provider === 'disabled'
        ? undefined
        : computeEmbeddingSpaceId(cfg.embedding, embedding.detectedDim, embedding.activeDtype);
    const preferredSpaceId =
      this.store.resolveInferenceSpaceId(cfg.activeSpaceId, { requireSeries: true }) ??
      (configuredSpaceId
        ? this.store.resolveInferenceSpaceId(configuredSpaceId, { requireSeries: true })
        : null) ??
      this.store.resolveInferenceSpaceId(undefined, { requireSeries: true });

    // Path 1 (Tier 1 Lite 核心！): 已知锚点直接 vec-to-vec 免模型余弦检索（0 模型、0.5ms）
    if (preferredSpaceId && (input.anchorSeriesId || input.anchorLcscId || input.anchorMpn)) {
      let guessedSeriesId = input.anchorSeriesId?.trim() || '';
      if (!guessedSeriesId && input.anchorMpn && prefixes[0]) {
        const meta = extractSeriesMetadata(prefixes[0], input.anchorMpn, []);
        if (meta.seriesId) guessedSeriesId = meta.seriesId;
      }
      const anchorRef = this.store.findSeriesRefByAnchor({
        seriesId: guessedSeriesId || undefined,
        lcscId: input.anchorLcscId,
        mpn: input.anchorMpn,
        catalogCode: prefixes[0],
      });
      const resolvedAnchorSeriesId = anchorRef?.series_id ?? guessedSeriesId;
      if (resolvedAnchorSeriesId) {
        excludeSeries.add(resolvedAnchorSeriesId);
        const anchorVec = this.store.getEntityVector('part_series', resolvedAnchorSeriesId, preferredSpaceId);
        if (anchorVec && anchorVec.length > 0) {
          const effectivePrefixes =
            prefixes.length > 0 ? prefixes : anchorRef?.catalog_code ? [anchorRef.catalog_code] : [];
          const rawHits = this.store.searchEntityVectorsByPrefixes({
            entityType: 'part_series',
            spaceId: preferredSpaceId,
            queryVector: anchorVec,
            partitionPrefixes: effectivePrefixes,
            limit: Math.max(limit * 3, 24),
          });
          const vecRes = finalizeRawHits(rawHits, excludeSeries, 'vec_to_vec');
          if (vecRes.length > 0) return vecRes;
        }
      }
    }

    if (!q) return [];

    // Path 2 (Tier 2 / Tier 3): 自由语义文本向量召回（带软预算保护，排队/慢加载超时即优雅降级到 Path 3）
    if (embedding.provider !== 'disabled') {
      const embedBudgetMs =
        typeof input.embedBudgetMs === 'number' && input.embedBudgetMs > 0
          ? input.embedBudgetMs
          : embedding.provider === 'local-onnx'
            ? 10_000
            : 15_000;
      let queryVec: number[] | undefined;
      try {
        const qVecs = await raceWithBudget(
          (signal) => embedding.embed([q], 'query', { signal }),
          embedBudgetMs,
          'series_vector_query',
        );
        queryVec = qVecs?.[0];
      } catch {
        queryVec = undefined;
      }
      if (queryVec && queryVec.length > 0) {
        const { candidateSpaces } = this.resolveCandidateSpacesForQuery(cfg, queryVec.length, embedding.activeDtype);
        // Also allow explicit activeSpaceId whenever dimensions match (e.g. user pinned space manually)
        if (cfg.activeSpaceId && !candidateSpaces.includes(cfg.activeSpaceId)) {
          const chosenMeta = this.store.listSpaces().find((s) => s.space_id === cfg.activeSpaceId);
          if (chosenMeta && chosenMeta.dim === queryVec.length) {
            candidateSpaces.unshift(cfg.activeSpaceId);
          }
        }

        for (const sid of candidateSpaces) {
          const rawHits = this.store.searchEntityVectorsByPrefixes({
            entityType: 'part_series',
            spaceId: sid,
            queryVector: queryVec,
            partitionPrefixes: prefixes,
            limit: Math.max(limit * 3, 24),
          });
          const res = finalizeRawHits(rawHits, excludeSeries, 'text_vec');
          if (res.length > 0) return res;
        }
      }
    }

    // Path 3 (Tier 1 Lite 自由文本兜底): 种子指针关键词宽召回 + Reranker 精排
    const kwRefs = this.store.searchSeriesRefsByKeyword({
      query: q,
      catalogPrefixes: prefixes,
      limit: Math.max(limit * 3, 18),
    });
    const filteredKw = kwRefs.filter((r) => {
      if (excludeSeries.has(r.series_id)) return false;
      const normC = normalizeLcscId(r.rep_lcsc_id);
      return Boolean(normC) && !excludeIds.has(normC);
    });
    if (filteredKw.length === 0) return [];

    const reranker = this.getRerankerDriver(cfg);
    if (reranker.provider !== 'disabled') {
      try {
        const docs = filteredKw.map(
          (r) => `${r.display_name} | ${r.catalog_name} (${r.catalog_code}) | ${r.rep_lcsc_id}`,
        );
        const rerankBudgetMs =
          typeof input.rerankBudgetMs === 'number' && input.rerankBudgetMs > 0
            ? input.rerankBudgetMs
            : reranker.provider === 'local-onnx'
              ? 8_000
              : 12_000;
        const scores = await raceWithBudget(
          (signal) => reranker.rerank(q, docs, limit, { signal }),
          rerankBudgetMs,
          'series_vector_rerank',
        );
        if (scores && scores.length > 0) {
          const out: Array<SeriesVectorRef & { score: number; mode: 'lite_rerank' }> = [];
          const seenC = new Set<string>();
          for (const s of scores) {
            const ref = filteredKw[s.index];
            if (!ref) continue;
            const normC = normalizeLcscId(ref.rep_lcsc_id);
            if (seenC.has(normC)) continue;
            seenC.add(normC);
            const prob = calibrateRerankScore(s.score, reranker.provider);
            out.push({ ...ref, rep_lcsc_id: normC, score: Number(prob.toFixed(4)), mode: 'lite_rerank' });
            if (out.length >= limit) break;
          }
          if (out.length > 0) return out;
        }
      } catch {
        // fallback to keyword order
      }
    }

    return filteredKw.slice(0, limit).map((r, i) => ({
      ...r,
      rep_lcsc_id: normalizeLcscId(r.rep_lcsc_id),
      score: Number(Math.max(0.3, 0.8 - i * 0.05).toFixed(4)),
      mode: 'lite_rerank' as const,
    }));
  }

  /**
   * 库 1 派发召回入口：仅从 verified / board_proven（且非黑名单）私有物料记忆中召回高置信常用料，
   * 经过与库 3/库 4 相同的 Reranker 阈值闸（默认 0.55），未达阈值返回 0 条。
   */
  async recallVerifiedPartsForDispatch(
    query: string,
    opts: { limit?: number; rerankThreshold?: number; fallbackMinScore?: number } = {},
  ): Promise<{
    results: Array<{
      lcsc_id: string;
      mpn: string;
      brand: string;
      pkg: string;
      library_type: string;
      trust_level: string;
      summary: string;
      notes: string;
      score: number;
      sources: string[];
    }>;
    reranked: boolean;
    degraded_reason?: string[];
  }> {
    const q = query.trim();
    const cfg = this.getMemoryConfig();
    if (!q || !cfg.enabled) return { results: [], reranked: false };

    const limit = clampInt(opts.limit, 3, 1, 8);
    const rerankThreshold = opts.rerankThreshold ?? 0.55;
    const fallbackMinScore = opts.fallbackMinScore ?? 0.45;

    const listed = this.store.listParts({
      include_blacklisted: false,
      limit: 120,
    });
    const verifiedParts = listed.items.filter(
      (p) => !p.blacklisted && (p.trust_level === 'verified' || p.trust_level === 'pinned'),
    );
    if (verifiedParts.length === 0) return { results: [], reranked: false };

    const verifiedSet = new Set(verifiedParts.map((p) => p.lcsc_id));
    const recall = await this.searchPartsMemory({
      query: q,
      verified_only: true,
      limit: Math.max(limit * 3, 10),
    });
    const candidates = recall.results
      .filter((r) => verifiedSet.has(r.lcsc_id))
      .map((r) => ({
        rec: verifiedParts.find((p) => p.lcsc_id === r.lcsc_id)!,
        baseScore: r.score,
        sources: r.match_sources,
      }))
      .filter((x) => Boolean(x.rec));

    if (candidates.length === 0) {
      return {
        results: [],
        reranked: false,
        ...(recall.degraded_reason ? { degraded_reason: recall.degraded_reason } : {}),
      };
    }

    const reranker = this.getRerankerDriver(cfg);
    const degraded = [...(recall.degraded_reason ?? [])];
    let reranked = false;
    let gated: Array<{
      rec: PartMemoryRecord;
      score: number;
      sources: string[];
    }> = [];

    if (reranker.provider !== 'disabled') {
      try {
        const docs = candidates.map((c) => buildPartDocumentText(c.rec).slice(0, 1200));
        const scores = await reranker.rerank(q, docs, candidates.length);
        if (scores && scores.length > 0) {
          reranked = true;
          for (const s of scores) {
            const c = candidates[s.index];
            if (!c) continue;
            const prob = calibrateRerankScore(s.score, reranker.provider);
            if (prob >= rerankThreshold) {
              gated.push({
                rec: c.rec,
                score: Number(prob.toFixed(4)),
                sources: Array.from(new Set([...c.sources, 'rerank'])),
              });
            }
          }
          gated.sort((a, b) => b.score - a.score);
        } else {
          degraded.push(`parts_dispatch_rerank: ${reranker.lastError ?? 'reranker 未返回结果'}`);
        }
      } catch (err) {
        degraded.push(`parts_dispatch_rerank: ${formatError(err)}`);
      }
    }

    if (!reranked) {
      // Reranker 禁用/降级时仅放行同时命中高 FTS/向量分的条目
      const maxBase = Math.max(...candidates.map((c) => c.baseScore), 0.0001);
      for (const c of candidates) {
        const hasBoth = c.sources.includes('fts') && c.sources.includes('vector');
        const norm = hasBoth ? Math.min(1, 0.55 + 0.4 * (c.baseScore / maxBase)) : Math.min(0.6, c.baseScore / maxBase * 0.55);
        if (norm >= fallbackMinScore) {
          gated.push({ rec: c.rec, score: Number(norm.toFixed(4)), sources: c.sources });
        }
      }
      gated.sort((a, b) => b.score - a.score);
    }

    return {
      results: gated.slice(0, limit).map((g) => ({
        lcsc_id: g.rec.lcsc_id,
        mpn: g.rec.mpn,
        brand: g.rec.brand,
        pkg: g.rec.pkg,
        library_type: g.rec.library_type,
        trust_level: g.rec.trust_level,
        summary: g.rec.summary || g.rec.value || '',
        notes: g.rec.notes || '',
        score: g.score,
        sources: g.sources,
      })),
      reranked,
      ...(degraded.length > 0 ? { degraded_reason: degraded } : {}),
    };
  }

  private persistActiveSpaceId(spaceId: string): void {
    if (!spaceId) return;
    if (!this.opts.readConfig) {
      try {
        updateMemoryToolsConfig({ activeSpaceId: spaceId });
      } catch {
        // best-effort persistence
      }
    } else {
      try {
        const liveCfg = this.opts.readConfig();
        if (liveCfg?.memory) liveCfg.memory.activeSpaceId = spaceId;
      } catch {
        // ignore read-only mock configs
      }
    }
  }

  getUnifiedReindexStatus(): UnifiedReindexJob {
    const snap = cloneUnifiedReindexJob(this.unifiedReindexJob);
    if (snap.status === 'running' && snap.startedAt) {
      snap.elapsedMs = Date.now() - snap.startedAt;
    }
    return snap;
  }

  async waitForUnifiedReindex(): Promise<UnifiedReindexJob> {
    if (this.unifiedReindexPromise) {
      await this.unifiedReindexPromise;
    }
    return this.getUnifiedReindexStatus();
  }

  /**
   * 统一全实体模型切换/重建管道（严格匹配契约 #6）：
   * 顺序同步 `part`（私有物料） -> `module`（子电路模组） -> `lesson`（经验/规范卡） -> `part_series`（公有目录系列），
   * 实时追踪 `phase` 与 4 类 `breakdown`，完成后自动持久化 `memory.activeSpaceId = spaceId`！
   */
  startUnifiedReindex(
    opts: { force?: boolean; rebuildSeries?: boolean; batchSize?: number } = {},
  ): UnifiedReindexJob {
    if (this.unifiedReindexJob.status === 'running') {
      return this.getUnifiedReindexStatus();
    }
    const cfg = this.getMemoryConfig();
    if (!cfg.enabled) {
      this.unifiedReindexJob = {
        ...makeIdleUnifiedReindexJob(),
        status: 'error',
        error: '物料记忆与向量检索未开启',
      };
      return this.getUnifiedReindexStatus();
    }
    const embedding = this.getEmbeddingDriver(cfg);
    if (embedding.provider === 'disabled') {
      this.unifiedReindexJob = {
        ...makeIdleUnifiedReindexJob(),
        status: 'error',
        error:
          '当前为 Lite 模式（未启用 Embedding 模型），请先切换为本地 ONNX 或外部 Embedding API 再执行全量同步/重建。',
      };
      return this.getUnifiedReindexStatus();
    }

    // 若要求重聚类系列，用短生命周期句柄在当前 parts-memory.db 中执行并立即关闭，避免句柄泄漏
    if (opts.rebuildSeries) {
      const tmpCat = new LcscCatalogStore({
        dbPath: this.store.coreDbPath,
        memoryDir: this.store.memoryDir,
      });
      try {
        tmpCat.rebuildSeriesIndex();
      } finally {
        tmpCat.close();
      }
    }

    // 若 lessons 目录存在，将人类编辑的 lessons/*.md 同步进 SQLite（不额外播种、用完即关）
    const lessonsDir = path.join(this.store.memoryDir, 'lessons');
    if (fs.existsSync(lessonsDir)) {
      try {
        const tmpLes = new LessonSkillStore({
          memoryDir: this.store.memoryDir,
          seedDefaults: false,
        });
        tmpLes.close();
      } catch {
        // non-fatal
      }
    }

    const privateParts = this.store.listAllPrivatePartsForIndex();
    const modules = this.store.listModulesForIndex();
    const lessons = this.store.listLessonsForIndex();
    const allSeries = this.store.listSeriesForIndex();

    const startedAt = Date.now();
    const initialSpaceId = computeEmbeddingSpaceId(cfg.embedding, embedding.detectedDim, embedding.activeDtype);
    const seriesNote =
      allSeries.length === 0
        ? '本地暂无离线参数包系列（仅同步私有料/模组/经验卡）；如需重建公开系列向量，请先导入离线参数包 (.db)。'
        : undefined;

    this.unifiedReindexJob = {
      status: 'running',
      phase: 'parts',
      spaceId: initialSpaceId,
      total: privateParts.length + modules.length + lessons.length + allSeries.length,
      done: 0,
      embedded: 0,
      skipped: 0,
      breakdown: {
        part: { total: privateParts.length, done: 0, embedded: 0, skipped: 0 },
        module: { total: modules.length, done: 0, embedded: 0, skipped: 0 },
        lesson: { total: lessons.length, done: 0, embedded: 0, skipped: 0 },
        part_series: { total: allSeries.length, done: 0, embedded: 0, skipped: 0 },
      },
      ...(seriesNote ? { seriesNote } : {}),
      startedAt,
      elapsedMs: 0,
    };

    const batchSize = clampInt(opts.batchSize, 32, 4, 128);
    const force = opts.force === true;

    this.unifiedReindexPromise = (async () => {
      try {
        // 1. Probe dimension and initialize space
        const probeVecs = await embedding.embed(['立创电子元器件选型向量空间探测 3.3V LDO'], 'doc');
        if (!probeVecs || !probeVecs[0] || probeVecs[0].length === 0) {
          throw new Error(embedding.lastError || 'Embedding 模型未返回有效向量');
        }
        const dim = probeVecs[0].length;
        const spaceId = computeEmbeddingSpaceId(cfg.embedding, dim, embedding.activeDtype);
        this.unifiedReindexJob.spaceId = spaceId;
        this.store.touchSpace(spaceId, {
          provider: cfg.embedding.provider,
          modelId: cfg.embedding.modelId,
          dim,
          quant: cfg.embedding.quantization,
        });

        const syncPhase = async <T>(
          phase: 'parts' | 'modules' | 'lessons' | 'series',
          entityType: 'part' | 'module' | 'lesson' | 'part_series',
          items: T[],
          extract: (item: T) => { id: string; partitionKey: string; contentHash: string; docText: string },
          onBeforeItem?: (item: T) => void,
        ): Promise<void> => {
          this.unifiedReindexJob.phase = phase;
          const bucket = this.unifiedReindexJob.breakdown[entityType];
          const existingHashes = force
            ? new Map<string, string>()
            : this.store.getEntityEmbeddingHashes({ entityType, spaceId });

          const pending: Array<{ id: string; partitionKey: string; contentHash: string; docText: string }> = [];
          for (const item of items) {
            onBeforeItem?.(item);
            const meta = extract(item);
            if (!meta.id) continue;
            if (!force && meta.contentHash && existingHashes.get(meta.id) === meta.contentHash) {
              bucket.skipped += 1;
              bucket.done += 1;
              this.unifiedReindexJob.skipped += 1;
              this.unifiedReindexJob.done += 1;
            } else {
              pending.push(meta);
            }
          }
          this.unifiedReindexJob.elapsedMs = Date.now() - startedAt;

          for (let i = 0; i < pending.length; i += batchSize) {
            const chunk = pending.slice(i, i + batchSize);
            const vecs = await embedding.embed(
              chunk.map((c) => c.docText || c.id),
              'doc',
            );
            if (!vecs || vecs.length !== chunk.length) {
              throw new Error(embedding.lastError || `批量向量生成失败 (${entityType}, offset=${i})`);
            }
            for (let j = 0; j < chunk.length; j += 1) {
              const c = chunk[j];
              const vec = vecs[j];
              if (!vec || vec.length !== dim) {
                throw new Error(`向量维度不一致 (${entityType}:${c.id}, expected=${dim}, got=${vec?.length ?? 0})`);
              }
              this.store.upsertEntityEmbedding({
                entityType,
                entityId: c.id,
                partitionKey: c.partitionKey,
                spaceId,
                vector: vec,
                quant: cfg.embedding.quantization,
                contentHash: c.contentHash,
              });
              bucket.embedded += 1;
              bucket.done += 1;
              this.unifiedReindexJob.embedded += 1;
              this.unifiedReindexJob.done += 1;
            }
            this.unifiedReindexJob.elapsedMs = Date.now() - startedAt;
          }
        };

        // Phase 1: Private parts
        await syncPhase('parts', 'part', privateParts, (p) => ({
          id: p.lcsc_id,
          partitionKey: '',
          contentHash: p.content_hash,
          docText: buildPartDocumentText(p).slice(0, 1200),
        }));

        // Phase 2: Subcircuit modules
        await syncPhase('modules', 'module', modules, (m) => ({
          id: m.module_id,
          partitionKey: m.domain,
          contentHash: m.content_hash,
          docText: [
            m.title,
            m.domain,
            m.summary,
            m.key_tradeoffs,
            m.input_rails.join(' '),
            m.output_rails.join(' '),
            m.interfaces.join(' '),
            m.core_lcsc_ids.join(' '),
          ]
            .filter(Boolean)
            .join(' | ')
            .slice(0, 1200),
        }));

        // Phase 3: Design lessons
        await syncPhase('lessons', 'lesson', lessons, (l) => ({
          id: l.lesson_id,
          partitionKey: l.kind,
          contentHash: l.content_hash,
          docText: [
            l.title,
            l.tags.join(' '),
            l.scenario,
            l.pitfall,
            l.remedy,
            l.body.slice(0, 600),
          ]
            .filter(Boolean)
            .join(' | ')
            .slice(0, 1200),
        }));

        // Phase 4: Catalog part series
        await syncPhase(
          'series',
          'part_series',
          allSeries,
          (s) => ({
            id: s.series_id,
            partitionKey: s.catalog_code,
            contentHash: s.content_hash,
            docText: [
              s.display_name,
              s.official_series,
              s.catalog_name,
              s.overview_text,
              s.feature_bullets.slice(0, 3).join(' '),
              s.function_tags.join(' '),
            ]
              .filter(Boolean)
              .join(' | ')
              .slice(0, 500),
          }),
          (s) => {
            if (s.rep_lcsc_id) {
              this.store.upsertSeriesVectorRef({
                series_id: s.series_id,
                catalog_code: s.catalog_code,
                catalog_name: s.catalog_name,
                display_name: s.display_name,
                rep_lcsc_id: s.rep_lcsc_id,
              });
            }
          },
        );

        // Auto-persist memory.activeSpaceId = spaceId on completion!
        this.persistActiveSpaceId(spaceId);
        this.store.pruneIdleSpaces(spaceId, cfg.maxVectorSpaces);

        const finishedAt = Date.now();
        this.unifiedReindexJob = {
          ...this.unifiedReindexJob,
          status: 'done',
          phase: 'done',
          spaceId,
          finishedAt,
          elapsedMs: finishedAt - startedAt,
        };
        this.catalogReindexJob = {
          status: 'done',
          spaceId,
          total: this.unifiedReindexJob.breakdown.part_series.total,
          done: this.unifiedReindexJob.breakdown.part_series.done,
          embedded: this.unifiedReindexJob.breakdown.part_series.embedded,
          skipped: this.unifiedReindexJob.breakdown.part_series.skipped,
          startedAt,
          finishedAt,
          elapsedMs: finishedAt - startedAt,
        };
      } catch (err) {
        const finishedAt = Date.now();
        this.unifiedReindexJob = {
          ...this.unifiedReindexJob,
          status: 'error',
          finishedAt,
          elapsedMs: finishedAt - startedAt,
          error: formatError(err),
        };
      } finally {
        this.unifiedReindexPromise = null;
      }
      return this.getUnifiedReindexStatus();
    })();

    return this.getUnifiedReindexStatus();
  }

  getCatalogReindexStatus(): NonNullable<PartsMemoryStats['catalogReindexJob']> {
    if (this.catalogReindexJob.status === 'running' && this.catalogReindexJob.startedAt) {
      return {
        ...this.catalogReindexJob,
        elapsedMs: Date.now() - this.catalogReindexJob.startedAt,
      };
    }
    return { ...this.catalogReindexJob };
  }

  /**
   * 兼容入口：仅重建公开目录系列向量（现直接操作统一 parts-memory.db 的 parts_series 表）。
   */
  startCatalogSeriesReindex(opts: { rebuildSeries?: boolean; force?: boolean; batchSize?: number } = {}): NonNullable<
    PartsMemoryStats['catalogReindexJob']
  > {
    if (this.catalogReindexJob.status === 'running') {
      return this.getCatalogReindexStatus();
    }
    const cfg = this.getMemoryConfig();
    if (!cfg.enabled) {
      this.catalogReindexJob = {
        status: 'error',
        total: 0,
        done: 0,
        embedded: 0,
        skipped: 0,
        error: '物料记忆与向量检索未开启',
      };
      return this.getCatalogReindexStatus();
    }
    const embedding = this.getEmbeddingDriver(cfg);
    if (embedding.provider === 'disabled') {
      this.catalogReindexJob = {
        status: 'error',
        total: 0,
        done: 0,
        embedded: 0,
        skipped: 0,
        error: '当前为 Lite 模式（未启用 Embedding 模型），请先切换为本地 ONNX 或外部 Embedding 模型再从本地 SQL 生成新向量空间。',
      };
      return this.getCatalogReindexStatus();
    }

    if (opts.rebuildSeries) {
      const tmpCat = new LcscCatalogStore({
        dbPath: this.store.coreDbPath,
        memoryDir: this.store.memoryDir,
      });
      try {
        tmpCat.rebuildSeriesIndex();
      } finally {
        tmpCat.close();
      }
    }
    const allSeries = this.store.listSeriesForIndex();
    if (allSeries.length === 0) {
      this.catalogReindexJob = {
        status: 'error',
        total: 0,
        done: 0,
        embedded: 0,
        skipped: 0,
        error: '本地 parts-memory.db 中暂无系列数据，请先导入离线参数包 (.db) 或通过搜索积累常用料。',
      };
      return this.getCatalogReindexStatus();
    }

    const startedAt = Date.now();
    const initialSpaceId = computeEmbeddingSpaceId(cfg.embedding, embedding.detectedDim, embedding.activeDtype);
    this.catalogReindexJob = {
      status: 'running',
      spaceId: initialSpaceId,
      total: allSeries.length,
      done: 0,
      embedded: 0,
      skipped: 0,
      startedAt,
      elapsedMs: 0,
    };

    const batchSize = clampInt(opts.batchSize, 32, 4, 128);
    this.catalogReindexPromise = (async () => {
      try {
        const probeText = `${allSeries[0].display_name} | ${allSeries[0].catalog_name}`;
        const probeVecs = await embedding.embed([probeText], 'doc');
        if (!probeVecs || !probeVecs[0] || probeVecs[0].length === 0) {
          throw new Error(embedding.lastError || 'Embedding 模型未返回有效向量');
        }
        const dim = probeVecs[0].length;
        const spaceId = computeEmbeddingSpaceId(cfg.embedding, dim, embedding.activeDtype);
        this.catalogReindexJob.spaceId = spaceId;
        this.store.touchSpace(spaceId, {
          provider: cfg.embedding.provider,
          modelId: cfg.embedding.modelId,
          dim,
          quant: cfg.embedding.quantization,
        });

        const existingHashes = opts.force
          ? new Map<string, string>()
          : this.store.getEntityEmbeddingHashes({ entityType: 'part_series', spaceId });

        const pending: typeof allSeries = [];
        for (const s of allSeries) {
          if (s.rep_lcsc_id) {
            this.store.upsertSeriesVectorRef({
              series_id: s.series_id,
              catalog_code: s.catalog_code,
              catalog_name: s.catalog_name,
              display_name: s.display_name,
              rep_lcsc_id: s.rep_lcsc_id,
            });
          }
          if (!opts.force && existingHashes.get(s.series_id) === s.content_hash) {
            this.catalogReindexJob.skipped += 1;
            this.catalogReindexJob.done += 1;
          } else {
            pending.push(s);
          }
        }

        for (let i = 0; i < pending.length; i += batchSize) {
          const chunk = pending.slice(i, i + batchSize);
          const docs = chunk.map((s) =>
            [
              s.display_name,
              s.official_series,
              s.catalog_name,
              s.overview_text,
              s.feature_bullets.slice(0, 3).join(' '),
              s.function_tags.join(' '),
            ]
              .filter(Boolean)
              .join(' | ')
              .slice(0, 500),
          );
          const vecs = await embedding.embed(docs, 'doc');
          if (!vecs || vecs.length !== chunk.length) {
            throw new Error(embedding.lastError || `批量向量生成失败 (offset=${i})`);
          }
          for (let j = 0; j < chunk.length; j++) {
            const s = chunk[j];
            this.store.upsertEntityEmbedding({
              entityType: 'part_series',
              entityId: s.series_id,
              partitionKey: s.catalog_code,
              spaceId,
              vector: vecs[j],
              quant: cfg.embedding.quantization,
              contentHash: s.content_hash,
            });
            this.catalogReindexJob.embedded += 1;
            this.catalogReindexJob.done += 1;
          }
          this.catalogReindexJob.elapsedMs = Date.now() - startedAt;
        }

        this.persistActiveSpaceId(spaceId);
        const finishedAt = Date.now();
        this.catalogReindexJob = {
          ...this.catalogReindexJob,
          status: 'done',
          finishedAt,
          elapsedMs: finishedAt - startedAt,
        };
      } catch (err) {
        const finishedAt = Date.now();
        this.catalogReindexJob = {
          ...this.catalogReindexJob,
          status: 'error',
          finishedAt,
          elapsedMs: finishedAt - startedAt,
          error: formatError(err),
        };
      } finally {
        this.catalogReindexPromise = null;
      }
    })();

    return this.getCatalogReindexStatus();
  }

  mergeKnowledgePackage(packDbPath: string): KnowledgePackageMergeReport {
    const report = this.store.mergeKnowledgePackage(packDbPath);
    if (report.ok && report.mergedLessons > 0) {
      reloadLessonSkillStoreIfLoaded(this.store.memoryDir);
    }
    return report;
  }

  exportPrivateAssets(outDbPath: string): ExportPrivateAssetsResult {
    return this.store.exportPrivateAssets(outDbPath);
  }

  restoreSeedVectors(explicitSeedPath?: string): RestoreSeedVectorsResult {
    return this.store.restoreSeedVectors(explicitSeedPath);
  }

  getStats(): PartsMemoryStats {
    const cfg = this.getMemoryConfig();
    const driver = this.getEmbeddingDriver(cfg);
    const configuredSpaceId =
      driver.provider === 'disabled'
        ? undefined
        : computeEmbeddingSpaceId(cfg.embedding, driver.detectedDim, driver.activeDtype);
    const existingSpaces = this.store.listSpaces();
    const hasSpace = (id: string | undefined): boolean =>
      Boolean(id && existingSpaces.some((s) => s.space_id === id));

    const activeSpaceId =
      (hasSpace(cfg.activeSpaceId) ? cfg.activeSpaceId : undefined) ??
      (hasSpace(configuredSpaceId) ? configuredSpaceId : undefined) ??
      this.store.resolveInferenceSpaceId() ??
      configuredSpaceId ??
      undefined;

    const stats = this.store.getStats(activeSpaceId);
    stats.configuredSpaceId = configuredSpaceId;
    stats.unifiedReindexJob = this.getUnifiedReindexStatus();
    stats.catalogReindexJob = this.getCatalogReindexStatus();
    return stats;
  }

  compact(): { ok: boolean; coreDbBytes: number; vectorDbBytes: number } {
    return this.store.compact();
  }

  pruneSpaces(maxSpaces?: number): { removed: string[]; kept: string[] } {
    const cfg = this.getMemoryConfig();
    const driver = this.getEmbeddingDriver(cfg);
    const configuredSpaceId =
      driver.provider === 'disabled'
        ? ''
        : computeEmbeddingSpaceId(cfg.embedding, driver.detectedDim, driver.activeDtype);
    const protectedSpaceId =
      cfg.activeSpaceId?.trim() ||
      configuredSpaceId ||
      this.store.resolveInferenceSpaceId() ||
      '';
    return this.store.pruneIdleSpaces(protectedSpaceId, maxSpaces ?? cfg.maxVectorSpaces);
  }

  deleteSpace(spaceId: string): {
    ok: boolean;
    deleted: boolean;
    spaceId: string;
    removedVectors: number;
    vectorDbBytes: number;
    error?: string;
  } {
    const target = String(spaceId ?? '').trim();
    const res = this.store.deleteSpace(target);
    if (res.deleted) {
      const cfg = this.getMemoryConfig();
      if (cfg.activeSpaceId?.trim() === target) {
        if (!this.opts.readConfig) {
          try {
            updateMemoryToolsConfig({ activeSpaceId: '' });
          } catch {
            // best-effort
          }
        } else {
          try {
            const liveCfg = this.opts.readConfig();
            if (liveCfg?.memory) liveCfg.memory.activeSpaceId = '';
          } catch {
            // ignore
          }
        }
      }
    }
    return res;
  }

  async testEmbedding(
    override?: Partial<PartsMemoryConfig['embedding']>,
  ): Promise<ProviderTestResult> {
    const stored = this.getMemoryConfig().embedding;
    const raw = override && typeof override === 'object' ? override : {};
    const merged: PartsMemoryConfig['embedding'] = {
      ...stored,
      ...raw,
      apiKey:
        typeof raw.apiKey === 'string' && raw.apiKey.trim()
          ? raw.apiKey.trim()
          : stored.apiKey,
      baseUrl:
        'baseUrl' in raw
          ? typeof raw.baseUrl === 'string' && raw.baseUrl.trim()
            ? raw.baseUrl.trim()
            : undefined
          : stored.baseUrl,
      apiProvider:
        'apiProvider' in raw
          ? typeof raw.apiProvider === 'string' && raw.apiProvider.trim()
            ? raw.apiProvider.trim()
            : undefined
          : stored.apiProvider,
    };
    return await testEmbeddingProvider(this.effectiveEmbeddingCfg(merged), this.providerOpts());
  }

  async testReranker(
    override?: Partial<PartsMemoryConfig['reranker']>,
  ): Promise<ProviderTestResult> {
    const stored = this.getMemoryConfig().reranker;
    const raw = override && typeof override === 'object' ? override : {};
    const merged: PartsMemoryConfig['reranker'] = {
      ...stored,
      ...raw,
      apiKey:
        typeof raw.apiKey === 'string' && raw.apiKey.trim()
          ? raw.apiKey.trim()
          : stored.apiKey,
      baseUrl:
        'baseUrl' in raw
          ? typeof raw.baseUrl === 'string' && raw.baseUrl.trim()
            ? raw.baseUrl.trim()
            : undefined
          : stored.baseUrl,
      apiProvider:
        'apiProvider' in raw
          ? typeof raw.apiProvider === 'string' && raw.apiProvider.trim()
            ? raw.apiProvider.trim()
            : undefined
          : stored.apiProvider,
    };
    return await testRerankerProvider(this.effectiveRerankerCfg(merged), this.providerOpts());
  }

  async testSummarizer(
    override?: Partial<PartsMemoryConfig['summarizer']>,
  ): Promise<ProviderTestResult & { model?: string; detail?: string }> {
    const started = Date.now();
    const stored = this.getMemoryConfig().summarizer;
    const raw = override && typeof override === 'object' ? override : {};
    const merged: PartsMemoryConfig['summarizer'] = {
      ...stored,
      ...raw,
      apiKey:
        typeof raw.apiKey === 'string' && raw.apiKey.trim()
          ? raw.apiKey.trim()
          : stored.apiKey,
      baseUrl:
        'baseUrl' in raw
          ? typeof raw.baseUrl === 'string' && raw.baseUrl.trim()
            ? raw.baseUrl.trim()
            : undefined
          : stored.baseUrl,
    };
    const resolved = resolveSummarizerConfig(merged);
    if (!resolved.modelId) {
      return {
        ok: false,
        latencyMs: Date.now() - started,
        error: '缺少 Summarizer Model ID，请先选择或填写模型名称',
      };
    }
    if (!resolved.baseUrl) {
      return {
        ok: false,
        latencyMs: Date.now() - started,
        error: `缺少提供商 "${resolved.provider}" 的 Base URL，请先配置或选择预设`,
      };
    }
    const endpoint = resolveApiEndpoint(resolved.baseUrl, '/chat/completions');
    if (!endpoint) {
      return {
        ok: false,
        latencyMs: Date.now() - started,
        error: '无效的 Summarizer Base URL',
      };
    }
    if (!resolved.apiKey && !isLocalEndpointUrl(resolved.baseUrl)) {
      return {
        ok: false,
        latencyMs: Date.now() - started,
        error: `未找到提供商 "${resolved.provider}" 的 API Key，请先填写或在「模型」页配置`,
      };
    }
    try {
      const fetchImpl = this.opts.fetchImpl ?? fetch;
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (resolved.apiKey) headers.Authorization = `Bearer ${resolved.apiKey}`;
      const res = await fetchImpl(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: resolved.modelId,
          messages: [{ role: 'user', content: 'Reply OK.' }],
          max_tokens: 8,
          temperature: 0,
        }),
        signal: AbortSignal.timeout(this.opts.timeoutMs ?? 15_000),
      });
      const latencyMs = Date.now() - started;
      if (!res.ok) {
        const txt = await res.text().catch(() => '');
        return {
          ok: false,
          latencyMs,
          error: `chat/completions HTTP ${res.status}${txt ? `: ${txt.slice(0, 180)}` : ''}`,
        };
      }
      const data = (await res.json().catch(() => ({}))) as { model?: string };
      const resolvedModel =
        typeof data.model === 'string' && data.model.trim() ? data.model.trim() : resolved.modelId;
      return {
        ok: true,
        latencyMs,
        model: resolvedModel,
        detail: resolvedModel,
      };
    } catch (err) {
      return {
        ok: false,
        latencyMs: Date.now() - started,
        error: `summarizer 请求失败: ${formatError(err)}`,
      };
    }
  }
  close(): void {
    this.embeddingDriver?.dispose();
    this.rerankerDriver?.dispose();
    this.store.close();
  }
}
export function createPartsMemoryService(
  opts: PartsMemoryServiceOptions = {},
): PartsMemoryService {
  return new PartsMemoryService(opts);
}
let singleton: { key: string; service: PartsMemoryService } | null = null;
export function getPartsMemoryService(): PartsMemoryService {
  const memoryDir = resolveMemoryDir();
  if (!singleton || singleton.key !== memoryDir) {
    try {
      singleton?.service.close();
    } catch {
      // ignore
    }
    singleton = { key: memoryDir, service: createPartsMemoryService() };
  }
  return singleton.service;
}
export function resetPartsMemoryService(): void {
  try {
    singleton?.service.close();
  } catch {
    // ignore
  }
  singleton = null;
}/**
 * Module-level helper used by `searchParts` to denoise live LCSC results with the
 * configured memory reranker. Any failure (or a disabled memory subsystem) must
 * return the original ordering untouched.
 */
export async function maybeRerankSearchResults<
  T extends {
    lcsc_id: string;
    mpn?: string;
    package?: string;
    brand?: string;
    summary?: string;
    params?: Record<string, string>;
  },
>(query: string, results: T[]): Promise<T[]> {
  try {
    return await getPartsMemoryService().maybeRerankSearchResults(query, results);
  } catch {
    return results;
  }
}
