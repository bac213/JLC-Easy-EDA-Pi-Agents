import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { readToolsConfig, resolveProviderApiKey } from './toolsConfig.js';

const require = createRequire(import.meta.url);

export interface WebSearchResult {
  title: string;
  url: string;
  snippet: string;
  source: string;
  score?: number;
  content?: string;
}

export interface WebPageFetchResult {
  url: string;
  ok: boolean;
  source: string;
  title?: string;
  content?: string;
  truncated?: boolean;
  total_chars?: number;
  total_lines?: number;
  saved_path?: string;
  hint?: string;
  error?: string;
}

export interface UnifiedWebSearchInput {
  query?: string;
  limit?: number;
  fetch_urls?: string[];
  fetch_top?: number;
  engines?: string[];
  max_content_chars?: number;
  cwd?: string;
}

export interface UnifiedWebSearchOutput {
  ok: boolean;
  query?: string;
  provider_used?: string;
  tried?: Array<{ provider: string; status: 'ok' | 'empty' | 'error'; count?: number; reason?: string }>;
  results: WebSearchResult[];
  fetched_pages?: WebPageFetchResult[];
  error?: string;
}

export interface SearchProvider {
  name: string;
  search(query: string, limit?: number): Promise<WebSearchResult[]>;
}

const DEFAULT_FREE_ENGINES = ['bing', 'sogou', 'duckduckgo', 'baidu', 'csdn'] as const;
const MAX_SNIPPET_CHARS = 360;
const DEFAULT_MAX_CONTENT_CHARS = 3500;
const MAX_CONTENT_CHARS_CAP = 12000;
const MAX_SAVED_WEB_CHARS = 512 * 1024;
const ENGINE_TIMEOUT_MS = 8000;
const DEEPSEEK_AUTH_COOLDOWN_MS = 15 * 60 * 1000;
const DEEPSEEK_NETWORK_COOLDOWN_MS = 3 * 60 * 1000;

const deepseekCooldownByKeyHash = new Map<string, { until: number; reason: string }>();

function hashKeyPrefix(key: string): string {
  return crypto.createHash('sha256').update(key).digest('hex').slice(0, 12);
}

function getDeepSeekCooldownReason(apiKey: string): string | null {
  const entry = deepseekCooldownByKeyHash.get(hashKeyPrefix(apiKey));
  if (!entry) return null;
  if (Date.now() >= entry.until) {
    deepseekCooldownByKeyHash.delete(hashKeyPrefix(apiKey));
    return null;
  }
  return entry.reason;
}

function tripDeepSeekCooldown(apiKey: string, status: number): void {
  if (status === 401 || status === 402 || status === 403 || status === 404 || status === 410) {
    const label =
      status === 402
        ? 'HTTP 402（余额不足或未开通 Search 工具包，15 分钟内自动跳过）'
        : status === 404 || status === 410
          ? `HTTP ${status}（Search 工具接口不可用，15 分钟内自动跳过）`
          : `HTTP ${status}（鉴权/权限拒绝，15 分钟内自动跳过）`;
    deepseekCooldownByKeyHash.set(hashKeyPrefix(apiKey), {
      until: Date.now() + DEEPSEEK_AUTH_COOLDOWN_MS,
      reason: label,
    });
  }
}

function tripDeepSeekNetworkCooldown(apiKey: string, err: unknown): void {
  const msg = err instanceof Error ? err.message : String(err);
  deepseekCooldownByKeyHash.set(hashKeyPrefix(apiKey), {
    until: Date.now() + DEEPSEEK_NETWORK_COOLDOWN_MS,
    reason: `网络不可达/超时（${cleanText(msg, 60)}，3 分钟内自动跳过）`,
  });
}

const DIRECT_TEXT_HOST_RE = /^(?:raw\.githubusercontent\.com|gist\.githubusercontent\.com|cdn\.jsdelivr\.net)$/i;
const DIRECT_TEXT_EXT_RE = /\.(?:json|txt|md|markdown|yaml|yml|csv|xml|ini|cfg|conf|h|hpp|c|cpp|cc|py|ts|js|dts|dtsi|ld|syscfg)$/i;

function isDirectTextUrl(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl);
    if (DIRECT_TEXT_HOST_RE.test(u.hostname)) return true;
    return DIRECT_TEXT_EXT_RE.test(u.pathname);
  } catch {
    return false;
  }
}

