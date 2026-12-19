import fs from "node:fs";
import path from "node:path";

export type NeuralExecutionDevice = "auto" | "cuda" | "directml" | "cpu";

export const NEURAL_MODEL_IDS = [
  "draft",
  "draft_judge",
  "macro",
  "micro_fast",
  "micro_turbo",
  "micro_judge_balanced",
  "micro_judge_copper",
] as const;

export type NeuralModelId = (typeof NEURAL_MODEL_IDS)[number];

export interface StoredNeuralConfig {
  enabled: boolean;
  device: NeuralExecutionDevice;
  vramWarnGb: number; // default 12, range 2..64
  vramHardLimitGb: number; // default 13.5, range vramWarnGb..64
  idleUnloadSec: number; // default 60, range 10..600
  pythonBin?: string; // optional custom Python venv path
  models: Record<string, boolean>; // keys: draft, draft_judge, macro, micro_fast, micro_turbo, micro_judge_balanced, micro_judge_copper
}

export const DEFAULT_NEURAL_MODELS: Readonly<Record<NeuralModelId, boolean>> = {
  draft: true,
  draft_judge: true,
  macro: true,
  micro_fast: true,
  micro_turbo: true,
  micro_judge_balanced: true,
  micro_judge_copper: true,
};

export const DEFAULT_NEURAL_CONFIG: Readonly<StoredNeuralConfig> = {
  enabled: true,
  device: "auto",
  vramWarnGb: 12,
  vramHardLimitGb: 13.5,
  idleUnloadSec: 60,
  models: { ...DEFAULT_NEURAL_MODELS },
};

const VRAM_WARN_MIN = 2;
const VRAM_LIMIT_MAX = 64;
const IDLE_UNLOAD_MIN = 10;
const IDLE_UNLOAD_MAX = 600;

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function parseFiniteNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value.trim());
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function clampFloat(value: unknown, fallback: number, min: number, max: number): number {
  const parsed = parseFiniteNumber(value);
  const base = parsed === null ? fallback : parsed;
  const clamped = Math.min(max, Math.max(min, base));
  return Math.round(clamped * 100) / 100;
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const parsed = parseFiniteNumber(value);
  const base = parsed === null ? fallback : parsed;
  return Math.min(max, Math.max(min, Math.round(base)));
}

function normalizeDevice(raw: unknown): NeuralExecutionDevice {
  if (typeof raw !== "string") return DEFAULT_NEURAL_CONFIG.device;
  const cleaned = raw.trim().toLowerCase();
  if (cleaned === "dml" || cleaned === "directml") return "directml";
  if (cleaned === "cuda") return "cuda";
  if (cleaned === "cpu") return "cpu";
  if (cleaned === "auto") return "auto";
  return DEFAULT_NEURAL_CONFIG.device;
}

/**
 * Pure validator/normalizer for the `neural` section of `tools-config.json`.
 * - Normalizes `"dml"` -> `"directml"`
 * - Clamps `vramWarnGb` to `2..64`
 * - Clamps `vramHardLimitGb` to `vramWarnGb..64`
 * - Clamps `idleUnloadSec` to `10..600`
 * - Trims `pythonBin` (omits when blank)
 * - Keeps ONLY the 7 known model IDs in `models`
 */
export function sanitizeNeuralConfig(raw: unknown): StoredNeuralConfig {
  const rec = asRecord(raw);
  const enabled = typeof rec.enabled === "boolean" ? rec.enabled : DEFAULT_NEURAL_CONFIG.enabled;
  const device = normalizeDevice(rec.device);
  const vramWarnGb = clampFloat(
    rec.vramWarnGb,
    DEFAULT_NEURAL_CONFIG.vramWarnGb,
    VRAM_WARN_MIN,
    VRAM_LIMIT_MAX,
  );
  const vramHardLimitGb = clampFloat(
    rec.vramHardLimitGb,
    Math.max(DEFAULT_NEURAL_CONFIG.vramHardLimitGb, vramWarnGb),
    vramWarnGb,
    VRAM_LIMIT_MAX,
  );
  const idleUnloadSec = clampInt(
    rec.idleUnloadSec,
    DEFAULT_NEURAL_CONFIG.idleUnloadSec,
    IDLE_UNLOAD_MIN,
    IDLE_UNLOAD_MAX,
  );

  const trimmedPython = typeof rec.pythonBin === "string" ? rec.pythonBin.trim() : "";

  const modelsRec = asRecord(rec.models);
  const models: Record<string, boolean> = {};
  for (const id of NEURAL_MODEL_IDS) {
    models[id] = typeof modelsRec[id] === "boolean" ? (modelsRec[id] as boolean) : true;
  }

  return {
    enabled,
    device,
    vramWarnGb,
    vramHardLimitGb,
    idleUnloadSec,
    ...(trimmedPython ? { pythonBin: trimmedPython } : {}),
    models,
  };
}

