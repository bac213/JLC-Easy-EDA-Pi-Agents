import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { promisify } from 'node:util';
import type { EdaBridge } from '../bridge/edaBridge.js';
import { formatCompactPinLabels, getSymbolGeometry } from './edaGeometry.js';
import { isLoginWallHost, unifiedWebSearch } from './searchProvider.js';
import { getPartsMemoryService, maybeRerankSearchResults } from './partsMemoryService.js';
import {
  fetchOfficialPartWithDiag,
  type LcscOfficialPart,
} from './lcscOfficial.js';
import {
  getLcscCatalogStore,
  type RadarNeighborItem,
} from './lcscCatalogStore.js';
import { stripPackagingSuffix } from './lcscParamParser.js';
import { resolvePiHomeDir } from './toolsConfig.js';

const execFileAsync = promisify(execFile);
const require = createRequire(import.meta.url);
const LCSC_SYSTEM_LIBRARY_UUID = '0819f05c4eef4c71ace90d822a990e87';

export type LibraryTier = 'basic' | 'preferred' | 'extended' | 'unknown';

export interface PartPitfallWarning {
  lcsc_id: string;
  lesson_id: string;
  title: string;
  severity: 'caution' | 'blocker';
  summary: string;
}

export interface PartSearchResult {
  lcsc_id: string;
  mpn: string;
  brand: string;
  package: string;
  library_type: LibraryTier;
  stock: number | null;
  price: Record<string, string>;
  has_eda_footprint: boolean | null;
  eda_device_uuid?: string;
  eda_footprint_name?: string;
  eda_symbol_pins?: string[];
  has_datasheet: boolean;
  catalog_code?: string;
  catalog_name?: string;
  summary?: string;
  params: Record<string, string>;
  pitfall_warning?: string;
  memory_trust?: string;
  memory_notes?: string;
  datasheet_facts?: Array<{ param_name: string; value_text: string; page_ref: string; caveat?: string }>;
}

export interface SearchPartsOptions {
  query?: string;
  lcsc_ids?: string[];
  package?: string;
  basic_only?: boolean;
  in_stock_only?: boolean;
  limit?: number;
  inspect_eda_lib?: boolean;
  /** 是否在搜索结果中附带 5–8 条选型雷达（默认 search 模式下开启） */
  include_radar?: boolean;
  radar_limit?: number;
}

export interface SearchPartsResponse {
  ok: boolean;
  mode: 'search' | 'batch';
  query?: string;
  edaConnected: boolean;
  filters?: {
    package?: string;
    basic_only?: boolean;
    in_stock_only?: boolean;
  };
  total_found: number;
  results: PartSearchResult[];
  /** 5–8 条分槽选型雷达（同系列兄弟 + 跨厂同类 + 语义近邻，含相对锚点差异，非直接替代） */
  related_radar?: RadarNeighborItem[];
  pitfall_warnings?: PartPitfallWarning[];
  missing_ids?: string[];
  note?: string;
}

export interface DatasheetSectionHint {
  section: string;
  pages: string;
  node_id?: string;
}

export interface FetchDatasheetResult {
  ok: boolean;
  lcsc_id: string;
  mpn?: string;
  source?: string;
  source_url?: string;
  local_path?: string;
  size_kb?: number;
  cached?: boolean;
  page_count?: number;
  key_sections?: DatasheetSectionHint[];
  outline?: string[];
  next_step_hint?: string;
  error?: string;
}

export interface FetchDatasheetOptions {
  lcsc_id?: string;
  mpn?: string;
  pdf_url?: string;
  prefer_official?: boolean;
}

const LCSC_ID_RE = /^C\d{3,}$/i;

// Noisy non-electrical LCSC params that waste tokens without helping circuit design
const NOISE_PARAM_RE =
  /^(包装|包装方式|最小包装|毛重|商品毛重|商品目录|品牌|厂商|厂家|环保|rohs|湿敏|msl|packaging|package\/case|weight|gross weight|standard package|moisture sensitivity|supplier device package)/i;

function normalizeLcscId(raw: string): string {
  const trimmed = raw.trim().toUpperCase();
  if (/^\d{3,}$/.test(trimmed)) return `C${trimmed}`;
  return trimmed;
}

function resolveLibraryTier(
  jlcBasic?: boolean,
  jlcPreferred?: boolean,
  smtLabel?: unknown,
): LibraryTier {
  if (jlcBasic === true) return 'basic';
  if (jlcPreferred === true) return 'preferred';
  if (typeof smtLabel === 'string') {
    const up = smtLabel.trim().toUpperCase();
    if (up === 'BASE' || up === 'BASIC' || up.includes('基础')) return 'basic';
    if (up === 'PREFERRED' || up.includes('优选')) return 'preferred';
    if (up === 'EXPAND' || up === 'EXTENDED' || up.includes('扩展')) return 'extended';
  }
  if (jlcBasic === false && jlcPreferred === false) return 'extended';
  return 'unknown';
}

export function normalizeJlcpcbDetail(raw: Record<string, unknown>): Record<string, unknown> {
  const accessId =
    typeof raw.dataManualFileAccessId === 'string' && /^\d+$/.test(raw.dataManualFileAccessId.trim())
      ? raw.dataManualFileAccessId.trim()
      : '';
  const jlcpcbFileUrl = accessId
    ? `https://jlcpcb.com/api/file/downloadByFileSystemAccessId/${accessId}`
    : '';
  const manualUrl =
    typeof raw.dataManualUrl === 'string' && /^https?:\/\//i.test(raw.dataManualUrl.trim())
      ? raw.dataManualUrl.trim()
      : '';
  const officialUrl =
    typeof raw.dataManualOfficialLink === 'string' && /^https?:\/\//i.test(raw.dataManualOfficialLink.trim())
      ? raw.dataManualOfficialLink.trim()
      : '';
  const pdfUrls = Array.from(new Set([jlcpcbFileUrl, manualUrl, officialUrl].filter(Boolean)));

  const rawPrices = Array.isArray(raw.prices) ? (raw.prices as Array<Record<string, unknown>>) : [];
  const productPriceList = rawPrices
    .filter((p) => p && (p.startNumber != null || p.ladder != null) && p.productPrice != null)
    .map((p) => ({
      ladder: p.startNumber ?? p.ladder,
      productPrice: p.productPrice,
      currencySymbol: '$',
    }));

  const rawAttrs = Array.isArray(raw.attributes) ? (raw.attributes as Array<Record<string, unknown>>) : [];
  const paramVOList = rawAttrs
    .filter((a) => a && typeof a.attribute_name_en === 'string' && typeof a.attribute_value_name === 'string')
    .map((a) => ({
      paramNameEn: a.attribute_name_en,
      paramValueEn: a.attribute_value_name,
    }));

  const smtLabel =
    raw.preferredComponentFlag === true
      ? 'preferred'
      : typeof raw.componentLibraryType === 'string'
        ? raw.componentLibraryType
        : undefined;

  return {
    productModel:
      (typeof raw.componentModelEn === 'string' && raw.componentModelEn.trim()) ||
      (typeof raw.componentNameEn === 'string' && raw.componentNameEn.trim()) ||
      '',
    brandNameEn: typeof raw.componentBrandEn === 'string' ? raw.componentBrandEn.trim() : '',
    encapStandard:
      typeof raw.componentSpecificationEn === 'string' ? raw.componentSpecificationEn.trim() : '',
    stockNumber: typeof raw.stockCount === 'number' ? raw.stockCount : null,
    smtLabel,
    productDescEn: typeof raw.describe === 'string' ? raw.describe.trim() : '',
    productPriceList,
    paramVOList,
    pdfUrl: pdfUrls[0] || '',
    pdfUrls,
    _detailSource: 'jlcpcb',
  };
}

const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36';
const DETAIL_CACHE_TTL_MS = 30 * 60 * 1000;
const DETAIL_CACHE_MAX = 500;
const MAX_CONCURRENT_UPSTREAM_DETAILS = 8;

interface CachedPartDetailEntry {
  detail: Record<string, unknown>;
  hasWmsc: boolean;
  hasJlcpcb: boolean;
  hasOfficial: boolean;
  paramCount: number;
  fetchedAt: number;
}

type PartPitfallMatcher = (
  parts: Array<{ lcsc_id: string; mpn: string; catalog_code?: string }>,
) => PartPitfallWarning[];
let partPitfallMatcher: PartPitfallMatcher | null = null;
export function registerPartPitfallMatcher(matcher: PartPitfallMatcher): void {
  partPitfallMatcher = matcher;
}

// 后台低并发 Write-Through 队列：搜索命中的新 C 编号自动补全并去重沉淀到 parts-memory.db，不阻塞主返回
const writeThroughPending = new Set<string>();
const writeThroughQueue: Array<{
  lcscId: string;
  piHome: string;
  itemId?: number;
  library_type?: string;
  package?: string;
  unit_price?: number;
}> = [];
let writeThroughActive = 0;
const WRITE_THROUGH_CONCURRENCY = 2;

export function enqueueCatalogWriteThrough(item: {
  lcscId: string;
  itemId?: number;
  library_type?: string;
  package?: string;
  unit_price?: number;
}): void {
  const id = normalizeLcscId(item.lcscId);
  if (!LCSC_ID_RE.test(id) || writeThroughPending.has(id)) return;
  const piHome = path.resolve(resolvePiHomeDir());
  try {
    const store = getLcscCatalogStore();
    if (store.hasFreshPart(id)) return;
  } catch {
    return;
  }
  if (writeThroughQueue.length >= 60) return;
  writeThroughPending.add(id);
  writeThroughQueue.push({ ...item, lcscId: id, piHome });
  drainWriteThroughQueue();
}

function drainWriteThroughQueue(): void {
  while (writeThroughActive < WRITE_THROUGH_CONCURRENCY && writeThroughQueue.length > 0) {
    const job = writeThroughQueue.shift()!;
    writeThroughActive += 1;
    void (async () => {
      try {
        if (path.resolve(resolvePiHomeDir()) !== job.piHome) return;
        const store = getLcscCatalogStore();
        const cachedItemId = job.itemId ?? store.getCachedItemId(job.lcscId) ?? undefined;
        const { part } = await fetchOfficialPartWithDiag(job.lcscId, {
          itemId: cachedItemId,
          timeoutMs: 8000,
          maxAttempts: 2,
        });
        if (path.resolve(resolvePiHomeDir()) !== job.piHome) return;
        if (part && part.catalogCode) {
          const saved = store.upsertOfficialPart(part, {
            library_type: job.library_type,
            package: job.package,
            unit_price: job.unit_price,
            source: 'write_through',
          });
          if (saved.seriesChanged && saved.series_id) {
            const seriesDoc = store.getSeriesById(saved.series_id);
            if (seriesDoc && path.resolve(resolvePiHomeDir()) === job.piHome) {
              getPartsMemoryService().embedEntityInBackground({
                entityType: 'part_series',
                entityId: seriesDoc.series_id,
                partitionKey: seriesDoc.catalog_code,
                contentHash: seriesDoc.content_hash,
                seriesRef: {
                  catalogCode: seriesDoc.catalog_code,
                  catalogName: seriesDoc.catalog_name,
                  displayName: seriesDoc.display_name,
                  repLcscId: seriesDoc.rep_lcsc_id || saved.lcsc_id,
                },
                docText: [
                  seriesDoc.display_name,
                  seriesDoc.official_series,
                  seriesDoc.catalog_name,
                  seriesDoc.overview_text,
                  seriesDoc.feature_bullets.slice(0, 3).join(' '),
                  seriesDoc.function_tags.join(' '),
                ]
                  .filter(Boolean)
                  .join(' | '),
              });
            }
          }
        }
      } catch {
        // 后台沉淀静默降级，绝不中断主流程
      } finally {
        writeThroughPending.delete(job.lcscId);
        writeThroughActive -= 1;
        drainWriteThroughQueue();
      }
    })();
  }
}

function officialPartToDetailRecord(part: LcscOfficialPart): Record<string, unknown> {
  return {
    productCode: part.lcscId,
    productId: part.itemId,
    productModel: part.productModel,
    productName: part.productName,
    brandNameEn: part.brand,
    encapStandard: part.package,
    stockNumber: part.stock,
    officialRemark: part.description,
    productDescEn: part.description,
    catalogCode: part.catalogCode,
    catalogName: part.catalogName,
    featureBullets: part.featureBullets,
    pdfUrl: part.datasheetUrl,
    pdfUrls: part.datasheetUrl ? [part.datasheetUrl] : [],
    paramVOList: part.attrs.map((a) => ({
      paramCode: a.code,
      paramName: a.name,
      paramNameEn: a.name,
      paramValue: a.value,
      paramValueEn: a.value,
    })),
    _officialPart: part,
    _detailSource: 'official_ssr',
  };
}

function mergeParamVOLists(
  primaryList: unknown,
  secondaryList: unknown,
): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  const byKey = new Map<string, number>();

  const addList = (raw: unknown, preferOverwrite: boolean) => {
    if (!Array.isArray(raw)) return;
    for (const item of raw as Array<Record<string, unknown>>) {
      if (!item || typeof item !== 'object') continue;
      const code = typeof item.paramCode === 'string' ? item.paramCode.trim() : '';
      const name =
        (typeof item.paramName === 'string' && item.paramName.trim()) ||
        (typeof item.paramNameEn === 'string' && item.paramNameEn.trim()) ||
        '';
      const val =
        (typeof item.paramValue === 'string' && item.paramValue.trim()) ||
        (typeof item.paramValueEn === 'string' && item.paramValueEn.trim()) ||
        '';
      if (!name || !val || val === '-' || val === '--') continue;
      const key = (code || name).toLowerCase();
      const idx = byKey.get(key);
      if (idx === undefined) {
        byKey.set(key, out.length);
        out.push(item);
      } else if (preferOverwrite) {
        out[idx] = item;
      }
    }
  };

  addList(secondaryList, false);
  addList(primaryList, true);
  return out;
}

const partDetailCache = new Map<string, CachedPartDetailEntry>();
let activeUpstreamDetails = 0;
const upstreamDetailWaiters: Array<() => void> = [];

export function clearPartDetailCache(): void {
  partDetailCache.clear();
}
/* Lightweight LRU cache of the last search_parts results, used by the parts
 * memory ingestion to backfill brand / library_type / params without re-querying. */
const PART_META_CACHE_MAX = 500;
const partMetaCache = new Map<string, PartSearchResult>();
function rememberPartMeta(results: PartSearchResult[]): void {
  for (const item of results) {
    const key = normalizeLcscId(String(item?.lcsc_id ?? ''));
    if (!key) continue;
    partMetaCache.delete(key);
    partMetaCache.set(key, item);
    while (partMetaCache.size > PART_META_CACHE_MAX) {
      const oldest = partMetaCache.keys().next().value;
      if (oldest === undefined) break;
      partMetaCache.delete(oldest);
    }
  }
}
export function getCachedPartMeta(lcscId: string): PartSearchResult | undefined {
  const key = normalizeLcscId(String(lcscId ?? ''));
  const hit = partMetaCache.get(key);
  if (!hit) return undefined;
  partMetaCache.delete(key);
  partMetaCache.set(key, hit);
  return hit;
}
export function clearPartMetaCache(): void {
  partMetaCache.clear();
}

function getCachedPartDetail(lcscId: string): CachedPartDetailEntry | null {
  const key = normalizeLcscId(lcscId);
  const entry = partDetailCache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.fetchedAt > DETAIL_CACHE_TTL_MS) {
    partDetailCache.delete(key);
    return null;
  }
  // Refresh LRU order
  partDetailCache.delete(key);
  partDetailCache.set(key, entry);
  return entry;
}

