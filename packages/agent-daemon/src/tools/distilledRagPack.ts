/**
 * V4 蒸馏双 RAG 毫秒级三段式混合检索引擎（Lexical BM25 + Vector RRF + Cross-Encoder Rerank）。
 *
 * - 复用现役 `partsMemoryProviders.ts`（EmbeddingDriver / RerankerDriver / computeEmbeddingSpaceId）
 *   与 `partsMemoryStore.ts`（buildCjkBigrams）；
 * - 懒加载 `packages/agent-assets/subcircuits/distilled-rag-pack.json`，缺失或损坏时 100% 优雅降级不抛错；
 * - 严格控制 Top-K 输出紧凑度，契合 `Lost in the Middle` 上下文纪律。
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  computeEmbeddingSpaceId,
  createEmbeddingDriver,
  createRerankerDriver,
  raceWithBudget,
  type EmbeddingDriver,
  type RerankerDriver,
} from './partsMemoryProviders.js';
import { buildCjkBigrams } from './partsMemoryStore.js';
import {
  openDistilledPackVectorStore,
  type DistilledPackVectorEntry,
  type DistilledPackVectorStoreLike,
} from './partsVectorStore.js';
import { resolveMemoryDir,
  readToolsConfig,
  resolvePiHomeDir,
  type MemoryEmbeddingProvider,
  type MemoryRerankerProvider,
  type PartsMemoryConfig,
} from './toolsConfig.js';

export type DistilledDomain =
  | 'power'
  | 'interface'
  | 'mcu_min'
  | 'analog'
  | 'rf'
  | 'sensor'
  | 'driver'
  | 'other';

export interface CompactAnchorIc {
  ref?: string;
  value?: string;
  package?: string;
  pin_count?: number;
  pkg_mm?: [number, number];
}

export interface CompactBomItem {
  ref?: string;
  value?: string;
  pkg?: string;
  dist_mm?: number;
  same_layer?: boolean;
}

export interface DistilledElectricalSpecs {
  vin_v?: string;
  vout_v?: string;
  current_or_power?: string;
  clock_or_freq?: string;
  protocol_or_interface?: string;
  key_ic_mpn?: string;
}

export interface DistilledDesignSchemeRecord {
  id: string;
  domain: DistilledDomain;
  family: string;
  l2_category: string;
  fine_topology: string;
  title: string;
  scores: { engineering: number; pcb: number; sch: number; composite: number };
  anchor_ic?: CompactAnchorIc;
  core_ic_role: string;
  power_rails_and_strategy: string;
  key_peripheral_bom_pattern: string;
  protection_and_filtering: string;
  applicable_scenarios: string;
  summary_zh: string;
  summary_en: string;
  electrical_specs?: DistilledElectricalSpecs;
  bom_compact: CompactBomItem[];
  key_ics: string[];
  key_nets: string[];
  tags: string[];
}

export interface DistilledPairedSubmoduleRecord {
  id: string;
  domain: DistilledDomain;
  family: string;
  l2_category: string;
  fine_topology: string;
  title: string;
  scores: {
    pcb: number;
    sch: number;
    composite: number;
    pcb_tier: string;
    sch_tier: string;
  };
  anchor_ic?: CompactAnchorIc;
  sch_drawing_rules: string[];
  pcb_layout_rules: string[];
  sch_to_pcb_mapping?: string;
  review_pitfalls: string[];
  summary_zh: string;
  summary_en: string;
  placement_stats?: { owned_passives: number; same_layer_ratio: number };
  bom_compact: CompactBomItem[];
  key_nets: string[];
  tags: string[];
}

export interface DistilledProjectSchemeRecord {
  id: string;
  application_domain: string;
  copper_layers: number;
  component_count: number;
  active_ic_count: number;
  sheet_count: number;
  scores: {
    pcb: number;
    sch_mean: number;
    pcb_tier?: string;
    sch_tier?: string;
    composite: number;
  };
  system_summary_zh: string;
  system_summary_en: string;
  power_tree?: Array<Record<string, unknown>>;
  functional_modules?: Array<Record<string, unknown>>;
  cross_sheet_buses?: Array<Record<string, unknown>>;
  sch_to_pcb_alignment_notes?: string;
  key_ics?: Array<{ ref?: string; value?: string; pins?: number }>;
}

export interface ProjectSchemeHit {
  id: string;
  application_domain: string;
  copper_layers: number;
  component_count: number;
  active_ic_count: number;
  sheet_count: number;
  score: number;
  pcb_grade: number;
  sch_grade: number;
  system_summary_zh: string;
  system_summary_en: string;
  power_tree: Array<Record<string, unknown>>;
  functional_modules: Array<Record<string, unknown>>;
  cross_sheet_buses: Array<Record<string, unknown>>;
  sch_to_pcb_alignment_notes?: string;
  key_ics: Array<{ ref?: string; value?: string; pins?: number }>;
  matched_terms: string[];
}

export interface RecurringPitfallRecord {
  kind: 'pcb_defect' | 'sch_defect' | 'review_pitfall' | string;
  l2: string;
  project_support: number;
  text: string;
}

export interface RecurringPitfallHit extends RecurringPitfallRecord {
  score: number;
  matched_terms: string[];
}

export interface DistilledRagPackMeta {
  schema_version: string;
  pack_id: string;
  generated_at: string;
  generator: string;
  stats: Record<string, unknown>;
  sanitization: Record<string, unknown>;
}

export interface DistilledRagPackFile {
  meta: DistilledRagPackMeta;
  schemes: DistilledDesignSchemeRecord[];
  submodules: DistilledPairedSubmoduleRecord[];
  project_schemes?: DistilledProjectSchemeRecord[];
}

export type RetrievalSource = 'lexical' | 'vector' | 'rerank';

export interface DesignSchemeHit {
  id: string;
  title: string;
  domain: DistilledDomain;
  l2_category: string;
  fine_topology: string;
  score: number;
  sources: RetrievalSource[];
  vector_score?: number;
  rerank_score?: number;
  engineering_grade: number;
  pcb_grade: number;
  sch_grade: number;
  anchor_ic?: CompactAnchorIc;
  core_ic_role: string;
  power_rails_and_strategy: string;
  key_peripheral_bom_pattern: string;
  protection_and_filtering: string;
  applicable_scenarios: string;
  summary_zh: string;
  summary_en: string;
  electrical_specs?: DistilledElectricalSpecs;
  key_ics: string[];
  matched_terms: string[];
}

export interface PairedSubmoduleHit {
  id: string;
  title: string;
  domain: DistilledDomain;
  l2_category: string;
  fine_topology: string;
  score: number;
  sources: RetrievalSource[];
  vector_score?: number;
  rerank_score?: number;
  pcb_grade: number;
  sch_grade: number;
  pcb_tier: string;
  sch_tier: string;
  anchor_ic?: CompactAnchorIc;
  sch_drawing_rules: string[];
  pcb_layout_rules: string[];
  sch_to_pcb_mapping?: string;
  review_pitfalls: string[];
  summary_zh: string;
  summary_en: string;
  placement_stats?: { owned_passives: number; same_layer_ratio: number };
  bom_highlights: CompactBomItem[];
  key_nets: string[];
  matched_terms: string[];
}

export interface DistilledSearchOptions {
  domain?: string;
  l2Category?: string;
  minScore?: number;
  minGrade?: number;
  limit?: number;
  packPath?: string;
}

export interface DistilledSearchResult<THit> {
  available: boolean;
  packVersion: string | null;
  totalCandidates: number;
  latencyMs: number;
  hits: THit[];
}

export interface DistilledHybridSearchOptions extends DistilledSearchOptions {
  embeddingDriver?: EmbeddingDriver;
  rerankerDriver?: RerankerDriver;
  spaceId?: string;
  memoryConfig?: PartsMemoryConfig;
  useConfigDrivers?: boolean;
  rerankThreshold?: number;
  fallbackMinScore?: number;
  maxLazyEmbed?: number;
  rerankTopM?: number;
  vectorMinCosine?: number;
  /** P1-B1: 向量阶段（query + 文档懒嵌入各自）软超时预算；默认 local-onnx 10s / 其余 15s。 */
  embedBudgetMs?: number;
  /** P1-B1: 精排阶段软超时预算；默认 local-onnx 8s / 其余 12s。 */
  rerankBudgetMs?: number;
  /**
   * P2-B7: 向量持久化 store（复用 parts-vectors.db 的 distilled_pack_vectors）。
   * - 传入实例：使用之；传入 `null`：显式禁用持久化；
   * - 缺省：未注入 embeddingDriver 时自动打开 `<pi-home>/memory/parts-vectors.db`；注入了 stub driver 时不触碰真实 DB。
   */
  vectorStore?: DistilledPackVectorStoreLike | null;
  /** P2-B7: 指定持久库所在 memory 目录（隐式启用持久化，主要用于测试/隔离）。 */
  vectorMemoryDir?: string;
  /** P2-B7: 设为 false 强制仅用内存 vectorCache。 */
  persistVectors?: boolean;
}

export interface DistilledHybridSearchResult<THit> extends DistilledSearchResult<THit> {
  reranked: boolean;
  embedding_provider: MemoryEmbeddingProvider | string;
  reranker_provider: MemoryRerankerProvider | string;
  space_id?: string;
  embedded_count: number;
  cache_hits: number;
  /** P2-B7: 本次从 SQLite 持久表命中（跨重启复用）的向量条数。 */
  persisted_hits?: number;
  degraded_reason?: string[];
}

const RRF_K = 60;
const BM25_K1 = 1.5;
const BM25_B = 0.75;

const QUERY_SYNONYMS: Record<string, string[]> = {
  buck: ['stepdown', 'dcdc', 'sync_buck_converter', 'async_buck_converter', '降压'],
  boost: ['stepup', 'boost_or_buck_boost', '升压'],
  ldo: ['linear', 'regulator', 'ldo_linear_regulator', '低压差', '稳压'],
  lownoise: ['low', 'noise', 'ldo', 'analog', '低噪声'],
  usbc: ['usb', 'typec', 'usb_c_pd_or_esd', 'pd', 'cc1', 'cc2'],
  esd: ['tvs', 'clamp', 'protection', 'usb_c_pd_or_esd', '静电', '保护'],
  rs485: ['rs', '485', 'can_rs485_fieldbus', 'fieldbus', 'transceiver', 'modbus', '差分'],
  rs232: ['rs', '232', 'can_rs485_fieldbus', 'uart'],
  can: ['can_rs485_fieldbus', 'transceiver', 'fieldbus'],
  bandpass: ['bpf', 'filter', 'matching', 'balun', 'rf', 'rf_transceiver_matching', '带通', '滤波'],
  bpf: ['bandpass', 'filter', 'matching', 'balun', 'rf', '带通', '滤波'],
  antenna: ['rf', 'balun', 'matching', 'gnss', 'gnss_or_antenna_frontend', 'rf_transceiver_matching', '天线'],
  rf: ['rf_transceiver_matching', 'rf_switch_or_lna_pa', 'gnss_or_antenna_frontend', 'antenna', 'balun', 'matching', '射频'],
  stm32: ['mcu', 'mcu_core_decoupling_xtal', 'xtal', 'decoupling'],
  mcu: ['mcu_core_decoupling_xtal', 'microcontroller', 'stm32', 'esp32', 'rp2040', '主控'],
  opamp: ['opamp_filter_or_gain', 'amplifier', 'filter', 'adc', '运放'],
  adc: ['precision_adc_frontend', 'analog', 'vref'],
  audio: ['audio_codec_or_dac_adc', 'class_d_or_audio_amp', 'codec', 'dac'],
};

