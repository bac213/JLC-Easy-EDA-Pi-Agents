import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { NextResponse } from "next/server";

type UsageLoaderFn = (ctx: unknown, refresh?: boolean) => Promise<unknown>;
let cachedLoaderPromise: Promise<UsageLoaderFn> | null = null;

async function resolveCorePath(): Promise<string> {
  const rel = path.join("node_modules", "pi-usage-meters", "extensions", "core.js");
  const candidates = [
    path.join(process.cwd(), rel),
    path.resolve(process.cwd(), "packages", "pinion-ui", rel),
    path.resolve(process.cwd(), "..", rel),
    path.resolve(process.cwd(), "..", "..", rel),
  ];
  for (const candidate of candidates) {
    try {
      await fs.access(candidate);
      return candidate;
    } catch {
      // try next candidate
    }
  }
  throw new Error(
    `pi-usage-meters runtime module not found (searched from ${process.cwd()})`,
  );
}

async function getUsageLoader(): Promise<UsageLoaderFn> {
  if (!cachedLoaderPromise) {
    cachedLoaderPromise = (async () => {
      // Load at runtime so Turbopack does not try to bundle pi-usage-meters'
      // transitive peer dep (@earendil-works/pi-coding-agent -> quickjs-wasi).
      const corePath = await resolveCorePath();
      const dynamicImport = new Function("u", "return import(u)") as (
        u: string,
      ) => Promise<{ createUsageLoader: (opts: unknown) => UsageLoaderFn }>;
      const mod = await dynamicImport(pathToFileURL(corePath).href);
      return mod.createUsageLoader({
        async readCredential(provider: string) {
          const auth = await readJsonSafe<Record<string, Record<string, unknown>>>(
            path.join(resolvePiHome(), "auth.json"),
            {},
          );
          return auth[provider] ?? null;
        },
      });
    })().catch((err) => {
      cachedLoaderPromise = null;
      throw err;
    });
  }
  return cachedLoaderPromise;
}

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const ANSI_RE = /\x1b\[[0-9;]*m/g;

function stripAnsi(text: string): string {
  return text.replace(ANSI_RE, "");
}

function resolvePiHome(): string {
  const explicit =
    process.env.PI_CODING_AGENT_DIR?.trim() || process.env.EDA_PI_HOME?.trim();
  if (explicit) return explicit;
  return path.resolve(process.cwd(), "..", "..", "release", "agent", "pi-home");
}

async function readJsonSafe<T>(filePath: string, fallback: T): Promise<T> {
  try {
    return JSON.parse(await fs.readFile(filePath, "utf-8")) as T;
  } catch {
    return fallback;
  }
}

const DEFAULT_BASE_URLS: Record<string, string> = {
  minimax: "https://api.minimax.io/anthropic",
  "minimax-cn": "https://api.minimaxi.com/anthropic",
  zai: "https://api.z.ai/api/paas/v4",
  "zai-coding-cn": "https://open.bigmodel.cn/api/coding/paas/v4",
  anthropic: "https://api.anthropic.com",
  "kimi-coding": "https://api.kimi.com/coding",
  xai: "https://api.x.ai/v1",
  "openai-codex": "https://chatgpt.com/backend-api",
};

const ALIAS_PROVIDERS: Record<string, string[]> = {
  "minimax-cn": ["minimax-cn", "minimax-cn-coding-plan"],
  minimax: ["minimax", "minimax-coding-plan"],
  "zai-coding-cn": ["zai-coding-cn", "zhipuai-coding-plan"],
  zai: ["zai", "zai-coding-plan"],
  "kimi-coding": ["kimi-coding", "kimi-code-plan-cn", "kimi-code-plan-global"],
};

export async function GET(req: Request) {
  try {
    const loader = await getUsageLoader();
    const url = new URL(req.url);
    const refresh = url.searchParams.get("refresh") === "1";

    const piHome = resolvePiHome();
    const auth = await readJsonSafe<Record<string, Record<string, unknown>>>(
      path.join(piHome, "auth.json"),
      {},
    );
    const modelsDoc = await readJsonSafe<{
      providers?: Record<string, { baseUrl?: string; apiKey?: string }>;
    }>(path.join(piHome, "models.json"), {});

    const resolveKeyFor = (providerId: string): { key: string; source: "OAuth" | "api_key"; baseUrl?: string } | null => {
      const candidates = ALIAS_PROVIDERS[providerId] ?? [providerId];
      for (const cid of candidates) {
        const entry = auth[cid];
        if (entry) {
          if (entry.type === "oauth" && typeof entry.access === "string" && entry.access) {
            return {
              key: entry.access,
              source: "OAuth",
              baseUrl: modelsDoc.providers?.[cid]?.baseUrl ?? DEFAULT_BASE_URLS[providerId],
            };
          }
          if (entry.type === "api_key" && typeof entry.key === "string" && entry.key) {
            return {
              key: entry.key,
              source: "api_key",
              baseUrl: modelsDoc.providers?.[cid]?.baseUrl ?? DEFAULT_BASE_URLS[providerId],
            };
          }
        }
        const modelKey = modelsDoc.providers?.[cid]?.apiKey;
        if (typeof modelKey === "string" && modelKey && !/^[A-Z0-9_]+$/.test(modelKey)) {
          return {
            key: modelKey,
            source: "api_key",
            baseUrl: modelsDoc.providers?.[cid]?.baseUrl ?? DEFAULT_BASE_URLS[providerId],
          };
        }
      }
      return null;
    };

    const ctx = {
      modelRegistry: {
        getProvider(providerId: string) {
          const found = resolveKeyFor(providerId);
          const baseUrl =
            found?.baseUrl ??
            modelsDoc.providers?.[providerId]?.baseUrl ??
            DEFAULT_BASE_URLS[providerId];
          const models = baseUrl ? [{ baseUrl }] : [];
          return {
            baseUrl,
            getModels: () => models,
            getAllModels: () => models,
          };
        },
        async getProviderAuth(providerId: string) {
          const found = resolveKeyFor(providerId);
          if (!found) return null;
          return {
            source: found.source,
            auth: { apiKey: found.key },
          };
        },
      },
    };

    const data = (await loader(ctx, refresh)) as {
      fetchedAt?: string;
      blocks?: Array<{
        name: string;
        status?: string;
        lines?: string[];
        hint?: string;
        detail?: string;
      }>;
    };

    const blocks = (data.blocks ?? []).map((b) => {
      const lines = Array.isArray(b.lines) ? b.lines.map((l) => stripAnsi(l).trim()) : [];
      return {
        name: b.name,
        status: b.status ?? (lines.length > 0 ? "ok" : "nodata"),
        lines,
        hint: b.hint,
        detail: b.detail,
      };
    });

    const googleUltra = auth["google-ai-ultra"];
    if (
      googleUltra &&
      googleUltra.type === "oauth" &&
      !blocks.some((b) => /google/i.test(b.name) && b.status === "ok")
    ) {
      const expiresMs = typeof googleUltra.expires === "number" ? googleUltra.expires : null;
      const tokenNote = expiresMs
        ? `Access Token 刷新点: ${new Date(expiresMs).toLocaleString("zh-CN", { hour12: false })}（自动续签，Google 侧每 7 天需重新 /login）`
        : "已通过 OAuth 授权（Google 侧每 7 天需重新 /login）";
      blocks.unshift({
        name: "Google AI Ultra",
        status: "ok",
        lines: [
          "状态: 已授权 · 共享月度额度（Gemini 4 Hydrogen / Neon / Carbon / 3.5 Flash-Lite）",
          tokenNote,
        ],
        hint: "Google 官方未开放剩余额度百分比查询接口，额满时 Pi 会自动提示重置时间。",
        detail: undefined,
      });
    }

    return NextResponse.json({
      ok: true,
      fetchedAt: data.fetchedAt ?? new Date().toISOString(),
      blocks,
    });
  } catch (err) {
    return NextResponse.json(
      { ok: false, error: err instanceof Error ? err.message : String(err) },
      { status: 500 },
    );
  }
}