function collectPdfUrlsFromDetail(detail: Record<string, unknown> | null): string[] {
  if (!detail) return [];
  const out: string[] = [];
  if (Array.isArray(detail.pdfUrls)) {
    for (const u of detail.pdfUrls) {
      if (typeof u === 'string' && /^https?:\/\//i.test(u.trim())) out.push(u.trim());
    }
  }
  if (typeof detail.pdfUrl === 'string' && /^https?:\/\//i.test(detail.pdfUrl.trim())) {
    out.push(detail.pdfUrl.trim());
  }
  return out;
}

function mergePartDetailRecords(
  primary: Record<string, unknown> | null,
  secondary: Record<string, unknown> | null,
): Record<string, unknown> | null {
  if (!primary) return secondary;
  if (!secondary) return primary;

  const pdfUrls = Array.from(
    new Set([...collectPdfUrlsFromDetail(primary), ...collectPdfUrlsFromDetail(secondary)]),
  );
  const merged: Record<string, unknown> = { ...secondary, ...primary };
  const fillStr = (k: string) => {
    const p = primary[k];
    const s = secondary[k];
    if ((typeof p !== 'string' || !p.trim()) && typeof s === 'string' && s.trim()) {
      merged[k] = s;
    }
  };
  fillStr('productModel');
  fillStr('brandNameEn');
  fillStr('encapStandard');
  fillStr('smtLabel');
  fillStr('officialRemark');
  fillStr('productDescEn');
  fillStr('productIntroEn');
  fillStr('catalogCode');
  fillStr('catalogName');
  if (!primary._officialPart && secondary._officialPart) {
    merged._officialPart = secondary._officialPart;
  }
  if (typeof primary.productId !== 'number' && typeof secondary.productId === 'number') {
    merged.productId = secondary.productId;
  }
  if (typeof primary.stockNumber !== 'number' && typeof secondary.stockNumber === 'number') {
    merged.stockNumber = secondary.stockNumber;
  }
  if (
    (!Array.isArray(primary.productPriceList) || primary.productPriceList.length === 0) &&
    Array.isArray(secondary.productPriceList) &&
    secondary.productPriceList.length > 0
  ) {
    merged.productPriceList = secondary.productPriceList;
  }
  const mergedParams = mergeParamVOLists(primary.paramVOList, secondary.paramVOList);
  if (mergedParams.length > 0) {
    merged.paramVOList = mergedParams;
  }
  merged.pdfUrls = pdfUrls;
  merged.pdfUrl = pdfUrls[0] || '';
  return merged;
}

function upsertPartDetailCache(
  lcscId: string,
  incoming: Record<string, unknown>,
  source: 'wmsc' | 'jlcpcb' | 'official',
): Record<string, unknown> {
  const key = normalizeLcscId(lcscId);
  const existing = getCachedPartDetail(key);
  const merged = existing
    ? source === 'official'
      ? mergePartDetailRecords(incoming, existing.detail)!
      : source === 'wmsc'
        ? mergePartDetailRecords(incoming, existing.detail)!
        : mergePartDetailRecords(existing.detail, incoming)!
    : mergePartDetailRecords(incoming, null)!;

  if (!existing && partDetailCache.size >= DETAIL_CACHE_MAX) {
    const oldest = partDetailCache.keys().next().value;
    if (oldest) partDetailCache.delete(oldest);
  }
  const paramCount = Array.isArray(merged.paramVOList) ? merged.paramVOList.length : 0;
  partDetailCache.set(key, {
    detail: merged,
    hasWmsc: (existing?.hasWmsc ?? false) || source === 'wmsc',
    hasJlcpcb: (existing?.hasJlcpcb ?? false) || source === 'jlcpcb',
    hasOfficial: (existing?.hasOfficial ?? false) || source === 'official',
    paramCount,
    fetchedAt: Date.now(),
  });
  return merged;
}

async function withUpstreamDetailSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (activeUpstreamDetails >= MAX_CONCURRENT_UPSTREAM_DETAILS) {
    await new Promise<void>((resolve) => {
      upstreamDetailWaiters.push(resolve);
    });
  }
  activeUpstreamDetails += 1;
  try {
    return await fn();
  } finally {
    activeUpstreamDetails -= 1;
    const next = upstreamDetailWaiters.shift();
    if (next) next();
  }
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function formatFetchError(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  const cause = (err as Error & { cause?: { code?: string; message?: string } }).cause;
  const causeCode = cause && typeof cause.code === 'string' && cause.code ? cause.code : '';
  if (err.name === 'TimeoutError' || /timeout/i.test(err.message)) {
    return causeCode ? `timeout (${causeCode})` : 'timeout';
  }
  if (causeCode) return `${err.message} (${causeCode})`;
  return err.message;
}

function isRetryableNetworkError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const cause = (err as Error & { cause?: { code?: string; message?: string } }).cause;
  const combined = `${err.name} ${err.message} ${cause?.code ?? ''} ${cause?.message ?? ''}`;
  return /TimeoutError|AbortError|timeout|ECONNRESET|ETIMEDOUT|EPIPE|EAI_AGAIN|ENOTFOUND|UND_ERR_|fetch failed|socket disconnected|TLS|network/i.test(
    combined,
  );
}

function isRetryableHttpStatus(status: number): boolean {
  return status === 408 || status === 429 || status === 500 || status === 502 || status === 503 || status === 504;
}

async function fetchDetailEndpointWithRetry(
  url: string,
  parse: (json: unknown) => Record<string, unknown> | null,
  opts: { maxAttempts: number; timeoutMs: number; label: string },
): Promise<{ detail: Record<string, unknown> | null; error?: string }> {
  let lastError = '';
  for (let attempt = 0; attempt < opts.maxAttempts; attempt++) {
    try {
      const outcome = await withUpstreamDetailSlot(async () => {
        const res = await fetch(url, {
          signal: AbortSignal.timeout(opts.timeoutMs),
          headers: {
            'User-Agent': BROWSER_UA,
            Accept: 'application/json,text/plain,*/*',
          },
        });
        if (!res.ok) {
          return {
            detail: null as Record<string, unknown> | null,
            error: `${opts.label} HTTP ${res.status}`,
            retryable: isRetryableHttpStatus(res.status),
          };
        }
        const json = await res.json();
        const parsed = parse(json);
        if (!parsed) {
          return {
            detail: null as Record<string, unknown> | null,
            error: `${opts.label} 无该料号详情`,
            retryable: false,
          };
        }
        return { detail: parsed, error: undefined, retryable: false };
      });
      if (outcome.detail) return { detail: outcome.detail };
      lastError = outcome.error || `${opts.label} 空响应`;
      if (!outcome.retryable) break;
    } catch (err) {
      lastError = `${opts.label} ${formatFetchError(err)}`;
      if (!isRetryableNetworkError(err)) break;
    }
    if (attempt + 1 < opts.maxAttempts) {
      await sleepMs(250 * (attempt + 1));
    }
  }
  return { detail: null, error: lastError || `${opts.label} 请求失败` };
}

async function fetchJlcpcbDetailWithDiag(
  lcscId: string,
  maxAttempts = 2,
): Promise<{ detail: Record<string, unknown> | null; error?: string }> {
  const res = await fetchDetailEndpointWithRetry(
    `https://cart.jlcpcb.com/shoppingCart/smtGood/getComponentDetail?componentCode=${encodeURIComponent(lcscId)}`,
    (raw) => {
      const json = raw as { data?: Record<string, unknown> | null };
      if (!json?.data || typeof json.data !== 'object') return null;
      return normalizeJlcpcbDetail(json.data);
    },
    { maxAttempts, timeoutMs: 6000, label: 'JLCPCB详情' },
  );
  if (res.detail) {
    return { detail: upsertPartDetailCache(lcscId, res.detail, 'jlcpcb') };
  }
  return res;
}

async function fetchWmscLcscDetailWithDiag(
  lcscId: string,
  maxAttempts = 2,
): Promise<{ detail: Record<string, unknown> | null; error?: string }> {
  const res = await fetchDetailEndpointWithRetry(
    `https://wmsc.lcsc.com/ftps/wm/product/detail?productCode=${encodeURIComponent(lcscId)}`,
    (raw) => {
      const json = raw as { result?: Record<string, unknown> | null };
      if (!json?.result || typeof json.result !== 'object') return null;
      return { ...json.result, _detailSource: 'wmsc' };
    },
    { maxAttempts, timeoutMs: 6000, label: 'LCSC详情' },
  );
  if (res.detail) {
    return { detail: upsertPartDetailCache(lcscId, res.detail, 'wmsc') };
  }
  return res;
}

async function fetchLcscDetail(lcscId: string): Promise<Record<string, unknown> | null> {
  const key = normalizeLcscId(lcscId);
  const cached = getCachedPartDetail(key);
  if (cached && (cached.hasOfficial || cached.paramCount >= 10)) {
    return cached.detail;
  }

  // ① wmsc 一次同时拿 itemId + 实时库存 + 阶梯价 + smtLabel（不与 official 重复打 wmsc）
  const wmsc = cached?.hasWmsc ? { detail: cached.detail } : await fetchWmscLcscDetailWithDiag(key, 2);
  let merged = wmsc.detail ?? cached?.detail ?? null;

  let itemId =
    merged && typeof merged.productId === 'number' && merged.productId > 0
      ? merged.productId
      : Number(merged?.productId ?? 0);
  if (!Number.isFinite(itemId) || itemId <= 0) {
    try {
      itemId = getLcscCatalogStore().getCachedItemId(key) ?? 0;
    } catch {
      itemId = 0;
    }
  }

  // ② 优先走 item.szlcsc.com 官方 SSR 补全 12~15 项全量电参 + 封装 + 人话简介 + 商品特性
  let needJlcpcbFallback = !merged;
  if (itemId > 0) {
    const officialRes = await withUpstreamDetailSlot(() =>
      fetchOfficialPartWithDiag(key, { itemId, timeoutMs: 7000, maxAttempts: 2 }),
    );
    if (officialRes.part) {
      merged = upsertPartDetailCache(key, officialPartToDetailRecord(officialRes.part), 'official');
      try {
        const tier = resolveLibraryTier(undefined, undefined, merged.smtLabel);
        const firstPrice = Array.isArray(merged.productPriceList)
          ? Number(
              (merged.productPriceList[0] as Record<string, unknown> | undefined)?.productPrice ??
                (merged.productPriceList[0] as Record<string, unknown> | undefined)?.usdPrice ??
                0,
            )
          : 0;
        getLcscCatalogStore().upsertOfficialPart(officialRes.part, {
          library_type: tier,
          unit_price: Number.isFinite(firstPrice) && firstPrice > 0 ? firstPrice : undefined,
          package: typeof merged.encapStandard === 'string' ? merged.encapStandard : undefined,
          source: 'official_ssr',
        });
      } catch {
        // 本地库写失败不阻断搜索返回
      }
      needJlcpcbFallback = false;
    } else if (officialRes.wafBlocked) {
      needJlcpcbFallback = true;
    }
  }

  if (needJlcpcbFallback || (merged && (!Array.isArray(merged.paramVOList) || merged.paramVOList.length === 0))) {
    const jlc = await fetchJlcpcbDetailWithDiag(key, 2);
    if (jlc.detail) {
      merged = getCachedPartDetail(key)?.detail ?? mergePartDetailRecords(merged, jlc.detail);
    }
  }

  return merged;
}

function extractParams(detail: Record<string, unknown>, maxParams: number): Record<string, string> {
  const params: Record<string, string> = {};
  const list = Array.isArray(detail.paramVOList)
    ? (detail.paramVOList as Array<Record<string, unknown>>)
    : [];
  let count = 0;
  for (const item of list) {
    if (count >= maxParams) break;
    const name =
      (typeof item.paramName === 'string' && item.paramName.trim()) ||
      (typeof item.paramNameEn === 'string' && item.paramNameEn.trim()) ||
      '';
    const val =
      (typeof item.paramValue === 'string' && item.paramValue.trim()) ||
      (typeof item.paramValueEn === 'string' && item.paramValueEn.trim()) ||
      '';
    if (!name || !val || val === '-' || val === '--') continue;
    if (NOISE_PARAM_RE.test(name)) continue;
    params[name] = val;
    count += 1;
  }
  return params;
}

function extractPrices(detail: Record<string, unknown>, compact: boolean): Record<string, string> {
  const prices: Record<string, string> = {};
  const list = Array.isArray(detail.productPriceList)
    ? (detail.productPriceList as Array<Record<string, unknown>>)
    : [];
  const take = compact ? 2 : 3;
  for (const pr of list.slice(0, take)) {
    const ladder = pr.ladder ?? pr.startPurchasedNumber;
    const price = pr.productPrice ?? pr.usdPrice;
    const sym = typeof pr.currencySymbol === 'string' ? pr.currencySymbol : '$';
    if (ladder != null && price != null) {
      prices[`${ladder}+`] = `${sym}${price}`;
    }
  }
  return prices;
}

function isPseudoCustomerLcscId(id: string): boolean {
  return /^C99\d{7,}$/i.test(id) || id.length > 10;
}

function extractEdaLcscCode(item: Record<string, unknown>): string {
  const other =
    item.otherProperty && typeof item.otherProperty === 'object'
      ? (item.otherProperty as Record<string, unknown>)
      : null;
  const candidates = [
    item.supplierId,
    item.lcscId,
    other?.['Supplier Part'],
    other?.['LCSC Part'],
    other?.['SupplierPart'],
  ];
  for (const c of candidates) {
    if (typeof c === 'string' && LCSC_ID_RE.test(c.trim())) {
      const norm = normalizeLcscId(c);
      if (!isPseudoCustomerLcscId(norm)) return norm;
    }
  }
  return '';
}

function extractEdaPartClass(item: Record<string, unknown>): {
  isBasic?: boolean;
  isPreferred?: boolean;
} {
  const other =
    item.otherProperty && typeof item.otherProperty === 'object'
      ? (item.otherProperty as Record<string, unknown>)
      : null;
  const cls = typeof other?.['JLCPCB Part Class'] === 'string' ? other['JLCPCB Part Class'].toLowerCase() : '';
  if (!cls) return {};
  if (cls.includes('basic') || cls.includes('基础')) return { isBasic: true, isPreferred: false };
  if (cls.includes('prefer') || cls.includes('优选')) return { isBasic: false, isPreferred: true };
  if (cls.includes('extend') || cls.includes('扩展')) return { isBasic: false, isPreferred: false };
  return {};
}

function extractEdaFootprintInfo(item: Record<string, unknown>): {
  hasFootprint: boolean;
  footprintName?: string;
} {
  const fpObj =
    item.footprint && typeof item.footprint === 'object'
      ? (item.footprint as Record<string, unknown>)
      : null;
  const other =
    item.otherProperty && typeof item.otherProperty === 'object'
      ? (item.otherProperty as Record<string, unknown>)
      : null;
  const footprintUuid =
    (typeof item.footprintUuid === 'string' && item.footprintUuid.trim()) ||
    (typeof fpObj?.uuid === 'string' && fpObj.uuid.trim()) ||
    (typeof item.footprint === 'string' && item.footprint.trim()) ||
    (typeof other?.['Footprint'] === 'string' && other['Footprint'].trim()) ||
    '';
  const footprintName =
    (typeof item.footprintName === 'string' && item.footprintName.trim()) ||
    (typeof fpObj?.name === 'string' && fpObj.name.trim()) ||
    (typeof other?.['Supplier Footprint'] === 'string' && other['Supplier Footprint'].trim()) ||
    undefined;
  const hasExplicitField =
    'footprintUuid' in item ||
    'footprint' in item ||
    'footprintName' in item ||
    Boolean(other && ('Footprint' in other || 'Supplier Footprint' in other));
  const hasFootprint = hasExplicitField
    ? Boolean(footprintUuid || footprintName)
    : Boolean(typeof item.uuid === 'string' && item.uuid.trim());
  return { hasFootprint, footprintName };
}

function extractCompactSummary(
  detail: Record<string, unknown> | null,
  seedDesc?: string,
): string | undefined {
  // 优先人话描述（官方 remark / productDescEn / seedDesc），不再被永不为空的参数值串 productIntroEn 抢占
  const intro =
    (detail && typeof detail.officialRemark === 'string' && detail.officialRemark.trim()) ||
    (detail && typeof detail.productDescEn === 'string' && detail.productDescEn.trim()) ||
    seedDesc?.trim() ||
    (detail && typeof detail.productIntroEn === 'string' && detail.productIntroEn.trim()) ||
    '';
  if (!intro) return undefined;
  return intro.length > 220 ? `${intro.slice(0, 217)}...` : intro;
}

function extractEdaSymbolUuid(item: Record<string, unknown>): string | undefined {
  const symObj =
    item.symbol && typeof item.symbol === 'object'
      ? (item.symbol as Record<string, unknown>)
      : null;
  const other =
    item.otherProperty && typeof item.otherProperty === 'object'
      ? (item.otherProperty as Record<string, unknown>)
      : null;
  const uuid =
    (typeof item.symbolUuid === 'string' && item.symbolUuid.trim()) ||
    (typeof symObj?.uuid === 'string' && symObj.uuid.trim()) ||
    (typeof other?.['Symbol'] === 'string' && other['Symbol'].trim()) ||
    '';
  return uuid || undefined;
}

async function tryInspectEdaSymbolPins(
  bridge: EdaBridge,
  symbolUuid: string,
  libraryUuid?: string,
): Promise<string[] | undefined> {
  try {
    const geom = await getSymbolGeometry(bridge, symbolUuid, libraryUuid);
    if (!geom) return undefined;
    const formatted = formatCompactPinLabels(geom);
    return formatted.length > 0 ? formatted : undefined;
  } catch {
    return undefined;
  }
}