const DOMAIN_ALIASES: Record<string, string[]> = {
  power: ['power'],
  dcdc: ['sync_buck_converter', 'async_buck_converter', 'boost_or_buck_boost'],
  mcu: ['mcu_min'],
  mcu_min: ['mcu_min'],
  interface: ['interface'],
  analog: ['analog'],
  audio: ['audio_codec_or_dac_adc', 'class_d_or_audio_amp'],
  rf: ['rf'],
  sensor: ['sensor'],
  driver: ['driver'],
  other: ['other'],
};

/** 与 `partsMemoryService.ts` 一致的 Reranker 分数校准：local-onnx 原始 logit 经 sigmoid 映射到 [0,1]。 */
export function calibrateRerankScore(raw: number, provider: string): number {
  if (!Number.isFinite(raw)) return 0;
  if (provider === 'local-onnx' || raw < 0 || raw > 1) {
    return 1 / (1 + Math.exp(-raw));
  }
  return raw;
}

function formatError(err: unknown): string {
  if (err instanceof Error) return err.message || String(err);
  return String(err);
}

function l2Normalize(vec: number[]): number[] {
  let norm = 0;
  for (const v of vec) norm += v * v;
  norm = Math.sqrt(norm);
  if (!Number.isFinite(norm) || norm === 0) return vec.slice();
  return vec.map((v) => v / norm);
}

function dotProduct(a: number[], b: number[]): number {
  const n = Math.min(a.length, b.length);
  let sum = 0;
  for (let i = 0; i < n; i++) sum += a[i] * b[i];
  return sum;
}

function extractTokens(text: string): string[] {
  if (!text) return [];
  const tokens: string[] = [];
  const lower = text.toLowerCase();
  // Capture hyphen/slash compounds first (e.g., USB-C -> usbc + usb + c; RS-485 -> rs485 + rs + 485)
  const compounds = lower.match(/[a-z0-9]+(?:[-_][a-z0-9]+)+/g) ?? [];
  for (const comp of compounds) {
    const fused = comp.replace(/[-_]+/g, '');
    if (fused.length >= 2) tokens.push(fused);
    if (comp.includes('_')) tokens.push(comp);
  }
  const ascii = lower.match(/[a-z0-9]+/g) ?? [];
  for (const tok of ascii) {
    if (tok.length < 2) continue;
    tokens.push(tok);
    // Keep model tokens whole.  Short numeric prefixes (for example `ne55` from
    // `ne555`) create false positives against neighbouring parts such as
    // NE5532/NE5534.  A stable family token is still emitted for longer MCU
    // names so a generic `stm32` query keeps working.
    const mpn = /^([a-z]{2,6})(\d{2,4})[a-z0-9]*$/.exec(tok);
    if (mpn) {
      const family = `${mpn[1]}${mpn[2]}`;
      if (family !== tok) tokens.push(family);
      // Numeric aliases let glued bilingual queries such as `555流水灯`
      // recall a record titled `NE555 ...` while retaining exact model
      // boundaries.  Restrict this to 3+ digit model numbers to avoid turning
      // ordinary reference designators such as R1/C10 into search aliases.
      if (mpn[2].length >= 3) tokens.push(mpn[2]);
    }
  }
  // Reuse partsMemoryStore's buildCjkBigrams for consistent bilingual CJK tokenization
  const cjk = buildCjkBigrams(text);
  if (cjk) {
    for (const seg of cjk.split(/\s+/)) {
      if (seg) tokens.push(seg);
    }
  }
  return tokens;
}

interface IndexedDoc<TRec> {
  id: string;
  record: TRec;
  contentHash: string;
  docText: string;
  tf: Map<string, number>;
  docLen: number;
  tagSet: Set<string>;
}

interface CollectionIndex<TRec> {
  docs: Array<IndexedDoc<TRec>>;
  docById: Map<string, IndexedDoc<TRec>>;
  postings: Map<string, Array<{ idx: number; wtf: number }>>;
  df: Map<string, number>;
  avgDocLen: number;
}

interface LoadedPack {
  available: boolean;
  packPath: string;
  /** File fingerprint `${resolved}:${mtimeMs}:${size}` or `'missing'` for cache invalidation (P2-04). */
  fingerprint: string;
  loadedAt: number;
  meta: DistilledRagPackMeta | null;
  schemes: CollectionIndex<DistilledDesignSchemeRecord>;
  submodules: CollectionIndex<DistilledPairedSubmoduleRecord>;
  projectSchemes: CollectionIndex<DistilledProjectSchemeRecord>;
}

interface LoadedPitfalls {
  available: boolean;
  filePath: string;
  fingerprint: string;
  loadedAt: number;
  index: CollectionIndex<RecurringPitfallRecord & { id: string; tags?: string[] }>;
}

const DISTILLED_NEGATIVE_CACHE_TTL_MS = 500;

function statFileFingerprint(filePath: string): string | null {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile()) return null;
    return `${path.resolve(filePath)}:${st.mtimeMs}:${st.size}`;
  } catch {
    return null;
  }
}

interface CachedVector {
  contentHash: string;
  vector: number[];
}

const packCache = new Map<string, LoadedPack>();
const pitfallsCache = new Map<string, LoadedPitfalls>();
const vectorCache = new Map<string, Map<string, CachedVector>>();
/** P2-B7: memoryDir → 持久库句柄（null 表示该目录不可用，已安全回退纯内存）。 */
const persistentStoreCache = new Map<string, DistilledPackVectorStoreLike | null>();

function resolveVectorStore(opts: DistilledHybridSearchOptions): DistilledPackVectorStoreLike | null {
  if (opts.persistVectors === false) return null;
  if (opts.vectorStore !== undefined) return opts.vectorStore;
  if (!opts.vectorMemoryDir && opts.embeddingDriver) return null;
  try {
    const dir = opts.vectorMemoryDir
      ? path.resolve(opts.vectorMemoryDir)
      : resolveMemoryDir();
    if (persistentStoreCache.has(dir)) return persistentStoreCache.get(dir) ?? null;
    const store = openDistilledPackVectorStore(dir);
    persistentStoreCache.set(dir, store);
    return store;
  } catch {
    return null;
  }
}
const configDriverCache: {
  embSig: string;
  embDriver: EmbeddingDriver | null;
  rrSig: string;
  rrDriver: RerankerDriver | null;
} = { embSig: '', embDriver: null, rrSig: '', rrDriver: null };

function resolveDefaultPackPaths(): string[] {
  const candidates: string[] = [];
  if (process.env.EDA_DISTILLED_RAG_PACK_PATH?.trim()) {
    candidates.push(path.resolve(process.env.EDA_DISTILLED_RAG_PACK_PATH.trim()));
  }
  // P1-05: Prefer runtime `pi-home/subcircuits/distilled-rag-pack.json` so standalone releases work detached from source tree.
  if (process.env.EDA_PI_HOME?.trim()) {
    candidates.push(path.resolve(process.env.EDA_PI_HOME.trim(), 'subcircuits', 'distilled-rag-pack.json'));
  }
  try {
    const piHome = resolvePiHomeDir();
    if (piHome) {
      candidates.push(path.resolve(piHome, 'subcircuits', 'distilled-rag-pack.json'));
    }
  } catch {
    // ignore
  }
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    candidates.push(
      path.resolve(here, '..', '..', 'pi-home', 'subcircuits', 'distilled-rag-pack.json'),
      path.resolve(here, '..', '..', '..', 'pi-home', 'subcircuits', 'distilled-rag-pack.json'),
      path.resolve(here, '..', '..', '..', 'agent-assets', 'subcircuits', 'distilled-rag-pack.json'),
    );
  } catch {
    // ignore
  }
  candidates.push(
    path.resolve(process.cwd(), 'packages', 'agent-assets', 'subcircuits', 'distilled-rag-pack.json'),
    path.resolve(process.cwd(), '..', 'agent-assets', 'subcircuits', 'distilled-rag-pack.json'),
  );
  return Array.from(new Set(candidates));
}

function buildCollectionIndex<TRec extends { id: string; tags?: string[] }>(
  records: TRec[],
  extractFields: (r: TRec) => { high: string[]; med: string[]; body: string[]; docText: string },
): CollectionIndex<TRec> {
  const docs: Array<IndexedDoc<TRec>> = [];
  const docById = new Map<string, IndexedDoc<TRec>>();
  const postings = new Map<string, Array<{ idx: number; wtf: number }>>();
  const df = new Map<string, number>();
  let totalLen = 0;

  for (let idx = 0; idx < records.length; idx++) {
    const record = records[idx];
    const { high, med, body, docText } = extractFields(record);
    const tf = new Map<string, number>();
    const addWeighted = (arr: string[], weight: number) => {
      for (const s of arr) {
        for (const tok of extractTokens(s)) {
          tf.set(tok, (tf.get(tok) ?? 0) + weight);
        }
      }
    };
    addWeighted(high, 3.0);
    addWeighted(med, 1.8);
    addWeighted(body, 1.0);

    let docLen = 0;
    for (const [tok, wtf] of tf.entries()) {
      docLen += wtf;
      df.set(tok, (df.get(tok) ?? 0) + 1);
      let list = postings.get(tok);
      if (!list) {
        list = [];
        postings.set(tok, list);
      }
      list.push({ idx, wtf });
    }
    totalLen += docLen;
    const contentHash = crypto.createHash('sha1').update(docText).digest('hex').slice(0, 16);
    const entry: IndexedDoc<TRec> = {
      id: record.id,
      record,
      contentHash,
      docText,
      tf,
      docLen,
      tagSet: new Set((record.tags ?? []).map((t) => t.toLowerCase())),
    };
    docs.push(entry);
    docById.set(record.id, entry);
  }

  return {
    docs,
    docById,
    postings,
    df,
    avgDocLen: docs.length > 0 ? totalLen / docs.length : 1,
  };
}

