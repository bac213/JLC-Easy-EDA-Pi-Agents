import fs from "node:fs";
import path from "node:path";
import { mapControlError, ok, readJson } from "@/lib/api";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const STATS_TIMEOUT_MS = 3_000;
const TEST_TIMEOUT_MS = 30_000;

function daemonUrl(): string {
  return (process.env.EDA_DAEMON_URL?.trim() || "http://127.0.0.1:49620").replace(/\/+$/, "");
}

type MemoryEmbeddingProvider = "disabled" | "local-onnx" | "openai-compatible";
type MemoryRerankerProvider = "disabled" | "local-onnx" | "rerank-api";
type MemoryOnnxDevice = "auto" | "cpu" | "dml" | "cuda" | "coreml";
type MemoryTrustLevel = "candidate" | "verified";
type MemoryVectorQuant = "fp16" | "int8";

/** Mirrors `PartsMemoryConfig` in packages/agent-daemon/src/tools/toolsConfig.ts. */
interface StoredMemoryConfig {
  enabled: boolean;
  autoIngestOnSelectionFinalize: boolean;
  defaultTrustOnIngest: MemoryTrustLevel;
  rerankSearchParts: boolean;
  maxVectorSpaces: number;
  activeSpaceId?: string;
  embedding: {
    provider: MemoryEmbeddingProvider;
    modelId: string;
    baseUrl?: string;
    apiKey?: string;
    dimensions?: number;
    queryPrefix?: string;
    docPrefix?: string;
    hfEndpoint?: string;
    quantization: MemoryVectorQuant;
    device?: MemoryOnnxDevice;
  };
  reranker: {
    provider: MemoryRerankerProvider;
    modelId: string;
    baseUrl?: string;
    apiKey?: string;
    hfEndpoint?: string;
    topK: number;
    device?: MemoryOnnxDevice;
  };
  summarizer: {
    enabled: boolean;
    provider: string;
    modelId: string;
    baseUrl?: string;
    apiKey?: string;
  };
}

const DEFAULT_MEMORY_CONFIG: StoredMemoryConfig = {
  enabled: true,
  autoIngestOnSelectionFinalize: true,
  defaultTrustOnIngest: "candidate",
  rerankSearchParts: true,
  maxVectorSpaces: 2,
  embedding: {
    provider: "disabled",
    modelId: "onnx-community/embeddinggemma-2-ONNX",
    dimensions: 256,
    queryPrefix: "task: search result | query: ",
    docPrefix: "title: none | text: ",
    quantization: "fp16",
    device: "cpu",
  },
  reranker: {
    provider: "disabled",
    modelId: "onnx-community/gte-multilingual-reranker-base",
    topK: 16,
    device: "cpu",
  },
  summarizer: {
    enabled: false,
    provider: "deepseek",
    modelId: "",
  },
};

const EMBEDDING_PROVIDERS: readonly MemoryEmbeddingProvider[] = [
  "disabled",
  "local-onnx",
  "openai-compatible",
];
const RERANKER_PROVIDERS: readonly MemoryRerankerProvider[] = [
  "disabled",
  "local-onnx",
  "rerank-api",
];
const ONNX_DEVICES: readonly MemoryOnnxDevice[] = ["auto", "cpu", "dml", "cuda", "coreml"];

interface StoredMemoryPreset {
  id: string;
  name: string;
  config: StoredMemoryConfig;
  updatedAt: number;
}

interface StoredMemoryPresetsFile {
  activePresetId: string | null;
  presets: StoredMemoryPreset[];
}

function resolvePiHome(): string {
  const configured = process.env.PI_CODING_AGENT_DIR?.trim();
  if (configured) return configured;
  return path.resolve(process.cwd(), "..", "..", "release", "agent", "pi-home");
}

function getConfigPath(): string {
  return path.join(resolvePiHome(), "tools-config.json");
}

function getPresetsPath(): string {
  return path.join(resolvePiHome(), "memory-presets.json");
}

function getModelsCacheDir(): string {
  return path.join(resolvePiHome(), "models-cache");
}

function trimOpt(v: unknown): string | undefined {
  if (typeof v !== "string") return undefined;
  const s = v.trim();
  return s || undefined;
}

