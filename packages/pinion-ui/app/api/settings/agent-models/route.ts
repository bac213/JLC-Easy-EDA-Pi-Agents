import fs from "node:fs";
import path from "node:path";
import { control } from "@/lib/control";
import { getDb } from "@/lib/db";
import { mapControlError, ok, readJson } from "@/lib/api";
import {
  AGENT_ADVISOR_CONFIG_FILENAME,
  AGENT_COT_CONFIG_FILENAME,
  AGENT_HARNESS_CONFIG_FILENAME,
  DEFAULT_AGENT_HARNESS_CONFIG,
  DEFAULT_COT_INJECTION_BY_ROLE,
  DEFAULT_ROLE_ADVISOR_CONFIG,
  applyAgentRoleModelPreset,
  clearCotPrefillCache,
  deleteAgentRoleModelPreset,
  readAdvisorGlobalEnabled,
  readAgentHarnessConfig,
  readAgentRoleModelPresetsStore,
  readAgentRoleModels,
  readCotCircuitBreakerEnabled,
  readCotPrefillCache,
  saveAgentRoleModelPreset,
  syncAgentAdvisorConfigFile,
  syncAgentCotConfigFile,
  syncAgentHarnessConfigFile,
  writeAdvisorGlobalEnabled,
  writeAgentHarnessConfig,
  writeAgentRoleModelPresetsStore,
  writeAgentRoleModels,
  writeCotCircuitBreakerEnabled,
  type AgentHarnessConfig,
  type AgentRoleModelsMap,
} from "@/lib/control/agentRoleModels";
import { enrichModelWithCapabilities } from "@/lib/control/modelCapabilities";
import { repairModelsJsonFileSync } from "@/lib/pi/modelsConfig";
import type { PiModel } from "@/lib/control/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

interface AvailableModelOption extends PiModel {
  provider: string;
  id: string;
  name: string;
  reasoning?: boolean;
  input?: string[];
  supportsVision?: boolean;
  supportsPdf?: boolean;
  thinkingLevels?: string[];
  contextWindow?: number;
}

function resolvePiHome(): string {
  const configured = process.env.PI_CODING_AGENT_DIR?.trim();
  if (configured) return configured;
  return path.resolve(process.cwd(), "..", "..", "release", "agent", "pi-home");
}

function readCustomModelsFromFile(): AvailableModelOption[] {
  try {
    const piHome = resolvePiHome();
    repairModelsJsonFileSync(piHome);
    const modelsPath = path.join(piHome, "models.json");
    if (!fs.existsSync(modelsPath)) return [];
    const parsed = JSON.parse(fs.readFileSync(modelsPath, "utf8")) as {
      providers?: Record<
        string,
        {
          models?: Array<
            | string
            | {
                id?: string;
                name?: string;
                reasoning?: boolean;
                input?: string[];
                contextWindow?: number;
                maxTokens?: number;
              }
          >;
        }
      >;
    };
    const out: AvailableModelOption[] = [];
    for (const [provider, cfg] of Object.entries(parsed.providers ?? {})) {
      for (const m of cfg.models ?? []) {
        if (typeof m === "string" && m.trim()) {
          out.push(enrichModelWithCapabilities({ provider, id: m.trim(), name: m.trim() }));
        } else if (m && typeof m === "object" && typeof m.id === "string" && m.id.trim()) {
          out.push(
            enrichModelWithCapabilities({
              provider,
              id: m.id.trim(),
              name: (typeof m.name === "string" && m.name.trim()) || m.id.trim(),
              ...(typeof m.reasoning === "boolean" ? { reasoning: m.reasoning } : {}),
              ...(Array.isArray(m.input) ? { input: m.input } : {}),
              ...(typeof m.contextWindow === "number" ? { contextWindow: m.contextWindow } : {}),
              ...(typeof m.maxTokens === "number" ? { maxTokens: m.maxTokens } : {}),
            }),
          );
        }
      }
    }
    return out;
  } catch {
    return [];
  }
}