/**
 * Resolve the isolated Pi configuration directory (matches `memory/route.ts` and `identityClient.ts`).
 */
export function resolvePiHomeDir(piHome?: string): string {
  const explicit = piHome?.trim();
  if (explicit) return explicit;
  const configured = process.env.PI_CODING_AGENT_DIR?.trim();
  if (configured) return configured;
  return path.resolve(/*turbopackIgnore: true*/ process.cwd(), "..", "..", "release", "agent", "pi-home");
}

export function getNeuralToolsConfigPath(piHome?: string): string {
  return path.join(/*turbopackIgnore: true*/ resolvePiHomeDir(piHome), "tools-config.json");
}

function readRawToolsConfigFile(piHome?: string): Record<string, unknown> {
  const cfgPath = getNeuralToolsConfigPath(piHome);
  try {
    if (!fs.existsSync(/*turbopackIgnore: true*/ cfgPath)) return {};
    const parsed = JSON.parse(fs.readFileSync(/*turbopackIgnore: true*/ cfgPath, "utf8")) as unknown;
    return asRecord(parsed);
  } catch {
    return {};
  }
}

export function readNeuralToolsConfig(piHome?: string): {
  config: StoredNeuralConfig;
  configPath: string;
} {
  const configPath = getNeuralToolsConfigPath(piHome);
  const raw = readRawToolsConfigFile(piHome);
  return {
    config: sanitizeNeuralConfig(raw.neural),
    configPath,
  };
}

function extractNeuralInput(raw: unknown): Record<string, unknown> {
  const outer = asRecord(raw);
  if (outer.neural && typeof outer.neural === "object" && !Array.isArray(outer.neural)) {
    return outer.neural as Record<string, unknown>;
  }
  if (outer.config && typeof outer.config === "object" && !Array.isArray(outer.config)) {
    return outer.config as Record<string, unknown>;
  }
  return outer;
}

function writeFileAtomic(filePath: string, content: string): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(/*turbopackIgnore: true*/ dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  try {
    fs.writeFileSync(/*turbopackIgnore: true*/ tmpPath, content, "utf8");
    try {
      fs.renameSync(/*turbopackIgnore: true*/ tmpPath, /*turbopackIgnore: true*/ filePath);
    } catch {
      // Fallback on Windows if another reader momentarily holds the target file.
      fs.writeFileSync(/*turbopackIgnore: true*/ filePath, content, "utf8");
      try {
        fs.unlinkSync(/*turbopackIgnore: true*/ tmpPath);
      } catch {
        /* ignore cleanup error */
      }
    }
  } catch (err) {
    try {
      if (fs.existsSync(/*turbopackIgnore: true*/ tmpPath)) {
        fs.unlinkSync(/*turbopackIgnore: true*/ tmpPath);
      }
    } catch {
      /* ignore cleanup error */
    }
    throw err;
  }
}

/**
 * Atomically persists ONLY the `neural` section inside `tools-config.json`,
 * always preserving all sibling sections (`search`, `vision`, `ocr`, `memory`, etc.).
 */
export function writeNeuralToolsConfig(
  raw: unknown,
  piHome?: string,
): {
  config: StoredNeuralConfig;
  configPath: string;
} {
  const configPath = getNeuralToolsConfigPath(piHome);
  const existingFile = readRawToolsConfigFile(piHome);
  const prevNeural = sanitizeNeuralConfig(existingFile.neural);
  const input = extractNeuralInput(raw);

  const mergedModels: Record<string, boolean> = { ...prevNeural.models };
  const inputModels = asRecord(input.models);
  for (const id of NEURAL_MODEL_IDS) {
    if (typeof inputModels[id] === "boolean") {
      mergedModels[id] = inputModels[id] as boolean;
    }
  }

  const nextCandidate: Record<string, unknown> = {
    enabled: "enabled" in input ? input.enabled : prevNeural.enabled,
    device: "device" in input ? input.device : prevNeural.device,
    vramWarnGb: "vramWarnGb" in input ? input.vramWarnGb : prevNeural.vramWarnGb,
    vramHardLimitGb: "vramHardLimitGb" in input ? input.vramHardLimitGb : prevNeural.vramHardLimitGb,
    idleUnloadSec: "idleUnloadSec" in input ? input.idleUnloadSec : prevNeural.idleUnloadSec,
    pythonBin: "pythonBin" in input ? input.pythonBin : prevNeural.pythonBin,
    models: mergedModels,
  };

  const config = sanitizeNeuralConfig(nextCandidate);
  const nextFile: Record<string, unknown> = {
    ...existingFile,
    neural: config,
  };

  writeFileAtomic(configPath, `${JSON.stringify(nextFile, null, 2)}\n`);
  return { config, configPath };
}
