import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { readToolsConfig, resolveProviderApiKey, resolveProviderBaseUrl } from './toolsConfig.js';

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

export type WebSearchMode = 'auto' | 'module' | 'datasheet';

export interface UnifiedWebSearchInput {
  query?: string;
  limit?: number;
  fetch_urls?: string[];
  fetch_top?: number;
  engines?: string[];
  max_content_chars?: number;
  cwd?: string;
  mode?: WebSearchMode;
  /** When true (e.g. interactive test from Settings UI), bypasses & resets provider cooldowns. */
  bypass_cooldown?: boolean;
}

export interface UnifiedWebSearchOutput {
  ok: boolean;
  query?: string;
  provider_used?: string;
  synthesized_summary?: string;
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
const EN_FREE_ENGINES = ['bing', 'duckduckgo', 'sogou', 'baidu', 'csdn'] as const;
const MAX_SNIPPET_CHARS = 360;
const MAX_RICH_SNIPPET_CHARS = 900;
const MAX_SYNTHESIZED_SUMMARY_CHARS = 2200;
const DEFAULT_MAX_CONTENT_CHARS = 3500;
const MAX_CONTENT_CHARS_CAP = 12000;
const MAX_SAVED_WEB_CHARS = 512 * 1024;
const ENGINE_TIMEOUT_MS = 8000;
const AUTH_COOLDOWN_MS = 15 * 60 * 1000;
const RATE_LIMIT_COOLDOWN_MS = 2 * 60 * 1000;
const NETWORK_COOLDOWN_MS = 60 * 1000;
const NETWORK_FAILURE_STREAK_WINDOW_MS = 90 * 1000;
const NETWORK_FAILURE_TRIP_THRESHOLD = 2;
const TRANSIENT_NETWORK_RETRY_DELAY_MS = 450;
const TRANSIENT_NETWORK_RETRY_MAX_ELAPSED_MS = 12_000;
const MIN_RICH_HTML_CHARS = 250;

const providerCooldownByKey = new Map<string, { until: number; reason: string }>();
const providerNetworkFailuresByKey = new Map<string, { count: number; lastAt: number }>();

function hashKeyPrefix(key: string): string {
  return crypto.createHash('sha256').update(key).digest('hex').slice(0, 12);
}

function cooldownMapKey(provider: string, apiKey: string): string {
  return `${provider.toLowerCase()}:${hashKeyPrefix(apiKey)}`;
}

export function clearSearchProviderCooldowns(): void {
  providerCooldownByKey.clear();
  providerNetworkFailuresByKey.clear();
}

function recordProviderSuccess(provider: string, apiKey: string): void {
  const k = cooldownMapKey(provider, apiKey);
  providerCooldownByKey.delete(k);
  providerNetworkFailuresByKey.delete(k);
}

async function fetchWithTransientNetworkRetry(
  doFetch: () => Promise<Response>,
  retryDelayMs = TRANSIENT_NETWORK_RETRY_DELAY_MS,
): Promise<Response> {
  const startedAt = Date.now();
  try {
    return await doFetch();
  } catch (err) {
    // Only retry fast socket/TLS/proxy glitches (<12s); never double a full 30s hang.
    if (Date.now() - startedAt >= TRANSIENT_NETWORK_RETRY_MAX_ELAPSED_MS) {
      throw err;
    }
    await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
    return await doFetch();
  }
}

function getProviderCooldownReason(provider: string, apiKey: string): string | null {
  const k = cooldownMapKey(provider, apiKey);
  const entry = providerCooldownByKey.get(k);
  if (!entry) return null;
  if (Date.now() >= entry.until) {
    providerCooldownByKey.delete(k);
    return null;
  }
  return entry.reason;
}

function tripProviderCooldown(provider: string, apiKey: string, status: number): void {
  if (status === 429) {
    providerCooldownByKey.set(cooldownMapKey(provider, apiKey), {
      until: Date.now() + RATE_LIMIT_COOLDOWN_MS,
      reason: 'HTTP 429（请求限流/配额暂满，2 分钟内自动跳过）',
    });
    return;
  }
  if (status === 401 || status === 402 || status === 403 || status === 404 || status === 410) {
    const label =
      status === 402
        ? 'HTTP 402（余额不足或未开通搜索服务，15 分钟内自动跳过）'
        : status === 404 || status === 410
          ? `HTTP ${status}（搜索接口不可用，15 分钟内自动跳过）`
          : `HTTP ${status}（鉴权/权限拒绝，15 分钟内自动跳过）`;
    providerCooldownByKey.set(cooldownMapKey(provider, apiKey), {
      until: Date.now() + AUTH_COOLDOWN_MS,
      reason: label,
    });
  }
}

function tripProviderNetworkCooldown(provider: string, apiKey: string, err: unknown): void {
  const msg = err instanceof Error ? err.message : String(err);
  const k = cooldownMapKey(provider, apiKey);
  const now = Date.now();
  const prev = providerNetworkFailuresByKey.get(k);
  const count = prev && now - prev.lastAt <= NETWORK_FAILURE_STREAK_WINDOW_MS ? prev.count + 1 : 1;
  providerNetworkFailuresByKey.set(k, { count, lastAt: now });
  // Do NOT lock out a working provider on a single transient socket blip;
  // require 2 consecutive network failures before entering cooldown.
  if (count < NETWORK_FAILURE_TRIP_THRESHOLD) {
    return;
  }
  providerCooldownByKey.set(k, {
    until: now + NETWORK_COOLDOWN_MS,
    reason: `网络不可达/超时（${cleanText(msg, 60)}，连续 ${count} 次失败，60 秒内自动跳过）`,
  });
}

const LOGIN_WALL_HOSTS = [
  'taobao.com',
  'tmall.com',
  '1688.com',
  'jd.com',
  'yangkeduo.com',
  'pinduoduo.com',
  'xiaohongshu.com',
  'wenku.baidu.com',
  'docin.com',
] as const;

const CONTENT_FARM_HOSTS = [
  'docin.com',
  'doc88.com',
  'wenku.baidu.com',
  'book118.com',
  'renrendoc.com',
  'mbalib.com',
  '360doc.com',
] as const;

const AUTHORITATIVE_HARDWARE_HOSTS = [
  'ti.com',
  'st.com',
  'analog.com',
  'nxp.com',
  'nexperia.com',
  'onsemi.com',
  'diodes.com',
  'espressif.com',
  'microchip.com',
  'infineon.com',
  'monolithicpower.com',
  'richtek.com',
  'sensirion.com',
  'bosch-sensortec.com',
  'rohm.com',
  'vishay.com',
  'gigadevice.com',
  'gd32mcu.com',
  'wch.cn',
  'wch-ic.com',
  'sg-micro.com',
  '3peak.com',
  'southchip.com',
  'silergy.com',
  'novosns.com',
  'chipsea.com',
  'puyasemi.com',
  'nationstech.com',
  'renesas.com',
  'winbond.com',
  'semtech.com',
  'lcsc.com',
  'szlcsc.com',
  'digikey.com',
  'oshwhub.com',
  'waveshare.net',
  'waveshare.com',
  'wiki.dfrobot.com.cn',
  'wiki.seeedstudio.com',
  'github.com',
] as const;

const LOW_QUALITY_EN_BING_HOSTS = [
  'zhidao.baidu.com',
  'jingyan.baidu.com',
  'baijiahao.baidu.com',
  'sohu.com',
  '163.com',
  'sina.com.cn',
  'csdn.net',
] as const;

function hostMatchesList(hostname: string, list: readonly string[]): boolean {
  const host = hostname.toLowerCase();
  return list.some((domain) => host === domain || host.endsWith(`.${domain}`));
}

function parseHostname(rawUrl: string): string | null {
  try {
    return new URL(rawUrl).hostname.toLowerCase();
  } catch {
    return null;
  }
}

export function isLoginWallHost(rawUrl: string): boolean {
  const host = parseHostname(rawUrl);
  return host ? hostMatchesList(host, LOGIN_WALL_HOSTS) : false;
}

export function isContentFarmHost(rawUrl: string): boolean {
  const host = parseHostname(rawUrl);
  return host ? hostMatchesList(host, CONTENT_FARM_HOSTS) : false;
}

export function isAuthoritativeHardwareHost(rawUrl: string): boolean {
  const host = parseHostname(rawUrl);
  return host ? hostMatchesList(host, AUTHORITATIVE_HARDWARE_HOSTS) : false;
}

function isPdfLinkUrl(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl);
    const p = u.pathname.toLowerCase();
    return p.endsWith('.pdf') || rawUrl.toLowerCase().includes('.pdf?');
  } catch {
    return /\.pdf(?:$|\?)/i.test(rawUrl);
  }
}