export async function GET() {
  try {
    const db = await getDb();
    const roleModels = readAgentRoleModels(db);
    const presetsStore = readAgentRoleModelPresetsStore(db);
    const cotCircuitBreakerEnabled = readCotCircuitBreakerEnabled(db);
    const advisorGlobalEnabled = readAdvisorGlobalEnabled(db);
    const harnessConfig = readAgentHarnessConfig(db);
    const piHome = resolvePiHome();
    if (!fs.existsSync(/*turbopackIgnore: true*/ path.join(/*turbopackIgnore: true*/ piHome, AGENT_COT_CONFIG_FILENAME))) {
      try {
        syncAgentCotConfigFile(db, piHome);
      } catch {
        // Best-effort lazy sync on GET
      }
    }
    if (!fs.existsSync(/*turbopackIgnore: true*/ path.join(/*turbopackIgnore: true*/ piHome, AGENT_ADVISOR_CONFIG_FILENAME))) {
      try {
        syncAgentAdvisorConfigFile(db, piHome);
      } catch {
        // Best-effort lazy sync on GET
      }
    }
    if (!fs.existsSync(/*turbopackIgnore: true*/ path.join(/*turbopackIgnore: true*/ piHome, AGENT_HARNESS_CONFIG_FILENAME))) {
      try {
        syncAgentHarnessConfigFile(db, piHome);
      } catch {
        // Best-effort lazy sync on GET
      }
    }
    const prefillCache = Object.values(readCotPrefillCache(piHome).entries);

    const seen = new Set<string>();
    const availableModels: AvailableModelOption[] = [];
    const pushModel = (m: AvailableModelOption) => {
      const key = `${m.provider}::${m.id}`;
      if (!m.id || seen.has(key)) return;
      seen.add(key);
      availableModels.push(m);
    };

    // Fast path: custom / coding-plan models from pi-home/models.json
    for (const m of readCustomModelsFromFile()) {
      pushModel(m);
    }

    // Best-effort global models from Pi metadata process (capped at 4s so Settings never stalls)
    try {
      const listing = await Promise.race([
        control.health.listGlobalModels(),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 4000)),
      ]);
      if (listing && Array.isArray(listing.models)) {
        for (const raw of listing.models) {
          if (!raw || typeof raw !== "object") continue;
          const m = raw as Record<string, unknown>;
          const provider = typeof m.provider === "string" ? m.provider.trim() : "";
          const id = typeof m.id === "string" ? m.id.trim() : "";
          if (!id) continue;
          pushModel(
            enrichModelWithCapabilities({
              provider,
              id,
              name: (typeof m.name === "string" && m.name.trim()) || id,
              ...(typeof m.reasoning === "boolean" ? { reasoning: m.reasoning } : {}),
              ...(Array.isArray(m.input)
                ? { input: m.input.filter((x): x is string => typeof x === "string") }
                : {}),
              ...(typeof m.contextWindow === "number" ? { contextWindow: m.contextWindow } : {}),
              ...(typeof m.maxTokens === "number" ? { maxTokens: m.maxTokens } : {}),
            }),
          );
        }
      }
    } catch {
      // Keep models.json entries if Pi metadata process isn't ready
    }

    return ok({
      roleModels,
      availableModels,
      presets: presetsStore.presets,
      activePresetId: presetsStore.activePresetId,
      cotCircuitBreakerEnabled,
      defaultCotByRole: DEFAULT_COT_INJECTION_BY_ROLE,
      prefillCache,
      advisorGlobalEnabled,
      harnessConfig,
      defaultHarnessConfig: DEFAULT_AGENT_HARNESS_CONFIG,
      defaultRoleAdvisor: DEFAULT_ROLE_ADVISOR_CONFIG,
    });
  } catch (err) {
    return mapControlError(err);
  }
}

export async function PUT(req: Request) {
  try {
    const body = await readJson<{
      roleModels?: AgentRoleModelsMap;
      activePresetId?: string | null;
      cotCircuitBreakerEnabled?: boolean;
      advisorGlobalEnabled?: boolean;
      harnessConfig?: Partial<AgentHarnessConfig>;
    }>(req);
    const db = await getDb();
    let saved: AgentRoleModelsMap;
    if (body.roleModels !== undefined) {
      saved = writeAgentRoleModels(db, body.roleModels);
    } else if (
      typeof body.cotCircuitBreakerEnabled === "boolean" ||
      typeof body.advisorGlobalEnabled === "boolean" ||
      body.harnessConfig !== undefined
    ) {
      saved = readAgentRoleModels(db);
    } else {
      saved = writeAgentRoleModels(db, body);
    }
    const cotCircuitBreakerEnabled =
      typeof body.cotCircuitBreakerEnabled === "boolean"
        ? writeCotCircuitBreakerEnabled(db, body.cotCircuitBreakerEnabled)
        : readCotCircuitBreakerEnabled(db);
    const advisorGlobalEnabled =
      typeof body.advisorGlobalEnabled === "boolean"
        ? writeAdvisorGlobalEnabled(db, body.advisorGlobalEnabled)
        : readAdvisorGlobalEnabled(db);
    const harnessConfig =
      body.harnessConfig !== undefined && body.harnessConfig !== null && typeof body.harnessConfig === "object"
        ? writeAgentHarnessConfig(db, {
            ...readAgentHarnessConfig(db),
            ...body.harnessConfig,
          })
        : readAgentHarnessConfig(db);

    let presetsStore = readAgentRoleModelPresetsStore(db);
    // If an active preset is currently selected and user clicks Save, keep that preset in sync too
    if (body.activePresetId && body.roleModels !== undefined) {
      const target = presetsStore.presets.find((p) => p.id === body.activePresetId);
      if (target) {
        presetsStore = writeAgentRoleModelPresetsStore(db, {
          activePresetId: target.id,
          presets: presetsStore.presets.map((p) =>
            p.id === target.id ? { ...p, roleModels: saved, updatedAt: Date.now() } : p,
          ),
        });
      }
    }
    const piHome = resolvePiHome();
    syncAgentCotConfigFile(db, piHome);
    syncAgentAdvisorConfigFile(db, piHome);
    syncAgentHarnessConfigFile(db, piHome);
    return ok({
      roleModels: saved,
      cotCircuitBreakerEnabled,
      advisorGlobalEnabled,
      harnessConfig,
      presets: presetsStore.presets,
      activePresetId: presetsStore.activePresetId,
    });
  } catch (err) {
    return mapControlError(err);
  }
}

