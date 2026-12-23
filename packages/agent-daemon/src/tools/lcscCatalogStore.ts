/**
 * 统一器件库结构化参数检索与选型雷达（与 PartsMemoryStore 共享同一份 parts-memory.db）。
 *
 * 统一 1-SQL 架构设计：
 * - 单一 `parts` 主表（主键 `lcsc_id`）同时承载公有立创目录列与私有叠加资产列（`trust_level` 默认 `'catalog'`）；
 * - 公开目录写入/升级绝不覆盖私有列；私有收藏/置顶/笔记直接在原 `lcsc_id` 行原地叠加，零重复；
 * - 保留向量优先 × 参数融合的 5–8 条分槽选型雷达与严格 `catalog_code` 分区隔离。
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from './sqliteCompat.js';
import {
  normalizeLcscId as normalizeOfficialId,
  type LcscOfficialPart,
} from './lcscOfficial.js';
import {
  extractSeriesMetadata,
  isPassiveCatalog,
  parseFilterQuantity,
  parseOfficialAttr,
  resolveCanonicalKey,
  resolveCatalogPrefixes,
  type ParsedAttrPoint,
} from './lcscParamParser.js';
import {
  CORE_PRAGMAS,
  PRIVATE_PART_SQL_PREDICATE,
  buildCjkBigrams,
  buildCompactFtsText,
  buildUnifiedPartFtsText,
  ensureUnifiedCoreSchemaAndMigrate,
  refreshPartFtsRow,
  type PartProjectUsage,
} from './partsMemoryStore.js';
import { resolveMemoryDir,
  resolvePiHomeDir,
  type MemoryTrustLevel,
  type PartTrustLevel,
} from './toolsConfig.js';

export type CatalogLibraryTier = 'basic' | 'preferred' | 'extended' | 'unknown';
export type CatalogQueryScope = 'all' | 'private' | 'pinned' | 'verified' | 'candidate' | 'blacklisted';

const PART_TRUST_RANK: Record<PartTrustLevel, number> = {
  catalog: 0,
  candidate: 1,
  verified: 2,
  pinned: 3,
};

export interface CatalogPartRecord {
  lcsc_id: string;
  item_id: number | null;
  catalog_code: string;
  catalog_name: string;
  catalog_name_en: string;
  model: string;
  normalized_model: string;
  brand: string;
  brand_prefix: string;
  official_series: string;
  sub_series: string;
  series_id: string;
  package: string;
  library_type: CatalogLibraryTier;
  stock: number;
  unit_price: number | null;
  description: string;
  feature_bullets: string[];
  datasheet_url: string;
  param_count: number;
  source: string;
  fetched_at: number;
  attrs: ParsedAttrPoint[];
  // Private overlay fields directly on the unified `parts` row
  category: string;
  trust_level: PartTrustLevel;
  blacklisted: boolean;
  eda_device_uuid: string;
  datasheet_path: string;
  value: string;
  pins: Record<string, string>;
  private_params: Record<string, string>;
  tags: string[];
  notes: string;
  private_summary: string;
  projects: PartProjectUsage[];
  use_count: number;
  last_used_at: number;
  created_at: number;
  updated_at: number;
}

export interface CatalogParamFilter {
  /** 语义名（如 dropout / psrr / noise / iq / vout / capacitance / io_ratio）或原始 param_code */
  param: string;
  op: '=' | '!=' | '<' | '<=' | '>' | '>=' | 'contains' | 'covers' | 'eq' | 'ne' | 'lt' | 'lte' | 'gt' | 'gte' | 'between';
  value: string | number;
}

export interface CatalogQueryOptions {
  /** 统一视角范围过滤：全部 / 我的常用 / 置顶 / 已验证 / 待验 / 已拉黑 */
  scope?: CatalogQueryScope;
  /** 是否排除已拉黑物料（scope='blacklisted' 时自动忽略） */
  exclude_blacklisted?: boolean;
  /** 品类编码前缀（如 011501）或别名（如 ldo / mlcc / resistor / tvs / mosfet / switch） */
  catalog?: string;
  /** 精确按系列/家族 ID 过滤（如 011501|1117、010106|RT0603） */
  series_id?: string;
  /** 型号 / 品牌 / 关键词模糊搜索 */
  query?: string;
  package?: string;
  basic_only?: boolean;
  in_stock_only?: boolean;
  filters?: CatalogParamFilter[];
  /** 按某指标排序（如 psrr / dropout / noise / iq / stock / price） */
  sort_by?: string;
  sort_dir?: 'asc' | 'desc';
  /** 是否按 sub_series 去重，防止 Top-K 被同款多厂家占满 */
  dedupe_series?: boolean;
  limit?: number;
}

export interface CatalogQueryResult {
  ok: boolean;
  total_matched: number;
  /** 满足品类/封装等前置条件、但在某数值过滤字段上为 NULL（未知）的颗数 */
  unknown_counts: Record<string, number>;
  results: CatalogPartRecord[];
}

export type RadarRelation =
  | 'same_series_sibling'
  | 'cross_brand_mainstream'
  | 'cross_brand_pareto'
  | 'passive_upgrade'
  | 'semantic_neighbor';

export interface SemanticSeriesHit {
  series_id: string;
  score: number;
  mode?: 'vec_to_vec' | 'text_vec' | 'lite_rerank';
}

export interface RadarNeighborItem {
  lcsc_id: string;
  mpn: string;
  brand: string;
  package: string;
  library_type: CatalogLibraryTier;
  stock: number;
  catalog_code: string;
  catalog_name: string;
  relation: RadarRelation;
  relation_label: string;
  /** 向量融合时的原始语义相似度（0~1），仅向量召回项携带 */
  similarity?: number;
  /** 相对锚点的关键参数差异（客观并排，相同项已隐藏） */
  diff_vs_anchor: string[];
  summary?: string;
  unit_price?: number;
  /** 零 SQL 模式下前 4 位为 true（已抓实时库存/价格/参数），第 5 位起为 false（仅返回名称与 C 编号，除非本地 SQL 已有参数） */
  hydrated?: boolean;
}

export interface CatalogSeriesRecord {
  series_id: string;
  catalog_code: string;
  catalog_name: string;
  display_name: string;
  brand_prefix: string;
  official_series: string;
  rep_lcsc_id: string;
  overview_text: string;
  feature_bullets: string[];
  function_tags: string[];
  content_hash: string;
  updated_at: number;
}

// Schema & anti-bloat pragmas are shared from partsMemoryStore.ts (unified parts-memory.db)

// 核心大类的差异展示优先序（仅用于把最关键的 3~4 项不同排前面，非硬性白名单）
const DIFF_PRIORITY_BY_CATALOG: Record<string, string[]> = {
  '011501': ['vout', 'vin', 'iout', 'dropout', 'iq', 'noise', 'psrr', 'output_type'],
  '011504': ['dcdc_mode', 'topology', 'sync_rect', 'vin', 'vout', 'iout', 'frequency', 'iq'],
  '011502': ['vin', 'vout', 'iout', 'frequency', 'iq'],
  '013047': ['cpu_core', 'param_31011_n', 'param_31013_n', 'param_31015_n', 'param_31017_n'],
  '011118': ['frequency', 'tolerance', 'vin', 'temp_range'],
  '013209': ['io_ratio', 'series', 'vin', 'tpd', 'iq', 'features'],
  '013214': ['series', 'vin', 'channel_count', 'tpd', 'iout'],
  '010201': ['capacitance', 'voltage_rating', 'temp_coeff', 'tolerance'],
  '010106': ['resistance', 'tolerance', 'pd', 'voltage_rating'],
  '0103': ['inductance', 'isat', 'dcr', 'tolerance'],
  '010510': ['polarity', 'voltage_rating', 'id', 'rdson', 'vgs_th', 'ciss'],
  '010525': ['polarity', 'vrwm', 'vclamp', 'ipp', 'cj', 'channel_count'],
  '0104': ['vr', 'voltage_rating', 'if_avg', 'vf', 'ir'],
};

const TIER_RANK: Record<CatalogLibraryTier, number> = {
  basic: 3,
  preferred: 2,
  extended: 1,
  unknown: 0,
};

function safeJsonParse<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string' || !raw.trim()) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function normalizeTier(raw: unknown): CatalogLibraryTier {
  const s = String(raw ?? '').trim().toLowerCase();
  if (s === 'basic' || s === 'base' || s.includes('基础')) return 'basic';
  if (s === 'preferred' || s.includes('优选')) return 'preferred';
  if (s === 'extended' || s === 'expand' || s.includes('扩展')) return 'extended';
  return 'unknown';
}

function buildFtsText(parts: Array<string | undefined | null>): string {
  return buildCompactFtsText(parts);
}

function toFtsMatchQuery(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/[-_./\\,;:()[\]{}<>"'`*?^=+|#@!$&~%]+/g, ' ')
    .trim();
  if (!cleaned) return '';
  const tokens = cleaned
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 1)
    .slice(0, 10);
  const terms: string[] = [];
  for (const t of tokens) {
    if (/[\u4e00-\u9fff]/.test(t)) {
      const bi = buildCjkBigrams(t).split(/\s+/).filter(Boolean).slice(0, 4);
      if (bi.length) terms.push(`(${bi.map((x) => `"${x}"`).join(' OR ')})`);
    } else {
      terms.push(`"${t}"*`);
    }
  }
  return terms.join(' AND ');
}

function getDiffPriority(catalogCode: string): string[] {
  if (DIFF_PRIORITY_BY_CATALOG[catalogCode]) return DIFF_PRIORITY_BY_CATALOG[catalogCode];
  for (const [prefix, list] of Object.entries(DIFF_PRIORITY_BY_CATALOG)) {
    if (catalogCode.startsWith(prefix)) return list;
  }
  return [];
}

function bestAttrByCanonical(attrs: ParsedAttrPoint[], key: string): ParsedAttrPoint | undefined {
  const hits = attrs.filter((a) => a.canonicalKey === key);
  if (hits.length === 0) return undefined;
  return hits.find((a) => a.valueMin !== null) ?? hits[0];
}

function formatAttrValueList(attrs: ParsedAttrPoint[], paramCode: string): string {
  return attrs
    .filter((a) => a.paramCode === paramCode)
    .map((a) => a.valueText)
    .join('；');
}

