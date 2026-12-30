import fs from 'node:fs';
import path from 'node:path';
import { renderPdfPagesToPng, slicePdfPages } from './pdfPageUtils.js';
import {
  readToolsConfig,
  resolveModelModalities,
  resolveProviderApiKey,
  resolveProviderBaseUrl,
} from './toolsConfig.js';

const MAX_OCR_PAGES_PER_CALL = 12;
const MAX_VISION_PDF_PAGES_PER_CALL = 6;
const MISTRAL_SLICE_THRESHOLD_BYTES = 6 * 1024 * 1024;
const UNEXPANDED_MISTRAL_TABLE_REF_RE = /!?\[[^\]]*\]\(\s*tbl-\d+\.(?:md|html)\s*\)/i;
const MISTRAL_LOCAL_IMAGE_LINK_RE = /!\[([^\]]*)\]\(\s*([a-zA-Z0-9._-]+\.(?:jpe?g|png|webp|gif))\s*\)/gi;

export interface MistralOcrTable {
  id?: string;
  content?: string;
  markdown?: string;
  format?: string;
}

export interface MistralOcrPage {
  index?: number;
  markdown?: string;
  tables?: MistralOcrTable[];
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function hasUnexpandedMistralTableRefs(markdown: string): boolean {
  return UNEXPANDED_MISTRAL_TABLE_REF_RE.test(markdown);
}

/**
 * Inline Mistral OCR `page.tables` into `page.markdown` so table references such as
 * `[tbl-0.md](tbl-0.md)` expand into real Markdown tables instead of broken file links,
 * and replace non-persisted local image references (`![img-0.jpeg](img-0.jpeg)`) with a
 * plain-text hint pointing to `mcp__pdf_reader__inspect`.
 */
export function renderMistralOcrPageMarkdown(page: MistralOcrPage): string {
  let md = (page.markdown ?? '').trim();
  const tables = Array.isArray(page.tables) ? page.tables : [];
  const unusedTables: string[] = [];

  for (const tbl of tables) {
    const id = typeof tbl?.id === 'string' ? tbl.id.trim() : '';
    const body = String(tbl?.content ?? tbl?.markdown ?? '').trim();
    if (!body) continue;
    if (id && md) {
      const refRe = new RegExp(`!?\\[[^\\]]*\\]\\(\\s*${escapeRegExp(id)}\\s*\\)`, 'g');
      if (refRe.test(md)) {
        md = md.replace(refRe, () => `\n\n${body}\n\n`);
        continue;
      }
    }
    unusedTables.push(body);
  }

  if (unusedTables.length > 0) {
    md = md ? `${md}\n\n${unusedTables.join('\n\n')}` : unusedTables.join('\n\n');
  }

  if (md) {
    md = md.replace(
      MISTRAL_LOCAL_IMAGE_LINK_RE,
      (_m, alt: string, file: string) =>
        `[图示 ${alt && alt !== file ? `${alt} (${file})` : file} 未以图片文件落盘；如需查看引脚图/框图原图，请调用 mcp__pdf_reader__inspect]`,
    );
    md = md.replace(/\n{3,}/g, '\n\n').trim();
  }

  return md;
}

export type PdfTransportMode =
  | 'mistral_ocr'
  | 'zhipu_layout_parsing'
  | 'native_pdf_slice'
  | 'rendered_png_pages'
  | 'image_file';

export function parsePageNumbers(input: string | number[]): number[] {
  const pages = new Set<number>();
  if (Array.isArray(input)) {
    for (const n of input) {
      const num = Math.trunc(Number(n));
      if (Number.isFinite(num) && num >= 1 && num <= 5000) pages.add(num);
    }
  } else if (typeof input === 'string') {
    for (const part of input.split(/[,\s;]+/)) {
      const token = part.trim();
      if (!token) continue;
      const range = /^(\d+)\s*[-–~]\s*(\d+)$/.exec(token);
      if (range) {
        const a = Math.max(1, Number(range[1]));
        const b = Math.min(5000, Number(range[2]));
        const lo = Math.min(a, b);
        const hi = Math.min(Math.max(a, b), lo + MAX_OCR_PAGES_PER_CALL + 5);
        for (let p = lo; p <= hi; p++) pages.add(p);
      } else if (/^\d+$/.test(token)) {
        const n = Number(token);
        if (n >= 1 && n <= 5000) pages.add(n);
      }
    }
  }
  return Array.from(pages).sort((a, b) => a - b);
}

export function resolveDatasheetPath(params: {
  lcsc_id?: string;
  local_path?: string;
  cwd?: string;
}): string | null {
  if (params.local_path?.trim()) {
    const raw = params.local_path.trim();
    if (path.isAbsolute(raw) && fs.existsSync(raw)) return raw;
    if (params.cwd) {
      const joined = path.resolve(params.cwd, raw);
      if (fs.existsSync(joined)) return joined;
    }
    if (fs.existsSync(raw)) return path.resolve(raw);
  }
  if (params.lcsc_id?.trim() && params.cwd) {
    const norm = params.lcsc_id.trim().toUpperCase();
    const id = /^\d+$/.test(norm) ? `C${norm}` : norm;
    const dsDir = path.join(params.cwd, '.eda-agent', 'datasheets');
    // fetch_datasheet(prefer_official=true) saves `<LCSC>_official.pdf`, while default saves `<LCSC>.pdf`.
    for (const candidateName of [`${id}_official.pdf`, `${id}.pdf`]) {
      const candidate = path.join(dsDir, candidateName);
      if (fs.existsSync(candidate)) return candidate;
    }
    // Case-insensitive & suffixed fallback (e.g. `<LCSC>_datasheet.pdf` or lowercase filename)
    try {
      if (fs.existsSync(dsDir)) {
        const prefixLower = id.toLowerCase();
        const matches = fs
          .readdirSync(dsDir)
          .filter((name) => {
            const lower = name.toLowerCase();
            return (
              lower.endsWith('.pdf') &&
              (lower === `${prefixLower}.pdf` || lower.startsWith(`${prefixLower}_`))
            );
          })
          .map((name) => {
            const full = path.join(dsDir, name);
            try {
              const st = fs.statSync(full);
              return st.isFile() && st.size > 0 ? { full, mtimeMs: st.mtimeMs } : null;
            } catch {
              return null;
            }
          })
          .filter((x): x is { full: string; mtimeMs: number } => Boolean(x))
          .sort((a, b) => b.mtimeMs - a.mtimeMs);
        if (matches.length > 0) return matches[0].full;
      }
    } catch {
      // ignore fs listing errors
    }
  }
  return null;
}

/**
 * Automatically route requested PDF pages to an OpenAI-compatible chat/completions endpoint:
 * - Native PDF models (`supportsPdf=true`): slice ONLY the requested pages into a compact PDF (`type: "file"`)
 * - Vision-only models (`supportsPdf=false`): render ONLY those pages into crisp white-bg PNGs (`type: "image_url"`)
 */
async function callChatCompletionsWithPdfPages(args: {
  baseUrl: string;
  apiKey: string;
  provider?: string;
  model: string;
  pdfPath: string;
  pageList: number[];
  prompt: string;
  maxTokens?: number;
}): Promise<{
  ok: boolean;
  text?: string;
  model?: string;
  transport: 'native_pdf_slice' | 'rendered_png_pages';
  pagesProcessed?: number[];
  error?: string;
}> {
  const modalities = resolveModelModalities(args.provider, args.model);
  const useNativePdf = modalities.supportsPdf;
  const transport: 'native_pdf_slice' | 'rendered_png_pages' = useNativePdf
    ? 'native_pdf_slice'
    : 'rendered_png_pages';

  let contentParts: Array<Record<string, unknown>>;
  let pagesProcessed: number[];

  if (useNativePdf) {
    const sliced = await slicePdfPages(args.pdfPath, args.pageList);
    pagesProcessed = sliced.extractedPages;
    const b64 = Buffer.from(sliced.bytes).toString('base64');
    const stem = path.basename(args.pdfPath, path.extname(args.pdfPath));
    contentParts = [
      { type: 'text', text: args.prompt },
      {
        type: 'file',
        file: {
          filename: `${stem}_p${pagesProcessed.join('_')}.pdf`,
          file_data: `data:application/pdf;base64,${b64}`,
        },
      },
    ];
  } else {
    const rendered = await renderPdfPagesToPng(args.pdfPath, args.pageList, {
      scale: 2.0,
      maxEdgePx: 1800,
    });
    pagesProcessed = rendered.pages.map((p) => p.page);
    contentParts = [{ type: 'text', text: args.prompt }];
    for (const p of rendered.pages) {
      contentParts.push({
        type: 'text',
        text: `[Page ${p.page}]`,
      });
      contentParts.push({
        type: 'image_url',
        image_url: { url: `data:image/png;base64,${p.pngBase64}` },
      });
    }
  }

  const res = await fetch(`${args.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${args.apiKey}`,
    },
    body: JSON.stringify({
      model: args.model,
      messages: [{ role: 'user', content: contentParts }],
      max_tokens: args.maxTokens ?? 4096,
    }),
    signal: AbortSignal.timeout(65000),
  });

  if (!res.ok) {
    const bodyText = await res.text().catch(() => '');
    return {
      ok: false,
      transport,
      pagesProcessed,
      error: `请求失败 (${transport}, HTTP ${res.status}): ${bodyText.slice(0, 300)}`,
    };
  }

  const json = (await res.json()) as {
    model?: string;
    choices?: Array<{ message?: { content?: string | Array<{ text?: string }> } }>;
  };
  const content = json.choices?.[0]?.message?.content;
  const text =
    typeof content === 'string'
      ? content.trim()
      : Array.isArray(content)
        ? content.map((c) => c.text ?? '').join('\n').trim()
        : '';

  if (!text) {
    return { ok: false, transport, pagesProcessed, error: '模型未返回任何文本结果' };
  }

  return {
    ok: true,
    text,
    model: json.model || args.model,
    transport,
    pagesProcessed,
  };
}