function maskKey(k?: string): string {
  if (!k) return "";
  if (k.length <= 8) return `${k.slice(0, 2)}••••`;
  return `${k.slice(0, 4)}••••${k.slice(-4)}`;
}

function asBool(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(Math.round(n), min), max);
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function readRawToolsConfigFile(): Record<string, unknown> {
  const cfgPath = getConfigPath();
  try {
    if (!fs.existsSync(cfgPath)) return {};
    return asRecord(JSON.parse(fs.readFileSync(cfgPath, "utf8")) as unknown);
  } catch {
    return {};
  }
}

/** Writes ONLY the `memory` section; every other top-level key survives. */
function writeMemorySection(next: StoredMemoryConfig): void {
  const cfgPath = getConfigPath();
  const raw = readRawToolsConfigFile();
  fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
  fs.writeFileSync(cfgPath, `${JSON.stringify({ ...raw, memory: next }, null, 2)}\n`, "utf8");
}

function readPresetsFile(): StoredMemoryPresetsFile {
  const p = getPresetsPath();
  try {
    if (!fs.existsSync(p)) return { activePresetId: null, presets: [] };
    const parsed = asRecord(JSON.parse(fs.readFileSync(p, "utf8")) as unknown);
    const presets: StoredMemoryPreset[] = Array.isArray(parsed.presets)
      ? (parsed.presets as unknown[])
          .map((x) => asRecord(x))
          .filter(
            (x) =>
              typeof x.id === "string" &&
              typeof x.name === "string" &&
              Boolean((x.name as string).trim()) &&
              Boolean(x.config),
          )
          .map((x) => ({
            id: x.id as string,
            name: x.name as string,
            config: sanitizeMemoryConfig(x.config),
            updatedAt: typeof x.updatedAt === "number" ? x.updatedAt : 0,
          }))
      : [];
    const activePresetId =
      typeof parsed.activePresetId === "string" &&
      presets.some((x) => x.id === parsed.activePresetId)
        ? (parsed.activePresetId as string)
        : null;
    return { activePresetId, presets };
  } catch {
    return { activePresetId: null, presets: [] };
  }
}

function writePresetsFile(store: StoredMemoryPresetsFile): StoredMemoryPresetsFile {
  const p = getPresetsPath();
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, `${JSON.stringify(store, null, 2)}\n`, "utf8");
  return store;
}