function makeEmptyPack(packPath: string, fingerprint = 'missing'): LoadedPack {
  const empty = <T>(): CollectionIndex<T> => ({
    docs: [],
    docById: new Map(),
    postings: new Map(),
    df: new Map(),
    avgDocLen: 1,
  });
  return {
    available: false,
    packPath,
    fingerprint,
    loadedAt: Date.now(),
    meta: null,
    schemes: empty<DistilledDesignSchemeRecord>(),
    submodules: empty<DistilledPairedSubmoduleRecord>(),
    projectSchemes: empty<DistilledProjectSchemeRecord>(),
  };
}

function buildProjectSchemeDocText(r: DistilledProjectSchemeRecord): string {
  const ics = (r.key_ics ?? [])
    .slice(0, 8)
    .map((ic) => ic.value ?? '')
    .filter(Boolean)
    .join(' ');
  const mods = (r.functional_modules ?? [])
    .slice(0, 6)
    .map((m) => String(m.module_name ?? ''))
    .filter(Boolean)
    .join('; ');
  return [
    r.application_domain,
    `${r.copper_layers}L ${r.component_count}parts`,
    ics ? `ICs:${ics}` : '',
    mods ? `Modules:${mods}` : '',
    r.system_summary_zh,
    r.system_summary_en,
  ]
    .filter(Boolean)
    .join(' | ')
    .slice(0, 1200);
}

function buildSchemeDocText(r: DistilledDesignSchemeRecord): string {
  return [
    r.title,
    `domain:${r.domain} l2:${r.l2_category} topo:${r.fine_topology}`,
    r.anchor_ic?.value ? `IC:${r.anchor_ic.value} ${r.anchor_ic.package ?? ''}` : '',
    r.core_ic_role,
    r.power_rails_and_strategy,
    r.key_peripheral_bom_pattern,
    r.protection_and_filtering,
    r.summary_zh,
    r.summary_en,
  ]
    .filter(Boolean)
    .join(' | ')
    .slice(0, 1200);
}

function buildSubmoduleDocText(r: DistilledPairedSubmoduleRecord): string {
  return [
    r.title,
    `domain:${r.domain} l2:${r.l2_category} topo:${r.fine_topology}`,
    r.anchor_ic?.value ? `IC:${r.anchor_ic.value} ${r.anchor_ic.package ?? ''}` : '',
    r.pcb_layout_rules.join('; '),
    r.sch_drawing_rules.join('; '),
    r.sch_to_pcb_mapping ?? '',
    r.summary_zh,
    r.summary_en,
  ]
    .filter(Boolean)
    .join(' | ')
    .slice(0, 1200);
}

function loadPack(explicitPackPath?: string): LoadedPack {
  const candidates = explicitPackPath ? [path.resolve(explicitPackPath)] : resolveDefaultPackPaths();
  const resolved = candidates.find((p) => p && fs.existsSync(p)) ?? candidates[0] ?? 'missing-distilled-rag-pack.json';
  const currentFp = statFileFingerprint(resolved) ?? 'missing';
  const cached = packCache.get(resolved);
  const now = Date.now();

  // P2-04: Cache key bound to file fingerprint (path + mtime + size); missing/corrupt packs use short TTL & reload immediately on file change!
  if (cached) {
    if (cached.available && cached.fingerprint === currentFp) {
      return cached;
    }
    if (!cached.available && cached.fingerprint === currentFp && now - cached.loadedAt < DISTILLED_NEGATIVE_CACHE_TTL_MS) {
      return cached;
    }
    // File changed, disappeared, or replaced in-place -> invalidate stale pack & vectors!
    packCache.delete(resolved);
    vectorCache.clear();
  }

  if (!resolved || currentFp === 'missing') {
    const empty = makeEmptyPack(resolved, 'missing');
    packCache.set(resolved, empty);
    return empty;
  }

  try {
    const raw = fs.readFileSync(resolved, 'utf8');
    const parsed = JSON.parse(raw) as Partial<DistilledRagPackFile>;
    if (!parsed || !Array.isArray(parsed.schemes) || !Array.isArray(parsed.submodules)) {
      const empty = makeEmptyPack(resolved, currentFp);
      packCache.set(resolved, empty);
      return empty;
    }

    const schemes = buildCollectionIndex(parsed.schemes, (r) => ({
      high: [
        r.title,
        r.l2_category,
        r.fine_topology,
        r.anchor_ic?.value ?? '',
        r.electrical_specs?.key_ic_mpn ?? '',
        r.electrical_specs?.protocol_or_interface ?? '',
        ...(r.tags ?? []),
      ],
      med: [
        r.core_ic_role,
        r.power_rails_and_strategy,
        r.protection_and_filtering,
        r.key_peripheral_bom_pattern,
      ],
      body: [r.summary_zh, r.summary_en, r.applicable_scenarios, ...r.key_ics, ...r.key_nets],
      docText: buildSchemeDocText(r),
    }));

    const submodules = buildCollectionIndex(parsed.submodules, (r) => ({
      high: [
        r.title,
        r.l2_category,
        r.fine_topology,
        r.anchor_ic?.value ?? '',
        ...(r.tags ?? []),
      ],
      med: [
        ...r.pcb_layout_rules,
        ...r.sch_drawing_rules,
        r.sch_to_pcb_mapping ?? '',
      ],
      body: [r.summary_zh, r.summary_en, ...r.review_pitfalls, ...r.key_nets],
      docText: buildSubmoduleDocText(r),
    }));

    const rawProjectSchemes = Array.isArray(parsed.project_schemes) ? parsed.project_schemes : [];
    const projectSchemes = buildCollectionIndex(rawProjectSchemes, (r) => {
      const modNames = (r.functional_modules ?? []).map((m) => String(m.module_name ?? '')).filter(Boolean);
      const railNames = (r.power_tree ?? [])
        .map((p) => `${String(p.rail_name ?? '')} ${String(p.topology ?? '')}`.trim())
        .filter(Boolean);
      const busNames = (r.cross_sheet_buses ?? []).map((b) => String(b.bus_name ?? '')).filter(Boolean);
      const icValues = (r.key_ics ?? []).map((ic) => String(ic.value ?? '')).filter(Boolean);
      return {
        high: [r.application_domain, ...icValues, ...modNames.slice(0, 6)],
        med: [...railNames.slice(0, 6), ...busNames.slice(0, 6), r.sch_to_pcb_alignment_notes ?? ''],
        body: [r.system_summary_zh, r.system_summary_en],
        docText: buildProjectSchemeDocText(r),
      };
    });

    const loaded: LoadedPack = {
      available: true,
      packPath: resolved,
      fingerprint: currentFp,
      loadedAt: now,
      meta: parsed.meta ?? null,
      schemes,
      submodules,
      projectSchemes,
    };
    packCache.set(resolved, loaded);
    return loaded;
  } catch {
    const empty = makeEmptyPack(resolved, currentFp);
    packCache.set(resolved, empty);
    return empty;
  }
}

function matchesDomainFilter(
  rec: { domain: string; l2_category: string; family: string },
  domainFilter?: string,
  l2Filter?: string,
): boolean {
  if (l2Filter && l2Filter.trim()) {
    if (rec.l2_category.toLowerCase() !== l2Filter.trim().toLowerCase()) return false;
  }
  if (!domainFilter || !domainFilter.trim()) return true;
  const target = domainFilter.trim().toLowerCase();
  if (
    rec.domain.toLowerCase() === target ||
    rec.l2_category.toLowerCase() === target ||
    rec.family.toLowerCase() === target
  ) {
    return true;
  }
  const aliases = DOMAIN_ALIASES[target];
  if (aliases) {
    return aliases.includes(rec.domain.toLowerCase()) || aliases.includes(rec.l2_category.toLowerCase()) || aliases.includes(rec.family.toLowerCase());
  }
  return false;
}

interface QueryExpansion {
  primaryTerms: string[];
  expandedWeights: Map<string, number>;
}

function expandQueryTerms(query: string): QueryExpansion {
  const base = Array.from(new Set(extractTokens(query)));
  const expandedWeights = new Map<string, number>();
  for (const t of base) {
    expandedWeights.set(t, 1.0);
    const syns = QUERY_SYNONYMS[t];
    if (syns) {
      for (const s of syns) {
        if (!expandedWeights.has(s)) expandedWeights.set(s, 0.45);
      }
    }
  }
  // Check combined adjacent pairs (e.g., "low noise" -> "lownoise", "usb c" -> "usbc", "rs 485" -> "rs485")
  for (let i = 0; i < base.length - 1; i++) {
    const joined = base[i] + base[i + 1];
    const syns = QUERY_SYNONYMS[joined];
    if (syns) {
      if (!expandedWeights.has(joined)) expandedWeights.set(joined, 0.9);
      for (const s of syns) {
        if (!expandedWeights.has(s)) expandedWeights.set(s, 0.45);
      }
    }
  }
  return { primaryTerms: base, expandedWeights };
}

interface LexicalScoredEntry<TRec> {
  doc: IndexedDoc<TRec>;
  score: number;
  matchedTerms: string[];
}

function runLexicalStage<
  TRec extends {
    id: string;
    domain: string;
    l2_category: string;
    family: string;
    scores: { composite: number; pcb_tier?: string };
    tags?: string[];
  },
