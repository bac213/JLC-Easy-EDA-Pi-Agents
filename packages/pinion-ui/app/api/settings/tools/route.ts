import fs from "node:fs";
import path from "node:path";
import { mapControlError, ok, readJson } from "@/lib/api";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const DAEMON_URL = (process.env.EDA_DAEMON_URL?.trim() || "http://127.0.0.1:49620").replace(
  /\/+$/,
  "",
);

type WebSearchPreferredProvider =
  | "auto"
  | "deepseek"
  | "tavily"
  | "searxng"
  | "bing"
  | "sogou"
  | "duckduckgo"
  | "baidu";

type OcrProviderId = "mistral" | "zhipu" | "openai_compat" | "vision_fallback";

interface StoredToolsConfig {
  search: {
    provider: WebSearchPreferredProvider;
    tavilyApiKey?: string;
    deepseekApiKey?: string;
    searxngUrl?: string;
  };
  vision: {
    enabled: boolean;
    provider: string;
    modelId: string;
    baseUrl?: string;
    apiKey?: string;
  };
  ocr: {
    enabled: boolean;
    provider: OcrProviderId;
    modelId: string;
    baseUrl?: string;
    apiKey?: string;
    autoFallbackScanned: boolean;
  };
}

const VALID_SEARCH_PROVIDERS = new Set<WebSearchPreferredProvider>([
  "auto",
  "deepseek",
  "tavily",
  "searxng",
  "bing",
  "sogou",
  "duckduckgo",
  "baidu",
]);

function resolvePiHome(): string {
  const configured = process.env.PI_CODING_AGENT_DIR?.trim();
  if (configured) return configured;
  return path.resolve(process.cwd(), "..", "..", "release", "agent", "pi-home");
}

function getConfigPath(): string {
  return path.join(resolvePiHome(), "tools-config.json");
}

function getPresetsPath(): string {
  return path.join(resolvePiHome(), "tools-presets.json");
}

interface StoredToolsPreset {
  id: string;
  name: string;
  config: StoredToolsConfig;
  updatedAt: number;
}

interface StoredToolsPresetsFile {
  activePresetId: string | null;
  presets: StoredToolsPreset[];
}

function readPresetsFile(): StoredToolsPresetsFile {
  const p = getPresetsPath();
  try {
    if (!fs.existsSync(p)) return { activePresetId: null, presets: [] };
    const parsed = JSON.parse(fs.readFileSync(p, "utf8")) as Partial<StoredToolsPresetsFile>;
    const presets: StoredToolsPreset[] = Array.isArray(parsed.presets)
      ? parsed.presets.filter(
          (x): x is StoredToolsPreset =>
            Boolean(x && typeof x.id === "string" && typeof x.name === "string" && x.name.trim() && x.config),
        )
      : [];
    const activePresetId =
      typeof parsed.activePresetId === "string" &&
      presets.some((x) => x.id === parsed.activePresetId)
        ? parsed.activePresetId
        : null;
    return { activePresetId, presets };
  } catch {
    return { activePresetId: null, presets: [] };
  }
}

function writePresetsFile(store: StoredToolsPresetsFile): StoredToolsPresetsFile {
  const p = getPresetsPath();
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, `${JSON.stringify(store, null, 2)}\n`, "utf8");
  return store;
}

/**
 * Raw on-disk object, so writing back `search` / `vision` / `ocr` never drops
 * the other top-level keys (`memory` above all) that other routes own.
 */
function readRawConfigFile(): Record<string, unknown> {
  const cfgPath = getConfigPath();
  try {
    if (!fs.existsSync(cfgPath)) return {};
    const parsed = JSON.parse(fs.readFileSync(cfgPath, "utf8")) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return {};
  } catch {
    return {};
  }
}

function writeStoredConfig(cfg: StoredToolsConfig): void {
  const cfgPath = getConfigPath();
  fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
  const merged: Record<string, unknown> = { ...readRawConfigFile(), ...cfg };
  fs.writeFileSync(cfgPath, `${JSON.stringify(merged, null, 2)}\n`, "utf8");
}

