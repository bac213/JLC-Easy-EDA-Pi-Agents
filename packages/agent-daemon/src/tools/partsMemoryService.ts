import fs from 'node:fs';
import path from 'node:path';
import type { CircuitYaml } from '@eda-pi/protocol';
import type { PartSearchResult } from './partsService.js';
import {
  clearToolsConfigCache,
  readToolsConfig,
  resolveMemorySummarizerApiKey,
  resolveMemorySummarizerBaseUrl,
  resolvePiHomeDir,
  type MemoryTrustLevel,
  type PartsMemoryConfig,
  type ToolsConfig,
} from './toolsConfig.js';
import {
  PartsMemoryStore,
  buildPartDocumentText,
  isValidLcscId,
  normalizeLcscId,
  type ListPartsFilter,
  type PartCandidate,
  type PartMemoryRecord,
  type PartUpsertInput,
  type PartsMemorySearchFilters,
  type PartsMemoryStats,
  type SeriesVectorRef,
} from './partsMemoryStore.js';
import { extractSeriesMetadata, resolveCatalogPrefixes } from './lcscParamParser.js';
import { getLcscCatalogStore } from './lcscCatalogStore.js';
import {
  computeEmbeddingSpaceId,
  createEmbeddingDriver,
  createRerankerDriver,
  resolveApiEndpoint,
  testEmbeddingProvider,
  testRerankerProvider,
  type EmbeddingDriver,
  type ProviderTestResult,
  type RerankerDriver,
} from './partsMemoryProviders.js';
const RRF_K = 60;
const TRUST_BOOST: Record<MemoryTrustLevel, number> = {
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
  package?: string;
  basic_only?: boolean;
  verified_only?: boolean;
  include_blacklisted?: boolean;
  limit?: number;
}
export interface PartsMemorySearchResultItem {
  lcsc_id: string;
  mpn: string;
  brand: string;
  pkg: string;
  value: string;
  library_type: string;
  trust_level: MemoryTrustLevel;
  use_count: number;
  pins: Record<string, string>;
  tags: string[];
  notes: string;
  summary: string;
  projects: PartMemoryRecord['projects'];
  score: number;
  match_sources: string[];
}
export interface SearchPartsMemoryResult {
  ok: boolean;
  disabled?: boolean;
  query?: string;
  total: number;
  results: PartsMemorySearchResultItem[];
  degraded_reason?: string[];
  space_id?: string;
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
  /** 单次查询最多懒向量化多少条缺失/变更实体，避免冷启动卡顿 */
  maxLazyEmbed?: number;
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

export class PartsMemoryService {
  private readonly store: PartsMemoryStore;
  private readonly opts: PartsMemoryServiceOptions;
  private embeddingDriver: EmbeddingDriver | null = null;
  private embeddingSignature = '';
  private rerankerDriver: RerankerDriver | null = null;
  private rerankerSignature = '';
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
  private getEmbeddingDriver(cfg: PartsMemoryConfig): EmbeddingDriver {
    if (this.opts.embeddingDriver) return this.opts.embeddingDriver;
    const signature = JSON.stringify(cfg.embedding);
    if (!this.embeddingDriver || this.embeddingSignature !== signature) {
      this.embeddingDriver?.dispose();
      this.embeddingDriver = createEmbeddingDriver(cfg.embedding, this.providerOpts());
      this.embeddingSignature = signature;
    }
    return this.embeddingDriver;
  }
  private getRerankerDriver(cfg: PartsMemoryConfig): RerankerDriver {
    if (this.opts.rerankerDriver) return this.opts.rerankerDriver;
    const signature = JSON.stringify(cfg.reranker);
    if (!this.rerankerDriver || this.rerankerSignature !== signature) {
      this.rerankerDriver?.dispose();
      this.rerankerDriver = createRerankerDriver(cfg.reranker, this.providerOpts());
      this.rerankerSignature = signature;
    }
    return this.rerankerDriver;
  }
  /* ---------------------------------------------------------------- *
   * Hybrid retrieval
   * ---------------------------------------------------------------- */
  async searchPartsMemory(opts: SearchPartsMemoryOptions = {}): Promise<SearchPartsMemoryResult> {
    const cfg = this.getMemoryConfig();
    if (!cfg.enabled) {
      return { ok: true, disabled: true, total: 0, results: [] };
    }
    const query = (opts.query ?? '').trim();
    const limit = clampInt(opts.limit, 8, 1, 50);
    const filters: PartsMemorySearchFilters = {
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
    let vectorCandidates: PartCandidate[] = [];
    let spaceId: string | undefined;
    const embedding = this.getEmbeddingDriver(cfg);
    if (embedding.provider !== 'disabled' && query) {
      const vectors = await embedding.embed([query], 'query');
      const queryVec = vectors?.[0];
      if (!queryVec || queryVec.length === 0) {
        degraded.push(`vector: ${embedding.lastError ?? 'embedding 未返回向量'}`);
      } else {
        spaceId = computeEmbeddingSpaceId(cfg.embedding, queryVec.length);
        this.store.touchSpace(spaceId, {
          provider: cfg.embedding.provider,
          modelId: cfg.embedding.modelId,
          dim: queryVec.length,
          quant: cfg.embedding.quantization,
        });
        try {
          vectorCandidates = this.store.searchVectorCandidates(spaceId, queryVec, filters, recall);
        } catch (err) {
          degraded.push(`vector: ${formatError(err)}`);
        }
      }
    }
    // Reciprocal Rank Fusion
    const fused = new Map<
      string,
      { part: PartMemoryRecord; score: number; sources: Set<string> }
    >();
    const fuse = (candidates: PartCandidate[], source: string): void => {
      candidates.forEach((candidate, index) => {
        const id = candidate.part.lcsc_id;
        const contribution = 1 / (RRF_K + index + 1);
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
    fuse(ftsCandidates, 'fts');
    fuse(vectorCandidates, 'vector');
    let ranked = Array.from(fused.values())
      .map((entry) => ({
        ...entry,
        score: entry.score + (TRUST_BOOST[entry.part.trust_level] ?? 0),
      }))
      .sort((a, b) => b.score - a.score);
    const reranker = this.getRerankerDriver(cfg);
    if (reranker.provider !== 'disabled' && query && ranked.length >= 2) {
      const topK = Math.min(cfg.reranker.topK, ranked.length);
      const head = ranked.slice(0, topK);
      const docs = head.map((entry) => buildPartDocumentText(entry.part));
      const scores = await reranker.rerank(query, docs, topK);
      if (!scores || scores.length === 0) {
        degraded.push(`rerank: ${reranker.lastError ?? 'reranker 未返回结果'}`);
      } else {
        const ordered: typeof head = [];
        for (const s of scores) {
          const entry = head[s.index];
          if (entry && !ordered.includes(entry)) ordered.push(entry);
        }
        for (const entry of head) {
          if (!ordered.includes(entry)) ordered.push(entry);
        }
        for (const entry of ordered) entry.sources.add('rerank');
        ranked = [...ordered, ...ranked.slice(topK)];
      }
    }
    const results = ranked.slice(0, limit).map((entry) => ({
      lcsc_id: entry.part.lcsc_id,
      mpn: entry.part.mpn,
      brand: entry.part.brand,
      pkg: entry.part.pkg,
      value: entry.part.value,
      library_type: entry.part.library_type,
      trust_level: entry.part.trust_level,
      use_count: entry.part.use_count,
      pins: entry.part.pins,
      tags: entry.part.tags,
      notes: entry.part.notes,
      summary: entry.part.summary,
      projects: entry.part.projects,
      score: Number(entry.score.toFixed(6)),
      match_sources: Array.from(entry.sources),
    }));
    return {
      ok: true,
      ...(query ? { query } : {}),
      total: ranked.length,
      results,
      ...(spaceId ? { space_id: spaceId } : {}),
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
        const rel = path.join('.eda-agent', 'datasheets', `${item.lcsc_id}.pdf`);
        if (fs.existsSync(path.join(input.cwd, rel))) {
          datasheetPath = rel.replace(/\\/g, '/');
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
      const spaceId = computeEmbeddingSpaceId(cfg.embedding, dim);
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
      const scores = await driver.rerank(trimmed, docs, results.length);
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
      const spaceId = computeEmbeddingSpaceId(cfg.embedding, dim);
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
  getPart(lcscId: string): PartMemoryRecord | null {
    return this.store.getPart(lcscId);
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
  }): void {
    const text = input.docText.trim();
    if (!text) return;
    void (async () => {
      try {
        const cfg = this.getMemoryConfig();
        if (!cfg.enabled) return;
        const driver = this.getEmbeddingDriver(cfg);
        if (driver.provider === 'disabled') return;
        const vecs = await driver.embed([text], 'doc');
        const vec = vecs?.[0];
        if (!vec || vec.length === 0) return;
        const spaceId = computeEmbeddingSpaceId(cfg.embedding, vec.length);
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
    const vectorHits: Array<{ id: string; score: number }> = [];
    const vectorScoreById = new Map<string, number>();
    if (cfg.enabled) {
      const embedding = this.getEmbeddingDriver(cfg);
      if (embedding.provider !== 'disabled') {
        try {
          const qVecs = await embedding.embed([query], 'query');
          const queryVec = qVecs?.[0];
          if (!queryVec || queryVec.length === 0) {
            degraded.push(`vector: ${embedding.lastError ?? 'embedding 未返回向量'}`);
          } else {
            spaceId = computeEmbeddingSpaceId(cfg.embedding, queryVec.length);
            this.store.touchSpace(spaceId, {
              provider: cfg.embedding.provider,
              modelId: cfg.embedding.modelId,
              dim: queryVec.length,
              quant: cfg.embedding.quantization,
            });
            const existingHashes = this.store.getEntityEmbeddingHashes({
              entityType: opts.entityType,
              spaceId,
              partitionKey: opts.partitionKey,
            });
            const maxLazy = Math.max(0, opts.maxLazyEmbed ?? 48);
            const missing = opts.corpus
              .filter((d) => existingHashes.get(d.id) !== d.contentHash && d.docText.trim().length > 0)
              .slice(0, maxLazy);
            if (missing.length > 0) {
              const docVecs = await embedding.embed(
                missing.map((m) => m.docText),
                'doc',
              );
              if (docVecs && docVecs.length === missing.length) {
                for (let i = 0; i < missing.length; i += 1) {
                  const vec = docVecs[i];
                  if (!vec || vec.length === 0) continue;
                  this.store.upsertEntityEmbedding({
                    entityType: opts.entityType,
                    entityId: missing[i].id,
                    partitionKey: missing[i].partitionKey ?? opts.partitionKey,
                    spaceId,
                    vector: vec,
                    quant: cfg.embedding.quantization,
                    contentHash: missing[i].contentHash,
                  });
                  embeddedCount += 1;
                }
              } else {
                degraded.push(`vector_sync: ${embedding.lastError ?? '增量向量化未返回结果'}`);
              }
            }
            const rawVecHits = this.store.searchEntityVectors({
              entityType: opts.entityType,
              spaceId,
              queryVector: queryVec,
              partitionKey: opts.partitionKey,
              limit: Math.max(limit * 4, 24),
            });
            for (const vh of rawVecHits) {
              if (!corpusById.has(vh.entity_id)) continue;
              if (vh.score < 0.25) continue;
              vectorScoreById.set(vh.entity_id, vh.score);
              vectorHits.push({ id: vh.entity_id, score: vh.score });
            }
          }
        } catch (err) {
          degraded.push(`vector: ${formatError(err)}`);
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
        ...(degraded.length > 0 ? { degraded_reason: degraded } : {}),
      };
    }

    // 3. Reranker 精排 + 阈值闸
    let reranked = false;
    if (cfg.enabled) {
      const reranker = this.getRerankerDriver(cfg);
      if (reranker.provider !== 'disabled') {
        const topK = Math.min(Math.max(cfg.reranker.topK, limit * 2), ranked.length);
        const head = ranked.slice(0, topK);
        try {
          const scores = await reranker.rerank(
            query,
            head.map((e) => e.doc.docText.slice(0, 1500)),
            topK,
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
      maxLazyEmbed: input.maxLazyEmbed ?? 24,
    });
    return ranked.results.map((r) => r.id);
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
        : computeEmbeddingSpaceId(cfg.embedding, embedding.detectedDim);
    const preferredSpaceId =
      this.store.resolveInferenceSpaceId(cfg.activeSpaceId) ??
      (configuredSpaceId ? this.store.resolveInferenceSpaceId(configuredSpaceId) : null) ??
      this.store.resolveInferenceSpaceId();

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
      if (anchorRef) {
        excludeSeries.add(anchorRef.series_id);
        const anchorVec = this.store.getEntityVector('part_series', anchorRef.series_id, preferredSpaceId);
        if (anchorVec && anchorVec.length > 0) {
          const effectivePrefixes = prefixes.length > 0 ? prefixes : [anchorRef.catalog_code];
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

    // Path 2 (Tier 2 / Tier 3): 自由语义文本向量召回
    if (embedding.provider !== 'disabled') {
      const qVecs = await embedding.embed([q], 'query');
      const queryVec = qVecs?.[0];
      if (queryVec && queryVec.length > 0) {
        const spaceId = computeEmbeddingSpaceId(cfg.embedding, queryVec.length);
        const candidateSpaces: string[] = [];
        if (cfg.activeSpaceId) {
          const chosenMeta = this.store.listSpaces().find((s) => s.space_id === cfg.activeSpaceId);
          if (chosenMeta && chosenMeta.dim === queryVec.length) {
            candidateSpaces.push(cfg.activeSpaceId);
          }
        }
        if (!candidateSpaces.includes(spaceId)) candidateSpaces.push(spaceId);
        const altQuant = cfg.embedding.quantization === 'int8' ? 'fp16' : 'int8';
        const altSpaceId = computeEmbeddingSpaceId(
          { ...cfg.embedding, quantization: altQuant },
          queryVec.length,
        );
        if (!candidateSpaces.includes(altSpaceId)) candidateSpaces.push(altSpaceId);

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
        const scores = await reranker.rerank(q, docs, limit);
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
   * Tier 3 核心：用当前激活的 Embedding 模型（本地 ONNX CPU/GPU 或外接 OpenAI-compat API），
   * 将用户本地 lcsc-catalog.db 的全部有源 + 无源系列批量生成到对应向量空间（并同步 series_vector_refs）。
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

    const catalog = getLcscCatalogStore();
    if (opts.rebuildSeries) {
      catalog.rebuildSeriesIndex();
    }
    const allSeries = catalog.listSeries(undefined, 20000);
    if (allSeries.length === 0) {
      this.catalogReindexJob = {
        status: 'error',
        total: 0,
        done: 0,
        embedded: 0,
        skipped: 0,
        error: '本地 lcsc-catalog.db 中暂无系列数据，请先下载离线参数 SQL 或通过搜索积累常用料。',
      };
      return this.getCatalogReindexStatus();
    }

    const startedAt = Date.now();
    const initialSpaceId = computeEmbeddingSpaceId(cfg.embedding, embedding.detectedDim);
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
        const spaceId = computeEmbeddingSpaceId(cfg.embedding, dim);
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

  getStats(): PartsMemoryStats {
    const cfg = this.getMemoryConfig();
    const driver = this.getEmbeddingDriver(cfg);
    const configuredSpaceId =
      driver.provider === 'disabled'
        ? undefined
        : computeEmbeddingSpaceId(cfg.embedding, driver.detectedDim);
    const activeSpaceId =
      this.store.resolveInferenceSpaceId(cfg.activeSpaceId) ??
      configuredSpaceId ??
      this.store.resolveInferenceSpaceId() ??
      undefined;
    const stats = this.store.getStats(activeSpaceId);
    stats.configuredSpaceId = configuredSpaceId;
    stats.catalogReindexJob = this.getCatalogReindexStatus();

    try {
      const catalogPath = path.join(this.store.memoryDir, 'lcsc-catalog.db');
      stats.catalogDbPath = catalogPath;
      if (fs.existsSync(catalogPath)) {
        let bytes = 0;
        for (const suffix of ['', '-wal', '-shm']) {
          try {
            bytes += fs.statSync(`${catalogPath}${suffix}`).size;
          } catch {
            // ignore
          }
        }
        stats.catalogDbBytes = bytes;
        const catalogStats = getLcscCatalogStore().getStats();
        stats.catalogPartsCount = catalogStats.totalParts;
        stats.catalogSeriesCount = catalogStats.totalSeries;
        if (activeSpaceId && catalogStats.totalSeries > 0) {
          const activeSpace = stats.spaces.find((s) => s.space_id === activeSpaceId);
          const haveSeries = activeSpace?.series_vectors ?? 0;
          stats.missingCatalogSeriesForActiveSpace = Math.max(0, catalogStats.totalSeries - haveSeries);
        }
      } else {
        stats.catalogDbBytes = 0;
        stats.catalogPartsCount = 0;
        stats.catalogSeriesCount = 0;
      }
    } catch {
      // catalog stats are best-effort
    }
    return stats;
  }
  compact(): { ok: boolean; coreDbBytes: number; vectorDbBytes: number } {
    return this.store.compact();
  }
  pruneSpaces(maxSpaces?: number): { removed: string[]; kept: string[] } {
    const cfg = this.getMemoryConfig();
    const driver = this.getEmbeddingDriver(cfg);
    const active =
      driver.provider === 'disabled'
        ? ''
        : computeEmbeddingSpaceId(cfg.embedding, driver.detectedDim);
    return this.store.pruneIdleSpaces(active, maxSpaces ?? cfg.maxVectorSpaces);
  }
  async testEmbedding(): Promise<ProviderTestResult> {
    return await testEmbeddingProvider(this.getMemoryConfig().embedding, this.providerOpts());
  }
  async testReranker(): Promise<ProviderTestResult> {
    return await testRerankerProvider(this.getMemoryConfig().reranker, this.providerOpts());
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
  const memoryDir = path.join(resolvePiHomeDir(), 'memory');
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