function sanitizeMemoryConfig(raw: unknown): StoredMemoryConfig {
  const rec = asRecord(raw);
  const eRec = asRecord(rec.embedding);
  const rRec = asRecord(rec.reranker);
  const sRec = asRecord(rec.summarizer);
  const embeddingProvider = EMBEDDING_PROVIDERS.includes(
    trimOpt(eRec.provider) as MemoryEmbeddingProvider,
  )
    ? (trimOpt(eRec.provider) as MemoryEmbeddingProvider)
    : DEFAULT_MEMORY_CONFIG.embedding.provider;
  const rerankerProvider = RERANKER_PROVIDERS.includes(
    trimOpt(rRec.provider) as MemoryRerankerProvider,
  )
    ? (trimOpt(rRec.provider) as MemoryRerankerProvider)
    : DEFAULT_MEMORY_CONFIG.reranker.provider;
  const quantization =
    trimOpt(eRec.quantization) === "int8" ? ("int8" as const) : ("fp16" as const);
  const embDevice = ONNX_DEVICES.includes(trimOpt(eRec.device) as MemoryOnnxDevice)
    ? (trimOpt(eRec.device) as MemoryOnnxDevice)
    : "cpu";
  const rerankDevice = ONNX_DEVICES.includes(trimOpt(rRec.device) as MemoryOnnxDevice)
    ? (trimOpt(rRec.device) as MemoryOnnxDevice)
    : "cpu";
  const activeSpaceId = trimOpt(rec.activeSpaceId);
  const trust =
    trimOpt(rec.defaultTrustOnIngest) === "verified"
      ? ("verified" as const)
      : ("candidate" as const);

  return {
    enabled: asBool(rec.enabled, DEFAULT_MEMORY_CONFIG.enabled),
    autoIngestOnSelectionFinalize: asBool(
      rec.autoIngestOnSelectionFinalize,
      DEFAULT_MEMORY_CONFIG.autoIngestOnSelectionFinalize,
    ),
    defaultTrustOnIngest: trust,
    rerankSearchParts: asBool(rec.rerankSearchParts, DEFAULT_MEMORY_CONFIG.rerankSearchParts),
    maxVectorSpaces: clampInt(rec.maxVectorSpaces, DEFAULT_MEMORY_CONFIG.maxVectorSpaces, 1, 10),
    ...(activeSpaceId ? { activeSpaceId } : {}),
    embedding: {
      provider: embeddingProvider,
      modelId: trimOpt(eRec.modelId) ?? DEFAULT_MEMORY_CONFIG.embedding.modelId,
      ...(trimOpt(eRec.baseUrl) ? { baseUrl: trimOpt(eRec.baseUrl) } : {}),
      ...(trimOpt(eRec.apiKey) ? { apiKey: trimOpt(eRec.apiKey) } : {}),
      dimensions: clampInt(
        eRec.dimensions,
        DEFAULT_MEMORY_CONFIG.embedding.dimensions ?? 256,
        1,
        4096,
      ),
      queryPrefix:
        typeof eRec.queryPrefix === "string"
          ? eRec.queryPrefix
          : DEFAULT_MEMORY_CONFIG.embedding.queryPrefix,
      docPrefix:
        typeof eRec.docPrefix === "string"
          ? eRec.docPrefix
          : DEFAULT_MEMORY_CONFIG.embedding.docPrefix,
      ...(trimOpt(eRec.hfEndpoint) ? { hfEndpoint: trimOpt(eRec.hfEndpoint) } : {}),
      quantization,
      device: embDevice,
    },
    reranker: {
      provider: rerankerProvider,
      modelId: trimOpt(rRec.modelId) ?? DEFAULT_MEMORY_CONFIG.reranker.modelId,
      ...(trimOpt(rRec.baseUrl) ? { baseUrl: trimOpt(rRec.baseUrl) } : {}),
      ...(trimOpt(rRec.apiKey) ? { apiKey: trimOpt(rRec.apiKey) } : {}),
      ...(trimOpt(rRec.hfEndpoint) ? { hfEndpoint: trimOpt(rRec.hfEndpoint) } : {}),
      topK: clampInt(rRec.topK, DEFAULT_MEMORY_CONFIG.reranker.topK, 4, 50),
      device: rerankDevice,
    },
    summarizer: {
      enabled: asBool(sRec.enabled, DEFAULT_MEMORY_CONFIG.summarizer.enabled),
      provider: trimOpt(sRec.provider) ?? DEFAULT_MEMORY_CONFIG.summarizer.provider,
      modelId:
        typeof sRec.modelId === "string"
          ? sRec.modelId.trim()
          : DEFAULT_MEMORY_CONFIG.summarizer.modelId,
      ...(trimOpt(sRec.baseUrl) ? { baseUrl: trimOpt(sRec.baseUrl) } : {}),
      ...(trimOpt(sRec.apiKey) ? { apiKey: trimOpt(sRec.apiKey) } : {}),
    },
  };
}

interface MemoryEmbeddingInput {
  provider?: string;
  modelId?: string;
  baseUrl?: string;
  apiKey?: string;
  clearApiKey?: boolean;
  dimensions?: number;
  queryPrefix?: string;
  docPrefix?: string;
  hfEndpoint?: string;
  quantization?: string;
  device?: string;
}

interface MemoryRerankerInput {
  provider?: string;
  modelId?: string;
  baseUrl?: string;
  apiKey?: string;
  clearApiKey?: boolean;
  hfEndpoint?: string;
  topK?: number;
  device?: string;
}

interface MemorySummarizerInput {
  enabled?: boolean;
  provider?: string;
  modelId?: string;
  baseUrl?: string;
  apiKey?: string;
  clearApiKey?: boolean;
}

interface MemoryConfigInput {
  enabled?: boolean;
  autoIngestOnSelectionFinalize?: boolean;
  defaultTrustOnIngest?: string;
  rerankSearchParts?: boolean;
  maxVectorSpaces?: number;
  activeSpaceId?: string | null;
  embedding?: MemoryEmbeddingInput;
  reranker?: MemoryRerankerInput;
  summarizer?: MemorySummarizerInput;
}