export async function ocrDatasheetPages(params: {
  lcsc_id?: string;
  local_path?: string;
  pages: string | number[];
  cwd?: string;
  force_refresh?: boolean;
  /** Optional lazy downloader invoked when `lcsc_id` is passed and no local PDF exists yet. */
  autoFetchPdf?: (lcscId: string) => Promise<string | null>;
}): Promise<{
  ok: boolean;
  cached?: boolean;
  cache_path?: string;
  model?: string;
  transport?: PdfTransportMode;
  pages_extracted?: number[];
  markdown?: string;
  error?: string;
}> {
  const cfg = readToolsConfig();
  if (!cfg.ocr.enabled) {
    return {
      ok: false,
      error: '文档 OCR 尚未启用，请先在设置 →「搜索与视觉」中开启数据手册 OCR 并配置密钥。',
    };
  }

  const pageList = parsePageNumbers(params.pages);
  if (pageList.length === 0) {
    return { ok: false, error: '请提供有效的页码 pages（1-indexed，例如 "1-4" 或 [1, 2, 5]）。' };
  }
  if (pageList.length > MAX_OCR_PAGES_PER_CALL) {
    return {
      ok: false,
      error: `单次 OCR 最多支持 ${MAX_OCR_PAGES_PER_CALL} 页（本次请求了 ${pageList.length} 页），请按目录精选关键页码（如 Pinout、电气特性表）分批提取。`,
    };
  }

  let pdfPath = resolveDatasheetPath(params);
  if (!pdfPath && params.lcsc_id?.trim() && params.autoFetchPdf) {
    try {
      const fetched = await params.autoFetchPdf(params.lcsc_id.trim());
      if (fetched && fs.existsSync(fetched)) {
        pdfPath = fetched;
      } else {
        pdfPath = resolveDatasheetPath(params);
      }
    } catch {
      // Fall through to standard missing-file error below
    }
  }
  if (!pdfPath) {
    return {
      ok: false,
      error: '未找到目标 PDF 文件，请先调用 fetch_datasheet 下载或传入存在的 local_path。',
    };
  }

  const pageTag = pageList.join('_');
  const stem = path.basename(pdfPath, path.extname(pdfPath));
  const cachePath = path.join(path.dirname(pdfPath), `${stem}_ocr_p${pageTag}.md`);
  if (!params.force_refresh && fs.existsSync(cachePath)) {
    const cachedMd = fs.readFileSync(cachePath, 'utf8');
    // Automatically bypass legacy broken Mistral OCR cache files containing unexpanded `[tbl-N.md](tbl-N.md)` links.
    if (!hasUnexpandedMistralTableRefs(cachedMd)) {
      return {
        ok: true,
        cached: true,
        cache_path: cachePath,
        model: cfg.ocr.modelId,
        pages_extracted: pageList,
        markdown: cachedMd,
      };
    }
  }

  let markdown = '';
  let usedModel = cfg.ocr.modelId;
  let transport: PdfTransportMode = 'mistral_ocr';
  let extractedPages = pageList;

  if (cfg.ocr.provider === 'mistral') {
    transport = 'mistral_ocr';
    const apiKey = resolveProviderApiKey('mistral', cfg.ocr.apiKey);
    if (!apiKey) {
      return {
        ok: false,
        error: '未找到 Mistral API Key，请在设置 →「搜索与视觉」或「模型」页配置 mistral 密钥（或设置 MISTRAL_API_KEY）。',
      };
    }
    const baseUrl = (cfg.ocr.baseUrl || 'https://api.mistral.ai/v1').replace(/\/+$/, '');
    const model = cfg.ocr.modelId || 'mistral-ocr-4-1';
    const stat = fs.statSync(pdfPath);
    let pdfBase64: string;
    let mistralPageIndices: number[];
    let pageNumberLookup: number[];

    if (stat.size > MISTRAL_SLICE_THRESHOLD_BYTES) {
      const sliced = await slicePdfPages(pdfPath, pageList);
      pdfBase64 = Buffer.from(sliced.bytes).toString('base64');
      pageNumberLookup = sliced.extractedPages;
      extractedPages = sliced.extractedPages;
      mistralPageIndices = sliced.extractedPages.map((_, idx) => idx);
    } else {
      pdfBase64 = fs.readFileSync(pdfPath).toString('base64');
      pageNumberLookup = pageList;
      mistralPageIndices = pageList.map((p) => p - 1);
    }

    const res = await fetch(`${baseUrl}/ocr`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        document: {
          type: 'document_url',
          document_url: `data:application/pdf;base64,${pdfBase64}`,
        },
        pages: mistralPageIndices,
        table_format: 'markdown',
        include_image_base64: false,
      }),
      signal: AbortSignal.timeout(60000),
    });
    if (!res.ok) {
      const bodyText = await res.text().catch(() => '');
      return {
        ok: false,
        transport,
        error: `Mistral OCR 请求失败 (HTTP ${res.status}): ${bodyText.slice(0, 300)}`,
      };
    }
    const json = (await res.json()) as {
      model?: string;
      pages?: MistralOcrPage[];
    };
    usedModel = json.model || model;
    const chunks: string[] = [];
    for (let i = 0; i < (json.pages ?? []).length; i++) {
      const p = json.pages![i];
      const pageNum =
        stat.size > MISTRAL_SLICE_THRESHOLD_BYTES
          ? pageNumberLookup[p.index ?? i]
          : typeof p.index === 'number'
            ? p.index + 1
            : undefined;
      const md = renderMistralOcrPageMarkdown(p);
      if (!md) continue;
      chunks.push(pageNum ? `## Page ${pageNum}\n\n${md}` : md);
    }
    markdown = chunks.join('\n\n---\n\n');
  } else if (cfg.ocr.provider === 'zhipu') {
    transport = 'zhipu_layout_parsing';
    const apiKey =
      resolveProviderApiKey('zai', cfg.ocr.apiKey) ??
      resolveProviderApiKey('zai-coding-cn', cfg.ocr.apiKey);
    if (!apiKey) {
      return {
        ok: false,
        error: '未找到智谱 API Key，请在设置 →「搜索与视觉」填写 Key 或在「模型」页配置 zai / zai-coding-cn。',
      };
    }
    const baseUrl = (cfg.ocr.baseUrl || 'https://open.bigmodel.cn/api/paas/v4').replace(/\/+$/, '');
    const model = cfg.ocr.modelId || 'glm-ocr';
    // Slice ONLY requested pages before calling layout_parsing to save cost & latency
    const sliced = await slicePdfPages(pdfPath, pageList);
    extractedPages = sliced.extractedPages;
    const slicedB64 = Buffer.from(sliced.bytes).toString('base64');

    const res = await fetch(`${baseUrl}/layout_parsing`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        file: `data:application/pdf;base64,${slicedB64}`,
      }),
      signal: AbortSignal.timeout(60000),
    });
    if (!res.ok) {
      const bodyText = await res.text().catch(() => '');
      return {
        ok: false,
        transport,
        error: `智谱 GLM-OCR 请求失败 (HTTP ${res.status}): ${bodyText.slice(0, 300)}`,
      };
    }
    const json = (await res.json()) as { model?: string; md_results?: string };
    usedModel = json.model || model;
    markdown = (json.md_results ?? '').trim();
  } else if (cfg.ocr.provider === 'openai_compat' || cfg.ocr.provider === 'vision_fallback') {
    const useVision = cfg.ocr.provider === 'vision_fallback';
    const targetProvider = useVision ? cfg.vision.provider : undefined;
    const baseUrl = useVision
      ? resolveProviderBaseUrl(cfg.vision.provider, cfg.vision.baseUrl)
      : (cfg.ocr.baseUrl || '').replace(/\/+$/, '') || null;
    const apiKey = useVision
      ? resolveProviderApiKey(cfg.vision.provider, cfg.vision.apiKey)
      : cfg.ocr.apiKey?.trim() || resolveProviderApiKey('openai') || resolveProviderApiKey('openrouter');
    const model = useVision ? cfg.vision.modelId : cfg.ocr.modelId;
    if (!baseUrl || !apiKey || !model) {
      return {
        ok: false,
        error: useVision
          ? 'OCR 设为复用视觉模型，但下方视觉模型未完整配置 Base URL / API Key / Model ID。'
          : '通用 OpenAI 兼容 OCR 缺少 Base URL、API Key 或 Model ID。',
      };
    }

    const res = await callChatCompletionsWithPdfPages({
      baseUrl,
      apiKey,
      provider: targetProvider,
      model,
      pdfPath,
      pageList,
      prompt: `Extract clean Markdown for these datasheet pages (original pages: ${pageList.join(', ')}). Preserve all pin numbers/names, electrical ratings tables (Min/Typ/Max/Unit), and application formulas with 100% accuracy. Output Markdown only.`,
      maxTokens: 4096,
    });
    transport = res.transport;
    if (!res.ok || !res.text) {
      return { ok: false, transport, error: res.error ?? 'OCR 提取失败' };
    }
    usedModel = res.model || model;
    extractedPages = res.pagesProcessed ?? pageList;
    markdown = res.text;
  }

  if (!markdown) {
    return { ok: false, transport, error: 'OCR 服务未返回任何文本内容，请检查页码范围。' };
  }

  try {
    fs.writeFileSync(cachePath, markdown, 'utf8');
  } catch {
    // Non-fatal cache write failure
  }

  return {
    ok: true,
    cached: false,
    cache_path: cachePath,
    model: usedModel,
    transport,
    pages_extracted: extractedPages,
    markdown,
  };
}