interface CandidateSeed {
  lcscId: string;
  itemId?: number;
  mpn?: string;
  package?: string;
  stock?: number;
  isBasic?: boolean;
  isPreferred?: boolean;
  description?: string;
  edaDeviceUuid?: string;
  edaSymbolUuid?: string;
  edaLibraryUuid?: string;
  edaFootprintName?: string;
  hasEdaFootprint?: boolean;
  proLcedaDetail?: Record<string, unknown>;
}

const PRO_LCEDA_META_ATTR_KEYS = new Set([
  'LCSC Part Name',
  'Supplier Part',
  'Manufacturer',
  'Manufacturer Part',
  'Supplier Footprint',
  'JLCPCB Part Class',
  'Datasheet',
  'Supplier',
  'Add into BOM',
  'Convert to PCB',
  'Symbol',
  'Designator',
  'Footprint',
  '3D Model',
  '3D Model Title',
  '3D Model Transform',
  'Name',
  'Description',
  'SymbolName',
  'FootprintName',
  'Symbols',
  'Footprints',
  'Package',
]);

function parseProLcedaProduct(p: Record<string, unknown>): {
  code: string;
  itemId?: number;
  mpn?: string;
  brand?: string;
  pkg?: string;
  stock?: number;
  isBasic?: boolean;
  isPreferred?: boolean;
  description?: string;
  edaDeviceUuid?: string;
  edaSymbolUuid?: string;
  edaFootprintName?: string;
  hasEdaFootprint?: boolean;
  detailRecord: Record<string, unknown>;
} | null {
  const rawCode = typeof p.code === 'string' ? p.code.trim() : typeof p.number === 'string' ? p.number.trim() : '';
  if (!rawCode || !LCSC_ID_RE.test(rawCode)) return null;
  const code = normalizeLcscId(rawCode);
  if (isPseudoCustomerLcscId(code)) return null;

  const itemIdRaw = Number(p.id ?? 0);
  const itemId = Number.isFinite(itemIdRaw) && itemIdRaw > 0 ? itemIdRaw : undefined;
  const mpn = (typeof p.model === 'string' && p.model.trim()) || undefined;
  const brand = (typeof p.brandName === 'string' && p.brandName.trim()) || '';
  const pkg = (typeof p.standard === 'string' && p.standard.trim()) || undefined;
  const stockNum = Number(p.stockNumber);
  const stock = Number.isFinite(stockNum) ? stockNum : undefined;

  const devInfo =
    p.device_info && typeof p.device_info === 'object'
      ? (p.device_info as Record<string, unknown>)
      : null;
  const attrs =
    devInfo?.attributes && typeof devInfo.attributes === 'object'
      ? (devInfo.attributes as Record<string, unknown>)
      : null;
  const partClassRaw = String(
    p['JLCPCB Part Class'] ?? attrs?.['JLCPCB Part Class'] ?? '',
  ).toLowerCase();
  const isBasic = partClassRaw
    ? partClassRaw.includes('basic') || partClassRaw.includes('基础')
    : undefined;
  const isPreferred = partClassRaw
    ? !isBasic && (partClassRaw.includes('prefer') || partClassRaw.includes('优选'))
    : undefined;

  const edaDeviceUuid =
    (typeof devInfo?.uuid === 'string' && devInfo.uuid.trim()) ||
    (typeof p.hasDevice === 'string' && p.hasDevice.trim().length >= 16 ? p.hasDevice.trim() : undefined);
  const symInfo =
    devInfo?.symbol_info && typeof devInfo.symbol_info === 'object'
      ? (devInfo.symbol_info as Record<string, unknown>)
      : null;
  const edaSymbolUuid =
    (typeof symInfo?.uuid === 'string' && symInfo.uuid.trim()) ||
    (typeof attrs?.['Symbol'] === 'string' && attrs['Symbol'].trim()) ||
    undefined;
  const fpInfo =
    devInfo?.footprint_info && typeof devInfo.footprint_info === 'object'
      ? (devInfo.footprint_info as Record<string, unknown>)
      : null;
  const edaFootprintName =
    (typeof fpInfo?.display_title === 'string' && fpInfo.display_title.trim()) ||
    (typeof attrs?.['Supplier Footprint'] === 'string' && attrs['Supplier Footprint'].trim()) ||
    pkg;
  const hasEdaFootprint = Boolean(edaDeviceUuid && (fpInfo || attrs?.['Footprint']));

  const paramVOList: Array<Record<string, string>> = [];
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (PRO_LCEDA_META_ATTR_KEYS.has(k)) continue;
      const val = typeof v === 'string' ? v.trim() : typeof v === 'number' ? String(v) : '';
      if (!val || val === '-' || val === '--') continue;
      paramVOList.push({
        paramCode: k,
        paramName: k,
        paramNameEn: k,
        paramValue: val,
        paramValueEn: val,
      });
    }
  }

  const rawPriceList = Array.isArray(p.priceList) ? (p.priceList as Array<Record<string, unknown>>) : [];
  const productPriceList = rawPriceList
    .filter((row) => row && typeof row === 'object' && Number(row.price) > 0)
    .map((row) => ({
      ladder: Number(row.startNumber ?? 1),
      productPrice: Number(row.price),
      currencySymbol: '¥',
    }));

  const rawPdf = typeof p.pdfFileUrl === 'string' ? p.pdfFileUrl.trim() : '';
  const pdfUrls: string[] = [];
  if (rawPdf) {
    pdfUrls.push(
      /^https?:\/\//i.test(rawPdf)
        ? rawPdf
        : `https://atta.szlcsc.com${rawPdf.startsWith('/') ? '' : '/'}${rawPdf}`,
    );
  }
  const attrDs = typeof attrs?.['Datasheet'] === 'string' ? attrs['Datasheet'].trim() : '';
  if (attrDs && /^https?:\/\//i.test(attrDs) && !pdfUrls.includes(attrDs)) {
    pdfUrls.push(attrDs);
  }

  const description =
    (typeof p.desc === 'string' && p.desc.trim()) ||
    (typeof devInfo?.description === 'string' && devInfo.description.trim()) ||
    (typeof p.name === 'string' && p.name.trim()) ||
    undefined;

  const detailRecord: Record<string, unknown> = {
    productCode: code,
    ...(itemId ? { productId: itemId } : {}),
    productModel: mpn || code,
    productName: (typeof p.name === 'string' && p.name.trim()) || mpn || code,
    brandNameEn: brand,
    encapStandard: pkg || edaFootprintName || '',
    ...(stock !== undefined ? { stockNumber: stock } : {}),
    ...(productPriceList.length > 0 ? { productPriceList } : {}),
    ...(typeof p.catalogName === 'string' && p.catalogName.trim() ? { catalogName: p.catalogName.trim() } : {}),
    ...(description ? { officialRemark: description, productDescEn: description } : {}),
    ...(partClassRaw ? { smtLabel: String(p['JLCPCB Part Class'] ?? attrs?.['JLCPCB Part Class'] ?? '') } : {}),
    ...(pdfUrls.length > 0 ? { pdfUrl: pdfUrls[0], pdfUrls } : {}),
    paramVOList,
    _detailSource: 'pro_lceda',
  };

  return {
    code,
    itemId,
    mpn,
    brand,
    pkg,
    stock,
    isBasic,
    isPreferred,
    description,
    edaDeviceUuid,
    edaSymbolUuid,
    edaFootprintName,
    hasEdaFootprint,
    detailRecord,
  };
}

