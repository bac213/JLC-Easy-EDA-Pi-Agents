import type {
  EmbeddingProvider,
  InheritedInfo,
  OnnxDevice,
  RerankerProvider,
  ServicePreset,
} from "./types";

export const EMBEDDING_PROVIDER_OPTIONS: ReadonlyArray<{ id: EmbeddingProvider; zh: string; en: string }> = [
  { id: "disabled", zh: "关闭（Lite · 仅随包种子向量 + FTS5 检索）", en: "Disabled (Lite · seed vectors + FTS5)" },
  { id: "local-onnx", zh: "本地 ONNX（离线可用）", en: "Local ONNX (offline)" },
  { id: "openai-compatible", zh: "外部 OpenAI 兼容 API（云端 / vLLM / Ollama）", en: "External OpenAI-compatible API (cloud / vLLM / Ollama)" },
];

export const RERANKER_PROVIDER_OPTIONS: ReadonlyArray<{ id: RerankerProvider; zh: string; en: string }> = [
  { id: "disabled", zh: "关闭（按融合得分排序）", en: "Disabled (fusion score only)" },
  { id: "local-onnx", zh: "本地 ONNX 精排", en: "Local ONNX reranker" },
  { id: "rerank-api", zh: "外部 Rerank API（云端 / vLLM）", en: "External Rerank API (cloud / vLLM)" },
];

export const ONNX_DEVICE_OPTIONS: ReadonlyArray<{ id: OnnxDevice; zh: string; en: string }> = [
  {
    id: "auto",
    zh: "自动（Win Embedding 走 WebGPU，q8 重排走 CPU）",
    en: "Auto (Win Embedding WebGPU, q8 Rerank CPU)",
  },
  {
    id: "webgpu",
    zh: "GPU · WebGPU（Windows 推荐，q4 Embedding 实测快 5×）",
    en: "GPU · WebGPU (Recommended on Windows, 5x faster q4)",
  },
  {
    id: "dml",
    zh: "GPU · DirectML（Windows 通用兼容，适合 fp16）",
    en: "GPU · DirectML (Windows fp16 fallback)",
  },
  {
    id: "cpu",
    zh: "CPU（最稳兼容，q8 重排推荐）",
    en: "CPU (Most compatible, fastest for q8 rerank)",
  },
  {
    id: "cuda",
    zh: "GPU · CUDA（仅 Linux 支持；Windows 请选 WebGPU）",
    en: "GPU · CUDA (Linux only; use WebGPU on Windows)",
  },
  {
    id: "coreml",
    zh: "GPU · CoreML（macOS Apple Silicon）",
    en: "GPU · CoreML (macOS Apple Silicon)",
  },
];

export const LOCAL_ONNX_EMBEDDING_PRESETS: readonly string[] = [
  "onnx-community/embeddinggemma-2-ONNX",
  "onnx-community/Qwen3-Embedding-0.6B-ONNX",
  "Xenova/bge-m3",
  "Xenova/bge-small-zh-v1.5",
  "Xenova/multilingual-e5-small",
];

export const LOCAL_ONNX_RERANKER_PRESETS: readonly string[] = [
  "onnx-community/gte-multilingual-reranker-base",
  "onnx-community/bge-reranker-v2-m3-ONNX",
  "Xenova/bge-reranker-base",
];

