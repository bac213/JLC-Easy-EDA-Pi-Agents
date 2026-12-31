// Adapted from MiniMax-AI/minimax-code (MIT License, Copyright (c) 2026 MiniMax Code)
// Harness efficiency configuration & compaction config parsing for EDA-Pi-Agent.

import fs from "node:fs";
import path from "node:path";
import { resolvePiHomeDir } from "../cot-guard/config";

export const AGENT_HARNESS_CONFIG_FILENAME = "agent-harness-config.json";

export const DEFAULT_EARLY_COMPACT_RATIO = 0.6;
export const MIN_EARLY_COMPACT_RATIO = 0.35;
export const MAX_EARLY_COMPACT_RATIO = 0.9;
export const DEFAULT_EARLY_COMPACT_COOLDOWN_TURNS = 8;

export const DEFAULT_EARLY_COMPACT_ROLES: readonly string[] = [
  "pcb_floorplan",
  "script",
  "orchestrator",
  "pcb_layout",
  "audit",
];

/**
 * Locked contract persisted at `<piHomeDir>/agent-harness-config.json`
 * (shared verbatim with Pinion UI and agent-assets).
 */
export interface AgentHarnessConfigFile {
  version: 1;
  windowFreezeEnabled: boolean;
  earlyCompactEnabled: boolean;
  earlyCompactRatio: number;
  earlyCompactRoles: string[];
  constraintLedgerEnabled: boolean;
  prefixTelemetryEnabled: boolean;
  updatedAt: number;
}

export function clampEarlyCompactRatio(value: unknown): number {
  const num =
    typeof value === "number"
      ? value
      : typeof value === "string" && value.trim()
        ? Number(value.trim())
        : Number.NaN;
  if (!Number.isFinite(num)) return DEFAULT_EARLY_COMPACT_RATIO;
  const clamped = Math.min(MAX_EARLY_COMPACT_RATIO, Math.max(MIN_EARLY_COMPACT_RATIO, num));
  return Math.round(clamped * 1000) / 1000;
}

export function normalizeEarlyCompactRoles(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [...DEFAULT_EARLY_COMPACT_ROLES];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const norm = item.trim().toLowerCase();
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    out.push(norm);
  }
  return out;
}

export function defaultAgentHarnessConfig(): AgentHarnessConfigFile {
  return {
    version: 1,
    windowFreezeEnabled: true,
    earlyCompactEnabled: true,
    earlyCompactRatio: DEFAULT_EARLY_COMPACT_RATIO,
    earlyCompactRoles: [...DEFAULT_EARLY_COMPACT_ROLES],
    constraintLedgerEnabled: true,
    prefixTelemetryEnabled: true,
    updatedAt: 0,
  };
}

export function parseAgentHarnessConfig(raw: unknown): AgentHarnessConfigFile {
  const defaults = defaultAgentHarnessConfig();
  if (!isRecord(raw)) return defaults;
  return {
    version: 1,
    windowFreezeEnabled:
      typeof raw.windowFreezeEnabled === "boolean"
        ? raw.windowFreezeEnabled
        : defaults.windowFreezeEnabled,
    earlyCompactEnabled:
      typeof raw.earlyCompactEnabled === "boolean"
        ? raw.earlyCompactEnabled
        : defaults.earlyCompactEnabled,
    earlyCompactRatio:
      raw.earlyCompactRatio !== undefined
        ? clampEarlyCompactRatio(raw.earlyCompactRatio)
        : defaults.earlyCompactRatio,
    earlyCompactRoles:
      raw.earlyCompactRoles !== undefined
        ? normalizeEarlyCompactRoles(raw.earlyCompactRoles)
        : defaults.earlyCompactRoles,
    constraintLedgerEnabled:
      typeof raw.constraintLedgerEnabled === "boolean"
        ? raw.constraintLedgerEnabled
        : defaults.constraintLedgerEnabled,
    prefixTelemetryEnabled:
      typeof raw.prefixTelemetryEnabled === "boolean"
        ? raw.prefixTelemetryEnabled
        : defaults.prefixTelemetryEnabled,
    updatedAt:
      typeof raw.updatedAt === "number" && Number.isFinite(raw.updatedAt) ? raw.updatedAt : 0,
  };
}