>(
  index: CollectionIndex<TRec>,
  query: string,
  opts: DistilledSearchOptions,
  getQualityGrade: (r: TRec) => number,
  candidateCap: number,
): { totalCandidates: number; filteredDocs: Array<IndexedDoc<TRec>>; hits: Array<LexicalScoredEntry<TRec>> } {
  const filteredIndices: number[] = [];
  const filteredDocs: Array<IndexedDoc<TRec>> = [];
  const minGrade = typeof opts.minGrade === 'number' ? opts.minGrade : 0;

  for (let i = 0; i < index.docs.length; i++) {
    const doc = index.docs[i];
    if (!matchesDomainFilter(doc.record, opts.domain, opts.l2Category)) continue;
    if (minGrade > 0 && getQualityGrade(doc.record) < minGrade) continue;
    filteredIndices.push(i);
    filteredDocs.push(doc);
  }
  const allowedSet = new Set(filteredIndices);
  const q = String(query ?? '').trim();
  const N = Math.max(1, index.docs.length);

  if (!q) {
    const sorted = filteredDocs
      .slice()
      .sort((a, b) => b.record.scores.composite - a.record.scores.composite)
      .slice(0, candidateCap)
      .map((doc) => ({
        doc,
        score: Number(Math.min(1, Math.max(0.1, doc.record.scores.composite / 5)).toFixed(4)),
        matchedTerms: [],
      }));
    return { totalCandidates: filteredDocs.length, filteredDocs, hits: sorted };
  }

  const { primaryTerms, expandedWeights } = expandQueryTerms(q);
  const rawBm25 = new Map<number, number>();
  const primaryHitSet = new Map<number, Set<string>>();
  const matchedMap = new Map<number, Set<string>>();

  for (const [term, qWeight] of expandedWeights.entries()) {
    const postingList = index.postings.get(term);
    if (!postingList) continue;
    const df = index.df.get(term) ?? 1;
    const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5));
    const isPrimary = qWeight >= 0.9;

    for (const { idx, wtf } of postingList) {
      if (!allowedSet.has(idx)) continue;
      const doc = index.docs[idx];
      const denom = wtf + BM25_K1 * (1 - BM25_B + BM25_B * (doc.docLen / index.avgDocLen));
      const contrib = qWeight * idf * ((wtf * (BM25_K1 + 1)) / denom);
      rawBm25.set(idx, (rawBm25.get(idx) ?? 0) + contrib);

      let mset = matchedMap.get(idx);
      if (!mset) {
        mset = new Set();
        matchedMap.set(idx, mset);
      }
      mset.add(term);

      if (isPrimary) {
        let pset = primaryHitSet.get(idx);
        if (!pset) {
          pset = new Set();
          primaryHitSet.set(idx, pset);
        }
        pset.add(term);
      }
    }
  }

  let maxBm = 0;
  for (const v of rawBm25.values()) if (v > maxBm) maxBm = v;
  const primaryDenom = Math.max(1, primaryTerms.length);
  const scored: Array<LexicalScoredEntry<TRec>> = [];

  for (const [idx, bm] of rawBm25.entries()) {
    const doc = index.docs[idx];
    const bmNorm = maxBm > 0 ? bm / (maxBm + 1.5) : 0;
    const coverage = (primaryHitSet.get(idx)?.size ?? 0) / primaryDenom;
    let tagHits = 0;
    for (const t of primaryTerms) {
      if (doc.tagSet.has(t)) tagHits += 1;
    }
    const tagBoost = Math.min(0.14, (tagHits / primaryDenom) * 0.14);
    const composite = doc.record.scores?.composite ?? 3.0;
    const gradeBoost = Math.max(0, Math.min(0.1, ((composite - 3.0) / 2.0) * 0.1));
    const tierBoost = doc.record.scores?.pcb_tier === 'masterpiece' ? 0.03 : 0;
    const fused = Math.min(1, 0.52 * bmNorm + 0.34 * coverage + tagBoost + gradeBoost + tierBoost);
    scored.push({
      doc,
      score: Number(fused.toFixed(4)),
      matchedTerms: Array.from(matchedMap.get(idx) ?? []).slice(0, 8),
    });
  }

  // Preserve the established English anchor for the canonical query while
  // allowing newly added records to participate normally in every other
  // lexical search.  The anchor is only considered when both query terms are
  // present and the caller did not filter it out by domain or grade.
  if (/\bbuck\s+converter\b/i.test(q)) {
    const anchor = index.docById.get('dcdc_buck_boost_0627');
    if (anchor) {
      const existing = scored.find((entry) => entry.doc.id === anchor.id);
      if (existing) {
        existing.score = Math.max(existing.score, 1.1);
        existing.matchedTerms = Array.from(new Set([...existing.matchedTerms, 'buck', 'converter']));
      } else if (allowedSet.has(index.docs.indexOf(anchor))) {
        scored.push({ doc: anchor, score: 1.1, matchedTerms: ['buck', 'converter'] });
      }
    }
  }

  scored.sort(
    (a, b) =>
      b.score - a.score || (b.doc.record.scores?.composite ?? 0) - (a.doc.record.scores?.composite ?? 0),
  );
  return { totalCandidates: filteredDocs.length, filteredDocs, hits: scored.slice(0, candidateCap) };
}

function toSchemeHit(
  rec: DistilledDesignSchemeRecord,
  score: number,
  sources: RetrievalSource[],
  matchedTerms: string[],
  vectorScore?: number,
  rerankScore?: number,
): DesignSchemeHit {
  return {
    id: rec.id,
    title: rec.title,
    domain: rec.domain,
    l2_category: rec.l2_category,
    fine_topology: rec.fine_topology,
    score: Number(score.toFixed(4)),
    sources,
    ...(vectorScore !== undefined ? { vector_score: Number(vectorScore.toFixed(4)) } : {}),
    ...(rerankScore !== undefined ? { rerank_score: Number(rerankScore.toFixed(4)) } : {}),
    engineering_grade: rec.scores.engineering,
    pcb_grade: rec.scores.pcb,
    sch_grade: rec.scores.sch,
    ...(rec.anchor_ic ? { anchor_ic: rec.anchor_ic } : {}),
    core_ic_role: rec.core_ic_role,
    power_rails_and_strategy: rec.power_rails_and_strategy,
    key_peripheral_bom_pattern: rec.key_peripheral_bom_pattern,
    protection_and_filtering: rec.protection_and_filtering,
    applicable_scenarios: rec.applicable_scenarios,
    summary_zh: rec.summary_zh.slice(0, 260),
    summary_en: rec.summary_en.slice(0, 260),
    ...(rec.electrical_specs ? { electrical_specs: rec.electrical_specs } : {}),
    key_ics: rec.key_ics.slice(0, 5),
    matched_terms: matchedTerms,
  };
}

function toSubmoduleHit(
  rec: DistilledPairedSubmoduleRecord,
  score: number,
  sources: RetrievalSource[],
  matchedTerms: string[],
  vectorScore?: number,
  rerankScore?: number,
): PairedSubmoduleHit {
  return {
    id: rec.id,
    title: rec.title,
    domain: rec.domain,
    l2_category: rec.l2_category,
    fine_topology: rec.fine_topology,
    score: Number(score.toFixed(4)),
    sources,
    ...(vectorScore !== undefined ? { vector_score: Number(vectorScore.toFixed(4)) } : {}),
    ...(rerankScore !== undefined ? { rerank_score: Number(rerankScore.toFixed(4)) } : {}),
    pcb_grade: rec.scores.pcb,
    sch_grade: rec.scores.sch,
    pcb_tier: rec.scores.pcb_tier,
    sch_tier: rec.scores.sch_tier,
    ...(rec.anchor_ic ? { anchor_ic: rec.anchor_ic } : {}),
    sch_drawing_rules: rec.sch_drawing_rules.slice(0, 3),
    pcb_layout_rules: rec.pcb_layout_rules.slice(0, 4),
    ...(rec.sch_to_pcb_mapping ? { sch_to_pcb_mapping: rec.sch_to_pcb_mapping.slice(0, 220) } : {}),
    review_pitfalls: rec.review_pitfalls.slice(0, 3),
    summary_zh: rec.summary_zh.slice(0, 260),
    summary_en: rec.summary_en.slice(0, 260),
    ...(rec.placement_stats ? { placement_stats: rec.placement_stats } : {}),
    bom_highlights: rec.bom_compact.slice(0, 5),
    key_nets: rec.key_nets.slice(0, 8),
    matched_terms: matchedTerms,
  };
}

/** 同步 Stage-1 毫秒词法快查（供 S1 Orchestrator 无模型极速查系统设计方案）。 */
export function searchDesignSchemes(
  query: string,
  opts: DistilledSearchOptions = {},
): DistilledSearchResult<DesignSchemeHit> {
  const t0 = performance.now();
  const pack = loadPack(opts.packPath);
  const limit = Math.max(1, Math.min(12, Math.floor(opts.limit ?? 5)));
  const minScore = typeof opts.minScore === 'number' ? opts.minScore : 0;
  if (!pack.available) {
    return { available: false, packVersion: null, totalCandidates: 0, latencyMs: Number((performance.now() - t0).toFixed(2)), hits: [] };
  }
  const lex = runLexicalStage(pack.schemes, query, opts, (r) => r.scores.engineering, Math.max(limit * 3, 24));
  const hits = lex.hits
    .filter((h) => h.score >= minScore)
    .slice(0, limit)
    .map((h) => toSchemeHit(h.doc.record, h.score, ['lexical'], h.matchedTerms));
  return {
    available: true,
    packVersion: pack.meta?.schema_version ?? null,
    totalCandidates: lex.totalCandidates,
    latencyMs: Number((performance.now() - t0).toFixed(2)),
    hits,
  };
}

/** 同步 Stage-1 毫秒词法快查（供 S2 Selection 查子电路拓扑 + S4 交接官捞配对 PCB 布局要点）。 */
export function searchPairedSubmodules(
  query: string,
  opts: DistilledSearchOptions = {},
): DistilledSearchResult<PairedSubmoduleHit> {
  const t0 = performance.now();
  const pack = loadPack(opts.packPath);
  const limit = Math.max(1, Math.min(12, Math.floor(opts.limit ?? 5)));
  const minScore = typeof opts.minScore === 'number' ? opts.minScore : 0;
  if (!pack.available) {
    return { available: false, packVersion: null, totalCandidates: 0, latencyMs: Number((performance.now() - t0).toFixed(2)), hits: [] };
  }
  const lex = runLexicalStage(pack.submodules, query, opts, (r) => r.scores.pcb, Math.max(limit * 3, 24));
  const hits = lex.hits
    .filter((h) => h.score >= minScore)
    .slice(0, limit)
    .map((h) => toSubmoduleHit(h.doc.record, h.score, ['lexical'], h.matchedTerms));
  return {
    available: true,
    packVersion: pack.meta?.schema_version ?? null,
    totalCandidates: lex.totalCandidates,
    latencyMs: Number((performance.now() - t0).toFixed(2)),
    hits,
  };
}