function isPrivateOrLoopbackHost(hostname: string): boolean {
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
    /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
    /^f[cd][0-9a-f]{2}:/i.test(host) ||
    /^fe80:/i.test(host)
  );
}

const MODULE_INTENT_RE = /(?:淘宝|模块|引脚|排针|微雪|立创|开源|尺寸|接线)/;

export function isChineseOrModuleQuery(query: string, mode?: WebSearchMode): boolean {
  if (mode === 'module') return true;
  if (mode === 'datasheet') return false;
  return /[\u4e00-\u9fff]/.test(query) || MODULE_INTENT_RE.test(query);
}

export function scoreHardwareSearchResult(result: WebSearchResult): number {
  if (isContentFarmHost(result.url)) return -50;
  let score = 0;
  if (isAuthoritativeHardwareHost(result.url)) score += 30;
  if (isPdfLinkUrl(result.url)) score += 20;
  return score;
}

export function rerankHardwareSearchResults(results: WebSearchResult[]): WebSearchResult[] {
  return results
    .map((item, idx) => ({ item, idx, rankScore: scoreHardwareSearchResult(item) }))
    .sort((a, b) => (b.rankScore !== a.rankScore ? b.rankScore - a.rankScore : a.idx - b.idx))
    .map((x) => x.item);
}

function isLowQualityEnglishBingHit(result: WebSearchResult): boolean {
  if (isContentFarmHost(result.url)) return true;
  if (isAuthoritativeHardwareHost(result.url) || isPdfLinkUrl(result.url)) return false;
  const host = parseHostname(result.url);
  if (!host) return true;
  if (hostMatchesList(host, LOW_QUALITY_EN_BING_HOSTS)) return true;
  if (host.endsWith('.cn')) return true;
  return false;
}