function summarizeToolsPreset(cfg: StoredToolsConfig): string {
  const parts: string[] = [];
  parts.push(`Search:${cfg.search.provider}`);
  if (cfg.ocr.enabled) parts.push(`OCR:${cfg.ocr.modelId || cfg.ocr.provider}`);
  if (cfg.vision.enabled) parts.push(`Vision:${cfg.vision.modelId}`);
  return parts.join(" · ");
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

function readStoredConfig(): StoredToolsConfig {
  const cfgPath = getConfigPath();
  let raw: Record<string, unknown> = {};
  try {
    if (fs.existsSync(cfgPath)) {
      raw = JSON.parse(fs.readFileSync(cfgPath, "utf8")) as Record<string, unknown>;
    }
  } catch {
    raw = {};
  }
  const sRec = (raw.search && typeof raw.search === "object" ? raw.search : {}) as Record<string, unknown>;
  const vRec = (raw.vision && typeof raw.vision === "object" ? raw.vision : {}) as Record<string, unknown>;
  const oRec = (raw.ocr && typeof raw.ocr === "object" ? raw.ocr : {}) as Record<string, unknown>;
  const sp = trimOpt(sRec.provider)?.toLowerCase() as WebSearchPreferredProvider | undefined;
  return {
    search: {
      provider: sp && VALID_SEARCH_PROVIDERS.has(sp) ? sp : "auto",
      ...(trimOpt(sRec.tavilyApiKey) ? { tavilyApiKey: trimOpt(sRec.tavilyApiKey) } : {}),
      ...(trimOpt(sRec.deepseekApiKey) ? { deepseekApiKey: trimOpt(sRec.deepseekApiKey) } : {}),
      ...(trimOpt(sRec.searxngUrl) ? { searxngUrl: trimOpt(sRec.searxngUrl) } : {}),
    },
    vision: {
      enabled: Boolean(vRec.enabled),
      provider: trimOpt(vRec.provider) ?? "mistral",
      modelId: trimOpt(vRec.modelId) ?? "mistral-large-4",
      ...(trimOpt(vRec.baseUrl) ? { baseUrl: trimOpt(vRec.baseUrl) } : {}),
      ...(trimOpt(vRec.apiKey) ? { apiKey: trimOpt(vRec.apiKey) } : {}),
    },
    ocr: {
      enabled: Boolean(oRec.enabled),
      provider:
        trimOpt(oRec.provider) === "zhipu" ||
        trimOpt(oRec.provider) === "openai_compat" ||
        trimOpt(oRec.provider) === "vision_fallback"
          ? (trimOpt(oRec.provider) as OcrProviderId)
          : "mistral",
      modelId: trimOpt(oRec.modelId) ?? "mistral-ocr-4-1",
      baseUrl: trimOpt(oRec.baseUrl) ?? "https://api.mistral.ai/v1",
      ...(trimOpt(oRec.apiKey) ? { apiKey: trimOpt(oRec.apiKey) } : {}),
      autoFallbackScanned:
        typeof oRec.autoFallbackScanned === "boolean" ? oRec.autoFallbackScanned : true,
    },
  };
}

function hasInheritedKey(provider: string, envVars: string[]): boolean {
  for (const ev of envVars) {
    if (process.env[ev]?.trim()) return true;
  }
  try {
    const authPath = path.join(resolvePiHome(), "auth.json");
    if (fs.existsSync(authPath)) {
      const auth = JSON.parse(fs.readFileSync(authPath, "utf8")) as Record<string, unknown>;
      const entry = auth[provider];
      if (typeof entry === "string" && entry.trim()) return true;
      if (entry && typeof entry === "object") {
        const rec = entry as Record<string, unknown>;
        if (
          (typeof rec.key === "string" && rec.key.trim()) ||
          (typeof rec.apiKey === "string" && rec.apiKey.trim()) ||
          (typeof rec.access === "string" && rec.access.trim())
        ) {
          return true;
        }
      }
    }
  } catch {
    // ignore
  }
  try {
    const modelsPath = path.join(resolvePiHome(), "models.json");
    if (fs.existsSync(modelsPath)) {
      const parsed = JSON.parse(fs.readFileSync(modelsPath, "utf8")) as {
        providers?: Record<string, { apiKey?: string }>;
      };
      if (parsed.providers?.[provider]?.apiKey?.trim()) return true;
    }
  } catch {
    // ignore
  }
  return false;
}

function toClientView(cfg: StoredToolsConfig, presetsStore = readPresetsFile()) {
  return {
    config: {
      search: {
        provider: cfg.search.provider,
        searxngUrl: cfg.search.searxngUrl ?? "",
        hasTavilyApiKey: Boolean(cfg.search.tavilyApiKey),
        tavilyApiKeyPreview: maskKey(cfg.search.tavilyApiKey),
        hasDeepseekApiKey: Boolean(cfg.search.deepseekApiKey),
        deepseekApiKeyPreview: maskKey(cfg.search.deepseekApiKey),
      },
      vision: {
        enabled: cfg.vision.enabled,
        provider: cfg.vision.provider,
        modelId: cfg.vision.modelId,
        baseUrl: cfg.vision.baseUrl ?? "",
        hasApiKey: Boolean(cfg.vision.apiKey),
        apiKeyPreview: maskKey(cfg.vision.apiKey),
      },
      ocr: {
        enabled: cfg.ocr.enabled,
        provider: cfg.ocr.provider,
        modelId: cfg.ocr.modelId,
        baseUrl: cfg.ocr.baseUrl ?? "https://api.mistral.ai/v1",
        hasApiKey: Boolean(cfg.ocr.apiKey),
        apiKeyPreview: maskKey(cfg.ocr.apiKey),
        autoFallbackScanned: cfg.ocr.autoFallbackScanned,
      },
    },
    inherited: {
      tavilyEnv: Boolean(process.env.TAVILY_API_KEY?.trim()),
      searxngEnv: Boolean(process.env.SEARXNG_URL?.trim()),
      deepseekKey: hasInheritedKey("deepseek", ["DEEPSEEK_API_KEY"]),
      mistralKey: hasInheritedKey("mistral", ["MISTRAL_API_KEY"]),
      zhipuKey:
        hasInheritedKey("zai", ["ZAI_API_KEY", "ZHIPU_API_KEY"]) ||
        hasInheritedKey("zai-coding-cn", ["ZAI_CODING_CN_API_KEY"]),
      visionProviderKey: hasInheritedKey(cfg.vision.provider, [
        `${cfg.vision.provider.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_API_KEY`,
      ]),
    },
    presets: presetsStore.presets.map((p) => ({
      id: p.id,
      name: p.name,
      updatedAt: p.updatedAt,
      summary: summarizeToolsPreset(p.config),
    })),
    activePresetId: presetsStore.activePresetId,
    configPath: getConfigPath(),
  };
}

export async function GET() {
  try {
    const cfg = readStoredConfig();
    return ok(toClientView(cfg));
  } catch (err) {
    return mapControlError(err);
  }
}

interface UpdateToolsPayload {
  activePresetId?: string | null;
  search?: {
    provider?: string;
    tavilyApiKey?: string;
    clearTavilyApiKey?: boolean;
    deepseekApiKey?: string;
    clearDeepseekApiKey?: boolean;
    searxngUrl?: string;
  };
  vision?: {
    enabled?: boolean;
    provider?: string;
    modelId?: string;
    baseUrl?: string;
    apiKey?: string;
    clearApiKey?: boolean;
  };
  ocr?: {
    enabled?: boolean;
    provider?: string;
    modelId?: string;
    baseUrl?: string;
    apiKey?: string;
    clearApiKey?: boolean;
    autoFallbackScanned?: boolean;
  };
}

function mergeToolsConfig(prev: StoredToolsConfig, body: UpdateToolsPayload): StoredToolsConfig {
  const nextSearchProv = trimOpt(body.search?.provider)?.toLowerCase() as
    | WebSearchPreferredProvider
    | undefined;
  const nextTavily = body.search?.clearTavilyApiKey
    ? undefined
    : trimOpt(body.search?.tavilyApiKey) ?? prev.search.tavilyApiKey;
  const nextDeepseek = body.search?.clearDeepseekApiKey
    ? undefined
    : trimOpt(body.search?.deepseekApiKey) ?? prev.search.deepseekApiKey;
  const nextSearxng =
    body.search && "searxngUrl" in body.search
      ? trimOpt(body.search.searxngUrl)
      : prev.search.searxngUrl;

  const nextVisionKey = body.vision?.clearApiKey
    ? undefined
    : trimOpt(body.vision?.apiKey) ?? prev.vision.apiKey;
  const nextVisionBase =
    body.vision && "baseUrl" in body.vision ? trimOpt(body.vision.baseUrl) : prev.vision.baseUrl;

  const nextOcrKey = body.ocr?.clearApiKey
    ? undefined
    : trimOpt(body.ocr?.apiKey) ?? prev.ocr.apiKey;
  const nextOcrBase =
    body.ocr && "baseUrl" in body.ocr
      ? trimOpt(body.ocr.baseUrl) ?? "https://api.mistral.ai/v1"
      : prev.ocr.baseUrl;

  return {
    search: {
      provider:
        nextSearchProv && VALID_SEARCH_PROVIDERS.has(nextSearchProv)
          ? nextSearchProv
          : prev.search.provider,
      ...(nextTavily ? { tavilyApiKey: nextTavily } : {}),
      ...(nextDeepseek ? { deepseekApiKey: nextDeepseek } : {}),
      ...(nextSearxng ? { searxngUrl: nextSearxng } : {}),
    },
    vision: {
      enabled: typeof body.vision?.enabled === "boolean" ? body.vision.enabled : prev.vision.enabled,
      provider: trimOpt(body.vision?.provider) ?? prev.vision.provider,
      modelId: trimOpt(body.vision?.modelId) ?? prev.vision.modelId,
      ...(nextVisionBase ? { baseUrl: nextVisionBase } : {}),
      ...(nextVisionKey ? { apiKey: nextVisionKey } : {}),
    },
    ocr: {
      enabled: typeof body.ocr?.enabled === "boolean" ? body.ocr.enabled : prev.ocr.enabled,
      provider:
        body.ocr?.provider === "zhipu" ||
        body.ocr?.provider === "openai_compat" ||
        body.ocr?.provider === "vision_fallback" ||
        body.ocr?.provider === "mistral"
          ? body.ocr.provider
          : prev.ocr.provider,
      modelId: trimOpt(body.ocr?.modelId) ?? prev.ocr.modelId,
      ...(nextOcrBase ? { baseUrl: nextOcrBase } : {}),
      ...(nextOcrKey ? { apiKey: nextOcrKey } : {}),
      autoFallbackScanned:
        typeof body.ocr?.autoFallbackScanned === "boolean"
          ? body.ocr.autoFallbackScanned
          : prev.ocr.autoFallbackScanned,
    },
  };
}

export async function PUT(req: Request) {
  try {
    const body = await readJson<UpdateToolsPayload>(req);
    const prev = readStoredConfig();
    const next = mergeToolsConfig(prev, body);
    writeStoredConfig(next);

    let presetsStore = readPresetsFile();
    if (body.activePresetId) {
      const idx = presetsStore.presets.findIndex((p) => p.id === body.activePresetId);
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

const BUILTIN_BASE_URLS: Record<string, string> = {
  mistral: "https://api.mistral.ai/v1",
  openai: "https://api.openai.com/v1",
  openrouter: "https://openrouter.ai/api/v1",
  deepseek: "https://api.deepseek.com/v1",
  zai: "https://api.z.ai/api/paas/v4",
  "zai-coding-cn": "https://open.bigmodel.cn/api/coding/paas/v4",
  moonshot: "https://api.moonshot.cn/v1",
  xai: "https://api.x.ai/v1",
  groq: "https://api.groq.com/openai/v1",
  together: "https://api.together.xyz/v1",
  fireworks: "https://api.fireworks.ai/inference/v1",
  nvidia: "https://integrate.api.nvidia.com/v1",
};

function resolveProviderKey(provider: string, explicitKey?: string, storedKey?: string): string | null {
  const direct = trimOpt(explicitKey) ?? trimOpt(storedKey);
  if (direct) return direct;
  const p = provider.trim().toLowerCase();
  const envCandidates = [
    `${p.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_API_KEY`,
    ...(p === "zai" ? ["ZHIPU_API_KEY"] : []),
    ...(p === "zai-coding-cn" ? ["ZAI_API_KEY"] : []),
  ];
  for (const ev of envCandidates) {
    if (process.env[ev]?.trim()) return process.env[ev]!.trim();
  }
  try {
    const authPath = path.join(resolvePiHome(), "auth.json");
    if (fs.existsSync(authPath)) {
      const auth = JSON.parse(fs.readFileSync(authPath, "utf8")) as Record<string, unknown>;
      const entry = auth[provider] ?? auth[p];
      if (typeof entry === "string" && entry.trim()) return entry.trim();
      if (entry && typeof entry === "object") {
        const rec = entry as Record<string, unknown>;
        const k = trimOpt(rec.key) ?? trimOpt(rec.apiKey) ?? trimOpt(rec.access);
        if (k) return k;
      }
    }
  } catch {
    // ignore
  }
  try {
    const modelsPath = path.join(resolvePiHome(), "models.json");
    if (fs.existsSync(modelsPath)) {
      const parsed = JSON.parse(fs.readFileSync(modelsPath, "utf8")) as {
        providers?: Record<string, { apiKey?: string; baseUrl?: string }>;
      };
      const rawKey = trimOpt(parsed.providers?.[provider]?.apiKey ?? parsed.providers?.[p]?.apiKey);
      if (rawKey) {
        if (/^[A-Z][A-Z0-9_]{2,}$/.test(rawKey) && process.env[rawKey]?.trim()) {
          return process.env[rawKey]!.trim();
        }
        return rawKey;
      }
    }
  } catch {
    // ignore
  }
  return null;
}

function resolveProviderBase(provider: string, explicitUrl?: string, storedUrl?: string): string | null {
  const direct = trimOpt(explicitUrl) ?? trimOpt(storedUrl);
  if (direct) return direct.replace(/\/+$/, "");
  const p = provider.trim().toLowerCase();
  try {
    const modelsPath = path.join(resolvePiHome(), "models.json");
    if (fs.existsSync(modelsPath)) {
      const parsed = JSON.parse(fs.readFileSync(modelsPath, "utf8")) as {
        providers?: Record<string, { baseUrl?: string }>;
      };
      const u = trimOpt(parsed.providers?.[provider]?.baseUrl ?? parsed.providers?.[p]?.baseUrl);
      if (u) return u.replace(/\/+$/, "");
    }
  } catch {
    // ignore
  }
  return BUILTIN_BASE_URLS[p] ?? null;
}

export async function POST(req: Request) {
  try {
    const body = await readJson<{
      action?:
        | "test_search"
        | "test_ocr"
        | "test_vision"
        | "fetch_models"
        | "save_preset"
        | "apply_preset"
        | "delete_preset";
      query?: string;
      target?: "ocr" | "vision";
      provider?: string;
      baseUrl?: string;
      apiKey?: string;
      id?: string;
      name?: string;
      payload?: UpdateToolsPayload;
    }>(req);
    const action = body.action;

    if (action === "save_preset") {
      const name = body.name?.trim();
      if (!name) return ok({ ok: false, error: "请输入方案名称" }, { status: 400 });
      const prev = readStoredConfig();
      const next = body.payload ? mergeToolsConfig(prev, body.payload) : prev;
      writeStoredConfig(next);
      const store = readPresetsFile();
      const now = Date.now();
      const existingIdx = store.presets.findIndex(
        (p) => (body.id && p.id === body.id) || p.name.toLowerCase() === name.toLowerCase(),
      );
      const preset: StoredToolsPreset = {
        id:
          existingIdx >= 0
            ? store.presets[existingIdx]!.id
            : `tpreset_${now.toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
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
      if (!body.id?.trim()) return ok({ ok: false, error: "缺少方案 ID" }, { status: 400 });
      const store = readPresetsFile();
      const target = store.presets.find((p) => p.id === body.id!.trim());
      if (!target) return ok({ ok: false, error: "未找到对应配置方案" }, { status: 404 });
      writeStoredConfig(target.config);
      const savedStore = writePresetsFile({
        activePresetId: target.id,
        presets: store.presets,
      });
      return ok(toClientView(target.config, savedStore));
    }

    if (action === "delete_preset") {
      if (!body.id?.trim()) return ok({ ok: false, error: "缺少方案 ID" }, { status: 400 });
      const store = readPresetsFile();
      const nextPresets = store.presets.filter((p) => p.id !== body.id!.trim());
      const savedStore = writePresetsFile({
        activePresetId: store.activePresetId === body.id!.trim() ? null : store.activePresetId,
        presets: nextPresets,
      });
      return ok(toClientView(readStoredConfig(), savedStore));
    }

    if (action === "fetch_models") {
      const started = Date.now();
      const target = body.target === "ocr" ? "ocr" : "vision";
      const stored = readStoredConfig();
      const provider =
        trimOpt(body.provider) ??
        (target === "ocr"
          ? stored.ocr.provider === "vision_fallback"
            ? stored.vision.provider
            : stored.ocr.provider === "zhipu"
              ? "zai"
              : stored.ocr.provider
          : stored.vision.provider);
      const effectiveProviderForAuth = provider === "zhipu" ? "zai" : provider;
      const baseUrl = resolveProviderBase(
        effectiveProviderForAuth,
        body.baseUrl,
        target === "ocr" ? stored.ocr.baseUrl : stored.vision.baseUrl,
      );
      const apiKey =
        resolveProviderKey(
          effectiveProviderForAuth,
          body.apiKey,
          target === "ocr" ? stored.ocr.apiKey : stored.vision.apiKey,
        ) ??
        (provider === "zhipu" || provider === "zai"
          ? resolveProviderKey("zai-coding-cn", body.apiKey, stored.ocr.apiKey)
          : null);

      if (!baseUrl) {
        return ok({ ok: false, error: `缺少提供商 "${provider}" 的 Base URL` });
      }
      if (!apiKey) {
        return ok({ ok: false, error: `未找到提供商 "${provider}" 的 API Key，请先在输入框或「模型」页配置` });
      }

      const res = await fetch(`${baseUrl}/models`, {
        method: "GET",
        headers: { Authorization: `Bearer ${apiKey}` },
        signal: AbortSignal.timeout(12000),
      });
      if (!res.ok) {
        const txt = await res.text().catch(() => "");
        return ok({
          ok: false,
          elapsedMs: Date.now() - started,
          error: `获取模型列表失败 (HTTP ${res.status}): ${txt.slice(0, 180)}`,
        });
      }

      const raw = (await res.json()) as {
        data?: Array<{
          id?: string;
          capabilities?: { vision?: boolean };
        }>;
      };
      const seen = new Set<string>();
      const list: Array<{ id: string; vision?: boolean; ocr?: boolean }> = [];
      for (const item of raw.data ?? []) {
        const id = trimOpt(item?.id);
        if (!id || seen.has(id)) continue;
        seen.add(id);
        const low = id.toLowerCase();
        const isOcr = low.includes("ocr");
        const isVision =
          item?.capabilities?.vision === true ||
          /(vision|pixtral|large-4|large-3|4o|4\.1|4\.5|4\.6v|4v|vl|qvq|gemini|claude-3|claude-4|sonnet|opus)/i.test(
            low,
          );
        list.push({ id, ...(isVision ? { vision: true } : {}), ...(isOcr ? { ocr: true } : {}) });
      }

      list.sort((a, b) => {
        if (target === "ocr") {
          const sa = a.ocr ? 0 : 1;
          const sb = b.ocr ? 0 : 1;
          if (sa !== sb) return sa - sb;
        } else {
          const sa = a.vision && !a.ocr ? 0 : a.ocr ? 2 : 1;
          const sb = b.vision && !b.ocr ? 0 : b.ocr ? 2 : 1;
          if (sa !== sb) return sa - sb;
        }
        return a.id.localeCompare(b.id);
      });

      return ok({
        ok: true,
        elapsedMs: Date.now() - started,
        provider,
        total: list.length,
        models: list,
      });
    }

    if (action === "test_search") {
      const started = Date.now();
      const res = await fetch(`${DAEMON_URL}/api/search/web`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          query: body.query?.trim() || "TP4056 datasheet 500mA",
          limit: 3,
        }),
        signal: AbortSignal.timeout(15000),
      });
      const data = (await res.json()) as {
        ok?: boolean;
        provider_used?: string;
        results?: unknown[];
        error?: string;
      };
      return ok({
        ok: Boolean(res.ok && data.ok),
        elapsedMs: Date.now() - started,
        providerUsed: data.provider_used,
        count: Array.isArray(data.results) ? data.results.length : 0,
        error: data.error,
      });
    }

    if (action === "test_ocr" || action === "test_vision") {
      const started = Date.now();
      const endpoint = action === "test_ocr" ? "/api/parts/ocr/test" : "/api/vision/test";
      const res = await fetch(`${DAEMON_URL}${endpoint}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
        signal: AbortSignal.timeout(15000),
      });
      const data = (await res.json()) as Record<string, unknown>;
      return ok({
        ...data,
        elapsedMs: Date.now() - started,
      });
    }

    return ok({ ok: false, error: "Unsupported test action" }, { status: 400 });
  } catch (err) {
    return ok(
      { ok: false, error: err instanceof Error ? err.message : String(err) },
      { status: 502 },
    );
  }
}