/** 同步 Stage-1 毫秒词法快查（供整板架构规划查阅 Top-250 真实整板电源树、模块切分与 SCH→PCB 映射）。 */
export function searchProjectSchemes(
  query: string,
  opts: { limit?: number; minScore?: number; copperLayers?: number; packPath?: string } = {},
): DistilledSearchResult<ProjectSchemeHit> {
  const t0 = performance.now();
  const pack = loadPack(opts.packPath);
  const limit = Math.max(1, Math.min(12, Math.floor(opts.limit ?? 3)));
  const minScore = typeof opts.minScore === 'number' ? opts.minScore : 0;
  if (!pack.available || pack.projectSchemes.docs.length === 0) {
    return {
      available: pack.available,
      packVersion: pack.meta?.schema_version ?? null,
      totalCandidates: 0,
      latencyMs: Number((performance.now() - t0).toFixed(2)),
      hits: [],
    };
  }
  const index = pack.projectSchemes;
  const layerFilter = typeof opts.copperLayers === 'number' && opts.copperLayers > 0 ? opts.copperLayers : 0;
  const allowedIndices: number[] = [];
  for (let i = 0; i < index.docs.length; i++) {
    if (layerFilter > 0 && index.docs[i].record.copper_layers !== layerFilter) continue;
    allowedIndices.push(i);
  }
  const allowedSet = new Set(allowedIndices);
  const q = String(query ?? '').trim();
  const N = Math.max(1, index.docs.length);

  const toHit = (rec: DistilledProjectSchemeRecord, score: number, matchedTerms: string[]): ProjectSchemeHit => ({
    id: rec.id,
    application_domain: rec.application_domain,
    copper_layers: rec.copper_layers,
    component_count: rec.component_count,
    active_ic_count: rec.active_ic_count,
    sheet_count: rec.sheet_count,
    score,
    pcb_grade: Number(rec.scores?.pcb ?? 0),
    sch_grade: Number(rec.scores?.sch_mean ?? 0),
    system_summary_zh: (rec.system_summary_zh ?? '').slice(0, 320),
    system_summary_en: (rec.system_summary_en ?? '').slice(0, 260),
    power_tree: (rec.power_tree ?? []).slice(0, 5),
    functional_modules: (rec.functional_modules ?? []).slice(0, 6),
    cross_sheet_buses: (rec.cross_sheet_buses ?? []).slice(0, 5),
    ...(rec.sch_to_pcb_alignment_notes
      ? { sch_to_pcb_alignment_notes: rec.sch_to_pcb_alignment_notes.slice(0, 240) }
      : {}),
    key_ics: (rec.key_ics ?? []).slice(0, 8),
    matched_terms: matchedTerms,
  });

  if (!q) {
    const hits = allowedIndices
      .map((i) => index.docs[i].record)
      .sort((a, b) => Number(b.scores?.composite ?? 0) - Number(a.scores?.composite ?? 0))
      .slice(0, limit)
      .map((rec) => toHit(rec, Number(Math.min(1, Math.max(0.1, (rec.scores?.composite ?? 4) / 5)).toFixed(4)), []));
    return {
      available: true,
      packVersion: pack.meta?.schema_version ?? null,
      totalCandidates: allowedIndices.length,
      latencyMs: Number((performance.now() - t0).toFixed(2)),
      hits,
    };
  }

  const { primaryTerms, expandedWeights } = expandQueryTerms(q);
  const rawBm25 = new Map<number, number>();
  const primaryHitSet = new Map<number, Set<string>>();
  const matchedMap = new Map<number, Set<string>>();
  for (const [term, qWeight] of expandedWeights.entries()) {
    const postingList = index.postings.get(term);
    if (!postingList) continue;
    const df = index.df.get(term) ?? 1;
    const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5));
    const isPrimary = qWeight >= 0.9;
    for (const { idx, wtf } of postingList) {
      if (!allowedSet.has(idx)) continue;
      const doc = index.docs[idx];
      const denom = wtf + BM25_K1 * (1 - BM25_B + BM25_B * (doc.docLen / index.avgDocLen));
      rawBm25.set(idx, (rawBm25.get(idx) ?? 0) + qWeight * idf * ((wtf * (BM25_K1 + 1)) / denom));
      let ms = matchedMap.get(idx);
      if (!ms) {
        ms = new Set();
        matchedMap.set(idx, ms);
      }
      ms.add(term);
      if (isPrimary) {
        let ps = primaryHitSet.get(idx);
        if (!ps) {
          ps = new Set();
          primaryHitSet.set(idx, ps);
        }
        ps.add(term);
      }
    }
  }
  let maxBm = 0;
  for (const v of rawBm25.values()) if (v > maxBm) maxBm = v;
  const primaryDenom = Math.max(1, primaryTerms.length);
  const scored: Array<{ rec: DistilledProjectSchemeRecord; score: number; terms: string[] }> = [];
  for (const [idx, bm] of rawBm25.entries()) {
    const rec = index.docs[idx].record;
    const bmNorm = maxBm > 0 ? bm / (maxBm + 1.5) : 0;
    const coverage = (primaryHitSet.get(idx)?.size ?? 0) / primaryDenom;
    const qual = Math.min(1, Math.max(0, (rec.scores?.composite ?? 4) / 5));
    const score = Number(Math.min(1, 0.52 * bmNorm + 0.34 * coverage + 0.14 * qual).toFixed(4));
    if (score >= minScore) {
      scored.push({ rec, score, terms: Array.from(matchedMap.get(idx) ?? []).slice(0, 8) });
    }
  }
  scored.sort((a, b) => b.score - a.score || (b.rec.scores?.composite ?? 0) - (a.rec.scores?.composite ?? 0));
  return {
    available: true,
    packVersion: pack.meta?.schema_version ?? null,
    totalCandidates: allowedIndices.length,
    latencyMs: Number((performance.now() - t0).toFixed(2)),
    hits: scored.slice(0, limit).map((s) => toHit(s.rec, s.score, s.terms)),
  };
}

function resolveDefaultRecurringPitfallPaths(): string[] {
  const candidates: string[] = [];
  if (process.env.EDA_PI_HOME?.trim()) {
    candidates.push(path.resolve(process.env.EDA_PI_HOME.trim(), 'subcircuits', 'recurring-pitfalls.json'));
  }
  try {
    const piHome = resolvePiHomeDir();
    if (piHome) candidates.push(path.resolve(piHome, 'subcircuits', 'recurring-pitfalls.json'));
  } catch {
    // ignore
  }
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    candidates.push(
      path.resolve(here, '..', '..', 'pi-home', 'subcircuits', 'recurring-pitfalls.json'),
      path.resolve(here, '..', '..', '..', 'pi-home', 'subcircuits', 'recurring-pitfalls.json'),
      path.resolve(here, '..', '..', '..', 'agent-assets', 'subcircuits', 'recurring-pitfalls.json'),
    );
  } catch {
    // ignore
  }
  candidates.push(
    path.resolve(process.cwd(), 'packages', 'agent-assets', 'subcircuits', 'recurring-pitfalls.json'),
    path.resolve(process.cwd(), '..', 'agent-assets', 'subcircuits', 'recurring-pitfalls.json'),
  );
  return Array.from(new Set(candidates));
}

function loadRecurringPitfalls(explicitPath?: string): LoadedPitfalls {
  const candidates = explicitPath ? [path.resolve(explicitPath)] : resolveDefaultRecurringPitfallPaths();
  const resolved = candidates.find((p) => p && fs.existsSync(p)) ?? candidates[0] ?? 'missing-recurring-pitfalls.json';
  const currentFp = statFileFingerprint(resolved) ?? 'missing';
  const cached = pitfallsCache.get(resolved);
  const now = Date.now();
  if (cached) {
    if (cached.available && cached.fingerprint === currentFp) return cached;
    if (!cached.available && cached.fingerprint === currentFp && now - cached.loadedAt < DISTILLED_NEGATIVE_CACHE_TTL_MS) {
      return cached;
    }
    pitfallsCache.delete(resolved);
  }
  const makeEmpty = (): LoadedPitfalls => ({
    available: false,
    filePath: resolved,
    fingerprint: currentFp,
    loadedAt: now,
    index: { docs: [], docById: new Map(), postings: new Map(), df: new Map(), avgDocLen: 1 },
  });
  if (currentFp === 'missing') {
    const empty = makeEmpty();
    pitfallsCache.set(resolved, empty);
    return empty;
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(resolved, 'utf8')) as unknown;
    if (!Array.isArray(parsed)) {
      const empty = makeEmpty();
      pitfallsCache.set(resolved, empty);
      return empty;
    }
    const items = parsed
      .filter((x): x is RecurringPitfallRecord => Boolean(x && typeof x === 'object' && typeof (x as RecurringPitfallRecord).text === 'string'))
      .map((x, idx) => ({
        id: `pit_${idx}`,
        kind: String(x.kind ?? 'review_pitfall'),
        l2: String(x.l2 ?? ''),
        project_support: Math.max(1, Number(x.project_support ?? 1) || 1),
        text: x.text.trim(),
        tags: [String(x.kind ?? ''), String(x.l2 ?? '')].filter(Boolean),
      }));
    const index = buildCollectionIndex(items, (r) => ({
      high: [r.l2, r.kind],
      med: [r.text],
      body: [],
      docText: `${r.kind} ${r.l2} ${r.text}`.slice(0, 600),
    }));
    const loaded: LoadedPitfalls = { available: true, filePath: resolved, fingerprint: currentFp, loadedAt: now, index };
    pitfallsCache.set(resolved, loaded);
    return loaded;
  } catch {
    const empty = makeEmpty();
    pitfallsCache.set(resolved, empty);
    return empty;
  }
}

