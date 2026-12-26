import fs from "node:fs";
import path from "node:path";
import { control } from "@/lib/control";
import { getDb } from "@/lib/db";
import { mapControlError, ok, readJson } from "@/lib/api";
import {
  applyAgentRoleModelPreset,
  deleteAgentRoleModelPreset,
  readAgentRoleModelPresetsStore,
  readAgentRoleModels,
  saveAgentRoleModelPreset,
  writeAgentRoleModelPresetsStore,
  writeAgentRoleModels,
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
    });
  } catch (err) {
    return mapControlError(err);
  }
}

export async function PUT(req: Request) {
  try {
    const body = await readJson<{ roleModels?: AgentRoleModelsMap; activePresetId?: string | null }>(req);
    const db = await getDb();
    const saved = writeAgentRoleModels(db, body.roleModels ?? body);
    let presetsStore = readAgentRoleModelPresetsStore(db);
    // If an active preset is currently selected and user clicks Save, keep that preset in sync too
    if (body.activePresetId) {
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
    return ok({
      roleModels: saved,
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
      action?: "save_preset" | "apply_preset" | "delete_preset";
      id?: string;
      name?: string;
      roleModels?: AgentRoleModelsMap;
    }>(req);
    const db = await getDb();

    if (body.action === "save_preset") {
      const name = body.name?.trim();
      if (!name) return ok({ ok: false, error: "请输入方案名称" }, { status: 400 });
      const res = saveAgentRoleModelPreset(db, {
        id: body.id,
        name,
        roleModels: body.roleModels ?? readAgentRoleModels(db),
      });
      return ok({
        roleModels: res.roleModels,
        presets: res.store.presets,
        activePresetId: res.store.activePresetId,
        preset: res.preset,
      });
    }

    if (body.action === "apply_preset") {
      if (!body.id?.trim()) return ok({ ok: false, error: "缺少方案 ID" }, { status: 400 });
      const res = applyAgentRoleModelPreset(db, body.id.trim());
      if (!res) return ok({ ok: false, error: "未找到对应配置方案" }, { status: 404 });
      return ok({
        roleModels: res.roleModels,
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

    return ok({ ok: false, error: "Unsupported action" }, { status: 400 });
  } catch (err) {
    return mapControlError(err);
  }
}
