import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { NextResponse } from "next/server";
import { buildPiCommand, cleanPiEnv } from "@/lib/pi/env";
import {
  buildCustomPiModelEntry,
  repairModelsJsonFileSync,
  type ModelsDevProviderLike,
} from "@/lib/pi/modelsConfig";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const PROVIDER_ENV_VARS: Record<string, string> = {
  "amazon-bedrock": "AWS_BEARER_TOKEN_BEDROCK",
  "ant-ling": "ANT_LING_API_KEY",
  anthropic: "ANTHROPIC_API_KEY",
  azure: "AZURE_OPENAI_API_KEY",
  baseten: "BASETEN_API_KEY",
  cerebras: "CEREBRAS_API_KEY",
  deepseek: "DEEPSEEK_API_KEY",
  fireworks: "FIREWORKS_API_KEY",
  "github-copilot": "COPILOT_GITHUB_TOKEN",
  google: "GEMINI_API_KEY",
  "google-vertex": "GOOGLE_CLOUD_API_KEY",
  groq: "GROQ_API_KEY",
  huggingface: "HF_TOKEN",
  "kimi-coding": "KIMI_API_KEY",
  meta: "META_API_KEY",
  minimax: "MINIMAX_API_KEY",
  "minimax-cn": "MINIMAX_CN_API_KEY",
  mistral: "MISTRAL_API_KEY",
  moonshot: "MOONSHOT_API_KEY",
  nvidia: "NVIDIA_API_KEY",
  openai: "OPENAI_API_KEY",
  "openai-codex": "OPENAI_API_KEY",
  opencode: "OPENCODE_API_KEY",
  "opencode-go": "OPENCODE_API_KEY",
  openrouter: "OPENROUTER_API_KEY",
  "qwen-token-plan": "QWEN_TOKEN_PLAN_TEAM_API_KEY",
  "qwen-token-plan-cn": "QWEN_TOKEN_PLAN_TEAM_CN_API_KEY",
  "qwen-token-plan-individual": "QWEN_TOKEN_PLAN_INDIVIDUAL_API_KEY",
  "qwen-token-plan-individual-cn": "QWEN_TOKEN_PLAN_INDIVIDUAL_CN_API_KEY",
  radius: "RADIUS_API_KEY",
  together: "TOGETHER_API_KEY",
  "vercel-ai-gateway": "AI_GATEWAY_API_KEY",
  xai: "XAI_API_KEY",
  xiaomi: "XIAOMI_API_KEY",
  "xiaomi-token-plan-ams": "XIAOMI_TOKEN_PLAN_AMS_API_KEY",
  "xiaomi-token-plan-cn": "XIAOMI_TOKEN_PLAN_CN_API_KEY",
  "xiaomi-token-plan-sgp": "XIAOMI_TOKEN_PLAN_SGP_API_KEY",
  zai: "ZAI_API_KEY",
  "zai-coding-cn": "ZAI_CODING_CN_API_KEY",
};

function resolvePiHome(): string {
  const explicit =
    process.env.PI_CODING_AGENT_DIR?.trim() || process.env.EDA_PI_HOME?.trim();
  if (explicit) return explicit;
  return path.resolve(process.cwd(), "..", "..", "release", "agent", "pi-home");
}

function maskKey(raw: string): string {
  if (!raw) return "";
  if (raw.length <= 8) return "••••••••";
  return `${raw.slice(0, 4)}••••${raw.slice(-4)}`;
}