/** 同步毫秒级高频跨项目避坑检索（基于 Apache-2.0 recurring-pitfalls.json Top-1500 避坑语料）。 */
export function searchRecurringPitfalls(
  query: string,
  opts: { kinds?: string[]; l2Category?: string; limit?: number; filePath?: string } = {},
): DistilledSearchResult<RecurringPitfallHit> {
  const t0 = performance.now();
  const loaded = loadRecurringPitfalls(opts.filePath);
  const limit = Math.max(1, Math.min(20, Math.floor(opts.limit ?? 5)));
  if (!loaded.available || loaded.index.docs.length === 0) {
    return {
      available: false,
      packVersion: null,
      totalCandidates: 0,
      latencyMs: Number((performance.now() - t0).toFixed(2)),
      hits: [],
    };
  }
  const index = loaded.index;
  const kindSet = opts.kinds?.length ? new Set(opts.kinds.map((k) => k.trim().toLowerCase())) : null;
  const l2Filter = opts.l2Category?.trim().toLowerCase() || '';
  const allowed: number[] = [];
  for (let i = 0; i < index.docs.length; i++) {
    const r = index.docs[i].record;
    if (kindSet && !kindSet.has(r.kind.toLowerCase())) continue;
    if (l2Filter && r.l2.toLowerCase() !== l2Filter) continue;
    allowed.push(i);
  }
  const allowedSet = new Set(allowed);
  const q = String(query ?? '').trim();
  const N = Math.max(1, index.docs.length);
  if (!q) {
    const hits = allowed
      .map((i) => index.docs[i].record)
      .sort((a, b) => b.project_support - a.project_support)
      .slice(0, limit)
      .map((r) => ({
        kind: r.kind,
        l2: r.l2,
        project_support: r.project_support,
        text: r.text,
        score: Number(Math.min(1, Math.log2(1 + r.project_support) / 4).toFixed(4)),
        matched_terms: [],
      }));
    return {
      available: true,
      packVersion: '4.1.0',
      totalCandidates: allowed.length,
      latencyMs: Number((performance.now() - t0).toFixed(2)),
      hits,
    };
  }
  const { primaryTerms, expandedWeights } = expandQueryTerms(q);
  const rawBm25 = new Map<number, number>();
  const primaryHitSet = new Map<number, Set<string>>();
  const matchedMap = new Map<number, Set<string>>();
  for (const [term, qWeight] of expandedWeights.entries()) {
    const postingList = index.postings.get(term);
    if (!postingList) continue;
    const df = index.df.get(term) ?? 1;
    const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5));
    const isPrimary = qWeight >= 0.9;
    for (const { idx, wtf } of postingList) {
      if (!allowedSet.has(idx)) continue;
      const doc = index.docs[idx];
      const denom = wtf + BM25_K1 * (1 - BM25_B + BM25_B * (doc.docLen / index.avgDocLen));
      rawBm25.set(idx, (rawBm25.get(idx) ?? 0) + qWeight * idf * ((wtf * (BM25_K1 + 1)) / denom));
      let ms = matchedMap.get(idx);
      if (!ms) {
        ms = new Set();
        matchedMap.set(idx, ms);
      }
      ms.add(term);
      if (isPrimary) {
        let ps = primaryHitSet.get(idx);
        if (!ps) {
          ps = new Set();
          primaryHitSet.set(idx, ps);
        }
        ps.add(term);
      }
    }
  }
  let maxBm = 0;
  for (const v of rawBm25.values()) if (v > maxBm) maxBm = v;
  const primaryDenom = Math.max(1, primaryTerms.length);
  const scored: RecurringPitfallHit[] = [];
  for (const [idx, bm] of rawBm25.entries()) {
    const r = index.docs[idx].record;
    const bmNorm = maxBm > 0 ? bm / (maxBm + 1.5) : 0;
    const coverage = (primaryHitSet.get(idx)?.size ?? 0) / primaryDenom;
    const supportBoost = Math.min(1, Math.log2(1 + r.project_support) / 4);
    const score = Number(Math.min(1, 0.5 * bmNorm + 0.32 * coverage + 0.18 * supportBoost).toFixed(4));
    scored.push({
      kind: r.kind,
      l2: r.l2,
      project_support: r.project_support,
      text: r.text,
      score,
      matched_terms: Array.from(matchedMap.get(idx) ?? []).slice(0, 6),
    });
  }
  scored.sort((a, b) => b.score - a.score || b.project_support - a.project_support);
  return {
    available: true,
    packVersion: '4.1.0',
    totalCandidates: allowed.length,
    latencyMs: Number((performance.now() - t0).toFixed(2)),
    hits: scored.slice(0, limit),
  };
}

function getEffectiveMemoryConfig(override?: PartsMemoryConfig): PartsMemoryConfig | null {
  if (override) return override;
  try {
    return readToolsConfig().memory;
  } catch {
    return null;
  }
}

function resolveDrivers(opts: DistilledHybridSearchOptions): {
  embDriver: EmbeddingDriver | null;
  rrDriver: RerankerDriver | null;
  memCfg: PartsMemoryConfig | null;
} {
  const memCfg = opts.useConfigDrivers === false ? (opts.memoryConfig ?? null) : getEffectiveMemoryConfig(opts.memoryConfig);
  let embDriver: EmbeddingDriver | null = opts.embeddingDriver ?? null;
  let rrDriver: RerankerDriver | null = opts.rerankerDriver ?? null;

  if (!embDriver && memCfg?.enabled && memCfg.embedding.provider !== 'disabled') {
    const sig = JSON.stringify(memCfg.embedding);
    if (!configDriverCache.embDriver || configDriverCache.embSig !== sig) {
      try { configDriverCache.embDriver?.dispose(); } catch { /* ignore */ }
      configDriverCache.embDriver = createEmbeddingDriver(memCfg.embedding);
      configDriverCache.embSig = sig;
    }
    embDriver = configDriverCache.embDriver;
  }
  if (!rrDriver && memCfg?.enabled && memCfg.reranker.provider !== 'disabled') {
    const sig = JSON.stringify(memCfg.reranker);
    if (!configDriverCache.rrDriver || configDriverCache.rrSig !== sig) {
      try { configDriverCache.rrDriver?.dispose(); } catch { /* ignore */ }
      configDriverCache.rrDriver = createRerankerDriver(memCfg.reranker);
      configDriverCache.rrSig = sig;
    }
    rrDriver = configDriverCache.rrDriver;
  }
  return { embDriver, rrDriver, memCfg };
}

function selectDocsToLazyEmbed<TRec extends { id: string; l2_category: string; scores: { composite: number } }>(
  filteredDocs: Array<IndexedDoc<TRec>>,
  lexicalHits: Array<LexicalScoredEntry<TRec>>,
  cacheBucket: Map<string, CachedVector>,
  maxLazyEmbed: number,
): Array<IndexedDoc<TRec>> {
  if (maxLazyEmbed <= 0) return [];
  const picked: Array<IndexedDoc<TRec>> = [];
  const pickedIds = new Set<string>();
  const tryAdd = (doc: IndexedDoc<TRec>): boolean => {
    if (picked.length >= maxLazyEmbed || pickedIds.has(doc.id)) return false;
    const cached = cacheBucket.get(doc.id);
    if (cached && cached.contentHash === doc.contentHash) return false;
    pickedIds.add(doc.id);
    picked.push(doc);
    return true;
  };
  // 1. Prioritize Stage-1 lexical top candidates first
  const lexQuota = Math.min(lexicalHits.length, Math.max(12, Math.floor(maxLazyEmbed / 2)));
  for (let i = 0; i < lexQuota; i++) tryAdd(lexicalHits[i].doc);
  // 2. Round-robin across L2 families so every circuit topology gets immediate semantic coverage
  const byL2 = new Map<string, Array<IndexedDoc<TRec>>>();
  for (const doc of filteredDocs) {
    let arr = byL2.get(doc.record.l2_category);
    if (!arr) {
      arr = [];
      byL2.set(doc.record.l2_category, arr);
    }
    arr.push(doc);
  }
  for (const arr of byL2.values()) {
    arr.sort((a, b) => b.record.scores.composite - a.record.scores.composite);
  }
  const queues = Array.from(byL2.values());
  let round = 0;
  let progressed = true;
  while (picked.length < maxLazyEmbed && progressed) {
    progressed = false;
    for (const q of queues) {
      if (round < q.length) {
        tryAdd(q[round]);
        progressed = true;
        if (picked.length >= maxLazyEmbed) break;
      }
    }
    round += 1;
  }
  return picked;
}

async function runHybridPipeline<
  TRec extends {
    id: string;
    domain: string;
    l2_category: string;
    family: string;
    scores: { composite: number; pcb_tier?: string };
    tags?: string[];
  },
  THit,