export async function testOcrConnection(): Promise<{
  ok: boolean;
  model?: string;
  detail?: string;
  error?: string;
}> {
  const cfg = readToolsConfig();
  if (cfg.ocr.provider === 'vision_fallback') {
    return testVisionConnection();
  }
  const apiKey =
    cfg.ocr.provider === 'zhipu'
      ? resolveProviderApiKey('zai', cfg.ocr.apiKey) ??
        resolveProviderApiKey('zai-coding-cn', cfg.ocr.apiKey)
      : cfg.ocr.provider === 'openai_compat'
        ? cfg.ocr.apiKey?.trim() || resolveProviderApiKey('openai') || resolveProviderApiKey('openrouter')
        : resolveProviderApiKey('mistral', cfg.ocr.apiKey);
  if (!apiKey) {
    return { ok: false, error: `未配置当前 OCR 引擎 (${cfg.ocr.provider}) 对应的 API Key` };
  }
  const defaultBase =
    cfg.ocr.provider === 'zhipu'
      ? 'https://open.bigmodel.cn/api/paas/v4'
      : cfg.ocr.provider === 'mistral'
        ? 'https://api.mistral.ai/v1'
        : '';
  const baseUrl = (cfg.ocr.baseUrl || defaultBase).replace(/\/+$/, '');
  if (!baseUrl) {
    return { ok: false, error: '请先填写 OCR 的 Base URL' };
  }
  try {
    const res = await fetch(`${baseUrl}/models`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      return { ok: false, error: `OCR 接口鉴权失败 (HTTP ${res.status}): ${txt.slice(0, 180)}` };
    }
    const data = (await res.json()) as { data?: Array<{ id?: string }> };
    const ids = (data.data ?? []).map((m) => String(m.id ?? ''));
    const hasModel = ids.includes(cfg.ocr.modelId) || ids.some((id) => id.toLowerCase().includes('ocr'));
    return {
      ok: true,
      model: cfg.ocr.modelId,
      detail: hasModel
        ? `鉴权通过 · 目标模型 ${cfg.ocr.modelId}${cfg.ocr.enabled ? '' : '（注意：当前未勾选启用）'}`
        : `鉴权通过（共 ${ids.length} 个模型，目标 ${cfg.ocr.modelId}${cfg.ocr.enabled ? '' : '，当前未勾选启用'}）`,
    };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function analyzeImageWithVision(params: {
  image_path?: string;
  pdf_path?: string;
  lcsc_id?: string;
  pages?: string | number[];
  prompt: string;
  cwd?: string;
  /** Optional lazy downloader invoked when `lcsc_id` is passed and no local PDF exists yet. */
  autoFetchPdf?: (lcscId: string) => Promise<string | null>;
}): Promise<{
  ok: boolean;
  model?: string;
  provider?: string;
  transport?: PdfTransportMode;
  pages_analyzed?: number[];
  analysis?: string;
  error?: string;
}> {
  const cfg = readToolsConfig();
  if (!cfg.vision.enabled) {
    return {
      ok: false,
      error: '专用视觉模型尚未启用，请先在设置 →「搜索与视觉」中开启并配置视觉模型。',
    };
  }

  const baseUrl = resolveProviderBaseUrl(cfg.vision.provider, cfg.vision.baseUrl);
  const apiKey = resolveProviderApiKey(cfg.vision.provider, cfg.vision.apiKey);
  if (!baseUrl) {
    return {
      ok: false,
      error: `无法推断视觉模型提供商 "${cfg.vision.provider}" 的 Base URL，请在设置中手动填写 OpenAI 兼容 Base URL。`,
    };
  }
  if (!apiKey) {
    return {
      ok: false,
      error: `未找到视觉模型提供商 "${cfg.vision.provider}" 的 API Key，请在设置中填写或在「模型」页配置。`,
    };
  }

  const isPdfRequest = Boolean(params.pdf_path?.trim() || params.lcsc_id?.trim());
  const promptText =
    params.prompt?.trim() ||
    (isPdfRequest
      ? '请精准提取此芯片数据手册页面中的引脚编号/名称、极限耐压、推荐工作条件与典型应用电路连接关系，不确定项请明确标注。'
      : '请检查这张硬件原理图/版图截图的电气连接与可读性，重点排查：器件或丝印叠压、导线穿件、悬空线尾（盲端灰点）、网络标签压盖器件本体或引脚数字、竖线穿过端口文字、以及模块外框/备注重叠。');

  // Mode A: PDF pages (auto-routes native PDF slice vs rendered PNG pages based on model capability!)
  if (params.pdf_path?.trim() || params.lcsc_id?.trim()) {
    let pdfPath = resolveDatasheetPath({
      local_path: params.pdf_path,
      lcsc_id: params.lcsc_id,
      cwd: params.cwd,
    });
    if (!pdfPath && params.lcsc_id?.trim() && params.autoFetchPdf) {
      try {
        const fetched = await params.autoFetchPdf(params.lcsc_id.trim());
        if (fetched && fs.existsSync(fetched)) {
          pdfPath = fetched;
        } else {
          pdfPath = resolveDatasheetPath({ local_path: params.pdf_path, lcsc_id: params.lcsc_id, cwd: params.cwd });
        }
      } catch {
        // Fall through to standard missing-file error below
      }
    }
    if (!pdfPath) {
      return {
        ok: false,
        error: '未找到目标 PDF 文件，请先调用 fetch_datasheet 下载或传入存在的 pdf_path。',
      };
    }
    const pageList = parsePageNumbers(params.pages ?? '1');
    if (pageList.length === 0) {
      return { ok: false, error: '请提供有效的 PDF 页码 pages（如 "1-2" 或 "4"）。' };
    }
    if (pageList.length > MAX_VISION_PDF_PAGES_PER_CALL) {
      return {
        ok: false,
        error: `单次视觉分析 PDF 最多支持 ${MAX_VISION_PDF_PAGES_PER_CALL} 页（本次请求了 ${pageList.length} 页），请精选 Pinout / 典型电路页。`,
      };
    }

    const res = await callChatCompletionsWithPdfPages({
      baseUrl,
      apiKey,
      provider: cfg.vision.provider,
      model: cfg.vision.modelId,
      pdfPath,
      pageList,
      prompt: promptText,
      maxTokens: 2048,
    });
    if (!res.ok || !res.text) {
      return {
        ok: false,
        provider: cfg.vision.provider,
        model: cfg.vision.modelId,
        transport: res.transport,
        error: res.error ?? '视觉分析 PDF 失败',
      };
    }
    return {
      ok: true,
      provider: cfg.vision.provider,
      model: res.model || cfg.vision.modelId,
      transport: res.transport,
      pages_analyzed: res.pagesProcessed,
      analysis: res.text,
    };
  }

  // Mode B: Local PNG / JPG / WebP image
  const rawPath = params.image_path?.trim();
  if (!rawPath) {
    return { ok: false, error: '请提供 image_path（本地图片）或 pdf_path/lcsc_id + pages（PDF 页码）' };
  }
  const resolvedPath = path.isAbsolute(rawPath)
    ? rawPath
    : params.cwd
      ? path.resolve(params.cwd, rawPath)
      : path.resolve(rawPath);
  if (!fs.existsSync(resolvedPath)) {
    return { ok: false, error: `图片文件不存在: ${resolvedPath}` };
  }

  const ext = path.extname(resolvedPath).toLowerCase();
  const mime =
    ext === '.jpg' || ext === '.jpeg'
      ? 'image/jpeg'
      : ext === '.webp'
        ? 'image/webp'
        : 'image/png';
  const b64 = fs.readFileSync(resolvedPath).toString('base64');

  const res = await fetch(`${baseUrl}/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model: cfg.vision.modelId,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: promptText },
            { type: 'image_url', image_url: { url: `data:${mime};base64,${b64}` } },
          ],
        },
      ],
      max_tokens: 2048,
    }),
    signal: AbortSignal.timeout(60000),
  });

  if (!res.ok) {
    const txt = await res.text().catch(() => '');
    return {
      ok: false,
      transport: 'image_file',
      error: `视觉模型调用失败 (HTTP ${res.status}): ${txt.slice(0, 300)}`,
    };
  }

  const data = (await res.json()) as {
    model?: string;
    choices?: Array<{ message?: { content?: string | Array<{ text?: string }> } }>;
  };
  const content = data.choices?.[0]?.message?.content;
  const analysis =
    typeof content === 'string'
      ? content.trim()
      : Array.isArray(content)
        ? content.map((c) => c.text ?? '').join('\n').trim()
        : '';

  if (!analysis) {
    return { ok: false, transport: 'image_file', error: '视觉模型未返回文本分析结果' };
  }

  return {
    ok: true,
    provider: cfg.vision.provider,
    model: data.model || cfg.vision.modelId,
    transport: 'image_file',
    analysis,
  };
}

export async function testVisionConnection(): Promise<{
  ok: boolean;
  model?: string;
  detail?: string;
  error?: string;
}> {
  const cfg = readToolsConfig();
  const baseUrl = resolveProviderBaseUrl(cfg.vision.provider, cfg.vision.baseUrl);
  const apiKey = resolveProviderApiKey(cfg.vision.provider, cfg.vision.apiKey);
  if (!baseUrl) {
    return { ok: false, error: `缺少提供商 "${cfg.vision.provider}" 的 Base URL` };
  }
  if (!apiKey) {
    return { ok: false, error: `未找到提供商 "${cfg.vision.provider}" 的 API Key` };
  }
  const modalities = resolveModelModalities(cfg.vision.provider, cfg.vision.modelId);
  const modeHint = modalities.supportsPdf ? 'PDF 自动走原生切片' : 'PDF 自动转高清 PNG';
  try {
    const res = await fetch(`${baseUrl}/models`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      return { ok: false, error: `视觉接口鉴权失败 (HTTP ${res.status}): ${txt.slice(0, 180)}` };
    }
    return {
      ok: true,
      model: cfg.vision.modelId,
      detail: `${cfg.vision.provider} / ${cfg.vision.modelId} 鉴权通过（${modeHint}${cfg.vision.enabled ? '' : '；注意当前未勾选启用'}）`,
    };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}