export const EMBEDDING_API_PRESETS: readonly ServicePreset[] = [
  {
    id: "siliconflow",
    zh: "SiliconFlow（硅基流动）",
    en: "SiliconFlow",
    authProvider: "siliconflow",
    defaultBaseUrl: "https://api.siliconflow.cn/v1",
    defaultModel: "BAAI/bge-m3",
    defaultDim: 1024,
    modelPresets: [
      "BAAI/bge-m3",
      "Qwen/Qwen3-Embedding-4B",
      "Qwen/Qwen3-Embedding-0.6B",
      "BAAI/bge-large-zh-v1.5",
      "Pro/BAAI/bge-m3",
    ],
  },
  {
    id: "openai",
    zh: "OpenAI",
    en: "OpenAI",
    authProvider: "openai",
    defaultBaseUrl: "https://api.openai.com/v1",
    defaultModel: "text-embedding-3-small",
    defaultDim: 512,
    modelPresets: ["text-embedding-3-small", "text-embedding-3-large", "text-embedding-ada-002"],
  },
  {
    id: "openrouter",
    zh: "OpenRouter",
    en: "OpenRouter",
    authProvider: "openrouter",
    defaultBaseUrl: "https://openrouter.ai/api/v1",
    defaultModel: "openai/text-embedding-3-small",
    defaultDim: 512,
    modelPresets: [
      "openai/text-embedding-3-small",
      "openai/text-embedding-3-large",
      "qwen/qwen3-embedding-8b",
      "mistralai/mistral-embed-2312",
    ],
  },
  {
    id: "mistral",
    zh: "Mistral AI",
    en: "Mistral AI",
    authProvider: "mistral",
    defaultBaseUrl: "https://api.mistral.ai/v1",
    defaultModel: "mistral-embed",
    defaultDim: 1024,
    modelPresets: ["mistral-embed", "codestral-embed"],
  },
  {
    id: "zai",
    zh: "智谱 / Z.AI",
    en: "Z.AI / Zhipu GLM",
    authProvider: "zai",
    defaultBaseUrl: "https://open.bigmodel.cn/api/paas/v4",
    defaultModel: "embedding-3",
    defaultDim: 512,
    modelPresets: ["embedding-3", "embedding-2"],
  },
  {
    id: "jina",
    zh: "Jina AI",
    en: "Jina AI",
    authProvider: "jina",
    defaultBaseUrl: "https://api.jina.ai/v1",
    defaultModel: "jina-embeddings-v3",
    defaultDim: 512,
    modelPresets: ["jina-embeddings-v3", "jina-embeddings-v2-base-zh"],
  },
  {
    id: "cohere",
    zh: "Cohere",
    en: "Cohere",
    authProvider: "cohere",
    defaultBaseUrl: "https://api.cohere.ai/compatibility/v1",
    defaultModel: "embed-multilingual-v3.0",
    defaultDim: 1024,
    modelPresets: ["embed-multilingual-v3.0", "embed-v4.0"],
  },
  {
    id: "ollama",
    zh: "本地 vLLM / Ollama",
    en: "Local vLLM / Ollama",
    authProvider: null,
    defaultBaseUrl: "http://127.0.0.1:8000/v1",
    defaultModel: "Qwen/Qwen3-Embedding-4B",
    defaultDim: 1024,
    modelPresets: [
      "Qwen/Qwen3-Embedding-4B",
      "Qwen/Qwen3-Embedding-0.6B",
      "BAAI/bge-m3",
      "nomic-embed-text",
      "bge-m3",
    ],
  },
  {
    id: "custom",
    zh: "自定义 OpenAI 兼容",
    en: "Custom OpenAI-compatible",
    authProvider: null,
    defaultBaseUrl: "",
    defaultModel: "",
    modelPresets: ["BAAI/bge-m3", "Qwen/Qwen3-Embedding-4B", "text-embedding-3-small"],
  },
];

export const RERANKER_API_PRESETS: readonly ServicePreset[] = [
  {
    id: "siliconflow",
    zh: "SiliconFlow（硅基流动）",
    en: "SiliconFlow",
    authProvider: "siliconflow",
    defaultBaseUrl: "https://api.siliconflow.cn/v1",
    defaultModel: "BAAI/bge-reranker-v2-m3",
    modelPresets: [
      "BAAI/bge-reranker-v2-m3",
      "Pro/BAAI/bge-reranker-v2-m3",
      "netease-youdao/bce-reranker-base_v1",
    ],
  },
  {
    id: "jina",
    zh: "Jina AI",
    en: "Jina AI",
    authProvider: "jina",
    defaultBaseUrl: "https://api.jina.ai/v1",
    defaultModel: "jina-reranker-v2-base-multilingual",
    modelPresets: ["jina-reranker-v2-base-multilingual", "jina-reranker-v3"],
  },
  {
    id: "cohere",
    zh: "Cohere",
    en: "Cohere",
    authProvider: "cohere",
    defaultBaseUrl: "https://api.cohere.com/v2",
    defaultModel: "rerank-v3.5",
    modelPresets: ["rerank-v3.5", "rerank-multilingual-v3.0"],
  },
  {
    id: "zai",
    zh: "智谱 / Z.AI",
    en: "Z.AI / Zhipu",
    authProvider: "zai",
    defaultBaseUrl: "https://open.bigmodel.cn/api/paas/v4",
    defaultModel: "rerank",
    modelPresets: ["rerank"],
  },
  {
    id: "openrouter",
    zh: "OpenRouter",
    en: "OpenRouter",
    authProvider: "openrouter",
    defaultBaseUrl: "https://openrouter.ai/api/v1",
    defaultModel: "BAAI/bge-reranker-v2-m3",
    modelPresets: ["BAAI/bge-reranker-v2-m3"],
  },
  {
    id: "ollama",
    zh: "本地 vLLM / Ollama",
    en: "Local vLLM / Ollama",
    authProvider: null,
    defaultBaseUrl: "http://127.0.0.1:8000/v1",
    defaultModel: "BAAI/bge-reranker-v2-m3",
    modelPresets: [
      "BAAI/bge-reranker-v2-m3",
      "Qwen/Qwen3-Reranker-0.6B",
      "Alibaba-NLP/gte-multilingual-reranker-base",
    ],
  },
  {
    id: "custom",
    zh: "自定义 Rerank API",
    en: "Custom Rerank API",
    authProvider: null,
    defaultBaseUrl: "",
    defaultModel: "",
    modelPresets: ["BAAI/bge-reranker-v2-m3", "jina-reranker-v2-base-multilingual", "rerank-v3.5"],
  },
];