export async function searchParts(
  bridge: EdaBridge,
  input: string | SearchPartsOptions,
  legacyLimit = 6,
): Promise<SearchPartsResponse> {
  const opts: SearchPartsOptions =
    typeof input === 'string' ? { query: input, limit: legacyLimit } : input;

  const rawIds = Array.isArray(opts.lcsc_ids)
    ? opts.lcsc_ids
      .map((id) => normalizeLcscId(String(id ?? '')))
      .filter((id) => LCSC_ID_RE.test(id))
    : [];
  const uniqueBatchIds = Array.from(new Set(rawIds)).slice(0, 20);
  const isBatchMode = uniqueBatchIds.length > 0;

  const trimmedQuery = (opts.query ?? '').trim();
  const cappedLimit = isBatchMode
    ? uniqueBatchIds.length
    : Math.min(Math.max(1, opts.limit ?? 6), 12);
  const pkgFilter = opts.package?.trim().toLowerCase() || '';
  const basicOnly = Boolean(opts.basic_only);
  const inStockOnly = Boolean(opts.in_stock_only);
  const edaConnected = bridge.getContext().connected;
  const includeRadar = opts.include_radar !== undefined ? Boolean(opts.include_radar) : !isBatchMode;
  const radarLimit = Math.max(1, Math.min(30, Number(opts.radar_limit ?? 6)));

  if (!isBatchMode && !trimmedQuery) {
    return {
      ok: true,
      mode: 'search',
      query: trimmedQuery,
      edaConnected,
      total_found: 0,
      results: [],
    };
  }

  const candidateMap = new Map<string, CandidateSeed>();
  const siblingWriteThroughIds: Array<{ lcscId: string; library_type?: string; package?: string }> = [];

  const deriveSiblingQuery = (q: string): string | null => {
    const clean = stripPackagingSuffix(q);
    if (!clean || /\s/.test(clean) || LCSC_ID_RE.test(clean)) return null;
    // 带连字符的功率/射频系列（如 1210POC-223MRC → 1210POC、XAL4020-472 → XAL4020）
    const hyphen = /^([A-Z0-9]{4,12})-[A-Z0-9]{2,}/.exec(clean);
    if (hyphen && /[A-Z]/.test(hyphen[1]) && /\d/.test(hyphen[1])) return hyphen[1];
    const logic = /^(?:SN)?(74[A-Z0-9]{1,5}?)\d{3,4}/.exec(clean);
    if (logic) return logic[1];
    const mcu = /^([A-Z]{2,4}32[A-Z])\d{3}/.exec(clean);
    if (mcu) return mcu[1];
    const std = /^([A-Z]{1,4})(\d{4,5})/.exec(clean);
    if (std) return `${std[1]}${std[2].slice(0, 2)}`;
    return null;
  };

  const ingestBatchDeviceItem = (
    item: Record<string, unknown>,
    targetMap: Map<string, CandidateSeed> | null,
  ) => {
    const attrs =
      item.attributes && typeof item.attributes === 'object'
        ? (item.attributes as Record<string, unknown>)
        : null;
    const syntheticItem: Record<string, unknown> = {
      ...item,
      otherProperty: attrs ?? item.otherProperty,
    };
    const code = extractEdaLcscCode(syntheticItem);
    if (!code) return;
    const fpInfo = extractEdaFootprintInfo(syntheticItem);
    const clsInfo = extractEdaPartClass(syntheticItem);
    const pkgVal =
      (typeof attrs?.['Package'] === 'string' && attrs['Package'].trim()) ||
      (typeof attrs?.['Supplier Footprint'] === 'string' && attrs['Supplier Footprint'].trim()) ||
      fpInfo.footprintName;
    if (!targetMap) {
      siblingWriteThroughIds.push({
        lcscId: code,
        library_type: resolveLibraryTier(clsInfo.isBasic, clsInfo.isPreferred),
        package: pkgVal,
      });
      return;
    }
    if (!targetMap.has(code)) {
      targetMap.set(code, {
        lcscId: code,
        mpn:
          (typeof attrs?.['Manufacturer Part'] === 'string' && attrs['Manufacturer Part'].trim()) ||
          (typeof item.displayTitle === 'string' && item.displayTitle.trim()) ||
          (typeof item.title === 'string' && item.title.trim()) ||
          undefined,
        package: pkgVal,
        isBasic: clsInfo.isBasic,
        isPreferred: clsInfo.isPreferred,
        description: typeof item.description === 'string' ? item.description : undefined,
        edaDeviceUuid: typeof item.uuid === 'string' ? item.uuid : undefined,
        edaSymbolUuid: extractEdaSymbolUuid(syntheticItem),
        edaLibraryUuid: LCSC_SYSTEM_LIBRARY_UUID,
        edaFootprintName: fpInfo.footprintName,
        hasEdaFootprint: Boolean(item.footprint) || fpInfo.hasFootprint,
      });
    }
  };

  if (isBatchMode) {
    for (const code of uniqueBatchIds) {
      candidateMap.set(code, { lcscId: code });
    }
  } else if (LCSC_ID_RE.test(trimmedQuery)) {
    const code = normalizeLcscId(trimmedQuery);
    candidateMap.set(code, { lcscId: code });
  } else {
    // When filters (package / basic_only) are set, over-fetch candidates so filtering leaves enough hits
    const jlcFetchLimit = basicOnly
      ? 60
      : Math.min(30, Math.max(cappedLimit * (pkgFilter || inStockOnly ? 3 : 2), 12));
    const edaFetchLimit = Math.min(24, Math.max(cappedLimit * 2, 12));
    const searchQueryWithPkg =
      pkgFilter && !trimmedQuery.toLowerCase().includes(pkgFilter)
        ? `${trimmedQuery} ${opts.package?.trim()}`
        : trimmedQuery;
    const batchMainWd = basicOnly && !/\bbasic\b|基础/i.test(searchQueryWithPkg)
      ? `${searchQueryWithPkg} basic`
      : searchQueryWithPkg;
    const siblingWd = includeRadar ? deriveSiblingQuery(trimmedQuery) : null;

    // 优先尝试 JLCEDA Pro v4.1.103+ 的 lib_Device.batchSearchDevices（一次 RPC 同时查主词 + 一跳兄弟前缀），
    // 仅在接口不可用（旧版/全离线抛错）时降级 lib_Device.search；若因追加 basic 后零命中，改用去 basic 的主词复查一次 batchSearchDevices。
    const edaDiscoveryPromise = (async () => {
      if (!edaConnected) return { mode: 'none' as const, data: null as unknown };
      const mainLimit = Math.min(10, Math.max(cappedLimit, 6));
      const batchQueries: Array<{ wd: string; limit: number; offset?: number }> = [
        { wd: batchMainWd, limit: mainLimit },
      ];
      if (siblingWd && siblingWd.toLowerCase() !== trimmedQuery.toLowerCase()) {
        batchQueries.push({ wd: siblingWd, limit: 8 });
      }
      let batchSupported = false;
      try {
        const groups = await bridge.callEda(
          'lib_Device.batchSearchDevices',
          [{ uid: 'lcsc', queries: batchQueries }],
          7000,
        );
        if (Array.isArray(groups)) {
          batchSupported = true;
          if (groups.length > 0) {
            return { mode: 'batch' as const, data: groups };
          }
          if (batchMainWd !== searchQueryWithPkg) {
            const retryGroups = await bridge.callEda(
              'lib_Device.batchSearchDevices',
              [{ uid: 'lcsc', queries: [{ wd: searchQueryWithPkg, limit: mainLimit }] }],
              7000,
            );
            if (Array.isArray(retryGroups) && retryGroups.length > 0) {
              return { mode: 'batch' as const, data: retryGroups };
            }
          }
          return { mode: 'batch' as const, data: [] };
        }
      } catch {
        // 旧版客户端或全离线模式回退 lib_Device.search
      }
      if (batchSupported) {
        return { mode: 'batch' as const, data: [] };
      }
      try {
        const legacy = await bridge.callEda(
          'lib_Device.search',
          [searchQueryWithPkg, undefined, undefined, undefined, edaFetchLimit, 1],
          7000,
        );
        return { mode: 'legacy' as const, data: legacy };
      } catch {
        return { mode: 'none' as const, data: null };
      }
    })();

    // 官方国内主站搜索（pro.lceda.cn）：15s 超时 + 1 次重试，支持中文/冷门料/实时库存/阶梯价/UUID/电参
    const proLcedaFetchLimit = Math.min(30, Math.max(jlcFetchLimit, 16));
    const proLcedaUrl = `https://pro.lceda.cn/api/eda/product/search?keyword=${encodeURIComponent(searchQueryWithPkg)}&pageSize=${proLcedaFetchLimit}&currPage=1`;
    const proLcedaPromise = (async () => {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          const r = await fetch(proLcedaUrl, {
            headers: {
              'User-Agent': BROWSER_UA,
              Referer: 'https://pro.lceda.cn/',
              Accept: 'application/json,text/plain,*/*',
            },
            signal: AbortSignal.timeout(15000),
          });
          if (r.ok) return await r.json();
        } catch {
          // retry once on transient timeout/TLS cold start
        }
        if (attempt === 0) await new Promise((resolve) => setTimeout(resolve, 300));
      }
      return null;
    })();

    const [edaRes, proLcedaRes] = await Promise.allSettled([
      edaDiscoveryPromise,
      proLcedaPromise,
    ]);

    if (edaRes.status === 'fulfilled' && edaRes.value.mode === 'batch' && Array.isArray(edaRes.value.data)) {
      const groups = edaRes.value.data as Array<{ wd?: string; devices?: Array<Record<string, unknown>> }>;
      for (const grp of groups) {
        const isMain = grp.wd === batchMainWd || (!siblingWd || grp.wd !== siblingWd);
        const devices = Array.isArray(grp.devices) ? grp.devices : [];
        for (const dev of devices) {
          ingestBatchDeviceItem(dev, isMain ? candidateMap : null);
        }
      }
    } else if (
      edaRes.status === 'fulfilled' &&
      edaRes.value.mode === 'legacy' &&
      Array.isArray(edaRes.value.data)
    ) {
      for (const item of (edaRes.value.data as Array<Record<string, unknown>>).slice(0, edaFetchLimit)) {
        const code = extractEdaLcscCode(item);
        if (!code) continue;
        const uuid = typeof item.uuid === 'string' ? item.uuid : undefined;
        const libraryUuid = typeof item.libraryUuid === 'string' ? item.libraryUuid : undefined;
        const fpInfo = extractEdaFootprintInfo(item);
        const clsInfo = extractEdaPartClass(item);
        if (!candidateMap.has(code)) {
          candidateMap.set(code, {
            lcscId: code,
            mpn:
              (typeof item.manufacturerId === 'string' && item.manufacturerId) ||
              (typeof item.name === 'string' && item.name) ||
              undefined,
            package: fpInfo.footprintName,
            isBasic: clsInfo.isBasic,
            isPreferred: clsInfo.isPreferred,
            description: typeof item.description === 'string' ? item.description : undefined,
            edaDeviceUuid: uuid,
            edaSymbolUuid: extractEdaSymbolUuid(item),
            edaLibraryUuid: libraryUuid,
            edaFootprintName: fpInfo.footprintName,
            hasEdaFootprint: fpInfo.hasFootprint,
          });
        }
      }
    }

    if (proLcedaRes.status === 'fulfilled' && proLcedaRes.value && typeof proLcedaRes.value === 'object') {
      const rawList =
        (proLcedaRes.value as { result?: { productList?: Array<Record<string, unknown>> } })?.result
          ?.productList ?? [];
      for (const rawItem of rawList) {
        const parsed = parseProLcedaProduct(rawItem);
        if (!parsed) continue;
        const existing = candidateMap.get(parsed.code);
        if (existing) {
          if (parsed.itemId && !existing.itemId) existing.itemId = parsed.itemId;
          if (parsed.stock !== undefined && existing.stock == null) existing.stock = parsed.stock;
          if (parsed.mpn && !existing.mpn) existing.mpn = parsed.mpn;
          if (parsed.pkg && !existing.package) existing.package = parsed.pkg;
          if (parsed.isBasic !== undefined && existing.isBasic === undefined) existing.isBasic = parsed.isBasic;
          if (parsed.isPreferred !== undefined && existing.isPreferred === undefined) existing.isPreferred = parsed.isPreferred;
          if (parsed.description && !existing.description) existing.description = parsed.description;
          if (parsed.edaDeviceUuid && !existing.edaDeviceUuid) existing.edaDeviceUuid = parsed.edaDeviceUuid;
          if (parsed.edaSymbolUuid && !existing.edaSymbolUuid) existing.edaSymbolUuid = parsed.edaSymbolUuid;
          if (parsed.edaDeviceUuid && !existing.edaLibraryUuid) existing.edaLibraryUuid = LCSC_SYSTEM_LIBRARY_UUID;
          if (parsed.edaFootprintName && !existing.edaFootprintName) existing.edaFootprintName = parsed.edaFootprintName;
          if (parsed.hasEdaFootprint && !existing.hasEdaFootprint) existing.hasEdaFootprint = parsed.hasEdaFootprint;
          if (!existing.proLcedaDetail) existing.proLcedaDetail = parsed.detailRecord;
        } else {
          candidateMap.set(parsed.code, {
            lcscId: parsed.code,
            itemId: parsed.itemId,
            mpn: parsed.mpn,
            package: parsed.pkg,
            stock: parsed.stock,
            isBasic: parsed.isBasic,
            isPreferred: parsed.isPreferred,
            description: parsed.description,
            edaDeviceUuid: parsed.edaDeviceUuid,
            edaSymbolUuid: parsed.edaSymbolUuid,
            ...(parsed.edaDeviceUuid ? { edaLibraryUuid: LCSC_SYSTEM_LIBRARY_UUID } : {}),
            edaFootprintName: parsed.edaFootprintName,
            hasEdaFootprint: parsed.hasEdaFootprint,
            proLcedaDetail: parsed.detailRecord,
          });
        }
      }
    }

    // 本地 8,700+ 官方参数库零延迟补召回（断网/中文参数/经典料兜底）
    try {
      const localCatalog = getLcscCatalogStore();
      const localHits = localCatalog.queryCatalog({
        query: trimmedQuery,
        package: opts.package,
        basic_only: basicOnly,
        in_stock_only: inStockOnly,
        limit: Math.min(8, Math.max(cappedLimit, 6)),
      });
      for (const lp of localHits.results) {
        if (!candidateMap.has(lp.lcsc_id)) {
          candidateMap.set(lp.lcsc_id, {
            lcscId: lp.lcsc_id,
            itemId: lp.item_id ?? undefined,
            mpn: lp.model || undefined,
            package: lp.package || undefined,
            stock: lp.stock,
            isBasic: lp.library_type === 'basic',
            isPreferred: lp.library_type === 'preferred',
            description: lp.description || undefined,
          });
        }
      }
    } catch {
      // 本地库未就绪时不阻断主召回
    }
  }

  let seeds = Array.from(candidateMap.values());
  if (!isBatchMode) {
    // Pre-filter on jlcsearch hints before calling LCSC detail to keep latency & payload tight
    if (pkgFilter) {
      const pkgMatched = seeds.filter(
        (s) => !s.package || s.package.toLowerCase().includes(pkgFilter),
      );
      if (pkgMatched.length > 0) seeds = pkgMatched;
    }
    if (basicOnly) {
      const basicMatched = seeds.filter((s) => s.isBasic === true || s.isPreferred === true);
      if (basicMatched.length > 0) seeds = basicMatched;
    }
    // Cap LCSC detail calls to at most cappedLimit + 6 (max 18) for speed
    seeds = seeds.slice(0, Math.min(18, Math.max(cappedLimit + 4, cappedLimit)));
  }

  if (seeds.length === 0) {
    return {
      ok: true,
      mode: isBatchMode ? 'batch' : 'search',
      ...(trimmedQuery ? { query: trimmedQuery } : {}),
      edaConnected,
      total_found: 0,
      results: [],
    };
  }

  const compactMode = isBatchMode && seeds.length > 3;
  // 实测平均 9.5 条参数、峰值 16 条，不再 4/8 人为截断核心电参（PSRR/压差/噪声）
  const maxParams = compactMode ? 10 : 16;
  const shouldInspectPins =
    edaConnected &&
    opts.inspect_eda_lib !== false &&
    (Boolean(opts.inspect_eda_lib) ||
      (!isBatchMode && LCSC_ID_RE.test(trimmedQuery)) ||
      (isBatchMode && seeds.length <= 6));

  // Verify real EDA library device & footprint + batch-inspect symbol pins in parallel with LCSC detail enrichment
  let edaBatchLookupFailed = false;
  const edaEnrichPromise = (async (): Promise<Map<string, string[]>> => {
    const pinMap = new Map<string, string[]>();
    if (!edaConnected) return pinMap;

    const missingEda = seeds.filter((s) => !s.edaDeviceUuid).map((s) => s.lcscId);
    if (missingEda.length > 0) {
      try {
        const found = await bridge.callEda('lib_Device.getByLcscIds', [missingEda], 10000);
        if (Array.isArray(found)) {
          for (const item of found as Array<Record<string, unknown>>) {
            const code = extractEdaLcscCode(item);
            if (!code) continue;
            const seed = candidateMap.get(code);
            if (seed && typeof item.uuid === 'string') {
              const fpInfo = extractEdaFootprintInfo(item);
              const clsInfo = extractEdaPartClass(item);
              seed.edaDeviceUuid = item.uuid;
              seed.edaSymbolUuid = extractEdaSymbolUuid(item) ?? seed.edaSymbolUuid;
              seed.edaLibraryUuid =
                typeof item.libraryUuid === 'string' ? item.libraryUuid : seed.edaLibraryUuid;
              seed.edaFootprintName = fpInfo.footprintName ?? seed.edaFootprintName;
              seed.hasEdaFootprint = fpInfo.hasFootprint;
              if (seed.isBasic === undefined && clsInfo.isBasic !== undefined) seed.isBasic = clsInfo.isBasic;
              if (seed.isPreferred === undefined && clsInfo.isPreferred !== undefined) seed.isPreferred = clsInfo.isPreferred;
            }
          }
        }
      } catch {
        // Leave hasEdaFootprint unknown (null) if EDA RPC fails or times out
        edaBatchLookupFailed = true;
      }
    }

    if (shouldInspectPins) {
      // Fire all symbol pin inspections in the same microtask tick so CliMcpTransport coalesces them into 1 CLI invoke
      const pinSeeds = seeds.filter((s) => Boolean(s.edaSymbolUuid));
      if (pinSeeds.length > 0) {
        const pinResults = await Promise.all(
          pinSeeds.map((s) => tryInspectEdaSymbolPins(bridge, s.edaSymbolUuid!, s.edaLibraryUuid)),
        );
        for (let i = 0; i < pinSeeds.length; i++) {
          const pins = pinResults[i];
          if (pins && pins.length > 0) pinMap.set(pinSeeds[i].lcscId, pins);
        }
      }
    }
    return pinMap;
  })();

  // Enrich candidates in parallel: search hits that already came back from official pro.lceda.cn with full live stock/price/params reuse that snapshot directly (saving 12+ redundant wmsc calls!); batch/exact/local seeds enrich via fetchLcscDetail
  const [pinMap, details] = await Promise.all([
    edaEnrichPromise,
    Promise.all(
      seeds.map((seed) => {
        const pro = seed.proLcedaDetail;
        const proParams = Array.isArray(pro?.paramVOList) ? pro.paramVOList.length : 0;
        if (!isBatchMode && pro && proParams >= 2 && typeof pro.stockNumber === 'number') {
          upsertPartDetailCache(seed.lcscId, pro, 'wmsc');
          return Promise.resolve(pro);
        }
        return fetchLcscDetail(seed.lcscId).then((live) => live ?? pro ?? null);
      }),
    ),
  ]);

  let localCatalogStoreForEnrich: ReturnType<typeof getLcscCatalogStore> | null = null;
  try {
    localCatalogStoreForEnrich = getLcscCatalogStore();
  } catch {
    localCatalogStoreForEnrich = null;
  }

  const enriched = seeds.map(
    (seed, idx): { seed: CandidateSeed; found: boolean; item: PartSearchResult } => {
      let detail = details[idx];
      // 断网/限流兜底：在线详情缺失时无缝回退本地官方参数库快照
      if (!detail && localCatalogStoreForEnrich) {
        const localPart = localCatalogStoreForEnrich.getPart(seed.lcscId);
        if (localPart) {
          detail = {
            productCode: localPart.lcsc_id,
            productId: localPart.item_id ?? 0,
            productModel: localPart.model,
            productName: localPart.model,
            brandNameEn: localPart.brand,
            encapStandard: localPart.package,
            stockNumber: localPart.stock,
            officialRemark: localPart.description,
            productDescEn: localPart.description,
            catalogCode: localPart.catalog_code,
            catalogName: localPart.catalog_name,
            pdfUrl: localPart.datasheet_url,
            pdfUrls: localPart.datasheet_url ? [localPart.datasheet_url] : [],
            paramVOList: localPart.attrs.map((a) => ({
              paramCode: a.paramCode,
              paramName: a.paramName,
              paramNameEn: a.paramName,
              paramValue: a.valueText,
              paramValueEn: a.valueText,
            })),
            _detailSource: 'local_catalog',
          };
        }
      }
      const stockNum =
        detail && typeof detail.stockNumber === 'number'
          ? detail.stockNumber
          : (seed.stock ?? null);
      const pkg =
        (detail && typeof detail.encapStandard === 'string' && detail.encapStandard.trim()) ||
        seed.package ||
        '';
      const libraryType = resolveLibraryTier(seed.isBasic, seed.isPreferred, detail?.smtLabel);
      const summary = extractCompactSummary(detail, seed.description);
      const edaSymbolPins = pinMap.get(seed.lcscId);

      const found = Boolean(detail || seed.mpn || seed.edaDeviceUuid);
      return {
        seed,
        found,
        item: {
          lcsc_id: seed.lcscId,
          mpn:
            (detail && typeof detail.productModel === 'string' && detail.productModel) ||
            seed.mpn ||
            seed.lcscId,
          brand: (detail && typeof detail.brandNameEn === 'string' && detail.brandNameEn) || '',
          package: pkg,
          library_type: libraryType,
          stock: stockNum,
          price: detail ? extractPrices(detail, compactMode) : {},
          has_eda_footprint:
            seed.hasEdaFootprint !== undefined
              ? Boolean(seed.hasEdaFootprint)
              : edaConnected && !edaBatchLookupFailed
                ? false
                : null,
          ...(seed.edaDeviceUuid ? { eda_device_uuid: seed.edaDeviceUuid } : {}),
          ...(seed.edaFootprintName && seed.edaFootprintName !== pkg
            ? { eda_footprint_name: seed.edaFootprintName }
            : {}),
          ...(edaSymbolPins ? { eda_symbol_pins: edaSymbolPins } : {}),
          has_datasheet: Boolean(detail && collectPdfUrlsFromDetail(detail).length > 0),
          ...(detail && typeof detail.catalogCode === 'string' && detail.catalogCode
            ? { catalog_code: detail.catalogCode }
            : {}),
          ...(detail && typeof detail.catalogName === 'string' && detail.catalogName
            ? { catalog_name: detail.catalogName }
            : {}),
          ...(summary ? { summary } : {}),
          params: detail ? extractParams(detail, maxParams) : {},
        },
      };
    },
  );

  const missingIds = isBatchMode
    ? enriched.filter((e) => !e.found).map((e) => e.seed.lcscId)
    : [];

  let results = enriched.filter((e) => e.found || isBatchMode).map((e) => e.item);

  // Post-enrichment strict filtering in search mode
  let fallbackNote: string | undefined;
  if (!isBatchMode) {
    if (pkgFilter) {
      results = results.filter(
        (r) =>
          r.package.toLowerCase().includes(pkgFilter) ||
          (r.eda_footprint_name?.toLowerCase().includes(pkgFilter) ?? false),
      );
    }
    if (inStockOnly) {
      results = results.filter((r) => (r.stock ?? 0) > 0);
    }
    if (basicOnly) {
      const basicHits = results.filter(
        (r) => r.library_type === 'basic' || r.library_type === 'preferred',
      );
      if (basicHits.length > 0) {
        results = basicHits;
      } else if (results.length > 0) {
        fallbackNote =
          '本次搜索候选未命中基础库/优选库，已自动保留高库存现货扩展库供参考（可直接按常见基础库 C 编号或连接 EDA 本地库检索）';
      }
    }

    // Engineer-friendly ranking: in-stock -> basic/preferred -> has EDA footprint -> higher stock
    const tierScore = (t: LibraryTier) =>
      t === 'basic' ? 3 : t === 'preferred' ? 2 : t === 'extended' ? 1 : 0;
    results.sort((a, b) => {
      const stockA = (a.stock ?? 0) > 0 ? 1 : 0;
      const stockB = (b.stock ?? 0) > 0 ? 1 : 0;
      if (stockA !== stockB) return stockB - stockA;
      const tDiff = tierScore(b.library_type) - tierScore(a.library_type);
      if (tDiff !== 0) return tDiff;
      const fpA = a.has_eda_footprint ? 1 : 0;
      const fpB = b.has_eda_footprint ? 1 : 0;
      if (fpA !== fpB) return fpB - fpA;
      return (b.stock ?? -1) - (a.stock ?? -1);
    });
  }

  const totalFound = results.length;
  if (!isBatchMode) {
    // Denoise live LCSC results with the configured memory reranker before slicing.
    results = await maybeRerankSearchResults(trimmedQuery, results);
    results = results.slice(0, cappedLimit);
  }
  rememberPartMeta(results);

  // 搜索成功后自动将去重 C 编号 Write-Through 沉淀进 lcsc-catalog.db（同步更新商业快照 + 后台补拉，不重复打 wmsc）
  try {
    const catalogStore = getLcscCatalogStore();
    for (const r of results) {
      if (catalogStore.hasFreshPart(r.lcsc_id)) {
        catalogStore.updateCommercialSnapshot(r.lcsc_id, {
          stock: r.stock ?? undefined,
          library_type: r.library_type,
          package: r.package,
        });
      } else {
        const cachedEntry = getCachedPartDetail(r.lcsc_id);
        const knownItemId = Number(cachedEntry?.detail?.productId ?? 0);
        // 仅当已知 itemId 且尚未拉过官方页时才后台补拉，避免对刚查过的料重复发 wmsc 请求
        if (Number.isFinite(knownItemId) && knownItemId > 0 && !cachedEntry?.hasOfficial) {
          enqueueCatalogWriteThrough({
            lcscId: r.lcsc_id,
            itemId: knownItemId,
            library_type: r.library_type,
            package: r.package,
          });
        }
      }
    }
    for (const sib of siblingWriteThroughIds) {
      enqueueCatalogWriteThrough(sib);
    }
  } catch {
    // 公开库未就绪时不阻断搜索返回
  }

  // 叠加私有已验证物料记忆（parts_memory）与手册实测事实（lcsc_datasheet_facts）
  if (results.length > 0) {
    try {
      const memStore = getPartsMemoryService().getStore();
      for (const r of results) {
        const priv = memStore.getPart(r.lcsc_id);
        if (priv) {
          r.memory_trust = priv.trust_level;
          if (priv.notes) r.memory_notes = priv.notes.slice(0, 180);
        }
        const facts = memStore.listDatasheetFacts(r.lcsc_id);
        if (facts.length > 0) {
          r.datasheet_facts = facts.slice(0, 4).map((f) => ({
            param_name: f.param_name,
            value_text: f.value_text,
            page_ref: f.page_ref,
            ...(f.caveat ? { caveat: f.caveat } : {}),
          }));
        }
      }
    } catch {
      // 私有记忆层不可用时不阻断搜索返回
    }
  }

  // 附加 5–8 条分槽选型雷达（以第一条主命中为锚点，严格锁 catalog_code，接入库 2 向量语义槽 C）
  let relatedRadar: RadarNeighborItem[] | undefined;
  if (includeRadar && results.length > 0) {
    try {
      const catalogStore = getLcscCatalogStore();
      const memSvc = getPartsMemoryService();
      for (const anchorCandidate of results.slice(0, 3)) {
        const anchorPart = catalogStore.getPart(anchorCandidate.lcsc_id);
        if (!anchorPart || !anchorPart.catalog_code) continue;
        let semanticSeriesHits:
          | Array<{ series_id: string; score: number; mode?: 'vec_to_vec' | 'text_vec' | 'lite_rerank' }>
          | undefined;
        try {
          const seedQuery = [
            anchorPart.catalog_name,
            anchorPart.model,
            anchorPart.description,
            anchorPart.feature_bullets.slice(0, 3).join(' '),
          ]
            .filter(Boolean)
            .join(' ')
            .slice(0, 240);
          semanticSeriesHits = await memSvc.recallRadarSemanticSeries({
            catalogCode: anchorPart.catalog_code,
            catalogName: anchorPart.catalog_name,
            anchorSeriesId: anchorPart.series_id,
            anchorLcscId: anchorPart.lcsc_id,
            anchorMpn: anchorPart.model,
            seedQuery,
            limit: Math.max(12, radarLimit * 2),
          });
        } catch {
          // 向量降级回退结构化 + FTS 雷达
        }
        const neighbors = catalogStore.getRelatedRadar(anchorPart, {
          limit: radarLimit,
          ...(semanticSeriesHits && semanticSeriesHits.length > 0 ? { semanticSeriesHits } : {}),
        });
        if (neighbors.length > 0) {
          relatedRadar = neighbors;
          break;
        }
      }

      // 无本地 SQL 参数库（或该品类未入本地库）时的统一向量雷达兜底（支撑 Lite 免模型 vec-to-vec）：
      // 前 4 位实时抓取库存/价格/参数（+ Write-Through），第 5 位及之后不发网请（无 SQL 仅返回名称与 C 编号；有本地 SQL 则一块附本地参数）
      if ((!relatedRadar || relatedRadar.length === 0) && results[0]) {
        const anchor = results[0];
        const vecQuery = [anchor.catalog_name, anchor.mpn, anchor.summary, trimmedQuery]
          .filter(Boolean)
          .join(' ')
          .slice(0, 240);
        const vecRefs = await memSvc.searchVectorSeriesRefs({
          query: vecQuery,
          catalogCode: anchor.catalog_code,
          catalogName: anchor.catalog_name,
          anchorLcscId: anchor.lcsc_id,
          anchorMpn: anchor.mpn,
          excludeLcscIds: results.map((r) => r.lcsc_id),
          limit: Math.min(radarLimit, 8),
        });
        if (vecRefs.length > 0) {
          const MAX_LIVE_HYDRATE = 4;
          const headRefs = vecRefs.slice(0, MAX_LIVE_HYDRATE);
          const liveDetails = await Promise.all(
            headRefs.map((ref) => fetchLcscDetail(ref.rep_lcsc_id).catch(() => null)),
          );
          relatedRadar = vecRefs.map((ref, idx) => {
            const isHead = idx < MAX_LIVE_HYDRATE;
            const d = isHead ? liveDetails[idx] : null;
            if (isHead && d) {
              const pkg =
                (typeof d.encapStandard === 'string' && d.encapStandard.trim()) || '';
              const stock = typeof d.stockNumber === 'number' ? d.stockNumber : 0;
              const prices = extractPrices(d, true);
              const firstPrice = Object.entries(prices)[0];
              const diffs: string[] = [];
              if (pkg && anchor.package && pkg.toUpperCase() !== anchor.package.toUpperCase()) {
                diffs.push(`封装: ${pkg} (锚点: ${anchor.package})`);
              }
              if (firstPrice) {
                diffs.push(`实时价(${firstPrice[0]}): ${firstPrice[1]}`);
              }
              const liveParams = extractParams(d, 3);
              for (const [k, v] of Object.entries(liveParams)) {
                if (diffs.length >= 4) break;
                diffs.push(`${k}: ${v}`);
              }
              const knownPid = Number(d.productId ?? 0);
              if (Number.isFinite(knownPid) && knownPid > 0) {
                enqueueCatalogWriteThrough({
                  lcscId: ref.rep_lcsc_id,
                  itemId: knownPid,
                  package: pkg,
                });
              }
              return {
                lcsc_id: ref.rep_lcsc_id,
                mpn:
                  (typeof d.productModel === 'string' && d.productModel.trim()) ||
                  ref.display_name,
                brand: (typeof d.brandNameEn === 'string' && d.brandNameEn) || '',
                package: pkg,
                library_type: resolveLibraryTier(undefined, undefined, d.smtLabel),
                stock,
                catalog_code: ref.catalog_code,
                catalog_name: ref.catalog_name,
                relation: 'semantic_neighbor',
                relation_label:
                  ref.mode === 'vec_to_vec'
                    ? '同品类预存向量近邻(实时现货)'
                    : '同品类向量近邻(实时现货)',
                diff_vs_anchor: diffs,
                hydrated: true,
                summary: extractCompactSummary(d),
              };
            }

            // 第 5 位起（或实时拉取失败）：有本地 SQL 则一块带本地参数；否则只给名称与 C 编号（零额外网络请求）
            const localPart = catalogStore.getPart(ref.rep_lcsc_id);
            if (localPart) {
              const localDiffs = localPart.attrs
                .slice(0, 4)
                .map((a) => `${a.paramName}: ${a.valueText}`);
              return {
                lcsc_id: ref.rep_lcsc_id,
                mpn: localPart.model || ref.display_name,
                brand: localPart.brand || '',
                package: localPart.package || '',
                library_type: localPart.library_type,
                stock: localPart.stock,
                ...(localPart.unit_price !== null ? { unit_price: localPart.unit_price } : {}),
                catalog_code: localPart.catalog_code || ref.catalog_code,
                catalog_name: localPart.catalog_name || ref.catalog_name,
                relation: 'semantic_neighbor',
                relation_label: '同品类向量近邻(本地SQL参数)',
                diff_vs_anchor: localDiffs,
                hydrated: false,
                ...(localPart.description ? { summary: localPart.description.slice(0, 160) } : {}),
              };
            }
            return {
              lcsc_id: ref.rep_lcsc_id,
              mpn: ref.display_name,
              brand: '',
              package: '',
              library_type: 'unknown',
              stock: 0,
              catalog_code: ref.catalog_code,
              catalog_name: ref.catalog_name,
              relation: 'semantic_neighbor',
              relation_label: '同品类向量近邻(按C编号可查实时)',
              diff_vs_anchor: [],
              hydrated: false,
            };
          });
        }
      }
    } catch {
      // 雷达降级静默忽略
    }
  }

  // 挂载经验 Skill 硬锚点避坑提示（< 0.5ms 内存匹配）
  let pitfallWarnings: PartPitfallWarning[] | undefined;
  if (partPitfallMatcher && results.length > 0) {
    try {
      const matchedWarnings = partPitfallMatcher(
        results.map((r) => ({ lcsc_id: r.lcsc_id, mpn: r.mpn, catalog_code: r.catalog_code })),
      );
      if (matchedWarnings.length > 0) {
        pitfallWarnings = matchedWarnings;
        const byId = new Map<string, string[]>();
        for (const w of matchedWarnings) {
          const arr = byId.get(w.lcsc_id) ?? [];
          arr.push(`[${w.severity}] ${w.title}: ${w.summary}`);
          byId.set(w.lcsc_id, arr);
        }
        for (const r of results) {
          const notes = byId.get(r.lcsc_id);
          if (notes && notes.length > 0) {
            r.pitfall_warning = notes.join(' | ');
          }
        }
      }
    } catch {
      // 忽略 matcher 异常
    }
  }

  const filters =
    pkgFilter || basicOnly || inStockOnly
      ? {
        ...(pkgFilter ? { package: opts.package?.trim() } : {}),
        ...(basicOnly ? { basic_only: true } : {}),
        ...(inStockOnly ? { in_stock_only: true } : {}),
      }
      : undefined;

  return {
    ok: true,
    mode: isBatchMode ? 'batch' : 'search',
    ...(trimmedQuery ? { query: trimmedQuery } : {}),
    edaConnected,
    ...(filters ? { filters } : {}),
    total_found: totalFound,
    results,
    ...(relatedRadar && relatedRadar.length > 0 ? { related_radar: relatedRadar } : {}),
    ...(pitfallWarnings && pitfallWarnings.length > 0 ? { pitfall_warnings: pitfallWarnings } : {}),
    ...(missingIds.length > 0 ? { missing_ids: missingIds } : {}),
    ...(fallbackNote ? { note: fallbackNote } : {}),
  };
}