function inferSavedWebExtension(rawUrl: string, contentType = ''): string {
  const ct = contentType.toLowerCase();
  if (ct.includes('json')) return '.json';
  try {
    const ext = path.extname(new URL(rawUrl).pathname).toLowerCase();
    if (ext && /^\.(?:json|txt|md|yaml|yml|csv|xml|h|hpp|c|cpp|py|ts|js|dts|dtsi|ld)$/.test(ext)) {
      return ext;
    }
  } catch {
    // fallback
  }
  return '.txt';
}

function persistTruncatedWebContent(
  cwd: string | undefined,
  url: string,
  fullText: string,
  contentType = '',
): { saved_path: string; total_chars: number; total_lines: number; hint: string } | null {
  const dir = (cwd ?? '').trim();
  if (!dir) return null;
  try {
    if (!fs.existsSync(dir)) return null;
    const capped = fullText.length > MAX_SAVED_WEB_CHARS ? fullText.slice(0, MAX_SAVED_WEB_CHARS) : fullText;
    const totalChars = capped.length;
    const totalLines = capped.split('\n').length;
    const outDir = path.join(dir, '.eda-agent', 'offload', 'web');
    fs.mkdirSync(outDir, { recursive: true });
    let slug = 'page';
    try {
      const u = new URL(url);
      const tail = path.basename(u.pathname).replace(/\.[^.]+$/, '') || u.hostname;
      slug = tail.replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 40) || 'page';
    } catch {
      slug = 'page';
    }
    const ext = inferSavedWebExtension(url, contentType);
    const hash = crypto.createHash('sha256').update(`${url}\n${capped.slice(0, 4096)}\n${totalChars}`).digest('hex').slice(0, 8);
    const filename = `${slug}-${hash}${ext}`;
    const absPath = path.join(outDir, filename);
    fs.writeFileSync(absPath, capped, 'utf8');
    const relPath = `.eda-agent/offload/web/${filename}`;
    return {
      saved_path: relPath,
      total_chars: totalChars,
      total_lines: totalLines,
      hint: `正文已截断预览，完整内容已无损落盘至 ${relPath}（共 ${totalLines} 行 / ${totalChars} 字符）。请直接用 read(path="${relPath}", offset=..., limit=...) 分段精读剩余内容，勿重复抓取或误调 fetch_datasheet。`,
    };
  } catch {
    return null;
  }
}

interface OpenWebSearchRuntime {
  services: {
    search: {
      execute(args: {
        query: string;
        engines: string[];
        limit: number;
        searchMode?: string;
      }): Promise<{
        results: Array<{ title?: string; url?: string; description?: string; source?: string; engine?: string }>;
        partialFailures: Array<{ engine: string; code: string; message: string }>;
      }>;
    };
    fetchWeb: {
      execute(args: {
        url: string;
        maxChars?: number;
        readability?: boolean;
        includeLinks?: boolean;
      }): Promise<{ title?: string; content?: string; text?: string; markdown?: string } | string>;
    };
    fetchCsdnArticle: { execute(args: { url: string }): Promise<{ content?: string } | string> };
    fetchJuejinArticle: { execute(args: { url: string }): Promise<{ content?: string } | string> };
    fetchLinuxDoArticle: { execute(args: { url: string }): Promise<{ content?: string } | string> };
    fetchGithubReadme: { execute(args: { url: string }): Promise<{ content?: string } | string> };
  };
}

let cachedOwsRuntimePromise: Promise<OpenWebSearchRuntime | null> | null = null;

async function getOpenWebSearchRuntime(): Promise<OpenWebSearchRuntime | null> {
  if (cachedOwsRuntimePromise) return cachedOwsRuntimePromise;
  cachedOwsRuntimePromise = (async () => {
    try {
      process.env.OPEN_WEBSEARCH_QUIET_STARTUP = 'true';
      // Allow standard TUN/Clash synthetic Fake-IP range (RFC 2544) while keeping loopback/RFC1918 blocked
      if (!process.env.FAKE_IP_CIDRS) {
        process.env.FAKE_IP_CIDRS = '198.18.0.0/15';
      }
      const entryPath = require.resolve('open-websearch/build/runtime/createRuntime.js');
      const mod = (await import(pathToFileURL(entryPath).href)) as {
        createOpenWebSearchRuntime?: () => OpenWebSearchRuntime;
      };
      if (typeof mod.createOpenWebSearchRuntime !== 'function') return null;
      return mod.createOpenWebSearchRuntime();
    } catch {
      return null;
    }
  })();
  return cachedOwsRuntimePromise;
}