/** 客观计算候选料相对锚点料的关键参数差异（相同项自动隐藏，无需硬编码好坏方向）。 */
export function computeDiffVsAnchor(
  anchor: CatalogPartRecord,
  candidate: CatalogPartRecord,
  maxItems = 4,
): string[] {
  const diffs: Array<{ score: number; text: string }> = [];
  const prio = getDiffPriority(anchor.catalog_code);

  // 1. 封装或库别差异
  if (candidate.package && anchor.package && candidate.package.toUpperCase() !== anchor.package.toUpperCase()) {
    diffs.push({ score: 90, text: `封装: ${candidate.package} (锚点: ${anchor.package})` });
  }
  if (
    candidate.library_type !== 'unknown' &&
    candidate.library_type !== anchor.library_type &&
    (candidate.library_type === 'basic' || candidate.library_type === 'preferred')
  ) {
    diffs.push({
      score: 95,
      text: `库别: ${candidate.library_type} (锚点: ${anchor.library_type})`,
    });
  }

  // 2. 同 param_code 逐项对比
  const anchorByCode = new Map<string, ParsedAttrPoint[]>();
  for (const a of anchor.attrs) {
    const arr = anchorByCode.get(a.paramCode) ?? [];
    arr.push(a);
    anchorByCode.set(a.paramCode, arr);
  }
  const candByCode = new Map<string, ParsedAttrPoint[]>();
  for (const a of candidate.attrs) {
    const arr = candByCode.get(a.paramCode) ?? [];
    arr.push(a);
    candByCode.set(a.paramCode, arr);
  }

  const allCodes = new Set([...anchorByCode.keys(), ...candByCode.keys()]);
  for (const code of allCodes) {
    const aList = anchorByCode.get(code) ?? [];
    const cList = candByCode.get(code) ?? [];
    const sample = cList[0] ?? aList[0];
    if (!sample) continue;
    if (sample.canonicalKey === 'temp_range' || sample.canonicalKey === 'features') continue;

    const aStr = formatAttrValueList(anchor.attrs, code);
    const cStr = formatAttrValueList(candidate.attrs, code);
    if (!cStr) continue;
    if (aStr && aStr.toLowerCase() === cStr.toLowerCase()) continue;

    // 数值相同（仅单位写法不同，如 1000mA vs 1A）也视为相同，隐藏
    const a0 = aList[0];
    const c0 = cList[0];
    if (
      a0 &&
      c0 &&
      aList.length === 1 &&
      cList.length === 1 &&
      a0.valueMin !== null &&
      c0.valueMin !== null &&
      a0.canonicalUnit === c0.canonicalUnit &&
      Math.abs(a0.valueMin - c0.valueMin) <= Math.max(1e-12, Math.abs(a0.valueMin) * 0.02) &&
      a0.valueMax !== null &&
      c0.valueMax !== null &&
      Math.abs(a0.valueMax - c0.valueMax) <= Math.max(1e-12, Math.abs(a0.valueMax) * 0.02)
    ) {
      continue;
    }

    const prioIdx = prio.indexOf(sample.canonicalKey);
    let score = prioIdx >= 0 ? 80 - prioIdx * 5 : 30;
    if (sample.canonicalKey === 'io_ratio') score = 100;
    if (a0?.valueMin && c0?.valueMin && a0.canonicalUnit === c0.canonicalUnit && a0.valueMin > 0) {
      const ratio = Math.max(c0.valueMin / a0.valueMin, a0.valueMin / c0.valueMin);
      if (ratio >= 2) score += 10;
    }

    diffs.push({
      score,
      text: aStr ? `${sample.paramName}: ${cStr} (锚点: ${aStr})` : `${sample.paramName}: ${cStr}`,
    });
  }

  return diffs
    .sort((a, b) => b.score - a.score)
    .slice(0, maxItems)
    .map((d) => d.text);
}

function normalizeFilterOp(op: string): string {
  const low = String(op || '').trim().toLowerCase();
  if (low === 'eq' || low === '==') return '=';
  if (low === 'ne' || low === 'neq' || low === '<>') return '!=';
  if (low === 'lt') return '<';
  if (low === 'lte' || low === 'le') return '<=';
  if (low === 'gt') return '>';
  if (low === 'gte' || low === 'ge') return '>=';
  return low;
}

function evalParamFilter(
  attrs: ParsedAttrPoint[],
  filter: CatalogParamFilter,
): 'match' | 'fail' | 'unknown' {
  const normOp = normalizeFilterOp(filter.op);
  const targetKey = resolveCanonicalKey(filter.param, filter.param);
  const matching = attrs.filter(
    (a) => a.canonicalKey === targetKey || a.paramCode === filter.param || a.paramName === filter.param,
  );
  if (matching.length === 0) return 'unknown';

  const rawVal = String(filter.value ?? '').trim();
  if (normOp === 'contains') {
    const low = rawVal.toLowerCase();
    return matching.some((a) => a.valueText.toLowerCase().includes(low)) ? 'match' : 'fail';
  }

  // 支持 between 区间过滤（例如 "4.95k..5.03k" 或 "4.95k~5.03k"）
  if (normOp === 'between') {
    const parts = rawVal.split(/\.\.|~|～|,/).map((s) => s.trim()).filter(Boolean);
    if (parts.length === 2) {
      const lo = parseFilterQuantity(parts[0], targetKey);
      const hi = parseFilterQuantity(parts[1], targetKey);
      if (lo && hi) {
        const minBound = Math.min(lo.min, hi.min);
        const maxBound = Math.max(lo.max, hi.max);
        const eps = Math.max(1e-12, Math.abs(minBound) * 1e-4);
        const compatible = matching.filter(
          (a) =>
            a.valueMin !== null &&
            a.valueMax !== null &&
            (!lo.canonicalUnit || !a.canonicalUnit || a.canonicalUnit === lo.canonicalUnit),
        );
        if (compatible.length === 0) return 'unknown';
        return compatible.some((a) => a.valueMin! >= minBound - eps && a.valueMax! <= maxBound + eps)
          ? 'match'
          : 'fail';
      }
    }
    return 'fail';
  }

  const parsedTarget = parseFilterQuantity(filter.value, targetKey);
  if (!parsedTarget) {
    // 文本精确/不等比较（如 温度系数=X7R、极性=双向、系列=74CBTLV）
    const low = rawVal.toLowerCase();
    const eq = matching.some((a) => a.valueText.trim().toLowerCase() === low);
    if (normOp === '=') return eq ? 'match' : 'fail';
    if (normOp === '!=') return eq ? 'fail' : 'match';
    return 'unknown';
  }

  // 拓扑比值精确匹配（如 8/2）
  if (parsedTarget.canonicalUnit === 'in/out') {
    const hit = matching.some(
      (a) =>
        a.canonicalUnit === 'in/out' &&
        a.valueMin === parsedTarget.min &&
        a.valueMax === parsedTarget.max,
    );
    if (normOp === '=') return hit ? 'match' : 'fail';
    if (normOp === '!=') return hit ? 'fail' : 'match';
    return 'fail';
  }

  const compatible = matching.filter((a) => {
    if (a.valueMin === null || a.valueMax === null) return false;
    if (parsedTarget.canonicalUnit && a.canonicalUnit && a.canonicalUnit !== parsedTarget.canonicalUnit) {
      return false;
    }
    return true;
  });
  if (compatible.length === 0) return 'unknown';

  const tMin = parsedTarget.min;
  const tMax = parsedTarget.max;
  const eps = Math.max(1e-12, Math.abs(tMin) * 1e-4);

  const hit = compatible.some((a) => {
    const vMin = a.valueMin!;
    const vMax = a.valueMax!;
    switch (normOp) {
      case '=':
        return Math.abs(vMin - tMin) <= eps && Math.abs(vMax - tMax) <= eps;
      case '!=':
        return Math.abs(vMin - tMin) > eps || Math.abs(vMax - tMax) > eps;
      case 'covers':
        // 可调 LDO (1.25V~37V) 或工作电压区间 (2.3V~3.6V) 覆盖目标值 3.3V
        return vMin <= tMin + eps && vMax >= tMax - eps;
      case '<':
        return vMin < tMin - eps;
      case '<=':
        return vMin <= tMin + eps;
      case '>':
        return vMax > tMax + eps;
      case '>=':
        return vMax >= tMax - eps;
      default:
        return false;
    }
  });
  return hit ? 'match' : 'fail';
}

export class LcscCatalogStore {
  readonly dbPath: string;
  private db: DatabaseSync;
  private closed = false;