interface UpdateMemoryPayload extends MemoryConfigInput {
  memory?: MemoryConfigInput;
  config?: MemoryConfigInput;
  activePresetId?: string | null;
  clearEmbeddingApiKey?: boolean;
  clearRerankerApiKey?: boolean;
  clearSummarizerApiKey?: boolean;
}

interface ExtractedInput {
  input: MemoryConfigInput;
  clearEmbedding: boolean;
  clearReranker: boolean;
  clearSummarizer: boolean;
  activePresetId: string | null | undefined;
}

/** Accepts `{ memory }`, `{ config }` or the config fields at the top level. */
function extractInput(src: unknown): ExtractedInput {
  const outer = asRecord(src);
  const inner = asRecord(
    outer.memory && typeof outer.memory === "object"
      ? outer.memory
      : outer.config && typeof outer.config === "object"
        ? outer.config
        : outer,
  );
  const emb = asRecord(inner.embedding);
  const rer = asRecord(inner.reranker);
  const sum = asRecord(inner.summarizer);
  return {
    input: inner as MemoryConfigInput,
    clearEmbedding: Boolean(outer.clearEmbeddingApiKey || emb.clearApiKey),
    clearReranker: Boolean(outer.clearRerankerApiKey || rer.clearApiKey),
    clearSummarizer: Boolean(outer.clearSummarizerApiKey || sum.clearApiKey),
    activePresetId:
      "activePresetId" in outer ? (outer.activePresetId as string | null) : undefined,
  };
}