async function readJsonSafe<T>(filePath: string, fallback: T): Promise<T> {
  try {
    const text = await fs.readFile(filePath, "utf-8");
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}

export async function GET() {
  const piHome = resolvePiHome();
  repairModelsJsonFileSync(piHome);
  const authPath = path.join(piHome, "auth.json");
  const modelsPath = path.join(piHome, "models.json");

  const auth = await readJsonSafe<Record<string, Record<string, unknown>>>(authPath, {});
  const modelsDoc = await readJsonSafe<{
    providers?: Record<
      string,
      {
        baseUrl?: string;
        api?: string;
        apiKey?: string;
        models?: Array<{ id: string }>;
      }
    >;
  }>(modelsPath, {});

  const credentials = Object.entries(auth).map(([provider, entry]) => ({
    provider,
    type: typeof entry?.type === "string" ? entry.type : "unknown",
    maskedKey: typeof entry?.key === "string" ? maskKey(entry.key) : null,
    baseUrl: modelsDoc.providers?.[provider]?.baseUrl ?? "",
  }));

  const customProviders = Object.entries(modelsDoc.providers ?? {})
    .filter(([, cfg]) => Array.isArray(cfg.models) && cfg.models.length > 0)
    .map(([id, cfg]) => ({
      id,
      baseUrl: cfg.baseUrl ?? "",
      api: cfg.api ?? "openai-completions",
      hasApiKey: Boolean(cfg.apiKey),
      models: (cfg.models ?? []).map((m) => m.id),
    }));

  const envPresent: Record<string, boolean> = {};
  for (const [provider, envKey] of Object.entries(PROVIDER_ENV_VARS)) {
    envPresent[provider] = Boolean(process.env[envKey]?.trim());
  }

  return NextResponse.json({
    ok: true,
    piHome,
    credentials,
    customProviders,
    envPresent,
  });
}

export async function POST(req: Request) {
  const piHome = resolvePiHome();
  await fs.mkdir(piHome, { recursive: true });
  const authPath = path.join(piHome, "auth.json");
  const modelsPath = path.join(piHome, "models.json");

  const body = (await req.json()) as {
    action:
      | "save_api_key"
      | "remove_credential"
      | "save_custom_provider"
      | "remove_custom_provider"
      | "launch_oauth_terminal"
      | "open_config_dir";
    provider?: string;
    apiKey?: string;
    baseUrl?: string;
    api?: string;
    models?: string[];
  };

  if (body.action === "open_config_dir") {
    if (process.platform === "win32") {
      spawn("explorer.exe", [piHome], { detached: true, stdio: "ignore" }).unref();
    } else if (process.platform === "darwin") {
      spawn("open", [piHome], { detached: true, stdio: "ignore" }).unref();
    } else {
      spawn("xdg-open", [piHome], { detached: true, stdio: "ignore" }).unref();
    }
    return NextResponse.json({ ok: true });
  }

  if (body.action === "save_api_key") {
    const provider = body.provider?.trim();
    const key = body.apiKey?.trim();
    const baseUrl = body.baseUrl?.trim();
    if (!provider) {
      return NextResponse.json({ ok: false, error: "Provider is required" }, { status: 400 });
    }
    if (key) {
      const auth = await readJsonSafe<Record<string, unknown>>(authPath, {});
      auth[provider] = { type: "api_key", key };
      await fs.writeFile(authPath, JSON.stringify(auth, null, 2), "utf-8");
    }
    if (baseUrl !== undefined) {
      const modelsDoc = await readJsonSafe<{
        $schema?: string;
        providers?: Record<string, Record<string, unknown>>;
      }>(modelsPath, {
        $schema: "https://pi.dev/schemas/models.schema.json",
        providers: {},
      });
      modelsDoc.providers ??= {};
      if (baseUrl) {
        modelsDoc.providers[provider] = {
          ...(modelsDoc.providers[provider] ?? {}),
          baseUrl,
        };
      } else if (
        modelsDoc.providers[provider] &&
        !Array.isArray(modelsDoc.providers[provider].models)
      ) {
        delete modelsDoc.providers[provider];
      }
      await fs.writeFile(modelsPath, JSON.stringify(modelsDoc, null, 2), "utf-8");
    }
    return NextResponse.json({ ok: true });
  }

  if (body.action === "remove_credential") {
    const provider = body.provider?.trim();
    if (!provider) {
      return NextResponse.json({ ok: false, error: "Provider is required" }, { status: 400 });
    }
    const auth = await readJsonSafe<Record<string, unknown>>(authPath, {});
    delete auth[provider];
    await fs.writeFile(authPath, JSON.stringify(auth, null, 2), "utf-8");
    return NextResponse.json({ ok: true });
  }

  if (body.action === "save_custom_provider") {
    const id = body.provider?.trim();
    const baseUrl = body.baseUrl?.trim();
    const models = (body.models ?? []).map((m) => m.trim()).filter(Boolean);
    if (!id || !baseUrl || models.length === 0) {
      return NextResponse.json(
        { ok: false, error: "Provider ID, Base URL, and at least one Model ID are required" },
        { status: 400 },
      );
    }
    const modelsDoc = await readJsonSafe<{
      $schema?: string;
      providers?: Record<string, unknown>;
    }>(modelsPath, {
      $schema: "https://pi.dev/schemas/models.schema.json",
      providers: {},
    });
    modelsDoc.$schema ??= "https://pi.dev/schemas/models.schema.json";
    modelsDoc.providers ??= {};
    const api = body.api?.trim() || "openai-completions";
    const catalog = await readJsonSafe<Record<string, ModelsDevProviderLike> | null>(
      path.join(piHome, "models-dev-cache.json"),
      null,
    );
    modelsDoc.providers[id] = {
      baseUrl,
      api,
      apiKey: body.apiKey?.trim() || "dummy",
      models: models.map((m) =>
        buildCustomPiModelEntry({
          providerId: id,
          api,
          baseUrl,
          modelId: m,
          catalog,
        }),
      ),
    };
    await fs.writeFile(modelsPath, JSON.stringify(modelsDoc, null, 2), "utf-8");
    return NextResponse.json({ ok: true });
  }

  if (body.action === "remove_custom_provider") {
    const id = body.provider?.trim();
    if (!id) {
      return NextResponse.json({ ok: false, error: "Provider ID is required" }, { status: 400 });
    }
    const modelsDoc = await readJsonSafe<{
      $schema?: string;
      providers?: Record<string, unknown>;
    }>(modelsPath, { providers: {} });
    if (modelsDoc.providers) {
      delete modelsDoc.providers[id];
    }
    await fs.writeFile(modelsPath, JSON.stringify(modelsDoc, null, 2), "utf-8");
    const auth = await readJsonSafe<Record<string, unknown>>(authPath, {});
    if (id in auth) {
      delete auth[id];
      await fs.writeFile(authPath, JSON.stringify(auth, null, 2), "utf-8");
    }
    return NextResponse.json({ ok: true });
  }

  if (body.action === "launch_oauth_terminal") {
    const [nodeOrBin, ...rest] = buildPiCommand([]);
    const env = { ...cleanPiEnv(), PI_CODING_AGENT_DIR: piHome };
    if (process.platform === "win32") {
      const norm = (p: string) => p.replace(/\//g, "\\");
      const batPath = path.join(piHome, "_oauth-login.cmd");
      const batContent = [
        "@echo off",
        "chcp 65001 >nul",
        `set "PI_CODING_AGENT_DIR=${norm(piHome)}"`,
        "echo 请在下方 Pi 交互界面输入 /login 并选择要登录的订阅账号（完成后关闭此窗口即可）",
        `"${norm(nodeOrBin)}" ${rest.map((a) => `"${norm(a)}"`).join(" ")}`,
      ].join("\r\n");
      await fs.writeFile(batPath, batContent, "utf-8");
      spawn("cmd.exe", ["/c", "start", "Pi OAuth Login", "cmd.exe", "/k", batPath], {
        detached: true,
        stdio: "ignore",
        env,
      }).unref();
    }
    return NextResponse.json({ ok: true });
  }

  return NextResponse.json({ ok: false, error: "Unknown action" }, { status: 400 });
}
