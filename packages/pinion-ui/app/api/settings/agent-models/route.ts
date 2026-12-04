import fs from "node:fs";
import path from "node:path";
import { control } from "@/lib/control";
import { getDb } from "@/lib/db";
import { mapControlError, ok, readJson } from "@/lib/api";
import {
  readAgentRoleModels,
  writeAgentRoleModels,
  type AgentRoleModelsMap,
} from "@/lib/control/agentRoleModels";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

interface AvailableModelOption {
  provider: string;
  id: string;
  name: string;
  reasoning?: boolean;
}

function resolvePiHome(): string {
  const configured = process.env.PI_CODING_AGENT_DIR?.trim();
  if (configured) return configured;
  return path.resolve(process.cwd(), "..", "..", "release", "agent", "pi-home");
}

function readCustomModelsFromFile(): AvailableModelOption[] {
  try {
    const modelsPath = path.join(resolvePiHome(), "models.json");
    if (!fs.existsSync(modelsPath)) return [];
    const parsed = JSON.parse(fs.readFileSync(modelsPath, "utf8")) as {
      providers?: Record<
        string,
        {
          models?: Array<string | { id?: string; name?: string; reasoning?: boolean }>;
        }
      >;
    };
    const out: AvailableModelOption[] = [];
    for (const [provider, cfg] of Object.entries(parsed.providers ?? {})) {
      for (const m of cfg.models ?? []) {
        if (typeof m === "string" && m.trim()) {
          out.push({ provider, id: m.trim(), name: m.trim() });
        } else if (m && typeof m === "object" && typeof m.id === "string" && m.id.trim()) {
          out.push({
            provider,
            id: m.id.trim(),
            name: (typeof m.name === "string" && m.name.trim()) || m.id.trim(),
            ...(typeof m.reasoning === "boolean" ? { reasoning: m.reasoning } : {}),
          });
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
          pushModel({
            provider,
            id,
            name: (typeof m.name === "string" && m.name.trim()) || id,
            ...(typeof m.reasoning === "boolean" ? { reasoning: m.reasoning } : {}),
          });
        }
      }
    } catch {
      // Keep models.json entries if Pi metadata process isn't ready
    }

    return ok({ roleModels, availableModels });
  } catch (err) {
    return mapControlError(err);
  }
}

export async function PUT(req: Request) {
  try {
    const body = await readJson<{ roleModels?: AgentRoleModelsMap }>(req);
    const db = await getDb();
    const saved = writeAgentRoleModels(db, body.roleModels ?? body);
    return ok({ roleModels: saved });
  } catch (err) {
    return mapControlError(err);
  }
}