function cleanText(raw: string | undefined, maxLen: number): string {
  if (!raw) return '';
  const compact = raw.replace(/\s+/g, ' ').trim();
  if (compact.length <= maxLen) return compact;
  return `${compact.slice(0, Math.max(0, maxLen - 3))}...`;
}

function cleanMarkdown(
  raw: string | undefined,
  maxLen: number,
  preserveRawLayout = false,
): { text: string; fullText: string; truncated: boolean } {
  if (!raw) return { text: '', fullText: '', truncated: false };
  const normalized = preserveRawLayout
    ? raw.replace(/\r\n/g, '\n').trim()
    : raw.replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  if (normalized.length <= maxLen) return { text: normalized, fullText: normalized, truncated: false };
  return { text: `${normalized.slice(0, maxLen)}\n...(truncated)`, fullText: normalized, truncated: true };
}

/**
 * Resolve DeepSeek API key from env or Pi's auth.json/models.json (never logged or returned).
 */
function resolveDeepSeekApiKey(): string | null {
  const fromTools = readToolsConfig().search.deepseekApiKey?.trim();
  if (fromTools) return fromTools;
  const fromResolved = resolveProviderApiKey('deepseek');
  if (fromResolved) return fromResolved;
  const fromEnv = process.env.DEEPSEEK_API_KEY?.trim();
  if (fromEnv) return fromEnv;

  const piHome =
    process.env.PI_CODING_AGENT_DIR?.trim() ||
    path.resolve(process.cwd(), 'release', 'agent', 'pi-home');

  const authPath = path.join(piHome, 'auth.json');
  try {
    if (fs.existsSync(authPath)) {
      const auth = JSON.parse(fs.readFileSync(authPath, 'utf8')) as Record<string, unknown>;
      const ds = auth.deepseek as Record<string, unknown> | string | undefined;
      if (typeof ds === 'string' && ds.trim()) return ds.trim();
      if (ds && typeof ds === 'object') {
        const key =
          (typeof ds.key === 'string' && ds.key.trim()) ||
          (typeof ds.apiKey === 'string' && ds.apiKey.trim()) ||
          (typeof ds.access === 'string' && ds.access.trim());
        if (key) return key;
      }
    }
  } catch {
    // ignore malformed auth.json
  }

  const modelsPath = path.join(piHome, 'models.json');
  try {
    if (fs.existsSync(modelsPath)) {
      const models = JSON.parse(fs.readFileSync(modelsPath, 'utf8')) as {
        providers?: Record<string, { apiKey?: string; baseUrl?: string }>;
      };
      for (const [name, cfg] of Object.entries(models.providers ?? {})) {
        if (
          (name.toLowerCase().includes('deepseek') ||
            (cfg.baseUrl ?? '').toLowerCase().includes('api.deepseek.com')) &&
          typeof cfg.apiKey === 'string' &&
          cfg.apiKey.trim() &&
          !cfg.apiKey.startsWith('$')
        ) {
          return cfg.apiKey.trim();
        }
      }
    }
  } catch {
    // ignore malformed models.json
  }

  return null;
}

async function searchDeepSeek(
  apiKey: string,
  query: string,
  limit: number,
  needContent = false,
): Promise<WebSearchResult[]> {
  let res: Response;
  try {
    res = await fetch('https://api.deepseek.com/v1/tools/search', {
      method: 'POST',
      signal: AbortSignal.timeout(8000),
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        query: query.slice(0, 128),
        count: Math.min(Math.max(1, limit), 20),
        need_content: needContent,
      }),
    });
  } catch (err) {
    tripDeepSeekNetworkCooldown(apiKey, err);
    throw err;
  }
  if (!res.ok) {
    tripDeepSeekCooldown(apiKey, res.status);
    throw new Error(`DeepSeek Search HTTP ${res.status}`);
  }
  const json = (await res.json()) as {
    results?: Array<{
      title?: string;
      url?: string;
      snippet?: string;
      summary?: string;
      content?: string;
      rerank_score?: number;
    }>;
  };
  return (json.results ?? []).slice(0, limit).map((r) => ({
    title: cleanText(r.title, 160),
    url: r.url ?? '',
    snippet: cleanText(r.summary || r.snippet, MAX_SNIPPET_CHARS),
    source: 'deepseek',
    ...(typeof r.rerank_score === 'number' ? { score: Number(r.rerank_score.toFixed(2)) } : {}),
    ...(needContent && r.content ? { content: cleanMarkdown(r.content, DEFAULT_MAX_CONTENT_CHARS).text } : {}),
  }));
}

