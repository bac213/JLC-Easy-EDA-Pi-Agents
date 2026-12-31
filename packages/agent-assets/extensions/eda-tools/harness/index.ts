// Adapted from MiniMax-AI/minimax-code (MIT License, Copyright (c) 2026 MiniMax Code)
// Barrel exports for EDA-Pi-Agent Harness Efficiency suite.

export {
  AGENT_HARNESS_CONFIG_FILENAME,
  COMPACTION_CONFIG_DEFAULTS,
  DEFAULT_EARLY_COMPACT_COOLDOWN_TURNS,
  DEFAULT_EARLY_COMPACT_RATIO,
  DEFAULT_EARLY_COMPACT_ROLES,
  MAX_EARLY_COMPACT_RATIO,
  MIN_EARLY_COMPACT_RATIO,
  clampEarlyCompactRatio,
  defaultAgentHarnessConfig,
  isEarlyCompactEnabledForRole,
  normalizeEarlyCompactRoles,
  parseAgentHarnessConfig,
  parseCompactionConfig,
  readAgentHarnessConfig,
} from "./config";
export type {
  AgentHarnessConfigFile,
  CompactionConfig,
  CompactionModelMode,
  CompactionRequestShape,
} from "./config";

export {
  cachePolicyFingerprint,
  compareContextPrefix,
  computeCachePolicyFingerprint,
  resolveComparableApiId,
} from "./prefixComparator";
export type {
  ComparableCall,
  EpochReason,
  PrefixComparison,
  PrefixRelation,
} from "./prefixComparator";

export {
  FrozenTurnPrefixes,
  LONG_PROMPT_CACHE_TTL_MS,
  MANAGED_OPTIONAL_TOOL_NAMES,
  MESSAGES_PROTOCOL_PROMPT_CACHE_TTL_MS,
  TOOL_AVAILABILITY_CUSTOM_TYPE,
  TOOL_AVAILABILITY_NOTICE_TAG,
  WindowFreezeController,
  buildUnavailableToolResult,
  computeDesiredActiveTools,
  isUnavailableFrozenTool,
  markUnavailableFrozenTool,
  renderToolAvailabilityNotice,
  resolvePromptCacheTtlMs,
  unavailableFrozenToolMessage,
} from "./windowFreeze";
export type {
  FrozenPrefixInput,
  FrozenPrefixResult,
  OptionalToolsEnabledState,
  PrefixRefreshReason,
  PrefixTelemetryRecord,
  PrefixTelemetrySnapshot,
  ToolAvailabilityDelta,
  WindowFreezeTurnDecision,
  WindowFreezeTurnInput,
} from "./windowFreeze";

export {
  CONSTRAINT_LEDGER_REL_PATH,
  MAX_CONSTRAINT_LEDGER_TOKENS,
  buildCompactionCustomInstructions,
  collectEdaConstraintSnapshot,
  estimateLedgerTokens,
  parseSimpleYaml,
  renderConstraintLedgerMarkdown,
  writeConstraintLedger,
} from "./constraintLedger";
export type {
  ConstraintLedgerWriteResult,
  EdaConstraintSnapshot,
} from "./constraintLedger";

export {
  EarlyCompactController,
  POST_COMPACT_REMINDER_CUSTOM_TYPE,
  computeContextUsageRatio,
  isMidToolChainTurn,
  renderPostCompactReminder,
} from "./earlyCompact";
export type {
  EarlyCompactBeforeHookRecord,
  EarlyCompactControllerOptions,
  EarlyCompactDiagnosticState,
} from "./earlyCompact";

export { registerHarnessEfficiency } from "./register";
export type {
  HarnessEfficiencyHandle,
  RegisterHarnessEfficiencyOptions,
} from "./register";