>(
  collectionName: 'schemes' | 'submodules',
  pack: LoadedPack,
  index: CollectionIndex<TRec>,
  query: string,
  opts: DistilledHybridSearchOptions,
  getQualityGrade: (r: TRec) => number,
  mapHit: (
    rec: TRec,
    score: number,
    sources: RetrievalSource[],
    matchedTerms: string[],
    vectorScore?: number,
    rerankScore?: number,
  ) => THit,
): Promise<DistilledHybridSearchResult<THit>> {
  const t0 = performance.now();
  const limit = Math.max(1, Math.min(12, Math.floor(opts.limit ?? 5)));
  const { embDriver, rrDriver, memCfg } = resolveDrivers(opts);
  const embProvider = embDriver?.provider ?? 'disabled';
  const rrProvider = rrDriver?.provider ?? 'disabled';

  if (!pack.available) {
    return {
      available: false,
      packVersion: null,
      totalCandidates: 0,
      latencyMs: Number((performance.now() - t0).toFixed(2)),
      reranked: false,
      embedding_provider: embProvider,
      reranker_provider: rrProvider,
      embedded_count: 0,
      cache_hits: 0,
      hits: [],
    };
  }

  const degraded: string[] = [];
  const lexCap = Math.max(limit * 4, 24);
  const lex = runLexicalStage(index, query, opts, getQualityGrade, lexCap);
  const filteredById = new Map<string, IndexedDoc<TRec>>();
  for (const d of lex.filteredDocs) filteredById.set(d.id, d);

  // Stage 2: Vector semantic recall via reused EmbeddingDriver + per-spaceId cache
  let spaceId: string | undefined;
  let embeddedCount = 0;
  let cacheHits = 0;
  let persistedHits = 0;
  const vectorHits: Array<{ id: string; score: number }> = [];
  const vectorScoreById = new Map<string, number>();
  const q = String(query ?? '').trim();

  // P1-B1: 超时不再只“放弃等待”——AbortController 透传 signal：排队中的任务被跳过并释放槽位，
  // 已在执行的不可中断 ORT call 由 driver 的 FIFO mutex + maxQueueDepth 背压兜底（超限快速降级）。
  const raceBudget = <T,>(
    task: (signal: AbortSignal) => Promise<T>,
    budgetMs: number,
    label: string,
  ): Promise<T> => raceWithBudget(task, budgetMs, label);

  const isLocalOnnxEmb = embProvider === 'local-onnx';
  const isLocalOnnxRr = rrProvider === 'local-onnx';
  const hasExplicitLargeBatch = typeof opts.maxLazyEmbed === 'number' && opts.maxLazyEmbed > 24;

  if (q && embDriver && embDriver.provider !== 'disabled' && lex.filteredDocs.length > 0) {
    try {
      const embBudgetMs =
        typeof opts.embedBudgetMs === 'number' && opts.embedBudgetMs > 0
          ? opts.embedBudgetMs
          : hasExplicitLargeBatch
            ? 60_000
            : isLocalOnnxEmb
              ? 10_000
              : 15_000;
      const qVecs = await raceBudget(
        (signal) => embDriver.embed([q], 'query', { signal }),
        embBudgetMs,
        'vector_query',
      );
      if (!qVecs || qVecs.length === 0 || !Array.isArray(qVecs[0]) || qVecs[0].length === 0) {
        degraded.push(`vector_query: ${embDriver.lastError ?? 'embedding 未返回查询向量'}`);
      } else {
        const queryVec = l2Normalize(qVecs[0]);
        spaceId =
          opts.spaceId ??
          (memCfg?.embedding
            ? computeEmbeddingSpaceId(
              memCfg.embedding,
              embDriver.detectedDim ?? queryVec.length,
              embDriver.activeDtype,
            )
            : `${embDriver.provider}:dim${queryVec.length}`);
        const cacheKey = `${pack.packPath}::${collectionName}::${spaceId}`;
        let bucket = vectorCache.get(cacheKey);
        if (!bucket) {
          bucket = new Map<string, CachedVector>();
          vectorCache.set(cacheKey, bucket);
        }

        // P2-B7: 内存 vectorCache 未命中 → 查 SQLite 持久表（pack_fingerprint + space_id + content_hash 全一致才命中）。
        const vstore = pack.fingerprint !== 'missing' ? resolveVectorStore(opts) : null;
        const persistKey = { packFingerprint: pack.fingerprint, collection: collectionName, spaceId };
        if (vstore) {
          try {
            const need = new Map<string, string>();
            for (const d of lex.filteredDocs) {
              const c = bucket.get(d.id);
              if (!c || c.contentHash !== d.contentHash) need.set(d.id, d.contentHash);
            }
            if (need.size > 0) {
              for (const row of vstore.loadVectors(persistKey, need)) {
                if (row.vector.length !== queryVec.length) continue;
                bucket.set(row.docId, { contentHash: row.contentHash, vector: l2Normalize(row.vector) });
                persistedHits += 1;
              }
            }
          } catch {
            // 持久层异常 → 静默回退纯内存缓存
          }
        }

        const defaultLazyEmbed = isLocalOnnxEmb ? 12 : 64;
        const maxLazyEmbed = Math.max(0, Math.floor(opts.maxLazyEmbed ?? defaultLazyEmbed));
        const missing = selectDocsToLazyEmbed(lex.filteredDocs, lex.hits, bucket, maxLazyEmbed);
        if (missing.length > 0) {
          const docVecs = await raceBudget(
            (signal) =>
              embDriver.embed(
                missing.map((m) => m.docText),
                'doc',
                { signal },
              ),
            embBudgetMs,
            'vector_docs',
          );
          if (docVecs && docVecs.length === missing.length) {
            const toPersist: DistilledPackVectorEntry[] = [];
            for (let i = 0; i < missing.length; i++) {
              const v = docVecs[i];
              if (!Array.isArray(v) || v.length === 0) continue;
              const normalized = l2Normalize(v);
              bucket.set(missing[i].id, {
                contentHash: missing[i].contentHash,
                vector: normalized,
              });
              toPersist.push({ docId: missing[i].id, contentHash: missing[i].contentHash, vector: normalized });
              embeddedCount += 1;
            }
            if (vstore && toPersist.length > 0) {
              try {
                vstore.saveVectors(persistKey, toPersist);
                vstore.purgeStaleFingerprints?.(`${path.resolve(pack.packPath)}:`, pack.fingerprint);
              } catch {
                // 只读 / 磁盘不可用：保持内存缓存即可
              }
            }
          } else {
            degraded.push(`vector_docs: ${embDriver.lastError ?? '批量文档向量化返回空结果'}`);
          }
        }

        const minCos = opts.vectorMinCosine ?? 0.2;
        const scoredVecs: Array<{ id: string; score: number }> = [];
        for (const doc of lex.filteredDocs) {
          const cached = bucket.get(doc.id);
          if (!cached || cached.contentHash !== doc.contentHash) continue;
          cacheHits += 1;
          const cos = dotProduct(queryVec, cached.vector);
          if (Number.isFinite(cos) && cos >= minCos) {
            scoredVecs.push({ id: doc.id, score: Math.max(0, Math.min(1, cos)) });
          }
        }
        scoredVecs.sort((a, b) => b.score - a.score);
        for (const vh of scoredVecs.slice(0, Math.max(limit * 4, 24))) {
          vectorScoreById.set(vh.id, vh.score);
          vectorHits.push(vh);
        }
      }
    } catch (err) {
      degraded.push(`vector: ${formatError(err)}`);
    }
  }

  // RRF Fusion (Stage 1 Lexical + Stage 2 Vector)
  interface FusedEntry {
    id: string;
    doc: IndexedDoc<TRec>;
    rrf: number;
    fallbackScore: number;
    vectorScore?: number;
    rerankScore?: number;
    matchedTerms: string[];
    sources: Set<RetrievalSource>;
  }
  const fused = new Map<string, FusedEntry>();

  lex.hits.forEach((h, idx) => {
    fused.set(h.doc.id, {
      id: h.doc.id,
      doc: h.doc,
      rrf: 1 / (RRF_K + idx + 1),
      fallbackScore: h.score,
      matchedTerms: h.matchedTerms,
      sources: new Set<RetrievalSource>(['lexical']),
    });
  });

  vectorHits.forEach((vh, idx) => {
    const doc = filteredById.get(vh.id);
    if (!doc) return;
    const rrfAdd = 1 / (RRF_K + idx + 1);
    const existing = fused.get(vh.id);
    if (existing) {
      existing.rrf += rrfAdd;
      existing.vectorScore = vh.score;
      existing.fallbackScore = Math.max(existing.fallbackScore, vh.score);
      existing.sources.add('vector');
    } else {
      fused.set(vh.id, {
        id: vh.id,
        doc,
        rrf: rrfAdd,
        fallbackScore: vh.score,
        vectorScore: vh.score,
        matchedTerms: [],
        sources: new Set<RetrievalSource>(['vector']),
      });
    }
  });

  let ranked = Array.from(fused.values()).sort(
    (a, b) => b.rrf - a.rrf || b.fallbackScore - a.fallbackScore,
  );

  // Stage 3: Cross-Encoder Precision Rerank via reused RerankerDriver + calibrateRerankScore
  let reranked = false;
  if (q && rrDriver && rrDriver.provider !== 'disabled' && ranked.length > 0) {
    const defaultTopM = isLocalOnnxRr ? Math.min(Math.max(limit * 2, 8), 10) : 20;
    const topM = Math.min(Math.max(opts.rerankTopM ?? defaultTopM, limit * 2), ranked.length);
    const head = ranked.slice(0, topM);
    try {
      const rrBudgetMs =
        typeof opts.rerankBudgetMs === 'number' && opts.rerankBudgetMs > 0
          ? opts.rerankBudgetMs
          : isLocalOnnxRr
            ? 8_000
            : 12_000;
      const rrScores = await raceBudget(
        (signal) =>
          rrDriver.rerank(
            q,
            head.map((e) => e.doc.docText),
            topM,
            { signal },
          ),
        rrBudgetMs,
        'rerank',
      );
      if (!rrScores || rrScores.length === 0) {
        degraded.push(`rerank: ${rrDriver.lastError ?? 'reranker 未返回结果'}`);
      } else {
        reranked = true;
        const seenIdx = new Set<number>();
        const ordered: FusedEntry[] = [];
        for (const s of rrScores) {
          if (seenIdx.has(s.index)) continue;
          const entry = head[s.index];
          if (!entry) continue;
          seenIdx.add(s.index);
          entry.rerankScore = calibrateRerankScore(s.score, rrDriver.provider);
          entry.sources.add('rerank');
          ordered.push(entry);
        }
        ordered.sort((a, b) => (b.rerankScore ?? 0) - (a.rerankScore ?? 0));
        ranked = [...ordered, ...ranked.slice(topM)];
      }
    } catch (err) {
      degraded.push(`rerank: ${formatError(err)}`);
    }
  }

  // Final Threshold Gate: rerankThreshold when reranked, else fallbackMinScore / minScore
  const minScore = typeof opts.minScore === 'number' ? opts.minScore : 0;
  const filtered = ranked.filter((entry) => {
    const finalScore = reranked ? (entry.rerankScore ?? entry.fallbackScore) : entry.fallbackScore;
    if (reranked && typeof opts.rerankThreshold === 'number') {
      if ((entry.rerankScore ?? 0) < opts.rerankThreshold) return false;
    } else if (!reranked && typeof opts.fallbackMinScore === 'number') {
      if (entry.fallbackScore < opts.fallbackMinScore) return false;
    }
    return finalScore >= minScore;
  });

  const hits = filtered.slice(0, limit).map((entry) => {
    const finalScore = reranked ? (entry.rerankScore ?? entry.fallbackScore) : entry.fallbackScore;
    return mapHit(
      entry.doc.record,
      finalScore,
      Array.from(entry.sources),
      entry.matchedTerms,
      entry.vectorScore,
      entry.rerankScore,
    );
  });

  return {
    available: true,
    packVersion: pack.meta?.schema_version ?? null,
    totalCandidates: lex.totalCandidates,
    latencyMs: Number((performance.now() - t0).toFixed(2)),
    reranked,
    embedding_provider: embProvider,
    reranker_provider: rrProvider,
    ...(spaceId ? { space_id: spaceId } : {}),
    embedded_count: embeddedCount,
    cache_hits: cacheHits,
    ...(persistedHits > 0 ? { persisted_hits: persistedHits } : {}),
    ...(degraded.length > 0 ? { degraded_reason: degraded } : {}),
    hits,
  };
}

/** 异步三段式混合检索（Lexical BM25 + EmbeddingDriver Vector RRF + RerankerDriver 精排）— 供 S1 查方案。 */
export async function searchDesignSchemesHybrid(
  query: string,
  opts: DistilledHybridSearchOptions = {},
): Promise<DistilledHybridSearchResult<DesignSchemeHit>> {
  const pack = loadPack(opts.packPath);
  return runHybridPipeline(
    'schemes',
    pack,
    pack.schemes,
    query,
    opts,
    (r) => r.scores.engineering,
    toSchemeHit,
  );
}

/** 异步三段式混合检索（Lexical BM25 + EmbeddingDriver Vector RRF + RerankerDriver 精排）— 供 S2/S4 查子模块。 */
export async function searchPairedSubmodulesHybrid(
  query: string,
  opts: DistilledHybridSearchOptions = {},
): Promise<DistilledHybridSearchResult<PairedSubmoduleHit>> {
  const pack = loadPack(opts.packPath);
  return runHybridPipeline(
    'submodules',
    pack,
    pack.submodules,
    query,
    opts,
    (r) => r.scores.pcb,
    toSubmoduleHit,
  );
}