interface AnymdOutlineNode {
  id?: string;
  title?: string;
  level?: number;
  from?: number;
  to?: number;
}

const KEY_SECTION_RULES: Array<{ label: string; re: RegExp }> = [
  { label: 'Pin Configuration / Pinout', re: /\bpin\s*(config|assign|desc|func|out|diagram|list)|引脚(定义|排列|说明|分布|功能)/i },
  { label: 'Absolute Maximum Ratings', re: /absolute\s+maximum|极限(参数|额定)|绝对最大/i },
  { label: 'Recommended Operating / Electrical', re: /recommended\s+operating|electrical\s+char|推荐工作|电气(特性|参数)/i },
  { label: 'Typical Application Circuit', re: /typical\s+app|application\s+(info|circuit|note|schematic)|典型应用|参考电路/i },
  { label: 'Package / Footprint Outline', re: /package\s*(info|dim|out|draw|mech)|封装(尺寸|信息|外形)|mechanical\s+data/i },
];

function formatPageRange(from?: number, to?: number): string {
  if (typeof from !== 'number') return '';
  if (typeof to === 'number' && to > from) return `p.${from}-${to}`;
  return `p.${from}`;
}

const ANYMD_PLATFORMS: Record<string, string> = {
  'darwin-arm64': 'darwin-arm64',
  'darwin-x64': 'darwin-x64',
  'linux-x64': 'linux-x64-gnu',
  'linux-arm64': 'linux-arm64-gnu',
  'win32-x64': 'win32-x64-msvc',
};

function resolveAnymdCommand(): { command: string; prefixArgs: string[] } | null {
  const override = process.env.ANYMD_BIN?.trim() || process.env.ANYMD_RUST_BIN?.trim();
  if (override && fsSync.existsSync(override)) {
    return { command: override, prefixArgs: [] };
  }

  // Prefer executing the native Rust `anymd` binary directly: avoids JS runtime startup
  // overhead, requires neither Node nor Bun shims, and avoids Windows `spawnSync` pipe stalls.
  const platKey = ANYMD_PLATFORMS[`${process.platform}-${process.arch}`];
  const exe = process.platform === 'win32' ? 'anymd.exe' : 'anymd';
  if (platKey) {
    try {
      const mcpPkg = require.resolve('@sylphx/pdf-reader-mcp/package.json');
      const anymdPkg = createRequire(mcpPkg).resolve('@sylphx/anymd/package.json');
      const nativeBin = createRequire(anymdPkg).resolve(`@sylphx/anymd-${platKey}/${exe}`);
      if (fsSync.existsSync(nativeBin)) {
        return { command: nativeBin, prefixArgs: [] };
      }
    } catch {
      // Fall back to direct resolve or JS launcher below.
    }
    try {
      const nativeBin = require.resolve(`@sylphx/anymd-${platKey}/${exe}`);
      if (fsSync.existsSync(nativeBin)) {
        return { command: nativeBin, prefixArgs: [] };
      }
    } catch {
      // Fall back to JS launcher below.
    }
  }

  try {
    const jsLauncher = require.resolve('@sylphx/pdf-reader-mcp/bin/pdf-reader-mcp.js');
    return { command: process.execPath, prefixArgs: [jsLauncher] };
  } catch {
    return null;
  }
}

async function extractPdfNavigation(localPath: string): Promise<{
  page_count?: number;
  key_sections?: DatasheetSectionHint[];
  outline?: string[];
}> {
  const anymdCmd = resolveAnymdCommand();
  if (!anymdCmd) return {};

  try {
    const { stdout } = await execFileAsync(
      anymdCmd.command,
      [...anymdCmd.prefixArgs, 'outline', localPath, '--format', 'json'],
      { timeout: 10000, maxBuffer: 2 * 1024 * 1024, windowsHide: true },
    );
    const parsed = JSON.parse(stdout) as { nodes?: AnymdOutlineNode[] };
    const nodes = Array.isArray(parsed.nodes) ? parsed.nodes : [];
    if (nodes.length === 0) return {};

    let maxPage = 0;
    for (const n of nodes) {
      if (typeof n.to === 'number' && n.to > maxPage) maxPage = n.to;
      else if (typeof n.from === 'number' && n.from > maxPage) maxPage = n.from;
    }

    const keySections: DatasheetSectionHint[] = [];
    for (const rule of KEY_SECTION_RULES) {
      const match = nodes.find(
        (n) => (n.level ?? 0) >= 1 && typeof n.title === 'string' && rule.re.test(n.title),
      );
      if (match) {
        keySections.push({
          section: `${rule.label}: ${match.title!.trim().slice(0, 60)}`,
          pages: formatPageRange(match.from, match.to),
          ...(match.id ? { node_id: match.id } : {}),
        });
      }
    }

    // Compact outline (level 1-2 headings, capped at 16 items to keep token budget tight)
    const outline: string[] = [];
    const seen = new Set<string>();
    for (const n of nodes) {
      if (outline.length >= 16) break;
      const level = n.level ?? 0;
      if (level < 1 || level > 2) continue;
      const title = (n.title ?? '').trim().replace(/\s+/g, ' ').slice(0, 72);
      if (!title) continue;
      const pages = formatPageRange(n.from, n.to);
      const entry = pages ? `${pages} ${title}` : title;
      if (seen.has(entry)) continue;
      seen.add(entry);
      outline.push(entry);
    }

    return {
      ...(maxPage > 0 ? { page_count: maxPage } : {}),
      ...(keySections.length > 0 ? { key_sections: keySections } : {}),
      ...(outline.length > 0 ? { outline } : {}),
    };
  } catch {
    return {};
  }
}

interface OfficialPdfCandidate {
  vendor: string;
  url: string;
}

