export {
  AGENT_COT_CONFIG_FILENAME,
  COT_CIRCUIT_BREAKER_CUSTOM_TYPE,
  COT_PLAN_CLOSED_RE,
  COT_PLAN_STREAM_RE,
  COT_PLAN_TAG,
  COT_PREFILL_CACHE_FILENAME,
  DEFAULT_CIRCUIT_BREAKER_MAX_TOKENS,
  DEFAULT_HARD_TIMEOUT_MS,
  DEFAULT_MAX_AUTO_RECOVER,
  DEFAULT_SOFT_WARN_TOKENS,
  DEFAULT_STALL_TIMEOUT_MS,
  PREFILL_CACHE_TTL_MS,
  buildPrefillCacheKey,
  defaultCotModeForRole,
  estimateThinkingTokens,
  estimateThinkingTokensFloat,
  getCachedPrefillEntry,
  getRoleLabel,
  readAgentCotConfig,
  readPrefillCache,
  resolveEffectiveCotConfig,
  resolvePiHomeDir,
  summarizeIssueList,
  truncateText,
  upsertPrefillCacheEntry,
  writePrefillCache,
} from "./cot-guard/config";
export type {
  AgentCotConfigFile,
  CotDynamicScenario,
  CotInjectionMode,
  CotModelLike,
  CotPrefillCacheFile,
  CotPrefillProbeEntry,
  CotTailAnchor,
  CotTelemetry,
  CotTriggerState,
  EffectiveCotConfig,
  RegisterCotGuardOptions,
  ScriptActiveTelemetry,
} from "./cot-guard/config";
export { buildSysBriefing, detectLiveScenario } from "./cot-guard/briefingAndScenario";
export { buildPrefillPrefix, buildTailAnchor } from "./cot-guard/roleAnchors";
export {
  capScriptMaxTokensPayload,
  collapseAbortedTailFragments,
  injectTailAnchorIntoPayload,
  isPrefillRejectionError,
  isStaticPrefillUnsupported,
  probePrefillSupport,
} from "./cot-guard/prefillAndPayload";
export type { ProbePrefillOptions } from "./cot-guard/prefillAndPayload";
export { registerCotGuard } from "./cot-guard/register";