async function fetchDeepSeekPage(
  apiKey: string,
  url: string,
  maxChars: number,
  cwd?: string,
): Promise<WebPageFetchResult> {
  const cooldownReason = getDeepSeekCooldownReason(apiKey);
  if (cooldownReason) {
    return { url, ok: false, source: 'deepseek', error: `DeepSeek Fetch ${cooldownReason}` };
  }
  try {
    const res = await fetch('https://api.deepseek.com/v1/tools/fetch', {
      method: 'POST',
      signal: AbortSignal.timeout(15000),
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({ url }),
    });
    if (!res.ok) {
      tripDeepSeekCooldown(apiKey, res.status);
      return { url, ok: false, source: 'deepseek', error: `DeepSeek Fetch HTTP ${res.status}` };
    }
    const json = (await res.json()) as { title?: string; content?: string; markdown?: string };
    const raw = json.content || json.markdown || '';
    const { text, fullText, truncated } = cleanMarkdown(raw, maxChars);
    const saved = truncated ? persistTruncatedWebContent(cwd, url, fullText) : null;
    return {
      url,
      ok: Boolean(text),
      source: 'deepseek',
      ...(json.title ? { title: cleanText(json.title, 160) } : {}),
      content: text,
      truncated,
      ...(saved ?? {}),
      ...(!text ? { error: '页面内容为空' } : {}),
    };
  } catch (err) {
    return {
      url,
      ok: false,
      source: 'deepseek',
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

async function searchTavily(apiKey: string, query: string, limit: number): Promise<WebSearchResult[]> {
  const res = await fetch('https://api.tavily.com/search', {
    method: 'POST',
    signal: AbortSignal.timeout(10000),
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ api_key: apiKey, query, max_results: limit }),
  });
  if (!res.ok) throw new Error(`Tavily HTTP ${res.status}`);
  const json = (await res.json()) as {
    results?: Array<{ title?: string; url?: string; content?: string; score?: number }>;
  };
  return (json.results ?? []).slice(0, limit).map((r) => ({
    title: cleanText(r.title, 160),
    url: r.url ?? '',
    snippet: cleanText(r.content, MAX_SNIPPET_CHARS),
    source: 'tavily',
    ...(typeof r.score === 'number' ? { score: Number(r.score.toFixed(2)) } : {}),
  }));
}

async function searchSearxng(baseUrl: string, query: string, limit: number): Promise<WebSearchResult[]> {
  const res = await fetch(
    `${baseUrl.replace(/\/$/, '')}/search?q=${encodeURIComponent(query)}&format=json`,
    { signal: AbortSignal.timeout(10000) },
  );
  if (!res.ok) throw new Error(`SearXNG HTTP ${res.status}`);
  const json = (await res.json()) as {
    results?: Array<{ title?: string; url?: string; content?: string }>;
  };
  return (json.results ?? []).slice(0, limit).map((r) => ({
    title: cleanText(r.title, 160),
    url: r.url ?? '',
    snippet: cleanText(r.content, MAX_SNIPPET_CHARS),
    source: 'searxng',
  }));
}

async function searchBingDirectFallback(query: string, limit: number): Promise<WebSearchResult[]> {
  // Lightweight direct fetch to cn.bing.com allowing standard redirects when open-websearch's
  // strict 1-redirect regional guard trips under proxies.
  const parserPath = require.resolve('open-websearch/build/engines/bing/parser.js');
  const { parseBingSearchResults } = (await import(pathToFileURL(parserPath).href)) as {
    parseBingSearchResults: (html: string, limit: number) => Array<{
      title?: string;
      url?: string;
      description?: string;
    }>;
  };
  const hasCjk = /[\u4e00-\u9fff]/.test(query);
  const url = hasCjk
    ? `https://cn.bing.com/search?q=${encodeURIComponent(query)}&setlang=zh-CN&ensearch=0`
    : `https://cn.bing.com/search?q=${encodeURIComponent(query)}&ensearch=1`;
  const res = await fetch(url, {
    signal: AbortSignal.timeout(ENGINE_TIMEOUT_MS),
    redirect: 'follow',
    headers: {
      'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36',
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': hasCjk ? 'zh-CN,zh;q=0.9,en;q=0.8' : 'en-US,en;q=0.9,zh-CN;q=0.6',
    },
  });
  if (!res.ok) throw new Error(`cn.bing HTTP ${res.status}`);
  const html = await res.text();
  const parsed = parseBingSearchResults(html, limit) ?? [];
  return parsed
    .filter((r) => r.url && r.title)
    .slice(0, limit)
    .map((r) => ({
      title: cleanText(r.title, 160),
      url: r.url!,
      snippet: cleanText(r.description, MAX_SNIPPET_CHARS),
      source: 'bing',
    }));
}

/**
 * Sanity-check that scraped search results actually relate to the query tokens
 * (guards against Bing/Baidu returning generic trending/captcha-adjacent pages).
 */
function hasQueryRelevance(query: string, results: WebSearchResult[]): boolean {
  if (results.length === 0) return false;
  const cleaned = query
    .replace(/\bsite:[^\s]+/gi, ' ')
    .replace(/["'“”‘’`]/g, ' ')
    .trim();
  const tokens = cleaned
    .split(/[\s,，、/|+()（）-]+/)
    .map((t) => t.trim().toLowerCase())
    .filter((t) => t.length >= 2 && !/^(vs|and|or|the|for|with|in|of|to|how|what|why|的|和|与|对比|怎么|如何)$/.test(t));

  if (tokens.length === 0) return true;

  const haystack = results
    .map((r) => `${r.title} ${r.snippet} ${r.url}`.toLowerCase())
    .join('\n');

  // At least one meaningful token (or 4-char core stem of a part number) must appear
  return tokens.some((tok) => {
    if (haystack.includes(tok)) return true;
    const digits = tok.match(/[a-z]*\d{3,}[a-z]*/i)?.[0];
    return Boolean(digits && haystack.includes(digits));
  });
}

async function runOpenWebSearchEngine(
  runtime: OpenWebSearchRuntime,
  engine: string,
  query: string,
  limit: number,
): Promise<WebSearchResult[]> {
  const execPromise = runtime.services.search.execute({
    query,
    engines: [engine],
    limit,
    searchMode: 'request',
  });
  const out = await Promise.race([
    execPromise,
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error(`${engine} timed out`)), ENGINE_TIMEOUT_MS),
    ),
  ]);
  const mapped: WebSearchResult[] = (out.results ?? [])
    .filter((r) => r.url && r.title)
    .slice(0, limit)
    .map((r) => ({
      title: cleanText(r.title, 160),
      url: r.url!,
      snippet: cleanText(r.description, MAX_SNIPPET_CHARS),
      source: r.engine || engine,
    }));

  if (mapped.length > 0) {
    if (hasQueryRelevance(query, mapped)) return mapped;
    throw new Error(`${engine} returned off-topic/polluted results`);
  }

  // For Bing, if open-websearch hit regional redirect guard, try direct cn.bing fetch once
  if (
    engine === 'bing' &&
    out.partialFailures.some((f) => f.message.toLowerCase().includes('regional redirect'))
  ) {
    const directHits = await searchBingDirectFallback(query, limit);
    if (directHits.length > 0 && hasQueryRelevance(query, directHits)) {
      return directHits;
    }
    throw new Error('bing direct fallback returned no relevant results');
  }

  if (out.partialFailures.length > 0) {
    throw new Error(out.partialFailures[0].message);
  }
  return [];
}