export function shouldContinueAfterBingOnEnglishQuery(hits: WebSearchResult[]): boolean {
  return hits.length > 0 && hits.every((h) => isLowQualityEnglishBingHit(h));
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

function cleanSummary(raw: string | undefined, maxLen: number): string {
  if (!raw) return '';
  const normalized = raw.replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  if (normalized.length <= maxLen) return normalized;
  return `${normalized.slice(0, Math.max(0, maxLen - 3)).trimEnd()}...`;
}

function normalizeGeminiBaseUrl(rawUrl: string): string {
  let u = rawUrl.trim().replace(/\/+$/, '');
  for (let i = 0; i < 3; i++) {
    const next = u.replace(/\/(?:openai|v1beta|v1)$/i, '').replace(/\/+$/, '');
    if (next === u) break;
    u = next;
  }
  return u || 'https://generativelanguage.googleapis.com';
}

function resolveGeminiApiKey(toolsCfg = readToolsConfig()): string | null {
  return (
    toolsCfg.search.geminiApiKey?.trim() ||
    resolveProviderApiKey('google') ||
    resolveProviderApiKey('gemini') ||
    process.env.GEMINI_API_KEY?.trim() ||
    process.env.GOOGLE_API_KEY?.trim() ||
    null
  );
}

function resolveGeminiBaseUrl(toolsCfg = readToolsConfig()): string {
  const explicit = toolsCfg.search.geminiBaseUrl?.trim();
  if (explicit) return normalizeGeminiBaseUrl(explicit);
  const inherited = resolveProviderBaseUrl('google') || resolveProviderBaseUrl('gemini');
  if (inherited) return normalizeGeminiBaseUrl(inherited);
  return 'https://generativelanguage.googleapis.com';
}

function resolveZhipuApiKey(toolsCfg = readToolsConfig()): string | null {
  return (
    toolsCfg.search.zhipuApiKey?.trim() ||
    resolveProviderApiKey('zhipu') ||
    resolveProviderApiKey('zai') ||
    null
  );
}

function buildGeminiThinkingConfig(model: string): Record<string, unknown> | undefined {
  const low = model.trim().toLowerCase();
  if (/gemini-(?:[3-9]|\d{2,})(?:[.-]|$)/.test(low)) {
    return { thinkingLevel: 'minimal' };
  }
  if (/gemini-2\.5/.test(low)) {
    return { thinkingBudget: low.includes('pro') ? 128 : 0 };
  }
  return undefined;
}

async function searchGeminiGrounding(
  apiKey: string,
  baseUrl: string,
  model: string,
  query: string,
  limit: number,
): Promise<{ results: WebSearchResult[]; synthesized_summary?: string }> {
  const hasCjk = /[\u4e00-\u9fff]/.test(query);
  const promptText = hasCjk
    ? `请联网检索并简洁、客观地汇总与以下查询直接相关的准确技术规格、引脚定义、尺寸、型号或数据手册信息：${query}`
    : `Search the web and provide a concise, factual technical summary (specifications, pinouts, dimensions, part numbers, or datasheet details) for: ${query}`;

  const endpoint = `${normalizeGeminiBaseUrl(baseUrl)}/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const thinkingConfig = buildGeminiThinkingConfig(model);
  const sendGenerate = async (includeThinking: boolean, maxOutputTokens: number): Promise<Response> =>
    fetch(endpoint, {
      method: 'POST',
      signal: AbortSignal.timeout(30000),
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey,
      },
      body: JSON.stringify({
        contents: [{ parts: [{ text: promptText }] }],
        tools: [{ googleSearch: {} }],
        generationConfig: {
          temperature: 0.1,
          maxOutputTokens,
          ...(includeThinking && thinkingConfig ? { thinkingConfig } : {}),
        },
      }),
    });

  let res: Response;
  try {
    res = await fetchWithTransientNetworkRetry(() => sendGenerate(Boolean(thinkingConfig), 2048));
    // If a specific model/relay rejects thinkingConfig with HTTP 400, retry once cleanly without it
    if (res.status === 400 && thinkingConfig) {
      res = await fetchWithTransientNetworkRetry(() => sendGenerate(false, 4096));
    }
  } catch (err) {
    tripProviderNetworkCooldown('gemini_grounding', apiKey, err);
    throw err;
  }

  if (!res.ok) {
    tripProviderCooldown('gemini_grounding', apiKey, res.status);
    throw new Error(`Gemini Grounding HTTP ${res.status}`);
  }
  recordProviderSuccess('gemini_grounding', apiKey);

  const json = (await res.json()) as {
    candidates?: Array<{
      content?: { parts?: Array<{ text?: string; thought?: boolean }> };
      groundingMetadata?: {
        groundingChunks?: Array<{ web?: { uri?: string; title?: string } }>;
        groundingSupports?: Array<{
          segment?: { text?: string };
          groundingChunkIndices?: number[];
        }>;
      };
    }>;
  };

  const candidate = json.candidates?.[0];
  const rawSummary = (candidate?.content?.parts ?? [])
    .filter((p) => p.thought !== true)
    .map((p) => (typeof p.text === 'string' ? p.text : ''))
    .filter(Boolean)
    .join('\n');
  const synthesizedSummary = cleanSummary(rawSummary, MAX_SYNTHESIZED_SUMMARY_CHARS);

  const chunks = candidate?.groundingMetadata?.groundingChunks ?? [];
  const supports = candidate?.groundingMetadata?.groundingSupports ?? [];
  const snippetsByChunk = new Map<number, string[]>();
  for (const sup of supports) {
    const segText = sup.segment?.text?.trim();
    if (!segText) continue;
    for (const idx of sup.groundingChunkIndices ?? []) {
      if (typeof idx !== 'number') continue;
      const list = snippetsByChunk.get(idx) ?? [];
      if (!list.includes(segText)) {
        list.push(segText);
        snippetsByChunk.set(idx, list);
      }
    }
  }

  const results: WebSearchResult[] = [];
  for (let i = 0; i < chunks.length; i++) {
    const web = chunks[i]?.web;
    const uri = web?.uri?.trim() ?? '';
    if (!uri || !/^https?:\/\//i.test(uri)) continue;
    const title = cleanText(web?.title || uri, 160);
    const supportJoined = (snippetsByChunk.get(i) ?? []).join(' ');
    const snippet = cleanText(supportJoined || synthesizedSummary || title, MAX_RICH_SNIPPET_CHARS);
    results.push({
      title,
      url: uri,
      snippet,
      source: 'gemini_grounding',
    });
  }

  return {
    results: results.slice(0, Math.max(limit * 2, 10)),
    ...(synthesizedSummary ? { synthesized_summary: synthesizedSummary } : {}),
  };
}

async function searchSerper(apiKey: string, query: string, limit: number): Promise<WebSearchResult[]> {
  const hasCjk = /[\u4e00-\u9fff]/.test(query);
  let res: Response;
  try {
    res = await fetchWithTransientNetworkRetry(() =>
      fetch('https://google.serper.dev/search', {
        method: 'POST',
        signal: AbortSignal.timeout(10000),
        headers: {
          'Content-Type': 'application/json',
          'X-API-KEY': apiKey,
        },
        body: JSON.stringify({
          q: query,
          gl: hasCjk ? 'cn' : 'us',
          hl: hasCjk ? 'zh-cn' : 'en',
          num: Math.min(Math.max(limit, 5), 10),
        }),
      }),
    );
  } catch (err) {
    tripProviderNetworkCooldown('serper', apiKey, err);
    throw err;
  }

  if (!res.ok) {
    tripProviderCooldown('serper', apiKey, res.status);
    throw new Error(`Serper HTTP ${res.status}`);
  }
  recordProviderSuccess('serper', apiKey);

  const json = (await res.json()) as {
    answerBox?: { title?: string; answer?: string; snippet?: string; link?: string };
    knowledgeGraph?: { title?: string; description?: string; descriptionLink?: string; website?: string };
    organic?: Array<{ title?: string; link?: string; snippet?: string }>;
  };

  const results: WebSearchResult[] = (json.organic ?? [])
    .filter((r) => r.link && /^https?:\/\//i.test(r.link))
    .map((r) => ({
      title: cleanText(r.title || r.link, 160),
      url: r.link!,
      snippet: cleanText(r.snippet, MAX_RICH_SNIPPET_CHARS),
      source: 'serper',
    }));

  const answerText = [json.answerBox?.answer, json.answerBox?.snippet]
    .map((s) => s?.trim())
    .filter(Boolean)
    .join(' — ');
  if (answerText) {
    const abLink = json.answerBox?.link?.trim();
    if (abLink && /^https?:\/\//i.test(abLink)) {
      results.unshift({
        title: cleanText(json.answerBox?.title || query, 160),
        url: abLink,
        snippet: cleanText(answerText, MAX_RICH_SNIPPET_CHARS),
        source: 'serper',
      });
    } else if (results.length > 0) {
      results[0] = {
        ...results[0],
        snippet: cleanText(`[Answer] ${answerText} | ${results[0].snippet}`, MAX_RICH_SNIPPET_CHARS),
      };
    }
  }

  const kgDesc = json.knowledgeGraph?.description?.trim();
  if (kgDesc) {
    const kgUrl = (json.knowledgeGraph?.descriptionLink || json.knowledgeGraph?.website || '').trim();
    if (kgUrl && /^https?:\/\//i.test(kgUrl)) {
      results.unshift({
        title: cleanText(json.knowledgeGraph?.title || query, 160),
        url: kgUrl,
        snippet: cleanText(kgDesc, MAX_RICH_SNIPPET_CHARS),
        source: 'serper',
      });
    } else if (results.length > 0 && !results[0].snippet.includes(kgDesc.slice(0, 32))) {
      results[0] = {
        ...results[0],
        snippet: cleanText(`[Summary] ${kgDesc} | ${results[0].snippet}`, MAX_RICH_SNIPPET_CHARS),
      };
    }
  }

  return results.slice(0, Math.max(limit * 2, 10));
}

async function searchBocha(apiKey: string, query: string, limit: number): Promise<WebSearchResult[]> {
  let res: Response;
  try {
    res = await fetchWithTransientNetworkRetry(() =>
      fetch('https://api.bochaai.com/v1/web-search', {
        method: 'POST',
        signal: AbortSignal.timeout(12000),
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          query,
          summary: true,
          count: Math.min(Math.max(limit, 5), 10),
        }),
      }),
    );
  } catch (err) {
    tripProviderNetworkCooldown('bocha', apiKey, err);
    throw err;
  }

  if (!res.ok) {
    tripProviderCooldown('bocha', apiKey, res.status);
    throw new Error(`Bocha HTTP ${res.status}`);
  }
  recordProviderSuccess('bocha', apiKey);

  type BochaItem = { name?: string; title?: string; url?: string; summary?: string; snippet?: string };
  const json = (await res.json()) as {
    data?: { webPages?: { value?: BochaItem[] } };
    webPages?: { value?: BochaItem[] };
    value?: BochaItem[];
  };
  const items = json.data?.webPages?.value ?? json.webPages?.value ?? json.value ?? [];
  return items
    .filter((item) => item.url && /^https?:\/\//i.test(item.url))
    .slice(0, Math.max(limit * 2, 10))
    .map((item) => ({
      title: cleanText(item.name || item.title || item.url, 160),
      url: item.url!,
      snippet: cleanText(item.summary || item.snippet, MAX_RICH_SNIPPET_CHARS),
      source: 'bocha',
    }));
}

async function searchZhipu(
  apiKey: string,
  query: string,
  limit: number,
  preferredEngine: 'search_std' | 'search_pro' = 'search_pro',
): Promise<WebSearchResult[]> {
  const invoke = async (engine: 'search_std' | 'search_pro'): Promise<Response> => {
    return await fetch('https://open.bigmodel.cn/api/paas/v4/web_search', {
      method: 'POST',
      signal: AbortSignal.timeout(12000),
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        search_query: query.slice(0, 70),
        search_engine: engine,
        count: Math.min(Math.max(limit, 5), 10),
        content_size: 'high',
      }),
    });
  };

  let res: Response;
  try {
    res = await fetchWithTransientNetworkRetry(() => invoke(preferredEngine));
    if (
      !res.ok &&
      preferredEngine === 'search_pro' &&
      (res.status === 400 || res.status === 403 || res.status === 404 || res.status === 429)
    ) {
      res = await fetchWithTransientNetworkRetry(() => invoke('search_std'));
    }
  } catch (err) {
    tripProviderNetworkCooldown('zhipu', apiKey, err);
    throw err;
  }

  if (!res.ok) {
    tripProviderCooldown('zhipu', apiKey, res.status);
    throw new Error(`Zhipu Search HTTP ${res.status}`);
  }
  recordProviderSuccess('zhipu', apiKey);

  type ZhipuItem = { title?: string; link?: string; url?: string; content?: string; summary?: string; snippet?: string };
  const json = (await res.json()) as {
    result?: ZhipuItem[];
    search_result?: ZhipuItem[];
  };
  const items = json.result ?? json.search_result ?? [];
  return items
    .filter((r) => (r.link || r.url) && /^https?:\/\//i.test(r.link || r.url || ''))
    .slice(0, Math.max(limit * 2, 10))
    .map((r) => ({
      title: cleanText(r.title || r.link || r.url, 160),
      url: (r.link || r.url)!,
      snippet: cleanText(r.content || r.summary || r.snippet, MAX_RICH_SNIPPET_CHARS),
      source: 'zhipu',
    }));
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
    res = await fetchWithTransientNetworkRetry(() =>
      fetch('https://api.deepseek.com/v1/tools/search', {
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
      }),
    );
  } catch (err) {
    tripProviderNetworkCooldown('deepseek', apiKey, err);
    throw err;
  }
  if (!res.ok) {
    tripProviderCooldown('deepseek', apiKey, res.status);
    throw new Error(`DeepSeek Search HTTP ${res.status}`);
  }
  recordProviderSuccess('deepseek', apiKey);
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
    snippet: cleanText(r.summary || r.snippet, MAX_RICH_SNIPPET_CHARS),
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
  const cooldownReason = getProviderCooldownReason('deepseek', apiKey);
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
      tripProviderCooldown('deepseek', apiKey, res.status);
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
  let res: Response;
  try {
    res = await fetchWithTransientNetworkRetry(() =>
      fetch('https://api.tavily.com/search', {
        method: 'POST',
        signal: AbortSignal.timeout(10000),
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ api_key: apiKey, query, max_results: limit }),
      }),
    );
  } catch (err) {
    tripProviderNetworkCooldown('tavily', apiKey, err);
    throw err;
  }
  if (!res.ok) {
    tripProviderCooldown('tavily', apiKey, res.status);
    throw new Error(`Tavily HTTP ${res.status}`);
  }
  recordProviderSuccess('tavily', apiKey);
  const json = (await res.json()) as {
    results?: Array<{ title?: string; url?: string; content?: string; score?: number }>;
  };
  return (json.results ?? []).slice(0, limit).map((r) => ({
    title: cleanText(r.title, 160),
    url: r.url ?? '',
    snippet: cleanText(r.content, MAX_RICH_SNIPPET_CHARS),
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
    if (isPrivateOrLoopbackHost(parsed.hostname)) {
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

export async function fetchPageWithJinaReader(
  url: string,
  maxChars = DEFAULT_MAX_CONTENT_CHARS,
  cwd?: string,
  jinaApiKey?: string,
): Promise<WebPageFetchResult> {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return { url, ok: false, source: 'jina-reader', error: '仅支持 http/https 链接' };
    }
    if (isPrivateOrLoopbackHost(parsed.hostname)) {
      return { url, ok: false, source: 'jina-reader', error: '禁止抓取本地/内网地址' };
    }
    if (isLoginWallHost(url)) {
      return {
        url,
        ok: false,
        source: 'login-wall-guard',
        error:
          '该站点需登录/有访问限制，请直接参考搜索引擎返回的服务端富摘要，或改搜立创开源广场(oshwhub.com)/微雪Wiki/DFRobot Wiki/GitHub 等开放资料源',
      };
    }
    if (isPdfLinkUrl(url)) {
      return {
        url,
        ok: false,
        source: 'jina-reader',
        error: '该链接是 PDF 二进制文件，请直接调用 fetch_datasheet(pdf_url=...) 下载后用 pdf_reader 工具按页精读',
      };
    }

    const resolvedKey =
      jinaApiKey?.trim() ||
      readToolsConfig().search.jinaApiKey?.trim() ||
      process.env.JINA_API_KEY?.trim() ||
      '';
    const headers: Record<string, string> = {
      Accept: 'text/markdown',
      'X-Return-Format': 'markdown',
    };
    if (resolvedKey) {
      headers.Authorization = `Bearer ${resolvedKey}`;
    }

    const res = await fetch(`https://r.jina.ai/${url}`, {
      method: 'GET',
      signal: AbortSignal.timeout(12000),
      headers,
    });
    if (!res.ok) {
      return { url, ok: false, source: 'jina-reader', error: `Jina Reader HTTP ${res.status}` };
    }
    const raw = await res.text();
    const titleMatch = /^Title:\s*(.+)$/m.exec(raw);
    const title = titleMatch ? cleanText(titleMatch[1], 160) : undefined;
    const { text, fullText, truncated } = cleanMarkdown(raw, maxChars);
    const saved = truncated ? persistTruncatedWebContent(cwd, url, fullText, 'text/markdown') : null;
    return {
      url,
      ok: Boolean(text),
      source: 'jina-reader',
      ...(title ? { title } : {}),
      content: text,
      truncated,
      ...(saved ?? {}),
      ...(!text ? { error: 'Jina Reader 未返回有效正文' } : {}),
    };
  } catch (err) {
    return {
      url,
      ok: false,
      source: 'jina-reader',
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function fetchWebPage(
  url: string,
  maxChars = DEFAULT_MAX_CONTENT_CHARS,
  cwd?: string,
): Promise<WebPageFetchResult> {
  if (isLoginWallHost(url)) {
    return {
      url,
      ok: false,
      source: 'login-wall-guard',
      error:
        '该站点需登录/有访问限制，请直接参考搜索引擎返回的服务端富摘要，或改搜立创开源广场(oshwhub.com)/微雪Wiki/DFRobot Wiki/GitHub 等开放资料源',
    };
  }

  // Fast path: raw GitHub / JSON / code / plaintext files bypass HTML scrapers and DeepSeek Fetch directly
  if (isDirectTextUrl(url)) {
    const directFirst = await fetchPageDirectFallback(url, maxChars, cwd);
    if (directFirst.ok) return directFirst;
  }

  let bestThin: WebPageFetchResult | null = null;
  const pickBetterThin = (
    current: WebPageFetchResult | null,
    candidate: WebPageFetchResult,
  ): WebPageFetchResult | null => {
    if (candidate.ok && candidate.content && (!current || candidate.content.length > (current.content?.length ?? 0))) {
      return candidate;
    }
    return current;
  };

  const dsKey = resolveDeepSeekApiKey();
  if (dsKey && !getProviderCooldownReason('deepseek', dsKey)) {
    const dsRes = await fetchDeepSeekPage(dsKey, url, maxChars, cwd);
    if (dsRes.ok && (dsRes.content?.length ?? 0) >= MIN_RICH_HTML_CHARS) return dsRes;
    bestThin = pickBetterThin(bestThin, dsRes);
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
  if (owsRes.ok && (owsRes.content?.length ?? 0) >= MIN_RICH_HTML_CHARS) return owsRes;
  bestThin = pickBetterThin(bestThin, owsRes);

  const directRes = await fetchPageDirectFallback(url, maxChars, cwd);
  if (!directRes.ok && directRes.error && /PDF 二进制文件|禁止抓取本地\/内网地址/.test(directRes.error)) {
    return directRes;
  }
  if (directRes.ok && (directRes.content?.length ?? 0) >= MIN_RICH_HTML_CHARS) return directRes;
  bestThin = pickBetterThin(bestThin, directRes);

  const toolsCfg = readToolsConfig();
  if (toolsCfg.search.jinaReaderEnabled !== false) {
    const jinaRes = await fetchPageWithJinaReader(url, maxChars, cwd, toolsCfg.search.jinaApiKey);
    const prevLen = bestThin?.content?.length ?? 0;
    if (jinaRes.ok && (jinaRes.content?.length ?? 0) > prevLen) {
      return jinaRes;
    }
  }

  return bestThin ?? (directRes.ok ? directRes : owsRes);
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
 * Intent-aware priority routing:
 *   - Chinese/module query:
 *     Gemini Grounding -> Bocha -> Zhipu -> Serper -> DeepSeek -> Tavily -> SearXNG -> Bing/Sogou/DuckDuckGo/Baidu/CSDN
 *   - English/datasheet query:
 *     Gemini Grounding -> Serper -> Tavily -> Bocha -> Zhipu -> DeepSeek -> SearXNG -> Bing/DuckDuckGo/Sogou/Baidu/CSDN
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
  const geminiKey = resolveGeminiApiKey(toolsCfg);
  const geminiBaseUrl = resolveGeminiBaseUrl(toolsCfg);
  const geminiModel = toolsCfg.search.geminiModel?.trim() || 'gemini-2.5-flash';
  const serperKey = toolsCfg.search.serperApiKey?.trim() || process.env.SERPER_API_KEY?.trim() || null;
  const bochaKey = toolsCfg.search.bochaApiKey?.trim() || process.env.BOCHA_API_KEY?.trim() || null;
  const zhipuKey = resolveZhipuApiKey(toolsCfg);
  const zhipuEngine = toolsCfg.search.zhipuSearchEngine === 'search_std' ? 'search_std' : 'search_pro';
  const dsKey = resolveDeepSeekApiKey();
  const tavilyKey = toolsCfg.search.tavilyApiKey?.trim() || process.env.TAVILY_API_KEY?.trim() || null;
  const searxngUrl = toolsCfg.search.searxngUrl?.trim() || process.env.SEARXNG_URL?.trim() || null;

  const isChineseOrModule = isChineseOrModuleQuery(query, input.mode);
  const bypassCooldown = input.bypass_cooldown === true;
  if (bypassCooldown) {
    clearSearchProviderCooldowns();
  }
  const requestedEngines = Array.isArray(input.engines)
    ? input.engines.map((e) => e.trim().toLowerCase()).filter(Boolean)
    : [];

  // Build ordered provider route
  const route: string[] = [];
  if (requestedEngines.length > 0) {
    route.push(...requestedEngines);
  } else if (Array.isArray(toolsCfg.search.enabledEngines)) {
    if (toolsCfg.search.enabledEngines.length === 0) {
      return {
        ok: false,
        query,
        tried: [],
        results: [],
        error: '当前未启用任何搜索引擎，请在设置中将至少一个渠道拖入「已启用」栏',
      };
    }
    route.push(...toolsCfg.search.enabledEngines);
  } else {
    const preferredFromCfg = toolsCfg.search.provider !== 'auto' ? toolsCfg.search.provider : '';
    const preferredEnv = preferredFromCfg || (process.env.EDA_SEARCH_PROVIDER ?? '').trim().toLowerCase();
    if (preferredEnv && preferredEnv !== 'auto') route.push(preferredEnv);

    if (isChineseOrModule) {
      if (geminiKey) route.push('gemini_grounding');
      if (bochaKey) route.push('bocha');
      if (zhipuKey) route.push('zhipu');
      if (serperKey) route.push('serper');
      if (dsKey) route.push('deepseek');
      if (tavilyKey) route.push('tavily');
      if (searxngUrl) route.push('searxng');
      route.push(...DEFAULT_FREE_ENGINES);
    } else {
      if (geminiKey) route.push('gemini_grounding');
      if (serperKey) route.push('serper');
      if (tavilyKey) route.push('tavily');
      if (bochaKey) route.push('bocha');
      if (zhipuKey) route.push('zhipu');
      if (dsKey) route.push('deepseek');
      if (searxngUrl) route.push('searxng');
      route.push(...EN_FREE_ENGINES);
    }
  }
  const uniqueRoute = Array.from(new Set(route));

  let collected: WebSearchResult[] = [];
  let synthesizedSummary: string | undefined;
  let providerUsed: string | undefined;
  let owsRuntime: OpenWebSearchRuntime | null | undefined;
  const minSufficient = Math.min(limit, 3);
  const collectCap = Math.max(limit * 3, 20);

  for (const engine of uniqueRoute) {
    try {
      let hits: WebSearchResult[] = [];
      let engineSummary: string | undefined;

      if (engine === 'gemini_grounding') {
        if (!geminiKey) {
          tried.push({ provider: 'gemini_grounding', status: 'error', reason: '未配置 GEMINI_API_KEY' });
          continue;
        }
        const cooldownReason = getProviderCooldownReason('gemini_grounding', geminiKey);
        if (cooldownReason) {
          tried.push({ provider: 'gemini_grounding', status: 'error', reason: `已熔断跳过: ${cooldownReason}` });
          continue;
        }
        const gRes = await searchGeminiGrounding(geminiKey, geminiBaseUrl, geminiModel, query, limit);
        hits = gRes.results;
        engineSummary = gRes.synthesized_summary;
      } else if (engine === 'serper') {
        if (!serperKey) {
          tried.push({ provider: 'serper', status: 'error', reason: '未配置 SERPER_API_KEY' });
          continue;
        }
        const cooldownReason = getProviderCooldownReason('serper', serperKey);
        if (cooldownReason) {
          tried.push({ provider: 'serper', status: 'error', reason: `已熔断跳过: ${cooldownReason}` });
          continue;
        }
        hits = await searchSerper(serperKey, query, limit);
      } else if (engine === 'bocha') {
        if (!bochaKey) {
          tried.push({ provider: 'bocha', status: 'error', reason: '未配置 BOCHA_API_KEY' });
          continue;
        }
        const cooldownReason = getProviderCooldownReason('bocha', bochaKey);
        if (cooldownReason) {
          tried.push({ provider: 'bocha', status: 'error', reason: `已熔断跳过: ${cooldownReason}` });
          continue;
        }
        hits = await searchBocha(bochaKey, query, limit);
      } else if (engine === 'zhipu') {
        if (!zhipuKey) {
          tried.push({ provider: 'zhipu', status: 'error', reason: '未配置 ZHIPU_API_KEY' });
          continue;
        }
        const cooldownReason = getProviderCooldownReason('zhipu', zhipuKey);
        if (cooldownReason) {
          tried.push({ provider: 'zhipu', status: 'error', reason: `已熔断跳过: ${cooldownReason}` });
          continue;
        }
        hits = await searchZhipu(zhipuKey, query, limit, zhipuEngine);
      } else if (engine === 'deepseek') {
        if (!dsKey) {
          tried.push({ provider: 'deepseek', status: 'error', reason: '未配置 DEEPSEEK_API_KEY' });
          continue;
        }
        const cooldownReason = getProviderCooldownReason('deepseek', dsKey);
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
        const cooldownReason = getProviderCooldownReason('tavily', tavilyKey);
        if (cooldownReason) {
          tried.push({ provider: 'tavily', status: 'error', reason: `已熔断跳过: ${cooldownReason}` });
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

      if (engineSummary && !synthesizedSummary) {
        synthesizedSummary = engineSummary;
      }

      if (hits.length > 0 || Boolean(engineSummary)) {
        tried.push({ provider: engine, status: 'ok', count: hits.length });
        collected = dedupeResults([...collected, ...hits], collectCap);
        const allLowQualityEnBing =
          !isChineseOrModule && engine === 'bing' && shouldContinueAfterBingOnEnglishQuery(hits);
        if (!providerUsed && !allLowQualityEnBing) {
          providerUsed = engine;
        }
        if (allLowQualityEnBing) {
          // Do NOT early-break on English/datasheet queries when Bing only returned content-farm/low-quality hits;
          // continue to DuckDuckGo so authoritative English IC/datasheet hits can merge in and outrank them.
          continue;
        }
        if (
          requestedEngines.length <= 1 &&
          (collected.length >= minSufficient || (engine === 'gemini_grounding' && Boolean(engineSummary)))
        ) {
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

  // Fallback retry once without exact quotes when all engines returned 0 results and no summary
  if (collected.length === 0 && !synthesizedSummary && /["“”]/.test(query)) {
    const relaxedQuery = query.replace(/["“”]/g, ' ').replace(/\s+/g, ' ').trim();
    if (relaxedQuery && relaxedQuery !== query) {
      try {
        const directHits = await searchBingDirectFallback(relaxedQuery, limit);
        if (directHits.length > 0 && hasQueryRelevance(relaxedQuery, directHits)) {
          collected = dedupeResults(directHits, collectCap);
          providerUsed = 'bing(unquoted)';
          tried.push({ provider: 'bing(unquoted)', status: 'ok', count: collected.length });
        }
      } catch {
        // non-fatal
      }
    }
  }

  if (collected.length > 0) {
    collected = rerankHardwareSearchResults(collected).slice(0, limit);
    if (!providerUsed) {
      providerUsed = collected[0]?.source;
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

  const ok =
    collected.length > 0 ||
    Boolean(synthesizedSummary) ||
    Boolean(fetchedPages?.some((p) => p.ok));

  const allNetworkOrCooldownErrors =
    !ok &&
    tried.length > 0 &&
    tried.every(
      (t) =>
        t.status === 'error' &&
        /已熔断跳过|网络不可达|Unable to connect|fetch failed|ETIMEDOUT|ECONN|socket|timeout/i.test(t.reason ?? ''),
    );

  return {
    ok,
    query,
    ...(providerUsed ? { provider_used: providerUsed } : {}),
    ...(synthesizedSummary ? { synthesized_summary: synthesizedSummary } : {}),
    tried,
    results: collected,
    ...(fetchedPages ? { fetched_pages: fetchedPages } : {}),
    ...(!ok
      ? {
          error: allNetworkOrCooldownErrors
            ? '当前已启用的搜索源均网络不可达或正处于短冷却期，请勿连续重复调用 web_search，请改用 search_parts / fetch_datasheet / 官方 PDF 手册核实，或在设置中启用国内兜底渠道'
            : '所有搜索源均未返回结果，请尝试精简关键词或配置 Gemini / Serper / 博查 / 智谱 / Tavily / DeepSeek 搜索 API Key',
        }
      : {}),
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