export function readAgentHarnessConfig(piHomeDir?: string | null): AgentHarnessConfigFile {
  const defaults = defaultAgentHarnessConfig();
  const dir = (piHomeDir ?? resolvePiHomeDir())?.trim();
  if (!dir) return defaults;
  const filePath = path.join(dir, AGENT_HARNESS_CONFIG_FILENAME);
  try {
    if (!fs.existsSync(filePath)) return defaults;
    const raw = JSON.parse(fs.readFileSync(filePath, "utf8")) as unknown;
    return parseAgentHarnessConfig(raw);
  } catch {
    return defaults;
  }
}

export function isEarlyCompactEnabledForRole(
  cfg: AgentHarnessConfigFile,
  role: string,
): boolean {
  if (!cfg.earlyCompactEnabled) return false;
  const norm = role.trim().toLowerCase();
  if (!norm) return false;
  return cfg.earlyCompactRoles.some((r) => r.trim().toLowerCase() === norm);
}

// ---------------------------------------------------------------------------
// Upstream Compaction Config (MiniMax-AI/minimax-code config/compaction-config.ts)
// ---------------------------------------------------------------------------

/** When a context compaction may use a model other than the Turn's own. */
export type CompactionModelMode = "off" | "cache_expired" | "always";

/** Shape of the checkpoint request: the main request's prefix, or a standalone one. */
export type CompactionRequestShape = "shared_prefix" | "isolated";

export interface CompactionConfig {
  /** Compaction model key, in `defaultModel` form. Absent: compaction follows the Turn's model. */
  readonly model?: string;
  /**
   * The compaction model's variant, in `defaultModelVariant` form (`''` is meaningful). Read
   * only with `model`; absent: the model's own configured level.
   */
  readonly modelVariant?: string;
  /**
   * The compaction model's thinking effort, in `defaultModelThinking` form. Read only with
   * `model`; absent: the model's own configured level.
   */
  readonly modelThinking?: { readonly effort: string };
  readonly modelMode: CompactionModelMode;
  /** Cache lifetime assumed for routes whose real one is unknown, in seconds. */
  readonly defaultCacheTtlSeconds: number;
  readonly requestShape: CompactionRequestShape;
}

export const COMPACTION_CONFIG_DEFAULTS = {
  defaultCacheTtlSeconds: 3600,
  requestShape: "shared_prefix",
} as const satisfies Omit<
  CompactionConfig,
  "model" | "modelVariant" | "modelThinking" | "modelMode"
>;

const MODEL_MODES = new Set<string>(["off", "cache_expired", "always"]);
const REQUEST_SHAPES = new Set<string>(["shared_prefix", "isolated"]);

/**
 * Parse compaction config with field-by-field fallback for invalid values.
 */
export function parseCompactionConfig(
  raw: unknown,
  options: { readonly defaultModelMode: CompactionModelMode },
): CompactionConfig {
  const value = isRecord(raw) ? raw : {};
  const model = nonEmptyString(value.model);
  return {
    ...(model === undefined ? {} : { model, ...compactionModelLevel(value) }),
    modelMode: MODEL_MODES.has(value.modelMode as string)
      ? (value.modelMode as CompactionModelMode)
      : options.defaultModelMode,
    defaultCacheTtlSeconds:
      positiveSafeInteger(value.defaultCacheTtlSeconds) ??
      COMPACTION_CONFIG_DEFAULTS.defaultCacheTtlSeconds,
    requestShape: REQUEST_SHAPES.has(value.requestShape as string)
      ? (value.requestShape as CompactionRequestShape)
      : COMPACTION_CONFIG_DEFAULTS.requestShape,
  };
}

function compactionModelLevel(
  value: Readonly<Record<string, unknown>>,
): Pick<CompactionConfig, "modelVariant" | "modelThinking"> {
  const effort = isRecord(value.modelThinking)
    ? nonEmptyString(value.modelThinking.effort)
    : undefined;
  return {
    ...(typeof value.modelVariant === "string" ? { modelVariant: value.modelVariant } : {}),
    ...(effort === undefined ? {} : { modelThinking: { effort } }),
  };
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function positiveSafeInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