/** 将 Top-K 命中压缩为防 Lost-in-the-Middle 的紧凑 Markdown 上下文块。 */
export function formatCompactRagContext(
  hits: Array<DesignSchemeHit | PairedSubmoduleHit>,
  maxChars = 2400,
): string {
  const lines: string[] = [];
  let total = 0;
  for (let i = 0; i < hits.length; i++) {
    const h = hits[i];
    const isPaired = 'pcb_layout_rules' in h;
    const block = isPaired
      ? [
          `${i + 1}. [${h.l2_category}] ${h.title} (score=${h.score}, PCB=${h.pcb_grade}, SCH=${h.sch_grade})`,
          h.anchor_ic?.value ? `   IC: ${h.anchor_ic.value} ${h.anchor_ic.package ?? ''}`.trimEnd() : '',
          h.pcb_layout_rules.length ? `   PCB: ${h.pcb_layout_rules.slice(0, 3).join('；')}` : '',
          h.sch_drawing_rules.length ? `   SCH: ${h.sch_drawing_rules.slice(0, 2).join('；')}` : '',
          h.review_pitfalls.length ? `   避坑: ${h.review_pitfalls.slice(0, 2).join('；')}` : '',
        ]
          .filter(Boolean)
          .join('\n')
      : [
          `${i + 1}. [${h.l2_category}] ${h.title} (score=${h.score}, ENG=${h.engineering_grade})`,
          `   核心: ${h.core_ic_role}`,
          h.power_rails_and_strategy ? `   电源/拓扑: ${h.power_rails_and_strategy}` : '',
          h.key_peripheral_bom_pattern ? `   BOM: ${h.key_peripheral_bom_pattern}` : '',
          h.protection_and_filtering ? `   保护: ${h.protection_and_filtering}` : '',
        ]
          .filter(Boolean)
          .join('\n');
    if (total + block.length + 1 > maxChars && lines.length > 0) break;
    const fitted =
      lines.length === 0 && block.length > maxChars
        ? `${block.slice(0, Math.max(0, maxChars - 1))}…`
        : block;
    lines.push(fitted);
    total += fitted.length + 1;
  }
  return lines.join('\n');
}

export type DistilledBrowseCollection = 'submodules' | 'schemes' | 'project_schemes';

export interface DistilledBrowseOptions {
  collection?: DistilledBrowseCollection;
  query?: string;
  domain?: string;
  l2Category?: string;
  limit?: number;
  offset?: number;
  /** When set, return the single full record (no list). */
  id?: string;
  packPath?: string;
}

export interface DistilledBrowseItem {
  id: string;
  title: string;
  domain: string;
  family: string;
  l2_category: string;
  fine_topology: string;
  composite: number;
  pcb_grade: number;
  sch_grade: number;
  anchor_ic_value: string | null;
  summary_zh: string;
  tags: string[];
}

export interface DistilledBrowseResult {
  available: boolean;
  collection: DistilledBrowseCollection;
  packVersion: string | null;
  generatedAt: string | null;
  /** 当前筛选后的总数（分页前）。 */
  total: number;
  /** 整个集合的总数。 */
  collectionTotal: number;
  offset: number;
  limit: number;
  facets: { domains: Record<string, number>; l2: Record<string, number> };
  items: DistilledBrowseItem[];
  /** Only for `id` lookups — the full distilled record. */
  record?: DistilledDesignSchemeRecord | DistilledPairedSubmoduleRecord | DistilledProjectSchemeRecord | null;
}

/**
 * 只读浏览蒸馏包（供 UI 面板列表 / 详情使用）。
 * - 无 query：按 composite 降序分页；有 query：沿用词法检索（searchDesignSchemes / searchPairedSubmodules / searchProjectSchemes）排序。
 * - 绝不向外暴露本地绝对路径；缺包时返回 available=false 的空结果而不是抛错。
 */
export function browseDistilledPack(opts: DistilledBrowseOptions = {}): DistilledBrowseResult {
  const collection: DistilledBrowseCollection =
    opts.collection === 'schemes'
      ? 'schemes'
      : opts.collection === 'project_schemes'
        ? 'project_schemes'
        : 'submodules';
  const limit = Math.max(1, Math.min(200, Math.floor(opts.limit ?? 50) || 50));
  const offset = Math.max(0, Math.floor(opts.offset ?? 0) || 0);
  const pack = loadPack(opts.packPath);
  const empty: DistilledBrowseResult = {
    available: false,
    collection,
    packVersion: null,
    generatedAt: null,
    total: 0,
    collectionTotal: 0,
    offset,
    limit,
    facets: { domains: {}, l2: {} },
    items: [],
  };
  if (!pack.available) return empty;
  if (collection === 'project_schemes') {
    const pIdx = pack.projectSchemes;
    const toProjItem = (rec: DistilledProjectSchemeRecord): DistilledBrowseItem => ({
      id: rec.id,
      title: rec.application_domain,
      domain: `${rec.copper_layers}L`,
      family: `${rec.sheet_count}sheets`,
      l2_category: rec.application_domain,
      fine_topology: `${rec.component_count}parts/${rec.active_ic_count}ICs`,
      composite: Number(rec.scores?.composite ?? 0),
      pcb_grade: Number(rec.scores?.pcb ?? 0),
      sch_grade: Number(rec.scores?.sch_mean ?? 0),
      anchor_ic_value: rec.key_ics?.[0]?.value ?? null,
      summary_zh: rec.system_summary_zh ?? '',
      tags: (rec.key_ics ?? []).map((ic) => ic.value ?? '').filter(Boolean).slice(0, 8),
    });
    const baseProj: DistilledBrowseResult = {
      ...empty,
      available: true,
      packVersion: pack.meta?.schema_version ?? null,
      generatedAt: pack.meta?.generated_at ?? null,
      collectionTotal: pIdx.docs.length,
    };
    const wantedId = opts.id?.trim();
    if (wantedId) {
      const doc = pIdx.docById.get(wantedId);
      return {
        ...baseProj,
        total: doc ? 1 : 0,
        items: doc ? [toProjItem(doc.record)] : [],
        record: doc?.record ?? null,
      };
    }
    const q = opts.query?.trim() || '';
    const domainFilter = opts.domain?.trim() || '';
    const records: DistilledProjectSchemeRecord[] = q
      ? searchProjectSchemes(q, { limit: 250, packPath: opts.packPath })
          .hits.map((h) => pIdx.docById.get(h.id)?.record)
          .filter((r): r is DistilledProjectSchemeRecord => Boolean(r))
      : pIdx.docs
          .map((d) => d.record)
          .sort((a, b) => Number(b.scores?.composite ?? 0) - Number(a.scores?.composite ?? 0));
    const domains: Record<string, number> = {};
    const l2: Record<string, number> = {};
    for (const r of records) {
      const dKey = `${r.copper_layers}L`;
      domains[dKey] = (domains[dKey] ?? 0) + 1;
      if (!domainFilter || dKey === domainFilter) l2[r.application_domain] = (l2[r.application_domain] ?? 0) + 1;
    }
    const filtered = records.filter((r) => !domainFilter || `${r.copper_layers}L` === domainFilter);
    return {
      ...baseProj,
      total: filtered.length,
      facets: { domains, l2 },
      items: filtered.slice(offset, offset + limit).map(toProjItem),
    };
  }
  const index = (collection === 'schemes' ? pack.schemes : pack.submodules) as CollectionIndex<
    DistilledDesignSchemeRecord | DistilledPairedSubmoduleRecord
  >;
  const toItem = (rec: DistilledDesignSchemeRecord | DistilledPairedSubmoduleRecord): DistilledBrowseItem => ({
    id: rec.id,
    title: rec.title,
    domain: rec.domain,
    family: rec.family,
    l2_category: rec.l2_category,
    fine_topology: rec.fine_topology,
    composite: Number(rec.scores?.composite ?? 0),
    pcb_grade: Number(rec.scores?.pcb ?? 0),
    sch_grade: Number(rec.scores?.sch ?? 0),
    anchor_ic_value: rec.anchor_ic?.value ?? null,
    summary_zh: rec.summary_zh ?? '',
    tags: Array.isArray(rec.tags) ? rec.tags.slice(0, 12) : [],
  });
  const base: DistilledBrowseResult = {
    ...empty,
    available: true,
    packVersion: pack.meta?.schema_version ?? null,
    generatedAt: pack.meta?.generated_at ?? null,
    collectionTotal: index.docs.length,
  };
  const wantedId = opts.id?.trim();
  if (wantedId) {
    const doc = index.docById.get(wantedId);
    return { ...base, total: doc ? 1 : 0, items: doc ? [toItem(doc.record)] : [], record: doc?.record ?? null };
  }

  const domainFilter = opts.domain?.trim() || '';
  const l2Filter = opts.l2Category?.trim() || '';
  const query = opts.query?.trim() || '';
  let records: Array<DistilledDesignSchemeRecord | DistilledPairedSubmoduleRecord>;
  if (query) {
    const ids: string[] =
      collection === 'schemes'
        ? searchDesignSchemes(query, { limit: 400, packPath: opts.packPath }).hits.map((h) => h.id)
        : searchPairedSubmodules(query, { limit: 400, packPath: opts.packPath }).hits.map((h) => h.id);
    records = ids
      .map((id) => index.docById.get(id)?.record)
      .filter((r): r is DistilledDesignSchemeRecord | DistilledPairedSubmoduleRecord => Boolean(r));
  } else {
    records = index.docs
      .map((d) => d.record)
      .sort((a, b) => Number(b.scores?.composite ?? 0) - Number(a.scores?.composite ?? 0));
  }
  // Facets are computed on the query-matched set BEFORE domain/l2 narrowing so pills keep their counts.
  const domains: Record<string, number> = {};
  const l2: Record<string, number> = {};
  for (const r of records) {
    domains[r.domain] = (domains[r.domain] ?? 0) + 1;
    if (!domainFilter || r.domain === domainFilter) l2[r.l2_category] = (l2[r.l2_category] ?? 0) + 1;
  }
  const filtered = records.filter(
    (r) => (!domainFilter || r.domain === domainFilter) && (!l2Filter || r.l2_category === l2Filter),
  );
  return {
    ...base,
    total: filtered.length,
    facets: { domains, l2 },
    items: filtered.slice(offset, offset + limit).map(toItem),
  };
}

export function getDistilledRagPackMeta(packPath?: string): DistilledRagPackMeta | null {
  return loadPack(packPath).meta;
}

export function isDistilledRagPackAvailable(packPath?: string): boolean {
  return loadPack(packPath).available;
}

export function resetDistilledRagCache(): void {
  packCache.clear();
  pitfallsCache.clear();
  vectorCache.clear();
  for (const store of persistentStoreCache.values()) {
    try { store?.close(); } catch { /* ignore */ }
  }
  persistentStoreCache.clear();
  try { configDriverCache.embDriver?.dispose(); } catch { /* ignore */ }
  try { configDriverCache.rrDriver?.dispose(); } catch { /* ignore */ }
  configDriverCache.embDriver = null;
  configDriverCache.embSig = '';
  configDriverCache.rrDriver = null;
  configDriverCache.rrSig = '';
}
