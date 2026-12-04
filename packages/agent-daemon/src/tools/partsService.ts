import fs from 'node:fs/promises';
import path from 'node:path';
import type { EdaBridge } from '../bridge/edaBridge.js';

export interface PartSearchResult {
  lcsc_id: string;
  mpn: string;
  brand: string;
  package: string;
  stock: number | null;
  price: Record<string, string>;
  has_eda_footprint: boolean | null;
  eda_device_uuid?: string;
  has_datasheet: boolean;
  params: Record<string, string>;
}

export interface FetchDatasheetResult {
  ok: boolean;
  lcsc_id: string;
  local_path?: string;
  size_kb?: number;
  cached?: boolean;
  error?: string;
}

const LCSC_ID_RE = /^C\d{3,}$/i;

function normalizeLcscId(raw: string): string {
  const trimmed = raw.trim().toUpperCase();
  if (/^\d{3,}$/.test(trimmed)) return `C${trimmed}`;
  return trimmed;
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

function extractParams(detail: Record<string, unknown>): Record<string, string> {
  const params: Record<string, string> = {};
  const list = Array.isArray(detail.paramVOList)
    ? (detail.paramVOList as Array<Record<string, unknown>>)
    : [];
  for (const item of list) {
    const name =
      (typeof item.paramName === 'string' && item.paramName.trim()) ||
      (typeof item.paramNameEn === 'string' && item.paramNameEn.trim()) ||
      '';
    const val =
      (typeof item.paramValue === 'string' && item.paramValue.trim()) ||
      (typeof item.paramValueEn === 'string' && item.paramValueEn.trim()) ||
      '';
    if (!name || !val || val === '-' || val === '--') continue;
    params[name] = val;
  }
  return params;
}

function extractPrices(detail: Record<string, unknown>): Record<string, string> {
  const prices: Record<string, string> = {};
  const list = Array.isArray(detail.productPriceList)
    ? (detail.productPriceList as Array<Record<string, unknown>>)
    : [];
  for (const pr of list.slice(0, 3)) {
    const ladder = pr.ladder ?? pr.startPurchasedNumber;
    const price = pr.productPrice ?? pr.usdPrice;
    const sym = typeof pr.currencySymbol === 'string' ? pr.currencySymbol : '$';
    if (ladder != null && price != null) {
      prices[`${ladder}+`] = `${sym}${price}`;
    }
  }
  return prices;
}

interface CandidateSeed {
  lcscId: string;
  mpn?: string;
  package?: string;
  stock?: number;
  edaDeviceUuid?: string;
  hasEdaFootprint?: boolean;
}

export async function searchParts(
  bridge: EdaBridge,
  query: string,
  limit = 6,
): Promise<{ ok: boolean; query: string; edaConnected: boolean; results: PartSearchResult[] }> {
  const trimmed = query.trim();
  const cappedLimit = Math.min(Math.max(1, limit), 12);
  const edaConnected = bridge.getContext().connected;

  if (!trimmed) {
    return { ok: true, query: trimmed, edaConnected, results: [] };
  }

  const candidateMap = new Map<string, CandidateSeed>();

  // Direct C-number lookup
  if (LCSC_ID_RE.test(trimmed)) {
    const code = normalizeLcscId(trimmed);
    candidateMap.set(code, { lcscId: code });
  } else {
    // Run EDA native search (supports Chinese & fuzzy terms like "555") + jlcsearch in parallel
    const [edaRes, jlcRes] = await Promise.allSettled([
      edaConnected
        ? bridge.callEda(
            'lib_Device.search',
            [trimmed, undefined, undefined, undefined, Math.max(cappedLimit * 2, 10), 1],
            7000,
          )
        : Promise.resolve(null),
      fetch(
        `https://jlcsearch.tscircuit.com/api/search?q=${encodeURIComponent(trimmed)}&limit=${cappedLimit}`,
        { signal: AbortSignal.timeout(7000) },
      ).then((r) => (r.ok ? r.json() : null)),
    ]);

    if (edaRes.status === 'fulfilled' && Array.isArray(edaRes.value)) {
      for (const item of edaRes.value as Array<Record<string, unknown>>) {
        const rawCode =
          (typeof item.supplierId === 'string' && item.supplierId) ||
          (typeof item.lcscId === 'string' && item.lcscId) ||
          '';
        if (!rawCode || !LCSC_ID_RE.test(rawCode.trim())) continue;
        const code = normalizeLcscId(rawCode);
        const uuid = typeof item.uuid === 'string' ? item.uuid : undefined;
        const hasFp = Boolean(uuid && (item.footprintUuid || item.footprint || item.symbolUuid || true));
        if (!candidateMap.has(code)) {
          candidateMap.set(code, {
            lcscId: code,
            mpn:
              (typeof item.manufacturerId === 'string' && item.manufacturerId) ||
              (typeof item.name === 'string' && item.name) ||
              undefined,
            package: typeof item.footprintName === 'string' ? item.footprintName : undefined,
            edaDeviceUuid: uuid,
            hasEdaFootprint: hasFp,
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
        if (existing) {
          if (typeof c.stock === 'number' && existing.stock == null) existing.stock = c.stock;
          if (typeof c.mfr === 'string' && !existing.mpn) existing.mpn = c.mfr;
          if (typeof c.package === 'string' && !existing.package) existing.package = c.package;
        } else {
          candidateMap.set(code, {
            lcscId: code,
            mpn: typeof c.mfr === 'string' ? c.mfr : undefined,
            package: typeof c.package === 'string' ? c.package : undefined,
            stock: typeof c.stock === 'number' ? c.stock : undefined,
          });
        }
      }
    }
  }

  const seeds = Array.from(candidateMap.values()).slice(0, cappedLimit);
  if (seeds.length === 0) {
    return { ok: true, query: trimmed, edaConnected, results: [] };
  }

  // Verify EDA library footprint for seeds that came only from jlcsearch or direct C-number
  if (edaConnected) {
    const missingEda = seeds.filter((s) => !s.edaDeviceUuid).map((s) => s.lcscId);
    if (missingEda.length > 0) {
      try {
        const found = await bridge.callEda('lib_Device.getByLcscIds', [missingEda], 7000);
        if (Array.isArray(found)) {
          for (const item of found as Array<Record<string, unknown>>) {
            const rawCode =
              (typeof item.supplierId === 'string' && item.supplierId) ||
              (typeof item.lcscId === 'string' && item.lcscId) ||
              '';
            const code = normalizeLcscId(rawCode);
            const seed = candidateMap.get(code);
            if (seed && typeof item.uuid === 'string') {
              seed.edaDeviceUuid = item.uuid;
              seed.hasEdaFootprint = true;
            }
          }
        }
      } catch {
        // Fallback: leave has_eda_footprint as null if EDA call fails
      }
    }
  }

  // Enrich all selected candidates in parallel from LCSC live detail endpoint
  const results = await Promise.all(
    seeds.map(async (seed): Promise<PartSearchResult> => {
      const detail = await fetchLcscDetail(seed.lcscId);
      const stockNum =
        detail && typeof detail.stockNumber === 'number'
          ? detail.stockNumber
          : (seed.stock ?? null);
      return {
        lcsc_id: seed.lcscId,
        mpn:
          (detail && typeof detail.productModel === 'string' && detail.productModel) ||
          seed.mpn ||
          seed.lcscId,
        brand: (detail && typeof detail.brandNameEn === 'string' && detail.brandNameEn) || '',
        package:
          (detail && typeof detail.encapStandard === 'string' && detail.encapStandard) ||
          seed.package ||
          '',
        stock: stockNum,
        price: detail ? extractPrices(detail) : {},
        has_eda_footprint: edaConnected ? Boolean(seed.hasEdaFootprint) : null,
        ...(seed.edaDeviceUuid ? { eda_device_uuid: seed.edaDeviceUuid } : {}),
        has_datasheet: Boolean(detail && typeof detail.pdfUrl === 'string' && detail.pdfUrl),
        params: detail ? extractParams(detail) : {},
      };
    }),
  );

  // Prefer in-stock parts first
  results.sort((a, b) => (b.stock ?? -1) - (a.stock ?? -1));

  return { ok: true, query: trimmed, edaConnected, results };
}

export async function fetchDatasheet(
  projectDir: string,
  rawLcscId: string,
): Promise<FetchDatasheetResult> {
  const lcscId = normalizeLcscId(rawLcscId);
  if (!LCSC_ID_RE.test(lcscId)) {
    return { ok: false, lcsc_id: lcscId, error: `无效的立创 C 编号: ${rawLcscId}` };
  }

  const outDir = path.join(projectDir, '.eda-agent', 'datasheets');
  await fs.mkdir(outDir, { recursive: true });
  const localPath = path.join(outDir, `${lcscId}.pdf`);

  try {
    const stat = await fs.stat(localPath);
    if (stat.size > 1024) {
      return {
        ok: true,
        lcsc_id: lcscId,
        local_path: localPath.replace(/\\/g, '/'),
        size_kb: Math.round(stat.size / 1024),
        cached: true,
      };
    }
  } catch {
    // not cached yet
  }

  const detail = await fetchLcscDetail(lcscId);
  const pdfUrl =
    detail && typeof detail.pdfUrl === 'string' && detail.pdfUrl.trim()
      ? detail.pdfUrl.trim()
      : null;

  if (!pdfUrl) {
    return {
      ok: false,
      lcsc_id: lcscId,
      error: `立创商品 ${lcscId} 未提供官方 PDF 数据手册链接`,
    };
  }

  try {
    const res = await fetch(pdfUrl, {
      signal: AbortSignal.timeout(25000),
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
    return {
      ok: true,
      lcsc_id: lcscId,
      local_path: localPath.replace(/\\/g, '/'),
      size_kb: Math.round(buf.length / 1024),
      cached: false,
    };
  } catch (err) {
    return {
      ok: false,
      lcsc_id: lcscId,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