  constructor(options: { dbPath?: string; memoryDir?: string } = {}) {
    const dir =
      options.memoryDir ??
      (options.dbPath
        ? path.dirname(path.resolve(options.dbPath))
        : resolveMemoryDir());
    this.dbPath = options.dbPath ? path.resolve(options.dbPath) : path.join(dir, 'parts-memory.db');
    const dbDir = path.dirname(this.dbPath);
    fs.mkdirSync(dbDir, { recursive: true });
    this.db = new DatabaseSync(this.dbPath);
    for (const pragma of CORE_PRAGMAS) {
      this.db.exec(pragma);
    }
    ensureUnifiedCoreSchemaAndMigrate(this.db, {
      coreDbPath: this.dbPath,
      memoryDir: dbDir,
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }

  private assertOpen(): void {
    if (this.closed) throw new Error('LcscCatalogStore is closed');
  }

  getCachedItemId(lcscId: string): number | null {
    this.assertOpen();
    const id = normalizeOfficialId(lcscId);
    if (!id) return null;
    const row = this.db
      .prepare('SELECT item_id FROM parts WHERE lcsc_id = ?')
      .get(id) as { item_id?: number | null } | undefined;
    return typeof row?.item_id === 'number' && row.item_id > 0 ? row.item_id : null;
  }

  hasFreshPart(lcscId: string, maxAgeMs = 30 * 24 * 60 * 60 * 1000): boolean {
    this.assertOpen();
    const id = normalizeOfficialId(lcscId);
    if (!id) return false;
    const row = this.db
      .prepare('SELECT param_count, package, fetched_at FROM parts WHERE lcsc_id = ?')
      .get(id) as { param_count?: number; package?: string; fetched_at?: number } | undefined;
    if (!row || !row.fetched_at) return false;
    if (Date.now() - row.fetched_at > maxAgeMs) return false;
    return (row.param_count ?? 0) > 0 && Boolean(row.package);
  }

  upsertOfficialPart(
    part: LcscOfficialPart,
    extra: {
      library_type?: string;
      unit_price?: number;
      package?: string;
      source?: string;
    } = {},
  ): { lcsc_id: string; series_id: string; seriesChanged: boolean } {
    this.assertOpen();
    const lcscId = normalizeOfficialId(part.lcscId);
    if (!lcscId) throw new Error(`Invalid lcscId: ${part.lcscId}`);

    const existing = this.db
      .prepare('SELECT library_type, unit_price, package FROM parts WHERE lcsc_id = ?')
      .get(lcscId) as { library_type?: string; unit_price?: number | null; package?: string } | undefined;

    const pkg = (part.package || extra.package || existing?.package || '').trim();
    const officialTier = normalizeTier(part.libraryType);
    const extraTier = normalizeTier(extra.library_type);
    const existingTier = normalizeTier(existing?.library_type);
    const tier: CatalogLibraryTier = [officialTier, extraTier, existingTier].reduce<CatalogLibraryTier>(
      (best, cur) => (TIER_RANK[cur] > TIER_RANK[best] ? cur : best),
      'unknown',
    );
    const unitPrice =
      typeof extra.unit_price === 'number' && extra.unit_price > 0
        ? extra.unit_price
        : typeof part.unitPrice === 'number' && part.unitPrice > 0
          ? part.unitPrice
          : existing?.unit_price ?? null;

    const seriesMeta = extractSeriesMetadata(part.catalogCode, part.productModel, part.attrs);
    const parsedAttrs: ParsedAttrPoint[] = [];
    for (const a of part.attrs) {
      parsedAttrs.push(...parseOfficialAttr(a));
    }

    const bullets = Array.isArray(part.featureBullets) ? part.featureBullets : [];
    const fetchedAt = part.fetchedAt || Date.now();

    this.db.exec('BEGIN');
    try {
      // ONLY writes public catalog columns — NEVER clobbers private overlay columns on existing rows!
      this.db
        .prepare(
          `INSERT INTO parts (
            lcsc_id, item_id, catalog_code, catalog_name, catalog_name_en,
            model, normalized_model, brand, brand_prefix, official_series, sub_series, series_id,
            package, library_type, stock, unit_price, description, feature_bullets_json,
            datasheet_url, param_count, source, fetched_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(lcsc_id) DO UPDATE SET
            item_id = COALESCE(excluded.item_id, parts.item_id),
            catalog_code = CASE WHEN excluded.catalog_code <> '' THEN excluded.catalog_code ELSE parts.catalog_code END,
            catalog_name = CASE WHEN excluded.catalog_name <> '' THEN excluded.catalog_name ELSE parts.catalog_name END,
            catalog_name_en = CASE WHEN excluded.catalog_name_en <> '' THEN excluded.catalog_name_en ELSE parts.catalog_name_en END,
            model = CASE WHEN excluded.model <> '' THEN excluded.model ELSE parts.model END,
            normalized_model = CASE WHEN excluded.normalized_model <> '' THEN excluded.normalized_model ELSE parts.normalized_model END,
            brand = CASE WHEN excluded.brand <> '' THEN excluded.brand ELSE parts.brand END,
            brand_prefix = CASE WHEN excluded.brand_prefix <> '' THEN excluded.brand_prefix ELSE parts.brand_prefix END,
            official_series = CASE WHEN excluded.official_series <> '' THEN excluded.official_series ELSE parts.official_series END,
            sub_series = CASE WHEN excluded.sub_series <> '' THEN excluded.sub_series ELSE parts.sub_series END,
            series_id = CASE WHEN excluded.series_id <> '' THEN excluded.series_id ELSE parts.series_id END,
            package = CASE WHEN excluded.package <> '' THEN excluded.package ELSE parts.package END,
            library_type = CASE WHEN excluded.library_type <> 'unknown' THEN excluded.library_type ELSE parts.library_type END,
            stock = excluded.stock,
            unit_price = COALESCE(excluded.unit_price, parts.unit_price),
            description = CASE WHEN excluded.description <> '' THEN excluded.description ELSE parts.description END,
            feature_bullets_json = CASE WHEN excluded.feature_bullets_json <> '[]' THEN excluded.feature_bullets_json ELSE parts.feature_bullets_json END,
            datasheet_url = CASE WHEN excluded.datasheet_url <> '' THEN excluded.datasheet_url ELSE parts.datasheet_url END,
            param_count = CASE WHEN excluded.param_count >= parts.param_count THEN excluded.param_count ELSE parts.param_count END,
            source = excluded.source,
            fetched_at = excluded.fetched_at`,
        )
        .run(
          lcscId,
          part.itemId > 0 ? part.itemId : null,
          part.catalogCode || '',
          part.catalogName || '',
          part.catalogNameEn || '',
          part.productModel || '',
          seriesMeta.normalizedModel,
          part.brand || '',
          seriesMeta.brandPrefix,
          seriesMeta.officialSeries,
          seriesMeta.subSeries,
          seriesMeta.seriesId,
          pkg,
          tier,
          Number.isFinite(part.stock) ? part.stock : 0,
          unitPrice,
          part.description || '',
          JSON.stringify(bullets),
          part.datasheetUrl || '',
          part.attrs.length,
          extra.source ?? 'official_ssr',
          fetchedAt,
        );

      if (parsedAttrs.length > 0) {
        this.db.prepare('DELETE FROM parts_attrs WHERE lcsc_id = ?').run(lcscId);
        const insAttr = this.db.prepare(
          `INSERT INTO parts_attrs (
            lcsc_id, param_code, point_idx, param_name, canonical_key,
            value_text, value_min, value_max, canonical_unit, raw_unit,
            cond_text, cond_num, cond_unit
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        for (const a of parsedAttrs) {
          insAttr.run(
            lcscId,
            a.paramCode,
            a.pointIdx,
            a.paramName,
            a.canonicalKey,
            a.valueText,
            a.valueMin,
            a.valueMax,
            a.canonicalUnit,
            a.rawUnit,
            a.condText,
            a.condNum,
            a.condUnit,
          );
        }
      }

      // 更新统一 parts_fts（自动保留已有私有 notes/tags/summary/pins 字段）
      refreshPartFtsRow(this.db, lcscId);

      // 统一维护品类强隔离的 parts_series 表（有源 IC + 无源工程家族系列共用同一张表）
      let seriesChanged = false;
      if (seriesMeta.seriesId) {
        const featureTags = parsedAttrs
          .filter((a) =>
            seriesMeta.isPassive
              ? a.canonicalKey === 'features' ||
                a.canonicalKey === 'temp_coeff' ||
                a.canonicalKey === 'tolerance' ||
                a.paramName === 'Type' ||
                a.paramName === '类型'
              : a.canonicalKey === 'features',
          )
          .flatMap((a) => a.valueText.split(/[；;,，]/))
          .map((t) => t.trim())
          .filter(Boolean);
        if (seriesMeta.isPassive) {
          if (part.brand) featureTags.unshift(part.brand);
          if (pkg) featureTags.push(pkg);
        }

        const prevSeries = this.db
          .prepare('SELECT overview_text, feature_bullets_json, function_tags_json, content_hash, rep_lcsc_id FROM parts_series WHERE series_id = ?')
          .get(seriesMeta.seriesId) as
          | { overview_text?: string; feature_bullets_json?: string; function_tags_json?: string; content_hash?: string; rep_lcsc_id?: string }
          | undefined;

        const passiveCleanOverview = seriesMeta.isPassive
          ? [part.brand, part.catalogName, seriesMeta.subSeries, pkg, ...featureTags.slice(0, 6)]
              .filter(Boolean)
              .join(' ')
          : part.description || '';
        const mergedOverview =
          passiveCleanOverview.length >= (prevSeries?.overview_text || '').length
            ? passiveCleanOverview
            : prevSeries?.overview_text || '';
        const prevBullets = safeJsonParse<string[]>(prevSeries?.feature_bullets_json, []);
        const mergedBullets = bullets.length >= prevBullets.length ? bullets : prevBullets;
        const prevTags = safeJsonParse<string[]>(prevSeries?.function_tags_json, []);
        const mergedTags = Array.from(new Set([...prevTags, ...featureTags])).slice(0, 16);

        const seriesDoc = [
          part.catalogCode,
          part.catalogName,
          seriesMeta.subSeries,
          seriesMeta.officialSeries || (seriesMeta.isPassive ? part.brand : ''),
          mergedOverview,
          mergedBullets.join(' '),
          mergedTags.join(' '),
        ]
          .filter(Boolean)
          .join(' | ');
        const contentHash = crypto.createHash('sha1').update(seriesDoc).digest('hex');
        seriesChanged = prevSeries?.content_hash !== contentHash;

        // 优先保留基础库/高库存料作为系列代表 C 编号
        let repLcscId = lcscId;
        if (prevSeries?.rep_lcsc_id && prevSeries.rep_lcsc_id !== lcscId) {
          const prevRep = this.db
            .prepare('SELECT library_type, stock FROM parts WHERE lcsc_id = ?')
            .get(prevSeries.rep_lcsc_id) as { library_type?: string; stock?: number } | undefined;
          const prevRank = prevRep ? TIER_RANK[normalizeTier(prevRep.library_type)] : -1;
          const currRank = TIER_RANK[tier];
          const prevStock = Number(prevRep?.stock ?? 0);
          const currStock = Number(part.stock ?? 0);
          if (prevRank > currRank || (prevRank === currRank && prevStock >= currStock)) {
            repLcscId = prevSeries.rep_lcsc_id;
          }
        }

        this.db
          .prepare(
            `INSERT INTO parts_series (
              series_id, catalog_code, catalog_name, display_name, brand_prefix, official_series,
              rep_lcsc_id, overview_text, feature_bullets_json, function_tags_json, content_hash, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(series_id) DO UPDATE SET
              catalog_name = CASE WHEN excluded.catalog_name <> '' THEN excluded.catalog_name ELSE parts_series.catalog_name END,
              brand_prefix = CASE WHEN excluded.brand_prefix <> '' THEN excluded.brand_prefix ELSE parts_series.brand_prefix END,
              official_series = CASE WHEN excluded.official_series <> '' THEN excluded.official_series ELSE parts_series.official_series END,
              rep_lcsc_id = excluded.rep_lcsc_id,
              overview_text = excluded.overview_text,
              feature_bullets_json = excluded.feature_bullets_json,
              function_tags_json = excluded.function_tags_json,
              content_hash = excluded.content_hash,
              updated_at = excluded.updated_at`,
          )
          .run(
            seriesMeta.seriesId,
            part.catalogCode,
            part.catalogName || '',
            seriesMeta.subSeries,
            seriesMeta.brandPrefix,
            seriesMeta.officialSeries,
            repLcscId,
            mergedOverview,
            JSON.stringify(mergedBullets),
            JSON.stringify(mergedTags),
            contentHash,
            fetchedAt,
          );

        if (seriesChanged) {
          const seriesFtsText = buildFtsText([
            seriesMeta.subSeries,
            seriesMeta.officialSeries,
            part.catalogName,
            mergedOverview.slice(0, 240),
            mergedBullets.slice(0, 4).join(' ').slice(0, 220),
            mergedTags.slice(0, 12).join(' '),
          ]);
          this.db.prepare('DELETE FROM parts_series_fts WHERE series_id = ?').run(seriesMeta.seriesId);
          this.db
            .prepare('INSERT INTO parts_series_fts (series_id, catalog_code, search_text) VALUES (?, ?, ?)')
            .run(seriesMeta.seriesId, part.catalogCode, seriesFtsText);
        }
      }

      this.db.exec('COMMIT');
      return { lcsc_id: lcscId, series_id: seriesMeta.seriesId, seriesChanged };
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  updateCommercialSnapshot(
    lcscId: string,
    snap: { stock?: number; unit_price?: number; library_type?: string; package?: string },
  ): void {
    this.assertOpen();
    const id = normalizeOfficialId(lcscId);
    if (!id) return;
    const tier = normalizeTier(snap.library_type);
    this.db
      .prepare(
        `UPDATE parts SET
          stock = COALESCE(?, stock),
          unit_price = COALESCE(?, unit_price),
          library_type = CASE WHEN ? <> 'unknown' THEN ? ELSE library_type END,
          package = CASE WHEN ? <> '' AND package = '' THEN ? ELSE package END
        WHERE lcsc_id = ?`,
      )
      .run(
        typeof snap.stock === 'number' && Number.isFinite(snap.stock) ? snap.stock : null,
        typeof snap.unit_price === 'number' && snap.unit_price > 0 ? snap.unit_price : null,
        tier,
        tier,
        (snap.package || '').trim(),
        (snap.package || '').trim(),
        id,
      );
  }

  private hydrateRows(rows: Array<Record<string, unknown>>): CatalogPartRecord[] {
    if (rows.length === 0) return [];
    const ids = rows.map((r) => String(r.lcsc_id));
    const placeholders = ids.map(() => '?').join(',');
    const attrRows = this.db
      .prepare(`SELECT * FROM parts_attrs WHERE lcsc_id IN (${placeholders}) ORDER BY param_code, point_idx`)
      .all(...ids) as Array<Record<string, unknown>>;

    const attrsById = new Map<string, ParsedAttrPoint[]>();
    for (const ar of attrRows) {
      const id = String(ar.lcsc_id);
      const arr = attrsById.get(id) ?? [];
      arr.push({
        paramCode: String(ar.param_code),
        pointIdx: Number(ar.point_idx ?? 0),
        paramName: String(ar.param_name),
        canonicalKey: String(ar.canonical_key),
        valueText: String(ar.value_text),
        valueMin: ar.value_min === null || ar.value_min === undefined ? null : Number(ar.value_min),
        valueMax: ar.value_max === null || ar.value_max === undefined ? null : Number(ar.value_max),
        canonicalUnit: String(ar.canonical_unit ?? ''),
        rawUnit: String(ar.raw_unit ?? ''),
        condText: String(ar.cond_text ?? ''),
        condNum: ar.cond_num === null || ar.cond_num === undefined ? null : Number(ar.cond_num),
        condUnit: String(ar.cond_unit ?? ''),
      });
      attrsById.set(id, arr);
    }

    return rows.map((r) => {
      const rawTrust = String(r.trust_level ?? 'catalog');
      const trustLevel: PartTrustLevel =
        rawTrust in PART_TRUST_RANK ? (rawTrust as PartTrustLevel) : 'catalog';
      return {
        lcsc_id: String(r.lcsc_id),
        item_id: r.item_id === null || r.item_id === undefined ? null : Number(r.item_id),
        catalog_code: String(r.catalog_code ?? ''),
        catalog_name: String(r.catalog_name ?? ''),
        catalog_name_en: String(r.catalog_name_en ?? ''),
        model: String(r.model ?? ''),
        normalized_model: String(r.normalized_model ?? ''),
        brand: String(r.brand ?? ''),
        brand_prefix: String(r.brand_prefix ?? ''),
        official_series: String(r.official_series ?? ''),
        sub_series: String(r.sub_series ?? ''),
        series_id: String(r.series_id ?? ''),
        package: String(r.package ?? ''),
        library_type: normalizeTier(r.library_type),
        stock: Number(r.stock ?? 0),
        unit_price: r.unit_price === null || r.unit_price === undefined ? null : Number(r.unit_price),
        description: String(r.description ?? ''),
        feature_bullets: safeJsonParse<string[]>(r.feature_bullets_json, []),
        datasheet_url: String(r.datasheet_url ?? ''),
        param_count: Number(r.param_count ?? 0),
        source: String(r.source ?? ''),
        fetched_at: Number(r.fetched_at ?? 0),
        attrs: attrsById.get(String(r.lcsc_id)) ?? [],
        category: String(r.category || r.catalog_name || ''),
        trust_level: trustLevel,
        blacklisted: Number(r.blacklisted ?? 0) === 1,
        eda_device_uuid: String(r.eda_device_uuid ?? ''),
        datasheet_path: String(r.datasheet_path ?? ''),
        value: String(r.value ?? ''),
        pins: safeJsonParse<Record<string, string>>(r.pins_json, {}),
        private_params: safeJsonParse<Record<string, string>>(r.params_json, {}),
        tags: safeJsonParse<string[]>(r.tags_json, []),
        notes: String(r.notes ?? ''),
        private_summary: String(r.summary ?? ''),
        projects: safeJsonParse<PartProjectUsage[]>(r.projects_json, []),
        use_count: Number(r.use_count ?? 0),
        last_used_at: Number(r.last_used_at ?? 0),
        created_at: Number(r.created_at ?? 0),
        updated_at: Number(r.updated_at ?? 0),
      };
    });
  }

  getPart(lcscId: string): CatalogPartRecord | null {
    this.assertOpen();
    const id = normalizeOfficialId(lcscId);
    if (!id) return null;
    const row = this.db.prepare('SELECT * FROM parts WHERE lcsc_id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.hydrateRows([row])[0] : null;
  }

  getPartsByIds(lcscIds: string[]): CatalogPartRecord[] {
    this.assertOpen();
    const clean = Array.from(
      new Set(lcscIds.map((c) => normalizeOfficialId(c)).filter((c): c is string => Boolean(c))),
    );
    if (clean.length === 0) return [];
    const placeholders = clean.map(() => '?').join(',');
    const rows = this.db
      .prepare(`SELECT * FROM parts WHERE lcsc_id IN (${placeholders})`)
      .all(...clean) as Array<Record<string, unknown>>;
    return this.hydrateRows(rows);
  }

  /** 返回同一 series_id 家族下的全部成员（按基础库/优选库 + 库存排序），便于从大族长一键展开同族所有电压/封装/厂家变体。 */
  getSeriesMembers(seriesId: string, excludeLcscId?: string, limit = 24): CatalogPartRecord[] {
    this.assertOpen();
    const sid = String(seriesId || '').trim();
    if (!sid) return [];
    const ex = excludeLcscId ? normalizeOfficialId(excludeLcscId) : '';
    const rows = (
      ex
        ? this.db
            .prepare(
              `SELECT * FROM parts
               WHERE series_id = ? AND lcsc_id <> ?
               ORDER BY CASE library_type WHEN 'basic' THEN 3 WHEN 'preferred' THEN 2 WHEN 'extended' THEN 1 ELSE 0 END DESC, stock DESC
               LIMIT ?`,
            )
            .all(sid, ex, Math.max(1, Math.min(80, limit)))
        : this.db
            .prepare(
              `SELECT * FROM parts
               WHERE series_id = ?
               ORDER BY CASE library_type WHEN 'basic' THEN 3 WHEN 'preferred' THEN 2 WHEN 'extended' THEN 1 ELSE 0 END DESC, stock DESC
               LIMIT ?`,
            )
            .all(sid, Math.max(1, Math.min(80, limit)))
    ) as Array<Record<string, unknown>>;
    return this.hydrateRows(rows);
  }

  /** 结构化 SQL 数值/枚举过滤 + 统一 scope 视角过滤 + 排序，返回显式 unknown_counts。 */
  queryCatalog(opts: CatalogQueryOptions = {}): CatalogQueryResult {
    this.assertOpen();
    const limit = Math.max(1, Math.min(200, Number(opts.limit ?? 12)));
    const where: string[] = [];
    const params: Array<string | number> = [];

    const scope: CatalogQueryScope = opts.scope ?? 'all';
    if (scope === 'private') {
      where.push("(p.trust_level <> 'catalog' OR p.blacklisted = 1)");
    } else if (scope === 'pinned') {
      where.push("p.trust_level = 'pinned'");
    } else if (scope === 'verified') {
      where.push("p.trust_level = 'verified'");
    } else if (scope === 'candidate') {
      where.push("p.trust_level = 'candidate'");
    } else if (scope === 'blacklisted') {
      where.push('p.blacklisted = 1');
    }
    if (opts.exclude_blacklisted === true && scope !== 'blacklisted') {
      where.push('p.blacklisted = 0');
    }

    const catPrefixes = resolveCatalogPrefixes(opts.catalog);
    if (catPrefixes.length > 0) {
      where.push(`(${catPrefixes.map(() => 'p.catalog_code LIKE ?').join(' OR ')})`);
      for (const p of catPrefixes) params.push(`${p}%`);
    }

    if (opts.series_id?.trim()) {
      where.push('p.series_id = ?');
      params.push(opts.series_id.trim());
    }

    if (opts.package?.trim()) {
      where.push('LOWER(p.package) LIKE ?');
      params.push(`%${opts.package.trim().toLowerCase()}%`);
    }
    if (opts.basic_only) {
      where.push(`p.library_type IN ('basic', 'preferred')`);
    }
    if (opts.in_stock_only) {
      where.push('p.stock > 0');
    }

    const q = String(opts.query ?? '').trim();
    let candidateRows: Array<Record<string, unknown>>;
    if (q) {
      const ftsQ = toFtsMatchQuery(q);
      const baseWhere = where.length > 0 ? `AND ${where.join(' AND ')}` : '';
      let ftsRows: Array<Record<string, unknown>> = [];
      if (ftsQ) {
        try {
          ftsRows = this.db
            .prepare(
              `SELECT p.* FROM parts_fts f
               JOIN parts p ON p.lcsc_id = f.lcsc_id
               WHERE parts_fts MATCH ? ${baseWhere}
               LIMIT 400`,
            )
            .all(ftsQ, ...params) as Array<Record<string, unknown>>;
        } catch {
          ftsRows = [];
        }
      }
      // 当搜中缀型号（如 1117 / 3257 / 5351 / 9013）或私有笔记/标签时，合并子串检索 + lcsc_id 精确匹配
      if (ftsRows.length < 40) {
        const like = `%${q.toLowerCase()}%`;
        const normExactC = normalizeOfficialId(q) ?? '';
        const likeRows = this.db
          .prepare(
            `SELECT p.* FROM parts p
             WHERE (LOWER(p.model) LIKE ? OR LOWER(p.sub_series) LIKE ? OR LOWER(p.brand) LIKE ? OR LOWER(p.notes) LIKE ? OR LOWER(p.tags_json) LIKE ? OR LOWER(p.summary) LIKE ? OR p.lcsc_id = ?)
             ${baseWhere}
             ORDER BY p.stock DESC
             LIMIT 400`,
          )
          .all(like, like, like, like, like, like, normExactC, ...params) as Array<Record<string, unknown>>;
        const merged = new Map<string, Record<string, unknown>>();
        for (const r of likeRows) merged.set(String(r.lcsc_id), r);
        for (const r of ftsRows) {
          if (!merged.has(String(r.lcsc_id))) merged.set(String(r.lcsc_id), r);
        }
        candidateRows = Array.from(merged.values());
      } else {
        candidateRows = ftsRows;
      }
    } else {
      const hasFilters = Array.isArray(opts.filters) && opts.filters.length > 0;
      const scanLimit = hasFilters ? 3000 : 600;
      const sqlWhere = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
      const orderSql =
        scope !== 'all'
          ? "ORDER BY CASE p.trust_level WHEN 'pinned' THEN 3 WHEN 'verified' THEN 2 WHEN 'candidate' THEN 1 ELSE 0 END DESC, p.use_count DESC, p.last_used_at DESC, p.stock DESC"
          : 'ORDER BY p.stock DESC';
      candidateRows = this.db
        .prepare(`SELECT p.* FROM parts p ${sqlWhere} ${orderSql} LIMIT ${scanLimit}`)
        .all(...params) as Array<Record<string, unknown>>;
    }

    const hydrated = this.hydrateRows(candidateRows);
    const unknownCounts: Record<string, number> = {};
    const paramFilters = Array.isArray(opts.filters) ? opts.filters : [];

    let matched = hydrated;
    if (paramFilters.length > 0) {
      const kept: CatalogPartRecord[] = [];
      for (const part of hydrated) {
        let allPass = true;
        for (const f of paramFilters) {
          const verdict = evalParamFilter(part.attrs, f);
          if (verdict === 'unknown') {
            unknownCounts[f.param] = (unknownCounts[f.param] ?? 0) + 1;
            allPass = false;
          } else if (verdict === 'fail') {
            allPass = false;
          }
        }
        if (allPass) kept.push(part);
      }
      matched = kept;
    }

    // 排序
    const sortKey = String(opts.sort_by ?? '').trim().toLowerCase();
    const sortDir = opts.sort_dir === 'asc' ? 1 : -1;
    matched.sort((a, b) => {
      if (!sortKey && scope !== 'all') {
        const trustDiff = PART_TRUST_RANK[b.trust_level] - PART_TRUST_RANK[a.trust_level];
        if (trustDiff !== 0) return trustDiff;
        if (b.use_count !== a.use_count) return b.use_count - a.use_count;
        if (b.last_used_at !== a.last_used_at) return b.last_used_at - a.last_used_at;
        const td = TIER_RANK[b.library_type] - TIER_RANK[a.library_type];
        if (td !== 0) return td;
        return b.stock - a.stock;
      }
      if (sortKey === 'stock' || !sortKey) {
        const td = TIER_RANK[b.library_type] - TIER_RANK[a.library_type];
        if (!sortKey && td !== 0) return td;
        return (a.stock - b.stock) * (sortKey ? sortDir : -1);
      }
      if (sortKey === 'price' || sortKey === 'unit_price') {
        const pa = a.unit_price ?? Number.POSITIVE_INFINITY;
        const pb = b.unit_price ?? Number.POSITIVE_INFINITY;
        return (pa - pb) * (opts.sort_dir ? sortDir : 1);
      }
      const canon = resolveCanonicalKey(sortKey, sortKey);
      const va = bestAttrByCanonical(a.attrs, canon)?.valueMin;
      const vb = bestAttrByCanonical(b.attrs, canon)?.valueMin;
      if (va == null && vb == null) return b.stock - a.stock;
      if (va == null) return 1;
      if (vb == null) return -1;
      return (va - vb) * sortDir;
    });

    // 可选按 sub_series 去重，避免满屏同款多厂家（无源阻容感按单料号保留，不把不同 E96 阻值/容值误折叠）
    if (opts.dedupe_series) {
      const seen = new Set<string>();
      const deduped: CatalogPartRecord[] = [];
      for (const p of matched) {
        const key = isPassiveCatalog(p.catalog_code) ? p.lcsc_id : p.series_id || p.lcsc_id;
        if (seen.has(key)) continue;
        seen.add(key);
        deduped.push(p);
      }
      matched = deduped;
    }

    return {
      ok: true,
      total_matched: matched.length,
      unknown_counts: unknownCounts,
      results: matched.slice(0, limit),
    };
  }

  /**
   * 5–8 条分槽选型雷达（严格锁定 anchor.catalog_code，杜绝 RT9013 LDO 串出 9013 BJT）。
   * 向量 + 结构化参数融合：槽位 A0（同型跨厂平替）+ 槽位 V（同品类预存向量×参数融合主近邻）
   * + 槽位 A（同系列结构兄弟保底）+ 槽位 B（跨厂主流/帕累托亮点）+ 槽位 C（剩余向量/FTS5/主流补位）。
   */
  getRelatedRadar(
    anchorOrId: string | CatalogPartRecord,
    opts: {
      limit?: number;
      semanticSeriesIds?: string[];
      semanticSeriesHits?: SemanticSeriesHit[];
    } = {},
  ): RadarNeighborItem[] {
    this.assertOpen();
    const anchor = typeof anchorOrId === 'string' ? this.getPart(anchorOrId) : anchorOrId;
    if (!anchor || !anchor.catalog_code) return [];

    const maxTotal = Math.max(1, Math.min(30, Number(opts.limit ?? 6)));
    const cat = anchor.catalog_code;
    const isPassive = isPassiveCatalog(cat);

    // 同一 catalog_code 下的候选池（硬隔离第一刀！排除已拉黑物料，无源阻容大品类扩大扫描窗口确保覆盖全部 E96 阻容值）
    const poolLimit = isPassive ? 2500 : 400;
    const poolRows = this.db
      .prepare(`SELECT * FROM parts WHERE catalog_code = ? AND lcsc_id <> ? AND blacklisted = 0 ORDER BY stock DESC LIMIT ${poolLimit}`)
      .all(cat, anchor.lcsc_id) as Array<Record<string, unknown>>;
    const pool = this.hydrateRows(poolRows);
    if (pool.length === 0) return [];

    const chosen: RadarNeighborItem[] = [];
    const seenLcsc = new Set<string>([anchor.lcsc_id]);
    const seenSubSeries = new Set<string>(anchor.sub_series ? [anchor.sub_series] : []);
    const seenSeriesIds = new Set<string>(anchor.series_id ? [anchor.series_id] : []);

    const pushCandidate = (
      cand: CatalogPartRecord,
      relation: RadarRelation,
      relationLabel: string,
      allowSameSubSeries = false,
      similarity?: number,
    ): boolean => {
      if (chosen.length >= maxTotal) return false;
      if (cand.catalog_code !== cat) return false;
      if (seenLcsc.has(cand.lcsc_id)) return false;
      if (!isPassive && !allowSameSubSeries && cand.sub_series && seenSubSeries.has(cand.sub_series)) {
        return false;
      }
      seenLcsc.add(cand.lcsc_id);
      if (cand.sub_series) seenSubSeries.add(cand.sub_series);
      if (cand.series_id) seenSeriesIds.add(cand.series_id);
      chosen.push({
        lcsc_id: cand.lcsc_id,
        mpn: cand.model,
        brand: cand.brand,
        package: cand.package,
        library_type: cand.library_type,
        stock: cand.stock,
        catalog_code: cand.catalog_code,
        catalog_name: cand.catalog_name,
        relation,
        relation_label: relationLabel,
        ...(typeof similarity === 'number' && similarity > 0 ? { similarity: Number(similarity.toFixed(4)) } : {}),
        diff_vs_anchor: computeDiffVsAnchor(anchor, cand, 4),
        ...(cand.description ? { summary: cand.description.slice(0, 100) } : {}),
      });
      return true;
    };

    // 预提取锚点品类核心定型参数（用于跨厂平替、向量系列代表优选与融合重排）
    const anchorVout = cat === '011501' ? bestAttrByCanonical(anchor.attrs, 'vout') : undefined;
    const anchorPol = cat === '010510' || cat === '010525' ? bestAttrByCanonical(anchor.attrs, 'polarity') : undefined;
    const anchorCore =
      cat === '013047'
        ? anchor.attrs.find((a) => a.paramCode === 'param_13056' || a.canonicalKey === 'cpu_core')
        : undefined;
    const anchorDcdcPrimary = (() => {
      if (cat !== '011504') return '';
      const a = anchor.attrs.find((x) => x.paramCode === 'param_13460' || x.canonicalKey === 'dcdc_mode');
      return a?.valueText ? a.valueText.split(/[；;,]/)[0].trim() : '';
    })();

    const matchesCoreParam = (p: CatalogPartRecord): boolean => {
      if (cat === '011501' && anchorVout?.valueMin != null && anchorVout.canonicalUnit === 'V') {
        const pv = bestAttrByCanonical(p.attrs, 'vout');
        return Boolean(
          pv &&
            pv.valueMin != null &&
            pv.valueMax != null &&
            pv.canonicalUnit === 'V' &&
            pv.valueMin <= anchorVout.valueMin + 0.05 &&
            pv.valueMax >= anchorVout.valueMin - 0.05,
        );
      }
      if ((cat === '010510' || cat === '010525') && anchorPol?.valueText) {
        return bestAttrByCanonical(p.attrs, 'polarity')?.valueText === anchorPol.valueText;
      }
      if (cat === '013047' && anchorCore?.valueText) {
        return p.attrs.some(
          (a) =>
            (a.paramCode === 'param_13056' || a.canonicalKey === 'cpu_core') &&
            a.valueText === anchorCore.valueText,
        );
      }
      if (cat === '011504' && anchorDcdcPrimary) {
        return p.attrs.some(
          (a) =>
            (a.paramCode === 'param_13460' || a.canonicalKey === 'dcdc_mode') &&
            a.valueText.includes(anchorDcdcPrimary),
        );
      }
      return false;
    };

    const isStructuralSibling = (p: CatalogPartRecord): boolean => {
      if (anchor.official_series && p.official_series === anchor.official_series) return true;
      if (anchor.brand_prefix && p.brand_prefix === anchor.brand_prefix) return true;
      return false;
    };

    const pickBestPartForSeries = (seriesId: string): CatalogPartRecord | null => {
      if (!seriesId || seriesId === anchor.series_id) return null;
      let members = pool.filter((p) => p.series_id === seriesId && !seenLcsc.has(p.lcsc_id));
      if (members.length === 0) {
        members = this.getSeriesMembers(seriesId, anchor.lcsc_id, 12).filter(
          (p) => p.catalog_code === cat && !seenLcsc.has(p.lcsc_id),
        );
      }
      if (members.length === 0) return null;
      const anchorPkgUpper = anchor.package.toUpperCase();
      members.sort((a, b) => {
        const scorePart = (p: CatalogPartRecord): number => {
          let s = 0;
          if (matchesCoreParam(p)) s += 12;
          if (anchorPkgUpper && p.package.toUpperCase() === anchorPkgUpper) s += 5;
          s += TIER_RANK[p.library_type] * 2;
          return s;
        };
        return scorePart(b) - scorePart(a) || b.stock - a.stock;
      });
      return members[0] ?? null;
    };

    // --------------------------------------------------------------
    // 槽位 A0（最多 1 坑）：同型跨厂平替（同 sub_series 但不同品牌，如立锜 RT9013-33GB → 美森科 RT9013-33GB-MS）
    // --------------------------------------------------------------
    if (!isPassive && anchor.sub_series && anchor.brand) {
      const anchorBrandLow = anchor.brand.trim().toLowerCase();
      const sameModelClones = pool
        .filter(
          (p) =>
            p.sub_series === anchor.sub_series &&
            p.brand &&
            p.brand.trim().toLowerCase() !== anchorBrandLow,
        )
        .sort((a, b) => {
          const scorePart = (p: CatalogPartRecord): number => {
            let s = 0;
            if (anchor.package && p.package.toUpperCase() === anchor.package.toUpperCase()) s += 4;
            if (matchesCoreParam(p)) s += 8;
            s += TIER_RANK[p.library_type] * 2;
            return s;
          };
          return scorePart(b) - scorePart(a) || b.stock - a.stock;
        });
      if (sameModelClones[0]) {
        const clone = sameModelClones[0];
        if (pushCandidate(clone, 'cross_brand_mainstream', '同型跨厂平替', true)) {
          const last = chosen[chosen.length - 1];
          if (last && !last.diff_vs_anchor.some((d) => d.startsWith('品牌:'))) {
            last.diff_vs_anchor.unshift(`品牌: ${clone.brand} (锚点: ${anchor.brand})`);
          }
        }
      }
    }

    // --------------------------------------------------------------
    // 槽位 V（核心前排）：向量 × 工程参数融合近邻（不靠脆弱前缀正则，天然识别 TPRT9013↔RT9013 / STM32↔APM32 / 74CBTLV↔SN74CB3Q）
    // --------------------------------------------------------------
    const normalizedVectorHits: SemanticSeriesHit[] = [];
    const seenInputSeries = new Set<string>(anchor.series_id ? [anchor.series_id] : []);
    for (const h of opts.semanticSeriesHits ?? []) {
      const sid = String(h?.series_id ?? '').trim();
      if (!sid || seenInputSeries.has(sid)) continue;
      seenInputSeries.add(sid);
      normalizedVectorHits.push({
        series_id: sid,
        score: Number.isFinite(h.score) ? h.score : 0,
        mode: h.mode,
      });
    }
    for (const rawSid of opts.semanticSeriesIds ?? []) {
      const sid = String(rawSid ?? '').trim();
      if (!sid || seenInputSeries.has(sid)) continue;
      seenInputSeries.add(sid);
      normalizedVectorHits.push({ series_id: sid, score: 0 });
    }

    // 融合排序：在同品类 Top 向量近邻中，叠加核心参数对齐(+0.04) / 同封装(+0.015) / 结构同系列(+0.02)
    const fusedVectorCandidates: Array<{
      part: CatalogPartRecord;
      rawScore: number;
      fusedScore: number;
      structuralMatch: boolean;
    }> = [];
    if (!isPassive && normalizedVectorHits.length > 0) {
      const anchorPkgUpper = anchor.package.toUpperCase();
      for (let i = 0; i < Math.min(normalizedVectorHits.length, 16); i++) {
        const hit = normalizedVectorHits[i];
        const part = pickBestPartForSeries(hit.series_id);
        if (!part) continue;
        const coreOk = matchesCoreParam(part);
        const pkgOk = Boolean(anchorPkgUpper) && part.package.toUpperCase() === anchorPkgUpper;
        const structOk = isStructuralSibling(part);
        // 兼容未传 score 的纯 ID 列表：按输入顺序递减基分
        const baseScore = hit.score > 0 ? hit.score : Math.max(0.5, 0.85 - i * 0.02);
        const fusedScore = baseScore + (coreOk ? 0.04 : 0) + (pkgOk ? 0.015 : 0) + (structOk ? 0.02 : 0);
        fusedVectorCandidates.push({
          part,
          rawScore: hit.score,
          fusedScore,
          structuralMatch: structOk,
        });
      }
      fusedVectorCandidates.sort((a, b) => b.fusedScore - a.fusedScore || b.part.stock - a.part.stock);
    }

    const reserveForComplementary = !isPassive ? (maxTotal >= 5 ? 2 : maxTotal >= 3 ? 1 : 0) : 0;
    let addedVecPrimary = 0;
    const consumedVectorIdx = new Set<number>();
    if (!isPassive && fusedVectorCandidates.length > 0) {
      const vecPrimaryTarget = Math.max(2, Math.min(4, Math.ceil(maxTotal * 0.5)));
      const vecPrimaryCap = Math.min(
        vecPrimaryTarget,
        Math.max(0, maxTotal - chosen.length - reserveForComplementary),
      );
      for (let i = 0; i < fusedVectorCandidates.length; i++) {
        if (addedVecPrimary >= vecPrimaryCap) break;
        const item = fusedVectorCandidates[i];
        const pct = item.rawScore > 0 ? ` · ${Math.round(item.rawScore * 100)}%` : '';
        const relation: RadarRelation = item.structuralMatch ? 'same_series_sibling' : 'semantic_neighbor';
        const label = item.structuralMatch
          ? `同系列·向量近邻${pct}`
          : item.rawScore > 0
            ? `向量近邻${pct}`
            : '同品类向量近邻';
        if (pushCandidate(item.part, relation, label, false, item.rawScore > 0 ? item.rawScore : undefined)) {
          addedVecPrimary += 1;
          consumedVectorIdx.add(i);
        }
      }
    }

    // --------------------------------------------------------------
    // 槽位 A：同系列结构兄弟（无向量时最多 3 坑完整保底；有向量时最多补 1 坑未被向量覆盖的官方/前缀兄弟）
    // 例：74CBTLV3257D → 74CBTLV3253PW；RT9013 → RT9078 / RT9058
    // --------------------------------------------------------------
    if (!isPassive && (anchor.official_series || anchor.brand_prefix)) {
      const siblings = pool.filter((p) => isStructuralSibling(p));
      // 优先挑不同 sub_series 的兄弟（真正拓宽视野，而不是再给一颗同款马甲）
      const distinctSiblings = siblings.filter((p) => !anchor.sub_series || p.sub_series !== anchor.sub_series);
      const label = anchor.official_series
        ? `同系列 ${anchor.official_series}`
        : `同系列 ${anchor.brand_prefix}*`;
      const maxSlotA = addedVecPrimary > 0 ? 1 : 3;
      const availBeforeB = Math.max(0, maxTotal - chosen.length - reserveForComplementary);
      const capA = addedVecPrimary > 0 ? Math.min(maxSlotA, availBeforeB) : maxSlotA;
      let addedA = 0;
      for (const s of distinctSiblings) {
        if (addedA >= capA) break;
        if (pushCandidate(s, 'same_series_sibling', label)) addedA += 1;
      }
    }

    // --------------------------------------------------------------
    // 槽位 B：跨厂参数空间近邻 / 帕累托角点（被动件自动接管全部剩余配额）
    // --------------------------------------------------------------
    const crossPool = pool.filter(
      (p) =>
        isPassive ||
        ((!anchor.brand_prefix || p.brand_prefix !== anchor.brand_prefix) &&
          (!anchor.sub_series || p.sub_series !== anchor.sub_series)),
    );

    if (isPassive) {
      // 电感类（0103*）优先分配最多 3 坑给同型号系列兄弟（如 1210POC-223MRC → 1210POC-682MRC / 222MRC）
      if (cat.startsWith('0103') && anchor.brand_prefix) {
        const indSiblings = pool
          .filter((p) => p.brand_prefix && p.brand_prefix === anchor.brand_prefix)
          .sort((a, b) => b.stock - a.stock);
        let addedIndSib = 0;
        for (const s of indSiblings) {
          if (addedIndSib >= 3 || chosen.length >= maxTotal) break;
          if (pushCandidate(s, 'same_series_sibling', `同系列电感 ${anchor.brand_prefix}`, true)) {
            addedIndSib += 1;
          }
        }
      }

      // 被动件：按核心值 + 封装锚定，展开高耐压/基础库/不同介质/更高 Isat 替身
      const coreKey = cat.startsWith('0102')
        ? 'capacitance'
        : cat.startsWith('0101')
          ? 'resistance'
          : cat.startsWith('0103')
            ? 'inductance'
            : '';
      const anchorVal = coreKey ? bestAttrByCanonical(anchor.attrs, coreKey) : undefined;
      const anchorV = bestAttrByCanonical(anchor.attrs, 'voltage_rating');

      const passiveMatches = crossPool.filter((p) => {
        if (anchorVal && anchorVal.valueMin !== null) {
          const pv = bestAttrByCanonical(p.attrs, coreKey);
          if (!pv || pv.valueMin === null || pv.canonicalUnit !== anchorVal.canonicalUnit) return false;
          if (Math.abs(pv.valueMin - anchorVal.valueMin) > Math.max(1e-15, Math.abs(anchorVal.valueMin) * 0.05)) {
            return false;
          }
        }
        // 电容向上兼容耐压（不把 6.3V 推给 16V 锚点）
        if (cat.startsWith('0102') && anchorV?.valueMin != null) {
          const pv = bestAttrByCanonical(p.attrs, 'voltage_rating');
          if (pv?.valueMin != null && pv.canonicalUnit === anchorV.canonicalUnit && pv.valueMin < anchorV.valueMin) {
            return false;
          }
        }
        return true;
      });

      // 同封装优先，其次基础库/优选库，其次库存
      const samePkg = passiveMatches
        .filter((p) => !anchor.package || p.package.toUpperCase() === anchor.package.toUpperCase())
        .sort((a, b) => TIER_RANK[b.library_type] - TIER_RANK[a.library_type] || b.stock - a.stock);
      const otherPkg = passiveMatches
        .filter((p) => anchor.package && p.package.toUpperCase() !== anchor.package.toUpperCase())
        .sort((a, b) => TIER_RANK[b.library_type] - TIER_RANK[a.library_type] || b.stock - a.stock);

      for (const p of samePkg) {
        if (chosen.length >= maxTotal) break;
        const lbl =
          p.library_type === 'basic' || p.library_type === 'preferred'
            ? `同值同封装/${p.library_type === 'basic' ? '基础库' : '优选库'}`
            : '同值同封装竞品';
        pushCandidate(p, 'passive_upgrade', lbl, true);
      }
      for (const p of otherPkg) {
        if (chosen.length >= maxTotal) break;
        pushCandidate(p, 'passive_upgrade', '同值相邻封装', true);
      }
    } else {
      // 有源器件：按品类锚定核心定型参数（如 LDO 锁 vout，MOS/TVS 锁极性）
      let paramMatches = crossPool;
      if (cat === '011501') {
        const anchorVout = bestAttrByCanonical(anchor.attrs, 'vout');
        if (anchorVout?.valueMin != null && anchorVout.canonicalUnit === 'V') {
          const targetV = anchorVout.valueMin;
          const vFiltered = crossPool.filter((p) => {
            const pv = bestAttrByCanonical(p.attrs, 'vout');
            if (!pv || pv.valueMin == null || pv.valueMax == null || pv.canonicalUnit !== 'V') return false;
            return pv.valueMin <= targetV + 0.05 && pv.valueMax >= targetV - 0.05;
          });
          if (vFiltered.length > 0) paramMatches = vFiltered;
        }
      } else if (cat === '010510' || cat === '010525') {
        const anchorPol = bestAttrByCanonical(anchor.attrs, 'polarity');
        if (anchorPol?.valueText) {
          const pFiltered = crossPool.filter(
            (p) => bestAttrByCanonical(p.attrs, 'polarity')?.valueText === anchorPol.valueText,
          );
          if (pFiltered.length > 0) paramMatches = pFiltered;
        }
      } else if (cat === '013047') {
        // MCU 优先锁同一 CPU 内核（让 STM32F103 优先看到 GD32F103 / APM32F103 等同核平替，不被 8 位机抢前排）
        const anchorCore = anchor.attrs.find((a) => a.paramCode === 'param_13056' || a.canonicalKey === 'cpu_core');
        if (anchorCore?.valueText) {
          const cFiltered = crossPool.filter((p) =>
            p.attrs.some(
              (a) =>
                (a.paramCode === 'param_13056' || a.canonicalKey === 'cpu_core') &&
                a.valueText === anchorCore.valueText,
            ),
          );
          if (cFiltered.length > 0) paramMatches = cFiltered;
        }
      } else if (cat === '011504') {
        // DC-DC 优先锁同一拓扑/升降压模式（防止 Buck 降压混入 Boost 升压）
        const anchorMode = anchor.attrs.find(
          (a) => a.paramCode === 'param_13460' || a.canonicalKey === 'dcdc_mode',
        );
        if (anchorMode?.valueText) {
          const primaryToken = anchorMode.valueText.split(/[；;,]/)[0].trim();
          const mFiltered = crossPool.filter((p) =>
            p.attrs.some(
              (a) =>
                (a.paramCode === 'param_13460' || a.canonicalKey === 'dcdc_mode') &&
                a.valueText.includes(primaryToken),
            ),
          );
          if (mFiltered.length > 0) paramMatches = mFiltered;
        }
      }

      // 槽位 B1：基础库 / 高库存主流跨厂代表（1 坑）
      const mainstream = [...paramMatches].sort(
        (a, b) => TIER_RANK[b.library_type] - TIER_RANK[a.library_type] || b.stock - a.stock,
      );
      if (mainstream[0]) {
        pushCandidate(mainstream[0], 'cross_brand_mainstream', '跨厂主流竞品');
      }

      // 槽位 B2/B3：帕累托角点（按品类关键性能挑尖子生）
      const paretoSpecs: Array<{ key: string; dir: 'asc' | 'desc'; label: string }> =
        cat === '011501'
          ? [
              { key: 'noise', dir: 'asc', label: '跨厂低噪亮点' },
              { key: 'iq', dir: 'asc', label: '跨厂低功耗亮点' },
              { key: 'dropout', dir: 'asc', label: '跨厂低压差亮点' },
            ]
          : cat === '010510'
            ? [
                { key: 'rdson', dir: 'asc', label: '跨厂低内阻亮点' },
                { key: 'id', dir: 'desc', label: '跨厂大电流亮点' },
              ]
            : cat === '010525'
              ? [
                  { key: 'cj', dir: 'asc', label: '跨厂低结电容亮点' },
                  { key: 'ipp', dir: 'desc', label: '跨厂高浪涌亮点' },
                ]
              : [{ key: 'tpd', dir: 'asc', label: '跨厂高速亮点' }];

      let addedPareto = 0;
      for (const spec of paretoSpecs) {
        if (addedPareto >= 2 || chosen.length >= maxTotal) break;
        const ranked = paramMatches
          .map((p) => ({ p, a: bestAttrByCanonical(p.attrs, spec.key) }))
          .filter(
            (x) =>
              x.a &&
              x.a.valueMin !== null &&
              // 避免 %Vout 和 Vrms 混排
              (spec.key !== 'noise' || x.a.canonicalUnit === 'Vrms'),
          )
          .sort((x, y) =>
            spec.dir === 'asc'
              ? x.a!.valueMin! - y.a!.valueMin!
              : y.a!.valueMin! - x.a!.valueMin!,
          );
        for (const item of ranked) {
          if (pushCandidate(item.p, 'cross_brand_pareto', spec.label)) {
            addedPareto += 1;
            break;
          }
        }
      }

      // --------------------------------------------------------------
      // 槽位 C（补位溢出）：优先消耗剩余已融合的向量近邻，再补 FTS5 语义近邻
      // --------------------------------------------------------------
      for (let i = 0; i < fusedVectorCandidates.length; i++) {
        if (chosen.length >= maxTotal) break;
        if (consumedVectorIdx.has(i)) continue;
        const item = fusedVectorCandidates[i];
        const pct = item.rawScore > 0 ? ` · ${Math.round(item.rawScore * 100)}%` : '';
        const relation: RadarRelation = item.structuralMatch ? 'same_series_sibling' : 'semantic_neighbor';
        const label = item.structuralMatch
          ? `同系列·向量近邻${pct}`
          : item.rawScore > 0
            ? `向量近邻${pct}`
            : '同品类向量近邻';
        pushCandidate(item.part, relation, label, false, item.rawScore > 0 ? item.rawScore : undefined);
      }

      if (chosen.length < maxTotal) {
        const ftsSeriesOrder: string[] = [];
        const seedText = [anchor.description, anchor.feature_bullets.slice(0, 3).join(' ')]
          .filter(Boolean)
          .join(' ')
          .slice(0, 120);
        const ftsQ = toFtsMatchQuery(seedText);
        if (ftsQ) {
          try {
            const hits = this.db
              .prepare(
                `SELECT series_id FROM parts_series_fts
                 WHERE catalog_code = ? AND parts_series_fts MATCH ?
                 LIMIT 10`,
              )
              .all(cat, ftsQ) as Array<{ series_id: string }>;
            for (const h of hits) {
              if (!seenSeriesIds.has(h.series_id) && !ftsSeriesOrder.includes(h.series_id)) {
                ftsSeriesOrder.push(h.series_id);
              }
            }
          } catch {
            // FTS query syntax fallback ignored safely
          }
        }

        let addedFts = 0;
        for (const sid of ftsSeriesOrder) {
          if (addedFts >= 2 || chosen.length >= maxTotal) break;
          const hit = pickBestPartForSeries(sid);
          if (hit && pushCandidate(hit, 'semantic_neighbor', '同品类功能近邻')) {
            addedFts += 1;
          }
        }
      }

      // 空槽让渡：若前面槽位不满，从跨厂主流池补足到 maxTotal
      for (const p of mainstream) {
        if (chosen.length >= maxTotal) break;
        pushCandidate(p, 'cross_brand_mainstream', '同类扩展参考');
      }
    }

    return chosen;
  }

  /** 读取所有待向量化的系列代表（供 PartsMemoryService 同步到 parts-vectors.db）。 */
  listSeries(catalogCode?: string, limit = 500): CatalogSeriesRecord[] {
    this.assertOpen();
    const rows = (
      catalogCode
        ? this.db
            .prepare('SELECT * FROM parts_series WHERE catalog_code = ? ORDER BY updated_at DESC LIMIT ?')
            .all(catalogCode, limit)
        : this.db.prepare('SELECT * FROM parts_series ORDER BY updated_at DESC LIMIT ?').all(limit)
    ) as Array<Record<string, unknown>>;

    return rows.map((r) => ({
      series_id: String(r.series_id),
      catalog_code: String(r.catalog_code),
      catalog_name: String(r.catalog_name ?? ''),
      display_name: String(r.display_name ?? ''),
      brand_prefix: String(r.brand_prefix ?? ''),
      official_series: String(r.official_series ?? ''),
      rep_lcsc_id: String(r.rep_lcsc_id ?? ''),
      overview_text: String(r.overview_text ?? ''),
      feature_bullets: safeJsonParse<string[]>(r.feature_bullets_json, []),
      function_tags: safeJsonParse<string[]>(r.function_tags_json, []),
      content_hash: String(r.content_hash ?? ''),
      updated_at: Number(r.updated_at ?? 0),
    }));
  }

  /** 按主键 O(1) 读取单条系列元数据（供 Write-Through 增量补向量使用）。 */
  getSeriesById(seriesId: string): CatalogSeriesRecord | null {
    this.assertOpen();
    const sid = String(seriesId || '').trim();
    if (!sid) return null;
    const r = this.db.prepare('SELECT * FROM parts_series WHERE series_id = ?').get(sid) as
      | Record<string, unknown>
      | undefined;
    if (!r) return null;
    return {
      series_id: String(r.series_id),
      catalog_code: String(r.catalog_code),
      catalog_name: String(r.catalog_name ?? ''),
      display_name: String(r.display_name ?? ''),
      brand_prefix: String(r.brand_prefix ?? ''),
      official_series: String(r.official_series ?? ''),
      rep_lcsc_id: String(r.rep_lcsc_id ?? ''),
      overview_text: String(r.overview_text ?? ''),
      feature_bullets: safeJsonParse<string[]>(r.feature_bullets_json, []),
      function_tags: safeJsonParse<string[]>(r.function_tags_json, []),
      content_hash: String(r.content_hash ?? ''),
      updated_at: Number(r.updated_at ?? 0),
    };
  }

  checkpointPassive(): void {
    this.assertOpen();
    this.db.exec('PRAGMA wal_checkpoint(PASSIVE);');
  }

  /**
   * 清理社区/客供伪料（如 C9900... 01171609，绝不误删用户私有/拉黑记录）并按紧凑规则重建全库 FTS5，
   * 让单颗平均占用从 ~9 KB 降到 ~4.5 KB，显著提升 500MB 单文件容量。
   */
  rebuildCompactFts(options: { purgeCustomerSmt?: boolean } = {}): {
    purgedJunk: number;
    partsRebuilt: number;
    seriesRebuilt: number;
  } {
    this.assertOpen();
    let purgedJunk = 0;
    this.db.exec('BEGIN');
    try {
      if (options.purgeCustomerSmt !== false) {
        const junkRows = this.db
          .prepare(
            `SELECT lcsc_id FROM parts
             WHERE trust_level = 'catalog' AND blacklisted = 0
               AND (catalog_code = '01171609'
                OR (length(lcsc_id) >= 10 AND lcsc_id LIKE 'C99%'))`,
          )
          .all() as Array<{ lcsc_id: string }>;
        if (junkRows.length > 0) {
          const delPart = this.db.prepare('DELETE FROM parts WHERE lcsc_id = ?');
          const delAttr = this.db.prepare('DELETE FROM parts_attrs WHERE lcsc_id = ?');
          for (const j of junkRows) {
            delPart.run(j.lcsc_id);
            delAttr.run(j.lcsc_id);
          }
          purgedJunk = junkRows.length;
        }
      }

      this.db.exec('DELETE FROM parts_fts;');
      const attrByPart = new Map<string, string[]>();
      const allAttrs = this.db
        .prepare('SELECT lcsc_id, value_text FROM parts_attrs ORDER BY lcsc_id, param_code, point_idx')
        .all() as Array<{ lcsc_id: string; value_text: string }>;
      for (const a of allAttrs) {
        let arr = attrByPart.get(a.lcsc_id);
        if (!arr) {
          arr = [];
          attrByPart.set(a.lcsc_id, arr);
        }
        arr.push(a.value_text);
      }

      const partRows = this.db
        .prepare('SELECT * FROM parts')
        .all() as Array<Record<string, unknown>>;
      const insPartFts = this.db.prepare(
        'INSERT INTO parts_fts (lcsc_id, catalog_code, search_text) VALUES (?, ?, ?)',
      );
      for (const r of partRows) {
        const id = String(r.lcsc_id);
        const attrVals = attrByPart.get(id) ?? [];
        const ftsText = buildUnifiedPartFtsText(r, attrVals);
        insPartFts.run(id, String(r.catalog_code ?? ''), ftsText);
      }

      this.db.exec('DELETE FROM parts_series_fts;');
      const seriesRows = this.db
        .prepare(
          'SELECT series_id, catalog_code, catalog_name, display_name, official_series, overview_text, feature_bullets_json, function_tags_json FROM parts_series',
        )
        .all() as Array<Record<string, unknown>>;
      const insSeriesFts = this.db.prepare(
        'INSERT INTO parts_series_fts (series_id, catalog_code, search_text) VALUES (?, ?, ?)',
      );
      for (const s of seriesRows) {
        const bullets = safeJsonParse<string[]>(s.feature_bullets_json, []);
        const tags = safeJsonParse<string[]>(s.function_tags_json, []);
        const ftsText = buildFtsText([
          String(s.display_name ?? ''),
          String(s.official_series ?? ''),
          String(s.catalog_name ?? ''),
          String(s.overview_text ?? '').slice(0, 240),
          bullets.slice(0, 4).join(' ').slice(0, 220),
          tags.slice(0, 12).join(' '),
        ]);
        insSeriesFts.run(String(s.series_id), String(s.catalog_code ?? ''), ftsText);
      }

      // 合并 FTS5 索引段，消除循环插入后的碎片膨胀（实测 14 万料可立省 >100 MB 且检索更快）
      this.db.exec("INSERT INTO parts_fts(parts_fts) VALUES('optimize');");
      this.db.exec("INSERT INTO parts_series_fts(parts_series_fts) VALUES('optimize');");

      this.db.exec('COMMIT');
      return { purgedJunk, partsRebuilt: partRows.length, seriesRebuilt: seriesRows.length };
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  /**
   * 基于当前 parts + parts_attrs 重新提取全部有源 + 无源系列并重建 parts_series & parts_series_fts。
   * 用于升级系列聚类规则后（如无源家族纳入系列）无需重新爬取老数据。
   */
  rebuildSeriesIndex(): { partsUpdated: number; totalSeries: number; passiveSeries: number } {
    this.assertOpen();
    const parts = this.db
      .prepare(
        `SELECT lcsc_id, catalog_code, catalog_name, model, brand, package, library_type, stock, description, feature_bullets_json, fetched_at
         FROM parts
         WHERE catalog_code <> ''`,
      )
      .all() as Array<Record<string, unknown>>;

    const attrsStmt = this.db.prepare(
      'SELECT param_code, param_name, canonical_key, value_text FROM parts_attrs WHERE lcsc_id = ?',
    );
    const updPartStmt = this.db.prepare(
      'UPDATE parts SET normalized_model = ?, brand_prefix = ?, official_series = ?, sub_series = ?, series_id = ? WHERE lcsc_id = ?',
    );

    interface SeriesAcc {
      seriesId: string;
      catalogCode: string;
      catalogName: string;
      displayName: string;
      brandPrefix: string;
      officialSeries: string;
      isPassive: boolean;
      repLcscId: string;
      repRank: number;
      repStock: number;
      overview: string;
      bullets: string[];
      tags: Set<string>;
      brand: string;
      updatedAt: number;
    }

    const accMap = new Map<string, SeriesAcc>();

    this.db.exec('BEGIN');
    try {
      for (const p of parts) {
        const lcscId = String(p.lcsc_id);
        const cat = String(p.catalog_code ?? '');
        const catName = String(p.catalog_name ?? '');
        const model = String(p.model ?? '');
        const brand = String(p.brand ?? '');
        const pkg = String(p.package ?? '');
        const tierRank = TIER_RANK[normalizeTier(p.library_type)];
        const stock = Number(p.stock ?? 0);
        const desc = String(p.description ?? '');
        const bullets = safeJsonParse<string[]>(p.feature_bullets_json, []);
        const fetchedAt = Number(p.fetched_at ?? Date.now());

        const rawAttrs = attrsStmt.all(lcscId) as Array<{
          param_code?: string;
          param_name?: string;
          canonical_key?: string;
          value_text?: string;
        }>;
        const officialAttrs = rawAttrs.map((a) => ({
          code: String(a.param_code ?? ''),
          name: String(a.param_name ?? ''),
          value: String(a.value_text ?? ''),
        }));

        const meta = extractSeriesMetadata(cat, model, officialAttrs);
        updPartStmt.run(
          meta.normalizedModel,
          meta.brandPrefix,
          meta.officialSeries,
          meta.subSeries,
          meta.seriesId,
          lcscId,
        );

        if (!meta.seriesId) continue;
        const tags = rawAttrs
          .filter((a) =>
            meta.isPassive
              ? a.canonical_key === 'features' ||
                a.canonical_key === 'temp_coeff' ||
                a.canonical_key === 'tolerance' ||
                a.param_name === 'Type' ||
                a.param_name === '类型'
              : a.canonical_key === 'features',
          )
          .flatMap((a) => String(a.value_text ?? '').split(/[；;,，]/))
          .map((t) => t.trim())
          .filter(Boolean);
        if (meta.isPassive) {
          if (brand) tags.unshift(brand);
          if (pkg) tags.push(pkg);
        }

        const candidateOverview = meta.isPassive
          ? [brand, catName, meta.subSeries, pkg, ...tags.slice(0, 6)].filter(Boolean).join(' ')
          : desc;

        const existing = accMap.get(meta.seriesId);
        if (!existing) {
          accMap.set(meta.seriesId, {
            seriesId: meta.seriesId,
            catalogCode: cat,
            catalogName: catName,
            displayName: meta.subSeries,
            brandPrefix: meta.brandPrefix,
            officialSeries: meta.officialSeries,
            isPassive: meta.isPassive,
            repLcscId: lcscId,
            repRank: tierRank,
            repStock: stock,
            overview: candidateOverview,
            bullets,
            tags: new Set(tags),
            brand,
            updatedAt: fetchedAt,
          });
        } else {
          if (!existing.catalogName && catName) existing.catalogName = catName;
          if (!existing.brandPrefix && meta.brandPrefix) existing.brandPrefix = meta.brandPrefix;
          if (!existing.officialSeries && meta.officialSeries) existing.officialSeries = meta.officialSeries;
          if (tierRank > existing.repRank || (tierRank === existing.repRank && stock > existing.repStock)) {
            existing.repLcscId = lcscId;
            existing.repRank = tierRank;
            existing.repStock = stock;
          }
          if (candidateOverview.length > existing.overview.length) existing.overview = candidateOverview;
          if (bullets.length > existing.bullets.length) existing.bullets = bullets;
          for (const t of tags) {
            if (existing.tags.size < 16) existing.tags.add(t);
          }
          if (fetchedAt > existing.updatedAt) existing.updatedAt = fetchedAt;
        }
      }

      this.db.exec('DELETE FROM parts_series; DELETE FROM parts_series_fts;');
      const insSeries = this.db.prepare(
        `INSERT INTO parts_series (
          series_id, catalog_code, catalog_name, display_name, brand_prefix, official_series,
          rep_lcsc_id, overview_text, feature_bullets_json, function_tags_json, content_hash, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const insSeriesFts = this.db.prepare(
        'INSERT INTO parts_series_fts (series_id, catalog_code, search_text) VALUES (?, ?, ?)',
      );

      let passiveSeries = 0;
      for (const acc of accMap.values()) {
        if (acc.isPassive) passiveSeries += 1;
        const tagList = Array.from(acc.tags);
        const seriesDoc = [
          acc.catalogCode,
          acc.catalogName,
          acc.displayName,
          acc.officialSeries || (acc.isPassive ? acc.brand : ''),
          acc.overview,
          acc.bullets.join(' '),
          tagList.join(' '),
        ]
          .filter(Boolean)
          .join(' | ');
        const contentHash = crypto.createHash('sha1').update(seriesDoc).digest('hex');
        insSeries.run(
          acc.seriesId,
          acc.catalogCode,
          acc.catalogName,
          acc.displayName,
          acc.brandPrefix,
          acc.officialSeries,
          acc.repLcscId,
          acc.overview,
          JSON.stringify(acc.bullets),
          JSON.stringify(tagList),
          contentHash,
          acc.updatedAt,
        );
        const ftsText = buildFtsText([
          acc.displayName,
          acc.officialSeries,
          acc.catalogName,
          acc.overview.slice(0, 240),
          acc.bullets.slice(0, 4).join(' ').slice(0, 220),
          tagList.slice(0, 12).join(' '),
        ]);
        insSeriesFts.run(acc.seriesId, acc.catalogCode, ftsText);
      }

      this.db.exec('COMMIT');
      return { partsUpdated: parts.length, totalSeries: accMap.size, passiveSeries };
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  getStats(): {
    dbPath: string;
    totalParts: number;
    totalPrivateParts: number;
    byTrust: Record<MemoryTrustLevel, number>;
    blacklisted: number;
    totalAttrs: number;
    totalSeries: number;
    catalogCount: number;
  } {
    this.assertOpen();
    const totalParts = Number(
      (this.db.prepare('SELECT COUNT(*) AS c FROM parts').get() as { c?: number })?.c ?? 0,
    );
    const totalPrivateParts = Number(
      (this.db.prepare(`SELECT COUNT(*) AS c FROM parts WHERE ${PRIVATE_PART_SQL_PREDICATE}`).get() as { c?: number })
        ?.c ?? 0,
    );
    const trustRows = this.db
      .prepare("SELECT trust_level, COUNT(*) AS n FROM parts WHERE trust_level IN ('candidate', 'verified', 'pinned') GROUP BY trust_level")
      .all() as Array<{ trust_level?: string; n?: number }>;
    const byTrust: Record<MemoryTrustLevel, number> = { candidate: 0, verified: 0, pinned: 0 };
    for (const r of trustRows) {
      const k = String(r.trust_level ?? '') as MemoryTrustLevel;
      if (k in byTrust) byTrust[k] = Number(r.n ?? 0);
    }
    const blacklisted = Number(
      (this.db.prepare('SELECT COUNT(*) AS c FROM parts WHERE blacklisted = 1').get() as { c?: number })?.c ?? 0,
    );
    const totalAttrs = Number(
      (this.db.prepare('SELECT COUNT(*) AS c FROM parts_attrs').get() as { c?: number })?.c ?? 0,
    );
    const totalSeries = Number(
      (this.db.prepare('SELECT COUNT(*) AS c FROM parts_series').get() as { c?: number })?.c ?? 0,
    );
    const catalogCount = Number(
      (this.db.prepare("SELECT COUNT(DISTINCT catalog_code) AS c FROM parts WHERE catalog_code <> ''").get() as { c?: number })?.c ?? 0,
    );
    return {
      dbPath: this.dbPath,
      totalParts,
      totalPrivateParts,
      byTrust,
      blacklisted,
      totalAttrs,
      totalSeries,
      catalogCount,
    };
  }
}

let singletonCatalogStore: LcscCatalogStore | null = null;
let singletonCatalogPiHome: string | null = null;
export function getLcscCatalogStore(): LcscCatalogStore {
  const currHome = resolvePiHomeDir();
  if (!singletonCatalogStore || singletonCatalogPiHome !== currHome) {
    if (singletonCatalogStore) {
      try {
        singletonCatalogStore.close();
      } catch {
        // ignore
      }
    }
    singletonCatalogStore = new LcscCatalogStore();
    singletonCatalogPiHome = currHome;
  }
  return singletonCatalogStore;
}

export function resetLcscCatalogStore(): void {
  if (singletonCatalogStore) {
    try {
      singletonCatalogStore.close();
    } catch {
      // ignore
    }
  }
  singletonCatalogStore = null;
  singletonCatalogPiHome = null;
}
