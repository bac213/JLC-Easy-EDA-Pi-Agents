import fs from "node:fs/promises";
import path from "node:path";
import pkg from "../../../../package.json";
import { NextResponse } from "next/server";
import {
  buildPiModelEntryFromCatalog,
  isCatalogChatModel,
  isMultiProtocolBuiltinProvider,
  isPiBuiltinProvider,
  type ModelsDevModelLike,
  type PiModelJsonEntry,
  type PiModelsJsonDoc,
} from "@/lib/pi/modelsConfig";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MODELS_DEV_URL = "https://models.dev/api.json";
const CACHE_TTL_MS = 12 * 60 * 60 * 1000;

interface ModelsDevModel extends ModelsDevModelLike {
  id: string;
}

interface ModelsDevProvider {
  id: string;
  name?: string;
  npm?: string;
  api?: string;
  env?: string[];
  models?: Record<string, ModelsDevModel>;
}

function resolvePiHome(): string {
  const explicit =
    process.env.PI_CODING_AGENT_DIR?.trim() || process.env.EDA_PI_HOME?.trim();
  if (explicit) return explicit;
  return path.resolve(process.cwd(), "..", "..", "release", "agent", "pi-home");
}

type MappedPiApi =
  | "anthropic-messages"
  | "openai-completions"
  | "google-generative-ai"
  | "google-vertex";

function mapPiApiProtocol(npmPkg?: string): MappedPiApi {
  if (npmPkg && /anthropic/i.test(npmPkg)) return "anthropic-messages";
  if (npmPkg && /google-vertex/i.test(npmPkg)) return "google-vertex";
  if (npmPkg && /@ai-sdk\/google\b/i.test(npmPkg)) return "google-generative-ai";
  return "openai-completions";
}

function normalizeBaseUrl(rawUrl: string, piApi: MappedPiApi): string {
  const trimmed = rawUrl.trim().replace(/\/+$/, "");
  if (piApi === "anthropic-messages" && trimmed.endsWith("/v1")) {
    return trimmed.slice(0, -3);
  }
  return trimmed;
}

async function loadModelsDevCatalog(forceRefresh = false): Promise<{
  catalog: Record<string, ModelsDevProvider>;
  updatedAt: string;
  fromCache: boolean;
}> {
  const piHome = resolvePiHome();
  const cachePath = path.join(piHome, "models-dev-cache.json");

  if (!forceRefresh) {
    try {
      const stat = await fs.stat(cachePath);
      if (Date.now() - stat.mtimeMs < CACHE_TTL_MS) {
        const text = await fs.readFile(cachePath, "utf-8");
        const parsed = JSON.parse(text) as Record<string, ModelsDevProvider>;
        return {
          catalog: parsed,
          updatedAt: stat.mtime.toISOString(),
          fromCache: true,
        };
      }
    } catch {
      // cache miss
    }
  }

  const res = await fetch(MODELS_DEV_URL, {
    signal: AbortSignal.timeout(15000),
    headers: { "User-Agent": `eda-pi-agent/${typeof pkg.version === "string" ? pkg.version : "0.0.0"}` },
  });
  if (!res.ok) {
    throw new Error(`models.dev 返回 HTTP ${res.status}`);
  }
  const catalog = (await res.json()) as Record<string, ModelsDevProvider>;
  await fs.mkdir(piHome, { recursive: true });
  await fs.writeFile(cachePath, JSON.stringify(catalog), "utf-8");
  return {
    catalog,
    updatedAt: new Date().toISOString(),
    fromCache: false,
  };
}

export async function GET(req: Request) {
  try {
    const url = new URL(req.url);
    const refresh = url.searchParams.get("refresh") === "1";
    const { catalog, updatedAt, fromCache } = await loadModelsDevCatalog(refresh);

    const providers = Object.values(catalog)
      .filter((p) => p && typeof p.id === "string" && p.api)
      .map((p) => {
        const piApi = mapPiApiProtocol(p.npm);
        const allModels = Object.values(p.models ?? {});
        const chatModels = allModels.filter((m) => m.status !== "deprecated" && isCatalogChatModel(m));
        const modelsList = chatModels.length > 0 ? chatModels : allModels;
        return {
          id: p.id,
          name: p.name || p.id,
          api: normalizeBaseUrl(p.api || "", piApi),
          piApi,
          env: Array.isArray(p.env) ? p.env : [],
          modelCount: modelsList.length,
          sampleModels: modelsList.slice(0, 6).map((m) => m.id),
        };
      })
      .sort((a, b) => {
        const score = (id: string) => {
          if (/coding-plan|code-plan|token-plan/i.test(id)) return 0;
          if (/minimax|zhipu|zai|alibaba|qwen|deepseek|kimi|moonshot|volcengine/i.test(id)) return 1;
          return 2;
        };
        const sa = score(a.id);
        const sb = score(b.id);
        if (sa !== sb) return sa - sb;
        return a.id.localeCompare(b.id);
      });

    return NextResponse.json({
      ok: true,
      total: providers.length,
      updatedAt,
      fromCache,
      providers,
    });
  } catch (err) {
    return NextResponse.json(
      { ok: false, error: err instanceof Error ? err.message : String(err) },
      { status: 500 },
    );
  }
}