function mergeMemoryConfig(
  prev: StoredMemoryConfig,
  input: MemoryConfigInput,
  clears: { clearEmbedding: boolean; clearReranker: boolean; clearSummarizer: boolean },
): StoredMemoryConfig {
  const emb = asRecord(input.embedding);
  const rer = asRecord(input.reranker);
  const sum = asRecord(input.summarizer);

  const nextEmbeddingKey = clears.clearEmbedding
    ? undefined
    : trimOpt(emb.apiKey) ?? prev.embedding.apiKey;
  const nextRerankerKey = clears.clearReranker
    ? undefined
    : trimOpt(rer.apiKey) ?? prev.reranker.apiKey;
  const nextSummarizerKey = clears.clearSummarizer
    ? undefined
    : trimOpt(sum.apiKey) ?? prev.summarizer.apiKey;

  const nextEmbeddingBase = "baseUrl" in emb ? trimOpt(emb.baseUrl) : prev.embedding.baseUrl;
  const nextRerankerBase = "baseUrl" in rer ? trimOpt(rer.baseUrl) : prev.reranker.baseUrl;
  const nextSummarizerBase = "baseUrl" in sum ? trimOpt(sum.baseUrl) : prev.summarizer.baseUrl;

  const nextHfEmbedding = "hfEndpoint" in emb ? trimOpt(emb.hfEndpoint) : prev.embedding.hfEndpoint;
  const nextHfReranker = "hfEndpoint" in rer ? trimOpt(rer.hfEndpoint) : prev.reranker.hfEndpoint;
  const nextActiveSpaceId =
    "activeSpaceId" in input ? trimOpt(input.activeSpaceId) : prev.activeSpaceId;

  return {
    enabled: asBool(input.enabled, prev.enabled),
    autoIngestOnSelectionFinalize: asBool(
      input.autoIngestOnSelectionFinalize,
      prev.autoIngestOnSelectionFinalize,
    ),
    defaultTrustOnIngest:
      input.defaultTrustOnIngest === "verified" || input.defaultTrustOnIngest === "candidate"
        ? input.defaultTrustOnIngest
        : prev.defaultTrustOnIngest,
    rerankSearchParts: asBool(input.rerankSearchParts, prev.rerankSearchParts),
    maxVectorSpaces: clampInt(input.maxVectorSpaces, prev.maxVectorSpaces, 1, 10),
    ...(nextActiveSpaceId ? { activeSpaceId: nextActiveSpaceId } : {}),
    embedding: {
      provider: EMBEDDING_PROVIDERS.includes(trimOpt(emb.provider) as MemoryEmbeddingProvider)
        ? (trimOpt(emb.provider) as MemoryEmbeddingProvider)
        : prev.embedding.provider,
      modelId: trimOpt(emb.modelId) ?? prev.embedding.modelId,
      ...(nextEmbeddingBase ? { baseUrl: nextEmbeddingBase } : {}),
      ...(nextEmbeddingKey ? { apiKey: nextEmbeddingKey } : {}),
      dimensions: clampInt(emb.dimensions, prev.embedding.dimensions ?? 256, 1, 4096),
      queryPrefix:
        typeof emb.queryPrefix === "string" ? emb.queryPrefix : prev.embedding.queryPrefix,
      docPrefix: typeof emb.docPrefix === "string" ? emb.docPrefix : prev.embedding.docPrefix,
      ...(nextHfEmbedding ? { hfEndpoint: nextHfEmbedding } : {}),
      quantization:
        trimOpt(emb.quantization) === "int8" || trimOpt(emb.quantization) === "fp16"
          ? (trimOpt(emb.quantization) as MemoryVectorQuant)
          : prev.embedding.quantization,
      device: ONNX_DEVICES.includes(trimOpt(emb.device) as MemoryOnnxDevice)
        ? (trimOpt(emb.device) as MemoryOnnxDevice)
        : (prev.embedding.device ?? "cpu"),
    },
    reranker: {
      provider: RERANKER_PROVIDERS.includes(trimOpt(rer.provider) as MemoryRerankerProvider)
        ? (trimOpt(rer.provider) as MemoryRerankerProvider)
        : prev.reranker.provider,
      modelId: trimOpt(rer.modelId) ?? prev.reranker.modelId,
      ...(nextRerankerBase ? { baseUrl: nextRerankerBase } : {}),
      ...(nextRerankerKey ? { apiKey: nextRerankerKey } : {}),
      ...(nextHfReranker ? { hfEndpoint: nextHfReranker } : {}),
      topK: clampInt(rer.topK, prev.reranker.topK, 4, 50),
      device: ONNX_DEVICES.includes(trimOpt(rer.device) as MemoryOnnxDevice)
        ? (trimOpt(rer.device) as MemoryOnnxDevice)
        : (prev.reranker.device ?? "cpu"),
    },
    summarizer: {
      enabled: asBool(sum.enabled, prev.summarizer.enabled),
      provider: trimOpt(sum.provider) ?? prev.summarizer.provider,
      modelId: typeof sum.modelId === "string" ? sum.modelId.trim() : prev.summarizer.modelId,
      ...(nextSummarizerBase ? { baseUrl: nextSummarizerBase } : {}),
      ...(nextSummarizerKey ? { apiKey: nextSummarizerKey } : {}),
    },
  };
}

function summarizeMemoryPreset(cfg: StoredMemoryConfig): string {
  const parts: string[] = [];
  parts.push(`Embedding:${cfg.embedding.provider}`);
  if (cfg.embedding.provider !== "disabled") parts.push(cfg.embedding.modelId);
  parts.push(`Rerank:${cfg.reranker.provider}`);
  if (cfg.summarizer.enabled) {
    parts.push(`Summarizer:${cfg.summarizer.modelId || cfg.summarizer.provider}`);
  }
  return parts.join(" · ");
}

function hasOnnxFile(dir: string, depth = 0): boolean {
  try {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isFile() && /\.onnx$/i.test(entry.name)) return true;
      if (entry.isDirectory() && depth < 3 && hasOnnxFile(path.join(dir, entry.name), depth + 1)) {
        return true;
      }
    }
  } catch {
    /* missing directory */
  }
  return false;
}

function isModelCached(cacheDir: string, modelId?: string): boolean {
  if (!modelId) return false;
  const base = path.join(cacheDir, ...modelId.split("/").filter(Boolean));
  return hasOnnxFile(path.join(base, "onnx")) || hasOnnxFile(base);
}

