import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { promisify } from 'node:util';
import type { EdaBridge } from '../bridge/edaBridge.js';
import { formatCompactPinLabels, getSymbolGeometry } from './edaGeometry.js';
import { unifiedWebSearch } from './searchProvider.js';

const execFileAsync = promisify(execFile);
const require = createRequire(import.meta.url);

export type LibraryTier = 'basic' | 'preferred' | 'extended' | 'unknown';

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
  summary?: string;
  params: Record<string, string>;
}

export interface SearchPartsOptions {
  query?: string;
  lcsc_ids?: string[];
  package?: string;
  basic_only?: boolean;
  in_stock_only?: boolean;
  limit?: number;
  inspect_eda_lib?: boolean;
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

async function fetchJlcpcbDetail(lcscId: string): Promise<Record<string, unknown> | null> {
  try {
    const res = await fetch(
      `https://cart.jlcpcb.com/shoppingCart/smtGood/getComponentDetail?componentCode=${encodeURIComponent(lcscId)}`,
      {
        signal: AbortSignal.timeout(8000),
        headers: { 'User-Agent': 'Mozilla/5.0' },
      },
    );
    if (!res.ok) return null;
    const json = (await res.json()) as { code?: number; data?: Record<string, unknown> | null };
    if (!json.data || typeof json.data !== 'object') return null;
    return normalizeJlcpcbDetail(json.data);
  } catch {
    return null;
  }
}

async function fetchWmscLcscDetail(lcscId: string): Promise<Record<string, unknown> | null> {
  try {
    const res = await fetch(
      `https://wmsc.lcsc.com/ftps/wm/product/detail?productCode=${encodeURIComponent(lcscId)}`,
      {
        signal: AbortSignal.timeout(8000),
        headers: { 'User-Agent': 'Mozilla/5.0' },
      },
    );
    if (!res.ok) return null;
    const json = (await res.json()) as { result?: Record<string, unknown> | null };
    return json.result ? { ...json.result, _detailSource: 'wmsc' } : null;
  } catch {
    return null;
  }
}

async function fetchLcscDetail(lcscId: string): Promise<Record<string, unknown> | null> {
  const wmsc = await fetchWmscLcscDetail(lcscId);
  if (wmsc) return wmsc;
  return fetchJlcpcbDetail(lcscId);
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
      return normalizeLcscId(c);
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
  const intro =
    (detail && typeof detail.productIntroEn === 'string' && detail.productIntroEn.trim()) ||
    (detail && typeof detail.productDescEn === 'string' && detail.productDescEn.trim()) ||
    seedDesc?.trim() ||
    '';
  if (!intro) return undefined;
  return intro.length > 140 ? `${intro.slice(0, 137)}...` : intro;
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

    const [edaRes, jlcRes] = await Promise.allSettled([
      edaConnected
        ? bridge.callEda('lib_Device.search', [searchQueryWithPkg], 7000)
        : Promise.resolve(null),
      fetch(
        `https://jlcsearch.tscircuit.com/api/search?q=${encodeURIComponent(searchQueryWithPkg)}&limit=${jlcFetchLimit}`,
        { signal: AbortSignal.timeout(7000) },
      ).then((r) => (r.ok ? r.json() : null)),
    ]);

    if (edaRes.status === 'fulfilled' && Array.isArray(edaRes.value)) {
      for (const item of (edaRes.value as Array<Record<string, unknown>>).slice(0, edaFetchLimit)) {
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

    if (jlcRes.status === 'fulfilled' && jlcRes.value && typeof jlcRes.value === 'object') {
      const comps = (jlcRes.value as { components?: Array<Record<string, unknown>> }).components ?? [];
      for (const c of comps) {
        if (c.lcsc == null) continue;
        const code = normalizeLcscId(String(c.lcsc));
        const existing = candidateMap.get(code);
        const isBasic = typeof c.is_basic === 'boolean' ? c.is_basic : undefined;
        const isPreferred = typeof c.is_preferred === 'boolean' ? c.is_preferred : undefined;
        const desc = typeof c.description === 'string' ? c.description : undefined;
        if (existing) {
          if (typeof c.stock === 'number' && existing.stock == null) existing.stock = c.stock;
          if (typeof c.mfr === 'string' && !existing.mpn) existing.mpn = c.mfr;
          if (typeof c.package === 'string' && !existing.package) existing.package = c.package;
          if (isBasic !== undefined) existing.isBasic = isBasic;
          if (isPreferred !== undefined) existing.isPreferred = isPreferred;
          if (desc && !existing.description) existing.description = desc;
        } else {
          candidateMap.set(code, {
            lcscId: code,
            mpn: typeof c.mfr === 'string' ? c.mfr : undefined,
            package: typeof c.package === 'string' ? c.package : undefined,
            stock: typeof c.stock === 'number' ? c.stock : undefined,
            isBasic,
            isPreferred,
            description: desc,
          });
        }
      }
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

  // Verify real EDA library device & footprint for seeds missing EDA info
  if (edaConnected) {
    const missingEda = seeds.filter((s) => !s.edaDeviceUuid).map((s) => s.lcscId);
    if (missingEda.length > 0) {
      try {
        const found = await bridge.callEda('lib_Device.getByLcscIds', [missingEda], 7000);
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
        // Leave hasEdaFootprint undefined if EDA RPC fails
      }
    }
  }

  const compactMode = isBatchMode && seeds.length > 3;
  const maxParams = compactMode ? 4 : 8;
  const shouldInspectPins =
    edaConnected &&
    (Boolean(opts.inspect_eda_lib) ||
      (!isBatchMode && LCSC_ID_RE.test(trimmedQuery)) ||
      (isBatchMode && seeds.length <= 6));

  // Enrich candidates in parallel from LCSC live detail endpoint
  const enriched = await Promise.all(
    seeds.map(async (seed): Promise<{ seed: CandidateSeed; found: boolean; item: PartSearchResult }> => {
      const detail = await fetchLcscDetail(seed.lcscId);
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

      let edaSymbolPins: string[] | undefined;
      if (shouldInspectPins && seed.edaSymbolUuid) {
        edaSymbolPins = await tryInspectEdaSymbolPins(
          bridge,
          seed.edaSymbolUuid,
          seed.edaLibraryUuid,
        );
      }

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
          has_eda_footprint: edaConnected ? Boolean(seed.hasEdaFootprint) : null,
          ...(seed.edaDeviceUuid ? { eda_device_uuid: seed.edaDeviceUuid } : {}),
          ...(seed.edaFootprintName && seed.edaFootprintName !== pkg
            ? { eda_footprint_name: seed.edaFootprintName }
            : {}),
          ...(edaSymbolPins ? { eda_symbol_pins: edaSymbolPins } : {}),
          has_datasheet: Boolean(detail && typeof detail.pdfUrl === 'string' && detail.pdfUrl),
          ...(summary ? { summary } : {}),
          params: detail ? extractParams(detail, maxParams) : {},
        },
      };
    }),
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
    results = results.slice(0, cappedLimit);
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

function resolveAnymdBinPath(): string | null {
  try {
    return require.resolve('@sylphx/pdf-reader-mcp/bin/pdf-reader-mcp.js');
  } catch {
    return null;
  }
}

async function extractPdfNavigation(localPath: string): Promise<{
  page_count?: number;
  key_sections?: DatasheetSectionHint[];
  outline?: string[];
}> {
  const binPath = resolveAnymdBinPath();
  if (!binPath) return {};

  try {
    const { stdout } = await execFileAsync(
      process.execPath,
      [binPath, 'outline', localPath, '--format', 'json'],
      { timeout: 6000, maxBuffer: 2 * 1024 * 1024 },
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

const TRUSTED_VENDOR_DOMAINS: ReadonlyArray<{ vendor: string; hostPart: string }> = [
  { vendor: 'TI', hostPart: 'ti.com' },
  { vendor: 'ST', hostPart: 'st.com' },
  { vendor: 'ADI', hostPart: 'analog.com' },
  { vendor: 'NXP', hostPart: 'nxp.com' },
  { vendor: 'Nexperia', hostPart: 'nexperia.com' },
  { vendor: 'onsemi', hostPart: 'onsemi.com' },
  { vendor: 'Diodes', hostPart: 'diodes.com' },
  { vendor: 'Espressif', hostPart: 'espressif.com' },
  { vendor: 'Microchip', hostPart: 'microchip.com' },
  { vendor: 'Infineon', hostPart: 'infineon.com' },
  { vendor: 'Sensirion', hostPart: 'sensirion.com' },
  { vendor: 'Bosch', hostPart: 'bosch-sensortec.com' },
  { vendor: 'Rohm', hostPart: 'rohm.com' },
  { vendor: 'Vishay', hostPart: 'vishay.com' },
  { vendor: 'MPS', hostPart: 'monolithicpower.com' },
  { vendor: 'Richtek', hostPart: 'richtek.com' },
  { vendor: 'Winbond', hostPart: 'winbond.com' },
  { vendor: 'Semtech', hostPart: 'semtech.com' },
  { vendor: 'GigaDevice', hostPart: 'gigadevice.com' },
  { vendor: 'SGMICRO', hostPart: 'sg-micro.com' },
  { vendor: 'WCH', hostPart: 'wch.cn' },
  { vendor: 'LCSC', hostPart: 'datasheet.lcsc.com' },
];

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
 */
function buildOfficialDirectPdfCandidates(mpn: string): OfficialPdfCandidate[] {
  const variants = buildPartBaseVariants(mpn);
  if (variants.length === 0) return [];
  const upper = mpn.trim().toUpperCase();
  const out: OfficialPdfCandidate[] = [];
  const seen = new Set<string>();
  const add = (vendor: string, url: string) => {
    if (seen.has(url)) return;
    seen.add(url);
    out.push({ vendor, url });
  };

  // TI: TPS, TLV, LM, INA, SN74, TXS, TXB, OPA, ADS, BQ, TMP, MSP, DRV, UCC, CSD, ISO, LP59, LP29, REF, TCA, PCF, CD40, CD74, TPD
  if (/^(TPS|TLV|LM|INA|SN74|SN65|TXS|TXB|OPA|ADS|BQ|TMP|MSP|DRV|UCC|CSD|ISO|LP59|LP29|LP38|REF|TCA|CD40|CD74|TPD|THS|DAC|ADC|XTR|AMC|REG|UC\d)/i.test(upper)) {
    for (const v of variants) {
      add('TI', `https://www.ti.com/lit/ds/symlink/${encodeURIComponent(v.toLowerCase())}.pdf`);
    }
  }

  // ST: STM32, STM8, LD1117, LD39, L78, L79, TSV, TSU, USBLC6, STUSB, VL53, LSM6, LIS2, LIS3, M24, L298, VND, STPS
  if (/^(STM32|STM8|LD1117|LD39|L78|L79|TSV|TSU|USBLC6|STUSB|VL53|LSM6|LIS2|LIS3|M24|L298|STPS|SMBJ|SMAJ|ESDALC)/i.test(upper)) {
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
  if (/^(PESD|PMEG|PMV|PMN|PMP|74LVC|74HC|74AHC|74AUP|BAS|BAV|BAT|BSS|2N7002|PDTC|BC8|BZX|NX\d)/i.test(upper)) {
    for (const v of variants) {
      add(
        'Nexperia',
        `https://assets.nexperia.com/documents/data-sheet/${encodeURIComponent(v.toUpperCase())}.pdf`,
      );
    }
  }

  // onsemi: NCP*, NCV*, MC*, MBR*, MMBT*, FDN*, FDS*, FQP*, NTD*, CAT24*, FAN*, FUSB*, 2N7002*
  if (/^(NCP|NCV|MC\d|MBR|MMBT|FDN|FDS|FQP|NTD|CAT24|FAN|FUSB|NL\d|2N7002|BAS|BAV|BAT|BSS)/i.test(upper)) {
    for (const v of variants) {
      add(
        'onsemi',
        `https://www.onsemi.com/pdf/datasheet/${encodeURIComponent(v.toLowerCase())}-d.pdf`,
      );
    }
  }

  // Diodes Inc: AP2*, AP6*, AP7*, DMG*, DMN*, DMP*, PAM*, PI3*, PI5*, AL88*, B340*, B540*, SS14*, SS34*, S1M*
  if (/^(AP2|AP3|AP6|AP7|DMG|DMN|DMP|PAM|PI3|PI5|AL88|ZXM|DMT|B[1-5]\d0|SS[1-5]\d)/i.test(upper)) {
    for (const v of variants) {
      add('Diodes', `https://www.diodes.com/assets/Datasheets/${encodeURIComponent(v.toUpperCase())}.pdf`);
    }
  }

  return out;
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
  timeoutMs = 20000,
  depth = 0,
): Promise<{ ok: true; buf: Buffer; resolvedUrl?: string } | { ok: false; reason: string }> {
  try {
    const res = await fetch(url, {
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'follow',
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36',
        Accept: 'application/pdf,*/*;q=0.8',
      },
    });
    if (!res.ok) return { ok: false, reason: `HTTP ${res.status}` };
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length >= 512 && buf.subarray(0, 5).toString('utf8').startsWith('%PDF-')) {
      return { ok: true, buf, resolvedUrl: res.url || url };
    }
    if (depth === 0) {
      const jsRedirect = extractJsPdfRedirectUrl(buf);
      if (jsRedirect && jsRedirect !== url) {
        return tryDownloadValidPdf(jsRedirect, timeoutMs, 1);
      }
    }
    return { ok: false, reason: '返回内容不是有效的 PDF 文件' };
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
}

async function discoverOfficialPdfViaWebSearch(mpn: string): Promise<OfficialPdfCandidate[]> {
  const searchTerms = buildPartBaseVariants(mpn).slice(0, 2);
  if (searchTerms.length === 0) return [];

  for (const term of searchTerms) {
    try {
      const res = await unifiedWebSearch({
        query: `${term} datasheet pdf`,
        limit: 8,
      });
      if (!res.ok || res.results.length === 0) continue;

      const scored: Array<OfficialPdfCandidate & { score: number }> = [];
      for (const r of res.results) {
        const url = r.url?.trim();
        if (!url || !/^https?:\/\//i.test(url)) continue;
        let host = '';
        try {
          host = new URL(url).hostname.toLowerCase();
        } catch {
          continue;
        }
        const lowerUrl = url.toLowerCase();
        const isDirectPdf =
          lowerUrl.endsWith('.pdf') ||
          lowerUrl.includes('.pdf?') ||
          lowerUrl.includes('/lit/ds/') ||
          lowerUrl.includes('/resource/en/datasheet/');
        if (!isDirectPdf) continue;

        const trusted = TRUSTED_VENDOR_DOMAINS.find((d) => host === d.hostPart || host.endsWith(`.${d.hostPart}`));
        scored.push({
          vendor: trusted?.vendor ?? host,
          url,
          score: trusted ? 10 : 1,
        });
      }
      if (scored.length > 0) {
        scored.sort((a, b) => b.score - a.score);
        return scored.slice(0, 4).map(({ vendor, url }) => ({ vendor, url }));
      }
    } catch {
      continue;
    }
  }
  return [];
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

async function resolveMpnFallback(lcscId: string, bridge?: EdaBridge): Promise<string> {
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
        if (candidate) return candidate;
      }
    } catch {
      // ignore bridge failure and try jlcsearch fallback
    }
  }
  try {
    const res = await fetch(
      `https://jlcsearch.tscircuit.com/api/search?q=${encodeURIComponent(lcscId)}&limit=3`,
      { signal: AbortSignal.timeout(5000) },
    );
    if (!res.ok) return '';
    const json = (await res.json()) as { components?: Array<Record<string, unknown>> };
    for (const c of json.components ?? []) {
      if (c.lcsc != null && normalizeLcscId(String(c.lcsc)) === lcscId && typeof c.mfr === 'string' && c.mfr.trim()) {
        return c.mfr.trim();
      }
    }
  } catch {
    // ignore
  }
  return '';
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

  const fileKeyBase = (normalizedLcsc || mpn || 'datasheet')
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

    // Fetch LCSC (wmsc -> JLCPCB fallback) detail if C-number provided
    let lcscCandidates: OfficialPdfCandidate[] = [];
    let checkedJlcpcb = false;
    if (normalizedLcsc && !hasExplicitUrl) {
      const detail = await fetchLcscDetail(normalizedLcsc);
      if (detail) {
        if (detail._detailSource === 'jlcpcb') checkedJlcpcb = true;
        if (!mpn && typeof detail.productModel === 'string' && detail.productModel.trim()) {
          mpn = detail.productModel.trim();
        }
        lcscCandidates.push(...extractDetailPdfCandidates(detail));
      }
      // If wmsc detail existed but lacked a pdfUrl, also query JLCPCB component detail
      if (!checkedJlcpcb && lcscCandidates.length === 0) {
        checkedJlcpcb = true;
        const jlcDetail = await fetchJlcpcbDetail(normalizedLcsc);
        if (jlcDetail) {
          if (!mpn && typeof jlcDetail.productModel === 'string' && jlcDetail.productModel.trim()) {
            mpn = jlcDetail.productModel.trim();
          }
          lcscCandidates.push(...extractDetailPdfCandidates(jlcDetail));
        }
      }
      // Last-resort MPN resolution via local EDA library / jlcsearch so official PDF fallback still works
      if (!mpn) {
        mpn = await resolveMpnFallback(normalizedLcsc, bridge);
      }
    }

    if (!preferOfficial) {
      for (const c of lcscCandidates) addCandidate(c);
    }

    // Add fast deterministic vendor official PDF URLs (TI/ST/ADI/NXP/Nexperia/onsemi/Diodes/Espressif)
    if (mpn && !hasExplicitUrl) {
      for (const c of buildOfficialDirectPdfCandidates(mpn)) addCandidate(c);
    }

    // If preferOfficial was set, still keep LCSC/JLCPCB PDF as a safe fallback after official URLs
    if (preferOfficial) {
      for (const c of lcscCandidates) addCandidate(c);
    }

    let downloadedBuf: Buffer | null = null;
    const errors: string[] = [];

    for (const c of candidates) {
      const res = await tryDownloadValidPdf(
        c.url,
        c.vendor === 'LCSC' || c.vendor === 'JLCPCB' ? 22000 : 12000,
      );
      if (res.ok) {
        downloadedBuf = res.buf;
        sourceLabel = c.vendor;
        sourceUrl = res.resolvedUrl || c.url;
        break;
      }
      errors.push(`${c.vendor}: ${res.reason}`);
    }

    // If LCSC wmsc PDF failed (e.g. datasheet.lcsc.com transient timeout) and JLCPCB hasn't been tried yet, try JLCPCB now
    if (!downloadedBuf && normalizedLcsc && !hasExplicitUrl && !checkedJlcpcb) {
      const jlcDetail = await fetchJlcpcbDetail(normalizedLcsc);
      for (const c of extractDetailPdfCandidates(jlcDetail)) {
        if (seenUrls.has(c.url)) continue;
        seenUrls.add(c.url);
        const res = await tryDownloadValidPdf(c.url, 22000);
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
    // (Microchip, Infineon, Sensirion, Bosch, Rohm, Vishay, MPS, GigaDevice, SGMICRO, Winbond, Semtech, etc.)
    if (!downloadedBuf && mpn && !hasExplicitUrl) {
      const searched = await discoverOfficialPdfViaWebSearch(mpn);
      for (const c of searched) {
        if (seenUrls.has(c.url)) continue;
        seenUrls.add(c.url);
        const res = await tryDownloadValidPdf(c.url, 15000);
        if (res.ok) {
          downloadedBuf = res.buf;
          sourceLabel = `official-search:${c.vendor}`;
          sourceUrl = res.resolvedUrl || c.url;
          break;
        }
        errors.push(`${c.vendor}: ${res.reason}`);
      }
    }

    if (!downloadedBuf) {
      return {
        ok: false,
        lcsc_id: normalizedLcsc || fileKey,
        ...(mpn ? { mpn } : {}),
        error: `未能获取有效 PDF 数据手册（已尝试 ${errors.slice(0, 4).join('；') || '无可用来源'}）`,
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