async function fetchPageWithOpenWebSearch(
  url: string,
  maxChars: number,
  cwd?: string,
): Promise<WebPageFetchResult> {
  const runtime = await getOpenWebSearchRuntime();
  if (!runtime) {
    return { url, ok: false, source: 'open-websearch', error: 'open-websearch 运行时不可用' };
  }

  const lower = url.toLowerCase();
  try {
    let rawRes: unknown;
    let source = 'open-websearch:web';

    if (lower.includes('blog.csdn.net/')) {
      source = 'open-websearch:csdn';
      rawRes = await runtime.services.fetchCsdnArticle.execute({ url });
    } else if (lower.includes('juejin.cn/post/')) {
      source = 'open-websearch:juejin';
      rawRes = await runtime.services.fetchJuejinArticle.execute({ url });
    } else if (lower.includes('linux.do/t/')) {
      source = 'open-websearch:linuxdo';
      rawRes = await runtime.services.fetchLinuxDoArticle.execute({ url });
    } else if (/^https?:\/\/github\.com\/[^/]+\/[^/]+\/?$/i.test(url)) {
      source = 'open-websearch:github';
      rawRes = await runtime.services.fetchGithubReadme.execute({ url });
    } else {
      rawRes = await runtime.services.fetchWeb.execute({
        url,
        maxChars: cwd ? 60000 : Math.min(maxChars + 500, MAX_CONTENT_CHARS_CAP),
        readability: true,
        includeLinks: false,
      });
    }

    let title: string | undefined;
    let rawText = '';
    if (typeof rawRes === 'string') {
      rawText = rawRes;
    } else if (rawRes && typeof rawRes === 'object') {
      const rec = rawRes as Record<string, unknown>;
      if (typeof rec.title === 'string') title = cleanText(rec.title, 160);
      rawText =
        (typeof rec.content === 'string' && rec.content) ||
        (typeof rec.markdown === 'string' && rec.markdown) ||
        (typeof rec.text === 'string' && rec.text) ||
        '';
    }

    const { text, fullText, truncated } = cleanMarkdown(rawText, maxChars);
    const saved = truncated ? persistTruncatedWebContent(cwd, url, fullText) : null;
    return {
      url,
      ok: Boolean(text),
      source,
      ...(title ? { title } : {}),
      content: text,
      truncated,
      ...(saved ?? {}),
      ...(!text ? { error: '未能提取到有效正文' } : {}),
    };
  } catch (err) {
    return {
      url,
      ok: false,
      source: 'open-websearch',
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

async function fetchPageDirectFallback(
  url: string,
  maxChars: number,
  cwd?: string,
): Promise<WebPageFetchResult> {
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase();
    if (
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host === '::1' ||
      host.startsWith('10.') ||
      host.startsWith('192.168.') ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(host)
    ) {
      return { url, ok: false, source: 'direct', error: '禁止抓取本地/内网地址' };
    }
    const res = await fetch(url, {
      signal: AbortSignal.timeout(12000),
      redirect: 'follow',
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36',
        Accept: 'application/json,text/markdown,text/plain,text/html;q=0.9,*/*;q=0.8',
      },
    });
    if (!res.ok) {
      return { url, ok: false, source: 'direct', error: `HTTP ${res.status}` };
    }
    const ct = (res.headers.get('content-type') || '').toLowerCase();
    if (ct.includes('application/pdf')) {
      return {
        url,
        ok: false,
        source: 'direct',
        error: '该链接是 PDF 二进制文件，请直接调用 fetch_datasheet(pdf_url=...) 下载后用 pdf_reader 工具按页精读',
      };
    }
    const raw = await res.text();
    let extracted = raw;
    let title: string | undefined;
    const isHtml = ct.includes('html') || /^\s*<!doctype\s+html|<html[\s>]/i.test(raw);
    if (isHtml) {
      const m = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(raw);
      if (m) title = cleanText(m[1], 160);
      extracted = raw
        .replace(/<script[\s\S]*?<\/script>/gi, ' ')
        .replace(/<style[\s\S]*?<\/style>/gi, ' ')
        .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
        .replace(/<\/(p|div|li|tr|h[1-6]|br)>/gi, '\n')
        .replace(/<[^>]+>/g, ' ')
        .replace(/&nbsp;/g, ' ')
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>');
    }
    const preserveLayout = !isHtml;
    const { text, fullText, truncated } = cleanMarkdown(extracted, maxChars, preserveLayout);
    const saved = truncated ? persistTruncatedWebContent(cwd, url, fullText, ct) : null;
    return {
      url,
      ok: Boolean(text),
      source: 'direct',
      ...(title ? { title } : {}),
      content: text,
      truncated,
      ...(saved ?? {}),
      ...(!text ? { error: '未能提取到有效正文' } : {}),
    };
  } catch (err) {
    return {
      url,
      ok: false,
      source: 'direct',
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function fetchWebPage(
  url: string,
  maxChars = DEFAULT_MAX_CONTENT_CHARS,
  cwd?: string,
): Promise<WebPageFetchResult> {
  // Fast path: raw GitHub / JSON / code / plaintext files bypass HTML scrapers and DeepSeek Fetch directly
  if (isDirectTextUrl(url)) {
    const directFirst = await fetchPageDirectFallback(url, maxChars, cwd);
    if (directFirst.ok) return directFirst;
  }
  const dsKey = resolveDeepSeekApiKey();
  if (dsKey && !getDeepSeekCooldownReason(dsKey)) {
    const dsRes = await fetchDeepSeekPage(dsKey, url, maxChars, cwd);
    if (dsRes.ok) return dsRes;
  }
  const owsRes = await Promise.race([
    fetchPageWithOpenWebSearch(url, maxChars, cwd),
    new Promise<WebPageFetchResult>((resolve) =>
      setTimeout(
        () => resolve({ url, ok: false, source: 'open-websearch', error: 'open-websearch fetch timed out' }),
        12000,
      ),
    ),
  ]);
  if (owsRes.ok) return owsRes;
  const directRes = await fetchPageDirectFallback(url, maxChars, cwd);
  return directRes.ok ? directRes : owsRes;
}

function dedupeResults(items: WebSearchResult[], limit: number): WebSearchResult[] {
  const seen = new Set<string>();
  const out: WebSearchResult[] = [];
  for (const item of items) {
    const key = item.url.trim().toLowerCase().replace(/\/$/, '');
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(item);
    if (out.length >= limit) break;
  }
  return out;
}

/**
 * Unified multi-source web search & optional page content fetch.
 * Priority routing:
 *   1. DeepSeek Standalone Search & Fetch API (if DEEPSEEK_API_KEY / auth.json configured)
 *   2. Tavily / SearXNG (if configured via env)
 *   3. Free open-webSearch multi-engine fallback: Bing (cn.bing) first -> Sogou -> DuckDuckGo -> Baidu -> CSDN
 */
export async function unifiedWebSearch(input: UnifiedWebSearchInput): Promise<UnifiedWebSearchOutput> {
  const query = (input.query ?? '').trim();
  const limit = Math.min(Math.max(1, input.limit ?? 5), 10);
  const fetchTop = Math.min(Math.max(0, input.fetch_top ?? 0), 2);
  const maxContentChars = Math.min(Math.max(500, input.max_content_chars ?? DEFAULT_MAX_CONTENT_CHARS), MAX_CONTENT_CHARS_CAP);
  const cwd = input.cwd?.trim() || undefined;
  const explicitFetchUrls = Array.isArray(input.fetch_urls)
    ? input.fetch_urls.map((u) => String(u).trim()).filter((u) => /^https?:\/\//i.test(u)).slice(0, 3)
    : [];

  if (!query && explicitFetchUrls.length === 0) {
    return { ok: false, results: [], error: '请提供 query（搜索词）或 fetch_urls（要抓取的网页链接）' };
  }

  // URL-only fetch mode
  if (!query && explicitFetchUrls.length > 0) {
    const pages = await Promise.all(
      explicitFetchUrls.map((u) => fetchWebPage(u, maxContentChars, cwd)),
    );
    return {
      ok: pages.some((p) => p.ok),
      provider_used: pages.find((p) => p.ok)?.source,
      results: [],
      fetched_pages: pages,
    };
  }

  const tried: NonNullable<UnifiedWebSearchOutput['tried']> = [];
  const toolsCfg = readToolsConfig();
  const dsKey = resolveDeepSeekApiKey();
  const tavilyKey = toolsCfg.search.tavilyApiKey || process.env.TAVILY_API_KEY?.trim() || null;
  const searxngUrl = toolsCfg.search.searxngUrl || process.env.SEARXNG_URL?.trim() || null;

  const requestedEngines = Array.isArray(input.engines)
    ? input.engines.map((e) => e.trim().toLowerCase()).filter(Boolean)
    : [];

  // Build ordered provider route
  const route: string[] = [];
  if (requestedEngines.length > 0) {
    route.push(...requestedEngines);
  } else {
    const preferredFromCfg = toolsCfg.search.provider !== 'auto' ? toolsCfg.search.provider : '';
    const preferredEnv = preferredFromCfg || (process.env.EDA_SEARCH_PROVIDER ?? '').trim().toLowerCase();
    if (preferredEnv && preferredEnv !== 'auto') route.push(preferredEnv);
    if (dsKey) route.push('deepseek');
    if (tavilyKey) route.push('tavily');
    if (searxngUrl) route.push('searxng');
    route.push(...DEFAULT_FREE_ENGINES);
  }
  const uniqueRoute = Array.from(new Set(route));

  let collected: WebSearchResult[] = [];
  let providerUsed: string | undefined;
  let owsRuntime: OpenWebSearchRuntime | null | undefined;
  const minSufficient = Math.min(limit, 3);

  for (const engine of uniqueRoute) {
    try {
      let hits: WebSearchResult[] = [];
      if (engine === 'deepseek') {
        if (!dsKey) {
          tried.push({ provider: 'deepseek', status: 'error', reason: '未配置 DEEPSEEK_API_KEY' });
          continue;
        }
        const cooldownReason = getDeepSeekCooldownReason(dsKey);
        if (cooldownReason) {
          tried.push({ provider: 'deepseek', status: 'error', reason: `已熔断跳过: ${cooldownReason}` });
          continue;
        }
        hits = await searchDeepSeek(dsKey, query, limit, false);
      } else if (engine === 'tavily') {
        if (!tavilyKey) {
          tried.push({ provider: 'tavily', status: 'error', reason: '未配置 TAVILY_API_KEY' });
          continue;
        }
        hits = await searchTavily(tavilyKey, query, limit);
      } else if (engine === 'searxng') {
        if (!searxngUrl) {
          tried.push({ provider: 'searxng', status: 'error', reason: '未配置 SEARXNG_URL' });
          continue;
        }
        hits = await searchSearxng(searxngUrl, query, limit);
      } else {
        if (owsRuntime === undefined) {
          owsRuntime = await getOpenWebSearchRuntime();
        }
        if (!owsRuntime) {
          tried.push({ provider: engine, status: 'error', reason: 'open-websearch 未就绪' });
          continue;
        }
        hits = await runOpenWebSearchEngine(owsRuntime, engine, query, limit);
      }

      if (hits.length > 0) {
        tried.push({ provider: engine, status: 'ok', count: hits.length });
        collected = dedupeResults([...collected, ...hits], limit);
        if (!providerUsed) providerUsed = engine;
        if (collected.length >= minSufficient && requestedEngines.length <= 1) {
          break;
        }
      } else {
        tried.push({ provider: engine, status: 'empty', count: 0 });
      }
    } catch (err) {
      tried.push({
        provider: engine,
        status: 'error',
        reason: cleanText(err instanceof Error ? err.message : String(err), 120),
      });
    }
  }

  // Fallback retry once without exact quotes when all engines returned 0 results
  if (collected.length === 0 && /["“”]/.test(query)) {
    const relaxedQuery = query.replace(/["“”]/g, ' ').replace(/\s+/g, ' ').trim();
    if (relaxedQuery && relaxedQuery !== query) {
      try {
        const directHits = await searchBingDirectFallback(relaxedQuery, limit);
        if (directHits.length > 0 && hasQueryRelevance(relaxedQuery, directHits)) {
          collected = dedupeResults(directHits, limit);
          providerUsed = 'bing(unquoted)';
          tried.push({ provider: 'bing(unquoted)', status: 'ok', count: collected.length });
        }
      } catch {
        // non-fatal
      }
    }
  }

  // Optional one-shot content fetch (either explicit fetch_urls or top N search results)
  const urlsToFetch =
    explicitFetchUrls.length > 0
      ? explicitFetchUrls
      : fetchTop > 0
        ? collected.slice(0, fetchTop).map((r) => r.url)
        : [];

  let fetchedPages: WebPageFetchResult[] | undefined;
  if (urlsToFetch.length > 0) {
    fetchedPages = await Promise.all(urlsToFetch.map((u) => fetchWebPage(u, maxContentChars, cwd)));
  }

  return {
    ok: collected.length > 0 || Boolean(fetchedPages?.some((p) => p.ok)),
    query,
    ...(providerUsed ? { provider_used: providerUsed } : {}),
    tried,
    results: collected,
    ...(fetchedPages ? { fetched_pages: fetchedPages } : {}),
    ...(collected.length === 0 ? { error: '所有搜索源均未返回结果，请尝试精简关键词或配置 DEEPSEEK_API_KEY / TAVILY_API_KEY' } : {}),
  };
}

/**
 * Backward-compatible factory wrapping unifiedWebSearch.
 */
export function createSearchProvider(): SearchProvider {
  return {
    name: 'unified-multi-source',
    async search(query, limit = 5) {
      const res = await unifiedWebSearch({ query, limit });
      return res.results;
    },
  };
}