export const SUMMARIZER_PROVIDER_PRESETS: ReadonlyArray<{
  id: string;
  label: string;
  defaultModel: string;
  defaultBaseUrl: string;
}> = [
  { id: "deepseek", label: "DeepSeek", defaultModel: "deepseek-chat", defaultBaseUrl: "https://api.deepseek.com/v1" },
  { id: "openai", label: "OpenAI", defaultModel: "gpt-4o-mini", defaultBaseUrl: "https://api.openai.com/v1" },
  { id: "openrouter", label: "OpenRouter", defaultModel: "deepseek/deepseek-chat", defaultBaseUrl: "https://openrouter.ai/api/v1" },
  { id: "siliconflow", label: "SiliconFlow（硅基流动）", defaultModel: "Qwen/Qwen2.5-7B-Instruct", defaultBaseUrl: "https://api.siliconflow.cn/v1" },
  { id: "zai", label: "Z.AI / 智谱 GLM", defaultModel: "glm-4-flash", defaultBaseUrl: "https://open.bigmodel.cn/api/paas/v4" },
  { id: "zai-coding-cn", label: "智谱 Coding Plan (CN)", defaultModel: "glm-4.5-air", defaultBaseUrl: "https://open.bigmodel.cn/api/coding/paas/v4" },
  { id: "mistral", label: "Mistral AI", defaultModel: "mistral-small-latest", defaultBaseUrl: "https://api.mistral.ai/v1" },
  { id: "custom", label: "自定义 OpenAI 兼容", defaultModel: "", defaultBaseUrl: "" },
];

export const DIMENSION_OPTIONS = ["256", "512", "768", "1024", "custom"] as const;

export function formatBytes(bytes?: number): string {
  if (!bytes || bytes <= 0) return "0 KB";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function isLocalUrl(url?: string): boolean {
  if (!url?.trim()) return false;
  try {
    const h = new URL(url.trim()).hostname.toLowerCase();
    return (
      h === "127.0.0.1" ||
      h === "localhost" ||
      h === "::1" ||
      h === "[::1]" ||
      h === "0.0.0.0" ||
      h.startsWith("192.168.") ||
      h.startsWith("10.")
    );
  } catch {
    return false;
  }
}

export function guessProviderFromUrl(url?: string): string | null {
  const s = (url ?? "").trim();
  if (!s) return null;
  if (/siliconflow/i.test(s)) return "siliconflow";
  if (/openrouter/i.test(s)) return "openrouter";
  if (/deepseek/i.test(s)) return "deepseek";
  if (/mistral/i.test(s)) return "mistral";
  if (/bigmodel\.cn\/api\/coding/i.test(s)) return "zai-coding-cn";
  if (/bigmodel|z\.ai/i.test(s)) return "zai";
  if (/jina\.ai/i.test(s)) return "jina";
  if (/cohere\.(?:com|ai)/i.test(s)) return "cohere";
  if (/openai\.com/i.test(s)) return "openai";
  if (isLocalUrl(s)) return "ollama";
  return null;
}

export function resolveServicePresetId(
  apiProvider: string | undefined,
  baseUrl: string | undefined,
  presets: readonly ServicePreset[],
): string {
  const explicit = (apiProvider ?? "").trim().toLowerCase();
  if (explicit && presets.some((p) => p.id === explicit)) return explicit;
  const guessed = guessProviderFromUrl(baseUrl);
  if (guessed) {
    const normalized = guessed === "zai-coding-cn" ? "zai" : guessed;
    if (presets.some((p) => p.id === normalized)) return normalized;
  }
  return "custom";
}

export function hasInheritedForProvider(
  inherited: InheritedInfo | null,
  provider: string | null | undefined,
): boolean {
  if (!inherited || !provider) return false;
  const p = provider.trim().toLowerCase();
  if (!p || p === "custom" || p === "ollama" || p === "local" || p === "vllm") return false;
  if (inherited.providers?.[provider] || inherited.providers?.[p]) return true;
  if ((p === "zai" || p === "zhipu" || p === "zai-coding-cn") && inherited.zaiKey) return true;
  return false;
}

export function providerDisplayName(provider: string, isZh: boolean): string {
  const p = provider.toLowerCase();
  if (p === "siliconflow") return "SiliconFlow";
  if (p === "openai") return "OpenAI";
  if (p === "openrouter") return "OpenRouter";
  if (p === "deepseek") return "DeepSeek";
  if (p === "zai" || p === "zhipu" || p === "zai-coding-cn") return isZh ? "智谱 / Z.AI" : "Z.AI";
  if (p === "mistral") return "Mistral";
  if (p === "jina") return "Jina AI";
  if (p === "cohere") return "Cohere";
  return provider;
}

export function triggerBase64Download(base64: string, filename: string): void {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  const blob = new Blob([bytes], { type: "application/octet-stream" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