export async function POST(req: Request) {
  try {
    const body = (await req.json()) as {
      providerId?: string;
      apiKey?: string;
      baseUrl?: string;
    };
    const providerId = body.providerId?.trim();
    if (!providerId) {
      return NextResponse.json({ ok: false, error: "缺少 providerId" }, { status: 400 });
    }

    const { catalog } = await loadModelsDevCatalog(false);
    const entry = catalog[providerId];
    if (!entry) {
      return NextResponse.json(
        { ok: false, error: `models.dev 目录中未找到提供商: ${providerId}` },
        { status: 404 },
      );
    }

    const piApi = mapPiApiProtocol(entry.npm);
    const baseUrl = normalizeBaseUrl(body.baseUrl?.trim() || entry.api || "", piApi);
    if (!baseUrl) {
      return NextResponse.json({ ok: false, error: `提供商 ${providerId} 缺少 API Base URL` }, { status: 400 });
    }

    const piHome = resolvePiHome();
    await fs.mkdir(piHome, { recursive: true });
    const modelsPath = path.join(piHome, "models.json");
    const authPath = path.join(piHome, "auth.json");

    let modelsDoc: PiModelsJsonDoc = { providers: {} };
    try {
      modelsDoc = JSON.parse(await fs.readFile(modelsPath, "utf-8")) as PiModelsJsonDoc;
    } catch {
      modelsDoc = { providers: {} };
    }
    if (!modelsDoc.providers) modelsDoc.providers = {};

    const rawModels = Object.values(entry.models ?? {});
    const activeChatModels = rawModels.filter(
      (m) => m.status !== "deprecated" && isCatalogChatModel(m),
    );
    const activeModels = rawModels.filter((m) => m.status !== "deprecated");
    const chosenModels =
      activeChatModels.length > 0
        ? activeChatModels
        : activeModels.length > 0
          ? activeModels
          : rawModels;
    const apiKey = body.apiKey?.trim() || "";
    const envVar = Array.isArray(entry.env) && entry.env[0] ? entry.env[0] : undefined;

    if (isPiBuiltinProvider(providerId)) {
      // Built-in Pi providers (e.g. opencode-go, minimax-cn, deepseek, anthropic) already carry
      // authoritative per-model APIs, compat flags (forceAdaptiveThinking / thinkingFormat) and
      // thinkingLevelMap. Never clobber them with a flat models.dev dump!
      const defaultBaseUrl = normalizeBaseUrl(entry.api || "", piApi);
      const explicitBaseUrl = body.baseUrl?.trim() ? normalizeBaseUrl(body.baseUrl, piApi) : "";
      const hasCustomBaseUrl =
        Boolean(explicitBaseUrl) &&
        explicitBaseUrl.toLowerCase() !== defaultBaseUrl.toLowerCase() &&
        !isMultiProtocolBuiltinProvider(providerId);

      const prev = modelsDoc.providers[providerId];
      if (hasCustomBaseUrl) {
        modelsDoc.providers[providerId] = {
          ...(prev && typeof prev === "object" ? { headers: prev.headers } : {}),
          baseUrl: explicitBaseUrl,
        };
      } else if (prev && Array.isArray(prev.models)) {
        // Clean up any prior flat dump that was clobbering the built-in catalog
        delete modelsDoc.providers[providerId];
      }
      modelsDoc.$schema ??= "https://pi.dev/schemas/models.schema.json";
      await fs.writeFile(modelsPath, JSON.stringify(modelsDoc, null, 2), "utf-8");
    } else {
      const existingById = new Map<string, PiModelJsonEntry>();
      for (const em of modelsDoc.providers[providerId]?.models ?? []) {
        if (em && typeof em.id === "string") existingById.set(em.id, em);
      }
      const piModels = chosenModels.map((m) =>
        buildPiModelEntryFromCatalog({
          providerId,
          api: piApi,
          baseUrl,
          model: m,
          existing: existingById.get(m.id),
        }),
      );

      modelsDoc.$schema ??= "https://pi.dev/schemas/models.schema.json";
      modelsDoc.providers[providerId] = {
        baseUrl,
        api: piApi,
        ...(apiKey ? { apiKey } : envVar ? { apiKey: envVar } : {}),
        models: piModels,
      };
      await fs.writeFile(modelsPath, JSON.stringify(modelsDoc, null, 2), "utf-8");
    }

    if (apiKey) {
      let authDoc: Record<string, Record<string, unknown>> = {};
      try {
        authDoc = JSON.parse(await fs.readFile(authPath, "utf-8"));
      } catch {
        authDoc = {};
      }
      authDoc[providerId] = { type: "api_key", key: apiKey };
      await fs.writeFile(authPath, JSON.stringify(authDoc, null, 2), "utf-8");
    }

    return NextResponse.json({
      ok: true,
      providerId,
      baseUrl,
      piApi,
      builtinPreserved: isPiBuiltinProvider(providerId),
      modelCount: chosenModels.length,
    });
  } catch (err) {
    return NextResponse.json(
      { ok: false, error: err instanceof Error ? err.message : String(err) },
      { status: 500 },
    );
  }
}
