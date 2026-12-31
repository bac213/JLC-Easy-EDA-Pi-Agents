// Adapted from MiniMax-AI/minimax-code (MIT License, Copyright (c) 2026 MiniMax Code)

import fs from "node:fs";
import path from "node:path";
import { resolvePiHomeDir } from "../cot-guard/config";
import {
  ADVISOR_CALL_TIMEOUT_MS,
  ADVISOR_MAX_DURATION_MS,
  ADVISOR_REVIEW_DEFAULT_EVERY_STEPS,
  ADVISOR_REVIEW_DEFAULT_INTERVAL_MS,
  ADVISOR_REVIEW_DEFAULT_SCHEDULE,
  ADVISOR_REVIEW_MAX_EVERY_STEPS,
  ADVISOR_REVIEW_MIN_EVERY_STEPS,
  isAdvisorCallTimeoutMs,
  isAdvisorMode,
  isAdvisorReviewIntervalMs,
  isAdvisorReviewSchedule,
  type AdvisorMode,
  type AdvisorReviewSchedule,
} from "./constants";

export const AGENT_ADVISOR_CONFIG_FILENAME = "agent-advisor-config.json";

export interface RoleAdvisorConfig {
  enabled: boolean;
  provider: string;
  modelId: string;
  thinkingLevel?: string;
  mode: AdvisorMode;
  reviewSchedule: AdvisorReviewSchedule;
  reviewEverySteps: number;
  reviewIntervalMs: number;
  stallTriggerEnabled: boolean;
  timeoutMs: number;
}

export interface AgentAdvisorConfigFile {
  version: 1;
  globalEnabled: boolean;
  roles: Partial<Record<string, RoleAdvisorConfig>>;
  updatedAt: number;
}

export function defaultAgentAdvisorConfig(): AgentAdvisorConfigFile {
  return {
    version: 1,
    globalEnabled: false,
    roles: {},
    updatedAt: 0,
  };
}

function clampReviewEverySteps(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return ADVISOR_REVIEW_DEFAULT_EVERY_STEPS;
  }
  const rounded = Math.round(value);
  return Math.min(ADVISOR_REVIEW_MAX_EVERY_STEPS, Math.max(ADVISOR_REVIEW_MIN_EVERY_STEPS, rounded));
}

function normalizePositiveDuration(value: unknown, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  const rounded = Math.round(value);
  if (rounded < 1) return fallback;
  return Math.min(ADVISOR_MAX_DURATION_MS, rounded);
}

function parseRoleAdvisorConfig(raw: unknown): RoleAdvisorConfig | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  const enabled = r.enabled === true;
  const provider = typeof r.provider === "string" ? r.provider.trim() : "";
  const modelId = typeof r.modelId === "string" ? r.modelId.trim() : "";
  const rawThinking = typeof r.thinkingLevel === "string" ? r.thinkingLevel.trim() : "";
  const thinkingLevel = rawThinking ? rawThinking : undefined;
  const mode: AdvisorMode = isAdvisorMode(r.mode) ? r.mode : enabled ? "hybrid" : "off";
  const reviewSchedule: AdvisorReviewSchedule = isAdvisorReviewSchedule(r.reviewSchedule)
    ? r.reviewSchedule
    : ADVISOR_REVIEW_DEFAULT_SCHEDULE;
  const reviewEverySteps = clampReviewEverySteps(r.reviewEverySteps);
  const reviewIntervalMs = isAdvisorReviewIntervalMs(r.reviewIntervalMs)
    ? r.reviewIntervalMs
    : normalizePositiveDuration(r.reviewIntervalMs, ADVISOR_REVIEW_DEFAULT_INTERVAL_MS);
  const stallTriggerEnabled = r.stallTriggerEnabled !== false;
  const timeoutMs = isAdvisorCallTimeoutMs(r.timeoutMs)
    ? r.timeoutMs
    : normalizePositiveDuration(r.timeoutMs, ADVISOR_CALL_TIMEOUT_MS);

  return {
    enabled,
    provider,
    modelId,
    ...(thinkingLevel ? { thinkingLevel } : {}),
    mode,
    reviewSchedule,
    reviewEverySteps,
    reviewIntervalMs,
    stallTriggerEnabled,
    timeoutMs,
  };
}

/**
 * Hot-reads `<piHomeDir>/agent-advisor-config.json`. Never throws on missing or malformed JSON.
 * Defaults to `globalEnabled: false` for zero overhead when advisor mode is not opted in.
 */
export function readAgentAdvisorConfig(piHomeDir?: string | null): AgentAdvisorConfigFile {
  const fallback = defaultAgentAdvisorConfig();
  const dir = (piHomeDir ?? resolvePiHomeDir())?.trim();
  if (!dir) return fallback;
  const filePath = path.join(dir, AGENT_ADVISOR_CONFIG_FILENAME);
  try {
    if (!fs.existsSync(filePath)) return fallback;
    const raw = JSON.parse(fs.readFileSync(filePath, "utf8")) as Record<string, unknown>;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return fallback;
    const rolesRaw =
      raw.roles && typeof raw.roles === "object" && !Array.isArray(raw.roles)
        ? (raw.roles as Record<string, unknown>)
        : {};
    const roles: Partial<Record<string, RoleAdvisorConfig>> = {};
    for (const [key, val] of Object.entries(rolesRaw)) {
      const normKey = key.trim().toLowerCase();
      if (!normKey) continue;
      const parsed = parseRoleAdvisorConfig(val);
      if (parsed) roles[normKey] = parsed;
    }
    return {
      version: 1,
      globalEnabled: raw.globalEnabled === true,
      roles,
      updatedAt:
        typeof raw.updatedAt === "number" && Number.isFinite(raw.updatedAt) ? raw.updatedAt : 0,
    };
  } catch {
    return fallback;
  }
}

/**
 * Resolves the effective advisor configuration for a role.
 * Returns `null` when global advisor is off, the role is disabled, mode is `"off"`,
 * or no provider/modelId pair is configured. Never falls back to the main model.
 */
export function resolveRoleAdvisorConfig(
  role: string,
  piHomeDir?: string | null,
): RoleAdvisorConfig | null {
  const cfg = readAgentAdvisorConfig(piHomeDir);
  if (!cfg.globalEnabled) return null;
  const normRole = (role || "general").trim().toLowerCase() || "general";
  const roleCfg = cfg.roles[normRole];
  if (!roleCfg || !roleCfg.enabled || roleCfg.mode === "off") return null;
  if (!roleCfg.provider || !roleCfg.modelId) return null;
  return roleCfg;
}

/**
 * Whether the `eda_advisor` tool should be exposed for this role (`mode` is `"tool"` or `"hybrid"`).
 * Consumed by WindowFreeze on compaction-window open to freeze tool declarations cleanly.
 */
export function isAdvisorToolEnabledForRole(role: string, piHomeDir?: string | null): boolean {
  const cfg = resolveRoleAdvisorConfig(role, piHomeDir);
  return Boolean(cfg && (cfg.mode === "tool" || cfg.mode === "hybrid"));
}

/**
 * Whether proactive/stall/compaction advisor reviews are enabled for this role
 * (`mode` is `"proactive"` or `"hybrid"`).
 */
export function isAdvisorProactiveEnabledForRole(role: string, piHomeDir?: string | null): boolean {
  const cfg = resolveRoleAdvisorConfig(role, piHomeDir);
  return Boolean(cfg && (cfg.mode === "proactive" || cfg.mode === "hybrid"));
}