function toClientView(cfg: StoredMemoryConfig, presetsStore = readPresetsFile()) {
  const cacheDir = getModelsCacheDir();
  return {
    config: {
      enabled: cfg.enabled,
      autoIngestOnSelectionFinalize: cfg.autoIngestOnSelectionFinalize,
      defaultTrustOnIngest: cfg.defaultTrustOnIngest,
      rerankSearchParts: cfg.rerankSearchParts,
      maxVectorSpaces: cfg.maxVectorSpaces,
      activeSpaceId: cfg.activeSpaceId ?? "",
      embedding: {
        provider: cfg.embedding.provider,
        modelId: cfg.embedding.modelId,
        baseUrl: cfg.embedding.baseUrl ?? "",
        dimensions: cfg.embedding.dimensions ?? 256,
        queryPrefix: cfg.embedding.queryPrefix ?? "",
        docPrefix: cfg.embedding.docPrefix ?? "",
        hfEndpoint: cfg.embedding.hfEndpoint ?? "",
        quantization: cfg.embedding.quantization,
        device: cfg.embedding.device ?? "cpu",
        hasApiKey: Boolean(cfg.embedding.apiKey),
        apiKeyPreview: maskKey(cfg.embedding.apiKey),
      },
      reranker: {
        provider: cfg.reranker.provider,
        modelId: cfg.reranker.modelId,
        baseUrl: cfg.reranker.baseUrl ?? "",
        hfEndpoint: cfg.reranker.hfEndpoint ?? "",
        topK: cfg.reranker.topK,
        device: cfg.reranker.device ?? "cpu",
        hasApiKey: Boolean(cfg.reranker.apiKey),
        apiKeyPreview: maskKey(cfg.reranker.apiKey),
      },
      summarizer: {
        enabled: cfg.summarizer.enabled,
        provider: cfg.summarizer.provider,
        modelId: cfg.summarizer.modelId,
        baseUrl: cfg.summarizer.baseUrl ?? "",
        hasApiKey: Boolean(cfg.summarizer.apiKey),
        apiKeyPreview: maskKey(cfg.summarizer.apiKey),
      },
    },
    presets: presetsStore.presets.map((p) => ({
      id: p.id,
      name: p.name,
      updatedAt: p.updatedAt,
      summary: summarizeMemoryPreset(p.config),
    })),
    activePresetId: presetsStore.activePresetId,
    localModelsCached: {
      embedding: isModelCached(cacheDir, cfg.embedding.modelId),
      reranker: isModelCached(cacheDir, cfg.reranker.modelId),
      cacheDir,
    },
    configPath: getConfigPath(),
  };
}

async function fetchDaemonStats(): Promise<{ daemonOnline: boolean; stats: unknown | null }> {
  try {
    const res = await fetch(`${daemonUrl()}/api/memory/stats`, {
      cache: "no-store",
      signal: AbortSignal.timeout(STATS_TIMEOUT_MS),
    });
    if (!res.ok) return { daemonOnline: false, stats: null };
    const data = (await res.json()) as unknown;
    return { daemonOnline: true, stats: data };
  } catch {
    return { daemonOnline: false, stats: null };
  }
}

export async function GET() {
  try {
    const cfg = sanitizeMemoryConfig(readRawToolsConfigFile().memory);
    const { daemonOnline, stats } = await fetchDaemonStats();
    return ok({ ...toClientView(cfg), stats, daemonOnline });
  } catch (err) {
    return mapControlError(err);
  }
}

export async function PUT(req: Request) {
  try {
    const body = await readJson<UpdateMemoryPayload>(req);
    const extracted = extractInput(body);
    const prev = sanitizeMemoryConfig(readRawToolsConfigFile().memory);
    const next = mergeMemoryConfig(prev, extracted.input, extracted);
    writeMemorySection(next);

    let presetsStore = readPresetsFile();
    if (extracted.activePresetId) {
      const idx = presetsStore.presets.findIndex((p) => p.id === extracted.activePresetId);
      if (idx >= 0) {
        const updated = [...presetsStore.presets];
        updated[idx] = { ...updated[idx]!, config: next, updatedAt: Date.now() };
        presetsStore = writePresetsFile({ activePresetId: updated[idx]!.id, presets: updated });
      }
    }

    return ok(toClientView(next, presetsStore));
  } catch (err) {
    return mapControlError(err);
  }
}