export async function POST(req: Request) {
  try {
    const body = await readJson<{
      action?: "save_preset" | "apply_preset" | "delete_preset" | "clear_prefill_cache";
      id?: string;
      name?: string;
      roleModels?: AgentRoleModelsMap;
      cotCircuitBreakerEnabled?: boolean;
      advisorGlobalEnabled?: boolean;
      harnessConfig?: Partial<AgentHarnessConfig>;
      provider?: string;
      modelId?: string;
    }>(req);
    const db = await getDb();

    if (body.action === "save_preset") {
      const name = body.name?.trim();
      if (!name) return ok({ ok: false, error: "请输入方案名称" }, { status: 400 });
      if (typeof body.cotCircuitBreakerEnabled === "boolean") {
        writeCotCircuitBreakerEnabled(db, body.cotCircuitBreakerEnabled);
      }
      if (typeof body.advisorGlobalEnabled === "boolean") {
        writeAdvisorGlobalEnabled(db, body.advisorGlobalEnabled);
      }
      if (body.harnessConfig && typeof body.harnessConfig === "object") {
        writeAgentHarnessConfig(db, {
          ...readAgentHarnessConfig(db),
          ...body.harnessConfig,
        });
      }
      const res = saveAgentRoleModelPreset(db, {
        id: body.id,
        name,
        roleModels: body.roleModels ?? readAgentRoleModels(db),
      });
      const piHome = resolvePiHome();
      syncAgentCotConfigFile(db, piHome);
      syncAgentAdvisorConfigFile(db, piHome);
      syncAgentHarnessConfigFile(db, piHome);
      return ok({
        roleModels: res.roleModels,
        cotCircuitBreakerEnabled: readCotCircuitBreakerEnabled(db),
        advisorGlobalEnabled: readAdvisorGlobalEnabled(db),
        harnessConfig: readAgentHarnessConfig(db),
        presets: res.store.presets,
        activePresetId: res.store.activePresetId,
        preset: res.preset,
      });
    }

    if (body.action === "apply_preset") {
      if (!body.id?.trim()) return ok({ ok: false, error: "缺少方案 ID" }, { status: 400 });
      const res = applyAgentRoleModelPreset(db, body.id.trim());
      if (!res) return ok({ ok: false, error: "未找到对应配置方案" }, { status: 404 });
      const piHome = resolvePiHome();
      syncAgentCotConfigFile(db, piHome);
      syncAgentAdvisorConfigFile(db, piHome);
      syncAgentHarnessConfigFile(db, piHome);
      return ok({
        roleModels: res.roleModels,
        cotCircuitBreakerEnabled: readCotCircuitBreakerEnabled(db),
        advisorGlobalEnabled: readAdvisorGlobalEnabled(db),
        harnessConfig: readAgentHarnessConfig(db),
        presets: res.store.presets,
        activePresetId: res.store.activePresetId,
        preset: res.preset,
      });
    }

    if (body.action === "delete_preset") {
      if (!body.id?.trim()) return ok({ ok: false, error: "缺少方案 ID" }, { status: 400 });
      const store = deleteAgentRoleModelPreset(db, body.id.trim());
      return ok({
        presets: store.presets,
        activePresetId: store.activePresetId,
      });
    }

    if (body.action === "clear_prefill_cache") {
      const nextCache = clearCotPrefillCache(resolvePiHome(), {
        provider: body.provider,
        modelId: body.modelId,
      });
      return ok({
        prefillCache: Object.values(nextCache.entries),
      });
    }

    return ok({ ok: false, error: "Unsupported action" }, { status: 400 });
  } catch (err) {
    return mapControlError(err);
  }
}
