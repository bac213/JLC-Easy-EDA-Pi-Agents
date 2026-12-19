/**
 * 立创商城官方商品页 SSR 数据源（无需密钥 / 无需签名 / 不绕 ACL）。
 *
 * 链路：
 *   ① C编号 → itemId，两条路，先用稳的：
 *        a) GET https://wmsc.lcsc.com/ftps/wm/product/detail?productCode=<C编号>
 *             → result.productId（实测 25/25 命中，与 easyeda 给的值一致，几乎不限流）
 *        b) GET https://easyeda.com/api/products/<C编号>/components
 *             Header Referer: https://easyeda.com/
 *             → result.szlcsc.id（突发请求会被 403 限流，约 4 分钟冷却，故仅作兜底）
 *   ② GET https://item.szlcsc.com/<itemId>.html
 *        Referer: https://www.szlcsc.com/
 *        → <script id="__NEXT_DATA__">.props.pageProps.webData
 *
 * 商品页是预渲染的，整块参数写在 `__NEXT_DATA__` 里。这是目前参数最全的源
 * （LDO 类能拿到 PSRR / 压差 / 噪声 / Iq，wmsc 那套接口缺这三项）。
 * item 页实测连发 25 次无 403、响应 30ms 级，所以瓶颈只在拿 itemId 那步——
 * itemId 恒定，采集时应落库缓存，命中缓存后每颗料只剩一次 item 页请求。
 *
 * 本模块只负责「取回并还原结构」，不截断、不过滤、不缓存。
 */

const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const REFERER_FOR_ITEM_ID = 'https://easyeda.com/';
const REFERER_FOR_WMSC = 'https://www.lcsc.com/';
const REFERER_FOR_ITEM_PAGE = 'https://www.szlcsc.com/';
const DATASHEET_ORIGIN = 'https://atta.szlcsc.com';

const DEFAULT_TIMEOUT_MS = 20_000;
const DEFAULT_MAX_ATTEMPTS = 3;