async function forwardProviderTest(
  kind: "embedding" | "reranker",
  body: Record<string, unknown>,
): Promise<ReturnType<typeof ok>> {
  const stored = sanitizeMemoryConfig(readRawToolsConfigFile().memory);
  const override = asRecord(body[kind]);
  const payload: Record<string, unknown> = { ...override };
  // A blank field in the form must not lose the stored secret.
  payload.apiKey = trimOpt(override.apiKey) ?? stored[kind].apiKey;
  const endpoint =
    kind === "embedding" ? "/api/memory/test-embedding" : "/api/memory/test-reranker";
  const started = Date.now();
  try {
    const res = await fetch(`${daemonUrl()}${endpoint}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      cache: "no-store",
      signal: AbortSignal.timeout(TEST_TIMEOUT_MS),
    });
    const data = asRecord((await res.json().catch(() => ({}))) as unknown);
    return ok({
      ok: Boolean(res.ok && data.ok),
      latencyMs: typeof data.latencyMs === "number" ? data.latencyMs : Date.now() - started,
      detectedDim: typeof data.detectedDim === "number" ? data.detectedDim : undefined,
      error: typeof data.error === "string" ? data.error : undefined,
      daemonOnline: true,
    });
  } catch (err) {
    return ok({
      ok: false,
      daemonOffline: true,
      error: `守护进程未连接（${daemonUrl()}）：${err instanceof Error ? err.message : String(err)}`,
    });
  }
}

export async function POST(req: Request) {
  try {
    const body = await readJson<{
      action?: string;
      name?: string;
      id?: string;
      payload?: UpdateMemoryPayload;
      embedding?: MemoryEmbeddingInput;
      reranker?: MemoryRerankerInput;
    }>(req);
    const action = body.action;
    const rawBody = body as unknown as Record<string, unknown>;

    if (action === "test_embedding") return forwardProviderTest("embedding", rawBody);
    if (action === "test_reranker") return forwardProviderTest("reranker", rawBody);

    if (action === "save_preset") {
      const name = body.name?.trim();
      if (!name) return ok({ ok: false, error: "请输入方案名称" }, { status: 400 });
      const extracted = extractInput(body.payload ?? {});
      const prev = sanitizeMemoryConfig(readRawToolsConfigFile().memory);
      const next = mergeMemoryConfig(prev, extracted.input, extracted);
      writeMemorySection(next);

      const store = readPresetsFile();
      const now = Date.now();
      const existingIdx = store.presets.findIndex(
        (p) => (body.id && p.id === body.id) || p.name.toLowerCase() === name.toLowerCase(),
      );
      const preset: StoredMemoryPreset = {
        id:
          existingIdx >= 0
            ? store.presets[existingIdx]!.id
            : `mpreset_${now.toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
        name,
        config: next,
        updatedAt: now,
      };
      const nextPresets = [...store.presets];
      if (existingIdx >= 0) nextPresets[existingIdx] = preset;
      else nextPresets.unshift(preset);
      const savedStore = writePresetsFile({
        activePresetId: preset.id,
        presets: nextPresets.slice(0, 30),
      });
      return ok(toClientView(next, savedStore));
    }

    if (action === "apply_preset") {
      const id = body.id?.trim();
      if (!id) return ok({ ok: false, error: "缺少方案 ID" }, { status: 400 });
      const store = readPresetsFile();
      const target = store.presets.find((p) => p.id === id);
      if (!target) return ok({ ok: false, error: "未找到对应配置方案" }, { status: 404 });
      writeMemorySection(target.config);
      const savedStore = writePresetsFile({ activePresetId: target.id, presets: store.presets });
      return ok(toClientView(target.config, savedStore));
    }

    if (action === "delete_preset") {
      const id = body.id?.trim();
      if (!id) return ok({ ok: false, error: "缺少方案 ID" }, { status: 400 });
      const store = readPresetsFile();
      const nextPresets = store.presets.filter((p) => p.id !== id);
      const savedStore = writePresetsFile({
        activePresetId: store.activePresetId === id ? null : store.activePresetId,
        presets: nextPresets,
      });
      return ok(toClientView(sanitizeMemoryConfig(readRawToolsConfigFile().memory), savedStore));
    }

    return ok({ ok: false, error: "Unsupported memory action" }, { status: 400 });
  } catch (err) {
    return mapControlError(err);
  }
}
