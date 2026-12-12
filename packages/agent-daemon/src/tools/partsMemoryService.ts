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
} from './partsMemoryStore.js';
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
export class PartsMemoryService {
  private readonly store: PartsMemoryStore;
  private readonly opts: PartsMemoryServiceOptions;
  private embeddingDriver: EmbeddingDriver | null = null;
  private embeddingSignature = '';
  private rerankerDriver: RerankerDriver | null = null;
  private rerankerSignature = '';
  private reindexState: ReindexStatus = {
    inProgress: false,
    processed: 0,
    total: 0,
    lastError: null,
  };
  constructor(opts: PartsMemoryServiceOptions = {}) {
    this.opts = opts;
    this.store = opts.store ?? new PartsMemoryStore({ memoryDir: opts.memoryDir });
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
  getStats(): PartsMemoryStats {
    const cfg = this.getMemoryConfig();
    const driver = this.getEmbeddingDriver(cfg);
    const activeSpaceId =
      driver.provider === 'disabled'
        ? undefined
        : computeEmbeddingSpaceId(cfg.embedding, driver.detectedDim);
    return this.store.getStats(activeSpaceId);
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
    singleton = { key: memoryDir, service: createPartsMemoryService({ memoryDir }) };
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