/** __NEXT_DATA__ 的 script 标签带 crossorigin="anonymous"，属性不能写死。 */
const NEXT_DATA_RE = /<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/;
const WAF_CHALLENGE_RE = /<textarea[^>]*id=["']renderData["'][^>]*>|\bvar\s+arg1\s*=/i;
const FEATURE_SECTION_RE = /<h[1-6][^>]*>\s*商品特性\s*<\/h[1-6]>([\s\S]*?)(?:<h[1-6]\b|<\/section>|<\/article>|$)/i;
const LIST_ITEM_RE = /<li\b[^>]*>([\s\S]*?)<\/li>/gi;
const HTML_TAG_RE = /<[^>]+>/g;

export interface LcscOfficialAttr {
  /** 稳定 ID，如 param_13312_nt（PSRR）；缺失时回退为中文名 */
  code: string;
  /** 中文键名，仅展示用 */
  name: string;
  /** 原始值，不截断，如 92dB@(10kHz) */
  value: string;
}

export interface LcscOfficialPart {
  lcscId: string;
  itemId: number;
  catalogCode: string;
  catalogName: string;
  catalogNameEn: string;
  productModel: string;
  productName: string;
  /** 封装型号（来自 productRecord.encapsulationModel / encapStandard） */
  package: string;
  /** 人话描述（厂商简介），商品页 SSR 里的 remark */
  description: string;
  /** 页面正文 <h2>商品特性</h2> 下的要点列表（无额外请求） */
  featureBullets: string[];
  stock: number;
  /** 最低阶梯参考单价（可选，来自 productPriceList / minPrice） */
  unitPrice?: number;
  /** 立创/嘉立创 SMT 库等级（来自 productRecord.smtLabel，如 SMT基础库 / SMT优选库 / SMT扩展库） */
  libraryType?: 'basic' | 'preferred' | 'extended';
  brand: string;
  attrs: LcscOfficialAttr[];
  datasheetUrl: string;
  fetchedAt: number;
}

export interface LcscOfficialFetchOptions {
  timeoutMs?: number;
  maxAttempts?: number;
  /** 已知 itemId（落库缓存）时直接跳过解析，省掉一次 wmsc 请求 */
  itemId?: number;
  /** 批量采集场景关闭 easyeda.com 兜底（easyeda 约 19 次即 403，避免误触熔断） */
  skipEasyedaFallback?: boolean;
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

async function requestText(
  url: string,
  referer: string,
  accept: string,
  opts: Required<Omit<LcscOfficialFetchOptions, 'itemId' | 'skipEasyedaFallback'>>,
  label: string,
): Promise<{ body: string } | { error: string; status?: number }> {
  let lastError = '';
  let lastStatus: number | undefined;
  for (let attempt = 0; attempt < opts.maxAttempts; attempt += 1) {
    try {
      const res = await fetch(url, {
        signal: AbortSignal.timeout(opts.timeoutMs),
        headers: {
          'User-Agent': BROWSER_UA,
          Accept: accept,
          Referer: referer,
        },
      });
      if (!res.ok) {
        lastStatus = res.status;
        lastError = `${label} HTTP ${res.status}`;
        if (!isRetryableHttpStatus(res.status)) return { error: lastError, status: res.status };
      } else {
        const body = await res.text();
        if (body.trim()) return { body };
        lastError = `${label} 空响应`;
      }
    } catch (err) {
      lastError = `${label} ${formatFetchError(err)}`;
      if (!isRetryableNetworkError(err)) return { error: lastError };
    }
    if (attempt + 1 < opts.maxAttempts) await sleepMs(300 * (attempt + 1));
  }
  return { error: lastError || `${label} 请求失败`, ...(lastStatus !== undefined ? { status: lastStatus } : {}) };
}

/** 规范化立创编号：去空白、转大写、非法返回 null。 */
export function normalizeLcscId(code: string): string | null {
  if (typeof code !== 'string') return null;
  const trimmed = code.trim().toUpperCase();
  return /^C\d{3,}$/.test(trimmed) ? trimmed : null;
}

/** 从 easyeda components 接口的 JSON 里取 itemId。 */
export function parseItemId(raw: unknown): number | null {
  const json = raw as { result?: { szlcsc?: { id?: unknown } } } | null;
  const id = json?.result?.szlcsc?.id;
  const num = typeof id === 'string' ? Number(id) : typeof id === 'number' ? id : NaN;
  return Number.isFinite(num) && num > 0 ? num : null;
}

/** 从 wmsc 商品详情 JSON 里取 itemId（字段名是 productId）。 */
export function parseWmscProductId(raw: unknown): number | null {
  const json = raw as { result?: { productId?: unknown }; productId?: unknown } | null;
  const id = json?.result?.productId ?? json?.productId;
  const num = typeof id === 'string' ? Number(id) : typeof id === 'number' ? id : NaN;
  return Number.isFinite(num) && num > 0 ? num : null;
}

/** 检测商品页是否为 HTTP 200 但返回 23KB 假页面的 WAF 挑战页（稳定复现，重试无效）。 */
export function isWafChallengeHtml(html: string): boolean {
  if (!html) return false;
  return !NEXT_DATA_RE.test(html) && WAF_CHALLENGE_RE.test(html);
}

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&#(\d+);/g, (_, n: string) => String.fromCharCode(Number(n)))
    .replace(/\s+/g, ' ')
    .trim();
}

/** 以 <h2>商品特性</h2> 为锚点提取正文要点，不依赖易变的 Tailwind 哈希 class 名。 */
export function extractFeatureBullets(html: string): string[] {
  if (!html) return [];
  const section = FEATURE_SECTION_RE.exec(html);
  if (!section) return [];
  const block = section[1].slice(0, 12_000);
  const bullets: string[] = [];
  const seen = new Set<string>();
  let match: RegExpExecArray | null;
  LIST_ITEM_RE.lastIndex = 0;
  while ((match = LIST_ITEM_RE.exec(block)) !== null) {
    const cleaned = decodeHtmlEntities(match[1].replace(HTML_TAG_RE, ' '));
    if (!cleaned || cleaned.length < 2 || seen.has(cleaned)) continue;
    seen.add(cleaned);
    bullets.push(cleaned);
    if (bullets.length >= 20) break;
  }
  return bullets;
}

/** 从商品页 HTML 里取出 webData。解析失败返回 null。 */
export function parseWebData(html: string): Record<string, unknown> | null {
  const match = NEXT_DATA_RE.exec(html);
  if (!match) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(match[1]);
  } catch {
    return null;
  }
  const webData = (parsed as { props?: { pageProps?: { webData?: unknown } } } | null)?.props?.pageProps?.webData;
  if (!webData || typeof webData !== 'object' || Array.isArray(webData)) return null;
  return webData as Record<string, unknown>;
}