const TRUSTED_VENDOR_DOMAINS: ReadonlyArray<{ vendor: string; hostPart: string; tier?: 'official' | 'mirror' }> = [
  { vendor: 'TI', hostPart: 'ti.com', tier: 'official' },
  { vendor: 'ST', hostPart: 'st.com', tier: 'official' },
  { vendor: 'ADI', hostPart: 'analog.com', tier: 'official' },
  { vendor: 'Renesas', hostPart: 'renesas.com', tier: 'official' },
  { vendor: 'NXP', hostPart: 'nxp.com', tier: 'official' },
  { vendor: 'Nexperia', hostPart: 'nexperia.com', tier: 'official' },
  { vendor: 'onsemi', hostPart: 'onsemi.com', tier: 'official' },
  { vendor: 'Diodes', hostPart: 'diodes.com', tier: 'official' },
  { vendor: 'Espressif', hostPart: 'espressif.com', tier: 'official' },
  { vendor: 'Microchip', hostPart: 'microchip.com', tier: 'official' },
  { vendor: 'Infineon', hostPart: 'infineon.com', tier: 'official' },
  { vendor: 'Sensirion', hostPart: 'sensirion.com', tier: 'official' },
  { vendor: 'Bosch', hostPart: 'bosch-sensortec.com', tier: 'official' },
  { vendor: 'Rohm', hostPart: 'rohm.com', tier: 'official' },
  { vendor: 'Vishay', hostPart: 'vishay.com', tier: 'official' },
  { vendor: 'MPS', hostPart: 'monolithicpower.com', tier: 'official' },
  { vendor: 'Richtek', hostPart: 'richtek.com', tier: 'official' },
  { vendor: 'Winbond', hostPart: 'winbond.com', tier: 'official' },
  { vendor: 'Semtech', hostPart: 'semtech.com', tier: 'official' },
  { vendor: 'GigaDevice', hostPart: 'gigadevice.com', tier: 'official' },
  { vendor: 'GigaDevice', hostPart: 'gd32mcu.com', tier: 'official' },
  { vendor: 'SGMICRO', hostPart: 'sg-micro.com', tier: 'official' },
  { vendor: 'WCH', hostPart: 'wch.cn', tier: 'official' },
  { vendor: 'WCH', hostPart: 'wch-ic.com', tier: 'official' },
  { vendor: '3PEAK', hostPart: '3peak.com', tier: 'official' },
  { vendor: 'Southchip', hostPart: 'southchip.com', tier: 'official' },
  { vendor: 'Silergy', hostPart: 'silergy.com', tier: 'official' },
  { vendor: 'Novosense', hostPart: 'novosns.com', tier: 'official' },
  { vendor: 'Chipsea', hostPart: 'chipsea.com', tier: 'official' },
  { vendor: 'Puya', hostPart: 'puyasemi.com', tier: 'official' },
  { vendor: 'Nationstech', hostPart: 'nationstech.com', tier: 'official' },
  { vendor: 'DigiKey', hostPart: 'media.digikey.com', tier: 'mirror' },
  { vendor: 'LCSC', hostPart: 'datasheet.lcsc.com', tier: 'mirror' },
  { vendor: 'OSHWHUB', hostPart: 'oshwhub.com', tier: 'mirror' },
  { vendor: 'Waveshare', hostPart: 'waveshare.net', tier: 'mirror' },
  { vendor: 'Waveshare', hostPart: 'waveshare.com', tier: 'mirror' },
  { vendor: 'DFRobot', hostPart: 'dfrobot.com.cn', tier: 'mirror' },
  { vendor: 'DFRobot', hostPart: 'dfrobot.com', tier: 'mirror' },
];

const ONE_HOP_HTML_ALLOWED_HOSTS = [
  'lcsc.com',
  'szlcsc.com',
  'digikey.com',
  'oshwhub.com',
  'waveshare.net',
  'waveshare.com',
  'dfrobot.com.cn',
  'dfrobot.com',
  'seeedstudio.com',
  'github.com',
] as const;

const BOT_GATED_DISTRIBUTOR_HOSTS = ['mouser.com', 'mouser.cn', 'arrow.com', 'farnell.com', 'element14.com'] as const;

export function isDirectPdfSearchUrl(url: string): boolean {
  const lowerUrl = url.trim().toLowerCase();
  return (
    lowerUrl.endsWith('.pdf') ||
    lowerUrl.includes('.pdf?') ||
    lowerUrl.includes('/lit/ds/') ||
    lowerUrl.includes('/resource/en/datasheet/') ||
    lowerUrl.includes('/document/dst/') ||
    lowerUrl.includes('/document/dsh/') ||
    lowerUrl.includes('/documentview/productdocument/') ||
    lowerUrl.includes('ww1.microchip.com/downloads/') ||
    lowerUrl.includes('infineon.com/dgdl/')
  );
}

export function rankSearchedPdfCandidates(
  results: ReadonlyArray<{ url?: string }>,
): Array<OfficialPdfCandidate & { score: number }> {
  const scored: Array<OfficialPdfCandidate & { score: number }> = [];
  const seen = new Set<string>();
  for (const r of results) {
    const url = r.url?.trim();
    if (!url || !/^https?:\/\//i.test(url) || seen.has(url)) continue;
    let host = '';
    try {
      host = new URL(url).hostname.toLowerCase();
    } catch {
      continue;
    }
    if (!isDirectPdfSearchUrl(url)) continue;
    seen.add(url);

    const trusted = TRUSTED_VENDOR_DOMAINS.find((d) => host === d.hostPart || host.endsWith(`.${d.hostPart}`));
    const isBotGated = BOT_GATED_DISTRIBUTOR_HOSTS.some((h) => host === h || host.endsWith(`.${h}`));
    const score = trusted ? (trusted.tier === 'mirror' ? 7 : 10) : isBotGated ? 0 : 2;
    scored.push({
      vendor: trusted?.vendor ?? host,
      url,
      score,
    });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored;
}

/**
 * Derive progressively stripped part base names (e.g. TPS61023DRLR -> [TPS61023DRLR, TPS61023],
 * STM32F103C8T6 -> [STM32F103C8T6, STM32F103C8], AP2112K-3.3TRG1 -> [AP2112K-3.3TRG1, AP2112K, AP2112]).
 */
export function buildPartBaseVariants(rawMpn: string): string[] {
  const clean = rawMpn.trim().replace(/\s+/g, '');
  if (!clean) return [];
  const variants = new Set<string>([clean]);

  // Strip tape-and-reel quantity / packing suffixes while preserving core hyphenated family
  // (e.g. SHT30-DIS-B10KS / SHT30-DIS-B2.5KS -> SHT30-DIS-B)
  const reelStripped = clean.replace(/(?:2\.5KS|10KS|5KS|2\.5K|10K|5K|T&R|TR)$/i, '');
  if (reelStripped && reelStripped !== clean && reelStripped.length >= 4) {
    variants.add(reelStripped);
  }

  // Strip voltage/package suffix after '-' (keep Espressif ESP32-S3 / ESP32-C3 hyphenated family intact)
  if (!/^ESP(32|8266)/i.test(clean) && clean.includes('-')) {
    const head = clean.split('-')[0];
    if (head.length >= 4) variants.add(head);
  }

  // STM32 / STM8: STM32F103C8T6 -> STM32F103C8 (strip package+temp suffix)
  const stmMatch = /^(STM(?:32|8)[A-Z]\d{2,3}[A-Z]\d)[A-Z]\d/i.exec(clean);
  if (stmMatch) variants.add(stmMatch[1]);

  // TI / ADI / Diodes / onsemi common reel/package suffixes (DRLR, DBVR, PWPR, DGKR, TRG1, T1G, etc.)
  const tiBase = /^([A-Z]{2,5}\d{2,5}[A-Z]?)(?:DRLR|DRLT|DBVR|DBVT|DCKR|PWPR|DGKR|RGER|RGYR|QDRQ1|DR|D|N|P|TRG1|TR|T1G|G4)$/i.exec(
    clean.split('-')[0],
  );
  if (tiBase && tiBase[1].length >= 4) variants.add(tiBase[1]);

  // Generic letter-digits core (e.g. AP2112K -> AP2112)
  const core = /^([A-Z]{2,5}\d{3,5})[A-Z]{1,4}$/i.exec(clean.split('-')[0]);
  if (core && core[1].length >= 4) variants.add(core[1]);

  return Array.from(variants);
}

/**
 * Build deterministic direct official PDF URLs for major semiconductor vendors
 * whose datasheet endpoints are verified to serve raw `%PDF-` without login/CAPTCHA.
 * When `brand` is known (from LCSC/JLCPCB/EDA metadata), avoid falsely guessing an unrelated
 * vendor for generic commodity prefixes like `SMAJ` / `SMBJ` / `LD1117` / `2N7002`.
 */
export function buildOfficialDirectPdfCandidates(
  mpn: string,
  brand?: string,
): OfficialPdfCandidate[] {
  const variants = buildPartBaseVariants(mpn);
  if (variants.length === 0) return [];
  const upper = mpn.trim().toUpperCase();
  const cleanBrand = (brand ?? '').trim();
  const brandConflictsWith = (vendorRe: RegExp): boolean =>
    Boolean(cleanBrand && !vendorRe.test(cleanBrand));
  const out: OfficialPdfCandidate[] = [];
  const seen = new Set<string>();
  const add = (vendor: string, url: string) => {
    if (seen.has(url)) return;
    seen.add(url);
    out.push({ vendor, url });
  };

  // TI: TPS, TLV, LM, INA, SN74, TXS, TXB, OPA, ADS, BQ, TMP, MSP, DRV, UCC, CSD, ISO, LP59, LP29, REF, TCA, CD40, CD74, TPD
  if (/^(TPS|TLV|LM|INA|SN74|SN65|TXS|TXB|OPA|ADS|BQ|TMP|MSP|DRV|UCC|CSD|ISO|LP59|LP29|LP38|REF|TCA|CD40|CD74|TPD|THS|DAC|ADC|XTR|AMC|REG|UC\d)/i.test(upper)) {
    for (const v of variants) {
      add('TI', `https://www.ti.com/lit/ds/symlink/${encodeURIComponent(v.toLowerCase())}.pdf`);
    }
  }

  // ST: core ST prefixes vs generic JEDEC/commodity prefixes (SMAJ/SMBJ/LD1117/L78/L79)
  const isStSpecific = /^(STM32|STM8|LD39|TSV|TSU|USBLC6|STUSB|VL53|LSM6|LIS2|LIS3|M24|L298|STPS|ESDALC)/i.test(upper);
  const isStCommodity = /^(SMBJ|SMAJ|LD1117|L78|L79)/i.test(upper);
  if (isStSpecific || (isStCommodity && !brandConflictsWith(/\b(st|stmicro|stmicroelectronics)\b/i))) {
    for (const v of variants) {
      add('ST', `https://www.st.com/resource/en/datasheet/${encodeURIComponent(v.toLowerCase())}.pdf`);
    }
  }

  // ADI / Linear / Maxim: AD*, ADA*, ADM*, ADP*, ADG*, ADF*, ADN*, LT*, LTC*, LTM*, MAX*
  if (/^(AD\d|ADA|ADM|ADP|ADG|ADF|ADN|ADR|ADXL|ADUM|LTC|LTM|LT\d|MAX\d)/i.test(upper)) {
    for (const v of variants) {
      add(
        'ADI',
        `https://www.analog.com/media/en/technical-documentation/data-sheets/${encodeURIComponent(v.toLowerCase())}.pdf`,
      );
    }
  }

  // Espressif: ESP32 / ESP32-S3 / ESP32-C3 / ESP32-C6 / ESP8266 (prefer Chinese official PDF, fallback EN)
  if (/^ESP(32|8266)/i.test(upper)) {
    const fam = upper.match(/^(ESP32-[A-Z]\d|ESP32|ESP8266EX|ESP8266)/i)?.[1]?.toLowerCase() || upper.toLowerCase();
    add('Espressif', `https://www.espressif.com/sites/default/files/documentation/${fam}_datasheet_cn.pdf`);
    add('Espressif', `https://www.espressif.com/sites/default/files/documentation/${fam}_datasheet_en.pdf`);
  }

  // NXP: PCA*, PCF*, LPC*, IMX*, SGTL*, TJA*, SC16*, MFRC*
  if (/^(PCA|PCF|LPC|IMX|SGTL|TJA|SC16|MFRC|NTAG|PTN|CBT)/i.test(upper)) {
    for (const v of variants) {
      add('NXP', `https://www.nxp.com/docs/en/data-sheet/${encodeURIComponent(v.toUpperCase())}.pdf`);
    }
  }

  // Nexperia: PESD*, PMEG*, PMV*, 74LVC*, 74HC*, 74AHC*, BAS*, BAV*, BAT*, BSS*, 2N7002*, PDTC*, BC8*
  const isNexperiaSpecific = /^(PESD|PMEG|PMV|PMN|PMP|PDTC|NX\d)/i.test(upper);
  const isNexperiaCommodity = /^(74LVC|74HC|74AHC|74AUP|BAS|BAV|BAT|BSS|2N7002|BC8|BZX)/i.test(upper);
  if (isNexperiaSpecific || (isNexperiaCommodity && !brandConflictsWith(/\b(nexperia|nxp|philips)\b/i))) {
    for (const v of variants) {
      add(
        'Nexperia',
        `https://assets.nexperia.com/documents/data-sheet/${encodeURIComponent(v.toUpperCase())}.pdf`,
      );
    }
  }

  // onsemi: NCP*, NCV*, MC*, MBR*, MMBT*, FDN*, FDS*, FQP*, NTD*, CAT24*, FAN*, FUSB*, 2N7002*
  const isOnsemiSpecific = /^(NCP|NCV|MC\d|FDN|FDS|FQP|NTD|CAT24|FAN|FUSB|NL\d)/i.test(upper);
  const isOnsemiCommodity = /^(MBR|MMBT|2N7002|BAS|BAV|BAT|BSS)/i.test(upper);
  if (isOnsemiSpecific || (isOnsemiCommodity && !brandConflictsWith(/\b(onsemi|on\s*semi|fairchild)\b/i))) {
    for (const v of variants) {
      add(
        'onsemi',
        `https://www.onsemi.com/pdf/datasheet/${encodeURIComponent(v.toLowerCase())}-d.pdf`,
      );
    }
  }

  // Diodes Inc: AP2*, AP6*, AP7*, DMG*, DMN*, DMP*, PAM*, PI3*, PI5*, AL88*, B340*, B540*, SS14*, SS34*, S1M*
  const isDiodesSpecific = /^(AP2|AP3|AP6|AP7|DMG|DMN|DMP|PAM|PI3|PI5|AL88|ZXM|DMT)/i.test(upper);
  const isDiodesCommodity = /^(B[1-5]\d0|SS[1-5]\d)/i.test(upper);
  if (isDiodesSpecific || (isDiodesCommodity && !brandConflictsWith(/\bdiodes\b/i))) {
    for (const v of variants) {
      add('Diodes', `https://www.diodes.com/assets/Datasheets/${encodeURIComponent(v.toUpperCase())}.pdf`);
    }
  }

  // WCH (南京沁恒): CH32*, CH340*, CH341*, CH224*, CH58x, CH59x
  if (
    /^(?:CH32[A-Z]\d{3}|CH340|CH341|CH224|CH58\d|CH59\d)/i.test(upper) &&
    !brandConflictsWith(/(?:\bwch\b|winchiphead|沁恒)/i)
  ) {
    const chCore = /^(CH32[A-Z]\d{3}|CH340|CH341|CH224|CH58\d|CH59\d)/i.exec(upper)?.[1];
    if (chCore) {
      if (/^CH32/i.test(chCore)) {
        add('WCH', `https://www.wch.cn/uploads/file/${encodeURIComponent(chCore)}DS0.PDF`);
        add('WCH', `https://www.wch.cn/uploads/file/${encodeURIComponent(chCore)}DS1.PDF`);
      } else {
        add('WCH', `https://www.wch.cn/uploads/file/${encodeURIComponent(chCore)}DS1.PDF`);
      }
    }
  }

  // GigaDevice (兆易创新): GD32*
  if (/^GD32[A-Z]\d{2,3}/i.test(upper) && !brandConflictsWith(/(?:\bgigadevice\b|\bgd32\b|兆易)/i)) {
    const gdFamily = /^(GD32[A-Z]\d{3})/i.exec(upper)?.[1];
    if (gdFamily) {
      add('GigaDevice', `https://www.gd32mcu.com/data/documents/datasheet/${encodeURIComponent(gdFamily)}xx_Datasheet.pdf`);
    }
  }

  // SGMICRO (圣邦微): SGM*
  if (/^SGM\d{3,5}/i.test(upper) && !brandConflictsWith(/(?:\bsgmicro\b|\bsg[\s-]*micro\b|圣邦)/i)) {
    const sgmCore = /^(SGM\d{3,5}[A-Z]?)/i.exec(upper)?.[1];
    const sgmDigits = /^(SGM\d{3,5})/i.exec(upper)?.[1];
    for (const stem of Array.from(new Set([sgmCore, sgmDigits].filter(Boolean) as string[]))) {
      add('SGMICRO', `https://www.sg-micro.com/uploads/soft/${encodeURIComponent(stem.toUpperCase())}.pdf`);
    }
  }

  // Richtek (立锜): RT9*, RT8*, RT7* (4-digit IC part numbers only; excludes RT0603/RT0805 resistors)
  if (/^RT[789]\d{3}/i.test(upper) && !brandConflictsWith(/(?:\brichtek\b|立锜)/i)) {
    const rtCore = /^(RT[789]\d{3}[A-Z]?)/i.exec(upper)?.[1];
    const rtDigits = /^(RT[789]\d{3})/i.exec(upper)?.[1];
    for (const stem of Array.from(new Set([rtCore, rtDigits].filter(Boolean) as string[]))) {
      add(
        'Richtek',
        `https://www.richtek.com/assets/product_file/${encodeURIComponent(stem.toUpperCase())}/DS${encodeURIComponent(stem.slice(2).toUpperCase())}.pdf`,
      );
    }
  }

  // MPS (芯源系统): MP1*, MP2*, MP4*, MP8*
  if (/^MP[1248]\d{3}/i.test(upper) && !brandConflictsWith(/(?:\bmps\b|monolithic\s*power|芯源)/i)) {
    const mpCore = /^(MP[1248]\d{3}[A-Z]?)/i.exec(upper)?.[1];
    const mpDigits = /^(MP[1248]\d{3})/i.exec(upper)?.[1];
    for (const stem of Array.from(new Set([mpCore, mpDigits].filter(Boolean) as string[]))) {
      add(
        'MPS',
        `https://www.monolithicpower.com/en/documentview/productdocument/index/version/2/document_type/Datasheet/lang/en/sku/${encodeURIComponent(stem.toUpperCase())}/`,
      );
    }
  }

  return out;
}

function isLocalOrPrivateHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  return (
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '::1' ||
    host === '0.0.0.0' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.startsWith('10.') ||
    host.startsWith('127.') ||
    host.startsWith('192.168.') ||
    host.startsWith('169.254.') ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host)
  );
}

function isBotGatedHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return BOT_GATED_DISTRIBUTOR_HOSTS.some((h) => host === h || host.endsWith(`.${h}`));
}

/**
 * Extract and rank direct PDF links from a non-bot-gated product/wiki HTML page,
 * prioritizing links whose URL or anchor text matches the MPN stem or datasheet/manual keywords.
 */
export function extractPdfLinksFromHtml(html: string, baseUrl: string, mpn: string): string[] {
  if (!html || !baseUrl) return [];

  const variants = buildPartBaseVariants(mpn)
    .map((v) => v.toLowerCase())
    .filter((v) => v.length >= 3);
  const primaryStems = new Set<string>(variants.slice(0, 2));
  const secondaryStems = new Set<string>(variants.slice(2));
  for (const v of variants) {
    const compact = v.replace(/[^a-z0-9]/g, '');
    if (compact.length >= 4) {
      if (primaryStems.has(v)) primaryStems.add(compact);
      else secondaryStems.add(compact);
    }
  }

  const candidates = new Map<string, { url: string; score: number; order: number }>();
  let order = 0;

  const consider = (rawHref: string, anchorText = '') => {
    const trimmed = rawHref.trim().replace(/&amp;/gi, '&');
    if (!trimmed || /^(?:javascript|mailto|tel|data|#):?/i.test(trimmed)) return;
    let resolved: URL;
    try {
      resolved = new URL(trimmed, baseUrl);
    } catch {
      return;
    }
    if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') return;
    if (isLocalOrPrivateHost(resolved.hostname)) return;
    if (isBotGatedHost(resolved.hostname)) return;
    if (isLoginWallHost(resolved.toString())) return;

    resolved.hash = '';
    const finalUrl = resolved.toString();
    if (!isDirectPdfSearchUrl(finalUrl)) return;

    const hay = `${decodeURIComponentSafe(finalUrl)} ${anchorText}`.toLowerCase();
    const compactHay = hay.replace(/[^a-z0-9]/g, '');

    let score = 0;
    let matchedPrimary = false;
    for (const stem of primaryStems) {
      if (hay.includes(stem) || compactHay.includes(stem)) {
        matchedPrimary = true;
        break;
      }
    }
    if (matchedPrimary) {
      score += 10;
    } else {
      for (const stem of secondaryStems) {
        if (hay.includes(stem) || compactHay.includes(stem)) {
          score += 6;
          break;
        }
      }
    }

    if (/(?:datasheet|data[-_\s]?sheet|\/ds\/|ds\d|manual|spec|数据手册|规格书)/i.test(hay)) {
      score += 4;
    }
    const host = resolved.hostname.toLowerCase();
    const trusted = TRUSTED_VENDOR_DOMAINS.find((d) => host === d.hostPart || host.endsWith(`.${d.hostPart}`));
    if (trusted) {
      score += trusted.tier === 'mirror' ? 2 : 4;
    }
    if (
      /(?:errata|brochure|flyer|selection[-_]?guide|catalog|quick[-_]?start)/i.test(hay) &&
      !/(?:datasheet|data[-_\s]?sheet)/i.test(hay)
    ) {
      score -= 5;
    }

    const prev = candidates.get(finalUrl);
    if (!prev) {
      candidates.set(finalUrl, { url: finalUrl, score, order: order++ });
    } else if (score > prev.score) {
      candidates.set(finalUrl, { url: finalUrl, score, order: prev.order });
    }
  };

  // 1. Parse <a ... href="...">anchor</a>
  const anchorRe = /<a\b[^>]*?\bhref\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s"'<>`]+))[^>]*>([\s\S]*?)<\/a>/gi;
  let m: RegExpExecArray | null;
  while ((m = anchorRe.exec(html)) !== null) {
    const href = m[1] || m[2] || m[3] || '';
    const text = (m[4] || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    consider(href, text);
  }

  // 2. Parse raw absolute https://...pdf links embedded in scripts/JSON/attributes
  const rawPdfRe = /https?:\/\/[^\s"'<>\\)]+?\.pdf(?:\?[^\s"'<>\\)]*)?/gi;
  while ((m = rawPdfRe.exec(html)) !== null) {
    consider(m[0], '');
  }

  return Array.from(candidates.values())
    .sort((a, b) => (b.score !== a.score ? b.score - a.score : a.order - b.order))
    .map((c) => c.url);
}

function decodeURIComponentSafe(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export function extractJsPdfRedirectUrl(buf: Buffer): string | null {
  if (buf.length === 0 || buf.length >= 1024) return null;
  const text = buf.toString('utf8').trim();
  const match =
    /^<script[^>]*>\s*(?:window\.(?:top\.)?|top\.)?location(?:\.href)?\s*=\s*['"](https:\/\/[^'"\s]+)['"]\s*;?\s*<\/script>$/i.exec(
      text,
    );
  if (!match) return null;
  try {
    const parsed = new URL(match[1]);
    if (parsed.protocol !== 'https:') return null;
    if (!parsed.pathname.toLowerCase().endsWith('.pdf')) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

async function tryDownloadValidPdf(
  url: string,
  timeoutMs = 16000,
  depth = 0,
  opts: { maxAttempts?: number; retryOn5xx?: boolean } = {},
): Promise<{ ok: true; buf: Buffer; resolvedUrl?: string } | { ok: false; reason: string }> {
  const maxAttempts = Math.max(1, opts.maxAttempts ?? 2);
  const retryOn5xx = opts.retryOn5xx ?? false;
  let lastReason = '未知下载错误';

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      const res = await fetch(url, {
        signal: AbortSignal.timeout(timeoutMs),
        redirect: 'follow',
        headers: {
          'User-Agent': BROWSER_UA,
          Accept: 'application/pdf,*/*;q=0.8',
        },
      });
      if (!res.ok) {
        lastReason = `HTTP ${res.status}`;
        if (retryOn5xx && isRetryableHttpStatus(res.status) && attempt + 1 < maxAttempts) {
          await sleepMs(350 * (attempt + 1));
          continue;
        }
        return { ok: false, reason: lastReason };
      }
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length >= 512 && buf.subarray(0, 5).toString('utf8').startsWith('%PDF-')) {
        return { ok: true, buf, resolvedUrl: res.url || url };
      }
      if (depth === 0) {
        const jsRedirect = extractJsPdfRedirectUrl(buf);
        if (jsRedirect && jsRedirect !== url) {
          return tryDownloadValidPdf(jsRedirect, timeoutMs, 1, opts);
        }
      }
      return { ok: false, reason: '返回内容不是有效的 PDF 文件' };
    } catch (err) {
      lastReason = formatFetchError(err);
      if (isRetryableNetworkError(err) && attempt + 1 < maxAttempts) {
        await sleepMs(350 * (attempt + 1));
        continue;
      }
      return { ok: false, reason: lastReason };
    }
  }
  return { ok: false, reason: lastReason };
}

function isAllowedOneHopHtmlHost(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    const host = u.hostname.toLowerCase();
    if (isLocalOrPrivateHost(host)) return false;
    if (isBotGatedHost(host)) return false;
    if (isLoginWallHost(rawUrl)) return false;
    if (TRUSTED_VENDOR_DOMAINS.some((d) => host === d.hostPart || host.endsWith(`.${d.hostPart}`))) {
      return true;
    }
    return ONE_HOP_HTML_ALLOWED_HOSTS.some((h) => host === h || host.endsWith(`.${h}`));
  } catch {
    return false;
  }
}

export async function discoverOfficialPdfViaWebSearch(mpn: string): Promise<OfficialPdfCandidate[]> {
  const searchTerms = buildPartBaseVariants(mpn).slice(0, 2);
  if (searchTerms.length === 0) return [];

  const merged: Array<OfficialPdfCandidate & { score: number }> = [];
  const seenUrls = new Set<string>();
  const htmlPagesToInspect: Array<{ url: string; vendor: string }> = [];
  const seenHtmlPages = new Set<string>();

  for (const term of searchTerms) {
    try {
      const res = await unifiedWebSearch({
        query: `${term} datasheet pdf`,
        limit: 8,
        mode: 'datasheet',
      });
      if (!res.ok || res.results.length === 0) continue;

      const ranked = rankSearchedPdfCandidates(res.results);
      for (const item of ranked) {
        if (seenUrls.has(item.url)) continue;
        seenUrls.add(item.url);
        merged.push(item);
      }

      for (const r of res.results) {
        const u = r.url?.trim();
        if (!u || seenHtmlPages.has(u) || isDirectPdfSearchUrl(u)) continue;
        if (!isAllowedOneHopHtmlHost(u)) continue;
        seenHtmlPages.add(u);
        let host = '';
        try {
          host = new URL(u).hostname.toLowerCase();
        } catch {
          continue;
        }
        const trusted = TRUSTED_VENDOR_DOMAINS.find((d) => host === d.hostPart || host.endsWith(`.${d.hostPart}`));
        htmlPagesToInspect.push({ url: u, vendor: trusted?.vendor ?? host });
      }

      // Only stop early if we already found at least 1 high-confidence official/mirror PDF (never stop on a lone Mouser hit!)
      if (merged.some((c) => c.score >= 7)) {
        break;
      }
    } catch {
      continue;
    }
  }

  // 1-hop HTML-to-PDF discovery when no high-confidence direct PDF hit was found
  if (!merged.some((c) => c.score >= 7) && htmlPagesToInspect.length > 0) {
    for (const page of htmlPagesToInspect.slice(0, 2)) {
      try {
        const res = await fetch(page.url, {
          signal: AbortSignal.timeout(6000),
          redirect: 'follow',
          headers: {
            'User-Agent': BROWSER_UA,
            Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8',
          },
        });
        if (!res.ok) continue;
        const ct = (res.headers.get('content-type') || '').toLowerCase();
        const finalPageUrl = res.url || page.url;
        if (ct.includes('application/pdf')) {
          if (!seenUrls.has(finalPageUrl)) {
            seenUrls.add(finalPageUrl);
            merged.push({ vendor: page.vendor, url: finalPageUrl, score: 8 });
          }
          continue;
        }
        if (!ct.includes('html') && !ct.includes('text/')) continue;
        const rawHtml = (await res.text()).slice(0, 512 * 1024);
        const extracted = extractPdfLinksFromHtml(rawHtml, finalPageUrl, mpn);
        for (const pdfUrl of extracted.slice(0, 4)) {
          if (seenUrls.has(pdfUrl)) continue;
          seenUrls.add(pdfUrl);
          let pdfHost = '';
          try {
            pdfHost = new URL(pdfUrl).hostname.toLowerCase();
          } catch {
            continue;
          }
          const trusted = TRUSTED_VENDOR_DOMAINS.find(
            (d) => pdfHost === d.hostPart || pdfHost.endsWith(`.${d.hostPart}`),
          );
          const score = trusted ? (trusted.tier === 'mirror' ? 7 : 9) : 6;
          merged.push({
            vendor: trusted?.vendor ?? page.vendor,
            url: pdfUrl,
            score,
          });
        }
      } catch {
        continue;
      }
    }
  }

  merged.sort((a, b) => b.score - a.score);
  return merged.slice(0, 6).map(({ vendor, url }) => ({ vendor, url }));
}

async function resolveLcscIdsByMpnFallback(mpn: string): Promise<string[]> {
  const variants = buildPartBaseVariants(mpn).slice(0, 2);
  if (variants.length === 0) return [];
  const found: string[] = [];
  const seen = new Set<string>();
  const addId = (id: string) => {
    const norm = normalizeLcscId(id);
    if (!norm || !LCSC_ID_RE.test(norm) || seen.has(norm)) return;
    seen.add(norm);
    found.push(norm);
  };

  // 1. Local SQLite catalog (0ms)
  try {
    const store = getLcscCatalogStore();
    for (const term of variants) {
      const qr = store.queryCatalog({ query: term, limit: 6 });
      const upperTerm = term.toUpperCase();
      for (const item of qr.results) {
        const modelUp = (item.model || '').trim().toUpperCase();
        if (modelUp && (modelUp === upperTerm || modelUp.startsWith(upperTerm))) {
          addId(item.lcsc_id);
        }
      }
      if (found.length >= 2) break;
    }
  } catch {
    // ignore local store lookup error
  }

  // 2. Domestic official pro.lceda.cn search fallback
  if (found.length < 2) {
    for (const term of variants) {
      try {
        const res = await fetch(
          `https://pro.lceda.cn/api/eda/product/search?keyword=${encodeURIComponent(term)}&pageSize=6&currPage=1`,
          {
            headers: { 'User-Agent': BROWSER_UA, Referer: 'https://pro.lceda.cn/' },
            signal: AbortSignal.timeout(5000),
          },
        );
        if (!res.ok) continue;
        const json = (await res.json()) as { result?: { productList?: Array<Record<string, unknown>> } };
        const upperTerm = term.toUpperCase();
        for (const raw of json.result?.productList ?? []) {
          const parsed = parseProLcedaProduct(raw);
          if (!parsed) continue;
          const modelUp = (parsed.mpn || '').trim().toUpperCase();
          if (modelUp && (modelUp === upperTerm || modelUp.startsWith(upperTerm))) {
            addId(parsed.code);
          }
        }
        if (found.length >= 2) break;
      } catch {
        continue;
      }
    }
  }
  return found.slice(0, 3);
}

function extractDetailPdfCandidates(detail: Record<string, unknown> | null): OfficialPdfCandidate[] {
  if (!detail) return [];
  const urls: string[] = [];
  if (Array.isArray(detail.pdfUrls)) {
    for (const u of detail.pdfUrls) {
      if (typeof u === 'string' && /^https?:\/\//i.test(u.trim())) urls.push(u.trim());
    }
  }
  if (typeof detail.pdfUrl === 'string' && /^https?:\/\//i.test(detail.pdfUrl.trim())) {
    urls.push(detail.pdfUrl.trim());
  }
  const seen = new Set<string>();
  const out: OfficialPdfCandidate[] = [];
  for (const u of urls) {
    if (seen.has(u)) continue;
    seen.add(u);
    const vendor = u.includes('jlcpcb.com/api/file/') ? 'JLCPCB' : 'LCSC';
    out.push({ vendor, url: u });
  }
  return out;
}

async function resolveMpnFallback(
  lcscId: string,
  bridge?: EdaBridge,
): Promise<{ mpn: string; brand: string }> {
  if (bridge?.getContext().connected) {
    try {
      const found = await bridge.callEda('lib_Device.getByLcscIds', [[lcscId]], 5000);
      if (Array.isArray(found) && found.length > 0) {
        const item = found[0] as Record<string, unknown>;
        const other =
          item.otherProperty && typeof item.otherProperty === 'object'
            ? (item.otherProperty as Record<string, unknown>)
            : null;
        const candidate =
          (typeof item.manufacturerId === 'string' && item.manufacturerId.trim()) ||
          (typeof other?.['Manufacturer Part'] === 'string' && other['Manufacturer Part'].trim()) ||
          (typeof item.name === 'string' && item.name.trim()) ||
          '';
        const brand =
          (typeof other?.['Manufacturer'] === 'string' && other['Manufacturer'].trim()) ||
          (typeof item.manufacturer === 'string' && item.manufacturer.trim()) ||
          '';
        if (candidate) return { mpn: candidate, brand };
      }
    } catch {
      // ignore bridge failure and try jlcsearch fallback
    }
  }
  // 先查本地官方参数库（0ms）
  try {
    const localPart = getLcscCatalogStore().getPart(lcscId);
    if (localPart && localPart.model) {
      return { mpn: localPart.model, brand: localPart.brand || '' };
    }
  } catch {
    // ignore
  }
  // 国内官方主站 pro.lceda.cn 兜底解析 MPN 与品牌（彻底不依赖海外 jlcsearch）
  try {
    const res = await fetch(
      `https://pro.lceda.cn/api/eda/product/search?keyword=${encodeURIComponent(lcscId)}&pageSize=3&currPage=1`,
      {
        headers: { 'User-Agent': BROWSER_UA, Referer: 'https://pro.lceda.cn/' },
        signal: AbortSignal.timeout(5000),
      },
    );
    if (!res.ok) return { mpn: '', brand: '' };
    const json = (await res.json()) as { result?: { productList?: Array<Record<string, unknown>> } };
    for (const raw of json.result?.productList ?? []) {
      const parsed = parseProLcedaProduct(raw);
      if (parsed && parsed.code === lcscId && parsed.mpn) {
        return { mpn: parsed.mpn, brand: parsed.brand || '' };
      }
    }
  } catch {
    // ignore
  }
  return { mpn: '', brand: '' };
}

const NON_PDF_EXPLICIT_URL_EXTS = new Set([
  'json',
  'html',
  'htm',
  'txt',
  'md',
  'markdown',
  'yaml',
  'yml',
  'xml',
  'csv',
  'tsv',
  'js',
  'mjs',
  'cjs',
  'ts',
  'tsx',
  'css',
  'png',
  'jpg',
  'jpeg',
  'gif',
  'webp',
  'svg',
  'dts',
  'dtsi',
  'h',
  'c',
  'cpp',
  'py',
  'sh',
  'zip',
  'tar',
  'gz',
]);

export function detectNonPdfExplicitUrl(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl.trim());
    const match = /\.([a-z0-9]{1,10})$/i.exec(parsed.pathname);
    if (!match) return null;
    const ext = match[1].toLowerCase();
    return NON_PDF_EXPLICIT_URL_EXTS.has(ext) ? `.${ext}` : null;
  } catch {
    return null;
  }
}

export function deriveExplicitPdfUrlFileKey(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  const hash = crypto.createHash('sha1').update(trimmed).digest('hex').slice(0, 8);
  let stem = 'doc';
  try {
    const parsed = new URL(trimmed);
    const segments = parsed.pathname.split('/').filter(Boolean);
    const last = segments[segments.length - 1] ?? '';
    const cleaned = last
      .replace(/\.pdf$/i, '')
      .replace(/[^a-zA-Z0-9._-]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 32);
    if (cleaned) stem = cleaned;
  } catch {
    // keep default 'doc'
  }
  return `url_${stem}_${hash}`;
}

export async function fetchDatasheet(
  projectDir: string,
  input: string | FetchDatasheetOptions,
  legacyPdfUrl?: string,
  bridge?: EdaBridge,
): Promise<FetchDatasheetResult> {
  const opts: FetchDatasheetOptions =
    typeof input === 'string'
      ? { lcsc_id: input, pdf_url: legacyPdfUrl }
      : input;

  const rawLcsc = (opts.lcsc_id ?? '').trim();
  const explicitUrl = opts.pdf_url?.trim() || '';
  const hasExplicitUrl = Boolean(explicitUrl && /^https?:\/\//i.test(explicitUrl));
  const preferOfficial = Boolean(opts.prefer_official);

  const isLcscCode = LCSC_ID_RE.test(normalizeLcscId(rawLcsc));
  const normalizedLcsc = isLcscCode ? normalizeLcscId(rawLcsc) : '';
  let mpn = (opts.mpn ?? '').trim() || (!isLcscCode ? rawLcsc : '');

  if (hasExplicitUrl) {
    const nonPdfExt = detectNonPdfExplicitUrl(explicitUrl);
    if (nonPdfExt) {
      return {
        ok: false,
        lcsc_id: normalizedLcsc || '',
        ...(mpn ? { mpn } : {}),
        error: `pdf_url 指向非 PDF 文件 (${nonPdfExt})，fetch_datasheet 仅支持下载 PDF 数据手册；读取 JSON/网页/代码原文请改用 web_search(fetch_urls=["${explicitUrl}"])（超长文本会自动落盘至 saved_path 供 read 分段读取）。`,
      };
    }
  }

  const fileKeyBase = (
    normalizedLcsc ||
    mpn ||
    (hasExplicitUrl ? deriveExplicitPdfUrlFileKey(explicitUrl) : 'datasheet')
  )
    .replace(/[^a-zA-Z0-9._-]+/g, '_')
    .slice(0, 64);
  const fileKey = preferOfficial && normalizedLcsc ? `${fileKeyBase}_official` : fileKeyBase;

  if (!normalizedLcsc && !mpn && !hasExplicitUrl) {
    return {
      ok: false,
      lcsc_id: '',
      error: '请提供立创 lcsc_id（如 C47773）、芯片型号 mpn（如 TPS61023 / STM32F103C8），或直链 pdf_url',
    };
  }

  const outDir = path.join(projectDir, '.eda-agent', 'datasheets');
  await fs.mkdir(outDir, { recursive: true });
  const localPath = path.join(outDir, `${fileKey}.pdf`);
  const normalizedPath = localPath.replace(/\\/g, '/');

  let cached = false;
  let sizeKb = 0;
  let sourceLabel: string | undefined;
  let sourceUrl: string | undefined;

  try {
    const stat = await fs.stat(localPath);
    if (stat.size > 1024) {
      cached = true;
      sizeKb = Math.round(stat.size / 1024);
      sourceLabel = 'local-cache';
    }
  } catch {
    // not cached yet
  }

  if (!cached) {
    const candidates: OfficialPdfCandidate[] = [];
    const seenUrls = new Set<string>();
    const addCandidate = (c: OfficialPdfCandidate) => {
      if (seenUrls.has(c.url)) return;
      seenUrls.add(c.url);
      candidates.push(c);
    };

    if (hasExplicitUrl) {
      addCandidate({ vendor: 'explicit_url', url: explicitUrl });
    }

    // Fetch LCSC (wmsc) + JLCPCB details in parallel with TTL cache & retry so transient TLS resets never drop PDF URLs
    const lcscCandidates: OfficialPdfCandidate[] = [];
    const seenLcscUrls = new Set<string>();
    const detailErrors: string[] = [];
    let brand = '';
    let checkedWmsc = false;
    let checkedJlcpcb = false;

    const absorbDetail = (detail: Record<string, unknown> | null) => {
      if (!detail) return;
      if (!mpn && typeof detail.productModel === 'string' && detail.productModel.trim()) {
        mpn = detail.productModel.trim();
      }
      if (!brand && typeof detail.brandNameEn === 'string' && detail.brandNameEn.trim()) {
        brand = detail.brandNameEn.trim();
      }
      for (const c of extractDetailPdfCandidates(detail)) {
        if (seenLcscUrls.has(c.url)) continue;
        seenLcscUrls.add(c.url);
        lcscCandidates.push(c);
      }
    };

    if (normalizedLcsc && !hasExplicitUrl) {
      const cachedDetail = getCachedPartDetail(normalizedLcsc);
      if (cachedDetail) {
        checkedWmsc = cachedDetail.hasWmsc;
        checkedJlcpcb = cachedDetail.hasJlcpcb;
        absorbDetail(cachedDetail.detail);
      }

      // If cache missed or had no PDF URL, query unchecked sources (wmsc & jlcpcb) in parallel with retry!
      if (lcscCandidates.length === 0) {
        const [wmscRes, jlcRes] = await Promise.all([
          !checkedWmsc
            ? fetchWmscLcscDetailWithDiag(normalizedLcsc, 3)
            : Promise.resolve({ detail: null as Record<string, unknown> | null, error: undefined }),
          !checkedJlcpcb
            ? fetchJlcpcbDetailWithDiag(normalizedLcsc, 2)
            : Promise.resolve({ detail: null as Record<string, unknown> | null, error: undefined }),
        ]);
        if (!checkedWmsc) {
          checkedWmsc = true;
          if (wmscRes.detail) absorbDetail(wmscRes.detail);
          else if (wmscRes.error) detailErrors.push(wmscRes.error);
        }
        if (!checkedJlcpcb) {
          checkedJlcpcb = true;
          if (jlcRes.detail) absorbDetail(jlcRes.detail);
          else if (jlcRes.error) detailErrors.push(jlcRes.error);
        }
      }

      // Last-resort MPN + brand resolution via local EDA library / jlcsearch when MPN is missing or mirror PDFs are unavailable
      if (!mpn || (lcscCandidates.length === 0 && !brand)) {
        const fb = await resolveMpnFallback(normalizedLcsc, bridge);
        if (!mpn && fb.mpn) mpn = fb.mpn;
        if (!brand && fb.brand) brand = fb.brand;
      }
    }

    if (!preferOfficial) {
      for (const c of lcscCandidates) addCandidate(c);
    }

    // Add fast deterministic vendor official PDF URLs (brand-aware to avoid false guesses on generic TVS/passives)
    if (mpn && !hasExplicitUrl) {
      for (const c of buildOfficialDirectPdfCandidates(mpn, brand)) addCandidate(c);
    }

    // If preferOfficial was set, still keep LCSC/JLCPCB PDF as a safe fallback after official URLs
    if (preferOfficial) {
      for (const c of lcscCandidates) addCandidate(c);
    }

    let downloadedBuf: Buffer | null = null;
    const errors: string[] = [];

    for (const c of candidates) {
      const isMirror = c.vendor === 'LCSC' || c.vendor === 'JLCPCB' || c.vendor === 'explicit_url';
      const res = await tryDownloadValidPdf(
        c.url,
        isMirror ? 16000 : 12000,
        0,
        { maxAttempts: 2, retryOn5xx: isMirror },
      );
      if (res.ok) {
        downloadedBuf = res.buf;
        sourceLabel = c.vendor;
        sourceUrl = res.resolvedUrl || c.url;
        break;
      }
      errors.push(`${c.vendor}: ${res.reason}`);
    }

    // If cached single-side PDF failed (e.g. datasheet.lcsc.com transient error) and the other mirror wasn't queried yet, try it now
    if (!downloadedBuf && normalizedLcsc && !hasExplicitUrl && (!checkedWmsc || !checkedJlcpcb)) {
      const [wmscExtra, jlcExtra] = await Promise.all([
        !checkedWmsc
          ? fetchWmscLcscDetailWithDiag(normalizedLcsc, 2)
          : Promise.resolve({ detail: null as Record<string, unknown> | null, error: undefined }),
        !checkedJlcpcb
          ? fetchJlcpcbDetailWithDiag(normalizedLcsc, 2)
          : Promise.resolve({ detail: null as Record<string, unknown> | null, error: undefined }),
      ]);
      if (wmscExtra.error) detailErrors.push(wmscExtra.error);
      if (jlcExtra.error) detailErrors.push(jlcExtra.error);
      const extraCandidates = [
        ...extractDetailPdfCandidates(wmscExtra.detail),
        ...extractDetailPdfCandidates(jlcExtra.detail),
      ];
      for (const c of extraCandidates) {
        if (seenUrls.has(c.url)) continue;
        seenUrls.add(c.url);
        const res = await tryDownloadValidPdf(c.url, 16000, 0, { maxAttempts: 2, retryOn5xx: true });
        if (res.ok) {
          downloadedBuf = res.buf;
          sourceLabel = c.vendor;
          sourceUrl = res.resolvedUrl || c.url;
          break;
        }
        errors.push(`${c.vendor}: ${res.reason}`);
      }
    }

    // Final fallback: discover official PDF URL via unifiedWebSearch for other vendors
    // (Renesas, Microchip, Infineon, Sensirion, Bosch, Rohm, Vishay, MPS, GigaDevice, SGMICRO, Winbond, Semtech, etc.)
    if (!downloadedBuf && mpn && !hasExplicitUrl) {
      const searched = await discoverOfficialPdfViaWebSearch(mpn);
      for (const c of searched) {
        if (seenUrls.has(c.url)) continue;
        seenUrls.add(c.url);
        const res = await tryDownloadValidPdf(c.url, 15000, 0, { maxAttempts: 2, retryOn5xx: false });
        if (res.ok) {
          downloadedBuf = res.buf;
          sourceLabel = `official-search:${c.vendor}`;
          sourceUrl = res.resolvedUrl || c.url;
          break;
        }
        errors.push(`${c.vendor}: ${res.reason}`);
      }
    }

    // Pure-MPN LCSC fallback: when caller only passed `mpn` (no `lcsc_id`) and official/web sources all failed,
    // resolve a matching LCSC C-number from local catalog / pro.lceda.cn and try LCSC/JLCPCB PDF mirrors.
    if (!downloadedBuf && !normalizedLcsc && mpn && !hasExplicitUrl && !preferOfficial) {
      const resolvedLcscIds = await resolveLcscIdsByMpnFallback(mpn);
      for (const fbLcsc of resolvedLcscIds) {
        const [wmscFb, jlcFb] = await Promise.all([
          fetchWmscLcscDetailWithDiag(fbLcsc, 2),
          fetchJlcpcbDetailWithDiag(fbLcsc, 2),
        ]);
        const fbCandidates = [
          ...extractDetailPdfCandidates(wmscFb.detail),
          ...extractDetailPdfCandidates(jlcFb.detail),
        ];
        for (const c of fbCandidates) {
          if (seenUrls.has(c.url)) continue;
          seenUrls.add(c.url);
          const res = await tryDownloadValidPdf(c.url, 16000, 0, { maxAttempts: 2, retryOn5xx: true });
          if (res.ok) {
            downloadedBuf = res.buf;
            sourceLabel = `${c.vendor}(${fbLcsc})`;
            sourceUrl = res.resolvedUrl || c.url;
            break;
          }
          errors.push(`${c.vendor}(${fbLcsc}): ${res.reason}`);
        }
        if (downloadedBuf) break;
      }
    }

    if (!downloadedBuf) {
      const allReasons = Array.from(new Set([...errors, ...detailErrors])).slice(0, 5);
      return {
        ok: false,
        lcsc_id: normalizedLcsc || fileKey,
        ...(mpn ? { mpn } : {}),
        error: `未能获取有效 PDF 数据手册（已尝试 ${allReasons.join('；') || '无可用来源'}）`,
      };
    }

    await fs.writeFile(localPath, downloadedBuf);
    sizeKb = Math.round(downloadedBuf.length / 1024);
  }

  const nav = await extractPdfNavigation(localPath);
  const nextStepHint =
    '请按 key_sections/outline 页码定向调用 mcp__pdf_reader__read(source, pages="1-3") 读参数表；如需渲染指定页高清原图核验 Pinout/典型电路，请调用 mcp__pdf_reader__inspect(operation="render_page", sources=[{path: local_path, pages: [页码]}], include_image=true)（注意页码写在 sources[0].pages 里，不要传给 sample_pages）。';

  return {
    ok: true,
    lcsc_id: normalizedLcsc || fileKey,
    ...(mpn ? { mpn } : {}),
    ...(sourceLabel ? { source: sourceLabel } : {}),
    ...(sourceUrl ? { source_url: sourceUrl } : {}),
    local_path: normalizedPath,
    size_kb: sizeKb,
    cached,
    ...nav,
    next_step_hint: nextStepHint,
  };
}
