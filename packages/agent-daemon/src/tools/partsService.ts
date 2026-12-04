import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { promisify } from 'node:util';
import type { EdaBridge } from '../bridge/edaBridge.js';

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
  local_path?: string;
  size_kb?: number;
  cached?: boolean;
  page_count?: number;
  key_sections?: DatasheetSectionHint[];
  outline?: string[];
  next_step_hint?: string;
  error?: string;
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

async function fetchLcscDetail(lcscId: string): Promise<Record<string, unknown> | null> {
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
    return json.result ?? null;
  } catch {
    return null;
  }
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

async function tryInspectEdaDevicePins(
  bridge: EdaBridge,
  deviceUuid: string,
  libraryUuid?: string,
): Promise<string[] | undefined> {
  try {
    const detail = (await bridge.callEda(
      'lib_Device.get',
      libraryUuid ? [deviceUuid, libraryUuid] : [deviceUuid],
      3500,
    )) as Record<string, unknown> | null;
    if (!detail || typeof detail !== 'object') return undefined;

    // Look for pin arrays on device or nested symbol metadata (varies across EasyEDA versions)
    const rawPins =
      (Array.isArray(detail.pins) ? detail.pins : null) ??
      (detail.symbol &&
      typeof detail.symbol === 'object' &&
      Array.isArray((detail.symbol as Record<string, unknown>).pins)
        ? ((detail.symbol as Record<string, unknown>).pins as unknown[])
        : null);

    if (!rawPins || rawPins.length === 0) return undefined;

    const formatted = rawPins
      .slice(0, 64)
      .map((p) => {
        if (!p || typeof p !== 'object') return '';
        const rec = p as Record<string, unknown>;
        const num = String(rec.pinNumber ?? rec.number ?? rec.id ?? '').trim();
        const name = String(rec.pinName ?? rec.name ?? '').trim();
        if (!num && !name) return '';
        return num && name && num !== name ? `${num}:${name}` : num || name;
      })
      .filter(Boolean);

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
      (isBatchMode && seeds.length <= 2));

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
      if (shouldInspectPins && seed.edaDeviceUuid) {
        edaSymbolPins = await tryInspectEdaDevicePins(
          bridge,
          seed.edaDeviceUuid,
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

export async function fetchDatasheet(
  projectDir: string,
  rawLcscId: string,
  explicitPdfUrl?: string,
): Promise<FetchDatasheetResult> {
  const hasExplicitUrl = Boolean(explicitPdfUrl && /^https?:\/\//i.test(explicitPdfUrl.trim()));
  const lcscId = hasExplicitUrl
    ? rawLcscId.trim().replace(/[^a-zA-Z0-9._-]+/g, '_') || 'datasheet'
    : normalizeLcscId(rawLcscId);
  if (!hasExplicitUrl && !LCSC_ID_RE.test(lcscId)) {
    return { ok: false, lcsc_id: lcscId, error: `无效的立创 C 编号: ${rawLcscId}（如要下载原厂直链 PDF 请传入 pdf_url）` };
  }

  const outDir = path.join(projectDir, '.eda-agent', 'datasheets');
  await fs.mkdir(outDir, { recursive: true });
  const localPath = path.join(outDir, `${lcscId}.pdf`);
  const normalizedPath = localPath.replace(/\\/g, '/');

  let cached = false;
  let sizeKb = 0;

  try {
    const stat = await fs.stat(localPath);
    if (stat.size > 1024) {
      cached = true;
      sizeKb = Math.round(stat.size / 1024);
    }
  } catch {
    // not cached yet
  }

  if (!cached) {
    let pdfUrl: string | null = hasExplicitUrl ? explicitPdfUrl!.trim() : null;
    if (!pdfUrl) {
      const detail = await fetchLcscDetail(lcscId);
      pdfUrl =
        detail && typeof detail.pdfUrl === 'string' && detail.pdfUrl.trim()
          ? detail.pdfUrl.trim()
          : null;
    }

    if (!pdfUrl) {
      return {
        ok: false,
        lcsc_id: lcscId,
        error: `立创商品 ${lcscId} 未提供官方 PDF 数据手册链接（可通过 web_search 找到原厂 PDF 直链后传入 pdf_url 下载）`,
      };
    }

    try {
      const res = await fetch(pdfUrl, {
        signal: AbortSignal.timeout(25000),
        redirect: 'follow',
        headers: { 'User-Agent': 'Mozilla/5.0' },
      });
      if (!res.ok) {
        return { ok: false, lcsc_id: lcscId, error: `下载手册失败: HTTP ${res.status}` };
      }
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length < 512 || !buf.subarray(0, 5).toString('utf8').startsWith('%PDF-')) {
        return { ok: false, lcsc_id: lcscId, error: '下载到的文件不是有效的 PDF 文档' };
      }
      await fs.writeFile(localPath, buf);
      sizeKb = Math.round(buf.length / 1024);
    } catch (err) {
      return {
        ok: false,
        lcsc_id: lcscId,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  const nav = await extractPdfNavigation(localPath);
  const nextStepHint =
    '请按 key_sections/outline 页码定向调用 mcp__pdf_reader__read(source, pages) 读参数表，或对 Pinout/典型应用电路页调用 mcp__pdf_reader__inspect(sources=[...], sample_pages=[页码], include_image=true) 直接看原图核验引脚。';

  return {
    ok: true,
    lcsc_id: lcscId,
    local_path: normalizedPath,
    size_kb: sizeKb,
    cached,
    ...nav,
    next_step_hint: nextStepHint,
  };
}