function pickString(source: Record<string, unknown> | null | undefined, ...keys: string[]): string {
  if (!source) return '';
  for (const key of keys) {
    const value = source[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  }
  return '';
}

/** 注意 fileUrl 是半截路径，必须配 urlSign 才能下载（拼 atta.szlcsc.com 实测 200 / application/pdf）。 */
export function buildDatasheetUrl(webData: Record<string, unknown>): string {
  const pdf = webData.pdfFileDetailVO;
  if (!pdf || typeof pdf !== 'object') return '';
  const record = pdf as Record<string, unknown>;
  const fileUrl = typeof record.fileUrl === 'string' ? record.fileUrl.trim() : '';
  if (!fileUrl) return '';
  if (/^https?:\/\//i.test(fileUrl)) {
    return `${fileUrl}${typeof record.urlSign === 'string' ? record.urlSign : ''}`;
  }
  const sign = typeof record.urlSign === 'string' ? record.urlSign.trim() : '';
  return `${DATASHEET_ORIGIN}${fileUrl.startsWith('/') ? '' : '/'}${fileUrl}${sign}`;
}

/** paramList → attrs，原样全要，不截断不按个数砍。 */
export function extractAttrs(webData: Record<string, unknown>): LcscOfficialAttr[] {
  const list = Array.isArray(webData.paramList) ? (webData.paramList as unknown[]) : [];
  const attrs: LcscOfficialAttr[] = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const row = item as Record<string, unknown>;
    const name = pickString(row, 'parameterName');
    const value = pickString(row, 'parameterValue', 'parameterDetailValue');
    if (!name || !value || value === '-' || value === '--') continue;
    const code = pickString(row, 'parameterCode') || name;
    attrs.push({ code, name, value });
  }
  return attrs;
}

function extractUnitPrice(
  webData: Record<string, unknown>,
  record: Record<string, unknown> | null,
): number | undefined {
  const candidates: unknown[] = [record?.minPrice, record?.productPrice];
  const priceList = Array.isArray(record?.productPriceList)
    ? (record?.productPriceList as Array<Record<string, unknown>>)
    : Array.isArray(webData.productPriceList)
      ? (webData.productPriceList as Array<Record<string, unknown>>)
      : [];
  for (const row of priceList) {
    if (row && typeof row === 'object') {
      candidates.push(row.productPrice, row.usdPrice, row.price);
    }
  }
  for (const raw of candidates) {
    const num = typeof raw === 'number' ? raw : Number(raw);
    if (Number.isFinite(num) && num > 0) return num;
  }
  return undefined;
}

function extractLibraryType(record: Record<string, unknown> | null): 'basic' | 'preferred' | 'extended' | undefined {
  const raw = pickString(record, 'smtLabel', 'libraryType').toLowerCase();
  if (!raw) return undefined;
  if (raw.includes('基础') || raw === 'base' || raw === 'basic') return 'basic';
  if (raw.includes('优选') || raw.includes('prefer')) return 'preferred';
  if (raw.includes('扩展') || raw === 'expand' || raw === 'extended') return 'extended';
  return undefined;
}

function buildPart(
  lcscId: string,
  itemId: number,
  webData: Record<string, unknown>,
  featureBullets: string[] = [],
): LcscOfficialPart {
  const catalog =
    webData.currentCatalog && typeof webData.currentCatalog === 'object'
      ? (webData.currentCatalog as Record<string, unknown>)
      : null;
  const record =
    webData.productRecord && typeof webData.productRecord === 'object'
      ? (webData.productRecord as Record<string, unknown>)
      : null;
  const brand = webData.brandVO && typeof webData.brandVO === 'object' ? (webData.brandVO as Record<string, unknown>) : null;
  const stockRaw = record?.stockNumber;
  const stock = typeof stockRaw === 'number' ? stockRaw : Number(stockRaw);
  const unitPrice = extractUnitPrice(webData, record);
  const libraryType = extractLibraryType(record);

  return {
    lcscId,
    itemId,
    catalogCode: pickString(catalog, 'catalogCode'),
    catalogName: pickString(catalog, 'catalogName'),
    catalogNameEn: pickString(catalog, 'catalogNameEn'),
    productModel: pickString(record, 'productModel'),
    productName: pickString(record, 'productName', 'productModel'),
    package: pickString(record, 'encapsulationModel', 'encapStandard', 'standard'),
    description: pickString(record, 'remark'),
    featureBullets,
    stock: Number.isFinite(stock) ? stock : 0,
    ...(unitPrice !== undefined ? { unitPrice } : {}),
    ...(libraryType !== undefined ? { libraryType } : {}),
    brand: pickString(brand, 'brandName', 'brandNameEn'),
    attrs: extractAttrs(webData),
    datasheetUrl: buildDatasheetUrl(webData),
    fetchedAt: Date.now(),
  };
}

/**
 * C编号 → itemId。
 * 先走 wmsc（实测 25/25 命中、不限流），失败再走 easyeda（会被 403 限流）。
 */
