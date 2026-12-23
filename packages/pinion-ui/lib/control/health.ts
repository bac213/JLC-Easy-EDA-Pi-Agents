/**
 * Health + global model metadata. **Server-only**: `Bun.$` here; the browser
 * SDK calls `GET /api/health` instead of importing this module.
 */

import fs from "node:fs/promises";
import path from "node:path";
import pkg from "../../package.json";
import { buildPiCommand, cleanPiEnv, defaultCwd, piBinary } from "@/lib/pi/env";
import { ControlError } from "./errors";
import { enrichModelsWithCapabilities } from "./modelCapabilities";
import type { ControlDeps } from "./plane";
import type { HealthSnapshot, PiModel } from "./types";

export interface HealthService {
  get(): Promise<HealthSnapshot>;
  listGlobalModels(): Promise<{ models: unknown[] }>;
}

let cachedPiVersion: { binary: string; version: string } | null = null;

async function piVersion(): Promise<string | null> {
  const bin = piBinary();
  if (cachedPiVersion && cachedPiVersion.binary === bin) {
    return cachedPiVersion.version;
  }

  // Fast path: read version directly from adjacent package.json for bundled JS entrypoints (<1ms, no spawn)
  if (/\.(m?js|cjs)$/i.test(bin)) {
    try {
      await fs.access(bin);
      let dir = path.dirname(bin);
      for (let i = 0; i < 4; i++) {
        try {
          const raw = await fs.readFile(path.join(dir, "package.json"), "utf-8");
          const pkg = JSON.parse(raw) as { version?: string };
          if (typeof pkg.version === "string" && pkg.version.trim()) {
            const ver = pkg.version.trim();
            cachedPiVersion = { binary: bin, version: ver };
            return ver;
          }
        } catch {
          /* walk up */
        }
        dir = path.dirname(dir);
      }
    } catch {
      return null;
    }
  }

  // Async fallback (never blocks the event loop)
  try {
    const proc = Bun.spawn(buildPiCommand(["--version"]), {
      stdout: "pipe",
      stderr: "pipe",
      env: cleanPiEnv(),
    });
    const out = await new Response(proc.stdout).text();
    await proc.exited;
    const ver = out.trim().slice(0, 100) || null;
    if (ver) cachedPiVersion = { binary: bin, version: ver };
    return ver;
  } catch {
    return null;
  }
}

export function createHealthService(deps: ControlDeps): HealthService {
  return {
    async get() {
      const version = await piVersion();
      return {
        app: "Pinion",
        appVersion: typeof pkg.version === "string" ? pkg.version : undefined,
        piBinary: piBinary(),
        piVersion: version,
        piAvailable: version != null,
        defaultCwd: defaultCwd(),
        runtime: `bun ${Bun.version}`,
      };
    },

    async listGlobalModels() {
      // Spawns the shared metadata process (`--no-session`); never idle-reaped.
      const session = await deps.host.ensureGlobal();
      const res = await session.getAvailableModels();
      if (!res.success) {
        throw new ControlError(
          "internal",
          String(res.error ?? "failed to list models"),
          { status: 500 },
        );
      }
      const rawModels = ((res.data as { models?: unknown })?.models ?? []) as PiModel[];
      return { models: enrichModelsWithCapabilities(rawModels) };
    },
  };
}