export async function resolveItemId(
  code: string,
  options?: LcscOfficialFetchOptions,
): Promise<{ itemId: number | null; source?: 'wmsc' | 'easyeda'; error?: string; rateLimited?: boolean }> {
  const lcscId = normalizeLcscId(code);
  if (!lcscId) return { itemId: null, error: `编号非法: ${String(code)}` };
  const opts: Required<Omit<LcscOfficialFetchOptions, 'itemId' | 'skipEasyedaFallback'>> = {
    timeoutMs: options?.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    maxAttempts: options?.maxAttempts ?? DEFAULT_MAX_ATTEMPTS,
  };

  const wmscRes = await requestText(
    `https://wmsc.lcsc.com/ftps/wm/product/detail?productCode=${encodeURIComponent(lcscId)}`,
    REFERER_FOR_WMSC,
    'application/json,text/plain,*/*',
    opts,
    'wmsc详情',
  );
  if ('body' in wmscRes) {
    try {
      const itemId = parseWmscProductId(JSON.parse(wmscRes.body));
      if (itemId) return { itemId, source: 'wmsc' };
    } catch {
      // 落到 easyeda 兜底
    }
    if (options?.skipEasyedaFallback) {
      return { itemId: null, error: `${lcscId} wmsc 无对应商品 ID` };
    }
  } else if (wmscRes.status === 403 || wmscRes.status === 405 || wmscRes.status === 429) {
    return { itemId: null, error: wmscRes.error, rateLimited: true };
  } else if (options?.skipEasyedaFallback) {
    return { itemId: null, error: wmscRes.error };
  }

  const componentsRes = await requestText(
    `https://easyeda.com/api/products/${encodeURIComponent(lcscId)}/components`,
    REFERER_FOR_ITEM_ID,
    'application/json,text/plain,*/*',
    opts,
    'EDA料号接口',
  );
  if ('error' in componentsRes) {
    const rateLimited =
      componentsRes.status === 403 || componentsRes.status === 405 || componentsRes.status === 429;
    return { itemId: null, error: componentsRes.error, ...(rateLimited ? { rateLimited: true } : {}) };
  }
  let componentsJson: unknown;
  try {
    componentsJson = JSON.parse(componentsRes.body);
  } catch {
    return { itemId: null, error: 'EDA料号接口返回非 JSON' };
  }
  const itemId = parseItemId(componentsJson);
  if (!itemId) return { itemId: null, error: `${lcscId} 无对应商品 ID` };
  return { itemId, source: 'easyeda' };
}

/** 带诊断的版本：采集阶段需要区分「网络挂」「WAF/限流」和「这颗不存在」。 */
export async function fetchOfficialPartWithDiag(
  code: string,
  options?: LcscOfficialFetchOptions,
): Promise<{ part: LcscOfficialPart | null; error?: string; wafBlocked?: boolean; rateLimited?: boolean }> {
  const lcscId = normalizeLcscId(code);
  if (!lcscId) return { part: null, error: `编号非法: ${String(code)}` };

  const opts: Required<Omit<LcscOfficialFetchOptions, 'itemId' | 'skipEasyedaFallback'>> = {
    timeoutMs: options?.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    maxAttempts: options?.maxAttempts ?? DEFAULT_MAX_ATTEMPTS,
  };

  let itemId = options?.itemId && options.itemId > 0 ? options.itemId : 0;
  if (!itemId) {
    const resolved = await resolveItemId(lcscId, options);
    if (!resolved.itemId) {
      return {
        part: null,
        error: resolved.error ?? `${lcscId} 无对应商品 ID`,
        ...(resolved.rateLimited ? { rateLimited: true } : {}),
      };
    }
    itemId = resolved.itemId;
  }

  const pageRes = await requestText(
    `https://item.szlcsc.com/${itemId}.html`,
    REFERER_FOR_ITEM_PAGE,
    'text/html,application/xhtml+xml,*/*',
    opts,
    '商品页',
  );
  if ('error' in pageRes) {
    const rateLimited = pageRes.status === 403 || pageRes.status === 405 || pageRes.status === 429;
    return {
      part: null,
      error: pageRes.error,
      ...(rateLimited ? { rateLimited: true, wafBlocked: pageRes.status === 405 } : {}),
    };
  }

  if (isWafChallengeHtml(pageRes.body)) {
    return { part: null, error: '商品页触发 WAF 挑战页', wafBlocked: true };
  }

  const webData = parseWebData(pageRes.body);
  if (!webData) return { part: null, error: '商品页缺少 __NEXT_DATA__' };
  if (!Array.isArray(webData.paramList)) return { part: null, error: '商品页无 paramList' };

  return { part: buildPart(lcscId, itemId, webData, extractFeatureBullets(pageRes.body)) };
}

/** 主入口：拿不到就返回 null，从不抛异常。 */
export async function fetchOfficialPart(
  code: string,
  options?: LcscOfficialFetchOptions,
): Promise<LcscOfficialPart | null> {
  const { part } = await fetchOfficialPartWithDiag(code, options);
  return part;
}
